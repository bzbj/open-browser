---
name: open-browser
description: 使用 open-browser 的本机 CLI 或 MCP 打开网页、接收用户授权的标签页、验证登录或继续 Agent 任务。
---

[English](SKILL.md)

open-browser 用自研的原生 CDP 驱动控制自带的开源 Chromium。已配置 open-browser MCP 时可直接调用工具，否则用下方的 Skill 启动器。两者共用 SDK，任务期间保持同一份浏览器资料和调用方身份。只用 open-browser 时无需外部 CUA 或 ChatGPT 桌面端。

## 从当前任务开始

1. **继续已有页面。** 用 `listWorkspaces` 或 `getWorkspace` 找回原工作区和页面 ID，再用 `reattachPage` 获取新观察。已授权标签页默认随重启恢复，关闭页面或结束任务会解除关联。不要按网址猜测页面身份。
2. **接收已登录的普通标签页。** 用 `createWorkspace` 创建有明确 `name` 的空工作区。用 `workspaceId` 调用 `eventCursor`，保存 `nextCursor`。请用户右键左侧目标标签，选择「交给 Agent」，直接点选对应任务。用 `waitForEvent` 传入 `workspaceId`、`kind:"page_bound"` 和该游标作为 `after`。用事件里的 `pageId` 调用 `reattachPage`，等待超时可沿用游标。仅在用户选择备用授权码时调用 `adoptCurrentTab`。
3. **新开页面。** 用 `open` 传明确的任务 `name` 和 `url`，保存返回的工作区与页面 ID，再 `observe`。在已有任务中增加页面用 `openPage`。并行 Agent 可以传各自的 `agentName`。
4. **中断后继续。** 优先复用登录态和已绑定的凭据。遇到 `credential_required` 时用原句柄调用 `reattachPage` 并传 `waitMs:30000`，等待补齐凭据。本人验证时调用一次 `handOff` 后同样等待。验证成功且用户未操作结果页时可自动恢复。用户主动接管时等用户点击「交回 Agent」。使用返回的新引用，核对回执后继续未完成步骤。

## 执行动作

连接异常时调用 `capabilities` 并传 `{"probeBrowser":true}`。查看 `runtime` 是否为 `native-cdp`、`connection.browser` 是否为 `ready`。若本机浏览器就绪，`externalCUA` 为 `unverified` 不影响本机操作。可选功能以 `methods` 和当前工具参数为准。

macOS 和 Linux 使用本 Skill 的 `scripts/open-browser`，Windows 使用 `scripts/open-browser.cmd`。首次调用会探测本机服务并按需启动应用。连续任务优先复用 SDK 客户端或运行启动器的 `session` 命令，每行发送 `{"id":1,"method":"…","params":{…}}`。

用最新观察的控件 ref 调用 `observeAndAct`，传唯一 `operationId`、`actions`、`observeAfter:"delta"` 和 `waitMs:3000`。完成时先读取回执的 `outcome.after`，它是稳定的操作后结果。旧版 `delta` 仅用于兼容。回执仍为 queued 或 running 时，用同一个操作号调用 `getOperation` 并传 `waitMs`（最多 10000 毫秒）。`outcome_unknown` 先核对站点结果。密码使用工作区绑定的 `credentialRef`。任务完成前调用 `finishWorkspace`，通过 `keepPageIds` 指定交付页面。

在网页中导航时点击可见链接，让网站处理取消或跳转。若提交依赖前一步的结果，先用 `wait` 等待页面实际出现的就绪提示，例如 `{"kind":"wait","text":"准备就绪"}`。提交后核对成功提示或保存的值。动作完成不代表网站已保存。遇到身份验证时暂停并交给用户，避免重试。

在用户指定的任务范围内，用 `respondDialog` 处理普通网页对话框。需要文件时先查 `listUploads`。任务输出和生成的文件可用 `prepareUpload` 指定目标站点。下载后等 `listDownloads` 返回 `kept` 和 `outputId`，再用 `readOutput` 读取。若已安装的服务没有 `prepareUpload`，先核对能力清单，再按旧版本的桌面文件流程操作。

连续按键时，给 `observeAndAct` 传入 `observeAfter:"full"`。从完成回执的 `observation` 核对页面效果，再用其中的 ref 发送下一键。若缺少观察结果或观察范围变化，先重新观察。仅需替换普通文本框内容且无需逐键触发事件时，用一次 `fill` 完成。

已知操作顺序时，可以用 `runWorkflow` 串联 `press` 和 `expect`，逐步检查预期的页面变化。按键回执本身无法确认业务结果。

找不到工作区、授权失效或需要封装 CLI 时，参阅[页面恢复与错误处理](references/recovery.md)。画布、跨框架、上传下载及多账号操作见[操作与授权](references/operations.md)。用 `--schema` 查看本机版本支持的参数。

<!-- source-sha256: 425b4e5972764790cee2f66acd59e165ef46ab51c4c9fc692dca51c3830653d3 -->
