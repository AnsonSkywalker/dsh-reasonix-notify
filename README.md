# dsh-reasonix-notify

Two things for the moments a DeepSeek Harness turn waits on you: a Windows 11
notification, and a bound on how long a question may hold the turn.

Recreated from Reasonix, whose settings and behavior this follows.

## Install

Clone the repository, then install its directory as a bundle:

```
plugin_manager install_bundle <path-to-this-directory>
```

That links the package into the active profile; the Host picks up the row on the
next restart. To remove it, disable or remove the bundle in **Plugins**. The
package resolves entirely from the DSH installation, so it declares no
dependencies of its own.

The timeout half works on every platform; the reminders need Windows.

## Question timeout

Off by default (`askTimeoutSeconds: 0`): a question waits as long as it takes,
exactly as when this bundle is absent.

When set, a question that goes unanswered for that long is **skipped**:

- the model is told nobody answered, that this is **not** an answer and **not**
  permission, and that it should continue on its own assumptions and state them;
- the model is told not to re-ask the same question;
- the question **stays answerable** for you in the Web card, so a late reply is
  still delivered as a `user-question-reply` message;
- the turn does not end and nothing is cancelled — the work simply continues.

This mirrors Reasonix's `ask_timeout_seconds` (same `0`-or-10–86400 rule, same
default of 300 once enabled), including its promise to the model that a skip is
a skip rather than an answer.

### How it reaches every preset

The shipped presets mount `@deepseek-ai/dsh-tool-ask-user` in its blocking mode,
so a question waits forever; its `timed` mode is a preset config a user must edit.
Rather than rewrite a preset, the plugin registers a bounded `ask_user_question`
through **`agent.ctx`** in an `agent/created` listener. A scoped registration
shadows the preset's global tool for exactly that agent, so:

- one row governs every agent preset, including ones installed later;
- the question's `timeout` parameter is present, which is also what the
  `userQuestions` projection reads to treat the call as timed and keep it
  answerable after the wait;
- removing the bundle restores the shipped tool with no preset edit.

The registration is owned by `agent.ctx` (removed when the agent dies) and
recorded by the plugin (removed when the plugin unloads). Subagents are skipped:
they cannot ask (`DELEGATED_CALLER`).

A question whose model-side `timeout: -1` is given still waits indefinitely —
that is the model saying the answer is required before proceeding.

## Reminders

| Occasion | Observed seam | Config switch | Notification |
|---|---|---|---|
| The model asks a question | `user-questions/request` | `questions` | 模型问了你一个问题 / the header and question text |
| Plan mode presents a plan | `user-questions/request`, `intent.kind === 'plan-review'` | `planReview` | 计划已生成，等你确认 / the plan's `#` heading |
| An operation waits for approval | `approval/request` | `approvals` | 有操作在等你批准 / the panel's own wording, e.g. 允许本次操作使用 danger-full-access 权限？ |
| A turn finished | `session/event` → `turn/end`, `kind: 'completed'` | `turnDone` | 这一轮结束了 |
| A turn failed | `session/event` → `turn/end`, `kind: 'error'` | `turnFailed` | 这一轮失败了 / the model-facing error |

The second line under the title names the project folder (the session's working
directory), introduced by `项目：` in Chinese or `Project: ` in English, and
each kind is a separate toast tag, so a repeated reminder replaces the previous
one of that kind instead of stacking.

A turn the user cancelled or a fork superseded is not reported: the user caused
it, so it carries no news.

## Guard interval

A question and an approval share one rule. The reminder is held while the
request may still settle at once, and raised only if it is still unanswered
after `guardMs` (default 1200 ms). A prompt you answer immediately is silent,
and a reminder never appears for a request that already settled. The wait runs
on a copy of the request promise; the caller's promise is returned on the same
tick, so this costs no latency.

`guardMs: 0` notifies immediately.

## Configuration

The bundle's patch inserts one Host row; edit the same keys in the profile's
`cordis.patch.yml` to tune it. Every key is optional.

```yaml
- id: reasonix-notify
  name: dsh-reasonix-notify
  config:
    askTimeoutSeconds: 300   # 0 = wait forever; else 10–86400 seconds
    questions: true          # remind on ask_user_question
    planReview: true         # remind on a plan awaiting review
    approvals: true          # remind on a pending approval (incl. sandbox escalation)
    turnDone: true           # remind when a turn finishes
    turnFailed: true         # remind when a turn fails
    enabled: true            # false unmounts both capabilities
    sound: true              # include the default Windows notification sound
    activate: true           # clicking the toast opens dsh://open (focuses the window)
    guardMs: 1200            # hold a reminder while the request may settle at once
    locale: auto             # auto | zh | en
    appId: com.deepseek.dsh  # the AppUserModelID the Desktop shortcut registers
    sampleOnLoad: false      # raise one test reminder at plugin activation
    trace: false             # append decisions to %TEMP%\dsh-reasonix-notify\trace.log
```

`askTimeoutSeconds` takes effect for sessions created after the change; an
already-running agent keeps the tool definition it started with.

## How the toast is sent

`notify.ps1` runs under Windows PowerShell 5.1 — Windows PowerShell projects the
WinRT toast types directly, PowerShell 7 needs extra interop for them. The Host
spawns it, and the Host process is the application itself, so the child inherits
the signed-in user's token and may use the WinRT API. (The notable failed
alternative is `ToastNotificationManager` from a foreign token-restricted
process, which Windows refuses with `0x80073D54` while no package identity
exists.) Every text parameter travels base64-encoded, so quotes, spaces, and CJK
characters cannot disturb the command line. A sender that hangs is killed after
8 seconds, and a failure is logged once as a plugin warning.

The AppUserModelID is read from the Desktop shortcut's `System.AppUserModel.ID`.
If a future Desktop release changes it, set `appId` in the row.

## Tests

```
node tests/run.mjs           # reminder copy and config
node tests/ask-timeout.mjs   # timeout rule and the tool definition
```

`node tests/run.mjs --send` also raises one real toast, which needs Windows.
`tests/registry.mjs` checks the tool against the real registry and therefore has
to run inside the installed DSH runtime (it resolves packages from
`$DSH_INSTALL_DIR`); it is not part of the plain-Node suites.

## Limitations

- **One answerer is required for a skip to be observable** — asking still needs
  a composed question service; without one the tool fails loudly rather than
  waiting invisibly.
- **No history** — nothing is persisted or shown in the page; the toast is the
  whole reminder surface.
- **Approval reminders cover the seam, not every refusal** — `ctx.approval`
  fires when an operation asks; a call refused without asking (the `never`
  policy, or an unattended refusal) never reaches it and so notifies nothing.
- **The wait is not resumable across a reload** — like any in-flight tool call,
  a question that was waiting when the plugin reloaded is re-bound to the new
  definition on the agent's next creation.
