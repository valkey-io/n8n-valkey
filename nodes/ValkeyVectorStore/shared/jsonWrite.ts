import { randomUUID } from 'node:crypto';

import type { Document } from '@langchain/core/documents';
import { Batch, ClusterBatch, GlideClusterClient, GlideFt } from '@valkey/valkey-glide';

import type { ValkeyClient } from './client';
import { buildJsonIndexDefinition } from './indexSchema';
import type { DistanceMetric, MetadataField } from './indexSchema';

/** How long index creation waits on a cluster for every primary to have the new index. */
const INDEX_WAIT_TIMEOUT_MS = 10_000;
const INDEX_WAIT_RETRY_MS = 10;

/** Settings of a JSON write: the store settings plus the index creation settings. */
export interface JsonWriteConfig {
	indexName: string;
	keyPrefix: string;
	contentKey: string;
	metadataKey: string;
	vectorKey: string;
	metric: DistanceMetric;
	algorithm: 'HNSW' | 'FLAT';
	ttl?: number;
	/** Create the index if it is missing. Default true. Update sets false: it never recreates an index. */
	createIndex?: boolean;
	/** Number of documents written in one batch. */
	batchSize?: number;
}

/** A key for an ID: the ID itself when it already has the key prefix, as the library does for HASH. */
export function toJsonKey(id: string, keyPrefix: string): string {
	return id.startsWith(keyPrefix) ? id : `${keyPrefix}${id}`;
}

/** The JSON document of one entry: content, metadata object and embedding as a number array. */
export function buildJsonDocument(
	config: Pick<JsonWriteConfig, 'contentKey' | 'metadataKey' | 'vectorKey'>,
	vector: number[],
	document: Document,
): string {
	return JSON.stringify({
		[config.vectorKey]: vector,
		[config.contentKey]: document.pageContent || '',
		[config.metadataKey]: document.metadata ?? {},
	});
}

async function indexExists(client: ValkeyClient, indexName: string): Promise<boolean> {
	try {
		await GlideFt.info(client, indexName);
		return true;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes('unknown command')) {
			throw new Error(
				'Failed to run FT.INFO command. Please ensure that you are running a Valkey server',
			);
		}
		return false;
	}
}

/**
 * Returns the addresses of the primaries that are not failed, from
 * `CLUSTER NODES` on one random node (same parsing as @langchain/valkey).
 */
async function clusterPrimaries(
	client: GlideClusterClient,
): Promise<Array<{ host: string; port: number }>> {
	const reply = await client.customCommand(['CLUSTER', 'NODES'], { route: 'randomNode' });
	const primaries: Array<{ host: string; port: number }> = [];
	for (const line of String(reply).split('\n')) {
		const parts = line.trim().split(' ');
		if (parts.length < 3) continue;
		const flags = parts[2].split(',');
		if (!flags.includes('master') || flags.includes('fail')) continue;
		const address = parts[1].split('@')[0];
		const sep = address.lastIndexOf(':');
		primaries.push({ host: address.slice(0, sep), port: Number(address.slice(sep + 1)) });
	}
	return primaries;
}

/**
 * Waits until every primary has the index FT.CREATE made. On a valkey-search
 * 1.0.3 coordinator cluster FT.CREATE returns before the other primaries have
 * the index, and a key written to a primary before then stays unsearchable
 * for some seconds. The library does the same wait for HASH.
 */
async function waitForIndexOnAllPrimaries(
	client: GlideClusterClient,
	indexName: string,
	timeoutMs = INDEX_WAIT_TIMEOUT_MS,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (const { host, port } of await clusterPrimaries(client)) {
		for (;;) {
			try {
				await client.customCommand(['FT.INFO', indexName], {
					route: { type: 'routeByAddress', host, port },
				});
				break;
			} catch (error) {
				if (Date.now() >= deadline) {
					const last = error instanceof Error ? error.message : String(error);
					throw new Error(
						`Index "${indexName}" is not on primary ${host}:${port} ${timeoutMs} ms after FT.CREATE (last error: ${last}).`,
					);
				}
				await new Promise((resolve) => setTimeout(resolve, INDEX_WAIT_RETRY_MS));
			}
		}
	}
}

/**
 * Creates the JSON index if it does not exist. Throws the server's error when
 * another execution creates it first (the caller retries on "already exists").
 */
export async function createJsonIndex(
	client: ValkeyClient,
	config: JsonWriteConfig,
	dimension: number,
	fields: MetadataField[],
): Promise<void> {
	if (await indexExists(client, config.indexName)) return;
	const { schema, options } = buildJsonIndexDefinition({
		keyPrefix: config.keyPrefix,
		vectorKey: config.vectorKey,
		metadataKey: config.metadataKey,
		metric: config.metric,
		dimension,
		algorithm: config.algorithm,
		fields,
	});
	await GlideFt.create(client, config.indexName, schema, options);
	if (client instanceof GlideClusterClient) {
		await waitForIndexOnAllPrimaries(client, config.indexName);
	}
}

/**
 * Writes documents as JSON documents with JSON.SET, creating the JSON index
 * first if needed. Like the HASH path: with IDs, the key is deleted first so
 * the document is replaced whole (also when the old key held another type), a
 * TTL is set with EXPIRE, and writes go out in non-atomic batches (one per
 * `batchSize` documents; a cluster batch spans slots).
 * Returns the IDs written, without the key prefix.
 */
export async function addJsonVectors(
	client: ValkeyClient,
	config: JsonWriteConfig,
	vectors: number[][],
	documents: Document[],
	ids: string[] | undefined,
	fields: MetadataField[],
): Promise<string[]> {
	if (!vectors.length || !vectors[0].length) throw new Error('No vectors provided');
	if (documents.length !== vectors.length) {
		throw new Error(
			`addVectors: documents.length (${documents.length}) does not match vectors.length (${vectors.length}).`,
		);
	}
	if (ids && ids.length !== vectors.length) {
		throw new Error(
			`addVectors: ids.length (${ids.length}) does not match vectors.length (${vectors.length}).`,
		);
	}
	const dimension = vectors[0].length;

	if (config.createIndex !== false) await createJsonIndex(client, config, dimension, fields);

	const batchSize = config.batchSize ?? 1000;
	const written: string[] = [];
	let pending: Array<{ key: string; json: string }> = [];
	const flush = async () => {
		const queue = <B extends Batch | ClusterBatch>(batch: B): B => {
			for (const { key, json } of pending) {
				if (ids) batch.del([key]);
				batch.customCommand(['JSON.SET', key, '$', json]);
				if (config.ttl) batch.expire(key, config.ttl);
			}
			return batch;
		};
		if (client instanceof GlideClusterClient) {
			await client.exec(queue(new ClusterBatch(false)), true);
		} else {
			await client.exec(queue(new Batch(false)), true);
		}
		pending = [];
	};

	for (let index = 0; index < vectors.length; index += 1) {
		const key = ids
			? toJsonKey(ids[index], config.keyPrefix)
			: `${config.keyPrefix}${randomUUID()}`;
		written.push(key.startsWith(config.keyPrefix) ? key.slice(config.keyPrefix.length) : key);
		pending.push({ key, json: buildJsonDocument(config, vectors[index], documents[index]) });
		if (pending.length >= batchSize || index === vectors.length - 1) await flush();
	}
	return written;
}
