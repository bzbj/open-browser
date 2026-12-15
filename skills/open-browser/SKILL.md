---
name: open-browser
description: Operate local Chromium via MCP or CLI. 打开网页、接收授权标签或继续任务。
---

[简体中文](SKILL.zh-CN.md)

Use local Chromium (native CDP, no external CUA required). Reuse MCP or run `scripts/open-browser session` (Windows `scripts/open-browser.cmd session`). Send one JSON line per call, e.g. `{"id":1,"method":"listWorkspaces","params":{}}`. Keep profile and client identity. Check `--schema` or `capabilities` for supported methods.

- **Continue an existing page** with IDs from `listWorkspaces` or `getWorkspace`, then `reattachPage`. Never infer identity from URLs.
- **New** — `open` with task `name` and `url`, save both IDs, then `observe`. Add pages with `openPage`.
- **User tab** — `createWorkspace` with a name, save `eventCursor.nextCursor`. Ask the user to right-click the sidebar tab → Give to Agent → select task. Call `waitForEvent` with `workspaceId`, `kind:"page_bound"`, `after` set to that cursor. Reuse on timeout. Reattach with the event’s `pageId`.
- **Act** — `observeAndAct` with fresh refs, unique `operationId`, `actions`, `observeAfter:"delta"`, `waitMs:3000`. Click visible links. Wait for readiness. Read `outcome.after`, poll pending work with `getOperation`, the same ID and `waitMs` up to 10000. Verify the site before retrying uncertain writes.
- **Pause** — use `credentialRef` for passwords. For personal verification, stop and `handOff` once. On handoff or `credential_required`, use `reattachPage` with `waitMs:30000`. Only temporary verification can auto-resume. Wait for manual return after a user takeover.
- **Keys and files** — use `observeAfter:"full"` for fresh refs between presses, `fill` for plain text. Check `listUploads` before requesting files. Use `prepareUpload` for generated files or task outputs when supported. Wait for `kept` and `outputId` before `readOutput`.
- **Check connection** with `capabilities` and `{"probeBrowser":true}`. If `connection.browser` is `ready`, continue even if `externalCUA` is unverified.
- **Finish** — verify the result, then `finishWorkspace` with `keepPageIds`.

[Keys, frames, screenshots, dialogs and files](references/operations.en.md) · [Recovery and CLI errors](references/recovery.en.md)
