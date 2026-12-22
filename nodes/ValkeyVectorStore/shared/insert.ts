import { Document } from '@langchain/core/documents';
import type { EmbeddingsInterface } from '@langchain/core/embeddings';
import { ValkeyVectorStore as LangchainValkeyVectorStore } from '@langchain/valkey';

import type { ValkeyClient } from './client';
import { clearIndex } from './clearIndex';
import type { InsertConfig } from './config';
import { toCompatibilityConfig, toLibraryConfig, validateMetadataKey } from './config';
import { ValkeyUserError, classifyFtError, messageOf } from './errors';
import { hasOwn, toCustomSchema } from './filters';
import {
	assertCompatible,
	assertFiniteVectors,
	metadataFields,
	readIndexInfo,
} from './indexSchema';
import type { IndexInfo, MetadataField, StorageType } from './indexSchema';
import { addJsonVectors } from './jsonWrite';

/** Per-execution state shared by the factory's batch calls to populateVectorStore. */
export interface InsertState {
	cleared: boolean;
	/** Key prefixes Delete Index and Documents deleted under, for error messages. */
	clearedPrefixes: string[];
	/** Number of keys Delete Index and Documents deleted, for the log and error messages. */
	deletedKeys: number;
	written: number;
	/** IDs already used in this execution (ID Metadata Field), without the key prefix. */
	seenIds: Set<string>;
}

export function newInsertState(): InsertState {
	return { cleared: false, clearedPrefixes: [], deletedKeys: 0, written: 0, seenIds: new Set() };
}

export interface InsertDeps {
	openClient: () => Promise<ValkeyClient>;
	readInfo: (client: ValkeyClient, indexName: string) => Promise<IndexInfo | null>;
	clear: (client: ValkeyClient, indexName: string, keyPrefixes: string[]) => Promise<number>;
	/** Receives one message when Delete Index and Documents has deleted the documents. */
	log?: (message: string) => void;
	/**
	 * `fields` are the metadata fields to write as separate hash fields (or, for
	 * Storage Type JSON, the indexed fields): those of the existing index, or the
	 * declared fields when the index is created. With Storage Type JSON the
	 * documents are written with JSON.SET and the index is created ON JSON.
	 */
	addVectors: (
		client: ValkeyClient,
		config: InsertConfig,
		embeddings: EmbeddingsInterface,
		vectors: number[][],
		documents: Document[],
		ids: string[] | undefined,
		fields: MetadataField[],
	) => Promise<void>;
}

export const defaultInsertDeps = (
	openClient: () => Promise<ValkeyClient>,
	log?: (message: string) => void,
): InsertDeps => ({
	openClient,
	log,
	readInfo: async (client, indexName) => await readIndexInfo(client, indexName),
	clear: async (client, indexName, keyPrefixes) => await clearIndex(client, indexName, keyPrefixes),
	addVectors: async (client, config, embeddings, vectors, documents, ids, fields) => {
		if (config.storageType === 'JSON') {
			await addJsonVectors(
				client,
				{
					indexName: config.indexName,
					keyPrefix: config.keyPrefix,
					contentKey: config.contentKey,
					metadataKey: config.metadataKey,
					vectorKey: config.vectorKey,
					metric: config.metric,
					algorithm: config.algorithm as 'HNSW' | 'FLAT',
					ttl: config.ttl,
				},
				vectors,
				withOwnMetadata(documents),
				ids,
				fields,
			);
			return;
		}
		const store = new LangchainValkeyVectorStore(embeddings, {
			...toLibraryConfig(config),
			valkeyClient: client,
			indexOptions: { ALGORITHM: config.algorithm, DISTANCE_METRIC: config.metric },
			ttl: config.ttl,
			customSchema: fields.length ? toCustomSchema(fields) : undefined,
		});
		await store.addVectors(vectors, withOwnMetadata(documents), ids ? { ids } : undefined);
	},
});

/**
 * Copies each document's metadata into an object with no prototype, so the
 * library's `metadata[fieldName]` lookups see only the document's own keys.
 * Without it, a schema field named like an Object.prototype member
 * (`constructor`, `toString`) reads the inherited member on documents that do
 * not have the field, and the library rejects them.
 */
export function withOwnMetadata(documents: Document[]): Document[] {
	return documents.map((doc) => {
		const metadata = Object.assign(Object.create(null) as Record<string, unknown>, doc.metadata);
		return new Document({ pageContent: doc.pageContent, metadata, id: doc.id });
	});
}

/** An ID without the key prefix, the form the library returns and the node compares. */
export function stripKeyPrefix(id: string, keyPrefix: string): string {
	return id.startsWith(keyPrefix) ? id.slice(keyPrefix.length) : id;
}

/**
 * Reads a document's ID from the ID Metadata Field: undefined when the field is
 * missing, otherwise a non-blank string or finite number as text. Values are not
 * trimmed, so "a" and "a " are different IDs; 1 and "1" are the same ID.
 */
export function readDocumentId(doc: Document, field: string, position: number): string | undefined {
	const value = (doc.metadata ?? {})[field] as unknown;
	if (value === undefined || value === null) return undefined;
	const valid =
		(typeof value === 'string' && value.trim() !== '') ||
		(typeof value === 'number' && Number.isFinite(value));
	if (!valid) {
		throw new ValkeyUserError(
			`Document ${position}: metadata field "${field}" (ID Metadata Field) has value ${describe(value)}. IDs must be non-empty strings or numbers.`,
			'invalid-id',
		);
	}
	return String(value);
}

/**
 * IDs for one batch, checked against the IDs earlier batches of the same
 * execution used. A missing ID is an error rather than a random fallback, so a
 * mistyped field name or a forgotten loader mapping is caught. A repeated ID
 * means a text splitter made several chunks of one document, or two items
 * share an ID; either way one would overwrite the other.
 */
function batchIds(documents: Document[], config: InsertConfig, state: InsertState): string[] {
	const field = config.idField as string;
	return documents.map((doc, index) => {
		const position = state.written + index + 1;
		const id = readDocumentId(doc, field, position);
		if (id === undefined) {
			throw new ValkeyUserError(
				`Document ${position}: metadata field "${field}" (ID Metadata Field) is missing. Map it in the Document Loader's metadata, or clear ID Metadata Field to use random IDs.`,
				'invalid-id',
			);
		}
		const bare = stripKeyPrefix(id, config.keyPrefix);
		if (state.seenIds.has(bare)) {
			throw new ValkeyUserError(
				`ID "${bare}" appears in more than one document. With ID Metadata Field set, each document needs a unique ID: remove the text splitter, or make the IDs unique.`,
				'invalid-id',
			);
		}
		state.seenIds.add(bare);
		return id;
	});
}

export function describe(value: unknown): string {
	if (typeof value === 'string') return `"${value}"`;
	// JSON.stringify throws for a bigint.
	const text = typeof value === 'bigint' ? value.toString() : JSON.stringify(value);
	return `${text} (${typeof value})`;
}

/** Text that holds a plain decimal number: no hex, no separators, no NaN or Infinity. */
const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/**
 * Returns the documents with NUMERIC values given as plain-number text (such
 * as the fixed text `2024` of a Document Loader) converted to numbers, after
 * the same checks as validateDocumentMetadata. A changed document is a copy;
 * the caller's documents are never changed, and an unchanged document is the
 * same object.
 */
export function normalizeDocumentMetadata(
	documents: Document[],
	declared: MetadataField[],
	storageType?: StorageType,
	offset = 0,
): Document[] {
	const numeric = declared.filter((field) => field.type === 'NUMERIC');
	let result = documents;
	if (numeric.length > 0) {
		result = documents.map((doc) => {
			const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
			let changed: Record<string, unknown> | undefined;
			for (const field of numeric) {
				const value = hasOwn(metadata, field.name) ? metadata[field.name] : undefined;
				if (typeof value !== 'string') continue;
				const text = value.trim();
				const converted = PLAIN_NUMBER.test(text) ? Number(text) : Number.NaN;
				if (!Number.isFinite(converted)) continue;
				changed ??= { ...metadata };
				changed[field.name] = converted;
			}
			return changed ? new Document({ ...doc, metadata: changed }) : doc;
		});
	}
	validateDocumentMetadata(result, declared, storageType, offset);
	return result;
}

/**
 * Checks declared fields before anything is embedded or written, with a
 * message naming the document, field and value.
 */
export function validateDocumentMetadata(
	documents: Document[],
	declared: MetadataField[],
	storageType?: StorageType,
	offset = 0,
): void {
	if (declared.length === 0) return;
	documents.forEach((doc, index) => {
		const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
		for (const field of declared) {
			// Only the document's own keys: an inherited `constructor` is not a value.
			const value = hasOwn(metadata, field.name) ? metadata[field.name] : undefined;
			if (value === undefined || value === null) continue;
			if (field.type === 'NUMERIC' && (typeof value !== 'number' || !Number.isFinite(value))) {
				throw new ValkeyUserError(
					`Document ${offset + index + 1}: metadata field "${field.name}" is declared NUMERIC but has value ${describe(value)}.${
						typeof value === 'string'
							? ' Use a number or text that holds a plain number, for example 2024 or 12.5.'
							: ''
					}`,
					'invalid-metadata',
				);
			}
			if (field.type === 'TAG') {
				if (typeof value === 'string') continue;
				if (storageType === 'JSON' && Array.isArray(value)) {
					// valkey-search 1.0.3 and 1.2.1 store a JSON array at a TAG path, but a
					// TAG filter finds nothing and no error is given (observed 2026-12-16
					// on standalone servers), so refuse it.
					throw new ValkeyUserError(
						`Document ${offset + index + 1}: metadata field "${field.name}" is indexed as TAG and has an array value. With Storage Type JSON a TAG array cannot be searched. Use a string instead; a comma-separated string such as "a,b" is indexed as the tags a and b. Or use Storage Type HASH.`,
						'invalid-metadata',
					);
				}
				if (!Array.isArray(value)) {
					throw new ValkeyUserError(
						`Document ${offset + index + 1}: metadata field "${field.name}" is declared TAG but has value ${describe(value)}. TAG values must be strings or arrays of strings.`,
						'invalid-metadata',
					);
				}
				// The library joins array elements with String(), so an object
				// would be indexed as the tag "[object Object]".
				const position = value.findIndex((element) => typeof element !== 'string');
				if (position !== -1) {
					throw new ValkeyUserError(
						`Document ${offset + index + 1}: metadata field "${field.name}" is declared TAG but element ${position + 1} of its array is ${describe(value[position])}. TAG values must be strings or arrays of strings.`,
						'invalid-metadata',
					);
				}
			}
		}
	});
}

/**
 * Prefixes whose keys Delete Index and Documents deletes. An existing index is
 * cleared by the prefixes it was built with, so a changed Key Prefix setting
 * cannot leave its documents behind. Without an index (for example one dropped
 * by hand), the configured prefix is used. Nothing proves that those keys
 * belong to this node, and a prefix is a plain string match (`kb` also matches
 * `kb2:*`), so that prefix must end in a separator.
 */
function prefixesToClear(
	existingPrefixes: string[] | undefined,
	configuredPrefix: string,
	indexName: string,
): string[] {
	if (existingPrefixes?.length) return [...new Set(existingPrefixes)];
	if (/[A-Za-z0-9]$/.test(configuredPrefix)) {
		throw new ValkeyUserError(
			`Delete Index and Documents cannot find index "${indexName}", so it would delete every key that starts with the Key Prefix "${configuredPrefix}", which can include keys of other indexes or applications. Nothing was deleted. End the Key Prefix with a separator such as ":" (for example "${configuredPrefix}:").`,
			'clear-index-failed',
		);
	}
	return [configuredPrefix];
}

function partialWriteContext(state: InsertState, writing: boolean): string {
	const parts: string[] = [];
	if (state.cleared) {
		const where = state.clearedPrefixes.length
			? ` (deleted ${state.deletedKeys} key(s) under ${state.clearedPrefixes.map((p) => `"${p}"`).join(', ')})`
			: '';
		parts.push(
			`The index was cleared before this insert${where}, so its previous documents are gone.`,
		);
	}
	if (state.written > 0) {
		parts.push(`${state.written} document(s) were written in earlier batches.`);
	}
	if (writing) {
		parts.push('Part of the failing batch may also have been written.');
	}
	return parts.join(' ');
}

/**
 * Inserts one batch from the factory: embed, clear once per execution if
 * requested, check the existing index, then write.
 */
export async function insertBatch(
	config: InsertConfig,
	embeddings: EmbeddingsInterface,
	documents: Document[],
	state: InsertState,
	deps: InsertDeps,
): Promise<void> {
	if (documents.length === 0) return;

	validateMetadataKey(config.metadataKey);

	// Everything below runs inside one try, so a failure on a later batch (an ID
	// error, an embeddings rate limit, a connection error) says what earlier
	// batches of this execution already did.
	let writing = false;
	// Set once connected, so the finally block closes only a client that was opened.
	let openedClient: ValkeyClient | undefined;
	try {
		// Documents to write: NUMERIC values given as plain-number text are numbers.
		let docs = normalizeDocumentMetadata(
			documents,
			config.declaredFields,
			config.storageType,
			state.written,
		);
		const ids = config.idField ? batchIds(documents, config, state) : undefined;

		// Embed first: the most likely failure (the embeddings API) then happens
		// before Delete Index and Documents has deleted anything.
		const vectors = await embeddings.embedDocuments(documents.map((d) => d.pageContent));
		if (vectors.length !== documents.length || !vectors[0]?.length) {
			throw new ValkeyUserError(
				`The embeddings model returned ${vectors.length} vector(s) for ${documents.length} document(s).`,
				'embeddings-response',
			);
		}
		const dimension = vectors[0].length;
		// Check every vector, not only the first: a later empty, wrong-length or
		// NaN vector would otherwise pass here and only fail in the library's
		// write, after Delete Index and Documents has already deleted the index.
		assertFiniteVectors(vectors, dimension, state.written);

		const client = await deps.openClient();
		openedClient = client;
		if (config.clearIndex && !state.cleared) {
			// Read the index before dropping it: its own prefixes say which keys
			// are its documents, whatever Key Prefix is configured now.
			const existing = await deps.readInfo(client, config.indexName);
			const prefixes = prefixesToClear(existing?.prefixes, config.keyPrefix, config.indexName);
			const deleted = await deps.clear(client, config.indexName, prefixes);
			state.cleared = true;
			state.clearedPrefixes = prefixes;
			state.deletedKeys = deleted;
			deps.log?.(
				`Deleted ${deleted} key(s) under ${prefixes.map((p) => `"${p}"`).join(', ')} and dropped index "${config.indexName}" (Delete Index and Documents).`,
			);
		}

		// Returns the metadata fields to write. An existing index decides them:
		// writing only the declared ones would leave its other indexed fields
		// out of the hash, so those documents would no longer match filters on
		// them. Declared fields are used only when the index is created.
		const check = async (): Promise<MetadataField[]> => {
			const info = await deps.readInfo(client, config.indexName);
			if (!info) return config.declaredFields;
			assertCompatible(
				info,
				{ ...toCompatibilityConfig(config), dimension, declaredFields: config.declaredFields },
				'insert',
			);
			const fields = metadataFields(info, config.metadataKey);
			docs = normalizeDocumentMetadata(docs, fields, config.storageType, state.written);
			return fields;
		};
		let fields = await check();

		writing = true;
		try {
			await deps.addVectors(client, config, embeddings, vectors, docs, ids, fields);
		} catch (error) {
			// Another execution created the index between our FT.INFO and the
			// library's FT.CREATE. Check the index it created, then retry once.
			if (classifyFtError(error) !== 'index-exists') throw error;
			writing = false;
			fields = await check();
			writing = true;
			await deps.addVectors(client, config, embeddings, vectors, docs, ids, fields);
		}
		state.written += documents.length;
	} catch (error) {
		const context = partialWriteContext(state, writing);
		if (!context) throw error;
		const wrapped = new ValkeyUserError(`${messageOf(error)} ${context}`, 'partial-write');
		wrapped.cause = error;
		throw wrapped;
	} finally {
		openedClient?.close();
	}
}
