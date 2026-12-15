---
name: open-browser
description: 通过本机 MCP 或 CLI 操作 Chromium，打开网页、接收授权标签或继续任务。
---

[English](SKILL.md)

本机通过原生 CDP 控制 Chromium，无需外部 CUA。优先复用 MCP，或运行 `scripts/open-browser session`（Windows 用 `scripts/open-browser.cmd session`）。每行一个请求，如 `{"id":1,"method":"listWorkspaces","params":{}}`。保持同一份浏览器资料和调用身份。用 `--schema` 或 `capabilities` 核对支持的方法。

- **继续已有页面**。用 `listWorkspaces` 或 `getWorkspace` 找回原工作区和页面 ID，再 `reattachPage`。不要按网址猜测页面身份。
- **新开页面**。用任务 `name` 和 `url` 调用 `open`，保存两个 ID，再 `observe`。已有任务加页用 `openPage`。
- **接收用户标签**。用明确名称 `createWorkspace`，保存 `eventCursor.nextCursor`。请用户右键左侧目标标签，选择「交给 Agent」并点选任务。用 `workspaceId`、`kind:"page_bound"` 和该游标作为 `after` 调用 `waitForEvent`，超时复用游标。用事件里的 `pageId` 重新连接。
- **操作**。用最新引用、唯一 `operationId`、`actions`、`observeAfter:"delta"` 和 `waitMs:3000` 调用 `observeAndAct`。点击可见链接，等页面就绪。优先读 `outcome.after`，未完成时用原操作号查 `getOperation`（`waitMs` 最多 10000）。结果不明先查站点再决定是否重试。
- **暂停**。密码用 `credentialRef`。本人验证时暂停并 `handOff` 一次。交接或 `credential_required` 时用 `reattachPage` 加 `waitMs:30000` 等待。临时验证成功且用户停止操作后可自动恢复。用户主动接管时等用户交回。
- **按键与文件**。连续按键用 `observeAfter:"full"` 获取新引用，普通文本用 `fill`。先查 `listUploads`，若服务支持，任务输出和生成文件用 `prepareUpload`。下载等到 `kept` 和 `outputId` 再 `readOutput`。
- **检查连接**。用 `capabilities` 加 `{"probeBrowser":true}`。若 `connection.browser` 为 `ready`，即使 `externalCUA` 未验证也可继续。
- **结束**。核对实际结果后用 `finishWorkspace` 和 `keepPageIds` 交付页面。

[按键、框架、截图、对话框与文件](references/operations.md) · [恢复与 CLI 错误](references/recovery.md)

<!-- source-sha256: e20e662d707bf76b319de229af548c9809b1a5343b579ce80153a945087d9702 -->
