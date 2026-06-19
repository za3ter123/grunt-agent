# grunt

**Offload the grunt work. Spend your smart-model tokens on thinking.**

`grunt` is a tiny CLI that hands the dumb, bulk, repetitive, low-cognition work to a
**cheap or local model** (default: **Gemma via Ollama** — free, local, zero API cost),
so your expensive agent (Claude Opus, GPT, etc.) only burns tokens on real reasoning.

It's the "match the model to the job" rule, productized: reasoning stays on the smart
model; reformatting, extraction, boilerplate, log-scanning, and batch transforms go to grunt.

## Install

- **Node 18+** (uses built-in `fetch`).
- A backend — pick one:
  - **Ollama (default, local, free):** install [Ollama](https://ollama.com), pull a model
    (`ollama pull gemma3`), and set `GRUNT_MODEL` to whatever you have
    (`gemma4:12b`, `llama3.2`, `qwen2.5`, …).
  - **Any OpenAI-compatible API:** set `GRUNT_BACKEND=openai`, `GRUNT_API_BASE`,
    `GRUNT_API_KEY`, `GRUNT_MODEL`.

```sh
git clone https://github.com/za3ter123/grunt-agent
cd grunt-agent
node grunt.js doctor      # verify the backend is reachable
```

## Use

```sh
grunt run "<prompt>"                              # one-shot
grunt run -f app.log "list every ERROR line"      # with file context
grunt map "uppercase this" -- alpha beta gamma     # parallel batch (local = no rate limit)
some-cmd | grunt pipe "summarize to one line"      # stdin -> stdout
grunt status                                      # how much usage you've reclaimed
```

(Invoke as `node grunt.js <cmd>`, or symlink it onto your `PATH` as `grunt`.)

## What to offload — and what NOT to

| Offload to grunt (safe)                  | Keep on the smart model                  |
| ---------------------------------------- | ---------------------------------------- |
| reformatting, extraction, transforms     | architecture / design decisions          |
| boilerplate, fixtures, test data         | security-sensitive code                  |
| summarizing or classifying many files    | anything where a subtle error is costly  |
| log / pattern scanning, mechanical renames | multi-step reasoning, final judgment    |

Rule of thumb: **if a cheap model getting it subtly wrong would be hard to catch or
expensive, keep it on the smart model.** Otherwise, grunt it.

## Quality gate

Cheap models produce slop unsupervised. `grunt run --self-check` makes the model rate its
own confidence; below threshold it prints `LOW CONFIDENCE` and **exits 3**, so the calling
agent knows to redo that one on the smart model. Spot-check `map` batches before trusting them.

## Config (env)

| var                 | default                    | meaning                                              |
| ------------------- | -------------------------- | ---------------------------------------------------- |
| `GRUNT_BACKEND`     | `ollama`                   | `ollama` or `openai`                                 |
| `OLLAMA_HOST`       | `http://127.0.0.1:11434`   | Ollama server                                        |
| `GRUNT_MODEL`       | `gemma4:12b`               | model name                                           |
| `GRUNT_CONCURRENCY` | `5`                        | parallel items for `map`                             |
| `GRUNT_API_BASE` / `GRUNT_API_KEY` | —           | OpenAI-compatible backend (key read from env only, never logged) |

**Exit codes:** `0` ok · `2` backend unreachable · `3` self-check low confidence.

## How it pairs with an agent

Point your coding agent at the included routing policy: split a task, send the mechanical
half to `grunt`, keep the thinking half on the smart model, then verify the cheap output
before trusting it. `grunt status` shows the usage you've reclaimed.

## License

MIT
