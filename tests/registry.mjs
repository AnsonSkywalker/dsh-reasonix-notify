// Validates the ask-timeout tool against the REAL tools registry, using the
// packages shipped with the installed DSH. This is the check that matters: the
// registry rejects an unsupported schema, and scoped shadowing is what lets one
// per-agent registration cover every agent preset.
//
// Run through the Desktop Electron in Node mode (see .tools/run-electron.ps1).
import { pathToFileURL } from 'node:url'
import { dirname } from 'node:path'

// `DSH_INSTALL_DIR` is the dsh package itself; its parent is the @deepseek-ai
// scope directory that holds every shipped package.
const anchor = dirname(process.env.DSH_INSTALL_DIR)
const load = async (name) => import(pathToFileURL(`${anchor}/${name}/lib/index.js`).href)

let failures = 0
function report(ok, label) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failures++
}

const { Context } = await load('cordis')
const toolsPkg = await load('dsh-tools')
const { createScope } = await load('dsh-scope')
const { defineAskTool } = await import(pathToFileURL(process.argv[2]).href)

const ctx = new Context()

// ToolsService injects `systemPrompt` and registers a tool-description provider.
const sections = []
ctx.provide('systemPrompt', {
  tools: (provider) => { sections.push(provider); return () => {} },
  section: () => () => {},
  context: () => () => {},
  getSectionOrder: () => 0,
  getContextOrder: () => 0,
})
const tools = new toolsPkg.ToolsService(ctx)

// The tool a shipped preset mounts globally, for every agent.
const shipped = {
  name: 'ask_user_question',
  description: 'shipped blocking tool',
  parameters: { type: 'object', properties: {}, additionalProperties: true },
  output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
  execute: async () => ({}),
}
tools.register(shipped)

// Build one agent exactly as the loop does: `agent.ctx` carries the agent as its
// scope tag, which is both the registration layer key and the lookup key.
const agent = { id: 'agent-1' }
agent.ctx = createScope(ctx, agent).ctx
const other = { id: 'agent-2' }
other.ctx = createScope(ctx, other).ctx

const service = { ask: async () => ({ answers: [] }), askTimed: async () => ({ pending: true, callId: 'c1' }) }
const pluginCtx = { get: (name) => (name === 'userQuestions' ? service : undefined) }
const definition = defineAskTool(pluginCtx, { askTimeoutSeconds: 300, trace: false }, 'zh')

// Registering at all proves the registry accepted the raw schema.
const dispose = agent.ctx.tools.register(definition)
report(true, 'the registry accepted the bounded definition')

report(tools.get('ask_user_question', agent) === definition, 'the agent scope sees the bounded tool')
report(tools.get('ask_user_question') === shipped, 'the global view still sees the shipped tool')
report(tools.get('ask_user_question', other) === shipped, 'a different agent still sees the shipped tool')

const projected = tools.schemas(agent).find(schema => schema.name === 'ask_user_question')
report(projected?.parameters?.properties?.timeout !== undefined,
  'the projected schema declares the timed marker')

report(tools.definitions(agent).length === tools.definitions().length,
  'shadowing replaces the tool instead of adding one')
report(tools.definitions(agent).filter(d => d.name === 'ask_user_question').length === 1,
  'exactly one ask_user_question is visible to the agent')

dispose()
report(tools.get('ask_user_question', agent) === shipped, 'disposal restores the shipped tool')

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
