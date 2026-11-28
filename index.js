/**
 * Host half of the Reasonix-style reminders: Windows 11 toasts for the moments a
 * turn waits on you, and for the moment it ends.
 *
 * Four occasions, each mirroring one of Reasonix's `notifications.*` switches:
 *
 * | Occasion | Observed seam | Reasonix key |
 * |---|---|---|
 * | The model asks a question | `user-questions/request` | `ask_request` |
 * | Plan mode presents a plan | `user-questions/request` (`plan-review` intent) | — |
 * | An operation waits for approval | `approval/request` | `approval_request` |
 * | A turn finished / failed | `session/event` (`turn/end`) | `turn_done` |
 *
 * Every observer delegates with `next()` on its first line — or, for the
 * post-commit `session/event` feed, reads only — so nothing here answers,
 * delays, or alters a result. A question and an approval share one guard
 * interval: the reminder is held while the request may still settle at once and
 * raised only if nobody answered, so an instantly-handled prompt is silent.
 *
 * Delivery is `notify.ps1` under Windows PowerShell 5.1, spawned by the Host
 * process — which is the application itself, so the child runs with the
 * signed-in user's token and may call the WinRT toast API. The AppUserModelID is
 * the one the Desktop window and shortcut already register, so Windows shows the
 * reminder as "DeepSeek Harness" even while the window is closed.
 *
 * @module dsh-reasonix-notify
 */

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'reasonix-notify'

/** The toast script beside this module. */
const TOAST_SCRIPT = fileURLToPath(new URL('./notify.ps1', import.meta.url))

/** Windows PowerShell 5.1, which projects the WinRT toast types natively. */
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

/** The AppUserModelID the Desktop window and its Start-menu shortcut already use. */
const DEFAULT_APP_ID = 'com.deepseek.dsh'

/** One reminder per kind inside this window, so a refolded request cannot stack toasts. */
const DEDUPE_MS = 60_000

/** Longest body line; Win11 truncates around here anyway. */
const MAX_BODY_CHARS = 160

/** Bound on a sender that never exits, so spawned children cannot accumulate. */
const MAX_CHILD_LIFETIME_MS = 8_000

/** Bound on retained stderr from one failed sender. */
const MAX_ERROR_CHARS = 2_000

/** Copy per language, mirroring Reasonix's own `notifications.*` wording. */
const MESSAGES = {
  zh: {
    question: '模型问了你一个问题',
    plan: '计划已生成，等你确认',
    approval: '有操作在等你批准',
    turnDone: '这一轮结束了',
    turnFailed: '这一轮失败了',
  },
  en: {
    question: 'The model asked you a question',
    plan: 'Your plan is ready for review',
    approval: 'Waiting for your approval',
    turnDone: 'The turn finished',
    turnFailed: 'The turn failed',
  },
}

/** Reported by the plugin when the ask timeout is off: question waits have no bound. */
export const DEFAULTS_ASK_TIMEOUT = 0

/** Row-config defaults; every key is optional and replaced individually. */
const DEFAULTS = {
  enabled: true,
  questions: true,
  planReview: true,
  approvals: true,
  turnDone: true,
  turnFailed: true,
  sound: true,
  activate: true,
  appId: DEFAULT_APP_ID,
  locale: 'auto',
  guardMs: 1_200,
  askTimeoutSeconds: 0,
  sampleOnLoad: false,
  trace: false,
}

const BOOLEAN_KEYS = [
  'enabled', 'questions', 'planReview', 'approvals', 'turnDone', 'turnFailed',
  'sound', 'activate', 'sampleOnLoad', 'trace',
]

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate the row config, keeping the default for every omitted or invalid key.
 * A bundle also carries no schema dependency, so this replaces a `Config`
 * export: an unknown or mistyped key is reported instead of failing the row.
 * @param {unknown} rawConfig - The Loader row's `config`.
 * @returns {{ config: typeof DEFAULTS, warnings: string[] }}
 */
export function resolveConfig(rawConfig) {
  const warnings = []
  const config = { ...DEFAULTS }
  if (rawConfig === undefined || rawConfig === null) return { config, warnings }
  if (!isRecord(rawConfig)) {
    warnings.push('config must be an object; using defaults')
    return { config, warnings }
  }
  for (const key of Object.keys(rawConfig)) {
    if (!(key in DEFAULTS)) warnings.push(`unknown config key "${key}" ignored`)
  }
  for (const key of BOOLEAN_KEYS) {
    const value = rawConfig[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') {
      warnings.push(`config key "${key}" must be a boolean; using ${String(DEFAULTS[key])}`)
      continue
    }
    config[key] = value
  }
  const appId = rawConfig.appId
  if (appId !== undefined) {
    if (typeof appId !== 'string' || appId.trim() === '' || appId.length > 128) {
      warnings.push(`config key "appId" must be a non-empty string of at most 128 characters; using ${JSON.stringify(DEFAULT_APP_ID)}`)
    } else {
      config.appId = appId.trim()
    }
  }
  const locale = rawConfig.locale
  if (locale !== undefined) {
    if (locale === 'auto' || locale === 'zh' || locale === 'en') config.locale = locale
    else warnings.push('config key "locale" must be "auto", "zh", or "en"; using "auto"')
  }
  const guardMs = rawConfig.guardMs
  if (guardMs !== undefined) {
    if (typeof guardMs !== 'number' || !Number.isFinite(guardMs) || guardMs < 0 || guardMs > 60_000) {
      warnings.push(`config key "guardMs" must be a number from 0 through 60000; using ${String(DEFAULTS.guardMs)}`)
    } else {
      config.guardMs = Math.round(guardMs)
    }
  }
  config.askTimeoutSeconds = resolveAskTimeoutSeconds(
    rawConfig.askTimeoutSeconds, warnings, DEFAULTS.askTimeoutSeconds)
  return { config, warnings }
}

/**
 * Pick the reminder language.
 * @param {string} configured - The row's `locale`.
 * @returns {'zh' | 'en'}
 */
export function resolveLocale(configured) {
  if (configured === 'zh' || configured === 'en') return configured
  let locale = ''
  try {
    locale = Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    locale = ''
  }
  return /^zh/i.test(locale) ? 'zh' : 'en'
}

/**
 * Collapse whitespace and cut one line to a character budget.
 * @param {unknown} text
 * @param {number} limit
 * @returns {string}
 */
export function clip(text, limit = MAX_BODY_CHARS) {
  const single = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (single.length <= limit) return single
  return `${single.slice(0, Math.max(1, limit - 1)).trimEnd()}…`
}

/**
 * Format the project label line of a toast. A bare folder name reads like a
 * stray fragment, so it is always introduced by its kind.
 * @param {string | undefined} text - The workspace folder name.
 * @param {'zh' | 'en'} locale
 * @returns {string}
 */
export function formatContext(text, locale) {
  const label = clip(text, 80)
  if (label === '') return ''
  return `${locale === 'zh' ? '项目：' : 'Project: '}${label}`
}

/**
 * The plan's first markdown heading, matching how plan mode titles its card.
 * @param {unknown} plan - Plan markdown.
 * @returns {string | undefined}
 */
export function firstHeading(plan) {
  for (const line of String(plan ?? '').split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (match) return match[1]
  }
  return undefined
}

/**
 * Whether a request is plan mode presenting its plan for review.
 * @param {{ questions?: readonly unknown[] }} request
 * @returns {boolean}
 */
export function isPlanReview(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : []
  return questions.some((question) => {
    const intent = isRecord(question) ? question.intent : undefined
    return isRecord(intent) && intent.kind === 'plan-review'
  })
}

/**
 * Resolve the localized text an approval reason carries, preferring the reader's
 * language and falling back to English. This is the same string the approval
 * panel shows, so an escalation reminder quotes the escalation wording.
 * @param {unknown} displayReason
 * @param {'zh' | 'en'} locale
 * @returns {string | undefined}
 */
function resolveDisplay(displayReason, locale) {
  if (!isRecord(displayReason)) return undefined
  const preferred = displayReason[locale]
  const english = displayReason.en
  const value = typeof preferred === 'string' && preferred.trim() !== ''
    ? preferred
    : typeof english === 'string' && english.trim() !== ''
      ? english
      : undefined
  return value === undefined ? undefined : value
}

/**
 * Build the reminder content for one user-questions request.
 * @param {object} request - The waterfall request.
 * @param {'zh' | 'en'} locale - Reminder language.
 * @param {string | undefined} context - Project label shown under the title.
 * @returns {{ title: string, body: string, context: string, tag: string } | undefined}
 */
export function notificationFor(request, locale, context) {
  const copy = MESSAGES[locale] ?? MESSAGES.en
  const questions = Array.isArray(request?.questions) ? request.questions : []
  const review = questions.find(question => isRecord(question)
    && isRecord(question.intent) && question.intent.kind === 'plan-review')
  if (review !== undefined) {
    const heading = firstHeading(review.detail)
    const label = heading === undefined ? clip(review.question, 96) : clip(heading, 96)
    return {
      title: copy.plan,
      body: label === '' ? 'Plan' : label,
      context: formatContext(context, locale),
      tag: 'dsh-plan',
    }
  }
  const first = questions[0]
  if (!isRecord(first)) return undefined
  const text = clip(first.question)
  if (text === '') return undefined
  const header = typeof first.header === 'string' ? clip(first.header, 24) : ''
  return {
    title: copy.question,
    body: header === '' ? text : `${header}：${clip(text, MAX_BODY_CHARS - 26)}`,
    context: formatContext(context, locale),
    tag: 'dsh-question',
  }
}

/**
 * Wording of the result a skipped question returns, per language.
 *
 * The model must be able to tell a skip from an answer AND from a plain
 * "still waiting", so this states all three: nobody answered within the budget,
 * this is not permission, continue on your own assumptions and name them. The
 * result deliberately keeps DSH's `pending` shape so the question stays
 * answerable in the Web card; only the wording changes, because Reasonix's
 * promise to the model is "you were skipped, go on", not "keep waiting".
 */
export const SKIP_MESSAGES = {
  zh: {
    notice: '等待超时，没有人作答，这个问题已按跳过处理；这不是用户的回答，也不是许可。'
      + '请按你自己的假设继续推进，并在回复里写明你采用了哪些假设。'
      + '用户之后仍可以在会话里补充回答；不要重复提问同一个问题。',
  },
  en: {
    notice: 'The wait expired with no answer, so this question was skipped. This is not an answer and not permission. '
      + 'Continue on your own explicit assumptions and state them in your reply. '
      + 'The user can still answer later in the conversation; do not ask the same question again.',
  },
}

/**
 * Validate the skip-timeout pair: `askTimeoutSeconds` 0 disables it (wait
 * forever), otherwise 10–86400, matching Reasonix's own bounds so a value moves
 * between the two settings without being re-judged.
 * @param {unknown} seconds - The row's `askTimeoutSeconds`.
 * @param {string[]} warnings - Collected diagnostics.
 * @param {number} fallback - Value to keep when the input is unusable.
 * @returns {number}
 */
export function resolveAskTimeoutSeconds(seconds, warnings, fallback) {
  if (seconds === undefined) return fallback
  if (typeof seconds !== 'number' || !Number.isInteger(seconds)
    || (seconds !== 0 && (seconds < 10 || seconds > 86_400))) {
    warnings.push(`config key "askTimeoutSeconds" must be 0 (off) or an integer from 10 through 86400; using ${String(fallback)}`)
    return fallback
  }
  return seconds
}

/** The model-facing tool this plugin may shadow to bound its wait. */
export const ASK_TOOL = 'ask_user_question'

/** The timed schema's per-call override parameter, which is also the projection's timed marker. */
const TIMED_WAIT_PARAMETER = 'timeout'

/**
 * Whether this plugin should replace the agent's `ask_user_question` with one
 * that stops waiting. A configured timeout of 0 keeps the shipped tool: the
 * question then waits as long as it takes, exactly as when this bundle is absent.
 * @param {typeof DEFAULTS} config
 * @returns {boolean}
 */
export function wantsAskTimeout(config) {
  return config.askTimeoutSeconds > 0
}

/**
 * Build the `ask_user_question` definition whose wait this plugin bounds.
 *
 * It is deliberately the shipped timed tool's contract — same question fields,
 * same `timeout` parameter, same answer batch — so the `userQuestions`
 * projection recognizes its calls as timed and the Web card can still be
 * answered after the wait ends. What it does NOT do is treat the elapsed wait as
 * an answer: the model receives the skip notice and continues on its own
 * assumptions, while the question itself stays answerable.
 * @param {any} ctx - Host plugin context, providing `ctx.userQuestions`.
 * @param {typeof DEFAULTS} config
 * @param {'zh' | 'en'} locale
 * @returns {object} a `ToolDefinition`
 */
export function defineAskTool(ctx, config, locale) {
  const skip = SKIP_MESSAGES[locale] ?? SKIP_MESSAGES.en
  const defaultSeconds = config.askTimeoutSeconds
  /**
   * Resolve the question service at call time. The plugin declares no `inject`
   * so its reminders stay active in profiles that compose neither questions nor
   * approvals; a call that needs the service therefore reads it here, and says
   * so plainly when a profile has no answerer at all.
   * @returns {any}
   */
  const questions = () => {
    const service = ctx.get('userQuestions')
    if (service === undefined) {
      throw new Error('no user-questions service is composed in this profile, so a question cannot be asked')
    }
    return service
  }
  return {
    name: ASK_TOOL,
    description: `Ask the user a concise question when a decision is theirs to make. `
      + `Nobody answering within ${String(defaultSeconds)} seconds skips the question: `
      + 'you are told it timed out, you continue on your own assumptions, and you state them. '
      + 'An answer item with empty selected and no custom means the user skipped that question: '
      + 'continue without it, do not ask it again, and do not treat the skip as permission.',
    parameters: {
      // Raw JSON Schema, because the registry projects this object straight to
      // the model (`projectToolSchema`) rather than compiling a DSL: a bundle
      // carries no dependency on the packages that provide `defineTool`.
      type: 'object',
      additionalProperties: false,
      properties: {
        questions: {
          type: 'array',
          description: 'Questions to ask the user.',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              id: { type: 'string', description: 'Stable id for this question; echoed in the answer.' },
              question: { type: 'string', description: 'The specific question to ask the user.' },
              header: {
                type: 'string',
                description: 'Optional short heading for the question, such as "Confirm" or "Choose Mode".',
              },
              options: {
                type: 'array',
                description: 'Optional choices to show the user. If you recommend one, put it first and append "(Recommended)" to that label.',
                items: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    label: { type: 'string', description: 'Short user-facing option label.' },
                    description: { type: 'string', description: 'One sentence explaining the tradeoff or impact.' },
                  },
                  required: ['label'],
                },
              },
              multi_select: {
                type: 'boolean',
                description: 'Whether the user may select more than one option. Defaults to false.',
              },
            },
            required: ['id', 'question'],
          },
        },
        // Presence of this parameter is also what the `userQuestions` projection
        // reads out of the logged request header to recognize a timed call.
        [TIMED_WAIT_PARAMETER]: {
          type: 'integer',
          description: `Wait seconds for the whole batch (default ${String(defaultSeconds)}); `
            + 'omit unless the user names a duration. Use -1 when an answer is required before proceeding.',
        },
      },
      required: ['questions'],
    },
    output: {
      schema: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              pending: {
                type: 'boolean', enum: [true],
                description: 'True when the wait ended without an answer. The question was skipped for your purposes; it remains answerable for the user.',
              },
              callId: { type: 'string', description: 'Tool call whose question was skipped.' },
              message: { type: 'string', description: 'What the skip means and how to continue.' },
            },
            // JSON Schema puts requiredness on the object, never on a field.
            required: ['pending', 'callId', 'message'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              answers: {
                type: 'array',
                description: 'Submitted answer batch with one item per question. A skipped question has empty selected and no custom.',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string' },
                    selected: { type: 'array', items: { type: 'string' } },
                    custom: { type: 'string' },
                  },
                  required: ['id', 'selected'],
                },
              },
            },
            required: ['answers'],
          },
        ],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const requested = args?.[TIMED_WAIT_PARAMETER]
      const seconds = requested === undefined ? defaultSeconds : requested
      if (seconds === -1) {
        // The model asked for an indefinite wait: the shipped behavior, unchanged.
        return answerResult(await questions().ask({
          ...requestOf(args, exec),
          wait: { callId: exec.callId },
        }))
      }
      if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 2_147_483) {
        throw new Error('timeout must be -1 or a positive integer number of seconds')
      }
      const result = await questions().askTimed(
        { ...requestOf(args, exec), agent: exec.agent },
        exec.callId,
        seconds * 1000,
      )
      if (!('pending' in result)) return answerResult(result)
      // The wait ended with nobody answering: tell the model it was skipped, so
      // it continues on its own assumptions instead of waiting or re-asking.
      return { pending: true, callId: String(exec.callId), message: skip.notice }
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Ask user',
      kind: 'other',
      content: (Array.isArray(args?.questions) ? args.questions : []).map(question => ({
        type: 'text',
        text: typeof question?.question === 'string' ? question.question : '',
      })),
    }),
  }
}

/**
 * Translate model arguments into the service request, dropping the tool-only fields.
 * @param {any} args
 * @param {{ agent?: any, signal: AbortSignal }} exec
 * @returns {object}
 */
function requestOf(args, exec) {
  const questions = Array.isArray(args?.questions) ? args.questions : []
  return {
    questions: questions.map(question => ({
      id: String(question?.id ?? ''),
      question: String(question?.question ?? ''),
      ...question?.header === undefined ? {} : { header: question.header },
      ...question?.options === undefined
        ? {}
        : {
          options: question.options.map(option => ({
            label: String(option?.label ?? ''),
            ...option?.description === undefined ? {} : { description: option.description },
          })),
        },
      ...question?.multi_select === undefined ? {} : { multiSelect: question.multi_select },
    })),
    ...exec.agent === undefined ? {} : { agent: exec.agent },
    signal: exec.signal,
  }
}

/**
 * Copy the service-owned answer batch into the model-facing result.
 * @param {{ answers: readonly any[] }} result
 * @returns {object}
 */
function answerResult(result) {
  return {
    answers: result.answers.map(answer => ({
      id: answer.id,
      selected: [...answer.selected],
      ...answer.custom === undefined ? {} : { custom: answer.custom },
    })),
  }
}

/**
 * Build the reminder content for one approval request.
 *
 * The body is the request's own localized explanation, so an escalation prompt
 * reads exactly as the approval panel does ("允许本次操作使用 danger-full-access
 * 权限…"). Only the tool name is added, because the explanation is what tells the
 * user *why* the decision is theirs.
 * @param {{ toolName?: string, reason?: string, displayReason?: unknown }} request
 * @param {'zh' | 'en'} locale
 * @param {string | undefined} context
 * @returns {{ title: string, body: string, context: string, tag: string } | undefined}
 */
export function approvalNotificationFor(request, locale, context) {
  const copy = MESSAGES[locale] ?? MESSAGES.en
  const reason = resolveDisplay(request?.displayReason, locale) ?? request?.reason
  const tool = typeof request?.toolName === 'string' ? clip(request.toolName, 40) : ''
  const detail = clip(reason, MAX_BODY_CHARS - (tool === '' ? 0 : tool.length + 3))
  if (tool === '' && detail === '') return undefined
  const body = tool === '' ? detail : detail === '' ? tool : `${tool}：${detail}`
  return {
    title: copy.approval,
    body,
    context: formatContext(context, locale),
    tag: 'dsh-approval',
  }
}

/**
 * Build the reminder content for one finished turn.
 *
 * Reasonix reported a finished turn and a failed one with the same two-line
 * shape and fired on the turn's own done event: failure when it carried an
 * error, success otherwise. A turn the user cancelled, interrupted, or a fork
 * superseded is not news — the user caused it — so it reports nothing.
 * @param {{ kind: string, error?: { message?: string } }} reason - The `turn/end` reason.
 * @param {'zh' | 'en'} locale
 * @param {string | undefined} context
 * @returns {{ kind: 'done' | 'failed', title: string, body: string, context: string, tag: string } | undefined}
 */
export function turnNotificationFor(reason, locale, context) {
  const copy = MESSAGES[locale] ?? MESSAGES.en
  const kind = typeof reason?.kind === 'string' ? reason.kind : ''
  const common = { context: formatContext(context, locale), tag: 'dsh-turn' }
  if (kind === 'completed') {
    return { kind: 'done', title: copy.turnDone, body: '', ...common }
  }
  if (kind === 'error') {
    return { kind: 'failed', title: copy.turnFailed, body: clip(reason?.error?.message, MAX_BODY_CHARS), ...common }
  }
  return undefined
}

/**
 * Base64-encode one parameter so arbitrary text survives the Windows command
 * line intact.
 * @param {string} text
 * @returns {string}
 */
function encode(text) {
  return Buffer.from(text, 'utf8').toString('base64')
}

/**
 * @param {any} ctx - Host plugin context.
 * @param {'info' | 'warn'} level
 * @param {string} message
 */
function log(ctx, level, message) {
  try {
    ctx.logger?.[level]?.(`dsh-reasonix-notify: ${message}`)
  } catch {
    // Diagnostics must never disturb the request being observed.
  }
}

/**
 * Append one trace line for a run whose behavior must be inspected after the
 * fact; the Host's own logger output is not reachable from the Desktop window.
 * @param {boolean} enabled - The row's `trace`.
 * @param {string} line
 */
function trace(enabled, line) {
  if (!enabled) return
  try {
    const directory = join(tmpdir(), 'dsh-reasonix-notify')
    mkdirSync(directory, { recursive: true })
    appendFileSync(join(directory, 'trace.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    // A trace that cannot be written must not affect the reminder.
  }
}

/**
 * Hand one reminder to the toast sender.
 * @param {typeof DEFAULTS} config
 * @param {{ title: string, body: string, context: string, tag: string }} notification
 * @param {(level: 'info' | 'warn', message: string) => void} report
 */
export function sendToast(config, notification, report) {
  trace(config.trace, `spawn tag=${notification.tag} appId=${config.appId}`)
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-File', TOAST_SCRIPT,
    '-AppId', encode(config.appId),
    '-Title', encode(notification.title),
    '-Body', encode(notification.body),
    '-Context', encode(notification.context),
    '-Tag', encode(notification.tag),
  ]
  if (!config.sound) args.push('-Silent')
  if (config.activate) args.push('-Protocol', '-Launch', encode('dsh://open'))
  let child
  try {
    child = spawn(POWERSHELL, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (error) {
    report('warn', `could not start the toast sender: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  let stderr = ''
  child.stderr?.setEncoding?.('utf8')
  child.stderr?.on?.('data', (chunk) => {
    if (stderr.length >= MAX_ERROR_CHARS) return
    stderr = (stderr + String(chunk)).slice(0, MAX_ERROR_CHARS)
  })
  const lifetime = setTimeout(() => { child.kill?.() }, MAX_CHILD_LIFETIME_MS)
  lifetime.unref?.()
  child.on('error', (error) => {
    clearTimeout(lifetime)
    trace(config.trace, `sender error=${error instanceof Error ? error.message : String(error)}`)
    report('warn', `toast sender failed: ${error instanceof Error ? error.message : String(error)}`)
  })
  child.on('exit', (code) => {
    clearTimeout(lifetime)
    trace(config.trace, `sender exit=${String(code)}${stderr === '' ? '' : ` stderr=${stderr.trim().split('\n').slice(-2).join(' ')}`}`)
    if (code === 0) return
    const detail = stderr.trim().split('\n').slice(-2).join(' ').trim()
    report('warn', `toast sender exited with ${String(code)}${detail === '' ? '' : `: ${detail}`}`)
  })
  child.unref?.()
}

/**
 * Bound every agent's `ask_user_question` wait by the configured timeout.
 *
 * The shipped presets mount `@deepseek-ai/dsh-tool-ask-user` in its blocking
 * mode, so a question waits forever; its `timed` mode exists but is a preset
 * config a user has to edit. This installs the bounded definition per agent
 * through `agent.ctx`, where a scoped registration shadows the preset's global
 * tool for exactly that agent (`ToolsService.view()` layers scoped names over
 * globals). One registration therefore covers every preset, and removing the
 * bundle restores the shipped tool with no preset edit.
 *
 * A zero timeout installs nothing: the question then waits as long as it takes.
 * @param {any} ctx - Host plugin context.
 * @param {typeof DEFAULTS} config
 */
export function installAskTimeout(ctx, config) {
  if (!wantsAskTimeout(config)) return
  const locale = resolveLocale(config.locale)
  /** Agent-scope registrations kept here too, so unloading the plugin lifts them. */
  const registered = new Map()

  ctx.effect(() => () => {
    for (const [id, dispose] of registered) {
      try { dispose() } catch { /* the agent's own teardown may already own it */ }
      registered.delete(id)
    }
    trace(config.trace, 'ask-timeout uninstalled')
  }, 'reasonix-notify: ask timeout registrations')

  ctx.effect(() => ctx.on('agent/created', ({ agent }) => {
    // A subagent cannot ask anyway (`DELEGATED_CALLER`); skip the cost.
    if (agent?.session?.header?.origin === 'subagent') return
    const id = String(agent.id)
    if (registered.has(id)) return
    const definition = defineAskTool(ctx, config, locale)
    try {
      // Owned by `agent.ctx` so the agent's disposal removes it, and recorded
      // here so a plugin unload removes it too.
      registered.set(id, agent.ctx.tools.register(definition))
      trace(config.trace, `ask-timeout installed seconds=${String(config.askTimeoutSeconds)} agents=${String(registered.size)}`)
    } catch (error) {
      log(ctx, 'warn', `could not bound ask_user_question for one agent: ${error instanceof Error ? error.message : String(error)}`)
    }
  }, { global: true }), 'reasonix-notify: ask timeout listener')
}

/**
 * Watch one pending request and raise its reminder only after it has stayed
 * unanswered past the guard interval.
 *
 * This never returns the request's promise and never awaits it: the caller
 * hands back `next()`'s own promise unchanged on the same tick, so the reminder
 * cannot add latency to a question or an approval. The watch is unawaited and
 * settles on its own.
 * @param {any} config
 * @param {Promise<unknown>} pending - The delegated request outcome.
 * @param {() => void} raise
 * @param {(line: string) => void} traceLine
 */
function observe(config, pending, raise, traceLine) {
  if (config.guardMs <= 0) {
    raise()
    return
  }
  // A listener ahead of us may return a non-promise; `Promise.resolve` keeps the
  // guard total, and the wait itself never rejects: a settled request is simply
  // not unattended.
  const settled = Promise.resolve(pending).then(() => 'settled', () => 'settled')
  let hold
  void Promise.race([
    settled,
    new Promise((resolve) => {
      hold = setTimeout(() => { resolve('waiting') }, config.guardMs)
      hold.unref?.()
    }),
  ]).then((outcome) => {
    clearTimeout(hold)
    traceLine(`guard outcome=${String(outcome)}`)
    if (outcome === 'waiting') raise()
  }, () => {})
}

/**
 * The plugin body: validate the row, bound question waits, then observe each
 * reminder occasion.
 *
 * Two independent capabilities share one settings row, because the user thinks
 * of them as one preference: how long a question may hold a turn, and how they
 * hear about a question that is waiting. The timeout works on every platform —
 * it changes agent behavior, not desktop behavior — while reminders need Windows.
 * @param {any} ctx - Host plugin context.
 * @param {unknown} rawConfig - The Loader row's `config`.
 */
export function apply(ctx, rawConfig) {
  const { config, warnings } = resolveConfig(rawConfig)
  for (const warning of warnings) log(ctx, 'warn', warning)
  if (!config.enabled) return

  installAskTimeout(ctx, config)

  if (process.platform !== 'win32') {
    log(ctx, 'info', 'reminders need Windows; the toast sender is not used')
    return
  }

  const locale = resolveLocale(config.locale)
  const report = (level, message) => log(ctx, level, message)
  const traceLine = (line) => trace(config.trace, line)
  const recent = new Map()
  let disposed = false

  ctx.effect(() => () => {
    disposed = true
    for (const pending of recent.values()) clearTimeout(pending)
    recent.clear()
  }, 'reasonix-notify: reminders')

  /**
   * Read the project folder shown under the title, and tell whether this session
   * belongs to a subagent — a child owns no window of its own, so its prompts and
   * turns are the parent's story, not a separate reminder.
   * @param {any} session
   * @returns {{ context: string | undefined, delegated: boolean }}
   */
  const sessionFacts = (session) => {
    try {
      const directory = session === undefined || session === null
        ? undefined
        : ctx.get('workingDirectory')?.get(session)
      return {
        context: typeof directory === 'string' && directory !== '' ? basename(directory) : undefined,
        delegated: session?.header?.origin === 'subagent',
      }
    } catch {
      return { context: undefined, delegated: false }
    }
  }

  /**
   * Send one notification.
   *
   * `dedupe` suppresses a repeat of the same kind within {@link DEDUPE_MS}. A
   * pending request needs it: two answerers, a reopened panel, or a late
   * re-delivery can reach the waterfall twice for one question. A committed
   * `turn/end` is one-shot, so a fast second turn must not be swallowed.
   * @param {{ title: string, body: string, context: string, tag: string } | undefined} notification
   * @param {boolean} dedupe
   */
  const emit = (notification, dedupe = true) => {
    if (disposed || notification === undefined) {
      if (disposed) traceLine('emit skipped disposed')
      else traceLine('raise skipped no content')
      return
    }
    if (dedupe && recent.has(notification.tag)) {
      traceLine(`raise skipped dedupe tag=${notification.tag}`)
      return
    }
    const timer = setTimeout(() => { recent.delete(notification.tag) }, DEDUPE_MS)
    timer.unref?.()
    recent.set(notification.tag, timer)
    traceLine(`raise tag=${notification.tag} title=${notification.title} body=${notification.body}`)
    sendToast(config, notification, report)
  }

  // ── the model asks a question, or plan mode presents a plan ─────────────────
  // Registered `prepend` because a waterfall stops at its first claim: the
  // shipped Web answerer claims these requests, and an observer placed after it
  // would never run at all. Running first is safe here precisely because the
  // listener hands back `next()`'s own promise untouched — the reminder watches
  // a copy, so it can neither answer nor delay anything.
  ctx.effect(() => ctx.on('user-questions/request', (request, next) => {
    const answer = next()
    const review = isPlanReview(request)
    traceLine(`question request kind=${review ? 'plan-review' : 'question'} n=${String(request?.questions?.length ?? 0)}`)
    if (disposed) return answer
    observe(config, answer, () => {
      if (review ? !config.planReview : !config.questions) {
        traceLine(`raise skipped disabled kind=${review ? 'plan' : 'question'}`)
        return
      }
      const { context, delegated } = sessionFacts(request?.agent?.session)
      if (delegated) {
        traceLine('raise skipped subagent')
        return
      }
      emit(notificationFor(request, locale, context))
    }, traceLine)
    return answer
  }, { global: true, prepend: true }), 'reasonix-notify: question reminders')

  // ── an operation waits for approval ─────────────────────────────────────────
  // Prepend for the same reason: the Web approval answerer claims the request,
  // so an observer behind it would see nothing.
  ctx.effect(() => ctx.on('approval/request', (request, next) => {
    // Delegate first, exactly as above: an approval outcome is never ours.
    const approval = next()
    traceLine(`approval request tool=${String(request?.toolName ?? '')}`)
    if (disposed) return approval
    observe(config, approval, () => {
      if (!config.approvals) {
        traceLine('raise skipped disabled kind=approval')
        return
      }
      const { context, delegated } = sessionFacts(request?.agent?.session)
      if (delegated) {
        traceLine('raise skipped subagent')
        return
      }
      emit(approvalNotificationFor(request, locale, context))
    }, traceLine)
    return approval
  }, { global: true, prepend: true }), 'reasonix-notify: approval reminders')

  // ── a turn finished or failed ───────────────────────────────────────────────
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (disposed) return
    if (event?.type !== 'turn/end') return
    const reason = event.data?.reason
    traceLine(`turn/end kind=${String(reason?.kind ?? '')}`)
    const { context, delegated } = sessionFacts(session)
    if (delegated) {
      traceLine('raise skipped subagent')
      return
    }
    const notification = turnNotificationFor(reason, locale, context)
    // A completed turn and a failed one have separate switches, so the decision
    // waits until the reason is classified; an aborted turn yields neither.
    if (notification === undefined) {
      traceLine('raise skipped turn kind')
      return
    }
    if (notification.kind === 'done' ? !config.turnDone : !config.turnFailed) {
      traceLine(`raise skipped disabled kind=turn-${notification.kind}`)
      return
    }
    // A turn end is a one-shot committed fact, so consecutive turns are each
    // reported; only a pending request needs the repeat suppression.
    emit(notification, false)
  }, { global: true }), 'reasonix-notify: turn reminders')

  if (config.sampleOnLoad) {
    emit(notificationFor({
      questions: [{ id: 'sample', question: '通知通道已接通：提问、计划审批与结束提醒都会这样通知你。' }],
    }, locale, undefined))
  }
}
