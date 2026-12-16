---
name: open-browser
description: 通过本机 MCP 或 CLI 操作 Chromium，打开网页、接收授权标签或继续任务。
---

[English](SKILL.md)

复用本机 MCP 或运行 `scripts/open-browser session` 逐行发送 JSON。直接调用 `open`、`observe`、`act`。其他方法走 `workspace`、`page`、`files`、`activity`，CLI 会话示例 `{"id":1,"method":"workspace","params":{"method":"getWorkspace"}}`。传 method 和 `describe:true` 只查参数。

- **继续已有页面**。用 `getWorkspace` 找回 ID，`reattachPage` 继续。普通页先 `listOrdinaryTabs`，确认唯一目标后 `moveTabToWorkspace`。用 `open` 加 url，传 name 新建任务或传 workspaceId 在已有任务开页。保留返回的 ID。
- **观察**。已知目标直接用 locator 或 name。探索用 `brief:true`，按 area、expand 或 nextCursor 深入。
- **操作**。用最新引用和唯一 operationId。用 `act` 加 `observeBefore:true` 保留筛选条件，加 `observeAfter:"delta"`、`waitMs:3000`。用 `activity` 的 `getOperation` 查进度和失败诊断，重试前先核对结果。
- **交接**。密码用 credentialRef。本人验证时 `handOff` 一次，人工接管后等待交回。
- 文件到 kept 后用 outputId 读取。核实任务结果后 `finishWorkspace`。

[CLI、标签、按键和文件](references/operations.md) · [恢复](references/recovery.md)

<!-- source-sha256: d52306dd224b3556ea119865e64c8c70e81d7aeb89d7761cbc1e7449ff99bd12 -->
