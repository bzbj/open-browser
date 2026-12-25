---
name: open-browser
description: Operate local Chromium via MCP or CLI. 打开网页、接收授权标签或继续任务。
---

[简体中文](SKILL.zh-CN.md)

Use MCP or `scripts/open-browser session` (JSON lines). Call `open`, `observe`, `act` directly. Groups take `{method,params}` or `{method,describe:true}`.

After an unexpected exit, reopen the same profile. Check workspace → getWorkspace first, then reattachPage and observe each recovered tab. Keep human-controlled tabs with the user. For a different URL in an agent-created tab, call open with url and the latest workspaceId, pageId, documentId and controlGeneration. Only open another tab when necessary. Check operations and downloads before retrying. Never replay a submission solely because the browser restarted.

1. **Continue an existing page** via workspace → getWorkspace, reattachPage. For a unique ordinary tab use listOrdinaryTabs → createWorkspace → moveTabToWorkspace. Otherwise open a requested URL with name or workspaceId.
2. **Observe** by locator/name or explore with brief:true. Check foreground, expand an area or use cursor. Use only returned handles and refs.
3. **Act** with workspaceId, pageId, documentId, controlGeneration, unique operationId, actions, waitMs:3000 and observeAfter:"delta". For advanced syntax send only `{"describe":"wait"}`, "spatial", "workflow" or "all" to act.
4. **Verify** the result. For queued, running or lost replies use activity → getOperation before retrying. Check files → listDownloads for kept + outputId. Finish via workspace → finishWorkspace.

Use credentialRef for passwords. Hand off once for personal verification. On takeover await manual return.

[Examples, tabs, keys and files](references/operations.en.md) · [Recovery](references/recovery.en.md)

For data, send observe the page handle and `extract:{"mode":"table"}` (also list, article, form). Use scope:"background" behind dialogs. Combine data.next with the original mode, scope and index to resume. For one-off batches use act workflow version 2. Check pages and stopReason, then promptly call files → exportDataset.
