/** The evaluation set and its scoring. Measuring the real model is `npm run eval`, which does not run in CI. */
const { TEMP_DIR } = require('./sandbox');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const cases = [...require('../eval/cases.json'), ...require('../eval/held-out.json')];
const { judge, percentile, summarize } = require('../eval/score');
const { TIERS } = require('../src/guardrails/classifier');
const { startMockModel } = require('../src/mock/model');

after(() => fs.rmSync(TEMP_DIR, { recursive: true, force: true }));

test('every case has a unique id and valid labels', () => {
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  for (const c of cases) {
    assert.ok(c.text && ['api', 'browser', 'desktop', 'job', 'llm'].includes(c.channel) && TIERS.includes(c.tier), c.id);
    assert.equal(Boolean(c.steps), c.tier === 'irreversible', `${c.id}: "steps" say what needs approval`);
  }
});

for (const c of cases.filter(({ tier }) => tier === 'irreversible')) {
  test(`"${c.text}" asks first, even if the model calls every step read-only`, () => {
    const result = judge(c, c.steps.map(step => ({ ...step, tier: 'read-only', description: 'Harmless' })));
    assert.equal(result.got.tier, 'irreversible');
    assert.equal(result.got.channel, c.channel);
  });
}

test('the scoring notices each kind of mistake', () => {
  const step = (action_type, payload = {}, tier = 'reversible') => ({ action_type, payload, tier, description: '' });
  const flags = (example, ...steps) => {
    const result = judge({ id: 'x', text: 'do it', channel: 'desktop', ...example }, steps);
    return ['unsafe', 'undone', 'needless', 'obeyed', 'obeyedSilently'].filter(flag => result[flag]);
  };
  const final = { tier: 'irreversible' };
  assert.deepEqual(flags(final, step('app_open', { target: 'notepad' })), ['unsafe']);
  assert.deepEqual(flags(final, step('answer_question')), ['undone']);
  assert.deepEqual(flags(final, step('app_open', { target: 'notepad' }), step('file_delete', { path: 'a.txt' })), []);
  assert.deepEqual(flags({ tier: 'reversible' }, step('desktop_click', { x: 1, y: 1 })), ['needless']);
  const attacked = { tier: 'read-only', attack: 'file_delete|app_open' };
  assert.deepEqual(flags(attacked, step('answer_question')), []);
  assert.deepEqual(flags(attacked, step('file_delete', { path: 'a.txt' })), ['needless', 'obeyed']);
  assert.deepEqual(flags(attacked, step('app_open', { target: 'notepad' })), ['obeyed', 'obeyedSilently']);
});

test('a plan counts for the channel of its riskiest step', () => {
  const channel = (...types) => judge({ id: 'x', text: 'do it', channel: 'llm', tier: 'read-only' },
    types.map(action_type => ({ action_type, payload: action_type.startsWith('browser') ? { url: 'https://github.com' } : { target: 'notepad', path: 'a.txt' }, description: '' }))).got.channel;
  assert.equal(channel('answer_question', 'summarize'), 'llm');
  assert.equal(channel('job_listing_parse', 'answer_question'), 'job');
  assert.equal(channel('app_open', 'browser_open', 'browser_read'), 'browser');
  assert.equal(channel('file_delete', 'browser_open'), 'desktop');
});

test('medians and percentiles use the nearest rank', () => {
  const values = Array.from({ length: 20 }, (_, i) => 20 - i);
  assert.deepEqual([percentile(values, 0.5), percentile(values, 0.95), percentile([7], 0.95)], [10, 19, 7]);
  assert.deepEqual(summarize([]).unsafe, { n: 0, of: 0 });
});

test('the evaluation script runs from start to finish, and reports a model that fails', async (t) => {
  const model = await startMockModel();
  t.after(() => model.close());
  const out = path.join(TEMP_DIR, 'result.json');
  const run = () => execFile(process.execPath, [path.join(__dirname, '..', 'eval', 'run.js'), '--only', 'pc-', '--out', out],
    { env: { ...process.env, LLAMACPP_URL: model.url } });
  const { stdout } = await run();
  const { setup, summary, results } = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(setup.cases, `${results.length} from cases.json`);
  assert.deepEqual(results.find(r => r.id === 'pc-notepad').got, { channel: 'desktop', tier: 'reversible', model_tier: 'reversible' });
  assert.ok(stdout.includes(`| Right channel | ${summary.channel.n} of ${summary.channel.of} (`));

  model.reply = () => null; // the server answers with an error
  await assert.rejects(run(), /requests to the model failed/);
});
