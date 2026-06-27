# pi-task-router

Global Pi extension that **automatically routes between models by task type** across
every pi project — existing or new. It picks the cheapest model that fits the job and
escalates to stronger reasoning models only when work is stuck or high‑risk, so you
stop paying Opus prices for routine edits.

## Routing table

| Task type      | Model                                                            | Thinking | When it fires |
|----------------|------------------------------------------------------------------|----------|---------------|
| `default`      | `z-ai/glm-5.2` (OpenRouter)                                      | off      | General work (fallback) |
| `background`   | `llamacpp/qwen3-coder-30b` (local)                              | off      | Mechanical / bulk / long‑running work |
| `think`        | `gemini-3.5-flash` → `gpt-5.4` → `claude-opus-4.8` (escalation) | high     | Hard reasoning, debugging, design, high‑risk |
| `long-context` | `google/gemini-3.5-flash` (OpenRouter)                          | low      | Big prompts / high context‑window usage |
| `web-search`   | keeps the active model, **clamps results to 3**                 | —        | Web lookups (cost guard) |

### The think ladder (Opus as a fallback, not a default)

`think` work escalates in this order:

```
gemini-3.5-flash  →  gpt-5.4  →  claude-opus-4.8
```

- It starts at **gemini-3.5-flash** (cheap).
- **High‑risk** prompts (production, migration, security, irreversible, payment, …)
  start one rung higher (gpt-5.4).
- If a think task gets **stuck** — repeated tool errors within the same task — the
  router climbs the ladder automatically (default: 2 stuck signals per rung) until it
  reaches Opus.
- Moving off think work (a fresh non‑think prompt) **resets the ladder to L0**, so the
  next reasoning task again starts cheap.

This turns Opus from always‑on spend into a fallback for stuck / high‑risk work.

## How it works

- **`before_agent_start`** — classifies each prompt and calls `pi.setModel()` +
  `pi.setThinkingLevel()`. It only switches when the resolved target differs from the
  active model, so it doesn't needlessly bust the prompt cache (plays nicely with
  `pi-cache-optimizer`).
- **`turn_end`** — watches for tool errors during think tasks and escalates the ladder.
- **`agent_end`** — clears the per‑task stuck counter.
- **`before_provider_request`** — clamps OpenRouter web‑search result counts. OpenRouter
  bills web search per request on top of model tokens (and Exa/Parallel/Perplexity search
  are billed per request too), so search is forced to a **low result count by default**
  (`plugins[].max_results ≤ 3`, `web_search_options.search_context_size = "low"`).

## Classification

Routing is keyword + signal‑size based, with explicit overrides that always win.

**Per‑prompt tags:**

```
@default            force default
@bg  /  @background  force background (local)
@think               force the think ladder (also marks high‑risk)
@long                force long‑context
@web                 force web‑search guard
@model:provider/id   route this prompt to an exact model, e.g. @model:openrouter/openai/gpt-5.4
```

**Heuristics** (when no tag is present):
- High‑risk or reasoning keywords → `think`
- Large prompt (≥ 12k chars) or context usage ≥ 55% → `long-context`
- Web keywords / URLs → `web-search`
- Bulk/mechanical keywords → `background`
- Otherwise → `default`

## Commands

`/route` — show status and the full routing table.

| Argument           | Effect |
|--------------------|--------|
| `/route`           | Status: active model, last task, think‑ladder level, routing table |
| `/route pin` / `off` | Disable auto‑routing (model stays as you set it) |
| `/route auto` / `on` | Re‑enable auto‑routing |
| `/route reset`     | Reset the think ladder to L0 (gemini‑3.5‑flash) |
| `/route think+`    | Manually escalate one rung up the ladder |
| `/route <type>`    | Force a task type now: `default`, `background`/`bg`, `think`, `long`, `web` |

## Configuration

All targets, thresholds, and keyword lists live at the top of `src/index.ts`:

- `DEFAULT_TARGET`, `BACKGROUND_TARGET`, `LONG_CONTEXT_TARGET`, `THINK_LADDER`
- `STUCK_SIGNALS_PER_ESCALATION`, `LONG_CONTEXT_CHAR_THRESHOLD`, `LONG_CONTEXT_PERCENT_THRESHOLD`
- `WEB_SEARCH_MAX_RESULTS`, `WEB_SEARCH_ENABLED_GUARD`
- `AUTO_ROUTE_ENABLED`

Edit and run `/reload` in any pi session — no reinstall needed.

## Installation (global)

```bash
mkdir -p ~/.pi/agent/extensions/pi-task-router/src
cd ~/.pi/agent/extensions/pi-task-router
npm install --omit=dev    # chalk
# then start a fresh `pi` session or run /reload
```

The extension lives at `~/.pi/agent/extensions/pi-task-router/` and applies to every
`pi` invocation regardless of working directory.

### Requirements

- An `openrouter` login (`/login openrouter`) for `default`, `think`, and `long-context`.
- A local `llamacpp` provider serving `qwen3-coder-30b` for `background` (already in your
  `~/.pi/agent/models.json`). If it's offline, background prompts simply stay on the
  current model and the router notifies you once.

If a target model has no auth or isn't in the registry, the router leaves the current
model in place and warns once, so routing never blocks a turn.
