#!/usr/bin/env node
/**
 * grunt — offload cheap/repetitive/bulk work from the expensive smart model
 * (Claude Opus) onto a cheap or local model, to save the user's usage limit.
 *
 * WHY: every token the smart model reads/writes burns usage limit. Bulk grunt
 * work — "list every ERROR line", "uppercase these 200 words", "summarize each
 * of 50 files" — doesn't need a frontier model. grunt runs it on a local model
 * (default Ollama gemma4:12b, no rate limit, free) and the smart agent only sees
 * the result. The agent calls `grunt run/map/pipe` instead of doing it itself.
 *
 * BACKENDS (pluggable, local-first):
 *   - default: Ollama HTTP API (OLLAMA_HOST, GRUNT_MODEL).
 *   - GRUNT_BACKEND=openai: any OpenAI-compatible endpoint (GRUNT_API_BASE,
 *     GRUNT_API_KEY [env-only, never logged], GRUNT_MODEL).
 *
 * PORTABLE: zero hardcoded paths. Logs at ~/.grunt/log.jsonl via os.homedir().
 *
 * Exit codes: 0 ok · 2 backend unreachable · 3 self-check low confidence.
 *
 * Subcommands:
 *   run "<prompt>" [-f file] [--system s] [--self-check]
 *   map [<conc>] -- <item...>   |   map "<instr>" -f <glob>
 *   pipe "<instruction>"        (reads STDIN → STDOUT)
 *   doctor    backend reachable + model present?
 *   status    summarize the offload log
 *   help
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const GRUNT_DIR = path.join(HOME, '.grunt');
const LOG_FILE = path.join(GRUNT_DIR, 'log.jsonl');

const BACKEND = process.env.GRUNT_BACKEND || 'ollama';
const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const API_BASE = process.env.GRUNT_API_BASE || '';
const DEFAULT_MODEL = BACKEND === 'openai' ? '' : 'gemma4:12b';
const MODEL = process.env.GRUNT_MODEL || DEFAULT_MODEL;
const CONCURRENCY = Math.max(1, parseInt(process.env.GRUNT_CONCURRENCY || '5', 10) || 5);

// Error thrown when the backend can't be reached — drives exit code 2.
class BackendUnreachable extends Error {}

// --- core: one model call, dispatched by backend. Returns {text, ms}. ---
async function callModel(prompt, system) {
  const started = Date.now();
  if (BACKEND === 'openai') {
    if (!API_BASE) throw new Error('GRUNT_BACKEND=openai requires GRUNT_API_BASE');
    const key = process.env.GRUNT_API_KEY; // env ONLY — never hardcoded/logged
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: prompt });
    let res;
    try {
      res = await fetch(`${API_BASE.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({ model: MODEL, messages, stream: false }),
      });
    } catch (e) {
      throw new BackendUnreachable(`cannot reach OpenAI-compatible backend at ${API_BASE}: ${e.message}`);
    }
    if (!res.ok) throw new Error(`backend HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = await res.json();
    const text = j?.choices?.[0]?.message?.content ?? '';
    return { text: String(text), ms: Date.now() - started };
  }

  // default: Ollama /api/generate (stream:false)
  let res;
  try {
    res = await fetch(`${OLLAMA_HOST.replace(/\/$/, '')}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        prompt,
        system: system || undefined,
        stream: false,
      }),
    });
  } catch (e) {
    throw new BackendUnreachable(
      `cannot reach Ollama at ${OLLAMA_HOST}. Ollama not running? start it (\`ollama serve\`) / check OLLAMA_HOST. (${e.message})`
    );
  }
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  return { text: String(j?.response ?? ''), ms: Date.now() - started };
}

// --- usage log: append one JSONL line per offloaded task ---
function logUsage({ cmd, in_chars, out_chars, ms }) {
  try {
    fs.mkdirSync(GRUNT_DIR, { recursive: true });
    const line = JSON.stringify({
      ts: Date.now(), cmd, model: MODEL, in_chars, out_chars, ms,
    });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch { /* logging must never break the task */ }
}

// --- self-check: one extra cheap call rating its own confidence 0-1 ---
async function selfCheckConfidence(task, output) {
  const sys = 'You are a strict grader. Output ONLY a number between 0 and 1.';
  const prompt =
    `TASK:\n${task}\n\nOUTPUT PRODUCED:\n${output}\n\n` +
    `Rate 0.0-1.0 how confident you are this output FULLY satisfies the task. ` +
    `Reply with just the number, nothing else.`;
  const { text } = await callModel(prompt, sys);
  const m = String(text).match(/(\d*\.?\d+)/);
  if (!m) return 1; // unparseable → don't falsely escalate
  let v = parseFloat(m[1]);
  if (!isFinite(v)) return 1;
  if (v > 1 && v <= 100) v = v / 100; // tolerate "70" meaning 0.70
  return Math.max(0, Math.min(1, v));
}

// --- bounded-parallel map: run worker over items, preserve input order ---
async function parallelMap(items, worker, concurrency) {
  const results = new Array(items.length);
  let next = 0;
  async function runner() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  }
  const pool = Array.from({ length: Math.min(concurrency, items.length || 1) }, runner);
  await Promise.all(pool);
  return results;
}

// --- arg helpers ---
function takeFlag(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const val = args[i + 1];
  args.splice(i, 2);
  return val;
}
function hasFlag(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

// --- run ---
async function cmdRun(rawArgs) {
  const args = [...rawArgs];
  const file = takeFlag(args, '-f');
  const system = takeFlag(args, '--system');
  const selfCheck = hasFlag(args, '--self-check');
  const prompt = args.join(' ').trim();
  if (!prompt && !file) {
    console.error('grunt run: need a prompt (and/or -f <file>)');
    process.exit(1);
  }
  let fullPrompt = prompt;
  if (file) {
    const content = fs.readFileSync(file, 'utf8');
    fullPrompt = `${content}\n\n---\n${prompt}`;
  }
  const { text, ms } = await callModel(fullPrompt, system);
  process.stdout.write(text + (text.endsWith('\n') ? '' : '\n'));
  logUsage({ cmd: 'run', in_chars: fullPrompt.length, out_chars: text.length, ms });

  if (selfCheck) {
    const conf = await selfCheckConfidence(prompt || '(file task)', text);
    if (conf < 0.6) {
      process.stderr.write(
        `[GRUNT: LOW CONFIDENCE — escalate to smart model] (self-rated ${conf.toFixed(2)})\n`
      );
      process.exit(3);
    }
  }
}

// --- map ---
// Two forms:
//   grunt map [<conc>] -- <item1> <item2> ...   (items are literal args)
//   grunt map "<instruction>" -f <glob>          (items are matching files)
async function cmdMap(rawArgs) {
  const args = [...rawArgs];
  const sep = args.indexOf('--');

  let instruction, items, mode;
  if (sep !== -1) {
    // form 1: [conc] -- item...
    const head = args.slice(0, sep);
    items = args.slice(sep + 1);
    mode = 'items';
    // optional leading numeric concurrency, then the instruction is whatever's left
    let conc = CONCURRENCY;
    if (head.length && /^\d+$/.test(head[0])) conc = parseInt(head.shift(), 10);
    instruction = head.join(' ').trim() || 'process this item';
    if (!items.length) { console.error('grunt map: no items after --'); process.exit(1); }
    return runMap(instruction, items, conc, mode);
  }

  // form 2: "<instruction>" -f <glob>
  const glob = takeFlag(args, '-f');
  let conc = takeFlag(args, '-c');
  conc = conc ? parseInt(conc, 10) : CONCURRENCY;
  instruction = args.join(' ').trim();
  if (!glob) { console.error('grunt map: need `-- <items>` or `-f <file-glob>`'); process.exit(1); }
  if (!instruction) { console.error('grunt map: need an instruction'); process.exit(1); }
  const files = expandGlob(glob);
  if (!files.length) { console.error(`grunt map: no files match ${glob}`); process.exit(1); }
  items = files;
  mode = 'files';
  return runMap(instruction, items, conc, mode);
}

async function runMap(instruction, items, conc, mode) {
  let inChars = 0, outChars = 0;
  const t0 = Date.now();
  const outputs = await parallelMap(items, async (item) => {
    let body = item;
    if (mode === 'files') {
      try { body = fs.readFileSync(item, 'utf8'); }
      catch (e) { return `[error reading ${item}: ${e.message}]`; }
    }
    const prompt = `${instruction}\n\n---\n${body}`;
    inChars += prompt.length;
    const { text } = await callModel(prompt);
    outChars += text.length;
    return text;
  }, conc);

  items.forEach((item, i) => {
    const label = mode === 'files' ? item : item;
    process.stdout.write(`===== [${i + 1}/${items.length}] ${label} =====\n`);
    process.stdout.write(outputs[i].replace(/\n*$/, '') + '\n\n');
  });
  logUsage({ cmd: 'map', in_chars: inChars, out_chars: outChars, ms: Date.now() - t0 });
}

// minimal glob: supports a single `*` segment in the basename; else treats as a
// literal path. Keeps us std-lib only.
function expandGlob(glob) {
  if (!glob.includes('*')) return fs.existsSync(glob) ? [glob] : [];
  const dir = path.dirname(glob);
  const base = path.basename(glob);
  const re = new RegExp('^' + base.split('*').map(escapeRe).join('.*') + '$');
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return []; }
  return entries.filter((n) => re.test(n)).map((n) => path.join(dir, n));
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// --- pipe ---
async function cmdPipe(rawArgs) {
  const instruction = rawArgs.join(' ').trim();
  if (!instruction) { console.error('grunt pipe: need an instruction'); process.exit(1); }
  const stdin = fs.readFileSync(0, 'utf8');
  const prompt = `${instruction}\n\n---\n${stdin}`;
  const { text, ms } = await callModel(prompt);
  process.stdout.write(text + (text.endsWith('\n') ? '' : '\n'));
  logUsage({ cmd: 'pipe', in_chars: prompt.length, out_chars: text.length, ms });
}

// --- doctor ---
async function cmdDoctor() {
  if (BACKEND === 'openai') {
    if (!API_BASE) { console.log('FAIL: GRUNT_BACKEND=openai but GRUNT_API_BASE not set'); process.exit(2); }
    try {
      const { text, ms } = await callModel('reply with the single word: ok');
      console.log(`PASS: openai-compatible backend at ${API_BASE} reachable; model=${MODEL}; round-trip ${ms}ms`);
      console.log(`  sample reply: ${text.trim().slice(0, 60)}`);
      return;
    } catch (e) {
      console.log(`FAIL: ${e.message}`);
      process.exit(2);
    }
  }
  // ollama: list models via /api/tags, check our model is present
  let res;
  try {
    res = await fetch(`${OLLAMA_HOST.replace(/\/$/, '')}/api/tags`);
  } catch (e) {
    console.log(`FAIL: cannot reach Ollama at ${OLLAMA_HOST}. Ollama not running? start it (\`ollama serve\`). (${e.message})`);
    process.exit(2);
  }
  if (!res.ok) { console.log(`FAIL: Ollama /api/tags HTTP ${res.status}`); process.exit(2); }
  const j = await res.json();
  const models = (j.models || []).map((m) => m.name);
  const present = models.includes(MODEL) || models.some((m) => m.split(':')[0] === MODEL.split(':')[0] && m === MODEL);
  if (present) {
    console.log(`PASS: Ollama reachable at ${OLLAMA_HOST}; model "${MODEL}" present.`);
  } else {
    console.log(`FAIL: Ollama reachable but model "${MODEL}" NOT found. Available: ${models.join(', ') || '(none)'}`);
    console.log(`  pull it: ollama pull ${MODEL}`);
    process.exit(2);
  }
}

// --- status ---
function cmdStatus() {
  let lines = [];
  try { lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean); }
  catch { console.log('grunt status: no offload log yet (run/map/pipe to populate it).'); return; }
  let tasks = 0, inChars = 0, outChars = 0, totalMs = 0;
  const byCmd = {};
  for (const l of lines) {
    let r; try { r = JSON.parse(l); } catch { continue; }
    tasks++;
    inChars += r.in_chars || 0;
    outChars += r.out_chars || 0;
    totalMs += r.ms || 0;
    byCmd[r.cmd] = (byCmd[r.cmd] || 0) + 1;
  }
  const tok = (c) => Math.round(c / 4);
  console.log('grunt status — work offloaded to the cheap model:');
  console.log(`  backend/model:        ${BACKEND} / ${MODEL}`);
  console.log(`  tasks offloaded:      ${tasks}  (${Object.entries(byCmd).map(([k, v]) => `${k}:${v}`).join(' ') || '-'})`);
  console.log(`  input chars sent:     ${inChars.toLocaleString()}  (~${tok(inChars).toLocaleString()} tokens)`);
  console.log(`  output chars made:    ${outChars.toLocaleString()}  (~${tok(outChars).toLocaleString()} tokens)`);
  console.log(`  total kept off smart: ~${tok(inChars + outChars).toLocaleString()} tokens of usage limit saved`);
  console.log(`  cheap-model time:     ${(totalMs / 1000).toFixed(1)}s total`);
  console.log(`  log: ${LOG_FILE}`);
}

function help() {
  console.log(`grunt — offload bulk/cheap work to a local/cheap model (saves the smart model's usage limit)

USAGE
  grunt run "<prompt>" [-f <file>] [--system "<sys>"] [--self-check]
      One-shot. -f prepends a file as context. --self-check escalates (exit 3) if low confidence.
  grunt map [<concurrency>] -- <item1> <item2> ...
      Run the SAME instruction over many literal items IN PARALLEL.
      e.g.  grunt map "uppercase this word" -- alpha beta gamma
  grunt map "<instruction>" -f <file-glob> [-c <concurrency>]
      Run the instruction over every file matching the glob, in parallel.
      e.g.  grunt map "summarize in one line" -f "logs/*.txt"
  grunt pipe "<instruction>"
      Read STDIN, apply instruction, write STDOUT.  e.g.  cat x | grunt pipe "list ERROR lines"
  grunt doctor      Check backend reachable + model present (PASS/FAIL).
  grunt status      Summarize the offload log (tasks + tokens kept off the smart model).
  grunt help        This.

BACKEND (env)
  GRUNT_BACKEND   ollama (default) | openai
  OLLAMA_HOST     default http://127.0.0.1:11434
  GRUNT_MODEL     default gemma4:12b (ollama)
  GRUNT_CONCURRENCY  default 5
  openai mode:    GRUNT_API_BASE, GRUNT_API_KEY (env only — never logged), GRUNT_MODEL

EXIT CODES   0 ok · 2 backend unreachable · 3 --self-check low confidence (redo on smart model)
LOG          ${LOG_FILE}`);
}

async function main() {
  const [, , cmd, ...args] = process.argv;
  try {
    switch (cmd) {
      case 'run': await cmdRun(args); break;
      case 'map': await cmdMap(args); break;
      case 'pipe': await cmdPipe(args); break;
      case 'doctor': await cmdDoctor(); break;
      case 'status': cmdStatus(); break;
      case 'help': case '--help': case '-h': case undefined: help(); break;
      default:
        console.error(`grunt: unknown command "${cmd}". Try \`grunt help\`.`);
        process.exit(1);
    }
  } catch (e) {
    if (e instanceof BackendUnreachable) {
      console.error(`grunt: ${e.message}`);
      process.exit(2);
    }
    console.error(`grunt: ${e && e.message ? e.message : e}`);
    process.exit(1);
  }
}

// Export internals for tests; only auto-run as a CLI.
module.exports = {
  callModel, parallelMap, selfCheckConfidence, expandGlob,
  logUsage, BackendUnreachable, GRUNT_DIR, LOG_FILE,
};

if (require.main === module) main();
