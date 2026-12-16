---
name: open-browser
description: 通过本机 MCP 或 CLI 操作 Chromium，打开网页、接收授权标签或继续任务。
---

[English](SKILL.md)

本机通过原生 CDP 控制 Chromium，无需外部 CUA。优先复用 MCP，或运行 `scripts/open-browser session`（Windows 用 `scripts/open-browser.cmd session`）。每行一个请求，如 `{"id":1,"method":"listWorkspaces","params":{}}`。保持同一份浏览器资料和调用身份。用 `--schema` 或 `capabilities` 核对支持的方法。

- **继续已有页面**。用 `listWorkspaces` 或 `getWorkspace` 找回原工作区和页面 ID，再 `reattachPage`。不要按网址猜测页面身份。
- **新开页面**。用任务 `name` 和 `url` 调用 `open`，保存两个 ID，再 `observe`。已有任务加页用 `openPage`。
- **使用普通标签**。在桌面资料中调用 `listOrdinaryTabs`，按用户指定的标题和来源匹配。匹配不唯一时先确认目标。用 `createWorkspace` 建立命名空工作区，传 `workspaceId` 和列出的 `tabId` 调用 `moveTabToWorkspace`，使用返回的页面句柄。页面导航后重新列出。手动交接可右键「交给 Agent」，输入名称新建任务或选择已有空任务。用 `listWorkspaces` 找新任务，或用已保存的任务游标和 `kind:"page_bound"` 调用 `waitForEvent`。
- **观察**。已知目标直接用 `observe` 加 `locator` 或 `name`。探索时用 `brief:true` 查看优先控件、`overview.areas` 和 `overview.alerts`。选引用、用 `area` 展开命名区域、按 `region` 选区或用 `nextCursor` 翻页。按需选择 `overview.expand` 中的细节。嵌入页用 `includeFrames` 或 `frameControls`。
- **操作**。用相同筛选条件、最新引用、唯一 `operationId`、`actions`、`observeAfter:"delta"` 和 `waitMs:3000` 调用 `observeAndAct`。点击可见链接，等页面就绪。优先读 `outcome.after`，未完成时用原操作号查 `getOperation`（`waitMs` 最多 10000）。结果不明先查站点再决定是否重试。
- **暂停**。密码用 `credentialRef`。本人验证时暂停并 `handOff` 一次。交接或 `credential_required` 时用 `reattachPage` 加 `waitMs:30000` 等待。临时验证成功且用户停止操作后可自动恢复。用户主动接管时等用户交回。
- **按键与文件**。连续按键用 `observeAfter:"full"` 获取新引用，普通文本用 `fill`。先查 `listUploads`，若服务支持，任务输出和生成文件用 `prepareUpload`。下载等到 `kept` 和 `outputId` 再 `readOutput`。
- **检查连接**。用 `capabilities` 加 `{"probeBrowser":true}`。若 `connection.browser` 为 `ready`，即使 `externalCUA` 未验证也可继续。
- **结束**。核对实际结果后用 `finishWorkspace` 和 `keepPageIds` 交付页面。

[按键、框架、截图、对话框与文件](references/operations.md) · [恢复与 CLI 错误](references/recovery.md)

<!-- source-sha256: ed68a5304afd5ce9d6ba7cc82b56f0685948f6c24f84c5c45b9517398915ebec -->
