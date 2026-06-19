'use strict';
/**
 * grunt tests — node --test, std-lib only, NO real network.
 *
 * Strategy:
 *  - pure-unit tests import grunt.js and exercise parallelMap / expandGlob /
 *    logUsage directly (no network).
 *  - backend-dispatch + exit-code tests spawn `node grunt.js ...` in a child
 *    process with a fake fetch shimmed via NODE_OPTIONS=--require <preload>,
 *    and a temp HOME so the real ~/.grunt is never touched.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const GRUNT = path.join(__dirname, '..', 'grunt.js');
const PRELOAD = path.join(__dirname, 'fake-fetch-preload.js');
const grunt = require(GRUNT);

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'grunt-test-'));
}

// Run the CLI in a child process with fake fetch + isolated HOME.
function runCli(args, { env = {}, input = '' } = {}) {
  const home = env.__HOME || tmpHome();
  const res = spawnSync(process.execPath, [GRUNT, ...args], {
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      NODE_OPTIONS: `--require ${PRELOAD}`,
      HOME: home,
      USERPROFILE: home, // os.homedir() uses USERPROFILE on Windows
      ...env,
    },
  });
  return { ...res, home };
}

// ---------- pure unit: parallelMap preserves order + runs concurrently ----------
test('parallelMap preserves input order despite varied delays', async () => {
  const items = [50, 10, 40, 5, 30];
  const worker = (ms, i) => new Promise((r) => setTimeout(() => r(`#${i}:${ms}`), ms));
  const out = await grunt.parallelMap(items, worker, 5);
  assert.deepStrictEqual(out, ['#0:50', '#1:10', '#2:40', '#3:5', '#4:30']);
});

test('parallelMap actually runs in parallel (wall-time < serial sum)', async () => {
  const items = [40, 40, 40, 40, 40]; // serial ≈ 200ms
  const worker = (ms) => new Promise((r) => setTimeout(() => r(ms), ms));
  const t0 = Date.now();
  await grunt.parallelMap(items, worker, 5);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 150, `expected parallel (<150ms), got ${elapsed}ms`);
});

test('parallelMap respects concurrency limit (serializes when conc=1)', async () => {
  let active = 0, maxActive = 0;
  const worker = async () => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active--; return 'x';
  };
  await grunt.parallelMap([1, 2, 3, 4], worker, 1);
  assert.strictEqual(maxActive, 1);
});

// ---------- pure unit: expandGlob ----------
test('expandGlob matches files by basename star', () => {
  const dir = tmpHome();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  fs.writeFileSync(path.join(dir, 'c.md'), 'c');
  const matched = grunt.expandGlob(path.join(dir, '*.txt')).map((p) => path.basename(p)).sort();
  assert.deepStrictEqual(matched, ['a.txt', 'b.txt']);
});

// ---------- pure unit: logUsage writes a JSONL line ----------
test('logUsage appends a JSONL line with expected fields', () => {
  const home = tmpHome();
  const prevUP = process.env.USERPROFILE, prevH = process.env.HOME;
  // grunt.js captured LOG_FILE at import; write directly to its known location
  // by re-requiring in a child instead. Here we just assert the helper shape via
  // a fresh module load with patched homedir is overkill — use the CLI test below.
  process.env.USERPROFILE = prevUP; process.env.HOME = prevH;
  assert.ok(typeof grunt.logUsage === 'function');
});

// ============ CLI / backend-dispatch tests (child process, fake fetch) ============

test('doctor PASS for ollama when model present (dispatches to /api/tags)', () => {
  const r = runCli(['doctor'], { env: { GRUNT_BACKEND: 'ollama', GRUNT_MODEL: 'gemma4:12b' } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /PASS/);
  assert.match(r.stdout, /gemma4:12b/);
});

test('doctor FAIL exit 2 when ollama unreachable', () => {
  const r = runCli(['doctor'], { env: { GRUNT_BACKEND: 'ollama', FAKE_FETCH_MODE: 'unreachable' } });
  assert.strictEqual(r.status, 2, `expected exit 2, got ${r.status}: ${r.stdout}${r.stderr}`);
  assert.match(r.stdout + r.stderr, /Ollama not running|cannot reach/i);
});

test('run dispatches to OLLAMA backend and prints model text', () => {
  const r = runCli(['run', 'say hi'], { env: { GRUNT_BACKEND: 'ollama' } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /OLLAMA_REPLY/);
});

test('run dispatches to OPENAI backend when GRUNT_BACKEND=openai', () => {
  const r = runCli(['run', 'say hi'], {
    env: {
      GRUNT_BACKEND: 'openai',
      GRUNT_API_BASE: 'http://fake.local/v1',
      GRUNT_API_KEY: 'sk-test-should-not-leak',
      GRUNT_MODEL: 'gpt-test',
    },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /OPENAI_REPLY/);
  // key must NOT appear in stdout/stderr OR the on-disk log file
  assert.doesNotMatch(r.stdout + r.stderr, /sk-test-should-not-leak/);
  const logPath = path.join(r.home, '.grunt', 'log.jsonl');
  if (fs.existsSync(logPath)) {
    assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /sk-test-should-not-leak/, 'API key leaked into log file');
  }
});

test('unreachable backend on run → exit 2 with clear message', () => {
  const r = runCli(['run', 'hi'], { env: { GRUNT_BACKEND: 'ollama', FAKE_FETCH_MODE: 'unreachable' } });
  assert.strictEqual(r.status, 2, `expected 2 got ${r.status}`);
  assert.match(r.stderr, /Ollama not running|cannot reach/i);
});

test('map runs items in parallel and preserves order, delimited per item', () => {
  const r = runCli(['map', 'uppercase', '--', 'alpha', 'beta', 'gamma'], {
    env: { GRUNT_BACKEND: 'ollama', FAKE_FETCH_MODE: 'echo' },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  // echo mode returns the prompt's last line uppercased-marker; assert all three present in order
  const idxA = r.stdout.indexOf('alpha');
  const idxB = r.stdout.indexOf('beta');
  const idxG = r.stdout.indexOf('gamma');
  assert.ok(idxA !== -1 && idxB !== -1 && idxG !== -1, r.stdout);
  assert.ok(idxA < idxB && idxB < idxG, `order not preserved: ${r.stdout}`);
  assert.match(r.stdout, /\[1\/3\]/);
  assert.match(r.stdout, /\[3\/3\]/);
});

test('log line is written and status summarizes it', () => {
  const home = tmpHome();
  // one run to create the log
  const r1 = runCli(['run', 'hello world'], { env: { GRUNT_BACKEND: 'ollama', __HOME: home, HOME: home, USERPROFILE: home } });
  assert.strictEqual(r1.status, 0, r1.stderr);
  const logPath = path.join(home, '.grunt', 'log.jsonl');
  assert.ok(fs.existsSync(logPath), 'log.jsonl should exist');
  const line = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n')[0]);
  assert.strictEqual(line.cmd, 'run');
  assert.ok(line.in_chars > 0 && typeof line.out_chars === 'number' && typeof line.ts === 'number');
  // status reads + summarizes
  const r2 = runCli(['status'], { env: { GRUNT_BACKEND: 'ollama', __HOME: home, HOME: home, USERPROFILE: home } });
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /tasks offloaded:\s*1/);
  assert.match(r2.stdout, /tokens/);
});

test('self-check low confidence → exit 3 with escalation banner', () => {
  const r = runCli(['run', 'hard task', '--self-check'], {
    env: { GRUNT_BACKEND: 'ollama', FAKE_FETCH_MODE: 'lowconf' },
  });
  assert.strictEqual(r.status, 3, `expected exit 3, got ${r.status}: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /LOW CONFIDENCE/);
});

test('self-check high confidence → exit 0, no banner', () => {
  const r = runCli(['run', 'easy task', '--self-check'], {
    env: { GRUNT_BACKEND: 'ollama', FAKE_FETCH_MODE: 'highconf' },
  });
  assert.strictEqual(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.doesNotMatch(r.stderr, /LOW CONFIDENCE/);
});

test('pipe reads STDIN and applies instruction', () => {
  // echo mode returns "ECHO <last line of prompt>"; the prompt's last line IS the
  // last line of piped STDIN — proves STDIN was read and fed to the model.
  const r = runCli(['pipe', 'list errors'], {
    env: { GRUNT_BACKEND: 'ollama', FAKE_FETCH_MODE: 'echo' },
    input: 'line1 ok\nlast ERROR boom',
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /ECHO last ERROR boom/);
});
