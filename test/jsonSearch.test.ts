import {
	jsonReturnFields,
	parseJsonSearchResults,
	sortNearestFirst,
} from '../nodes/ValkeyVectorStore/shared/jsonSearch';

const config = { keyPrefix: 'doc:', contentKey: 'content', metadataKey: 'metadata' };

function reply(hits: Array<{ key: string; fields: Array<[string, string]> }>) {
	return [
		hits.length,
		hits.map((h) => ({ key: h.key, value: h.fields.map(([key, value]) => ({ key, value })) })),
	] as never;
}

describe('parseJsonSearchResults', () => {
	it('reads content, metadata, ID and score', () => {
		const results = parseJsonSearchResults(
			reply([
				{
					key: 'doc:a',
					fields: [
						[
							'$',
							'{"content":"hello","metadata":{"tenant":"a","n":1,"nested":{"x":true}},"content_vector":[1,0]}',
						],
						['vector_score', '0.25'],
					],
				},
			]),
			config,
		);
		expect(results).toHaveLength(1);
		const [doc, score] = results[0];
		expect(doc.id).toBe('a');
		expect(doc.pageContent).toBe('hello');
		expect(doc.metadata).toEqual({ tenant: 'a', n: 1, nested: { x: true } });
		expect(score).toBe(0.25);
	});

	it('returns a string value unchanged from the whole document', () => {
		// The same text comes back on valkey-search 1.0.3 and 1.2.1 when the whole document is returned.
		const content = 'q"uote \\ \n tab\t é 😀 \\n not-an-escape';
		const results = parseJsonSearchResults(
			reply([
				{
					key: 'doc:a',
					fields: [
						['$', JSON.stringify({ content, metadata: { s: 'x"y' } })],
						['vector_score', '0'],
					],
				},
			]),
			config,
		);
		expect(results[0][0].pageContent).toBe(content);
		expect(results[0][0].metadata).toEqual({ s: 'x"y' });
	});

	it('reads the keys that are set as Content Key and Metadata Key', () => {
		const results = parseJsonSearchResults(
			reply([
				{
					key: 'doc:a',
					fields: [
						['$', '{"text":"t","meta":{"a":1},"content":"no","metadata":{"b":2}}'],
						['vector_score', '0'],
					],
				},
			]),
			{ keyPrefix: 'doc:', contentKey: 'text', metadataKey: 'meta' },
		);
		expect([results[0][0].pageContent, results[0][0].metadata]).toEqual(['t', { a: 1 }]);
	});

	it('gives empty content when the document has none, and empty metadata when it is not an object', () => {
		const results = parseJsonSearchResults(
			reply([
				{
					key: 'doc:a',
					fields: [
						['$', '{"metadata":[1]}'],
						['vector_score', '0'],
					],
				},
			]),
			config,
		);
		expect(results.map(([d]) => [d.pageContent, d.metadata])).toEqual([['', {}]]);
	});

	it('skips a hit whose document is missing, not valid JSON or not an object', () => {
		const bad = (key: string, doc: string) => ({
			key,
			fields: [
				['$', doc],
				['vector_score', '0'],
			] as [string, string][],
		});
		const results = parseJsonSearchResults(
			reply([
				bad('doc:1', 'not json'),
				bad('doc:2', '[1]'),
				bad('doc:3', '5'),
				bad('doc:4', 'null'),
				{ key: 'doc:5', fields: [['vector_score', '0']] },
				{
					key: 'doc:ok',
					fields: [
						['$', '{"content":"x"}'],
						['vector_score', '0'],
					],
				},
			]),
			config,
		);
		expect(results.map(([d]) => d.id)).toEqual(['ok']);
	});

	it('keeps a key without the prefix and skips a hit without a score', () => {
		const results = parseJsonSearchResults(
			reply([
				{
					key: 'other:1',
					fields: [
						['$', '{"content":"x"}'],
						['vector_score', '1'],
					],
				},
				{ key: 'doc:2', fields: [['$', '{"content":"y"}']] },
			]),
			config,
		);
		expect(results.map(([d]) => d.id)).toEqual(['other:1']);
	});

	it('sorts farthest-first replies nearest first, stable for equal scores', () => {
		const hit = (key: string, score: string) => ({
			key,
			fields: [
				['$', JSON.stringify({ content: key })],
				['vector_score', score],
			] as Array<[string, string]>,
		});
		const results = parseJsonSearchResults(
			reply([
				hit('doc:far', '1'),
				hit('doc:t1', '0.5'),
				hit('doc:near', '0'),
				hit('doc:t2', '0.5'),
			]),
			config,
		);
		expect(results.map(([d]) => d.id)).toEqual(['near', 't1', 't2', 'far']);
	});

	it('returns nothing for an empty or unexpected reply', () => {
		expect(parseJsonSearchResults([0, []] as never, config)).toEqual([]);
		expect(parseJsonSearchResults(null as never, config)).toEqual([]);
	});
});

describe('jsonReturnFields', () => {
	it('returns the whole document and the score', () => {
		expect(jsonReturnFields()).toEqual([
			{ fieldIdentifier: '$' },
			{ fieldIdentifier: 'vector_score' },
		]);
	});
});

describe('sortNearestFirst', () => {
	it('does not change its input', () => {
		const input: Array<[string, number]> = [
			['b', 2],
			['a', 1],
		];
		expect(sortNearestFirst(input).map(([x]) => x)).toEqual(['a', 'b']);
		expect(input.map(([x]) => x)).toEqual(['b', 'a']);
	});
});
