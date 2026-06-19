'use strict';
/**
 * Preloaded into grunt.js child processes (via NODE_OPTIONS=--require) to replace
 * global.fetch with a deterministic fake — tests NEVER hit a real network.
 *
 * Behaviour is driven by env FAKE_FETCH_MODE:
 *   (default)    ollama /api/tags lists gemma4:12b; /api/generate → "OLLAMA_REPLY ..."
 *   echo         /api/generate echoes the last line of the prompt back
 *   unreachable  every fetch throws (simulates Ollama down) → drives exit 2
 *   lowconf      generate returns text; self-check rating call returns "0.20"
 *   highconf     generate returns text; self-check rating call returns "0.95"
 *
 * openai backend (POST .../chat/completions) → "OPENAI_REPLY ...".
 */
const MODE = process.env.FAKE_FETCH_MODE || 'default';

function jsonResponse(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return obj; },
    async text() { return JSON.stringify(obj); },
  };
}

// Heuristic: the self-check call carries this marker phrase from selfCheckConfidence.
function isSelfCheck(body) {
  return typeof body.prompt === 'string' && /how confident you are/i.test(body.prompt) ||
    (Array.isArray(body.messages) && body.messages.some((m) => /strict grader/i.test(m.content || '')));
}

global.fetch = async function fakeFetch(url, opts = {}) {
  if (MODE === 'unreachable') {
    throw new Error('ECONNREFUSED 127.0.0.1:11434');
  }
  const u = String(url);
  let body = {};
  try { body = opts.body ? JSON.parse(opts.body) : {}; } catch { body = {}; }

  // ----- Ollama -----
  if (u.includes('/api/tags')) {
    return jsonResponse({ models: [{ name: 'gemma4:12b' }, { name: 'qwen3:8b' }] });
  }
  if (u.includes('/api/generate')) {
    if (isSelfCheck(body)) {
      if (MODE === 'lowconf') return jsonResponse({ response: '0.20' });
      if (MODE === 'highconf') return jsonResponse({ response: '0.95' });
      return jsonResponse({ response: '0.90' });
    }
    if (MODE === 'echo') {
      const lastLine = String(body.prompt || '').trim().split('\n').pop();
      return jsonResponse({ response: `ECHO ${lastLine}` });
    }
    return jsonResponse({ response: `OLLAMA_REPLY for: ${String(body.prompt || '').slice(0, 40)}` });
  }

  // ----- OpenAI-compatible -----
  if (u.includes('/chat/completions')) {
    const userMsg = (body.messages || []).filter((m) => m.role === 'user').pop();
    const isGrader = (body.messages || []).some((m) => /strict grader/i.test(m.content || ''));
    if (isGrader) {
      if (MODE === 'lowconf') return jsonResponse({ choices: [{ message: { content: '0.20' } }] });
      return jsonResponse({ choices: [{ message: { content: '0.95' } }] });
    }
    return jsonResponse({
      choices: [{ message: { content: `OPENAI_REPLY for: ${(userMsg?.content || '').slice(0, 40)}` } }],
    });
  }

  throw new Error(`fake-fetch: unexpected URL ${u}`);
};
