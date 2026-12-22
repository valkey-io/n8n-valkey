import { Document } from '@langchain/core/documents';
import { Batch, GlideFt } from '@valkey/valkey-glide';

import type { InsertConfig } from '../nodes/ValkeyVectorStore/shared/config';
import { VectorAlgorithms } from '@langchain/valkey';
import {
	assertFiniteVectors,
	normalizeIndexInfo,
} from '../nodes/ValkeyVectorStore/shared/indexSchema';
import type { IndexInfo, MetadataField } from '../nodes/ValkeyVectorStore/shared/indexSchema';
import {
	defaultInsertDeps,
	insertBatch,
	newInsertState,
	normalizeDocumentMetadata,
	validateDocumentMetadata,
	withOwnMetadata,
} from '../nodes/ValkeyVectorStore/shared/insert';
import type { InsertDeps } from '../nodes/ValkeyVectorStore/shared/insert';
import { HASH_INDEX, RECORDED_JSON_INDEX_1_2 } from './fixtures/ftInfo';

const baseConfig: InsertConfig = {
	indexName: 'kb',
	keyPrefix: 'doc:kb:',
	contentKey: 'content',
	metadataKey: 'metadata',
	vectorKey: 'content_vector',
	metric: 'COSINE',
	algorithm: VectorAlgorithms.HNSW,
	clearIndex: false,
	declaredFields: [],
};

const docs = (n: number, metadata: Record<string, unknown> = {}) =>
	Array.from({ length: n }, (_, i) => new Document({ pageContent: `doc ${i}`, metadata }));

function embeddings(dimension = 1536, fail?: Error) {
	return {
		embedDocuments: jest.fn(async (texts: string[]) => {
			if (fail) throw fail;
			return texts.map(() => new Array(dimension).fill(0.1));
		}),
		embedQuery: jest.fn(),
	};
}

/** Simulates a server: the index exists once something has been written or after FT.CREATE. */
function fakeDeps(
	options: { info?: IndexInfo | null; addVectors?: InsertDeps['addVectors'] } = {},
) {
	const events: string[] = [];
	let info: IndexInfo | null = options.info === undefined ? null : options.info;
	const client = { close: jest.fn() };
	const deps: InsertDeps = {
		openClient: async () => client as never,
		readInfo: jest.fn(async () => info),
		clear: jest.fn(async () => {
			events.push('clear');
			info = null;
			return 0;
		}),
		addVectors:
			options.addVectors ??
			jest.fn(async (_c, _cfg, _e, vectors: number[][]) => {
				events.push(`write:${vectors.length}`);
				info = normalizeIndexInfo(HASH_INDEX);
			}),
	};
	return { deps, events, client };
}

describe('validateDocumentMetadata', () => {
	it('names the document, field and value for a non-numeric NUMERIC value', () => {
		expect(() =>
			validateDocumentMetadata(docs(1, { year: 'unknown' }), [{ name: 'year', type: 'NUMERIC' }]),
		).toThrow('Document 1: metadata field "year" is declared NUMERIC but has value "unknown"');
	});

	it('allows a missing declared field', () => {
		expect(() =>
			validateDocumentMetadata(docs(1, {}), [{ name: 'year', type: 'NUMERIC' }]),
		).not.toThrow();
	});

	it('rejects a non-string TAG value', () => {
		expect(() =>
			validateDocumentMetadata(docs(1, { page: 4 }), [{ name: 'page', type: 'TAG' }]),
		).toThrow('declared TAG but has value 4 (number)');
	});

	it('accepts a TAG array of strings', () => {
		expect(() =>
			validateDocumentMetadata(docs(1, { tags: ['news', 'sport'] }), [
				{ name: 'tags', type: 'TAG' },
			]),
		).not.toThrow();
	});

	it.each([
		['an object', ['ok', { a: 1 }], 'element 2 of its array is {"a":1} (object)'],
		['a nested array', [['a', 'b']], 'element 1 of its array is ["a","b"] (object)'],
		['a number', ['ok', 7], 'element 2 of its array is 7 (number)'],
		['a boolean', [true], 'element 1 of its array is true (boolean)'],
		['null', ['ok', null], 'element 2 of its array is null (object)'],
	])('rejects a TAG array that contains %s, naming the element', (_label, tags, message) => {
		const run = () => validateDocumentMetadata(docs(1, { tags }), [{ name: 'tags', type: 'TAG' }]);
		expect(run).toThrow(`Document 1: metadata field "tags" is declared TAG but ${message}`);
		expect(run).toThrow('TAG values must be strings or arrays of strings');
	});

	it('rejects a nested object as a TAG value', () => {
		expect(() =>
			validateDocumentMetadata(docs(1, { tags: { primary: 'news' } }), [
				{ name: 'tags', type: 'TAG' },
			]),
		).toThrow('declared TAG but has value {"primary":"news"} (object)');
	});

	it.each(['__proto__', 'constructor', 'toString'])(
		'allows a document without the field %s, instead of reading the inherited member',
		(name) => {
			expect(() =>
				validateDocumentMetadata(docs(1, { tenant: 'acme' }), [
					{ name, type: 'TAG' },
					{ name: 'year', type: 'NUMERIC' },
				]),
			).not.toThrow();
		},
	);

	it('checks a value the document sets for a field named constructor', () => {
		expect(() =>
			validateDocumentMetadata(docs(1, { constructor: 4 }), [{ name: 'constructor', type: 'TAG' }]),
		).toThrow('metadata field "constructor" is declared TAG but has value 4 (number)');
	});
});

describe('validateDocumentMetadata for Storage Type JSON', () => {
	it('rejects a TAG array and says what to do', () => {
		const run = () =>
			validateDocumentMetadata(docs(1, { tags: ['a'] }), [{ name: 'tags', type: 'TAG' }], 'JSON');
		expect(run).toThrow(
			'Document 1: metadata field "tags" is indexed as TAG and has an array value',
		);
		expect(run).toThrow('comma-separated string');
	});

	it('accepts a string TAG (also with commas) and a finite NUMERIC', () => {
		expect(() =>
			validateDocumentMetadata(
				docs(1, { tags: 'a,b', year: 2020 }),
				[
					{ name: 'tags', type: 'TAG' },
					{ name: 'year', type: 'NUMERIC' },
				],
				'JSON',
			),
		).not.toThrow();
	});

	it('still rejects a non-numeric NUMERIC value and a non-string TAG value', () => {
		expect(() =>
			validateDocumentMetadata(docs(1, { year: 'x' }), [{ name: 'year', type: 'NUMERIC' }], 'JSON'),
		).toThrow('declared NUMERIC');
		expect(() =>
			validateDocumentMetadata(docs(1, { page: 4 }), [{ name: 'page', type: 'TAG' }], 'JSON'),
		).toThrow('declared TAG but has value 4 (number)');
	});

	it('allows an array in a field that is not indexed', () => {
		expect(() => validateDocumentMetadata(docs(1, { other: ['a'] }), [], 'JSON')).not.toThrow();
	});
});

describe('normalizeDocumentMetadata', () => {
	const YEAR: MetadataField[] = [{ name: 'year', type: 'NUMERIC' }];
	const yearOf = (value: unknown, storage?: 'HASH' | 'JSON') =>
		normalizeDocumentMetadata(docs(1, { year: value }), YEAR, storage)[0].metadata.year;

	it.each([
		['2024', 2024],
		[' 12.5 ', 12.5],
		['12.5', 12.5],
		['-3', -3],
		['+3', 3],
		['1e3', 1000],
		['.5', 0.5],
		['5.', 5],
	])('converts the text %p to the number %p', (text, expected) => {
		expect(yearOf(text)).toBe(expected);
		expect(yearOf(text, 'JSON')).toBe(expected);
	});

	it.each([
		[''],
		['  '],
		['abc'],
		['NaN'],
		['Infinity'],
		['-Infinity'],
		['0x10'],
		['0b1'],
		['1_000'],
		['1,000'],
		['1e999'],
		[true],
		[{}],
		[[1]],
		[Number.NaN],
		[Number.POSITIVE_INFINITY],
	])('rejects %p for a NUMERIC field', (value) => {
		expect(() => yearOf(value)).toThrow('Document 1: metadata field "year" is declared NUMERIC');
	});

	it('names the plain-number rule for text that is not a number', () => {
		expect(() => yearOf('abc')).toThrow(
			'has value "abc". Use a number or text that holds a plain number, for example 2024 or 12.5.',
		);
	});

	it('leaves a numeric string at a TAG field and still rejects a number there', () => {
		const tag: MetadataField[] = [{ name: 'page', type: 'TAG' }];
		expect(normalizeDocumentMetadata(docs(1, { page: '4' }), tag)[0].metadata.page).toBe('4');
		expect(() => normalizeDocumentMetadata(docs(1, { page: 4 }), tag)).toThrow('declared TAG');
	});

	it('does not change the input documents and keeps unchanged documents as they are', () => {
		const changed = new Document({ pageContent: 'a', metadata: { year: '2024' } });
		const same = new Document({ pageContent: 'b', metadata: { year: 2020 } });
		const input = [changed, same];
		const result = normalizeDocumentMetadata(input, YEAR);
		expect(changed.metadata.year).toBe('2024');
		expect(result[0]).not.toBe(changed);
		expect(result[0].pageContent).toBe('a');
		expect(result[0].metadata.year).toBe(2024);
		expect(result[1]).toBe(same);
	});

	it('returns the same array when no declared field is NUMERIC', () => {
		const input = docs(2, { year: '2024' });
		expect(normalizeDocumentMetadata(input, [{ name: 'page', type: 'TAG' }])).toBe(input);
		expect(normalizeDocumentMetadata(input, [])).toBe(input);
	});
});

describe('insertBatch with NUMERIC text', () => {
	function written() {
		const seen: Document[][] = [];
		const result = fakeDeps({
			addVectors: jest.fn(async (...args: Parameters<InsertDeps['addVectors']>) => {
				seen.push(args[4]);
			}),
		});
		return { ...result, seen };
	}

	it.each([['HASH'], ['JSON']] as const)(
		'passes numbers to addVectors for declared fields (%s)',
		async (storageType) => {
			const { deps, seen } = written();
			const input = docs(1, { year: '2024' });
			const config = {
				...baseConfig,
				storageType,
				declaredFields: [{ name: 'year', type: 'NUMERIC' as const }],
			};
			await insertBatch(config, embeddings(), input, newInsertState(), deps);
			expect(seen[0][0].metadata.year).toBe(2024);
			expect(input[0].metadata.year).toBe('2024');
		},
	);

	it('converts for a NUMERIC field that only the existing index defines', async () => {
		const { deps, seen } = written();
		(deps.readInfo as jest.Mock).mockResolvedValue(normalizeIndexInfo(HASH_INDEX));
		await insertBatch(
			baseConfig,
			embeddings(),
			docs(1, { source: 'a', year: ' 2024 ' }),
			newInsertState(),
			deps,
		);
		expect(seen[0][0].metadata.year).toBe(2024);
	});

	it('rejects text that is not a number before embedding', async () => {
		const { deps } = written();
		const model = embeddings();
		const config = { ...baseConfig, declaredFields: [{ name: 'year', type: 'NUMERIC' as const }] };
		await expect(
			insertBatch(config, model, docs(1, { year: 'abc' }), newInsertState(), deps),
		).rejects.toThrow('declared NUMERIC');
		expect(model.embedDocuments).not.toHaveBeenCalled();
	});
});

describe('withOwnMetadata', () => {
	it('keeps content, ID and metadata, with no inherited members', () => {
		const original = new Document({
			pageContent: 'text',
			metadata: { tenant: 'acme', tags: ['a'] },
			id: 'doc-1',
		});
		const [copy] = withOwnMetadata([original]);

		expect(copy.pageContent).toBe('text');
		expect(copy.id).toBe('doc-1');
		expect(JSON.stringify(copy.metadata)).toBe(JSON.stringify(original.metadata));
		expect(Object.getPrototypeOf(copy.metadata)).toBeNull();
		expect(copy.metadata.constructor).toBeUndefined();
		expect(original.metadata.constructor).toBe(Object);
	});
});

describe('insertBatch', () => {
	it('writes JSON documents for Storage Type JSON and creates the index ON JSON', async () => {
		const ftInfo = jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error('not found'));
		const ftCreate = jest.spyOn(GlideFt, 'create').mockResolvedValue('OK');
		const hset = jest.spyOn(Batch.prototype, 'hset');
		const custom = jest.spyOn(Batch.prototype, 'customCommand');
		try {
			const client = { close: jest.fn(), exec: jest.fn(async () => []) };
			const deps = defaultInsertDeps(async () => client as never);
			deps.readInfo = async () => null;
			const doc = new Document({ pageContent: 'hello', metadata: { source: 'a.pdf', year: 2024 } });
			await insertBatch(
				{
					...baseConfig,
					storageType: 'JSON',
					declaredFields: [
						{ name: 'source', type: 'TAG' },
						{ name: 'year', type: 'NUMERIC' },
					],
				},
				embeddings(4),
				[doc],
				newInsertState(),
				deps,
			);
			expect(ftCreate.mock.calls[0][3]).toMatchObject({ dataType: 'JSON', prefixes: ['doc:kb:'] });
			expect(ftCreate.mock.calls[0][2].map((f) => (f as { alias?: string }).alias)).toEqual([
				'content_vector',
				'metadata_source',
				'metadata_year',
			]);
			expect(hset).not.toHaveBeenCalled();
			const args = custom.mock.calls[0][0] as string[];
			expect(args[0]).toBe('JSON.SET');
			expect(JSON.parse(args[3])).toEqual({
				content: 'hello',
				metadata: { source: 'a.pdf', year: 2024 },
				content_vector: [0.1, 0.1, 0.1, 0.1],
			});
			expect(client.close).toHaveBeenCalled();
		} finally {
			ftInfo.mockRestore();
			ftCreate.mockRestore();
			hset.mockRestore();
			custom.mockRestore();
		}
	});

	it('writes JSON documents with the ID as the key and a TTL for Storage Type JSON', async () => {
		const ftInfo = jest.spyOn(GlideFt, 'info').mockResolvedValue({ index_name: 'kb' } as never);
		const custom = jest.spyOn(Batch.prototype, 'customCommand');
		const del = jest.spyOn(Batch.prototype, 'del');
		const expire = jest.spyOn(Batch.prototype, 'expire');
		try {
			const client = { close: jest.fn(), exec: jest.fn(async () => []) };
			const deps = defaultInsertDeps(async () => client as never);
			deps.readInfo = async () => normalizeIndexInfo(RECORDED_JSON_INDEX_1_2);
			const doc = new Document({ pageContent: 'x', metadata: { doc_key: 'faq-1', tenant: 'a' } });
			await insertBatch(
				{
					...baseConfig,
					keyPrefix: 'doc:',
					storageType: 'JSON',
					idField: 'doc_key',
					ttl: 30,
				},
				embeddings(4),
				[doc],
				newInsertState(),
				deps,
			);
			expect(del).toHaveBeenCalledWith(['doc:faq-1']);
			expect((custom.mock.calls[0][0] as string[])[1]).toBe('doc:faq-1');
			expect(expire).toHaveBeenCalledWith('doc:faq-1', 30);
		} finally {
			ftInfo.mockRestore();
			custom.mockRestore();
			del.mockRestore();
			expire.mockRestore();
		}
	});

	it('rejects a TAG array for Storage Type JSON before it embeds or writes', async () => {
		const { deps, events } = fakeDeps();
		const embed = { embedDocuments: jest.fn(), embedQuery: jest.fn() };
		const run = insertBatch(
			{
				...baseConfig,
				storageType: 'JSON',
				declaredFields: [{ name: 'tags', type: 'TAG' }],
			},
			embed,
			docs(1, { tags: ['a', 'b'] }),
			newInsertState(),
			deps,
		);
		await expect(run).rejects.toMatchObject({
			code: 'invalid-metadata',
			message: expect.stringContaining('"tags" is indexed as TAG and has an array value'),
		});
		expect(embed.embedDocuments).not.toHaveBeenCalled();
		expect(events).toEqual([]);
	});

	it('accepts a TAG array for Storage Type HASH, as before', async () => {
		const { deps } = fakeDeps();
		await expect(
			insertBatch(
				{ ...baseConfig, declaredFields: [{ name: 'tags', type: 'TAG' }] },
				embeddings(),
				docs(1, { tags: ['a', 'b'] }),
				newInsertState(),
				deps,
			),
		).resolves.toBeUndefined();
	});

	it('checks an existing JSON index for TAG arrays too', async () => {
		const { deps } = fakeDeps({ info: normalizeIndexInfo(RECORDED_JSON_INDEX_1_2) });
		await expect(
			insertBatch(
				{ ...baseConfig, keyPrefix: 'doc:', storageType: 'JSON' },
				embeddings(4),
				docs(1, { tenant: ['a'] }),
				newInsertState(),
				deps,
			),
		).rejects.toThrow('"tenant" is indexed as TAG and has an array value');
	});

	it.each([
		['empty', [], 'length 0'],
		['shorter', [0.1, 0.2], 'length 2'],
		['NaN', [0.1, NaN, 0.3], 'length 3'],
		['Infinity', [0.1, Infinity, 0.3], 'length 3'],
	])(
		'rejects a later %s vector before Delete Index and Documents deletes anything',
		async (_label, badVector, length) => {
			const { deps, events } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
			const openClient = jest.spyOn(deps, 'openClient');
			const embed = {
				embedDocuments: jest.fn(async () => [[0.1, 0.2, 0.3], badVector]),
				embedQuery: jest.fn(),
			};

			await expect(
				insertBatch({ ...baseConfig, clearIndex: true }, embed, docs(2), newInsertState(), deps),
			).rejects.toMatchObject({
				code: 'embeddings-response',
				message: expect.stringContaining(`${length} for document 2; expected 3 finite numbers`),
			});

			expect(openClient).not.toHaveBeenCalled();
			expect(deps.clear).not.toHaveBeenCalled();
			expect(deps.addVectors).not.toHaveBeenCalled();
			expect(events).toEqual([]);
		},
	);

	it('accepts a batch whose vectors all have the same length', async () => {
		const { deps, events } = fakeDeps();
		await insertBatch(
			{ ...baseConfig, clearIndex: true },
			embeddings(3),
			docs(3),
			newInsertState(),
			deps,
		);
		expect(events).toEqual(['clear', 'write:3']);
	});
	it('rejects an invalid Metadata Key before embedding, connecting, or clearing', async () => {
		const { deps, events } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
		const openClient = jest.spyOn(deps, 'openClient');
		const embed = embeddings();
		const state = newInsertState();

		await expect(
			insertBatch(
				{ ...baseConfig, metadataKey: 'bad-key', clearIndex: true },
				embed,
				docs(1),
				state,
				deps,
			),
		).rejects.toMatchObject({
			code: 'invalid-parameter',
			message: expect.stringContaining('Invalid Metadata Key "bad-key"'),
			cause: expect.any(Error),
		});

		expect(embed.embedDocuments).not.toHaveBeenCalled();
		expect(openClient).not.toHaveBeenCalled();
		expect(deps.readInfo).not.toHaveBeenCalled();
		expect(deps.clear).not.toHaveBeenCalled();
		expect(deps.addVectors).not.toHaveBeenCalled();
		expect(events).toEqual([]);
		expect(state.cleared).toBe(false);
	});

	it('writes into a new index and counts documents', async () => {
		const { deps, events, client } = fakeDeps();
		const state = newInsertState();
		await insertBatch(baseConfig, embeddings(), docs(3), state, deps);
		expect(events).toEqual(['write:3']);
		expect(state.written).toBe(3);
		expect(client.close).toHaveBeenCalled();
	});

	it('fails on a dimension mismatch before writing, and closes the client', async () => {
		const { deps, events, client } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
		await expect(
			insertBatch(baseConfig, embeddings(768), docs(2), newInsertState(), deps),
		).rejects.toThrow('dimension 1536, but the connected embeddings produce 768');
		expect(events).toEqual([]);
		expect(client.close).toHaveBeenCalled();
	});

	it('clears once per execution across batches', async () => {
		const { deps, events } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
		const config = { ...baseConfig, clearIndex: true };
		const state = newInsertState();
		await insertBatch(config, embeddings(), docs(200), state, deps);
		await insertBatch(config, embeddings(), docs(200), state, deps);
		await insertBatch(config, embeddings(), docs(50), state, deps);
		expect(events).toEqual(['clear', 'write:200', 'write:200', 'write:50']);
		expect(state.written).toBe(450);
	});

	describe('deleted-key count', () => {
		it('logs the count once per execution across batches', async () => {
			const { deps } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
			deps.clear = jest.fn(async () => 7);
			const log = jest.fn();
			deps.log = log;
			const config = { ...baseConfig, clearIndex: true };
			const state = newInsertState();
			await insertBatch(config, embeddings(), docs(200), state, deps);
			await insertBatch(config, embeddings(), docs(200), state, deps);
			expect(log).toHaveBeenCalledTimes(1);
			expect(log.mock.calls[0][0]).toContain('7 key(s)');
			expect(state.deletedKeys).toBe(7);
		});

		it('puts the count in the partial-write error', async () => {
			const { deps } = fakeDeps({
				info: normalizeIndexInfo({ ...HASH_INDEX, key_prefixes: ['doc:old:'] }),
				addVectors: async () => {
					throw new Error('OOM command not allowed');
				},
			});
			deps.clear = jest.fn(async () => 7);
			await expect(
				insertBatch(
					{ ...baseConfig, clearIndex: true },
					embeddings(),
					docs(2),
					newInsertState(),
					deps,
				),
			).rejects.toThrow('deleted 7 key(s) under "doc:old:"');
		});

		it('does not log when Delete Index and Documents is off', async () => {
			const { deps } = fakeDeps();
			const log = jest.fn();
			deps.log = log;
			await insertBatch(baseConfig, embeddings(), docs(2), newInsertState(), deps);
			expect(log).not.toHaveBeenCalled();
		});

		it('works without a log function', async () => {
			const { deps } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
			await expect(
				insertBatch(
					{ ...baseConfig, clearIndex: true },
					embeddings(),
					docs(2),
					newInsertState(),
					deps,
				),
			).resolves.toBeUndefined();
		});

		it('defaultInsertDeps passes the log function on', () => {
			const log = jest.fn();
			expect(defaultInsertDeps(async () => ({}) as never, log).log).toBe(log);
		});
	});

	it('does not clear when embedding fails', async () => {
		const { deps, events } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
		await expect(
			insertBatch(
				{ ...baseConfig, clearIndex: true },
				embeddings(1536, new Error('401 invalid API key')),
				docs(2),
				newInsertState(),
				deps,
			),
		).rejects.toThrow('401 invalid API key');
		expect(events).toEqual([]);
		expect(deps.clear).not.toHaveBeenCalled();
	});

	it('says the index was cleared when writing fails after clearing', async () => {
		const { deps } = fakeDeps({
			addVectors: async () => {
				throw new Error('OOM command not allowed');
			},
		});
		await expect(
			insertBatch(
				{ ...baseConfig, clearIndex: true },
				embeddings(),
				docs(2),
				newInsertState(),
				deps,
			),
		).rejects.toThrow(/OOM command not allowed.*The index was cleared/);
	});

	it('clears by the existing index prefixes, not the configured Key Prefix', async () => {
		const existing = normalizeIndexInfo({ ...HASH_INDEX, key_prefixes: ['doc:old:'] });
		const { deps, events } = fakeDeps({ info: existing });
		await insertBatch(
			{ ...baseConfig, keyPrefix: 'doc:new:', clearIndex: true },
			embeddings(),
			docs(2),
			newInsertState(),
			deps,
		);
		expect(deps.clear).toHaveBeenCalledWith(expect.anything(), 'kb', ['doc:old:']);
		expect(events).toEqual(['clear', 'write:2']);
	});

	it('reads the index before clearing it', async () => {
		const order: string[] = [];
		const { deps } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
		const readInfo = deps.readInfo;
		deps.readInfo = jest.fn(async (...args: Parameters<typeof readInfo>) => {
			order.push('readInfo');
			return await readInfo(...args);
		});
		const clear = deps.clear;
		deps.clear = jest.fn(async (...args: Parameters<typeof clear>) => {
			order.push('clear');
			return await clear(...args);
		});
		await insertBatch(
			{ ...baseConfig, clearIndex: true },
			embeddings(),
			docs(1),
			newInsertState(),
			deps,
		);
		expect(order.slice(0, 2)).toEqual(['readInfo', 'clear']);
	});

	it('falls back to the configured Key Prefix when the index no longer exists', async () => {
		const { deps } = fakeDeps({ info: null });
		await insertBatch(
			{ ...baseConfig, keyPrefix: 'doc:kb:', clearIndex: true },
			embeddings(),
			docs(1),
			newInsertState(),
			deps,
		);
		expect(deps.clear).toHaveBeenCalledWith(expect.anything(), 'kb', ['doc:kb:']);
	});

	it('refuses to clear by a Key Prefix without a separator when the index no longer exists', async () => {
		const { deps, events } = fakeDeps({ info: null });
		await expect(
			insertBatch(
				{ ...baseConfig, keyPrefix: 'kb', clearIndex: true },
				embeddings(),
				docs(1),
				newInsertState(),
				deps,
			),
		).rejects.toMatchObject({
			code: 'clear-index-failed',
			message: expect.stringContaining('Key Prefix "kb"'),
		});
		expect(deps.clear).not.toHaveBeenCalled();
		expect(deps.addVectors).not.toHaveBeenCalled();
		expect(events).toEqual([]);
	});

	it('clears by a Key Prefix that ends in a colon when the index no longer exists', async () => {
		const { deps } = fakeDeps({ info: null });
		await insertBatch(
			{ ...baseConfig, keyPrefix: 'kb:', clearIndex: true },
			embeddings(),
			docs(1),
			newInsertState(),
			deps,
		);
		expect(deps.clear).toHaveBeenCalledWith(expect.anything(), 'kb', ['kb:']);
	});

	it.each(['kb/', 'kb-', 'kb_', 'kb.'])(
		'accepts the separator in Key Prefix %s when the index no longer exists',
		async (keyPrefix) => {
			const { deps } = fakeDeps({ info: null });
			await insertBatch(
				{ ...baseConfig, keyPrefix, clearIndex: true },
				embeddings(),
				docs(1),
				newInsertState(),
				deps,
			);
			expect(deps.clear).toHaveBeenCalledWith(expect.anything(), 'kb', [keyPrefix]);
		},
	);

	it('clears by the prefixes of an existing index even when they end in a letter', async () => {
		const existing = normalizeIndexInfo({ ...HASH_INDEX, key_prefixes: ['kb'] });
		const { deps } = fakeDeps({ info: existing });
		await insertBatch(
			{ ...baseConfig, keyPrefix: 'kb', clearIndex: true },
			embeddings(),
			docs(1),
			newInsertState(),
			deps,
		);
		expect(deps.clear).toHaveBeenCalledWith(expect.anything(), 'kb', ['kb']);
	});

	it('refuses a Key Prefix without a separator when the existing index has no prefixes', async () => {
		const existing = normalizeIndexInfo({ ...HASH_INDEX, key_prefixes: [] });
		const { deps } = fakeDeps({ info: existing });
		await expect(
			insertBatch(
				{ ...baseConfig, keyPrefix: 'kb', clearIndex: true },
				embeddings(),
				docs(1),
				newInsertState(),
				deps,
			),
		).rejects.toMatchObject({ code: 'clear-index-failed' });
		expect(deps.clear).not.toHaveBeenCalled();
	});

	it('does not check the Key Prefix separator when Delete Index and Documents is off', async () => {
		const { deps } = fakeDeps({ info: null });
		await insertBatch(
			{ ...baseConfig, keyPrefix: 'kb', clearIndex: false },
			embeddings(),
			docs(1),
			newInsertState(),
			deps,
		);
		expect(deps.clear).not.toHaveBeenCalled();
		expect(deps.addVectors).toHaveBeenCalled();
	});

	it('names the cleared prefixes when writing fails after clearing', async () => {
		const { deps } = fakeDeps({
			info: normalizeIndexInfo({ ...HASH_INDEX, key_prefixes: ['doc:old:'] }),
			addVectors: async () => {
				throw new Error('OOM command not allowed');
			},
		});
		await expect(
			insertBatch(
				{ ...baseConfig, keyPrefix: 'doc:new:', clearIndex: true },
				embeddings(),
				docs(2),
				newInsertState(),
				deps,
			),
		).rejects.toThrow(
			'The index was cleared before this insert (deleted 0 key(s) under "doc:old:")',
		);
	});

	it('reports how many documents were written before a failing batch', async () => {
		let calls = 0;
		const { deps } = fakeDeps({
			addVectors: async () => {
				calls += 1;
				if (calls === 3) throw new Error('connection reset');
			},
		});
		const state = newInsertState();
		await insertBatch(baseConfig, embeddings(), docs(200), state, deps);
		await insertBatch(baseConfig, embeddings(), docs(200), state, deps);
		await expect(insertBatch(baseConfig, embeddings(), docs(50), state, deps)).rejects.toThrow(
			'connection reset 400 document(s) were written in earlier batches',
		);
	});

	it('says the index was cleared and how many documents were written when a later batch fails to embed', async () => {
		const { deps } = fakeDeps({ info: normalizeIndexInfo(HASH_INDEX) });
		const embedder = embeddings();
		const state = newInsertState();
		await insertBatch({ ...baseConfig, clearIndex: true }, embedder, docs(200), state, deps);

		embedder.embedDocuments.mockRejectedValueOnce(new Error('429 rate limit'));
		const failure = insertBatch(
			{ ...baseConfig, clearIndex: true },
			embedder,
			docs(200),
			state,
			deps,
		);
		// Nothing of this batch was written, so the message does not say part of it may have been.
		await expect(failure).rejects.toHaveProperty(
			'message',
			'429 rate limit The index was cleared before this insert (deleted 0 key(s) under "doc:kb:"), so its previous documents are gone. 200 document(s) were written in earlier batches.',
		);
		await expect(failure).rejects.toMatchObject({ code: 'partial-write' });
	});

	it('retries once when another execution created the index first', async () => {
		let calls = 0;
		const { deps } = fakeDeps({
			addVectors: async () => {
				calls += 1;
				if (calls === 1) throw new Error('Index already exists');
			},
		});
		const state = newInsertState();
		await insertBatch(baseConfig, embeddings(), docs(2), state, deps);
		expect(calls).toBe(2);
		expect(deps.readInfo).toHaveBeenCalledTimes(2);
		expect(state.written).toBe(2);
	});

	it('passes server errors through unchanged on the first batch', async () => {
		const original = new Error("NOPERM no permissions to run the 'FT.INFO' command");
		const { deps } = fakeDeps();
		deps.readInfo = async () => {
			throw original;
		};
		await expect(
			insertBatch(baseConfig, embeddings(), docs(1), newInsertState(), deps),
		).rejects.toBe(original);
	});
});

describe('insertBatch writes the metadata fields of an existing index', () => {
	const SOURCE_AND_YEAR = [
		{ name: 'source', type: 'TAG' },
		{ name: 'year', type: 'NUMERIC' },
	];

	/** fakeDeps whose addVectors records the metadata fields of each write. */
	function capturing(info: IndexInfo | null) {
		const written: MetadataField[][] = [];
		const result = fakeDeps({ info });
		const record = result.deps.addVectors;
		result.deps.addVectors = jest.fn(async (...args: Parameters<InsertDeps['addVectors']>) => {
			written.push(args[6]);
			await record(...args);
		});
		return { ...result, written };
	}

	it('writes all indexed fields when no fields are declared', async () => {
		const { deps, written } = capturing(normalizeIndexInfo(HASH_INDEX));
		await insertBatch(
			baseConfig,
			embeddings(),
			docs(1, { source: 'a', year: 2024 }),
			newInsertState(),
			deps,
		);
		expect(written).toEqual([SOURCE_AND_YEAR]);
	});

	it('writes all indexed fields when only some are declared', async () => {
		const { deps, written } = capturing(normalizeIndexInfo(HASH_INDEX));
		const config = { ...baseConfig, declaredFields: [{ name: 'source', type: 'TAG' as const }] };
		await insertBatch(
			config,
			embeddings(),
			docs(1, { source: 'a', year: 2024 }),
			newInsertState(),
			deps,
		);
		expect(written).toEqual([SOURCE_AND_YEAR]);
	});

	it('writes all indexed fields when ID Metadata Field is set', async () => {
		const { deps, written } = capturing(normalizeIndexInfo(HASH_INDEX));
		const config = { ...baseConfig, idField: 'doc_key' };
		const doc = new Document({
			pageContent: 'replacement',
			metadata: { doc_key: '1', source: 'a' },
		});
		await insertBatch(config, embeddings(), [doc], newInsertState(), deps);
		expect(written).toEqual([SOURCE_AND_YEAR]);
	});

	it('uses the declared fields when the index does not exist', async () => {
		const { deps, written } = capturing(null);
		const config = { ...baseConfig, declaredFields: [{ name: 'tenant', type: 'TAG' as const }] };
		await insertBatch(config, embeddings(), docs(1, { tenant: 'acme' }), newInsertState(), deps);
		expect(written).toEqual([[{ name: 'tenant', type: 'TAG' }]]);
	});

	it('uses the declared fields when Delete Index and Documents recreates the index', async () => {
		const { deps, written, events } = capturing(normalizeIndexInfo(HASH_INDEX));
		const config = {
			...baseConfig,
			clearIndex: true,
			declaredFields: [{ name: 'tenant', type: 'TAG' as const }],
		};
		await insertBatch(config, embeddings(), docs(1, { tenant: 'acme' }), newInsertState(), deps);
		expect(events).toEqual(['clear', 'write:1']);
		expect(written).toEqual([[{ name: 'tenant', type: 'TAG' }]]);
	});

	it('rejects a bad value for an undeclared indexed field before writing', async () => {
		const { deps, events } = capturing(normalizeIndexInfo(HASH_INDEX));
		await expect(
			insertBatch(baseConfig, embeddings(), docs(1, { year: 'last year' }), newInsertState(), deps),
		).rejects.toMatchObject({
			message: expect.stringContaining('"year" is declared NUMERIC but has value "last year"'),
		});
		expect(deps.addVectors).not.toHaveBeenCalled();
		expect(events).toEqual([]);
	});

	it('uses the fields of the index another execution created when retrying', async () => {
		const written: MetadataField[][] = [];
		let calls = 0;
		const { deps } = fakeDeps({
			info: null,
			addVectors: async (...args) => {
				written.push(args[6]);
				calls += 1;
				if (calls === 1) throw new Error('Index already exists');
			},
		});
		const created = normalizeIndexInfo(HASH_INDEX);
		deps.readInfo = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(created);
		const config = { ...baseConfig, declaredFields: [{ name: 'source', type: 'TAG' as const }] };
		await insertBatch(config, embeddings(), docs(1, { source: 'a' }), newInsertState(), deps);
		expect(written).toEqual([[{ name: 'source', type: 'TAG' }], SOURCE_AND_YEAR]);
	});

	it('writes the hash field of an undeclared indexed field through the library', async () => {
		const ftInfo = jest.spyOn(GlideFt, 'info').mockResolvedValue({ index_name: 'kb' } as never);
		const hset = jest.spyOn(Batch.prototype, 'hset');
		try {
			const client = { close: jest.fn(), exec: jest.fn(async () => []) };
			const deps = defaultInsertDeps(async () => client as never);
			deps.readInfo = async () => normalizeIndexInfo(HASH_INDEX);
			const config = { ...baseConfig, idField: 'doc_key' };
			const doc = new Document({
				pageContent: 'replacement',
				metadata: { doc_key: '1', source: 'a.pdf', year: 2024 },
			});
			await insertBatch(config, embeddings(), [doc], newInsertState(), deps);
			const fields = hset.mock.calls[0][1] as Record<string, unknown>;
			expect(fields['metadata_source']).toBe('a.pdf');
			expect(fields['metadata_year']).toBe('2024');
		} finally {
			ftInfo.mockRestore();
			hset.mockRestore();
		}
	});

	it("joins TAG arrays with the existing index's separator", async () => {
		const ftInfo = jest.spyOn(GlideFt, 'info').mockResolvedValue({ index_name: 'kb' } as never);
		const hset = jest.spyOn(Batch.prototype, 'hset');
		try {
			const client = { close: jest.fn(), exec: jest.fn(async () => []) };
			const deps = defaultInsertDeps(async () => client as never);
			const piped = normalizeIndexInfo(HASH_INDEX);
			piped.fields = piped.fields.map((f) =>
				f.identifier === 'metadata_source' ? { ...f, separator: '|', caseSensitive: true } : f,
			);
			deps.readInfo = async () => piped;
			const doc = new Document({ pageContent: 'x', metadata: { source: ['a.pdf', 'b.pdf'] } });
			await insertBatch(baseConfig, embeddings(), [doc], newInsertState(), deps);
			const fields = hset.mock.calls[0][1] as Record<string, unknown>;
			expect(fields['metadata_source']).toBe('a.pdf|b.pdf');
		} finally {
			ftInfo.mockRestore();
			hset.mockRestore();
		}
	});
});

describe('insertBatch with ID Metadata Field', () => {
	const config = { ...baseConfig, idField: 'doc_key' };
	const withIds = (...ids: unknown[]) =>
		ids.map((id, i) => new Document({ pageContent: `doc ${i}`, metadata: { doc_key: id } }));

	/** fakeDeps whose addVectors records the ids it was given. */
	function recordingDeps() {
		const calls: Array<string[] | undefined> = [];
		const { deps, client } = fakeDeps({
			addVectors: async (_c, _cfg, _e, _v, _d, ids) => {
				calls.push(ids);
			},
		});
		return { deps, calls, client };
	}

	it('passes each document metadata value as its ID, numbers as text', async () => {
		const { deps, calls } = recordingDeps();
		await insertBatch(config, embeddings(), withIds('faq-1', 2), newInsertState(), deps);
		expect(calls).toEqual([['faq-1', '2']]);
	});

	it('passes no IDs when the option is off', async () => {
		const { deps, calls } = recordingDeps();
		await insertBatch(baseConfig, embeddings(), withIds('faq-1'), newInsertState(), deps);
		expect(calls).toEqual([undefined]);
	});

	it.each([
		[undefined, 'is missing'],
		[null, 'is missing'],
		['', 'IDs must be non-empty strings or numbers'],
		['   ', 'IDs must be non-empty strings or numbers'],
		[{ a: 1 }, 'IDs must be non-empty strings or numbers'],
		[Number.NaN, 'IDs must be non-empty strings or numbers'],
	])('rejects ID value %p before embedding', async (value, message) => {
		const { deps, calls } = recordingDeps();
		const embed = embeddings();
		await expect(
			insertBatch(config, embed, withIds(value), newInsertState(), deps),
		).rejects.toThrow(message);
		expect(embed.embedDocuments).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});

	it('does not trim IDs: "a" and "a " are different', async () => {
		const { deps, calls } = recordingDeps();
		await insertBatch(config, embeddings(), withIds('a', 'a '), newInsertState(), deps);
		expect(calls).toEqual([['a', 'a ']]);
	});

	it('rejects a repeated ID in one batch, counting 1 and "1" and a prefixed ID as the same', async () => {
		for (const pair of [
			['faq-1', 'faq-1'],
			[1, '1'],
			['faq-1', 'doc:kb:faq-1'],
		]) {
			const { deps, calls } = recordingDeps();
			await expect(
				insertBatch(config, embeddings(), withIds(...pair), newInsertState(), deps),
			).rejects.toThrow('appears in more than one document');
			expect(calls).toEqual([]);
		}
	});

	it('rejects an ID repeated in a later batch and says earlier batches were written', async () => {
		const { deps, calls } = recordingDeps();
		const state = newInsertState();
		await insertBatch(config, embeddings(), withIds('faq-1', 'faq-2'), state, deps);
		const failure = insertBatch(config, embeddings(), withIds('faq-3', 'faq-2'), state, deps);
		await expect(failure).rejects.toThrow(
			/ID "faq-2" appears in more than one document.*2 document\(s\) were written in earlier batches/,
		);
		await expect(failure).rejects.toMatchObject({ code: 'partial-write' });
		expect(calls).toEqual([['faq-1', 'faq-2']]);
	});
});

describe('document numbers across batches', () => {
	const numeric = [{ name: 'year', type: 'NUMERIC' as const }];
	const tag = [{ name: 'tag', type: 'TAG' as const }];

	it('validateDocumentMetadata adds the offset to NUMERIC and TAG messages', () => {
		expect(() => validateDocumentMetadata(docs(3, { year: 'x' }), numeric, undefined, 4)).toThrow(
			'Document 5: ',
		);
		expect(() => validateDocumentMetadata(docs(2, { tag: 5 }), tag, undefined, 3)).toThrow(
			'Document 4: ',
		);
	});

	it('keeps the array element position text unchanged', () => {
		expect(() => validateDocumentMetadata(docs(1, { tag: ['a', 2] }), tag, undefined, 10)).toThrow(
			/Document 11: .*element 2 of its array/,
		);
	});

	it('normalizeDocumentMetadata uses the same numbers', () => {
		expect(() => normalizeDocumentMetadata(docs(3, { year: 'x' }), numeric, undefined, 4)).toThrow(
			'Document 5: ',
		);
	});

	async function firstBatch(config: InsertConfig) {
		const { deps } = fakeDeps();
		const state = newInsertState();
		const first = docs(3, { year: 2020 }).map(
			(doc, i) => new Document({ ...doc, metadata: { ...doc.metadata, id: `first-${i}` } }),
		);
		await insertBatch(config, embeddings(), first, state, deps);
		expect(state.written).toBe(3);
		return { deps, state };
	}

	it('numbers a bad NUMERIC value in batch 2 by the overall position', async () => {
		const config = { ...baseConfig, declaredFields: numeric };
		const { deps, state } = await firstBatch(config);
		const second = docs(3, { year: 2021 });
		second[1] = new Document({ pageContent: 'bad', metadata: { year: 'x' } });
		const failure = insertBatch(config, embeddings(), second, state, deps);
		await expect(failure).rejects.toThrow('Document 5');
		await expect(insertBatch(config, embeddings(), second, state, deps)).rejects.toThrow(
			'3 document(s) were written in earlier batches',
		);
	});

	it('numbers a missing ID in batch 2 by the overall position', async () => {
		const config = { ...baseConfig, idField: 'id' };
		const { deps, state } = await firstBatch(config);
		const second: Document[] = docs(3).map(
			(doc, i) => new Document({ ...doc, metadata: { id: `second-${i}` } }),
		);
		second[1] = new Document({ pageContent: 'no id', metadata: {} });
		const failure = insertBatch(config, embeddings(), second, state, deps);
		await expect(failure).rejects.toThrow('Document 5');
		await expect(insertBatch(config, embeddings(), second, state, deps)).rejects.toThrow(
			'3 document(s) were written in earlier batches',
		);
	});

	it('numbers an invalid ID value in batch 2 by the overall position', async () => {
		const config = { ...baseConfig, idField: 'id' };
		const { deps, state } = await firstBatch(config);
		const second: Document[] = docs(3).map(
			(doc, i) => new Document({ ...doc, metadata: { id: `second-${i}` } }),
		);
		second[1] = new Document({ pageContent: 'bad id', metadata: { id: { a: 1 } } });
		const failure = insertBatch(config, embeddings(), second, state, deps);
		await expect(failure).rejects.toThrow('Document 5');
		await expect(insertBatch(config, embeddings(), second, state, deps)).rejects.toThrow(
			'3 document(s) were written in earlier batches',
		);
	});

	it('numbers a bad vector in batch 2 by the overall position', async () => {
		const { deps, state } = await firstBatch(baseConfig);
		const model = {
			embedDocuments: jest.fn(async () => [
				new Array(1536).fill(0.1),
				new Array(1536).fill(Number.NaN),
				new Array(1536).fill(0.1),
			]),
			embedQuery: jest.fn(),
		};
		await expect(insertBatch(baseConfig, model, docs(3), state, deps)).rejects.toThrow(
			'for document 5;',
		);
	});

	it('assertFiniteVectors adds the offset', () => {
		expect(() => assertFiniteVectors([[1, 2], [1]], 2, 3)).toThrow('for document 5;');
		expect(() => assertFiniteVectors([[1, 2], [1]], 2)).toThrow('for document 2;');
	});
});
