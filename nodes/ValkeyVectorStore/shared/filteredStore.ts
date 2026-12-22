import { Document } from '@langchain/core/documents';
import type { EmbeddingsInterface } from '@langchain/core/embeddings';
import { ValkeyVectorStore, buildCustomQuery, getFloat32Buffer } from '@langchain/valkey';
import type { ValkeyAddOptions, ValkeyVectorStoreConfig } from '@langchain/valkey';

import type { ValkeyClient } from './client';
import { ValkeyUserError, missingIndexError } from './errors';
import type { MetadataFilter } from './filters';
import { assertDimension, assertFiniteVectors, readIndexInfo } from './indexSchema';
import type { DistanceMetric, MetadataField, StorageType } from './indexSchema';
import {
	describe,
	readDocumentId,
	stripKeyPrefix,
	normalizeDocumentMetadata,
	withOwnMetadata,
} from './insert';
import { searchJson, sortNearestFirst } from './jsonSearch';
import { addJsonVectors } from './jsonWrite';

export interface N8nValkeyVectorStoreOptions {
	/** Filter built from the node's configuration. Never taken from call arguments. */
	metadataFilter?: MetadataFilter;
	/** Vector dimension of the existing index, from FT.INFO. */
	indexDimension: number;
	/** Metadata fields the existing index declares, from FT.INFO. Checked on write. */
	metadataFields?: MetadataField[];
	/** Update mode: addDocuments needs an ID per document and upserts under it. */
	updateMode?: boolean;
	/** ID Metadata Field: in Update mode, kept equal to the document's ID. */
	idField?: string;
	/** Storage Type JSON: writes go through JSON.SET instead of the library's HSET. Unset means HASH. */
	storageType?: StorageType;
	/** Distance metric of the node's settings. Only used to build the JSON write settings. */
	metric?: DistanceMetric;
	/** Client owned by this store; closed by closeClient(). */
	client: ValkeyClient;
}

/**
 * Update IDs as text. A missing or blank ID is an error. A finite number is used
 * as text (123 is the same ID as "123"). Strings are not trimmed. Any other type
 * is an error, the same rules as the ID Metadata Field.
 */
export function normalizeUpdateIds(ids: unknown[] | undefined): string[] {
	if (!ids?.length) {
		throw new ValkeyUserError('Update needs the ID of the document to write.', 'invalid-id');
	}
	return ids.map((id) => {
		if (typeof id === 'string') {
			if (id.trim() === '') {
				throw new ValkeyUserError('Update needs the ID of the document to write.', 'invalid-id');
			}
			return id;
		}
		if (typeof id === 'number' && Number.isFinite(id)) return String(id);
		throw new ValkeyUserError(
			`Update ID must be a non-empty string or number, got ${describe(id)}.`,
			'invalid-id',
		);
	});
}

/**
 * ValkeyVectorStore whose similarity search always applies the node's
 * configured metadata filter, and whose writes (n8n's Update mode) get the
 * same checks as Insert.
 *
 * n8n's retrievers and tool wrapper call similaritySearchVectorWithScore with
 * their own (or no) filter argument; that argument is ignored, so in tool mode
 * the agent cannot add, remove or change conditions.
 */
export class N8nValkeyVectorStore extends ValkeyVectorStore {
	private readonly options: N8nValkeyVectorStoreOptions;

	constructor(
		embeddings: EmbeddingsInterface,
		config: Omit<ValkeyVectorStoreConfig, 'valkeyClient'>,
		options: N8nValkeyVectorStoreOptions,
	) {
		super(embeddings, { ...config, valkeyClient: options.client });
		this.options = options;
	}

	/**
	 * n8n's Update calls this with one document and `{ ids: [id] }`. In Update
	 * mode the write is an upsert: an existing document with that ID is replaced
	 * whole, otherwise a new one is created under it. The ID must be given, and
	 * the ID Metadata Field (if set) must match it. All checks run before
	 * embedding, so a rejected update costs no embeddings call and writes nothing.
	 */
	async addDocuments(documents: Document[], options?: ValkeyAddOptions): Promise<string[]> {
		let docs = documents;
		let addOptions = options;
		if (this.options.updateMode) {
			const checked = this.checkUpdate(documents, options?.ids);
			docs = checked.docs;
			// The library and the JSON write need text IDs; a number was turned into text.
			addOptions = { ...options, ids: checked.ids };
		}
		const normalized = normalizeDocumentMetadata(
			docs,
			this.options.metadataFields ?? [],
			this.options.storageType,
		);
		return await super.addDocuments(normalized, addOptions);
	}

	/** Update checks: every document needs an ID, and the ID Metadata Field follows it. */
	private checkUpdate(
		documents: Document[],
		rawIds: unknown[] | undefined,
	): { docs: Document[]; ids: string[] } {
		const ids = normalizeUpdateIds(rawIds);
		return {
			docs: documents.map((doc, index) => this.withIdField(doc, ids[index], index + 1)),
			ids,
		};
	}

	/** Fills a missing ID Metadata Field with the Update ID, and rejects a different one. */
	private withIdField(doc: Document, id: string | undefined, position: number): Document {
		const field = this.options.idField;
		if (!field || id === undefined) return doc;
		const bare = stripKeyPrefix(id, this.keyPrefix);
		const stored = readDocumentId(doc, field, position);
		if (stored === undefined) {
			return new Document({ ...doc, metadata: { ...(doc.metadata ?? {}), [field]: bare } });
		}
		if (stripKeyPrefix(stored, this.keyPrefix) !== bare) {
			throw new ValkeyUserError(
				`Update ID "${bare}" does not match metadata field "${field}" ("${stripKeyPrefix(stored, this.keyPrefix)}"). Use the same ID in both, or remove "${field}" from the metadata.`,
				'invalid-id',
			);
		}
		return doc;
	}

	/**
	 * False only when the server says the index does not exist. A server without
	 * ValkeySearch gives a ValkeyUserError ('search-module-missing'). Any other
	 * failure (timeout, NOAUTH, NOPERM, connection loss) is rethrown unchanged.
	 * The library version returns false for every error.
	 */
	async checkIndexExists(): Promise<boolean> {
		return (await readIndexInfo(this.options.client, this.indexName)) !== null;
	}

	/**
	 * This store never creates an index: Insert owns index creation. The library's
	 * addVectors calls this before writing HASH documents. If the index is gone,
	 * fail with the same error as the check in addVectors, instead of creating an
	 * index with default HNSW/COSINE settings.
	 */
	async createIndex(): Promise<void> {
		if (!(await this.checkIndexExists())) throw missingIndexError(this.indexName);
	}

	/**
	 * Same checks as Insert before anything is written. Without the dimension
	 * check, a vector of the wrong size would be stored but never indexed, so
	 * the document would silently drop out of search.
	 *
	 * The index is checked again here because it may have been dropped after
	 * this store was built, for example by another execution's Delete Index and
	 * Documents. Update fails then, rather than letting the library recreate the
	 * index with settings that need not match the dropped one. For HASH, the
	 * library's addVectors would recreate it through createIndex, so createIndex
	 * is overridden to throw. If the index is dropped between the check and the
	 * write, the keys are written with no index, but an index is never recreated.
	 */
	async addVectors(
		vectors: number[][],
		documents: Document[],
		options?: ValkeyAddOptions,
	): Promise<string[]> {
		const normalized = normalizeDocumentMetadata(
			documents,
			this.options.metadataFields ?? [],
			this.options.storageType,
		);
		for (const vector of vectors) {
			assertDimension(this.indexName, this.options.indexDimension, vector.length);
		}
		// A NaN or Infinity value would be stored as null (JSON) or rejected late (HASH).
		assertFiniteVectors(vectors, this.options.indexDimension);
		if (!(await this.checkIndexExists())) throw missingIndexError(this.indexName);
		if (this.options.storageType === 'JSON') {
			// The index exists (checked above). Update never creates an index.
			return await addJsonVectors(
				this.options.client,
				{
					indexName: this.indexName,
					keyPrefix: this.keyPrefix,
					contentKey: this.contentKey,
					metadataKey: this.metadataKey,
					vectorKey: this.vectorKey,
					metric: this.options.metric ?? 'COSINE',
					algorithm: 'HNSW',
					createIndex: false,
					ttl: this.ttl,
				},
				vectors,
				withOwnMetadata(normalized),
				options?.ids,
				this.options.metadataFields ?? [],
			);
		}
		return await super.addVectors(vectors, withOwnMetadata(normalized), options);
	}

	async similaritySearchVectorWithScore(query: number[], k: number): Promise<[Document, number][]> {
		// Callers may pass a filter argument; it is deliberately not a parameter here.
		assertDimension(this.indexName, this.options.indexDimension, query.length);
		if (this.options.storageType === 'JSON') {
			// Same query as for HASH: the JSON index has the same attribute names
			// (`metadata_<name>`, the vector key), so the library builds the filter.
			// Only the returned fields differ: they are JSON paths.
			const [queryString] = buildCustomQuery(query, k, this.options.metadataFilter, {
				customSchema: this.customSchema,
				metadataKey: this.metadataKey,
				vectorKey: this.vectorKey,
				contentKey: this.contentKey,
			});
			return await searchJson(
				this.options.client,
				{
					indexName: this.indexName,
					keyPrefix: this.keyPrefix,
					contentKey: this.contentKey,
					metadataKey: this.metadataKey,
				},
				queryString,
				getFloat32Buffer(query),
				k,
			);
		}
		// valkey-search 1.0.3 in cluster mode returns KNN results farthest first,
		// so the order is set here and not left to the server or the library.
		return sortNearestFirst(
			await this.similaritySearchVectorWithScoreAndMetadata(query, k, this.options.metadataFilter),
		);
	}

	closeClient(): void {
		this.options.client.close();
	}
}
