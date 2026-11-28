// Checks for the ask-timeout setting: its validation, and the tool definition
// the plugin installs per agent. Run with: node tests/ask-timeout.mjs
import assert from 'node:assert/strict'
import { DEFAULTS_ASK_TIMEOUT, defineAskTool, resolveAskTimeoutSeconds, SKIP_MESSAGES, wantsAskTimeout } from '../index.js'

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures++
    console.log(`FAIL ${name}\n     ${error.message}`)
  }
}

await check('the default is off, which keeps the shipped tool', () => {
  assert.equal(DEFAULTS_ASK_TIMEOUT, 0)
})

await check('0 is accepted as "off"', () => {
  const warnings = []
  assert.equal(resolveAskTimeoutSeconds(0, warnings, 300), 0)
  assert.equal(warnings.length, 0)
})

await check('an in-range value is kept', () => {
  const warnings = []
  assert.equal(resolveAskTimeoutSeconds(300, warnings, 0), 300)
  assert.equal(resolveAskTimeoutSeconds(10, warnings, 0), 10)
  assert.equal(resolveAskTimeoutSeconds(86_400, warnings, 0), 86_400)
  assert.equal(warnings.length, 0)
})

await check('out-of-range and malformed values fall back and warn', () => {
  for (const bad of [1, 9, 86_401, -5, 1.5, '300', null, true]) {
    const warnings = []
    assert.equal(resolveAskTimeoutSeconds(bad, warnings, 300), 300, String(bad))
    assert.equal(warnings.length, 1, String(bad))
  }
})

await check('an omitted value keeps the fallback without a warning', () => {
  const warnings = []
  assert.equal(resolveAskTimeoutSeconds(undefined, warnings, 300), 300)
  assert.equal(warnings.length, 0)
})

await check('a zero timeout means the plugin installs nothing', () => {
  assert.equal(wantsAskTimeout({ askTimeoutSeconds: 0 }), false)
  assert.equal(wantsAskTimeout({ askTimeoutSeconds: 300 }), true)
})

// ── the installed tool definition ───────────────────────────────────────────
// A fresh double per call keeps one check from observing another's request.
function double(timedResult) {
  const calls = []
  const service = {
    ask: async (request) => {
      calls.push({ kind: 'ask', request })
      return { answers: request.questions.map(q => ({ id: q.id, selected: ['Allowed'] })) }
    },
    askTimed: async (request, callId, timeoutMs) => {
      calls.push({ kind: 'askTimed', request, callId, timeoutMs })
      return timedResult === undefined ? { pending: true, callId } : timedResult
    },
  }
  // The plugin resolves the service through `ctx.get`, exactly as it does live.
  const ctx = { get: name => name === 'userQuestions' ? service : undefined }
  const config = { askTimeoutSeconds: 300, trace: false }
  const run = (args) => defineAskTool(ctx, config, 'zh')
    .execute(args, { agent: { id: 'a1' }, callId: 'call-1', signal: new AbortController().signal })
  return { calls, run, ctx }
}

await check('the tool is named ask_user_question and declares the timed marker', () => {
  const tool = defineAskTool({ get: () => undefined }, { askTimeoutSeconds: 300, trace: false }, 'zh')
  assert.equal(tool.name, 'ask_user_question')
  assert.ok('timeout' in tool.parameters.properties, 'the timed marker must be present')
  assert.ok(tool.parameters.properties.timeout.description.includes('300'))
  assert.deepEqual(tool.parameters.required, ['questions'])
})

await check('a profile without a question service fails loudly instead of silently', async () => {
  const tool = defineAskTool({ get: () => undefined }, { askTimeoutSeconds: 300, trace: false }, 'zh')
  await assert.rejects(
    () => tool.execute({ questions: [{ id: 'q', question: 'x' }] }, {
      agent: { id: 'a1' }, callId: 'c1', signal: new AbortController().signal,
    }),
    /no user-questions service is composed/,
  )
})

await check('a configured timeout bounds the wait and keys the card by call id', async () => {
  const { calls, run } = double()
  await run({ questions: [{ id: 'q', question: 'Proceed?' }] })
  assert.equal(calls[0].kind, 'askTimed')
  assert.equal(calls[0].timeoutMs, 300_000)
  assert.equal(calls[0].callId, 'call-1')
  assert.equal(calls[0].request.questions[0].id, 'q')
})

await check('a skipped wait returns the pending shape with the skip notice', async () => {
  const { run } = double()
  const value = await run({ questions: [{ id: 'q', question: 'Proceed?' }] })
  assert.equal(value.pending, true)
  assert.equal(value.callId, 'call-1')
  assert.equal(value.message, SKIP_MESSAGES.zh.notice)
  assert.ok(value.message.includes('不是许可'))
  assert.ok(value.message.includes('假设'))
})

await check('an in-time answer is returned as the shipped answer batch', async () => {
  const { run } = double({ answers: [{ id: 'q', selected: ['Allowed'] }] })
  const value = await run({ questions: [{ id: 'q', question: 'Proceed?', options: [{ label: 'Allowed' }] }] })
  assert.deepEqual(value, { answers: [{ id: 'q', selected: ['Allowed'] }] })
})

await check('a per-call timeout overrides the configured default', async () => {
  const { calls, run } = double()
  await run({ questions: [{ id: 'q', question: 'Proceed?' }], timeout: 45 })
  assert.equal(calls[0].timeoutMs, 45_000)
})

await check('-1 asks indefinitely through the blocking seam', async () => {
  const { calls, run } = double()
  const value = await run({ questions: [{ id: 'q', question: 'Proceed?' }], timeout: -1 })
  assert.equal(calls[0].kind, 'ask')
  assert.deepEqual(calls[0].request.wait, { callId: 'call-1' })
  assert.deepEqual(value, { answers: [{ id: 'q', selected: ['Allowed'] }] })
})

await check('model arguments map to the service vocabulary', async () => {
  const { calls, run } = double()
  await run({
    questions: [{
      id: 'q', question: 'Pick', header: 'Choose', multi_select: true,
      options: [{ label: 'A', description: 'first' }],
    }],
  })
  assert.deepEqual(calls[0].request.questions, [{
    id: 'q', question: 'Pick', header: 'Choose', multiSelect: true,
    options: [{ label: 'A', description: 'first' }],
  }])
})

await check('an invalid per-call timeout is rejected before asking', async () => {
  const { calls, run } = double()
  await assert.rejects(() => run({ questions: [{ id: 'q', question: 'x' }], timeout: 0 }), /timeout must be -1/)
  await assert.rejects(() => run({ questions: [{ id: 'q', question: 'x' }], timeout: 1.5 }), /timeout must be -1/)
  assert.equal(calls.length, 0)
})

await check('an English skip notice says the same three things', () => {
  const notice = SKIP_MESSAGES.en.notice
  assert.ok(notice.includes('not an answer'))
  assert.ok(notice.includes('assumptions'))
  assert.ok(notice.includes('do not ask the same question again'))
})

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
