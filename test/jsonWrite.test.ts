import { Document } from '@langchain/core/documents';
import { Batch, ClusterBatch, GlideClusterClient, GlideFt } from '@valkey/valkey-glide';

import {
	addJsonVectors,
	buildJsonDocument,
	toJsonKey,
} from '../nodes/ValkeyVectorStore/shared/jsonWrite';
import type { JsonWriteConfig } from '../nodes/ValkeyVectorStore/shared/jsonWrite';

const config: JsonWriteConfig = {
	indexName: 'kb',
	keyPrefix: 'doc:kb:',
	contentKey: 'content',
	metadataKey: 'metadata',
	vectorKey: 'content_vector',
	metric: 'COSINE',
	algorithm: 'HNSW',
};

const doc = (text: string, metadata: Record<string, unknown> = {}) =>
	new Document({ pageContent: text, metadata });

afterEach(() => jest.restoreAllMocks());

describe('toJsonKey', () => {
	it('adds the key prefix once', () => {
		expect(toJsonKey('a', 'doc:kb:')).toBe('doc:kb:a');
		expect(toJsonKey('doc:kb:a', 'doc:kb:')).toBe('doc:kb:a');
	});
});

describe('buildJsonDocument', () => {
	it('stores content, a metadata object and the embedding as a number array', () => {
		const json = buildJsonDocument(config, [0.5, 1], doc('hello', { tenant: 'a', year: 2020 }));
		expect(JSON.parse(json)).toEqual({
			content: 'hello',
			metadata: { tenant: 'a', year: 2020 },
			content_vector: [0.5, 1],
		});
	});

	it('uses the configured Content Key, Metadata Key and Embedding Key', () => {
		const json = buildJsonDocument(
			{ contentKey: 'text', metadataKey: 'meta', vectorKey: 'emb' },
			[1],
			doc('x', { a: ['b'] }),
		);
		expect(JSON.parse(json)).toEqual({ text: 'x', meta: { a: ['b'] }, emb: [1] });
	});
});

describe('addJsonVectors', () => {
	function standalone() {
		return { exec: jest.fn(async () => []) };
	}

	function spyBatch() {
		return {
			custom: jest.spyOn(Batch.prototype, 'customCommand'),
			del: jest.spyOn(Batch.prototype, 'del'),
			expire: jest.spyOn(Batch.prototype, 'expire'),
		};
	}

	it('creates the index ON JSON when it does not exist, then writes with JSON.SET', async () => {
		jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error('Index with name kb not found'));
		const create = jest.spyOn(GlideFt, 'create').mockResolvedValue('OK');
		const { custom, del, expire } = spyBatch();
		const client = standalone();

		const ids = await addJsonVectors(
			client as never,
			config,
			[[0.1, 0.2, 0.3]],
			[doc('hello', { tenant: 'a' })],
			undefined,
			[{ name: 'tenant', type: 'TAG' }],
		);

		expect(create).toHaveBeenCalledTimes(1);
		const [, name, schema, options] = create.mock.calls[0];
		expect(name).toBe('kb');
		expect(options).toMatchObject({ dataType: 'JSON', prefixes: ['doc:kb:'] });
		expect(schema).toEqual([
			expect.objectContaining({
				type: 'VECTOR',
				name: '$.content_vector',
				alias: 'content_vector',
				attributes: expect.objectContaining({ dimensions: 3, distanceMetric: 'COSINE' }),
			}),
			expect.objectContaining({
				type: 'TAG',
				name: '$.metadata.tenant',
				alias: 'metadata_tenant',
			}),
		]);
		expect(custom).toHaveBeenCalledTimes(1);
		const args = custom.mock.calls[0][0] as string[];
		expect(args.slice(0, 3)).toEqual(['JSON.SET', expect.stringMatching(/^doc:kb:/), '$']);
		expect(JSON.parse(args[3])).toEqual({
			content: 'hello',
			metadata: { tenant: 'a' },
			content_vector: [0.1, 0.2, 0.3],
		});
		expect(ids).toHaveLength(1);
		expect(args[1]).toBe(`doc:kb:${ids[0]}`);
		// Random IDs: no DEL. No TTL: no EXPIRE.
		expect(del).not.toHaveBeenCalled();
		expect(expire).not.toHaveBeenCalled();
		expect(client.exec).toHaveBeenCalledTimes(1);
	});

	it('does not create an index that exists', async () => {
		jest.spyOn(GlideFt, 'info').mockResolvedValue({ index_name: 'kb' } as never);
		const create = jest.spyOn(GlideFt, 'create');
		spyBatch();
		await addJsonVectors(standalone() as never, config, [[1]], [doc('x')], undefined, []);
		expect(create).not.toHaveBeenCalled();
	});

	it('does not check or create the index with createIndex false (Update)', async () => {
		const info = jest.spyOn(GlideFt, 'info');
		const create = jest.spyOn(GlideFt, 'create');
		spyBatch();
		const client = standalone();
		await addJsonVectors(
			client as never,
			{ ...config, createIndex: false },
			[[1]],
			[doc('x')],
			['a'],
			[],
		);
		expect(info).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(client.exec).toHaveBeenCalledTimes(1);
	});

	it('fails with a clear error when the server has no search module', async () => {
		jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error('unknown command FT.INFO'));
		const create = jest.spyOn(GlideFt, 'create');
		const write = addJsonVectors(standalone() as never, config, [[1]], [doc('x')], undefined, []);
		await expect(write).rejects.toThrow(expect.objectContaining({ code: 'search-module-missing' }));
		expect(create).not.toHaveBeenCalled();
	});

	it.each(['timeout', 'NOAUTH Authentication required', 'NOPERM no permissions'])(
		'rethrows an FT.INFO error that is not "index missing" (%s) and writes nothing',
		async (message) => {
			jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error(message));
			const create = jest.spyOn(GlideFt, 'create');
			const client = standalone();
			await expect(
				addJsonVectors(client as never, config, [[1]], [doc('x')], undefined, []),
			).rejects.toThrow(message);
			expect(create).not.toHaveBeenCalled();
			expect(client.exec).not.toHaveBeenCalled();
		},
	);

	it('passes the index-exists error of a concurrent FT.CREATE to the caller', async () => {
		jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error('not found'));
		jest.spyOn(GlideFt, 'create').mockRejectedValue(new Error('Index kb already exists'));
		const client = standalone();
		await expect(
			addJsonVectors(client as never, config, [[1]], [doc('x')], undefined, []),
		).rejects.toThrow('already exists');
		expect(client.exec).not.toHaveBeenCalled();
	});

	it('with IDs: deletes the key first (replace by ID), keeps the prefix once, and sets the TTL', async () => {
		jest.spyOn(GlideFt, 'info').mockResolvedValue({} as never);
		const { custom, del, expire } = spyBatch();
		const written = await addJsonVectors(
			standalone() as never,
			{ ...config, ttl: 60 },
			[[1], [2]],
			[doc('a'), doc('b')],
			['faq-1', 'doc:kb:faq-2'],
			[],
		);
		expect(written).toEqual(['faq-1', 'faq-2']);
		expect(del.mock.calls).toEqual([[['doc:kb:faq-1']], [['doc:kb:faq-2']]]);
		expect(custom.mock.calls.map((c) => (c[0] as string[])[1])).toEqual([
			'doc:kb:faq-1',
			'doc:kb:faq-2',
		]);
		expect(expire.mock.calls).toEqual([
			['doc:kb:faq-1', 60],
			['doc:kb:faq-2', 60],
		]);
		// DEL comes before JSON.SET for the same key.
		expect(del.mock.invocationCallOrder[0]).toBeLessThan(custom.mock.invocationCallOrder[0]);
	});

	it('sends one non-atomic batch per batchSize documents', async () => {
		jest.spyOn(GlideFt, 'info').mockResolvedValue({} as never);
		spyBatch();
		const client = standalone();
		await addJsonVectors(
			client as never,
			{ ...config, batchSize: 2 },
			[[1], [2], [3]],
			[doc('a'), doc('b'), doc('c')],
			undefined,
			[],
		);
		expect(client.exec).toHaveBeenCalledTimes(2);
		expect(client.exec).toHaveBeenCalledWith(expect.any(Batch), true);
		expect((client.exec.mock.calls[0] as unknown[])[0]).toHaveProperty('isAtomic', false);
	});

	it('rejects mismatched inputs before it touches the server', async () => {
		const info = jest.spyOn(GlideFt, 'info');
		const client = standalone();
		await expect(
			addJsonVectors(client as never, config, [[1], [2]], [doc('a')], undefined, []),
		).rejects.toThrow('does not match vectors.length');
		await expect(
			addJsonVectors(client as never, config, [[1]], [doc('a')], ['a', 'b'], []),
		).rejects.toThrow('ids.length (2)');
		await expect(addJsonVectors(client as never, config, [], [], undefined, [])).rejects.toThrow(
			'No vectors provided',
		);
		expect(info).not.toHaveBeenCalled();
	});

	describe('on a cluster', () => {
		function clusterClient(infoFailures: Record<string, number> = {}) {
			const client = Object.create(GlideClusterClient.prototype) as GlideClusterClient;
			const seen: string[] = [];
			const customCommand = jest.fn(async (args: string[], options?: { route?: unknown }) => {
				if (args[0] === 'CLUSTER') {
					return [
						'a 10.0.0.1:7000@17000 master - 0 0 1 connected 0-5460',
						'b 10.0.0.2:7001@17001 master - 0 0 2 connected 5461-10922',
						'c 10.0.0.3:7002@17002 slave a 0 0 1 connected',
						'd 10.0.0.4:7003@17003 master,fail - 0 0 3 disconnected',
					].join('\n');
				}
				const route = options?.route as { host: string; port: number };
				const address = `${route.host}:${route.port}`;
				seen.push(address);
				if ((infoFailures[address] ?? 0) > 0) {
					infoFailures[address] -= 1;
					throw new Error('Index with name kb not found');
				}
				return 'OK';
			});
			const exec = jest.fn(async () => []);
			Object.assign(client, { customCommand, exec });
			return { client, seen, exec };
		}

		it('waits until every primary has the new index before it writes', async () => {
			jest.spyOn(GlideFt, 'info').mockRejectedValue(new Error('not found'));
			const create = jest.spyOn(GlideFt, 'create').mockResolvedValue('OK');
			const custom = jest.spyOn(ClusterBatch.prototype, 'customCommand');
			const { client, seen, exec } = clusterClient({ '10.0.0.2:7001': 2 });

			await addJsonVectors(client as never, config, [[1]], [doc('x')], undefined, []);

			expect(create).toHaveBeenCalledTimes(1);
			// Failed and not-ready primaries: 10.0.0.2 is asked three times. The
			// replica and the failed primary are never asked.
			expect(seen).toEqual(['10.0.0.1:7000', '10.0.0.2:7001', '10.0.0.2:7001', '10.0.0.2:7001']);
			expect(exec).toHaveBeenCalledWith(expect.any(ClusterBatch), true);
			expect(custom).toHaveBeenCalledTimes(1);
		});

		it('does not wait when the index exists', async () => {
			jest.spyOn(GlideFt, 'info').mockResolvedValue({} as never);
			const { client, seen } = clusterClient();
			await addJsonVectors(client as never, config, [[1]], [doc('x')], undefined, []);
			expect(seen).toEqual([]);
		});
	});
});
