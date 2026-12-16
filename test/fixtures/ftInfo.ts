/**
 * GlideFt.info replies used by the unit tests.
 *
 * HASH_INDEX and JSON_INDEX are hand-written in the object shape Glide
 * documents for GlideFt.info; a real ValkeySearch server returns flat
 * key/value arrays instead (see RECORDED_HASH_INDEX). They exist to test
 * the checks that run on a normalized index.
 */
export const HASH_INDEX = {
	index_name: 'kb',
	index_status: 'AVAILABLE',
	key_type: 'HASH',
	key_prefixes: ['doc:kb:'],
	num_docs: 3,
	fields: [
		{
			identifier: 'content_vector',
			type: 'VECTOR',
			field_name: 'content_vector',
			option: '',
			vector_params: {
				data_type: 'FLOAT32',
				distance_metric: 'COSINE',
				dimension: 1536,
				algorithm: 'HNSW',
			},
		},
		{ identifier: 'metadata_source', type: 'TAG', field_name: 'metadata_source', option: '' },
		{ identifier: 'metadata_year', type: 'NUMERIC', field_name: 'metadata_year', option: '' },
	],
};

export const JSON_INDEX = {
	...HASH_INDEX,
	key_type: 'JSON',
	fields: [
		{
			identifier: '$.vec',
			type: 'VECTOR',
			field_name: 'VEC',
			vector_params: { distance_metric: 'L2', dimension: 6, algorithm: 'FLAT' },
		},
	],
};

/**
 * Recorded from valkey/valkey-bundle:latest (Valkey 9.1.2, search 1.2.1) via
 * GlideFt.info, 2026-10-08. Glide passes the server's flat key/value arrays
 * through for index_definition, each attribute and the vector index block.
 * The metadata identifier was changed from `metadata.year` to
 * `metadata_year`, the hash field the library now writes.
 */
export const RECORDED_HASH_INDEX = {
	index_name: 'probe5',
	index_definition: ['key_type', 'HASH', 'prefixes', ['probe5:'], 'default_score', '1'],
	attributes: [
		[
			'identifier',
			'metadata_year',
			'attribute',
			'metadata_year',
			'user_indexed_memory',
			0,
			'type',
			'NUMERIC',
			'size',
			'0',
		],
		[
			'identifier',
			'v',
			'attribute',
			'v',
			'user_indexed_memory',
			0,
			'type',
			'VECTOR',
			'index',
			[
				'capacity',
				10240,
				'dimensions',
				4,
				'distance_metric',
				'COSINE',
				'size',
				'0',
				'data_type',
				'FLOAT32',
				'algorithm',
				['name', 'HNSW', 'm', 16, 'ef_construction', 200, 'ef_runtime', 10],
			],
		],
	],
	num_docs: 0,
	state: 'ready',
};

/*
 * JSON indexes, recorded with GlideFt.info's flat key/value arrays as the
 * servers return them for
 * `FT.CREATE idx ON JSON PREFIX 1 doc: SCHEMA $.content_vector AS content_vector VECTOR HNSW 6 TYPE FLOAT32 DIM 4 DISTANCE_METRIC COSINE $.metadata.tenant AS metadata_tenant TAG $.metadata.year AS metadata_year NUMERIC`
 * (Task 1a, 2026-12-16, from the redis-cli log /tmp/n8n-valkey-1a.log on implap;
 * the flat arrays are rebuilt from that log's key/value lines. The log does not
 * show whether a number is sent as an integer or a string, so integers are used).
 * valkey-search 1.0.3 (valkey/valkey-bundle:8.1.11) lists the TAG field first
 * and has no user_indexed_memory. valkey-search 1.2.1 (valkey/valkey-bundle:9.1.4)
 * lists the vector field first and adds user_indexed_memory, CASESENSITIVE and
 * language. In cluster mode each node reports its own sizes and document count.
 */
export const RECORDED_JSON_INDEX_1_0 = {
	index_name: 'idx',
	index_options: [],
	index_definition: ['key_type', 'JSON', 'prefixes', ['doc:'], 'default_score', '1'],
	attributes: [
		[
			'identifier',
			'$.metadata.tenant',
			'attribute',
			'metadata_tenant',
			'type',
			'TAG',
			'SEPARATOR',
			',',
			'size',
			3,
		],
		[
			'identifier',
			'$.content_vector',
			'attribute',
			'content_vector',
			'type',
			'VECTOR',
			'index',
			[
				'capacity',
				10240,
				'dimensions',
				4,
				'distance_metric',
				'COSINE',
				'size',
				3,
				'data_type',
				'FLOAT32',
				'algorithm',
				['name', 'HNSW', 'm', 16, 'ef_construction', 200, 'ef_runtime', 10],
			],
		],
		['identifier', '$.metadata.year', 'attribute', 'metadata_year', 'type', 'NUMERIC', 'size', 3],
	],
	num_docs: 3,
	num_terms: 0,
	num_records: 9,
	hash_indexing_failures: 0,
	backfill_in_progress: 0,
	backfill_complete_percent: '1.000000',
	mutation_queue_size: 0,
	recent_mutations_queue_delay: '0 sec',
	state: 'ready',
};

export const RECORDED_JSON_INDEX_1_0_CLUSTER_NODE = {
	index_name: 'idx',
	index_options: [],
	index_definition: ['key_type', 'JSON', 'prefixes', ['doc:'], 'default_score', '1'],
	attributes: [
		[
			'identifier',
			'$.metadata.tenant',
			'attribute',
			'metadata_tenant',
			'type',
			'TAG',
			'SEPARATOR',
			',',
			'size',
			1,
		],
		[
			'identifier',
			'$.content_vector',
			'attribute',
			'content_vector',
			'type',
			'VECTOR',
			'index',
			[
				'capacity',
				10240,
				'dimensions',
				4,
				'distance_metric',
				'COSINE',
				'size',
				1,
				'data_type',
				'FLOAT32',
				'algorithm',
				['name', 'HNSW', 'm', 16, 'ef_construction', 200, 'ef_runtime', 10],
			],
		],
		['identifier', '$.metadata.year', 'attribute', 'metadata_year', 'type', 'NUMERIC', 'size', 1],
	],
	num_docs: 1,
	num_terms: 0,
	num_records: 3,
	hash_indexing_failures: 0,
	backfill_in_progress: 0,
	backfill_complete_percent: '1.000000',
	mutation_queue_size: 0,
	recent_mutations_queue_delay: '0 sec',
	state: 'ready',
};

export const RECORDED_JSON_INDEX_1_2 = {
	index_name: 'idx',
	index_definition: ['key_type', 'JSON', 'prefixes', ['doc:'], 'default_score', '1'],
	attributes: [
		[
			'identifier',
			'$.content_vector',
			'attribute',
			'content_vector',
			'user_indexed_memory',
			48,
			'type',
			'VECTOR',
			'index',
			[
				'capacity',
				10240,
				'dimensions',
				4,
				'distance_metric',
				'COSINE',
				'size',
				3,
				'data_type',
				'FLOAT32',
				'algorithm',
				['name', 'HNSW', 'm', 16, 'ef_construction', 200, 'ef_runtime', 10],
			],
		],
		[
			'identifier',
			'$.metadata.tenant',
			'attribute',
			'metadata_tenant',
			'user_indexed_memory',
			3,
			'type',
			'TAG',
			'SEPARATOR',
			',',
			'CASESENSITIVE',
			0,
			'size',
			3,
		],
		[
			'identifier',
			'$.metadata.year',
			'attribute',
			'metadata_year',
			'user_indexed_memory',
			12,
			'type',
			'NUMERIC',
			'size',
			3,
		],
	],
	num_docs: 3,
	num_records: 9,
	total_term_occurrences: 0,
	num_terms: 0,
	hash_indexing_failures: 0,
	backfill_in_progress: 0,
	backfill_complete_percent: '1.000000',
	mutation_queue_size: 0,
	recent_mutations_queue_delay: '0 sec',
	state: 'ready',
	language: 'english',
};

export const RECORDED_JSON_INDEX_1_2_CLUSTER_NODE = {
	index_name: 'idx',
	index_definition: ['key_type', 'JSON', 'prefixes', ['doc:'], 'default_score', '1'],
	attributes: [
		[
			'identifier',
			'$.content_vector',
			'attribute',
			'content_vector',
			'user_indexed_memory',
			16,
			'type',
			'VECTOR',
			'index',
			[
				'capacity',
				10240,
				'dimensions',
				4,
				'distance_metric',
				'COSINE',
				'size',
				1,
				'data_type',
				'FLOAT32',
				'algorithm',
				['name', 'HNSW', 'm', 16, 'ef_construction', 200, 'ef_runtime', 10],
			],
		],
		[
			'identifier',
			'$.metadata.tenant',
			'attribute',
			'metadata_tenant',
			'user_indexed_memory',
			1,
			'type',
			'TAG',
			'SEPARATOR',
			',',
			'CASESENSITIVE',
			0,
			'size',
			1,
		],
		[
			'identifier',
			'$.metadata.year',
			'attribute',
			'metadata_year',
			'user_indexed_memory',
			4,
			'type',
			'NUMERIC',
			'size',
			1,
		],
	],
	num_docs: 1,
	num_records: 3,
	total_term_occurrences: 0,
	num_terms: 0,
	hash_indexing_failures: 0,
	backfill_in_progress: 0,
	backfill_complete_percent: '1.000000',
	mutation_queue_size: 0,
	recent_mutations_queue_delay: '0 sec',
	state: 'ready',
	language: 'english',
};
