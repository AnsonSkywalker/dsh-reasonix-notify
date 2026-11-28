// End-to-end check of the plugin body with a stub Cordis context: each of the
// three observed seams is dispatched through the listener the plugin actually
// registered, so a spawned toast proves the module's own code path.
import { apply } from '../index.js'

const warnings = []
const listeners = new Map()
const ctx = {
  logger: {
    info: (message) => console.log(`INFO ${message}`),
    warn: (message) => { warnings.push(String(message)); console.log(`WARN ${message}`) },
  },
  effect: callback => callback(),
  on: (event, handler) => {
    listeners.set(event, handler)
    return () => { listeners.delete(event) }
  },
  get: () => undefined,
}

apply(ctx, { locale: 'zh', guardMs: 150, trace: true })

for (const event of ['user-questions/request', 'approval/request', 'session/event']) {
  if (!listeners.has(event)) throw new Error(`the plugin registered no ${event} listener`)
}

// 1. A question nobody answers: the reminder must fire after the guard.
let settleQuestion
const question = new Promise((resolve) => { settleQuestion = resolve })
const answered = listeners.get('user-questions/request')(
  { questions: [{ id: 'probe', header: '端到端验证', question: '这条通知来自插件自己的提问监听器。' }] },
  () => question,
)
setTimeout(() => { settleQuestion({ answers: [] }) }, 300)
console.log(`question listener returned a promise synchronously: ${typeof answered?.then === 'function'}`)
await answered
await new Promise(resolve => setTimeout(resolve, 2_500))

// 2. An approval nobody answers: the escalation wording must reach the toast.
let settleApproval
const approval = new Promise((resolve) => { settleApproval = resolve })
const decided = listeners.get('approval/request')(
  {
    toolName: 'pwsh',
    displayReason: { en: 'Allow this operation to use danger-full-access?', zh: '允许本次操作使用 danger-full-access 权限？' },
  },
  () => approval,
)
setTimeout(() => { settleApproval('allowed-once') }, 300)
await decided
await new Promise(resolve => setTimeout(resolve, 2_500))

// 3. A finished turn: the observer reads the committed event and never touches it.
listeners.get('session/event')({ header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
await new Promise(resolve => setTimeout(resolve, 2_500))

console.log(warnings.length === 0 ? '\nno sender warnings' : `\nwarnings: ${warnings.length}`)
