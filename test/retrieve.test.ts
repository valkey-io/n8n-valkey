import { Document } from '@langchain/core/documents';
import { Batch, GlideFt } from '@valkey/valkey-glide';

import { normalizeIndexInfo } from '../nodes/ValkeyVectorStore/shared/indexSchema';
import { N8nValkeyVectorStore } from '../nodes/ValkeyVectorStore/shared/filteredStore';
import { buildRetrieveStore } from '../nodes/ValkeyVectorStore/shared/retrieve';
import type { StoreConfig } from '../nodes/ValkeyVectorStore/shared/config';
import { HASH_INDEX, JSON_INDEX, RECORDED_JSON_INDEX_1_2 } from './fixtures/ftInfo';

const config: StoreConfig = {
	indexName: 'kb',
	keyPrefix: 'doc:kb:',
	contentKey: 'content',
	metadataKey: 'metadata',
	vectorKey: 'content_vector',
	metric: 'COSINE',
};

const embeddings = { embedDocuments: jest.fn(), embedQuery: jest.fn() };

function client() {
	return { close: jest.fn() } as unknown as { close: jest.Mock };
}

describe('buildRetrieveStore', () => {
	it('fails for a missing index and closes the client', async () => {
		const c = client();
		await expect(
			buildRetrieveStore(c as never, config, embeddings, [], async () => null),
		).rejects.toThrow('Index "kb" does not exist');
		expect(c.close).toHaveBeenCalled();
	});

	it('fails for an incompatible index', async () => {
		await expect(
			buildRetrieveStore(client() as never, config, embeddings, [], async () =>
				normalizeIndexInfo(JSON_INDEX),
			),
		).rejects.toThrow('JSON storage');
	});

	// Was a test of the removed read-mode guard; now tests that JSON is built for reading.
	it('builds a store for Storage Type JSON from a JSON index, with the filter fields from FT.INFO', async () => {
		const readInfo = jest.fn(async () => normalizeIndexInfo(RECORDED_JSON_INDEX_1_2));
		const store = await buildRetrieveStore(
			client() as never,
			{ ...config, keyPrefix: 'doc:', storageType: 'JSON' },
			embeddings,
			[{ field: 'tenant', operator: 'is', value: 'a' }],
			readInfo,
		);
		expect(readInfo).toHaveBeenCalled();
		expect(store.customSchema).toEqual({
			tenant: { type: 'TAG' },
			year: { type: 'NUMERIC' },
		});
	});

	it('fails for Storage Type JSON on a HASH index', async () => {
		const c = client();
		await expect(
			buildRetrieveStore(c as never, { ...config, storageType: 'JSON' }, embeddings, [], async () =>
				normalizeIndexInfo(HASH_INDEX),
			),
		).rejects.toThrow(/HASH/);
		expect(c.close).toHaveBeenCalled();
	});

	it('Update mode with Storage Type JSON is not blocked and writes a JSON document', async () => {
		const c = { close: jest.fn(), exec: jest.fn(async () => []) };
		const store = await buildRetrieveStore(
			c as never,
			{ ...config, keyPrefix: 'doc:', storageType: 'JSON', updateMode: true, ttl: 60 },
			embeddings,
			[],
			async () => normalizeIndexInfo(RECORDED_JSON_INDEX_1_2),
		);
		jest.spyOn(store, 'checkIndexExists').mockResolvedValue(true);
		const ftCreate = jest.spyOn(GlideFt, 'create');
		const ftInfo = jest.spyOn(GlideFt, 'info');
		const hset = jest.spyOn(Batch.prototype, 'hset');
		const custom = jest.spyOn(Batch.prototype, 'customCommand');
		const expire = jest.spyOn(Batch.prototype, 'expire');
		try {
			const vectors = [[0.1, 0.2, 0.3, 0.4]];
			await expect(
				store.addVectors(
					vectors,
					[new Document({ pageContent: 'new', metadata: { tenant: 'a' } })],
					{
						ids: ['faq-1'],
					},
				),
			).resolves.toEqual(['faq-1']);
			expect(hset).not.toHaveBeenCalled();
			expect(ftCreate).not.toHaveBeenCalled();
			expect(ftInfo).not.toHaveBeenCalled();
			const args = custom.mock.calls[0][0] as string[];
			expect(args.slice(0, 3)).toEqual(['JSON.SET', 'doc:faq-1', '$']);
			expect(JSON.parse(args[3])).toEqual({
				content: 'new',
				metadata: { tenant: 'a' },
				content_vector: [0.1, 0.2, 0.3, 0.4],
			});
			expect(expire).toHaveBeenCalledWith('doc:faq-1', 60);
		} finally {
			ftCreate.mockRestore();
			ftInfo.mockRestore();
			hset.mockRestore();
			custom.mockRestore();
			expire.mockRestore();
		}
	});

	it('Update mode with Storage Type JSON writes a numeric Update ID as text', async () => {
		const c = { close: jest.fn(), exec: jest.fn(async () => []) };
		const store = await buildRetrieveStore(
			c as never,
			{ ...config, keyPrefix: 'doc:', storageType: 'JSON', updateMode: true },
			embeddings,
			[],
			async () => normalizeIndexInfo(RECORDED_JSON_INDEX_1_2),
		);
		jest.spyOn(store, 'checkIndexExists').mockResolvedValue(true);
		embeddings.embedDocuments.mockResolvedValue([[0.1, 0.2, 0.3, 0.4]]);
		const custom = jest.spyOn(Batch.prototype, 'customCommand');
		try {
			await expect(
				store.addDocuments([new Document({ pageContent: 'new', metadata: {} })], {
					ids: [123 as never],
				}),
			).resolves.toEqual(['123']);
			const args = custom.mock.calls[0][0] as string[];
			expect(args.slice(0, 3)).toEqual(['JSON.SET', 'doc:123', '$']);
		} finally {
			custom.mockRestore();
			embeddings.embedDocuments.mockReset();
		}
	});

	it('Update mode with Storage Type JSON rejects a TAG array', async () => {
		const store = await buildRetrieveStore(
			{ close: jest.fn(), exec: jest.fn() } as never,
			{ ...config, keyPrefix: 'doc:', storageType: 'JSON', updateMode: true },
			embeddings,
			[],
			async () => normalizeIndexInfo(RECORDED_JSON_INDEX_1_2),
		);
		await expect(
			store.addDocuments([new Document({ pageContent: 'x', metadata: { tenant: ['a'] } })], {
				ids: ['faq-1'],
			}),
		).rejects.toThrow('"tenant" is indexed as TAG and has an array value');
	});

	it('fails for an invalid filter', async () => {
		await expect(
			buildRetrieveStore(
				client() as never,
				config,
				embeddings,
				[{ field: 'category', operator: 'is', value: 'x' }],
				async () => normalizeIndexInfo(HASH_INDEX),
			),
		).rejects.toThrow('"category" is not an indexed field');
	});

	it('takes customSchema from FT.INFO', async () => {
		const store = await buildRetrieveStore(client() as never, config, embeddings, [], async () =>
			normalizeIndexInfo(HASH_INDEX),
		);
		expect(store.customSchema).toEqual({ source: { type: 'TAG' }, year: { type: 'NUMERIC' } });
	});

	it('passes a TTL to the store only when one is given', async () => {
		const read = async () => normalizeIndexInfo(HASH_INDEX);
		const withTtl = await buildRetrieveStore(
			client() as never,
			{ ...config, ttl: 60 },
			embeddings,
			[],
			read,
		);
		const without = await buildRetrieveStore(client() as never, config, embeddings, [], read);
		expect(withTtl.ttl).toBe(60);
		expect(without.ttl).toBeUndefined();
	});
});

describe('N8nValkeyVectorStore', () => {
	async function storeWithFilter(rows: object[]) {
		const c = client();
		const store = await buildRetrieveStore(c as never, config, embeddings, rows, async () =>
			normalizeIndexInfo(HASH_INDEX),
		);
		const search = jest
			.spyOn(N8nValkeyVectorStore.prototype, 'similaritySearchVectorWithScoreAndMetadata')
			.mockResolvedValue([]);
		return { store, search, c };
	}

	afterEach(() => jest.restoreAllMocks());

	it('always applies the configured filter and ignores the caller filter', async () => {
		const { store, search } = await storeWithFilter([
			{ field: 'source', operator: 'is', value: 'acme.pdf' },
		]);
		const query = new Array(1536).fill(0);
		// Retrievers and the tool wrapper pass their own filter argument.
		const callWithFilter = store.similaritySearchVectorWithScore.bind(store) as (
			q: number[],
			k: number,
			f?: unknown,
		) => Promise<unknown>;
		await callWithFilter(query, 4, '@metadata.source:{other}');
		expect(search).toHaveBeenCalledWith(query, 4, { source: 'acme.pdf' });
	});

	it('sorts the HASH results by score, nearest first, and keeps the order of equal scores', async () => {
		const { store, search } = await storeWithFilter([]);
		const doc = (id: string) => new Document({ pageContent: id, id });
		search.mockResolvedValue([
			[doc('far'), 0.9],
			[doc('tie-1'), 0.5],
			[doc('near'), 0.1],
			[doc('tie-2'), 0.5],
		]);
		const results = await store.similaritySearchVectorWithScore(new Array(1536).fill(0), 4);
		expect(results.map(([d]) => d.id)).toEqual(['near', 'tie-1', 'tie-2', 'far']);
	});

	it('fails before searching when the query dimension differs', async () => {
		const { store, search } = await storeWithFilter([]);
		await expect(store.similaritySearchVectorWithScore(new Array(768).fill(0), 4)).rejects.toThrow(
			'dimension 1536, but the connected embeddings produce 768',
		);
		expect(search).not.toHaveBeenCalled();
	});

	it('closes its client on release', async () => {
		const { store, c } = await storeWithFilter([]);
		store.closeClient();
		expect(c.close).toHaveBeenCalled();
	});

	describe('IDs in search results', () => {
		const query = new Array(1536).fill(0);
		const hit = (metadata: Record<string, unknown>, id = 'abc-123') =>
			[new Document({ pageContent: 'x', metadata, id }), 0.9] as [Document, number];

		async function storeReturning(results: Array<[Document, number]>, idField?: string) {
			const store = await buildRetrieveStore(
				client() as never,
				{ ...config, idField },
				embeddings,
				[],
				async () => normalizeIndexInfo(HASH_INDEX),
			);
			jest
				.spyOn(N8nValkeyVectorStore.prototype, 'similaritySearchVectorWithScoreAndMetadata')
				.mockResolvedValue(results);
			return store;
		}

		it('returns the stored metadata unchanged, without adding the ID', async () => {
			const store = await storeReturning([hit({ topic: 'billing' })]);
			const [[doc, score]] = await store.similaritySearchVectorWithScore(query, 1);
			expect(doc.metadata).toEqual({ topic: 'billing' });
			expect(score).toBe(0.9);
		});

		it('does not fill an empty ID Metadata Field from the key', async () => {
			const store = await storeReturning([hit({}, 'faq-1')], 'doc_key');
			const [[doc]] = await store.similaritySearchVectorWithScore(query, 1);
			expect(doc.metadata).toEqual({});
		});
	});

	describe('writes (Update mode)', () => {
		/** The library's addVectors, which does the actual write. */
		function libraryWrite() {
			return jest
				.spyOn(Object.getPrototypeOf(N8nValkeyVectorStore.prototype), 'addVectors')
				.mockResolvedValue(['doc1']);
		}
		const doc = (metadata: Record<string, unknown>) => ({ pageContent: 'x', metadata });

		it('rejects a vector whose dimension differs from the index, before writing', async () => {
			const { store } = await storeWithFilter([]);
			const write = libraryWrite();
			await expect(
				store.addVectors([new Array(768).fill(0)], [doc({})], { ids: ['doc1'] }),
			).rejects.toThrow('dimension 1536, but the connected embeddings produce 768');
			expect(write).not.toHaveBeenCalled();
		});

		it('rejects metadata that does not match the indexed field types, before embedding', async () => {
			const { store } = await storeWithFilter([]);
			const write = libraryWrite();
			embeddings.embedDocuments.mockClear();
			await expect(
				store.addDocuments([doc({ year: 'last year' })], { ids: ['doc1'] }),
			).rejects.toThrow('metadata field "year" is declared NUMERIC but has value "last year"');
			expect(embeddings.embedDocuments).not.toHaveBeenCalled();
			expect(write).not.toHaveBeenCalled();
		});

		it('writes NUMERIC text as a number through addVectors', async () => {
			const { store } = await storeWithFilter([]);
			jest.spyOn(store, 'checkIndexExists').mockResolvedValue(true);
			const write = libraryWrite();
			const input = doc({ source: 'a.pdf', year: '2024' });
			await store.addVectors([new Array(1536).fill(0)], [input], { ids: ['doc1'] });
			expect((write.mock.calls[0][1] as Document[])[0].metadata).toEqual({
				source: 'a.pdf',
				year: 2024,
			});
			expect(input.metadata.year).toBe('2024');
		});

		it('writes NUMERIC text as a number through addDocuments', async () => {
			const { store } = await storeWithFilter([]);
			const write = jest
				.spyOn(Object.getPrototypeOf(N8nValkeyVectorStore.prototype), 'addDocuments')
				.mockResolvedValue(['doc1']);
			await store.addDocuments([doc({ year: '2024' })], { ids: ['doc1'] });
			expect((write.mock.calls[0][0] as Document[])[0].metadata).toEqual({ year: 2024 });
		});

		it('writes a valid document through the library', async () => {
			const { store } = await storeWithFilter([]);
			jest.spyOn(store, 'checkIndexExists').mockResolvedValue(true);
			const write = libraryWrite();
			const vectors = [new Array(1536).fill(0)];
			const docs = [doc({ source: 'a.pdf', year: 2024 })];
			await expect(store.addVectors(vectors, docs, { ids: ['doc1'] })).resolves.toEqual(['doc1']);
			expect(write).toHaveBeenCalledWith(vectors, docs, { ids: ['doc1'] });
		});

		describe('when the index is gone at write time', () => {
			/** An Update store over a client that records every batch it is sent. */
			async function updateStore() {
				const c = { close: jest.fn(), exec: jest.fn(async () => []) };
				const store = await buildRetrieveStore(
					c as never,
					{ ...config, updateMode: true },
					embeddings,
					[],
					async () => normalizeIndexInfo(HASH_INDEX),
				);
				return { store, exec: c.exec };
			}
			const vectors = [new Array(1536).fill(0.1)];

			it('fails with "does not exist" instead of recreating the index, and writes nothing', async () => {
				const { store, exec } = await updateStore();
				// Another execution ran Delete Index and Documents after the store was built.
				jest.spyOn(store, 'checkIndexExists').mockResolvedValue(false);
				const ftCreate = jest.spyOn(GlideFt, 'create');

				const write = store.addVectors(vectors, [doc({})], { ids: ['faq-1'] });

				await expect(write).rejects.toThrow(expect.objectContaining({ code: 'index-not-found' }));
				await expect(write).rejects.toThrow('Index "kb" does not exist');
				expect(ftCreate).not.toHaveBeenCalled();
				expect(exec).not.toHaveBeenCalled();
			});

			it('does not recreate the index when it is dropped between the check and the HASH write', async () => {
				const { store, exec } = await updateStore();
				jest.spyOn(store, 'checkIndexExists').mockResolvedValueOnce(true).mockResolvedValue(false);
				const ftCreate = jest.spyOn(GlideFt, 'create');

				await expect(store.addVectors(vectors, [doc({})], { ids: ['faq-1'] })).rejects.toThrow(
					expect.objectContaining({ code: 'index-not-found' }),
				);
				expect(ftCreate).not.toHaveBeenCalled();
				expect(exec).not.toHaveBeenCalled();
			});

			describe('createIndex', () => {
				it('resolves and creates nothing when the index exists', async () => {
					const { store } = await updateStore();
					jest.spyOn(store, 'checkIndexExists').mockResolvedValue(true);
					const ftCreate = jest.spyOn(GlideFt, 'create');
					await expect(store.createIndex()).resolves.toBeUndefined();
					expect(ftCreate).not.toHaveBeenCalled();
				});

				it('fails with index-not-found when the index is missing', async () => {
					const { store } = await updateStore();
					jest.spyOn(store, 'checkIndexExists').mockResolvedValue(false);
					const ftCreate = jest.spyOn(GlideFt, 'create');
					const create = store.createIndex();
					await expect(create).rejects.toThrow(
						expect.objectContaining({ code: 'index-not-found' }),
					);
					await expect(create).rejects.toThrow('Index "kb" does not exist');
					expect(ftCreate).not.toHaveBeenCalled();
				});

				it('rethrows a NOPERM or timeout failure unchanged', async () => {
					const { store } = await updateStore();
					const failure = new Error('NOPERM this user has no permissions to run FT.INFO');
					jest.spyOn(GlideFt, 'info').mockRejectedValue(failure);
					const ftCreate = jest.spyOn(GlideFt, 'create');
					const create = store.createIndex();
					await expect(create).rejects.toBe(failure);
					expect(ftCreate).not.toHaveBeenCalled();
				});
			});

			describe('with the real checkIndexExists', () => {
				it('fails with index-not-found when FT.INFO says the index is missing', async () => {
					const { store, exec } = await updateStore();
					jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error('Index with name kb not found'));
					const ftCreate = jest.spyOn(GlideFt, 'create');
					await expect(store.addVectors(vectors, [doc({})], { ids: ['faq-1'] })).rejects.toThrow(
						expect.objectContaining({ code: 'index-not-found' }),
					);
					expect(ftCreate).not.toHaveBeenCalled();
					expect(exec).not.toHaveBeenCalled();
				});

				it('rethrows a timeout instead of reporting a missing index', async () => {
					const { store, exec } = await updateStore();
					jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error('timeout'));
					const ftCreate = jest.spyOn(GlideFt, 'create');
					const write = store.addVectors(vectors, [doc({})], { ids: ['faq-1'] });
					await expect(write).rejects.toThrow('timeout');
					await expect(write).rejects.not.toThrow(
						expect.objectContaining({ code: 'index-not-found' }),
					);
					expect(ftCreate).not.toHaveBeenCalled();
					expect(exec).not.toHaveBeenCalled();
				});

				it('reports a missing search module', async () => {
					const { store } = await updateStore();
					jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error('unknown command FT.INFO'));
					await expect(store.addVectors(vectors, [doc({})], { ids: ['faq-1'] })).rejects.toThrow(
						expect.objectContaining({ code: 'search-module-missing' }),
					);
				});

				it('returns true when FT.INFO succeeds (HASH and JSON)', async () => {
					const { store } = await updateStore();
					jest.spyOn(GlideFt, 'info').mockResolvedValue(HASH_INDEX as never);
					await expect(store.checkIndexExists()).resolves.toBe(true);
					const json = await buildRetrieveStore(
						{ close: jest.fn(), exec: jest.fn(async () => []) } as never,
						{ ...config, keyPrefix: 'doc:', storageType: 'JSON', updateMode: true },
						embeddings,
						[],
						async () => normalizeIndexInfo(RECORDED_JSON_INDEX_1_2),
					);
					jest.spyOn(GlideFt, 'info').mockResolvedValue(RECORDED_JSON_INDEX_1_2 as never);
					await expect(json.checkIndexExists()).resolves.toBe(true);
				});
			});

			it('writes when the index still exists', async () => {
				const { store, exec } = await updateStore();
				jest.spyOn(store, 'checkIndexExists').mockResolvedValue(true);
				const ftCreate = jest.spyOn(GlideFt, 'create');

				await expect(store.addVectors(vectors, [doc({})], { ids: ['faq-1'] })).resolves.toEqual([
					'faq-1',
				]);
				expect(ftCreate).not.toHaveBeenCalled();
				expect(exec).toHaveBeenCalledTimes(1);
			});
		});
	});

	describe('non-finite vectors (Update mode)', () => {
		it.each([
			['JSON', 'NaN', NaN],
			['JSON', 'Infinity', Infinity],
			['HASH', 'NaN', NaN],
			['HASH', 'Infinity', Infinity],
		] as const)('rejects %s storage with %s before any write', async (storageType, _name, bad) => {
			const c = { close: jest.fn(), exec: jest.fn(async () => []) };
			const store = await buildRetrieveStore(
				c as never,
				{
					...config,
					keyPrefix: storageType === 'JSON' ? 'doc:' : 'doc:kb:',
					storageType,
					updateMode: true,
				},
				embeddings,
				[],
				async () =>
					normalizeIndexInfo(storageType === 'JSON' ? RECORDED_JSON_INDEX_1_2 : HASH_INDEX),
			);
			const dim = storageType === 'JSON' ? 4 : 1536;
			const vector = new Array(dim).fill(0.1);
			vector[1] = bad;
			const ftInfo = jest.spyOn(GlideFt, 'info');
			const custom = jest.spyOn(Batch.prototype, 'customCommand');
			const write = store.addVectors([vector], [new Document({ pageContent: 'x', metadata: {} })], {
				ids: ['faq-1'],
			});
			await expect(write).rejects.toThrow(expect.objectContaining({ code: 'embeddings-response' }));
			await expect(write).rejects.toThrow('expected');
			expect(ftInfo).not.toHaveBeenCalled();
			expect(custom).not.toHaveBeenCalled();
			expect(c.exec).not.toHaveBeenCalled();
		});
	});

	describe('Update mode checks', () => {
		/** An update store; `exists` is a spy so tests can show it is never asked. */
		async function updateStore(idField?: string) {
			const c = { close: jest.fn(), exists: jest.fn() };
			const store = await buildRetrieveStore(
				c as never,
				{ ...config, updateMode: true, idField },
				embeddings,
				[],
				async () => normalizeIndexInfo(HASH_INDEX),
			);
			const write = jest
				.spyOn(Object.getPrototypeOf(N8nValkeyVectorStore.prototype), 'addDocuments')
				.mockResolvedValue(['faq-1']);
			embeddings.embedDocuments.mockClear();
			return { store, write, c };
		}
		const doc = (metadata: Record<string, unknown>) => ({ pageContent: 'x', metadata });

		it('passes the Update ID to the library without checking that the document exists', async () => {
			const { store, write, c } = await updateStore();
			await expect(store.addDocuments([doc({})], { ids: ['faq-9'] })).resolves.toEqual(['faq-1']);
			expect(c.exists).not.toHaveBeenCalled();
			expect(write).toHaveBeenCalledWith([expect.anything()], { ids: ['faq-9'] });
		});

		it.each([[undefined], [[]], [['']], [['  ']]])(
			'fails without an Update ID (%p)',
			async (ids) => {
				const { store, write } = await updateStore();
				await expect(store.addDocuments([doc({})], { ids })).rejects.toThrow(
					'Update needs the ID of the document to write',
				);
				expect(write).not.toHaveBeenCalled();
			},
		);

		it.each([
			[123, '123'],
			[0, '0'],
			[-5, '-5'],
			[1.5, '1.5'],
		])('uses the numeric Update ID %p as the text %p', async (id, text) => {
			const { store, write } = await updateStore();
			await store.addDocuments([doc({})], { ids: [id as never] });
			expect(write).toHaveBeenCalledWith([expect.anything()], { ids: [text] });
		});

		it.each([[NaN], [Infinity], [-Infinity], [{}], [true], [null], [BigInt(10)]])(
			'rejects the Update ID %p with a type message, before embedding',
			async (id) => {
				const { store, write } = await updateStore();
				const rejected = store.addDocuments([doc({})], { ids: [id as never] });
				await expect(rejected).rejects.toThrow(expect.objectContaining({ code: 'invalid-id' }));
				await expect(rejected).rejects.toThrow(
					'Update ID must be a non-empty string or number, got',
				);
				expect(embeddings.embedDocuments).not.toHaveBeenCalled();
				expect(write).not.toHaveBeenCalled();
			},
		);

		it('accepts a numeric Update ID with the same number in the ID Metadata Field', async () => {
			const { store, write } = await updateStore('doc_key');
			await store.addDocuments([doc({ doc_key: 123 })], { ids: [123 as never] });
			expect(write).toHaveBeenCalledWith([expect.anything()], { ids: ['123'] });
		});

		it('fills a missing ID Metadata Field with the numeric Update ID as text', async () => {
			const { store, write } = await updateStore('doc_key');
			await store.addDocuments([doc({ topic: 'billing' })], { ids: [123 as never] });
			const [[written]] = write.mock.calls[0] as [Array<{ metadata: unknown }>];
			expect(written.metadata).toEqual({ topic: 'billing', doc_key: '123' });
		});

		it('rejects a numeric Update ID that differs from the ID Metadata Field', async () => {
			const { store, write } = await updateStore('doc_key');
			await expect(
				store.addDocuments([doc({ doc_key: 124 })], { ids: [123 as never] }),
			).rejects.toThrow('Update ID "123" does not match metadata field "doc_key" ("124")');
			expect(write).not.toHaveBeenCalled();
		});

		it('fills a missing ID Metadata Field with the Update ID', async () => {
			const { store, write } = await updateStore('doc_key');
			await store.addDocuments([doc({ topic: 'billing' })], { ids: ['doc:kb:faq-1'] });
			const [[written]] = write.mock.calls[0] as [Array<{ metadata: unknown }>];
			expect(written.metadata).toEqual({ topic: 'billing', doc_key: 'faq-1' });
		});

		it('accepts a matching ID Metadata Field, including 1 for "1"', async () => {
			const { store, write } = await updateStore('doc_key');
			await store.addDocuments([doc({ doc_key: 1 })], { ids: ['1'] });
			expect(write).toHaveBeenCalled();
		});

		it('fails when the ID Metadata Field differs from the Update ID, before embedding', async () => {
			const store = await buildRetrieveStore(
				client() as never,
				{ ...config, updateMode: true, idField: 'doc_key' },
				embeddings,
				[],
				async () => normalizeIndexInfo(HASH_INDEX),
			);
			// The library's addDocuments runs for real and would embed; only its write is mocked.
			const write = jest
				.spyOn(Object.getPrototypeOf(N8nValkeyVectorStore.prototype), 'addVectors')
				.mockResolvedValue(['faq-1']);
			embeddings.embedDocuments.mockClear();
			await expect(
				store.addDocuments([doc({ doc_key: 'faq-2' })], { ids: ['faq-1'] }),
			).rejects.toThrow('Update ID "faq-1" does not match metadata field "doc_key" ("faq-2")');
			expect(embeddings.embedDocuments).not.toHaveBeenCalled();
			expect(write).not.toHaveBeenCalled();
		});
	});
});

describe('N8nValkeyVectorStore with Storage Type JSON', () => {
	const query = [1, 0, 0, 0];
	const reply = (hits: Array<[string, Array<[string, string]>]>) => [
		hits.length,
		hits.map(([key, fields]) => ({
			key,
			value: fields.map(([k, v]) => ({ key: k, value: v })),
		})),
	];

	async function jsonStore(rows: object[]) {
		return await buildRetrieveStore(
			client() as never,
			{ ...config, keyPrefix: 'doc:', storageType: 'JSON' },
			embeddings,
			rows,
			async () => normalizeIndexInfo(RECORDED_JSON_INDEX_1_2),
		);
	}

	afterEach(() => jest.restoreAllMocks());

	it('searches with the filter on the dotless attributes and returns the whole document', async () => {
		const store = await jsonStore([
			{ field: 'tenant', operator: 'is', value: 'a' },
			{ field: 'year', operator: 'between', value: 2020, valueTo: 2024 },
		]);
		const search = jest.spyOn(GlideFt, 'search').mockResolvedValue(reply([]) as never);
		const hash = jest.spyOn(
			N8nValkeyVectorStore.prototype,
			'similaritySearchVectorWithScoreAndMetadata',
		);
		await store.similaritySearchVectorWithScore(query, 3);
		expect(hash).not.toHaveBeenCalled();
		const [, index, queryString, options] = search.mock.calls[0];
		expect(index).toBe('kb');
		expect(queryString).toBe(
			'@metadata_tenant:{a} @metadata_year:[2020 2024] => [KNN 3 @content_vector $vector AS vector_score]',
		);
		expect(options).toEqual({
			params: [{ key: 'vector', value: Buffer.from(new Float32Array(query).buffer) }],
			returnFields: [{ fieldIdentifier: '$' }, { fieldIdentifier: 'vector_score' }],
			limit: { offset: 0, count: 3 },
			dialect: 2,
		});
	});

	it('ignores a caller filter and searches without a filter when none is set', async () => {
		const store = await jsonStore([]);
		const search = jest.spyOn(GlideFt, 'search').mockResolvedValue(reply([]) as never);
		const call = store.similaritySearchVectorWithScore.bind(store) as (
			q: number[],
			k: number,
			f?: unknown,
		) => Promise<unknown>;
		await call(query, 2, '@metadata_tenant:{other}');
		expect(search.mock.calls[0][2]).toBe('* => [KNN 2 @content_vector $vector AS vector_score]');
	});

	it('returns content, metadata, ID and score, nearest first', async () => {
		const store = await jsonStore([]);
		jest.spyOn(GlideFt, 'search').mockResolvedValue(
			reply([
				[
					'doc:3',
					[
						['$', '{"content":"three","metadata":{"tenant":"a","year":2030}}'],
						['vector_score', '1'],
					],
				],
				[
					'doc:1',
					[
						['$', '{"content":"one \\"x\\"","metadata":{"tenant":"a","year":2020}}'],
						['vector_score', '0'],
					],
				],
			]) as never,
		);
		const results = await store.similaritySearchVectorWithScore(query, 2);
		expect(results).toEqual([
			[new Document({ id: '1', pageContent: 'one "x"', metadata: { tenant: 'a', year: 2020 } }), 0],
			[new Document({ id: '3', pageContent: 'three', metadata: { tenant: 'a', year: 2030 } }), 1],
		]);
	});

	it('does not search with a wrong query dimension', async () => {
		const store = await jsonStore([]);
		const search = jest.spyOn(GlideFt, 'search');
		await expect(store.similaritySearchVectorWithScore([1, 0], 2)).rejects.toThrow(
			'dimension 4, but the connected embeddings produce 2',
		);
		expect(search).not.toHaveBeenCalled();
	});
});
