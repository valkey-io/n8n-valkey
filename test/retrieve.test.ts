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

	it('fails with "not implemented yet" for Storage Type JSON and closes the client', async () => {
		const c = client();
		const readInfo = jest.fn(async () => null);
		await expect(
			buildRetrieveStore(c as never, { ...config, storageType: 'JSON' }, embeddings, [], readInfo),
		).rejects.toThrow('Storage Type JSON is not implemented yet');
		expect(readInfo).not.toHaveBeenCalled();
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
