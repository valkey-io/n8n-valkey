import { Document } from '@langchain/core/documents';
import { GlideFt } from '@valkey/valkey-glide';

import type { ValkeyClient } from './client';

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
 * The JSON path of the whole document. A search returns the document as one
 * JSON text and the node reads content and metadata from it. A string field
 * returned alone is not the same on all servers: valkey-search 1.0.3 returns
 * it JSON-encoded without the outer quotes (and leaves out an empty string),
 * 1.2.1 returns it unchanged (checked live on both). The whole document is the
 * same on both. The reply therefore includes the embedding; this is a known
 * cost (see the README, Limits of JSON storage).
 */
const DOCUMENT_PATH = '$';

/** The JSON paths a JSON search returns for each hit: the whole document and the score. */
export function jsonReturnFields() {
	return [{ fieldIdentifier: DOCUMENT_PATH }, { fieldIdentifier: SCORE_FIELD }];
}

/**
 * Parses an FT.SEARCH reply for a JSON index into document and distance
 * pairs, nearest first. The reply has the whole document as JSON text under
 * the field `$` and `vector_score` for the distance. Documents without a
 * score, or whose `$` is missing, not valid JSON or not a JSON object, are
 * skipped. The sort is stable, so equal scores keep the
 * order the server returned them in.
 */
export function parseJsonSearchResults(
	results: SearchReply,
	config: Pick<JsonSearchConfig, 'keyPrefix' | 'contentKey' | 'metadataKey'>,
): [Document, number][] {
	const found: [Document, number][] = [];
	const hits = Array.isArray(results) && results.length > 1 ? results[1] : undefined;
	if (!Array.isArray(hits)) return found;
	for (const hit of hits) {
		if (!Array.isArray(hit?.value)) continue;
		const fields: Record<string, unknown> = {};
		for (const field of hit.value) {
			if (field?.key !== undefined && field?.value !== undefined) {
				fields[asText(field.key)] = field.value;
			}
		}
		if (fields[SCORE_FIELD] === undefined) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(asText(fields[DOCUMENT_PATH]));
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
		const stored = parsed as Record<string, unknown>;
		const rawMetadata = stored[config.metadataKey];
		const metadata =
			rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)
				? (rawMetadata as Record<string, unknown>)
				: {};
		const content = stored[config.contentKey];
		const key = hit.key !== undefined ? asText(hit.key) : undefined;
		found.push([
			new Document({
				id:
					key !== undefined && key.startsWith(config.keyPrefix)
						? key.slice(config.keyPrefix.length)
						: key,
				pageContent: typeof content === 'string' ? content : '',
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
		returnFields: jsonReturnFields(),
		limit: { offset: 0, count: k },
		dialect: 2,
	});
	return parseJsonSearchResults(reply, config);
}
