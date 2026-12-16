import {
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
						['$.metadata', '{"tenant":"a","n":1,"nested":{"x":true}}'],
						['$.content', 'hello'],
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

	it('decodes the escapes the server leaves in a string value', () => {
		// Recorded on valkey-search 1.0.3: a string value comes back JSON-encoded without its outer quotes.
		const results = parseJsonSearchResults(
			reply([
				{
					key: 'doc:a',
					fields: [
						['$.metadata', '{}'],
						['$.content', 'q\\"uote \\\\ \\n tab\\t é 😀'],
						['vector_score', '0'],
					],
				},
			]),
			config,
		);
		expect(results[0][0].pageContent).toBe('q"uote \\ \n tab\t é 😀');
	});

	it('gives empty content when the server leaves the field out, and empty metadata when it is not an object', () => {
		const results = parseJsonSearchResults(
			reply([
				{
					key: 'doc:a',
					fields: [
						['$.metadata', '[1]'],
						['vector_score', '0'],
					],
				},
				{
					key: 'doc:b',
					fields: [
						['$.metadata', 'not json'],
						['vector_score', '0'],
					],
				},
			]),
			config,
		);
		expect(results.map(([d]) => [d.pageContent, d.metadata])).toEqual([
			['', {}],
			['', {}],
		]);
	});

	it('keeps a key without the prefix and skips a hit without a score', () => {
		const results = parseJsonSearchResults(
			reply([
				{
					key: 'other:1',
					fields: [
						['$.content', 'x'],
						['vector_score', '1'],
					],
				},
				{ key: 'doc:2', fields: [['$.content', 'y']] },
			]),
			config,
		);
		expect(results.map(([d]) => d.id)).toEqual(['other:1']);
	});

	it('sorts farthest-first replies nearest first, stable for equal scores', () => {
		const hit = (key: string, score: string) => ({
			key,
			fields: [
				['$.content', key],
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
