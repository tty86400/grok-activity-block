# grok-activity-block

A compact, fixed-height activity block for the [Pi coding agent](https://pi.dev/).

It keeps the current main-agent turn in one live-updating area instead of appending a new transcript block for every thinking/tool round.

```text
╭─ ⠼ Working · 1m40s
│ ∴ Tracing the frontend save history...
│   Verifying the backend mapping...
│ ✓ bash · +57 -20 · 211ms
│ ✓ grep · 3 matches · 220ms
│ ⠼ read · services_permission.go · 1.2s
╰─ 1 running · 36 done · 2 failed
```

When the run settles, the block collapses to one line:

```text
✓ Worked for 1m42s · 39 tools · 2 failed
```

## Features

- Fixed seven-line live view while the main agent is running.
- Latest two progress/reasoning lines.
- Latest three tool calls with running/success/failure state and duration.
- Parallel-tool totals and whole-run elapsed time.
- Intermediate thinking labels and tool-turn preambles do not accumulate in the transcript.
- The final tool-free assistant answer renders normally.
- Pi's built-in working row is hidden while the activity block is enabled.
- Does not replace or modify the footer/status bar.
- Redacts secret-like tool argument keys from summaries.
- Does not register or override tools, so it can coexist with custom tool implementations.

## Requirements

- Pi `0.83.0` or newer.
- Interactive TUI mode.

The extension wraps Pi's exported `AssistantMessageComponent` and `ToolExecutionComponent` render methods to suppress intermediate transcript rows. This is version-sensitive; review compatibility after upgrading Pi.

## Install

From a local checkout:

```powershell
pi install D:/Projects/xwlv/projects/grok-activity-block
```

After publishing the repository:

```text
pi install git:github.com/<owner>/grok-activity-block
```

Restart Pi completely after installing or updating. A `/reload` alone may leave a previous renderer wrapper resident in the current process.

Do not load this alongside another extension that patches or replaces the same transcript/tool renderers, such as `pi-claude-code-ui` or `pi-tool-display`.

## Commands

```text
/activity status
/activity off
/activity on
```

- `off` restores Pi's normal transcript tool/thinking rendering and built-in working row.
- `on` restores the compact activity block.

## Design

The extension listens to Pi's public lifecycle events:

- `message_update`
- `tool_execution_start`
- `tool_execution_update`
- `tool_execution_end`
- `agent_start` / `agent_end`

The live view is rendered with `ctx.ui.setWidget()` above the editor. It never calls `setFooter()` or `registerTool()`.

## License

MIT
