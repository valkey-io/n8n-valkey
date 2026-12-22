import {
	assertCompatible,
	buildJsonIndexDefinition,
	metadataFields,
	normalizeIndexInfo,
	readIndexInfo,
} from '../nodes/ValkeyVectorStore/shared/indexSchema';
import type { CompatibilityConfig } from '../nodes/ValkeyVectorStore/shared/indexSchema';
import { SEARCH_MODULE_MISSING } from '../nodes/ValkeyVectorStore/shared/errors';
import type { ValkeyUserError } from '../nodes/ValkeyVectorStore/shared/errors';
import {
	HASH_INDEX,
	JSON_INDEX,
	RECORDED_HASH_INDEX,
	RECORDED_JSON_INDEX_1_0,
	RECORDED_JSON_INDEX_1_0_CLUSTER_NODE,
	RECORDED_JSON_INDEX_1_2,
	RECORDED_JSON_INDEX_1_2_CLUSTER_NODE,
} from './fixtures/ftInfo';

const config: CompatibilityConfig = {
	indexName: 'kb',
	keyPrefix: 'doc:kb:',
	vectorKey: 'content_vector',
	metadataKey: 'metadata',
	metric: 'COSINE',
};

describe('normalizeIndexInfo', () => {
	it('normalizes a reply recorded from a real ValkeySearch server', () => {
		const info = normalizeIndexInfo(RECORDED_HASH_INDEX as never);
		expect(info.dataType).toBe('HASH');
		expect(info.prefixes).toEqual(['probe5:']);
		expect(info.vectors).toEqual([
			{ name: 'v', attribute: 'v', dim: 4, metric: 'COSINE', algorithm: 'HNSW' },
		]);
		expect(metadataFields(info, 'metadata')).toEqual([{ name: 'year', type: 'NUMERIC' }]);
	});

	it('normalizes a HASH index', () => {
		const info = normalizeIndexInfo(HASH_INDEX);
		expect(info.dataType).toBe('HASH');
		expect(info.prefixes).toEqual(['doc:kb:']);
		expect(info.vectors).toEqual([
			{
				name: 'content_vector',
				attribute: 'content_vector',
				dim: 1536,
				metric: 'COSINE',
				algorithm: 'HNSW',
			},
		]);
		expect(metadataFields(info, 'metadata')).toEqual([
			{ name: 'source', type: 'TAG' },
			{ name: 'year', type: 'NUMERIC' },
		]);
	});

	it('accepts Buffer values and RediSearch-style keys', () => {
		const info = normalizeIndexInfo({
			index_name: Buffer.from('kb'),
			index_definition: { key_type: Buffer.from('HASH'), prefixes: [Buffer.from('doc:kb:')] },
			attributes: [
				{
					identifier: 'v',
					attribute: 'v',
					type: 'VECTOR',
					DIM: 4,
					DISTANCE: 'L2',
					ALGORITHM: 'FLAT',
				},
			],
		});
		expect(info.dataType).toBe('HASH');
		expect(info.prefixes).toEqual(['doc:kb:']);
		expect(info.vectors[0]).toEqual({
			name: 'v',
			attribute: 'v',
			dim: 4,
			metric: 'L2',
			algorithm: 'FLAT',
		});
	});

	// Attribute entries recorded on 2026-10-29 with Glide from two servers, for
	// `metadata.t TAG SEPARATOR "|" CASESENSITIVE` and a default `metadata.d TAG`,
	// with the hash fields renamed to the `metadata_<name>` layout the library
	// now writes. The SEPARATOR and CASESENSITIVE shapes are as recorded.
	const vectorAttribute = [
		'identifier',
		'v',
		'attribute',
		'v',
		'type',
		'VECTOR',
		'index',
		['dimensions', 2, 'distance_metric', 'COSINE', 'algorithm', ['name', 'FLAT']],
	];
	const withAttributes = (...attributes: unknown[]) =>
		normalizeIndexInfo({
			index_name: 'kb',
			index_definition: ['key_type', 'HASH', 'prefixes', ['p:']],
			attributes: [vectorAttribute, ...attributes],
		} as never);

	it('reads TAG separator and CASESENSITIVE sent as a value (search module 66049)', () => {
		const info = withAttributes(
			[
				'identifier',
				'metadata_d',
				'attribute',
				'metadata_d',
				'user_indexed_memory',
				0,
				'type',
				'TAG',
				'SEPARATOR',
				',',
				'CASESENSITIVE',
				'0',
				'size',
				'0',
			],
			[
				'identifier',
				'metadata_t',
				'attribute',
				'metadata_t',
				'user_indexed_memory',
				0,
				'type',
				'TAG',
				'SEPARATOR',
				'|',
				'CASESENSITIVE',
				'1',
				'size',
				'0',
			],
		);
		expect(metadataFields(info, 'metadata')).toEqual([
			{ name: 'd', type: 'TAG' },
			{ name: 't', type: 'TAG', separator: '|', caseSensitive: true },
		]);
	});

	it('keeps a TAG field whose CASESENSITIVE is a bare flag (search module 10003)', () => {
		const info = withAttributes(
			[
				'identifier',
				'metadata_d',
				'attribute',
				'metadata_d',
				'type',
				'TAG',
				'SEPARATOR',
				',',
				'size',
				'0',
			],
			[
				'identifier',
				'metadata_t',
				'attribute',
				'metadata_t',
				'type',
				'TAG',
				'SEPARATOR',
				'|',
				'CASESENSITIVE',
				'size',
				'0',
			],
		);
		expect(metadataFields(info, 'metadata')).toEqual([
			{ name: 'd', type: 'TAG' },
			{ name: 't', type: 'TAG', separator: '|', caseSensitive: true },
		]);
	});

	it('reads a bare CASESENSITIVE flag at the end of an entry', () => {
		const info = withAttributes(['identifier', 'metadata_t', 'type', 'TAG', 'CASESENSITIVE']);
		expect(metadataFields(info, 'metadata')).toEqual([
			{ name: 't', type: 'TAG', caseSensitive: true },
		]);
	});

	it('still skips a malformed odd-length entry', () => {
		const info = withAttributes(['identifier', 'metadata_t', 'type', 'TAG', 'size']);
		expect(metadataFields(info, 'metadata')).toEqual([]);
	});
});

describe('readIndexInfo', () => {
	const client = {} as never;

	it('returns null for a missing index', async () => {
		const ftInfo = async () => {
			throw new Error("Index with name 'kb' not found");
		};
		await expect(readIndexInfo(client, 'kb', ftInfo)).resolves.toBeNull();
	});

	it('reports a missing search module', async () => {
		const ftInfo = async () => {
			throw new Error("ERR unknown command 'FT.INFO'");
		};
		await expect(readIndexInfo(client, 'kb', ftInfo)).rejects.toThrow(SEARCH_MODULE_MISSING);
	});

	it.each([
		'timed out',
		'NOAUTH Authentication required.',
		"NOPERM no permissions to run the 'FT.INFO' command",
	])('passes "%s" through unchanged', async (message) => {
		const original = new Error(message);
		const ftInfo = async () => {
			throw original;
		};
		await expect(readIndexInfo(client, 'kb', ftInfo)).rejects.toBe(original);
	});
});

describe('assertCompatible', () => {
	const info = normalizeIndexInfo(HASH_INDEX);

	it('accepts a matching index', () => {
		expect(() =>
			assertCompatible(
				info,
				{ ...config, dimension: 1536, declaredFields: [{ name: 'source', type: 'TAG' }] },
				'insert',
			),
		).not.toThrow();
	});

	it('rejects a JSON index', () => {
		expect(() => assertCompatible(normalizeIndexInfo(JSON_INDEX), config, 'retrieve')).toThrow(
			'uses JSON storage, but Storage Type is HASH',
		);
	});

	it('rejects a different prefix', () => {
		expect(() => assertCompatible(info, { ...config, keyPrefix: 'kb:' }, 'retrieve')).toThrow(
			'not the configured key prefix "kb:"',
		);
	});

	it('rejects a missing vector field', () => {
		expect(() => assertCompatible(info, { ...config, vectorKey: 'embedding' }, 'retrieve')).toThrow(
			'no VECTOR field named "embedding"',
		);
	});

	it('rejects a metric mismatch', () => {
		expect(() => assertCompatible(info, { ...config, metric: 'L2' }, 'retrieve')).toThrow(
			'uses distance metric COSINE',
		);
	});

	it.each(['insert', 'retrieve'] as const)(
		'rejects a dimension mismatch on %s, naming both dimensions',
		(mode) => {
			expect(() => assertCompatible(info, { ...config, dimension: 768 }, mode)).toThrow(
				'dimension 1536, but the connected embeddings produce 768',
			);
		},
	);

	describe('a vector field whose metric or dimension cannot be read', () => {
		const indexWithVectorParams = (vectorParams: Record<string, unknown>) =>
			normalizeIndexInfo({
				index_name: 'kb',
				key_type: 'HASH',
				key_prefixes: ['doc:kb:'],
				fields: [{ identifier: 'content_vector', type: 'VECTOR', vector_params: vectorParams }],
			});

		const errorFor = (
			unreadable: ReturnType<typeof indexWithVectorParams>,
			mode: 'insert' | 'retrieve',
		) => {
			try {
				assertCompatible(unreadable, { ...config, dimension: 1536 }, mode);
			} catch (error) {
				return error as ValkeyUserError;
			}
			throw new Error('assertCompatible did not throw');
		};

		it.each(['insert', 'retrieve'] as const)(
			'rejects a reply whose vector parameters use unknown keys on %s',
			(mode) => {
				const unreadable = normalizeIndexInfo({
					index_name: 'kb',
					key_type: 'HASH',
					key_prefixes: ['doc:kb:'],
					fields: [
						{
							identifier: 'content_vector',
							type: 'VECTOR',
							vector_spec: { DIM: 1536, METRIC: 'COSINE' },
						},
					],
				});
				const error = errorFor(unreadable, mode);
				expect(error.message).toContain('did not report a distance metric');
				expect(error.code).toBe('index-incompatible');
			},
		);

		it.each(['insert', 'retrieve'] as const)('rejects a missing distance metric on %s', (mode) => {
			const error = errorFor(indexWithVectorParams({ dimension: 1536, algorithm: 'HNSW' }), mode);
			expect(error.message).toContain(
				'did not report a distance metric for the VECTOR field "content_vector"',
			);
			expect(error.code).toBe('index-incompatible');
		});

		it.each([
			['missing', undefined],
			['not a number', 'large'],
			['zero', 0],
			['not a whole number', 1.5],
		])('rejects a dimension that is %s', (_label, dimension) => {
			const error = errorFor(
				indexWithVectorParams({ distance_metric: 'COSINE', dimension, algorithm: 'HNSW' }),
				'retrieve',
			);
			expect(error.message).toContain(
				'did not report a dimension for the VECTOR field "content_vector"',
			);
			expect(error.code).toBe('index-incompatible');
		});

		it('rejects a missing dimension even when the embedding dimension is not known', () => {
			expect(() =>
				assertCompatible(
					indexWithVectorParams({ distance_metric: 'COSINE', algorithm: 'HNSW' }),
					config,
					'retrieve',
				),
			).toThrow('did not report a dimension');
		});
	});

	it('rejects a missing declared field on insert', () => {
		expect(() =>
			assertCompatible(
				info,
				{ ...config, declaredFields: [{ name: 'category', type: 'TAG' }] },
				'insert',
			),
		).toThrow('no indexed metadata field "category"');
	});

	it('rejects a declared field with another type on insert', () => {
		expect(() =>
			assertCompatible(
				info,
				{ ...config, declaredFields: [{ name: 'year', type: 'TAG' }] },
				'insert',
			),
		).toThrow('"year" is indexed as NUMERIC');
	});

	it('ignores declared fields on retrieve', () => {
		expect(() =>
			assertCompatible(
				info,
				{ ...config, declaredFields: [{ name: 'category', type: 'TAG' }] },
				'retrieve',
			),
		).not.toThrow();
	});

	describe('metadata field names', () => {
		const withMetadataField = (identifier: string, attribute: string) => ({
			...info,
			fields: [
				...info.fields.filter((f) => f.type === 'VECTOR'),
				{ identifier, attribute, type: 'TAG' },
			],
		});

		it.each(['insert', 'retrieve'] as const)(
			'rejects a metadata field read from a dotted hash field but queried as `metadata_<name>` on %s',
			(mode) => {
				expect(() =>
					assertCompatible(withMetadataField('metadata.tenant', 'metadata_tenant'), config, mode),
				).toThrow(
					expect.objectContaining({
						code: 'index-incompatible',
						message: expect.stringContaining(
							'reads metadata field "metadata_tenant" from the hash field "metadata.tenant", but the node writes it to "metadata_tenant"',
						) as unknown,
					}),
				);
			},
		);

		it('rejects a metadata field queried under another name', () => {
			expect(() =>
				assertCompatible(withMetadataField('metadata_tenant', 't'), config, 'retrieve'),
			).toThrow(
				'names metadata field "metadata_tenant" "t" in queries, but the node queries it as "metadata_tenant"',
			);
		});

		it('rejects a field queried as a metadata field but read from another hash field', () => {
			expect(() =>
				assertCompatible(withMetadataField('tenant', 'metadata_tenant'), config, 'retrieve'),
			).toThrow(
				'reads metadata field "metadata_tenant" from the hash field "tenant", but the node writes it to "metadata_tenant"',
			);
		});

		it('ignores TAG and NUMERIC fields outside the metadata key', () => {
			expect(() =>
				assertCompatible(withMetadataField('category', 'cat'), config, 'retrieve'),
			).not.toThrow();
		});
	});

	it('throws rather than logging', () => {
		const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
		const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
		expect(() => assertCompatible(info, { ...config, metric: 'IP' }, 'retrieve')).toThrow();
		expect(warn).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
		warn.mockRestore();
		log.mockRestore();
	});
});

describe('JSON indexes (recorded on valkey-search 1.0.3 and 1.2.1)', () => {
	const jsonConfig: CompatibilityConfig = {
		...config,
		indexName: 'idx',
		keyPrefix: 'doc:',
		storageType: 'JSON',
	};
	const recorded = {
		'1.0.3 standalone': RECORDED_JSON_INDEX_1_0,
		'1.0.3 cluster node': RECORDED_JSON_INDEX_1_0_CLUSTER_NODE,
		'1.2.1 standalone': RECORDED_JSON_INDEX_1_2,
		'1.2.1 cluster node': RECORDED_JSON_INDEX_1_2_CLUSTER_NODE,
	};

	describe.each(Object.entries(recorded))('%s', (_name, raw) => {
		it('normalizes the JSON paths and the AS attributes', () => {
			const info = normalizeIndexInfo(raw as never);
			expect(info.dataType).toBe('JSON');
			expect(info.prefixes).toEqual(['doc:']);
			expect(info.vectors).toEqual([
				{
					name: '$.content_vector',
					attribute: 'content_vector',
					dim: 4,
					metric: 'COSINE',
					algorithm: 'HNSW',
				},
			]);
			expect(info.fields.map((f) => [f.identifier, f.attribute, f.type]).sort()).toEqual([
				['$.content_vector', 'content_vector', 'VECTOR'],
				['$.metadata.tenant', 'metadata_tenant', 'TAG'],
				['$.metadata.year', 'metadata_year', 'NUMERIC'],
			]);
		});

		it('lists the metadata fields by JSON path', () => {
			const fields = metadataFields(normalizeIndexInfo(raw as never), 'metadata');
			expect(fields).toEqual(
				expect.arrayContaining([
					{ name: 'tenant', type: 'TAG' },
					{ name: 'year', type: 'NUMERIC' },
				]),
			);
			expect(fields).toHaveLength(2);
		});

		it('is compatible with Storage Type JSON', () => {
			const info = normalizeIndexInfo(raw as never);
			expect(assertCompatible(info, jsonConfig, 'retrieve').dim).toBe(4);
			expect(() =>
				assertCompatible(
					info,
					{
						...jsonConfig,
						dimension: 4,
						declaredFields: [
							{ name: 'tenant', type: 'TAG' },
							{ name: 'year', type: 'NUMERIC' },
						],
					},
					'insert',
				),
			).not.toThrow();
		});

		it('is rejected with Storage Type HASH, set or unset', () => {
			const info = normalizeIndexInfo(raw as never);
			for (const storageType of [undefined, 'HASH' as const]) {
				expect(() => assertCompatible(info, { ...jsonConfig, storageType }, 'retrieve')).toThrow(
					'uses JSON storage, but Storage Type is HASH. Set Storage Type to JSON',
				);
			}
		});
	});

	it('rejects a HASH index with Storage Type JSON', () => {
		const call = () =>
			assertCompatible(
				normalizeIndexInfo(HASH_INDEX),
				{ ...config, storageType: 'JSON' },
				'retrieve',
			);
		expect(call).toThrow('uses HASH storage, but Storage Type is JSON');
		expect(call).toThrow(expect.objectContaining({ code: 'index-incompatible' }));
	});

	it('accepts a HASH index with Storage Type HASH', () => {
		expect(() =>
			assertCompatible(
				normalizeIndexInfo(HASH_INDEX),
				{ ...config, storageType: 'HASH' },
				'retrieve',
			),
		).not.toThrow();
	});

	it('rejects an index of another data type', () => {
		expect(() =>
			assertCompatible(
				{ ...normalizeIndexInfo(RECORDED_JSON_INDEX_1_0), dataType: 'STREAM' },
				jsonConfig,
				'retrieve',
			),
		).toThrow('uses STREAM storage. This node supports only HASH and JSON indexes');
	});

	it('rejects a different Embedding Key, naming the JSON path', () => {
		expect(() =>
			assertCompatible(
				normalizeIndexInfo(RECORDED_JSON_INDEX_1_0),
				{ ...jsonConfig, vectorKey: 'embedding' },
				'retrieve',
			),
		).toThrow('has no VECTOR field named "$.embedding"');
	});

	it('rejects a different Metadata Key by finding no metadata fields', () => {
		const info = normalizeIndexInfo(RECORDED_JSON_INDEX_1_0);
		expect(metadataFields(info, 'meta')).toEqual([]);
		expect(() =>
			assertCompatible(
				info,
				{
					...jsonConfig,
					metadataKey: 'meta',
					dimension: 4,
					declaredFields: [{ name: 'tenant', type: 'TAG' }],
				},
				'insert',
			),
		).toThrow('has no indexed metadata field "tenant"');
	});

	it('rejects a metadata field with a dotted alias', () => {
		const info = normalizeIndexInfo(RECORDED_JSON_INDEX_1_2);
		const dotted = {
			...info,
			fields: info.fields.map((f) =>
				f.identifier === '$.metadata.tenant' ? { ...f, attribute: 'metadata.tenant' } : f,
			),
		};
		expect(() => assertCompatible(dotted, jsonConfig, 'retrieve')).toThrow(
			'names metadata field "$.metadata.tenant" "metadata.tenant" in queries, but the node queries it as "metadata_tenant"',
		);
	});

	it('rejects a metadata field indexed from a nested JSON path', () => {
		const info = normalizeIndexInfo(RECORDED_JSON_INDEX_1_2);
		const nested = {
			...info,
			fields: [
				...info.fields,
				{ identifier: '$.metadata.a.b', attribute: 'metadata_a_b', type: 'TAG' },
			],
		};
		expect(() => assertCompatible(nested, jsonConfig, 'retrieve')).toThrow(
			'indexes the nested JSON path "$.metadata.a.b"',
		);
		expect(metadataFields(nested, 'metadata').map((f) => f.name)).not.toContain('a.b');
	});

	it('rejects a metadata attribute that reads from another path', () => {
		const info = normalizeIndexInfo(RECORDED_JSON_INDEX_1_2);
		const other = {
			...info,
			fields: [...info.fields, { identifier: '$.tags', attribute: 'metadata_tags', type: 'TAG' }],
		};
		expect(() => assertCompatible(other, jsonConfig, 'retrieve')).toThrow(
			'reads metadata field "metadata_tags" from "$.tags"',
		);
	});

	it('rejects a vector field with an alias other than the Embedding Key', () => {
		const info = normalizeIndexInfo(RECORDED_JSON_INDEX_1_2);
		const aliased = {
			...info,
			vectors: info.vectors.map((v) => ({ ...v, attribute: 'vec' })),
		};
		expect(() => assertCompatible(aliased, jsonConfig, 'retrieve')).toThrow(
			'names its VECTOR field "$.content_vector" "vec" in queries',
		);
	});

	it('checks the prefix, the metric and the dimension like HASH', () => {
		const info = normalizeIndexInfo(RECORDED_JSON_INDEX_1_0);
		expect(() => assertCompatible(info, { ...jsonConfig, keyPrefix: 'x:' }, 'retrieve')).toThrow(
			'covers key prefix "doc:"',
		);
		expect(() => assertCompatible(info, { ...jsonConfig, metric: 'L2' }, 'retrieve')).toThrow(
			'uses distance metric COSINE',
		);
		expect(() => assertCompatible(info, { ...jsonConfig, dimension: 8 }, 'retrieve')).toThrow(
			'vector dimension 4',
		);
	});
});

describe('buildJsonIndexDefinition', () => {
	const base = {
		keyPrefix: 'doc:',
		vectorKey: 'content_vector',
		metadataKey: 'metadata',
		metric: 'COSINE' as const,
		dimension: 4,
		algorithm: 'HNSW' as const,
	};

	it('uses JSON paths with dotless AS attributes, because valkey-search 1.2.x rejects a dotted alias', () => {
		const { schema, options } = buildJsonIndexDefinition({
			...base,
			fields: [
				{ name: 'tenant', type: 'TAG' },
				{ name: 'year', type: 'NUMERIC' },
			],
		});
		expect(options).toEqual({ dataType: 'JSON', prefixes: ['doc:'] });
		expect(schema).toEqual([
			{
				type: 'VECTOR',
				name: '$.content_vector',
				alias: 'content_vector',
				attributes: { algorithm: 'HNSW', type: 'FLOAT32', dimensions: 4, distanceMetric: 'COSINE' },
			},
			{ type: 'TAG', name: '$.metadata.tenant', alias: 'metadata_tenant' },
			{ type: 'NUMERIC', name: '$.metadata.year', alias: 'metadata_year' },
		]);
		for (const field of schema) expect(String(field.alias)).not.toContain('.');
	});

	it('keeps the separator and CASESENSITIVE of a TAG field, and creates no TEXT field', () => {
		const { schema } = buildJsonIndexDefinition({
			...base,
			algorithm: 'FLAT',
			fields: [{ name: 'tags', type: 'TAG', separator: '|', caseSensitive: true }],
		});
		expect(schema[1]).toEqual({
			type: 'TAG',
			name: '$.metadata.tags',
			alias: 'metadata_tags',
			separator: '|',
			caseSensitive: true,
		});
		expect(schema.some((f) => f.type === 'TEXT')).toBe(false);
	});

	it('builds a schema that assertCompatible accepts once the server reports it', () => {
		const { schema } = buildJsonIndexDefinition({
			...base,
			fields: [{ name: 'tenant', type: 'TAG' }],
		});
		const info = {
			name: 'idx',
			dataType: 'JSON',
			prefixes: ['doc:'],
			vectors: [
				{
					name: '$.content_vector',
					attribute: 'content_vector',
					dim: 4,
					metric: 'COSINE',
					algorithm: 'HNSW',
				},
			],
			fields: schema.map((f) => ({
				identifier: String(f.name),
				attribute: String(f.alias),
				type: f.type,
			})),
		};
		expect(() =>
			assertCompatible(
				info,
				{
					indexName: 'idx',
					keyPrefix: 'doc:',
					vectorKey: 'content_vector',
					metadataKey: 'metadata',
					metric: 'COSINE',
					storageType: 'JSON',
					dimension: 4,
					declaredFields: [{ name: 'tenant', type: 'TAG' }],
				},
				'insert',
			),
		).not.toThrow();
	});
});
