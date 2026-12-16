---
name: open-browser
description: Operate local Chromium via MCP or CLI. 打开网页、接收授权标签或继续任务。
---

[简体中文](SKILL.zh-CN.md)

Use local Chromium (native CDP, no external CUA required). Reuse MCP or run `scripts/open-browser session` (Windows `scripts/open-browser.cmd session`). Send one JSON line per call, e.g. `{"id":1,"method":"listWorkspaces","params":{}}`. Keep profile and client identity. Check `--schema` or `capabilities` for supported methods.

- **Continue an existing page** with IDs from `listWorkspaces` or `getWorkspace`, then `reattachPage`. Never infer identity from URLs.
- **New** — `open` with task `name` and `url`, save both IDs, then `observe`. Add pages with `openPage`.
- **User tab** — run `listOrdinaryTabs` in the desktop profile. Match the requested title and origin. If ambiguous, clarify. Call `createWorkspace` with a name, then `moveTabToWorkspace` with `workspaceId` and the listed `tabId`. Use the returned page handle. Re-list after navigation. For manual assignment, users can name a new task or choose an empty one via **Give to Agent**. Find the new task in `listWorkspaces` or use `waitForEvent` with `kind:"page_bound"` and the saved task cursor.
- **Inspect** — If you know the target, use `observe` with `locator` or `name` directly. Otherwise use `brief:true` to see priority controls, `overview.areas` and `overview.alerts`. Select a ref, inspect one `area`, filter by `region`, or follow `nextCursor`. Request details from `overview.expand` only when needed. Use `includeFrames` or `frameControls` for embedded pages.
- **Act** — `observeAndAct` with the same filters and fresh refs, unique `operationId`, `actions`, `observeAfter:"delta"`, `waitMs:3000`. Click visible links. Wait for readiness. Read `outcome.after`, poll pending work with `getOperation`, the same ID and `waitMs` up to 10000. Verify the site before retrying uncertain writes.
- **Pause** — use `credentialRef` for passwords. For personal verification, stop and `handOff` once. On handoff or `credential_required`, use `reattachPage` with `waitMs:30000`. Only temporary verification can auto-resume. Wait for manual return after a user takeover.
- **Keys and files** — use `observeAfter:"full"` for fresh refs between presses, `fill` for plain text. Check `listUploads` before requesting files. Use `prepareUpload` for generated files or task outputs when supported. Wait for `kept` and `outputId` before `readOutput`.
- **Check connection** with `capabilities` and `{"probeBrowser":true}`. If `connection.browser` is `ready`, continue even if `externalCUA` is unverified.
- **Finish** — verify the result, then `finishWorkspace` with `keepPageIds`.

[Keys, frames, screenshots, dialogs and files](references/operations.en.md) · [Recovery and CLI errors](references/recovery.en.md)
