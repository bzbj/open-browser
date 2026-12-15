---
name: open-browser
description: Use open-browser to resume agent tasks, open URLs or operate a user-approved tab through the local CLI or MCP. 使用 open-browser 浏览网页、接收用户授权的标签页或继续 Agent 任务。
---

[简体中文](SKILL.zh-CN.md)

Open Browser manages its own Chromium through a local native CDP service. If open-browser MCP tools are configured, use them directly. Otherwise use the bundled CLI below. Both use the same SDK. Stay on one profile and client identity throughout the task. External CUA and ChatGPT Desktop are optional.

## Start from the current task

1. **Continue an existing page.** Use `listWorkspaces` or `getWorkspace` to recover its IDs. Call `reattachPage` for a fresh observation, including after restart. An approved tab can resume until it is closed or the task ends. Never guess the tab by URL.
2. **Use an ordinary signed-in tab.** Call `createWorkspace` with a clear `name` and leave it empty. Call `eventCursor` with its `workspaceId` and save `nextCursor`. Ask the user to right-click the desired sidebar tab, choose **Give to Agent**, and click the named task once. Call `waitForEvent` with `workspaceId`, `kind:"page_bound"` and `after` set to that cursor. Use the event’s `pageId` with `reattachPage`. Reuse the cursor on timeout. Only call `adoptCurrentTab` if the user chose a backup code.
3. **Open a new page.** Call `open` with a clear task `name` and a specific `url`. Save the workspace and page IDs and call `observe`. Use `openPage` to add a page to an existing task. Parallel agents can supply their own `agentName`.
4. **Resume after a pause.** Reuse sign-in state or a bound credential. On `credential_required`, wait with `reattachPage` and `waitMs:30000` while the user supplies the missing value. For personal verification use `handOff` once and wait the same way. A confirmed return to a quiet result page can resume automatically. A manual takeover needs **Return to agent**. Continue with fresh refs, check receipts and do not replay completed steps.

## Act on the page

For connection problems, call `capabilities` with `{"probeBrowser":true}`. Check `runtime` for `native-cdp` and `connection.browser` for `ready`. If only `externalCUA` is `unverified`, continue locally. Use `methods` and the installed tool schemas to check optional features.

Use this skill’s `scripts/open-browser` on macOS and Linux, or `scripts/open-browser.cmd` on Windows. The launcher discovers the local service and starts the app when needed. For a sequence of calls, reuse an SDK client or run the launcher's `session` command and send one request per line, such as `{"id":1,"method":"listWorkspaces","params":{}}`.

Pass control refs from the latest observation to `observeAndAct` with a unique `operationId`, the `actions`, `observeAfter:"delta"` and `waitMs:3000`. Read the completed receipt's `outcome.after` first because it is the stable post-action result. Use the legacy `delta` only for compatibility. If it is still queued or running, use the same ID with `getOperation` and a bounded `waitMs` of up to 10000. For `outcome_unknown`, verify the result on the site before retrying. Use a workspace-bound `credentialRef` for passwords. Before reporting completion, call `finishWorkspace` and select the result pages in `keepPageIds`.

Use the visible link's `click` action for page navigation so site handlers can cancel or redirect it. For dependent actions, insert a `wait` for the page's actual readiness signal, such as `{"kind":"wait","text":"Ready"}`, before submitting. Verify the resulting confirmation or saved value. A completed action alone does not prove the site saved a change. If verification appears, pause and hand the page to the user without retrying.

Within the user's task, handle ordinary page dialogs with `respondDialog`. Before requesting files, check `listUploads`. For task outputs and generated files, use `prepareUpload` with the intended destination. For downloads, wait for `kept` and `outputId` in `listDownloads`, then use `readOutput`. If the installed service lacks `prepareUpload`, check its capabilities before using the older desktop file flow.

For repeated key presses, use `observeAfter:"full"` with `observeAndAct`. Check the completed receipt’s `observation` for the expected effect and use its refs for the next key. If the observation is missing or its scope changed, observe again before continuing. To replace a regular text field in one step, use `fill` when individual key events are unnecessary.

For a known sequence, use `runWorkflow` with a `press` step followed by an `expect` step for each required page result. A key receipt alone cannot confirm the business outcome.

For a missing workspace, expired grant or CLI wrapper, read the [recovery guide](references/recovery.en.md). For canvases, frames, files and account profiles, read [operations and permissions](references/operations.en.md). Use `--schema` to inspect parameters supported by the installed version.
