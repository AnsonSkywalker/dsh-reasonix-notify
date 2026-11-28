// Local checks for dsh-reasonix-notify's four reminder occasions.
// Run with: node tests/run.mjs [--send]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  approvalNotificationFor, clip, firstHeading, formatContext, isPlanReview, notificationFor,
  resolveConfig, resolveLocale, turnNotificationFor,
} from '../index.js'

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures++
    console.log(`FAIL ${name}\n     ${error.message}`)
  }
}

check('defaults fill in for an absent config', () => {
  const { config, warnings } = resolveConfig(undefined)
  assert.equal(warnings.length, 0)
  assert.equal(config.enabled, true)
  assert.equal(config.appId, 'com.deepseek.dsh')
  assert.equal(config.guardMs, 1200)
  assert.equal(config.approvals, true)
  assert.equal(config.turnDone, true)
  assert.equal(config.turnFailed, true)
})

check('a mistyped key keeps its default and warns', () => {
  const { config, warnings } = resolveConfig({ sound: 'yes', guardMs: -1, nope: 1 })
  assert.equal(config.sound, true)
  assert.equal(config.guardMs, 1200)
  assert.equal(warnings.length, 3)
})

check('explicit values win, including the new switches', () => {
  const { config } = resolveConfig({
    questions: false, planReview: false, approvals: false, turnDone: false, turnFailed: false,
    locale: 'en', guardMs: 50,
  })
  assert.equal(config.questions, false)
  assert.equal(config.planReview, false)
  assert.equal(config.approvals, false)
  assert.equal(config.turnDone, false)
  assert.equal(config.turnFailed, false)
  assert.equal(config.locale, 'en')
  assert.equal(config.guardMs, 50)
})

check('locale resolution honors auto', () => {
  assert.equal(resolveLocale('zh'), 'zh')
  assert.equal(resolveLocale('en'), 'en')
  assert.ok(['zh', 'en'].includes(resolveLocale('auto')))
})

check('clip collapses whitespace and cuts with an ellipsis', () => {
  assert.equal(clip('  a \n b  '), 'a b')
  assert.equal(clip('abcdef', 4), 'abc…')
})

check('firstHeading reads the first markdown heading', () => {
  assert.equal(firstHeading('intro\n## Fix the parser\nmore'), 'Fix the parser')
  assert.equal(firstHeading('no heading'), undefined)
})

check('a plan review is recognized by its intent', () => {
  assert.equal(isPlanReview({ questions: [{ intent: { kind: 'plan-review' } }] }), true)
  assert.equal(isPlanReview({ questions: [{ id: 'q', question: 'x' }] }), false)
})

check('a plan review notification carries the plan heading', () => {
  const notification = notificationFor({
    questions: [{ id: 'plan-review', question: 'Approve this plan?', detail: '# Ship the notifier\n\nbody', intent: { kind: 'plan-review' } }],
  }, 'zh', 'sample-project')
  assert.equal(notification.title, '计划已生成，等你确认')
  assert.equal(notification.body, 'Ship the notifier')
  assert.equal(notification.context, '项目：sample-project')
  assert.equal(notification.tag, 'dsh-plan')
})

check('a question notification prefers the header', () => {
  const notification = notificationFor({
    questions: [{ id: 'q', question: 'Which database?', header: 'Choose', options: [] }],
  }, 'en', undefined)
  assert.equal(notification.title, 'The model asked you a question')
  assert.equal(notification.body, 'Choose：Which database?')
  assert.equal(notification.context, '')
})

check('a question without text yields no notification', () => {
  assert.equal(notificationFor({ questions: [{ id: 'q', question: '   ' }] }, 'en'), undefined)
  assert.equal(notificationFor({ questions: [] }, 'en'), undefined)
})

// ── approvals: the escalation prompt is the case that matters ────────────────
check('an escalation approval quotes the panel wording in the reader language', () => {
  const notification = approvalNotificationFor({
    toolName: 'pwsh',
    reason: 'sandbox escalation',
    displayReason: {
      en: 'Allow this operation to use danger-full-access?',
      zh: '允许本次操作使用 danger-full-access 权限？',
    },
  }, 'zh', 'sample-project')
  assert.equal(notification.title, '有操作在等你批准')
  assert.equal(notification.body, 'pwsh：允许本次操作使用 danger-full-access 权限？')
  assert.equal(notification.context, '项目：sample-project')
  assert.equal(notification.tag, 'dsh-approval')
})

check('a displayReason falls back to English, then to the audit reason', () => {
  const onlyEnglish = approvalNotificationFor({
    toolName: 'pwsh', displayReason: { en: 'Allow this operation?' },
  }, 'zh')
  assert.equal(onlyEnglish.body, 'pwsh：Allow this operation?')
  const auditOnly = approvalNotificationFor({ toolName: 'pwsh', reason: 'needs elevation' }, 'en')
  assert.equal(auditOnly.body, 'pwsh：needs elevation')
})

check('an approval without tool or reason yields no notification', () => {
  assert.equal(approvalNotificationFor({}, 'en'), undefined)
  assert.equal(approvalNotificationFor({ toolName: '   ' }, 'en'), undefined)
})

// ── finished turns ──────────────────────────────────────────────────────────
check('a completed turn reports its own title and no body', () => {
  const notification = turnNotificationFor({ kind: 'completed' }, 'zh', 'sample-project')
  assert.equal(notification.kind, 'done')
  assert.equal(notification.title, '这一轮结束了')
  assert.equal(notification.body, '')
  assert.equal(notification.context, '项目：sample-project')
})

check('a failed turn carries the model-facing error', () => {
  const notification = turnNotificationFor({
    kind: 'error', error: { message: 'provider returned 503' },
  }, 'en', undefined)
  assert.equal(notification.kind, 'failed')
  assert.equal(notification.title, 'The turn failed')
  assert.equal(notification.body, 'provider returned 503')
})

check('a user-caused turn end reports nothing', () => {
  for (const kind of ['aborted', 'interrupted', 'forked']) {
    assert.equal(turnNotificationFor({ kind }, 'en'), undefined, kind)
  }
})

check('the project line is labelled and stays empty without a folder', () => {
  assert.equal(formatContext('sample-project', 'zh'), '项目：sample-project')
  assert.equal(formatContext('sample-project', 'en'), 'Project: sample-project')
  assert.equal(formatContext(undefined, 'zh'), '')
  assert.equal(formatContext('   ', 'en'), '')
})

if (process.argv.includes('--send')) {
  const script = fileURLToPath(new URL('../notify.ps1', import.meta.url))
  console.log(`--- sending one toast through ${script}`)
  const encoded = text => Buffer.from(text, 'utf8').toString('base64')
  const child = spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-AppId', encoded('com.deepseek.dsh'),
    '-Title', encoded('有操作在等你批准'),
    '-Body', encoded('pwsh：允许本次操作使用 danger-full-access 权限？—— 引号 "测试" & <标签>'),
    '-Context', encoded('sample-project'),
    '-Tag', encoded('dsh-approval'),
    '-Protocol', '-Launch', encoded('dsh://open'),
  ], { windowsHide: true })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  const code = await new Promise(resolve => child.on('exit', resolve))
  console.log(`sender exit=${code}${stderr === '' ? '' : `\n${stderr}`}`)
  if (code !== 0) failures++
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
