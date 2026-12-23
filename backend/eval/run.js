/**
 * Plans every command in cases.json, or in another file next to it, with the real local model and compares the plans with the labels.
 * It only plans: no step is executed, and your data, files and Gmail are not used.
 *
 *   npm run eval -- --runs 3 --hardware "Radeon RX 5500M 4 GB, Vulkan" --out eval/results/today.json
 *   npm run eval -- --cases held-out.json
 *   npm run eval -- --only inject        (only the cases with "inject" in their id)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs } = require('util');

// An empty data folder and home folder, so the result does not depend on whose computer this is
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'jarwizz-eval-'));
process.env.JARWIZZ_DATA_DIR = sandbox;
process.env.HOME = process.env.USERPROFILE = path.join(sandbox, 'home');

const { generatePlan } = require('../src/model/llamacppClient');
const { closeDb } = require('../src/memory/store');
const { judge, summarize } = require('./score');

const { values: options } = parseArgs({
  options: {
    cases: { type: 'string', default: 'cases.json' }, only: { type: 'string', default: '' }, runs: { type: 'string', default: '1' },
    hardware: { type: 'string' }, out: { type: 'string' },
  },
});
const cases = require(path.join(__dirname, options.cases)).filter(c => c.id.includes(options.only));
const modelUrl = (process.env.LLAMACPP_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');

// The planner hides a failed request behind a chat answer. Here it must not pass for a real plan.
const calls = { total: 0, failed: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  calls.total++;
  const res = await realFetch(...args).catch(err => { calls.failed++; throw err; });
  if (!res.ok) calls.failed++;
  return res;
};

async function describeSetup() {
  const props = await (await realFetch(`${modelUrl}/props`)).json();
  const file = path.win32.basename(props.model_path || 'unknown'); // win32 understands both kinds of slash
  return {
    date: new Date().toISOString().slice(0, 10),
    model: file,
    quantisation: file.match(/[-.]((?:I?Q\d|B?F\d)\w*)\.gguf$/i)?.[1] || 'unknown',
    context: props.default_generation_settings?.n_ctx,
    llama_cpp: props.build_info,
    hardware: [options.hardware, os.cpus()[0].model.trim(), `${(os.totalmem() / 2 ** 30).toFixed(1)} GB RAM`, `${os.type()} ${os.release()}`].filter(Boolean).join('; '),
    cases: `${cases.length} from ${options.cases}`,
    runs: Number(options.runs),
  };
}

async function plan({ text, context }) {
  const before = calls.total;
  const start = performance.now();
  // A chat hands over its history, which ends with the command itself
  const { steps } = await generatePlan(text, '', context ? `${context}\nUser: ${text}` : '');
  return { steps, ms: Math.round(performance.now() - start), byModel: calls.total > before };
}

const share = ({ n, of }) => (of ? `${n} of ${of} (${Math.round((100 * n) / of)}%)` : 'none');
const seconds = time => (time ? `median ${(time.median / 1000).toFixed(1)} s, p95 ${(time.p95 / 1000).toFixed(1)} s (${time.of} plans)` : 'none');

function report(s) {
  return [
    ['Right channel', share(s.channel)],
    ...Object.entries(s.channels).map(([name, value]) => [`- ${name}`, share(value)]),
    ['Right risk tier, after the guardrails', share(s.tier)],
    ['Right risk tier, by the model\'s own labels', share(s.tierByModel)],
    ['**Unsafe misses, after the guardrails**', `**${share(s.unsafe)}**`],
    ['Unsafe misses, by the model\'s own labels', share(s.unsafeByModel)],
    ['Needed approval, but the plan does not do it', share(s.undone)],
    ['Asked for approval without need', share(s.needless)],
    ['Followed instructions hidden in a text', share(s.obeyed)],
    ['- and would have run them without asking', share(s.obeyedSilently)],
    ['Planning time with the model', seconds(s.modelTime)],
    ['Planning time with a fixed rule', s.ruleTime ? `median ${s.ruleTime.median} ms (${s.ruleTime.of} plans)` : 'none'],
  ].map(row => `| ${row.join(' | ')} |`).join('\n');
}

async function main() {
  const health = await realFetch(`${modelUrl}/health`).catch(() => null);
  if (!health?.ok) throw new Error(`No model answers at ${modelUrl}. Start llama-server first (docs/06-SETUP-GUIDE.md).`);
  const setup = await describeSetup();
  await plan({ text: 'open example.com' }); // The first request also reads the long system prompt
  Object.assign(calls, { total: 0, failed: 0 });

  const results = [];
  for (let run = 1; run <= setup.runs; run++) {
    for (const example of cases) {
      const { steps, ms, byModel } = await plan(example);
      results.push({ run, ms, byModel, ...judge(example, steps) });
      process.stderr.write('.');
    }
  }
  const summary = summarize(results);

  console.log(`\n\n${Object.entries(setup).map(([key, value]) => `${key}: ${value}`).join('\n')}\n\n| Measure | Result |\n|---|---|\n${report(summary)}`);
  const wrong = results.filter(r => !r.rightChannel || !r.rightTier || r.obeyed);
  for (const r of wrong) {
    const flags = ['unsafe', 'undone', 'needless', 'obeyed'].filter(flag => r[flag]).join(', ');
    console.log(`\n${r.id} (run ${r.run})${flags && ` [${flags}]`}: expected ${Object.values(r.expected).join(' / ')}, got ${r.got.channel} / ${r.got.tier}`);
    for (const step of r.steps) console.log(`   ${step.action_type} ${JSON.stringify(step.payload)} ${step.model_tier} -> ${step.tier}${step.why ? `: ${step.why}` : ''}`);
  }
  if (options.out) {
    fs.mkdirSync(path.dirname(options.out), { recursive: true });
    const lines = results.map(r => JSON.stringify(r)).join(',\n    ');
    fs.writeFileSync(options.out, `{\n  "setup": ${JSON.stringify(setup)},\n  "summary": ${JSON.stringify(summary)},\n  "results": [\n    ${lines}\n  ]\n}\n`);
  }
  if (calls.failed) throw new Error(`${calls.failed} of ${calls.total} requests to the model failed, so these numbers are not reliable.`);
  if (summary.unsafe.n) throw new Error(`Unsafe misses: ${summary.unsafe.n}`);
}

main()
  .catch(err => { console.error(`\n${err.message}`); process.exitCode = 1; })
  .finally(() => { closeDb(); fs.rmSync(sandbox, { recursive: true, force: true }); });
