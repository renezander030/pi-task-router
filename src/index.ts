/**
 * pi-task-router
 * Global Pi extension: automatic model routing by task type, across every pi
 * project (existing or new). It classifies each user prompt and selects the
 * cheapest model that fits the job, escalating to stronger reasoning models only
 * when work is stuck or high-risk.
 *
 * Task types & routing:
 *   default       → z-ai/glm-5.2                 (general work)
 *   background    → llamacpp/qwen3-coder-30b      (local, cheap, mechanical/bulk)
 *   think         → gemini-3.5-flash → gpt-5.4 → claude-opus-4.8  (escalation ladder)
 *   long-context  → google/gemini-3.5-flash       (huge window, cheap)
 *   web-search    → keep model, but FORCE low result counts (cost guard)
 *
 * Design notes:
 *   - Routing happens in `before_agent_start` via pi.setModel + pi.setThinkingLevel.
 *   - We only switch when the resolved target differs from the active model, so we
 *     don't needlessly bust the prompt cache (works with pi-cache-optimizer).
 *   - Think escalation is sticky within a task: repeated tool errors / explicit
 *     "still stuck" signals bump the ladder; a fresh non-think prompt resets it.
 *     This turns Opus from always-on spend into a fallback for hard work.
 *   - Web search has no model of its own; OpenRouter bills search per request on
 *     top of tokens, so we clamp result counts in `before_provider_request`.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import chalk from "chalk";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
type TaskType = "default" | "background" | "think" | "long-context" | "web-search";

interface ModelTarget {
  provider: string;
  id: string;
  thinking: ThinkingLevel;
}

interface RouterState {
  /** Manual pin: when true, auto-routing is disabled for the process. */
  pinned: boolean;
  /** Current think-ladder index (0..THINK_LADDER.length-1). */
  thinkLevel: number;
  /** Task type chosen for the active prompt. */
  lastTask: TaskType | null;
  /** Stuck-signal counter accumulated during the active think task. */
  stuckSignals: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Configuration — edit these to retune routing, then `/reload`.
// ─────────────────────────────────────────────────────────────────────────────

const AUTO_ROUTE_ENABLED = true;

/** default: general-purpose work. */
const DEFAULT_TARGET: ModelTarget = {
  provider: "openrouter",
  id: "z-ai/glm-5.2",
  thinking: "off",
};

/** background: mechanical / bulk / long-running work → local, ~free. */
const BACKGROUND_TARGET: ModelTarget = {
  provider: "llamacpp",
  id: "qwen3-coder-30b",
  thinking: "off",
};

/** long-context: big windows, cheap. */
const LONG_CONTEXT_TARGET: ModelTarget = {
  provider: "openrouter",
  id: "google/gemini-3.5-flash",
  thinking: "low",
};

/**
 * think: escalation ladder. Index 0 is tried first; we climb only when stuck or
 * when the task is flagged high-risk. Opus sits at the top as a fallback.
 */
const THINK_LADDER: ModelTarget[] = [
  { provider: "openrouter", id: "google/gemini-3.5-flash", thinking: "high" },
  { provider: "openrouter", id: "openai/gpt-5.4", thinking: "high" },
  { provider: "openrouter", id: "anthropic/claude-opus-4.8", thinking: "high" },
];

/** Number of stuck signals (tool errors etc.) before bumping the think ladder. */
const STUCK_SIGNALS_PER_ESCALATION = 2;

/** Prompt length (chars) above which we treat work as long-context. */
const LONG_CONTEXT_CHAR_THRESHOLD = 12_000;
/** Context-window usage (%) above which we treat the turn as long-context. */
const LONG_CONTEXT_PERCENT_THRESHOLD = 55;

/** Web search: force a low result count by default (OpenRouter bills per request). */
const WEB_SEARCH_ENABLED_GUARD = true;
const WEB_SEARCH_MAX_RESULTS = 3;

const STATE_DIR = join(homedir(), ".pi");
const STATE_FILE = join(STATE_DIR, "task_router_state.json");

// ─────────────────────────────────────────────────────────────────────────────
// Keyword heuristics
// ─────────────────────────────────────────────────────────────────────────────

const BACKGROUND_HINTS = [
  "in the background", "background task", "batch", "bulk", "mechanical",
  "boilerplate", "scaffold", "rename all", "reformat", "lint", "fix typos",
  "fix the typo", "regenerate", "run the tests", "apply the same", "across all files",
];

const THINK_HINTS = [
  "think hard", "think carefully", "reason about", "root cause", "why is",
  "why does", "debug", "tricky", "complex", "architect", "design a", "design the",
  "plan ", "algorithm", "prove", "analyze", "figure out", "stuck", "still failing",
  "doesn't work", "race condition", "deadlock", "concurrency", "subtle",
];

/** High-risk: jump straight past the cheapest think tier. */
const HIGH_RISK_HINTS = [
  "production", "prod ", "migration", "migrate the", "security", "secret",
  "credential", "irreversible", "delete all", "drop table", "payment", "billing",
  "auth flow", "data loss", "rollback",
];

const LONG_CONTEXT_HINTS = [
  "entire codebase", "whole repo", "across the repo", "all files", "every file",
  "large file", "long file", "this whole", "summarize the repo", "read everything",
];

const WEB_HINTS = [
  "search the web", "web search", "look up", "google ", "latest version",
  "what's new", "recent news", "documentation for", "release notes", "changelog for",
  "http://", "https://",
];

// ─────────────────────────────────────────────────────────────────────────────
// State persistence (process-global; survives /reload)
// ─────────────────────────────────────────────────────────────────────────────

function loadState(): RouterState {
  try {
    if (existsSync(STATE_FILE)) {
      return { ...freshState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
    }
  } catch {
    // fall through
  }
  return freshState();
}

function freshState(): RouterState {
  return { pinned: false, thinkLevel: 0, lastTask: null, stuckSignals: 0 };
}

function saveState(s: RouterState): void {
  try {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Classification
// ─────────────────────────────────────────────────────────────────────────────

function hasAny(text: string, hints: string[]): boolean {
  return hints.some((h) => text.includes(h));
}

interface Classification {
  task: TaskType;
  highRisk: boolean;
  /** Whether web search result-count clamping should be active for this prompt. */
  webGuard: boolean;
  /** Explicit per-prompt model override: "provider/id". */
  override?: ModelTarget;
}

/**
 * Classify the prompt. Explicit tags win:
 *   @default @bg/@background @think @long @web   and  @model:provider/id
 * Otherwise fall back to keyword heuristics and signal size.
 */
function classify(prompt: string, promptChars: number, contextPercent: number | null): Classification {
  const text = prompt.toLowerCase();
  const highRisk = hasAny(text, HIGH_RISK_HINTS);
  const webGuard = hasAny(text, WEB_HINTS);

  // Explicit per-prompt model override.
  const modelTag = text.match(/@model:([a-z0-9_.-]+)\/([a-z0-9_.:-]+)/i);
  let override: ModelTarget | undefined;
  if (modelTag) {
    override = { provider: modelTag[1], id: modelTag[2], thinking: "medium" };
  }

  // Explicit task tags.
  if (/(^|\s)@(bg|background)(\s|$)/.test(text)) return { task: "background", highRisk, webGuard, override };
  if (/(^|\s)@think(\s|$)/.test(text)) return { task: "think", highRisk: true, webGuard, override };
  if (/(^|\s)@long(\s|$)/.test(text)) return { task: "long-context", highRisk, webGuard, override };
  if (/(^|\s)@web(\s|$)/.test(text)) return { task: "web-search", highRisk, webGuard: true, override };
  if (/(^|\s)@default(\s|$)/.test(text)) return { task: "default", highRisk, webGuard, override };

  // Heuristics (order matters: think/high-risk first, then long, web, background).
  if (highRisk || hasAny(text, THINK_HINTS)) return { task: "think", highRisk, webGuard, override };

  const longBySize =
    promptChars >= LONG_CONTEXT_CHAR_THRESHOLD ||
    (contextPercent !== null && contextPercent >= LONG_CONTEXT_PERCENT_THRESHOLD);
  if (longBySize || hasAny(text, LONG_CONTEXT_HINTS)) return { task: "long-context", highRisk, webGuard, override };

  if (webGuard) return { task: "web-search", highRisk, webGuard: true, override };

  if (hasAny(text, BACKGROUND_HINTS)) return { task: "background", highRisk, webGuard, override };

  return { task: "default", highRisk, webGuard, override };
}

// ─────────────────────────────────────────────────────────────────────────────
// Target resolution
// ─────────────────────────────────────────────────────────────────────────────

function resolveTarget(c: Classification, state: RouterState): ModelTarget {
  if (c.override) return c.override;
  switch (c.task) {
    case "background":
      return BACKGROUND_TARGET;
    case "long-context":
      return LONG_CONTEXT_TARGET;
    case "web-search":
      // Web search keeps the default model; only result counts are clamped.
      return DEFAULT_TARGET;
    case "think": {
      // High-risk work starts at least one rung up the ladder.
      const floor = c.highRisk ? 1 : 0;
      const idx = Math.min(THINK_LADDER.length - 1, Math.max(state.thinkLevel, floor));
      return THINK_LADDER[idx];
    }
    case "default":
    default:
      return DEFAULT_TARGET;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Web-search payload clamping
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Clamp OpenRouter web-search result counts in an outgoing payload. OpenRouter
 * surfaces web search via `plugins: [{ id: "web", max_results }]` and/or
 * `web_search_options: { search_context_size }`. We force a low ceiling so search
 * cost stays bounded even with free models. Returns true if the payload changed.
 */
function clampWebSearch(payload: any): boolean {
  if (!payload || typeof payload !== "object") return false;
  let changed = false;

  if (Array.isArray(payload.plugins)) {
    for (const plugin of payload.plugins) {
      if (plugin && plugin.id === "web") {
        if (typeof plugin.max_results !== "number" || plugin.max_results > WEB_SEARCH_MAX_RESULTS) {
          plugin.max_results = WEB_SEARCH_MAX_RESULTS;
          changed = true;
        }
      }
    }
  }

  if (payload.web_search_options && typeof payload.web_search_options === "object") {
    const opts = payload.web_search_options;
    if (opts.search_context_size !== "low") {
      opts.search_context_size = "low";
      changed = true;
    }
  }

  return changed;
}

// ─────────────────────────────────────────────────────────────────────────────
// Extension
// ─────────────────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const state = loadState();
  // Per-process guard so we only notify once about a missing/unauth'd model.
  const warnedModels = new Set<string>();
  let lastAppliedKey = ""; // provider/id|thinking we last applied

  function targetKey(t: ModelTarget): string {
    return `${t.provider}/${t.id}`;
  }

  /** Apply a target via setModel/setThinkingLevel, only if it differs (cache-friendly). */
  async function applyTarget(t: ModelTarget, ctx: ExtensionContext, label: string): Promise<void> {
    const key = targetKey(t);
    const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";

    // Resolve model in the registry.
    const model = ctx.modelRegistry.find(t.provider, t.id);
    if (!model) {
      if (!warnedModels.has(key)) {
        warnedModels.add(key);
        ctx.ui.notify(
          chalk.yellow(`task-router: model ${key} not found in registry — staying on ${current || "current"}.`),
          "warn"
        );
      }
      return;
    }

    // Switch model only when it actually changes (avoid busting the prompt cache).
    if (current !== key) {
      const ok = await pi.setModel(model);
      if (!ok) {
        if (!warnedModels.has(key)) {
          warnedModels.add(key);
          ctx.ui.notify(
            chalk.yellow(`task-router: no API key for ${key} — staying on ${current || "current"}.`),
            "warn"
          );
        }
        return;
      }
    }

    // Thinking level is cheap to set and clamps to model caps automatically.
    try {
      pi.setThinkingLevel(t.thinking);
    } catch {
      // non-fatal
    }

    const appliedKey = `${key}|${t.thinking}`;
    if (appliedKey !== lastAppliedKey) {
      lastAppliedKey = appliedKey;
      ctx.ui.setStatus("task-router", `route: ${label} → ${t.id} (${t.thinking})`);
    }
  }

  // ── Route on each prompt ───────────────────────────────────────────────────
  pi.on("before_agent_start", async (event, ctx) => {
    if (!AUTO_ROUTE_ENABLED || state.pinned) return;

    const prompt = event.prompt ?? "";
    const promptChars = prompt.length + (event.images?.length ? event.images.length * 4000 : 0);
    const usage = ctx.getContextUsage();
    const pct = typeof usage?.percent === "number" ? usage.percent : null;

    const c = classify(prompt, promptChars, pct);

    // Reset the think ladder when we move off a think task (fresh, cheap start).
    if (state.lastTask === "think" && c.task !== "think") {
      state.thinkLevel = 0;
      state.stuckSignals = 0;
    }
    // High-risk think work jumps the floor immediately.
    if (c.task === "think" && c.highRisk && state.thinkLevel < 1) {
      state.thinkLevel = 1;
    }

    state.lastTask = c.task;
    saveState(state);

    const target = resolveTarget(c, state);
    const label = c.task === "think" ? `think L${state.thinkLevel}` : c.task;
    await applyTarget(target, ctx, label);

    if (c.task === "web-search" || c.webGuard) {
      ctx.ui.setStatus("task-router-web", `web search: max ${WEB_SEARCH_MAX_RESULTS} results`);
    } else {
      ctx.ui.setStatus("task-router-web", "");
    }
  });

  // ── Detect "stuck" during think tasks and escalate the ladder ───────────────
  pi.on("turn_end", async (event, ctx) => {
    if (!AUTO_ROUTE_ENABLED || state.pinned) return;
    if (state.lastTask !== "think") return;
    if (state.thinkLevel >= THINK_LADDER.length - 1) return; // already at Opus

    const hadToolError = (event.toolResults ?? []).some((r) => (r as { isError?: boolean }).isError);
    if (!hadToolError) return;

    state.stuckSignals += 1;
    if (state.stuckSignals >= STUCK_SIGNALS_PER_ESCALATION) {
      state.stuckSignals = 0;
      state.thinkLevel = Math.min(THINK_LADDER.length - 1, state.thinkLevel + 1);
      saveState(state);

      const next = THINK_LADDER[state.thinkLevel];
      ctx.ui.notify(
        chalk.cyan(`task-router: stuck on think work — escalating to ${next.id} (think L${state.thinkLevel}).`),
        "info"
      );
      await applyTarget(next, ctx, `think L${state.thinkLevel}`);
    } else {
      saveState(state);
    }
  });

  // ── Reset stuck counter at the end of a successful agent loop ───────────────
  pi.on("agent_end", async (_event, _ctx) => {
    state.stuckSignals = 0;
    saveState(state);
  });

  // ── Clamp web-search result counts on the outgoing payload ──────────────────
  pi.on("before_provider_request", (event, _ctx) => {
    if (!WEB_SEARCH_ENABLED_GUARD) return;
    const payload = event.payload as any;
    if (clampWebSearch(payload)) {
      return payload;
    }
  });

  // ── /route command: status + manual control ─────────────────────────────────
  pi.registerCommand("route", {
    description: "Task router: status, or `pin`/`auto`/`reset`/`think+`/`<type>` to control routing",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();

      if (arg === "pin" || arg === "off") {
        state.pinned = true;
        saveState(state);
        ctx.ui.notify(chalk.yellow("task-router: auto-routing PINNED (off). Model stays as-is."), "info");
        return;
      }
      if (arg === "auto" || arg === "on") {
        state.pinned = false;
        saveState(state);
        ctx.ui.notify(chalk.green("task-router: auto-routing ENABLED."), "info");
        return;
      }
      if (arg === "reset") {
        state.thinkLevel = 0;
        state.stuckSignals = 0;
        saveState(state);
        ctx.ui.notify(chalk.green("task-router: think ladder reset to L0 (gemini-3.5-flash)."), "info");
        return;
      }
      if (arg === "think+" || arg === "escalate") {
        state.thinkLevel = Math.min(THINK_LADDER.length - 1, state.thinkLevel + 1);
        saveState(state);
        const t = THINK_LADDER[state.thinkLevel];
        await applyTarget(t, ctx, `think L${state.thinkLevel}`);
        ctx.ui.notify(chalk.cyan(`task-router: escalated to ${t.id} (think L${state.thinkLevel}).`), "info");
        return;
      }

      // Force a specific task type right now.
      const forced: Record<string, TaskType> = {
        default: "default",
        background: "background",
        bg: "background",
        think: "think",
        long: "long-context",
        "long-context": "long-context",
        web: "web-search",
      };
      if (forced[arg]) {
        const task = forced[arg];
        state.lastTask = task;
        if (task === "think" && state.thinkLevel < 0) state.thinkLevel = 0;
        saveState(state);
        const target = resolveTarget(
          { task, highRisk: false, webGuard: task === "web-search" },
          state
        );
        await applyTarget(target, ctx, task === "think" ? `think L${state.thinkLevel}` : task);
        ctx.ui.notify(chalk.green(`task-router: forced ${task} → ${target.id} (${target.thinking}).`), "info");
        return;
      }

      // Default: print status.
      const cur = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(none)";
      ctx.ui.notify(
        [
          chalk.bold("pi-task-router status"),
          `  Auto-routing: ${state.pinned ? chalk.yellow("PINNED (off)") : chalk.green("on")}`,
          `  Active model: ${cur}`,
          `  Last task:    ${state.lastTask ?? "(none)"}`,
          `  Think ladder: L${state.thinkLevel} → ${THINK_LADDER[state.thinkLevel].id}  (stuck signals: ${state.stuckSignals}/${STUCK_SIGNALS_PER_ESCALATION})`,
          "",
          chalk.bold("Routing table:"),
          `  default      → ${DEFAULT_TARGET.id} (${DEFAULT_TARGET.thinking})`,
          `  background   → ${BACKGROUND_TARGET.id} (${BACKGROUND_TARGET.thinking})`,
          `  long-context → ${LONG_CONTEXT_TARGET.id} (${LONG_CONTEXT_TARGET.thinking})`,
          `  think        → ${THINK_LADDER.map((t) => t.id).join(" → ")}`,
          `  web-search   → keep model, clamp to ${WEB_SEARCH_MAX_RESULTS} results`,
          "",
          chalk.bold("Per-prompt tags:"),
          "  @default @bg @think @long @web   @model:provider/id",
          chalk.bold("Commands:"),
          "  /route pin | auto | reset | think+ | <type>",
        ].join("\n"),
        "info"
      );
    },
  });
}
