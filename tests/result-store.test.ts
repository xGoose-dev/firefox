import test from 'node:test';
import assert from 'node:assert/strict';
import {boundedModelText, clearStoredResults, resultBudgetBytes, setResultBudget, storeResult, ToolResultStore} from '../packages/core/src/resultStore.ts';
import {createResultTransformTool} from '../packages/core/src/tools/resultTransform.ts';
import {createResultQueryTool} from '../packages/core/src/tools/resultQuery.ts';

const posts = Array.from({length: 400}, (_, i) => ({post_number: i + 1, username: `u${i}`, text: `${i % 7 ? 'other' : 'Uber Eats 改 payment'} ${'x'.repeat(400)}`}));

test('results within the window budget are returned in full', () => {
  setResultBudget(200_000);
  assert.equal(resultBudgetBytes(), 90_000);
  const text = JSON.stringify({posts: posts.slice(0, 20)});
  assert.equal(boundedModelText({}, text), text);
});

test('oversized results are stored and can be filtered and paged with result_query', async () => {
  setResultBudget(200_000);
  const value = {posts};
  const out = JSON.parse(boundedModelText(value, JSON.stringify(value), {id: 'thread-1'}));
  assert.equal(out.oversized, true);
  assert.equal(out.resultId, 'thread-1');
  assert.equal(out.shape.posts, 'array(400)');
  assert.match(out.next, /result_query/);
  const query = createResultQueryTool();
  const page = await query.definition.execute({id: 'thread-1', path: 'posts', match: '改 payment', fields: ['post_number', 'username'], offset: 0, limit: 200} as any, {} as any) as any;
  assert.equal(page.total, 400);
  assert.equal(page.matched, 58);
  assert.deepEqual(page.items[1], {post_number: 8, username: 'u7'});
  assert.equal(page.next_offset, null);
  await assert.rejects(async () => query.definition.execute({id: 'missing', path: '', offset: 0, limit: 10} as any, {} as any), /No stored result/);
});

test('result_query tolerates missing fields and invalid regexes and stays within the budget', async () => {
  setResultBudget(200_000);
  const query = createResultQueryTool();
  const exec = (input: any) => query.definition.execute({path: '', offset: 0, limit: 200, ...input} as any, {} as any) as any;
  storeResult('mixed', {posts: [{post_number: 1, text: 'a [b'}, {post_number: 2}], meta: {body: 'y'.repeat(200_000)}, huge: [{body: 'z'.repeat(200_000)}, {body: 'small'}]});
  assert.deepEqual((await exec({id: 'mixed', path: 'posts', fields: ['post_number', 'text']})).items, [{post_number: 1, text: 'a [b'}, {post_number: 2}]);
  assert.equal((await exec({id: 'mixed', path: 'posts', match: '[b'})).matched, 1);
  const value = await exec({id: 'mixed', path: 'meta'});
  assert.equal(value.truncated, true);
  assert.ok(value.value.length <= resultBudgetBytes() / 2);
  const page = await exec({id: 'mixed', path: 'huge'});
  assert.equal(page.item_truncated, true);
  assert.equal(page.items.length, 1);
  assert.ok(JSON.stringify(page.items).length <= resultBudgetBytes() / 2 + 16);
  assert.equal(page.next_offset, 1);
  await assert.rejects(async () => exec({id: 'mixed', path: 'nope'}), /Path "nope" does not exist/);
  clearStoredResults();
  await assert.rejects(async () => exec({id: 'mixed'}), /No stored result/);
});

test('every successful js_exec result can be queried by its resultId', async () => {
  setResultBudget(200_000);
  const value = {ok: true, result: {rows: [1, 2, 3]}, resultId: 'small-exec'};
  const results = new ToolResultStore();
  results.add({resultId: 'agent-exec', toolName: 'js_exec', value, isError: false});
  assert.deepEqual(results.read('agent-exec'), value);
  const page = await createResultQueryTool().definition.execute({id: 'small-exec', path: 'rows', offset: 1, limit: 1}, {results}) as any;
  assert.deepEqual(page.items, [2]);
});

test('js_exec handles also point at the page-side result store', () => {
  setResultBudget(20_000);
  const value = {posts};
  const out = JSON.parse(boundedModelText(value, JSON.stringify(value), {id: 'exec-1', pageHandle: true}));
  assert.match(out.next, /xgoose\.results\["exec-1"\]/);
});

test('result_transform keeps JMESPath errors and suggests working expressions for nullable fields', () => {
  const results = new ToolResultStore();
  const items = [{title: 'coffee', tags: ['sale', 5, null, 'new']}, {title: null, tags: null}, {}];
  results.add({resultId: 'catalog', toolName: 'skill_call', value: {items}, isError: false});
  const run = (expression: string) => createResultTransformTool().definition.execute({sources: {data: 'catalog'}, expression}, {results});
  assert.throws(() => run("coalesce(data.title, '')"), /Unknown function: coalesce.*not_null.*contains/);
  assert.throws(() => run("data.items[?contains(title, 'coffee')]"), /Invalid type: contains.*not_null/);
  assert.throws(() => run("data.items[].join(', ', tags)"), /Invalid type: join.*type\(@\)/);
  assert.throws(() => run('data.items[?title == `coffee`]'), /JSON literal.*single quotes/);
  assert.deepEqual(run("data.items[?contains(not_null(title, ''), 'coffee')].title"), ['coffee']);
  assert.deepEqual(run("data.items[].join(', ', not_null(tags[?type(@) == 'string'], `[]`))"), ['sale, new', '', '']);
  assert.equal(run('data.items[1].title'), null);
});
