# 恢复页面与读取错误

| 返回 | 下一步 |
| --- | --- |
| `mode:agent` 且 `pages:[]` | 查看 `pageAvailability`。首次绑定时等待 `page_bound`，已关闭的页需要重新选择。 |
| `sync_pending` | 用原工作区和页面调用 `reattachPage` 重试同步。 |
| `workspace_not_found` | 核对 profile 和调用方，用原工作区 ID 调用 `getRecoverySummary`。读取 `closeReason`、页面处置和动作回执。历史记录没有可用绑定时，按 `nextAction:request_tab_selection` 请用户重新选页。旧记录可能返回 `unknown`。 |
| `service_shutdown` | 已授权标签页默认随重启恢复。用原浏览器资料重启时，服务尝试恢复上次会话，将任务重新关联到原标签页。用原工作区和页面 ID 调用 `reattachPage`，核对回执后再继续。关闭标签页或结束任务会解除绑定。人工接管、无法确认原页身份或提交结果待核实时，按恢复摘要处理。不要重放结果未确认的操作。 |
| `page_not_found`、`origin_denied` | 核对用户实际选中的标签和站点。恢复时按用户选择绑定，同一地址可能有多个标签。 |
| `stale_document`、`stale_control`、`stale_ref` | 对原页重新观察，核对控件再提交。 |
| `outcome_unknown`、请求超时 | 保留原 operationId，查询动作回执，核对站点结果后再决定是否重试。 |
| `RESPONSE_LOST` | 请求已发出，服务可能已执行。创建任务后用 `listWorkspaces` 核对名称和页面。有 operationId 时用 `getOperation` 核对回执。 |
| `target_obscured` | 查看回执的 obstruction 和观察中的前景弹窗，核对后再处理遮挡。 |
| `human_verification_required` | 停止重试。若 `open` 或 `openPage` 没有返回新句柄，用 `listWorkspaces` 找到原搜索任务，核对 `activity.needsHumanVerification`。用 `handOff` 将原任务交给用户完成验证。等原标签离开 Google 验证页并由用户交回后，用原句柄调用 `reattachPage` 核对结果。 |

宿主进程关闭会结束当前 Chromium 上下文。恢复标签会得到新文档，旧控件引用和一次性视觉帧随之失效。备用授权流程由用户点击「生成备用授权码」，然后调用 `adoptCurrentTab` 兑换，一次有效，期限两分钟。

## CLI 错误

连续调用使用 `session`，每行 stdout 按请求 id 返回 `{id,result}` 或 `{id,error}`。单次脚本调用可用 `--json <方法>`，统一从 stdout 读取 `{result}` 或 `{error}` 并检查退出码。兼容旧版时，单次 CLI 成功时在 stdout 返回结果，失败时以非零状态退出，并在 stderr 返回错误。下面的 Python 函数接收 Skill 启动器的绝对路径，保留错误码和原始启动错误。

```python
import json
import subprocess

def call(launcher, method, params):
    proc = subprocess.run([launcher, method], input=json.dumps(params),
                          text=True, capture_output=True)
    if proc.returncode == 0:
        return json.loads(proc.stdout)
    try:
        detail = json.loads(proc.stderr)["error"]
    except (ValueError, KeyError, TypeError):
        detail = {"code": "CLI_EXIT", "message": proc.stderr.strip()}
    raise RuntimeError(proc.returncode, detail)
```

<!-- source-sha256: fb053990cc12f21f190fd56c3c6bc0ce2d045a5ffeb9a8448af5485881a9c538 -->
