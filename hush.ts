import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container, MouseRegion, Text, stripAnsi, type Component } from "@earendil-works/pi-tui";

const hidden: Component = { render: () => [], invalidate() {} };
// Keep the persisted entry type so sessions recorded before the rename still render.
const summaryEntry = "reply-first-activity";

const modes = [
  { value: "grouped", label: "Grouped", description: "Show a collapsed activity row" },
  { value: "zen", label: "Zen", description: "Hide activity until expanded" },
] as const;
type Mode = (typeof modes)[number]["value"];
type Action = { parent?: string; failed: boolean };
type Summary = { total: number; failed: number; toolCallIds?: string[] };
type Group = { summary: Summary; ids: string[] };

class GroupLead extends Container {
  constructor(header: Component, readonly tool: Component) {
    super();
    this.addChild(header);
    this.addChild(tool);
  }
}

class ToolFrame extends Box {
  constructor(readonly content: Component, padding: number, background: (line: string) => string) {
    super(padding, 0, background);
    this.addChild(content);
  }
}

function unframe(component: Component | undefined): Component | undefined {
  if (component instanceof GroupLead) component = component.tool;
  if (component === hidden) return undefined;
  return component instanceof ToolFrame ? component.content : component;
}

function readMode(path: string): Mode {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "grouped";
    throw error;
  }
  const mode = JSON.parse(text)?.mode ?? "grouped";
  if (mode === "grouped" || mode === "zen") return mode;
  throw new Error(`${path}: mode must be "grouped" or "zen"`);
}

function summarize(actions: Map<string, Action>): Summary {
  const parents = new Set([...actions.values()].map((action) => action.parent));
  let total = 0;
  let failed = 0;
  for (const [id, action] of actions) {
    // Count reads and commands inside codemode instead of counting the wrapper too.
    if (parents.has(id) && !action.failed) continue;
    total++;
    if (action.failed) failed++;
  }
  return {
    total,
    failed,
    toolCallIds: [...actions].filter(([, action]) => !action.parent).map(([id]) => id),
  };
}

export default function (pi: ExtensionAPI) {
  const path = join(getAgentDir(), "hush.json");
  const mode = readMode(path);
  const actions = new Map<string, Action>();
  const overrides = new Map<string, boolean>();
  const rows = new Map<string, { order: number; invalidate: () => void }>();
  const groups = new Map<string, Group>();
  let getGlobalExpansion: (() => boolean) | undefined;
  let lastGlobalExpansion = false;

  const syncGlobalExpansion = () => {
    const expanded = getGlobalExpansion?.() ?? false;
    if (expanded !== lastGlobalExpansion) overrides.clear();
    lastGlobalExpansion = expanded;
  };

  const addGroup = (summary: Summary, ids: string[]) => {
    const anchor = ids[0];
    if (!anchor) return;
    groups.set(anchor, { summary, ids });
    rows.get(anchor)?.invalidate();
  };

  const indexGroups = (session: ExtensionContext["sessionManager"]) => {
    const oldAnchors = [...groups.keys()];
    groups.clear();
    const visibleOrder = new Map<string, number>();
    let legacyIds: string[] = [];
    for (const entry of session.buildContextEntries()) {
      if (entry.type === "message" && entry.message.role === "user") legacyIds = [];
      if (entry.type === "message" && entry.message.role === "assistant") {
        for (const block of entry.message.content) {
          if (block.type !== "toolCall") continue;
          visibleOrder.set(block.id, visibleOrder.size);
          legacyIds.push(block.id);
        }
      }
      if (entry.type === "custom" && entry.customType === summaryEntry) {
        const summary = entry.data as Summary | undefined;
        if (summary?.total) {
          const ids = summary.toolCallIds?.filter((id) => visibleOrder.has(id))
            .sort((left, right) => visibleOrder.get(left)! - visibleOrder.get(right)!) ?? legacyIds;
          addGroup(summary, ids);
        }
        legacyIds = [];
      }
    }
    for (const id of oldAnchors) if (!groups.has(id)) rows.get(id)?.invalidate();
  };

  pi.registerFlag("hush-zen", {
    type: "boolean",
    description: "Start Hush in Zen mode",
  });
  pi.registerFlag("reply-first-zen", {
    type: "boolean",
    description: "Legacy alias for --hush-zen",
  });
  const isForcedZen = () => pi.getFlag("hush-zen") === true || pi.getFlag("reply-first-zen") === true;
  const isZen = () => mode === "zen" || isForcedZen();

  pi.on("session_start", (_event, ctx) => {
    actions.clear();
    if (ctx.mode !== "tui") return;
    ctx.ui.setHiddenThinkingLabel("");
    getGlobalExpansion = () => ctx.ui.getToolsExpanded();
    indexGroups(ctx.sessionManager);
  });

  pi.on("session_tree", (_event, ctx) => indexGroups(ctx.sessionManager));
  pi.on("session_compact", (_event, ctx) => indexGroups(ctx.sessionManager));

  pi.registerCommand("hush", {
    description: "[grouped|zen] Set the display mode, or open the picker",
    getArgumentCompletions(prefix) {
      const matches = modes.filter(({ value }) => value.startsWith(prefix.trim().toLowerCase()));
      return matches.length ? matches.map(({ value, description }) => ({ value, label: value, description })) : null;
    },
    async handler(args, ctx) {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current turn to finish before changing Hush mode.", "warning");
        return;
      }
      const forcedZen = isForcedZen();
      const arg = args.trim().toLowerCase();
      let choice = modes.find(({ value }) => value === arg);
      if (!arg) {
        const label = await ctx.ui.select(
          forcedZen ? "Hush default (Zen is forced for this launch)" : `Hush mode (current: ${mode})`,
          modes.map(({ label }) => label),
        );
        if (!label) return;
        choice = modes.find((option) => option.label === label);
      }
      if (!choice) {
        ctx.ui.notify("Usage: /hush [grouped|zen]", "warning");
        return;
      }
      writeFileSync(path, `${JSON.stringify({ mode: choice.value }, null, 2)}\n`, { mode: 0o600 });
      if (forcedZen || choice.value === mode) {
        ctx.ui.notify(`Hush default saved: ${choice.label}.`, "info");
        return;
      }
      await ctx.reload();
    },
  });

  pi.on("tool_result", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    actions.set(event.toolCallId, {
      parent: event.parentToolCallId,
      failed: event.isError,
    });
  });

  pi.on("tool_execution_end", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    // Include calls rejected before execution and capture the final error flag.
    actions.set(event.toolCallId, {
      parent: event.parentToolCallId ?? actions.get(event.toolCallId)?.parent,
      failed: event.isError,
    });
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (ctx.mode !== "tui" || !actions.size) return;
    const summary = summarize(actions);
    actions.clear();
    const ids = (summary.toolCallIds ?? []).sort((left, right) =>
      (rows.get(left)?.order ?? Infinity) - (rows.get(right)?.order ?? Infinity));
    addGroup(summary, ids);
    pi.appendEntry(summaryEntry, summary);
  });

  const groupHeader = ({ summary, ids }: Group, expanded: boolean, hint: string, theme: Theme, padding: number) => {
    const count = `${summary.total} ${summary.total === 1 ? "action" : "actions"}`;
    const failed = summary.failed ? `, ${summary.failed} failed` : "";
    const line = theme.fg(summary.failed ? "warning" : "dim", `${expanded ? "▾" : "▸"} ${count}${failed}`);
    const suffix = hint ? ` ${theme.fg("dim", `(${hint})`)}` : "";
    return new MouseRegion(new Text(`${line}${suffix}`, padding, 0), (event) => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      for (const id of ids) overrides.set(id, !expanded);
      for (const id of ids) rows.get(id)?.invalidate();
      return { handled: true };
    });
  };

  pi.registerToolRenderer((name, next) => {
    const original = next();
    const frame = (content: Component, theme: Theme, ctx: {
      isPartial: boolean;
      isError: boolean;
      outputPad: number;
    }) => {
      if (original?.renderShell === "self" || content === hidden) return content;
      const bg = ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
      return new ToolFrame(content, ctx.outputPad, (line) => theme.bg(bg, line));
    };
    return {
      // Pi omits the entire row when both slots in a self-rendered shell are empty.
      renderShell: "self",
      renderCall(args, theme, ctx) {
        syncGlobalExpansion();
        rows.set(ctx.toolCallId, { order: rows.get(ctx.toolCallId)?.order ?? rows.size, invalidate: ctx.invalidate });
        const expanded = overrides.get(ctx.toolCallId) ?? ctx.expanded;
        let tool = hidden;
        if (expanded) {
          const expandedCtx = { ...ctx, expanded: true, lastComponent: unframe(ctx.lastComponent) };
          if (original?.renderCall) {
            tool = frame(original.renderCall(args, theme, expandedCtx), theme, ctx);
          } else {
            const title = theme.fg("toolTitle", theme.bold(name));
            const params = args == null ? "" : JSON.stringify(args, null, 2);
            tool = frame(new Text(params ? `${title}\n${params}` : title, 0, 0), theme, ctx);
          }
        }
        const group = !isZen() && groups.get(ctx.toolCallId);
        if (!group) return tool;
        const hint = ctx.keyHint("app.tools.expand", "for all activity");
        return new GroupLead(groupHeader(group, expanded, hint, theme, ctx.outputPad), tool);
      },
      renderResult(result, options, theme, ctx) {
        if (!(overrides.get(ctx.toolCallId) ?? options.expanded)) return hidden;
        const expandedCtx = { ...ctx, expanded: true, lastComponent: unframe(ctx.lastComponent) };
        if (original?.renderResult) {
          return frame(original.renderResult(result, { ...options, expanded: true }, theme, expandedCtx), theme, ctx);
        }
        const output = result.content
          .flatMap((block) => block.type === "text" ? [stripAnsi(block.text)] : [])
          .join("\n");
        return output ? frame(new Text(theme.fg("toolOutput", output), 0, 0), theme, ctx) : hidden;
      },
    };
  });
}
