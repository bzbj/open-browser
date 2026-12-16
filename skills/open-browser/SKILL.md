---
name: open-browser
description: Operate local Chromium via MCP or CLI. 打开网页、接收授权标签或继续任务。
---

[简体中文](SKILL.zh-CN.md)

Reuse local MCP or run `scripts/open-browser session` for JSON lines. Call `open`, `observe`, `act` directly. Other methods use `workspace`, `page`, `files` or `activity`. Example session request `{"id":1,"method":"workspace","params":{"method":"getWorkspace"}}`. Pass method and `describe:true` for its schema only.

- **Continue an existing page** via `getWorkspace` and `reattachPage`. For ordinary tabs match one `listOrdinaryTabs` entry before `moveTabToWorkspace`. Use `open` with url and either name for a new task or workspaceId for an existing one. Keep returned IDs.
- **Observe** by locator or name. Explore with `brief:true`, then area, expand or nextCursor.
- **Act** with fresh refs and a unique operationId. To refresh first, pass `observeBefore:true`, the same filters, `observeAfter:"delta"` and `waitMs:3000`. Use `activity` with `getOperation` for receipts and failure diagnostics. Verify before retrying writes.
- Use credentialRef for passwords. For personal verification `handOff` once. Wait for manual return after takeover.
- Read kept files by outputId. Verify results before `finishWorkspace`.

[CLI, tabs, keys and files](references/operations.en.md) · [Recovery](references/recovery.en.md)
