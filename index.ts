import {
  AssistantMessageComponent,
  ToolExecutionComponent,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

const WIDGET_KEY = "grok-activity-block";
const RUNTIME_KEY = Symbol.for("grok-activity-block:runtime");
const TOOL_PATCH_KEY = Symbol.for("grok-activity-block:tool-render-original");
const ASSISTANT_PATCH_KEY = Symbol.for("grok-activity-block:assistant-render-original");

type ActivityRuntime = {
  enabled: boolean;
  tui: boolean;
};

type ToolState = {
  id: string;
  name: string;
  summary: string;
  detail: string;
  startedAt: number;
  endedAt?: number;
  status: "running" | "done" | "error";
  sequence: number;
};

type ActivityState = {
  running: boolean;
  startedAt: number;
  endedAt?: number;
  thinking: string[];
  tools: Map<string, ToolState>;
  sequence: number;
};

const runtime: ActivityRuntime = ((globalThis as any)[RUNTIME_KEY] ??= { enabled: true, tui: false });

function installTranscriptPatches(): void {
  const toolPrototype = ToolExecutionComponent.prototype as any;
  if (!toolPrototype[TOOL_PATCH_KEY]) {
    const original = toolPrototype.render;
    toolPrototype[TOOL_PATCH_KEY] = original;
    toolPrototype.render = function render(width: number): string[] {
      const active = (globalThis as any)[RUNTIME_KEY] as ActivityRuntime | undefined;
      if (active?.enabled && active.tui) return [];
      return original.call(this, width);
    };
  }

  const assistantPrototype = AssistantMessageComponent.prototype as any;
  if (!assistantPrototype[ASSISTANT_PATCH_KEY]) {
    const original = assistantPrototype.render;
    assistantPrototype[ASSISTANT_PATCH_KEY] = original;
    assistantPrototype.render = function render(width: number): string[] {
      const active = (globalThis as any)[RUNTIME_KEY] as ActivityRuntime | undefined;
      if (active?.enabled && active.tui) {
        const content = this.lastMessage?.content;
        if (Array.isArray(content)) {
          const hasToolCall = content.some((block: any) => block?.type === "toolCall");
          const hasText = content.some(
            (block: any) => block?.type === "text" && typeof block.text === "string" && block.text.trim(),
          );
          // Tool-turn preambles (often "Let me check...") belong in the live
          // activity block. Only a tool-free assistant response is transcript
          // content; this keeps every intermediate turn from appending a new
          // hidden-thinking label and progress paragraph.
          if (hasToolCall || !hasText) return [];
        }
      }
      return original.call(this, width);
    };
  }
}

function initialState(): ActivityState {
  return {
    running: false,
    startedAt: 0,
    thinking: [],
    tools: new Map(),
    sequence: 0,
  };
}

function cleanText(value: unknown): string {
  return String(value ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function tail(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `…${value.slice(-(limit - 1))}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function isSecretKey(key: string): boolean {
  return /token|secret|password|passwd|api[_-]?key|authorization|cookie/i.test(key);
}

function summarizeArgs(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const values = args as Record<string, unknown>;
  const preferredKeys: Record<string, string[]> = {
    read: ["path", "file_path", "filePath"],
    write: ["path", "file_path", "filePath"],
    edit: ["path", "file_path", "filePath"],
    grep: ["pattern", "query", "path"],
    find: ["pattern", "query", "path"],
    ls: ["path"],
    bash: ["command", "cmd"],
    web_search: ["query", "q"],
    webfetch: ["url"],
  };

  const keys = [...(preferredKeys[name] ?? []), ...Object.keys(values)];
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const key of keys) {
    if (seen.has(key) || isSecretKey(key)) continue;
    seen.add(key);
    const value = values[key];
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    const text = cleanText(value);
    if (!text) continue;
    parts.push(text);
    if (parts.length === 2) break;
  }
  return tail(parts.join(" · "), 96);
}

function resultDetail(result: any): string {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const text = blocks
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n");
  const lines = text.split(/\r?\n/).map(cleanText).filter(Boolean);
  return tail(lines.at(-1) ?? "", 72);
}

function thinkingLines(message: any): string[] {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const hasToolCall = blocks.some((block: any) => block?.type === "toolCall");
  const progressText = hasToolCall
    ? blocks
      .filter((block: any) => block?.type === "text" && typeof block.text === "string")
      .map((block: any) => block.text)
      .join("\n")
    : "";
  const reasoningText = blocks
    .filter((block: any) => block?.type === "thinking" && typeof block.thinking === "string")
    .map((block: any) => block.thinking)
    .join("\n");
  // Prefer the model's user-facing progress note for tool turns. It is more
  // useful and less noisy than showing a tail fragment of raw reasoning.
  const raw = cleanText(progressText) ? progressText : reasoningText;
  const lines = raw.split(/\r?\n/).map(cleanText).filter(Boolean);
  if (lines.length === 0 && cleanText(raw)) lines.push(cleanText(raw));
  return lines
    .filter((line) => !/^```[a-z0-9_-]*$/i.test(line))
    .slice(-2)
    .map((line) => tail(line, 180));
}

function widgetLines(state: ActivityState, theme: any, width: number): string[] {
  const usable = Math.max(20, width - 2);
  const now = state.running ? Date.now() : (state.endedAt ?? Date.now());
  const elapsed = formatDuration(Math.max(0, now - state.startedAt));
  const tools = [...state.tools.values()].sort((a, b) => b.sequence - a.sequence);
  const running = tools.filter((tool) => tool.status === "running").length;
  const done = tools.filter((tool) => tool.status === "done").length;
  const failed = tools.filter((tool) => tool.status === "error").length;

  if (!state.running) {
    const counts = tools.length === 0
      ? "no tools"
      : `${tools.length} tool${tools.length === 1 ? "" : "s"}${failed ? ` · ${failed} failed` : ""}`;
    return [truncateToWidth(theme.fg(failed ? "warning" : "success", `✓ Worked for ${elapsed} · ${counts}`), width)];
  }

  const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"][Math.floor(Date.now() / 100) % 10];
  const rows: string[] = [];
  rows.push(theme.fg("accent", `╭─ ${spinner} Working · ${elapsed}`));

  const thoughts = state.thinking.length > 0 ? state.thinking : ["Waiting for model activity…"];
  for (let index = 0; index < 2; index++) {
    const value = thoughts[index] ?? "";
    const marker = index === 0 ? "∴ " : "  ";
    rows.push(theme.fg("thinkingText", `│ ${marker}${value}`));
  }

  const visibleTools = tools.slice(0, 3);
  for (let index = 0; index < 3; index++) {
    const tool = visibleTools[index];
    if (!tool) {
      rows.push(theme.fg("muted", "│"));
      continue;
    }
    const duration = formatDuration((tool.endedAt ?? Date.now()) - tool.startedAt);
    const icon = tool.status === "running" ? spinner : tool.status === "error" ? "✗" : "✓";
    const color = tool.status === "running" ? "accent" : tool.status === "error" ? "error" : "success";
    const info = tool.detail || tool.summary;
    rows.push(theme.fg(color, `│ ${icon} ${tool.name}${info ? ` · ${info}` : ""} · ${duration}`));
  }

  const status = `${running} running · ${done} done${failed ? ` · ${failed} failed` : ""}`;
  rows.push(theme.fg(failed ? "warning" : "muted", `╰─ ${status}`));
  return rows.map((line) => truncateToWidth(line, Math.min(width, usable + 2)));
}

export default function grokActivityBlock(pi: ExtensionAPI): void {
  installTranscriptPatches();

  let state = initialState();
  let latestContext: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const render = (ctx?: ExtensionContext): void => {
    latestContext = ctx ?? latestContext;
    if (!latestContext?.hasUI) return;
    if (!runtime.enabled || state.startedAt === 0) {
      latestContext.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    const snapshot = state;
    latestContext.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
      render: (width: number) => widgetLines(snapshot, theme, width),
      invalidate: () => {},
    }));
  };

  const startTimer = (): void => {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (state.running) render();
    }, 250);
  };

  const stopTimer = (): void => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };

  pi.on("session_start", (_event, ctx) => {
    runtime.tui = ctx.mode === "tui";
    if (runtime.tui && runtime.enabled) ctx.ui.setWorkingVisible(false);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode === "tui" && runtime.enabled) ctx.ui.setWorkingVisible(false);
    state = initialState();
    state.running = true;
    state.startedAt = Date.now();
    render(ctx);
    startTimer();
  });

  pi.on("message_update", (event, ctx) => {
    const lines = thinkingLines(event.message);
    if (lines.length > 0) state.thinking = lines;
    render(ctx);
  });

  pi.on("tool_execution_start", (event, ctx) => {
    state.sequence += 1;
    state.tools.set(event.toolCallId, {
      id: event.toolCallId,
      name: event.toolName,
      summary: summarizeArgs(event.toolName, event.args),
      detail: "",
      startedAt: Date.now(),
      status: "running",
      sequence: state.sequence,
    });
    render(ctx);
  });

  pi.on("tool_execution_update", (event, ctx) => {
    const tool = state.tools.get(event.toolCallId);
    if (tool) tool.detail = resultDetail(event.partialResult);
    render(ctx);
  });

  pi.on("tool_execution_end", (event, ctx) => {
    const tool = state.tools.get(event.toolCallId);
    if (tool) {
      tool.status = event.isError ? "error" : "done";
      tool.endedAt = Date.now();
      tool.detail = resultDetail(event.result) || tool.detail;
    }
    render(ctx);
  });

  pi.on("agent_end", (_event, ctx) => {
    state.running = false;
    state.endedAt = Date.now();
    stopTimer();
    render(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    stopTimer();
    runtime.tui = false;
    ctx.ui.setWorkingVisible(true);
    ctx.ui.setWidget(WIDGET_KEY, undefined);
  });

  pi.registerCommand("activity", {
    description: "Toggle the compact thinking/tool activity block (on, off, status)",
    handler: async (args, ctx) => {
      const command = args.trim().toLowerCase();
      if (command === "off") {
        runtime.enabled = false;
        ctx.ui.setWorkingVisible(true);
        ctx.ui.setWidget(WIDGET_KEY, undefined);
        ctx.ui.notify("Activity block disabled; normal transcript rendering restored.", "info");
        return;
      }
      if (command === "on") {
        runtime.enabled = true;
        if (ctx.mode === "tui") ctx.ui.setWorkingVisible(false);
        render(ctx);
        ctx.ui.notify("Activity block enabled.", "info");
        return;
      }
      if (command === "status" || command === "") {
        ctx.ui.notify(`Activity block: ${runtime.enabled ? "on" : "off"}`, "info");
        return;
      }
      ctx.ui.notify("Usage: /activity on|off|status", "warning");
    },
  });
}
