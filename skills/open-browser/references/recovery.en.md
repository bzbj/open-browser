# Recover a page or read a CLI error

If an existing task only needs a public page for reading and the user already provided its URL, use `open` with that URL when recovery fails. Check receipts first. Never reconstruct a private tab, reopen a deliberately closed task, or replay a submission.

| Result | Next step |
| --- | --- |
| `mode:agent` with `pages:[]` | Inspect `pageAvailability`. Wait for `page_bound` on first assignment. Select the page again if it closed. |
| `sync_pending` | Retry `reattachPage` with the original workspace and page IDs. |
| `workspace_not_found` | Check the profile and calling client, then call `getRecoverySummary` with the original workspace ID. Read `closeReason`, the page dispositions and operation receipts. When the original tab or its unsaved state is essential and `nextAction` is `request_tab_selection`, request that specific tab once. Older records may report `unknown`. |
| `service_shutdown` | Assigned tabs resume by default. Restarting with the same profile can restore the last browser session and reconnect the task to the original tab. Use `reattachPage` with the original IDs and check receipts before continuing. Closing the tab or ending the task removes the binding. If the user took over, identity cannot be confirmed or a submission needs review, follow the recovery summary. Never replay an unconfirmed action. |
| `page_not_found`, `origin_denied` | Check page identity and the allowed origin first. In a regular task, use `grantOrigin` for a recorded block within scope. Do not guess which private tab belongs to this task. |
| `stale_observation` during a read | Discard the old refs and cursor. Check that the same tab is still assigned to the agent. Call `observe` again on that handle and verify the destination and expected controls before acting. |
| `cdp_error` during initial observation | Check the original tab and control mode. If the page is still loading, wait briefly and retry only the read. If it keeps failing, report the error. Do not open a duplicate or repeat a submission. |
| Export clicked but no file yet | Check `getOperation` and the site's export history. Poll `listDownloads` in the initiating workspace for a bounded interval. Match the page and new download, then verify the kept output with `readOutput`. If still missing, report the unconfirmed result without clicking again. |
| `stale_document`, `stale_control`, `stale_ref` | Observe the original page again and use the current target. |
| `outcome_unknown`, timeout | Keep the operation ID. Check its receipt and the site’s result before deciding to retry. |
| `RESPONSE_LOST` | The service may already have processed the request. After creating a workspace, verify its name and page with `getWorkspace`. Query `getOperation` when you have an operation ID. |
| `target_obscured` | Inspect `obstruction` in the receipt and the foreground dialog in the latest observation before clearing the obstruction. |
| `human_verification_required` | Stop retries. If `open` returned no new handle, find the original search task with `getWorkspace` and check `activity.needsHumanVerification`. Use `handOff` on that task. Wait with `reattachPage` and `waitMs:30000` on the original handle. Check the result after automatic or manual return. |

Closing the host ends the current Chromium context. A restored tab has a new document and needs fresh control refs and visual frames. For manual authorization, the user can click **Generate backup authorization code**. Redeem it once with `adoptCurrentTab` within two minutes.

## CLI errors

With `session`, read one `{id,result}` or `{id,error}` per line on stdout. With `--json <method>`, read `{result}` or `{error}` from stdout and check the exit status. The default single-call interface prints success to stdout and an error to stderr with a nonzero status. This wrapper accepts the absolute skill launcher path and preserves the original error code and launcher diagnostics.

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
