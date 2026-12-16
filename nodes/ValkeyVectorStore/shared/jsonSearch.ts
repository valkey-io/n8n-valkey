import { Document } from '@langchain/core/documents';
import { GlideFt } from '@valkey/valkey-glide';

import type { ValkeyClient } from './client';
import { jsonPath } from './indexSchema';

/** The alias of the KNN distance in the query, the same one the library uses for HASH. */
export const SCORE_FIELD = 'vector_score';

/** Settings of a JSON search. */
export interface JsonSearchConfig {
	indexName: string;
	keyPrefix: string;
	contentKey: string;
	metadataKey: string;
}

type SearchReply = Awaited<ReturnType<typeof GlideFt.search>>;

function asText(value: unknown): string {
	if (value === undefined || value === null) return '';
	if (Buffer.isBuffer(value)) return value.toString('utf8');
	return String(value);
}

/**
 * valkey-search returns a JSON string value as its JSON-encoded body without
 * the outer quotes (`q"uote` comes back as `q\"uote`, checked on 1.0.3), and
 * leaves out an empty string. Decodes it; falls back to the raw text.
 */
function decodeJsonString(raw: string): string {
	try {
		const decoded: unknown = JSON.parse(`"${raw}"`);
		return typeof decoded === 'string' ? decoded : raw;
	} catch {
		return raw;
	}
}

/** The JSON paths a JSON search returns for each hit: the metadata object, the content and the score. */
export function jsonReturnFields(config: Pick<JsonSearchConfig, 'contentKey' | 'metadataKey'>) {
	return [
		{ fieldIdentifier: jsonPath(config.metadataKey) },
		{ fieldIdentifier: jsonPath(config.contentKey) },
		{ fieldIdentifier: SCORE_FIELD },
	];
}

/**
 * Parses an FT.SEARCH reply for a JSON index into document and distance
 * pairs, nearest first. The reply has the JSON paths as field names
 * (`$.metadata`, `$.content`) and `vector_score` for the distance. Documents
 * without a score are skipped. The sort is stable, so equal scores keep the
 * order the server returned them in.
 */
export function parseJsonSearchResults(
	results: SearchReply,
	config: Pick<JsonSearchConfig, 'keyPrefix' | 'contentKey' | 'metadataKey'>,
): [Document, number][] {
	const found: [Document, number][] = [];
	const hits = Array.isArray(results) && results.length > 1 ? results[1] : undefined;
	if (!Array.isArray(hits)) return found;
	const metadataPath = jsonPath(config.metadataKey);
	const contentPath = jsonPath(config.contentKey);
	for (const hit of hits) {
		if (!Array.isArray(hit?.value)) continue;
		const fields: Record<string, unknown> = {};
		for (const field of hit.value) {
			if (field?.key !== undefined && field?.value !== undefined) {
				fields[asText(field.key)] = field.value;
			}
		}
		if (fields[SCORE_FIELD] === undefined) continue;
		let metadata: Record<string, unknown> = {};
		try {
			const parsed: unknown = JSON.parse(asText(fields[metadataPath]) || '{}');
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				metadata = parsed as Record<string, unknown>;
			}
		} catch {
			metadata = {};
		}
		const key = hit.key !== undefined ? asText(hit.key) : undefined;
		found.push([
			new Document({
				id:
					key !== undefined && key.startsWith(config.keyPrefix)
						? key.slice(config.keyPrefix.length)
						: key,
				pageContent: decodeJsonString(asText(fields[contentPath])),
				metadata,
			}),
			Number(asText(fields[SCORE_FIELD])),
		]);
	}
	return sortNearestFirst(found);
}

/**
 * Sorts results by distance, nearest first. valkey-search 1.0.3 in cluster
 * mode returns KNN results farthest first, so the client always sorts. The
 * sort is stable: equal scores keep their order.
 */
export function sortNearestFirst<T>(results: [T, number][]): [T, number][] {
	return results
		.map((entry, index) => ({ entry, index }))
		.sort((a, b) => a.entry[1] - b.entry[1] || a.index - b.index)
		.map(({ entry }) => entry);
}

/** Runs the KNN query on a JSON index and parses the reply. */
export async function searchJson(
	client: ValkeyClient,
	config: JsonSearchConfig,
	queryString: string,
	vector: Buffer,
	k: number,
): Promise<[Document, number][]> {
	const reply = await GlideFt.search(client, config.indexName, queryString, {
		params: [{ key: 'vector', value: vector }],
		returnFields: jsonReturnFields(config),
		limit: { offset: 0, count: k },
		dialect: 2,
	});
	return parseJsonSearchResults(reply, config);
}
