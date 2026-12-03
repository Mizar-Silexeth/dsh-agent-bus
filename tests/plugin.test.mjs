import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

function createAgent(id, cwd, title = id) {
  const calls = []
  return {
    id,
    title,
    status: 'idle',
    session: { header: { id, cwd } },
    calls,
    followup(message) { calls.push({ method: 'followup', message }) },
    steer(message) { calls.push({ method: 'steer', message }) },
    inject(message) { calls.push({ method: 'inject', message }) },
  }
}

function mockContext({ agents = [], records = [], resolveAgent } = {}) {
  const commands = new Map()
  const tools = new Map()
  const sections = []
  const contexts = []
  const warnings = []
  const titleSnapshotCalls = []
  const inspectCalls = []
  const registry = new Map(agents.map(agent => [agent.id, agent]))
  const ctx = {
    logger: { warn: message => warnings.push(message) },
    systemPrompt: {
      getSectionOrder: () => 600,
      getContextOrder: () => 115,
      section(definition) {
        sections.push(definition)
        return () => {}
      },
      context(definition) {
        contexts.push(definition)
        return () => {}
      },
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => commands.delete(definition.name)
      },
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    workingDirectory: {
      get: session => session.header.cwd,
    },
    sessionQuery: {
      async listSessions() {
        return records.map(record => ({
          header: record.header,
          live: registry.has(record.header.id),
          persisted: true,
        }))
      },
      async inspectSession(id, read) {
        inspectCalls.push(id)
        const record = records.find(row => row.header.id === id)
        if (record === undefined) throw new Error(`missing session: ${id}`)
        return read({ header: { ...record.header, cwd: record.effectiveCwd ?? record.header.cwd } })
      },
      async readTitleSnapshots(ids) {
        titleSnapshotCalls.push([...ids])
        return ids.map(id => {
          const record = records.find(row => row.header.id === id)
          return {
            sessionId: id,
            status: 'fulfilled',
            value: { session: record.header, title: record.title === undefined ? undefined : { title: record.title } },
          }
        })
      },
      async readTitle(id) {
        const record = records.find(row => row.header.id === id)
        return record?.title === undefined ? undefined : { title: record.title }
      },
    },
    agents: {
      get: id => registry.get(id),
    },
    sessionController: {
      async list() {
        return {
          items: records.map(record => ({
            sessionId: record.header.id,
            cwd: record.header.cwd,
            origin: record.header.origin,
            parentSessionId: record.header.parentSession,
            agentAvailable: registry.has(record.header.id),
            running: false,
            blank: false,
            updatedAt: 0,
            projections: {
              kind: 'cached',
              asOfSeq: 0,
              values: { title: record.title ?? null },
            },
          })),
        }
      },
      async resolveAgent(id) {
        if (resolveAgent !== undefined) return resolveAgent(id)
        return registry.has(id) ? { agent: registry.get(id) } : { error: { code: 'session/not-found' } }
      },
    },
    commandDefinitions: commands,
    toolDefinitions: tools,
    sections,
    contexts,
    warnings,
    titleSnapshotCalls,
    inspectCalls,
  }
  return ctx
}

function record(agent, extra = {}) {
  return {
    header: {
      id: agent.id,
      cwd: agent.session.header.cwd,
      origin: extra.origin,
      parentSession: extra.parentSession,
    },
    effectiveCwd: extra.effectiveCwd,
    title: agent.title,
  }
}

async function setup(t, config = {}, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-plugin-'))
  const stateFile = path.join(root, 'state.json')
  const ctx = mockContext(options)
  const dispose = await apply(ctx, { stateFile, ...config })
  t.after(async () => {
    await dispose()
    await rm(root, { recursive: true, force: true })
  })
  return { ctx, stateFile, dispose, root }
}

const signal = () => new AbortController().signal

test('Notice command publishes expiring global context without waking any Agent', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx, stateFile } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })

  const result = await ctx.commandDefinitions.get('notice').handler({ rawInput: '30m traffic is limited', agent: sender, signal: signal() })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /expires/)
  assert.match(ctx.contexts.find(context => context.name === 'agent-bus:notices').text(), /traffic is limited/)
  assert.match(ctx.contexts.find(context => context.name === 'agent-bus:notices').text(), /short-term notices, not new tasks/)
  assert.equal(sender.calls.length, 0)
  assert.equal(target.calls.length, 0)
  assert.match(await readFile(stateFile, 'utf8'), /traffic is limited/)

  const missingTtl = await ctx.commandDefinitions.get('notice').handler({ rawInput: 'traffic is limited', agent: sender, signal: signal() })
  assert.equal(missingTtl.kind, 'error')
  assert.match(missingTtl.text, /duration/)
})

test('Policy command is explicit, persistent, and does not wake Agents', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const first = await setup(t, {}, { agents: [sender], records: [record(sender)] })
  const result = await first.ctx.commandDefinitions.get('policy').handler({ rawInput: 'Keep downloads minimal.', agent: sender, signal: signal() })
  assert.equal(result.kind, 'success')
  assert.match(first.ctx.sections.find(section => section.name === 'agent-bus:policy').text(), /Keep downloads minimal/)
  assert.equal(sender.calls.length, 0)
  await first.dispose()

  const second = await setup(t, {}, { agents: [sender], records: [record(sender)] })
  // Reuse the same state file to simulate restart persistence.
  await second.dispose()
  const thirdContext = mockContext({ agents: [sender], records: [record(sender)] })
  const thirdDispose = await apply(thirdContext, { stateFile: first.stateFile })
  t.after(() => thirdDispose())
  assert.match(thirdContext.sections.find(section => section.name === 'agent-bus:policy').text(), /Keep downloads minimal/)
})

test('Relay lists independent Sessions and delivers queue messages with agent identity', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })

  const listed = await ctx.toolDefinitions.get('relay_sessions').execute({}, { agent: sender, signal: signal() })
  assert.deepEqual(listed.sessions.map(row => row.id), ['session-b'])
  assert.equal(listed.sessions[0].title, 'Beta')
  assert.equal(ctx.toolDefinitions.get('relay_sessions').timeoutMs, 30_000)
  assert.deepEqual(ctx.titleSnapshotCalls, [])
  assert.deepEqual(ctx.inspectCalls, [])

  const receipt = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b',
    message: 'Please review the patch.',
    delivery: 'queue',
  }, { agent: sender, signal: signal(), callId: 'call-1' })
  assert.equal(receipt.accepted, true)
  assert.equal(receipt.auditPersisted, true)
  assert.equal(target.calls.length, 1)
  assert.equal(target.calls[0].method, 'followup')
  assert.deepEqual(target.calls[0].message.source, {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'session-a',
  })
  assert.match(target.calls[0].message.content[0].text, /Please review the patch/)
})

test('Relay inject does not wake or steer the target', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b',
    message: 'Background context.',
    delivery: 'inject',
  }, { agent: sender, signal: signal(), callId: 'call-inject' })
  assert.equal(target.calls.length, 1)
  assert.equal(target.calls[0].method, 'inject')
})

test('Relay rejects self-target and duplicate call ids are idempotent', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  await assert.rejects(
    ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-a', message: 'x' }, { agent: sender, signal: signal(), callId: 'self' }),
    /different Session/,
  )
  const args = { target_session_id: 'session-b', message: 'Once only.' }
  const first = await ctx.toolDefinitions.get('relay_message').execute(args, { agent: sender, signal: signal(), callId: 'same-call' })
  const second = await ctx.toolDefinitions.get('relay_message').execute(args, { agent: sender, signal: signal(), callId: 'same-call' })
  assert.equal(first.messageId, second.messageId)
  assert.equal(target.calls.length, 1)
})

test('Relay resumes a cold target through sessionController', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  let resumed = 0
  const { ctx } = await setup(t, {}, {
    agents: [sender],
    records: [record(sender), record(target)],
    resolveAgent: id => {
      if (id !== 'session-b') return { error: { code: 'session/not-found' } }
      resumed += 1
      return { agent: target }
    },
  })
  await ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-b', message: 'Resume and review.' }, { agent: sender, signal: signal(), callId: 'cold' })
  assert.equal(resumed, 1)
  assert.equal(target.calls[0].method, 'followup')
})

test('workspace relay scope rejects cross-workspace targets', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, { relayScope: 'workspace' }, { agents: [sender, target], records: [record(sender), record(target)] })
  await assert.rejects(
    ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-b', message: 'x' }, { agent: sender, signal: signal(), callId: 'cross' }),
    /outside the caller workspace/,
  )
  assert.equal(target.calls.length, 0)
})

test('Relay excludes subagent Sessions and rejects them as targets', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const child = createAgent('session-child', '/work/a', 'Child')
  const { ctx } = await setup(t, {}, {
    agents: [sender, child],
    records: [record(sender), record(child, { origin: 'subagent', parentSession: sender.id })],
  })
  const listed = await ctx.toolDefinitions.get('relay_sessions').execute({}, { agent: sender, signal: signal() })
  assert.deepEqual(listed.sessions, [])
  await assert.rejects(
    ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-child', message: 'x' }, { agent: sender, signal: signal(), callId: 'child' }),
    /subagent Sessions use subagent messaging/,
  )
  assert.equal(child.calls.length, 0)
})

test('relay_sessions searches titles as well as ids and working directories', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  const result = await ctx.toolDefinitions.get('relay_sessions').execute({ query: 'Beta' }, { agent: sender, signal: signal() })
  assert.deepEqual(result.sessions.map(row => row.id), ['session-b'])
})

test('relay_sessions does not replay history for large corpora', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const records = [record(sender)]
  for (let index = 0; index < 1_000; index += 1) {
    records.push(record(createAgent(`session-${index}`, '/work/a', `Session ${index}`)))
  }
  const { ctx } = await setup(t, {}, { agents: [sender], records })

  const result = await ctx.toolDefinitions.get('relay_sessions').execute(
    { limit: 5 },
    { agent: sender, signal: signal() },
  )
  assert.equal(result.sessions.length, 5)
  assert.deepEqual(ctx.titleSnapshotCalls, [])
  assert.deepEqual(ctx.inspectCalls, [])
})

test('relay_sessions filters before limiting workspace cwd reads', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const first = createAgent('session-b', '/work/a', 'Beta')
  const second = createAgent('session-c', '/work/a', 'Gamma')
  const third = createAgent('session-d', '/work/a', 'Delta')
  const { ctx } = await setup(t, { relayScope: 'workspace' }, {
    agents: [sender, first, second, third],
    records: [
      record(sender),
      record(first, { effectiveCwd: '/work/a' }),
      record(second, { effectiveCwd: '/work/elsewhere' }),
      record(third, { effectiveCwd: '/work/a' }),
    ],
  })

  const filtered = await ctx.toolDefinitions.get('relay_sessions').execute(
    { query: 'Gamma' },
    { agent: sender, signal: signal() },
  )
  assert.deepEqual(filtered.sessions, [])
  assert.deepEqual(ctx.inspectCalls, ['session-c'])

  ctx.inspectCalls.length = 0
  const limited = await ctx.toolDefinitions.get('relay_sessions').execute(
    { limit: 1 },
    { agent: sender, signal: signal() },
  )
  assert.deepEqual(limited.sessions.map(row => row.id), ['session-b'])
  assert.deepEqual(ctx.inspectCalls, ['session-b'])
  assert.deepEqual(ctx.titleSnapshotCalls, [])
})

test('invalid relayScope fails closed', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-invalid-scope-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ctx = mockContext()
  assert.throws(() => apply(ctx, { stateFile: path.join(root, 'state.json'), relayScope: 'workspacee' }), /relayScope must be/)
})

test('workspace authorization uses effective cwd rather than stale header cwd', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/a', 'Beta')
  const { ctx } = await setup(t, { relayScope: 'workspace' }, {
    agents: [sender, target],
    records: [record(sender), record(target, { effectiveCwd: '/work/a' })],
  })
  const listed = await ctx.toolDefinitions.get('relay_sessions').execute({}, { agent: sender, signal: signal() })
  assert.deepEqual(listed.sessions.map(row => row.id), ['session-b'])

  const other = createAgent('session-c', '/work/a', 'Gamma')
  const second = await setup(t, { relayScope: 'workspace' }, {
    agents: [sender, other],
    records: [record(sender), record(other, { effectiveCwd: '/work/elsewhere' })],
  })
  await assert.rejects(
    second.ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-c', message: 'x' }, { agent: sender, signal: signal(), callId: 'effective-cwd' }),
    /outside the caller workspace/,
  )
})

test('Relay idempotency keys do not collide across senders with the same tool call id', async t => {
  const senderA = createAgent('session-a', '/work/a', 'Alpha')
  const senderB = createAgent('session-b', '/work/b', 'Beta')
  const target = createAgent('session-c', '/work/c', 'Gamma')
  const { ctx } = await setup(t, {}, { agents: [senderA, senderB, target], records: [record(senderA), record(senderB), record(target)] })
  await ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-c', message: 'from A' }, { agent: senderA, signal: signal(), callId: 'call-1' })
  await ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-c', message: 'from B' }, { agent: senderB, signal: signal(), callId: 'call-1' })
  assert.equal(target.calls.length, 2)
})

test('aborted Relay and Notice operations do not deliver or publish', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  await assert.rejects(
    ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-b', message: 'x' }, { agent: sender, signal: controller.signal, callId: 'aborted' }),
    /cancelled/,
  )
  assert.equal(target.calls.length, 0)
  const result = await ctx.commandDefinitions.get('notice').handler({ rawInput: '30m x', agent: sender, signal: controller.signal })
  assert.equal(result.kind, 'error')
  assert.match(ctx.contexts.find(context => context.name === 'agent-bus:notices').text(), /^$/)
})

test('active Notice limits are enforced', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const { ctx } = await setup(t, { maxActiveNotices: 1, maxNoticeContextChars: 100 }, { agents: [sender], records: [record(sender)] })
  const first = await ctx.commandDefinitions.get('notice').handler({ rawInput: '30m one', agent: sender, signal: signal() })
  const second = await ctx.commandDefinitions.get('notice').handler({ rawInput: '30m two', agent: sender, signal: signal() })
  assert.equal(first.kind, 'success')
  assert.equal(second.kind, 'error')
  assert.match(second.text, /active notice limit reached/)
})

test('tool schemas stay inside the DSH supported JSON Schema subset', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const { ctx } = await setup(t, {}, { agents: [sender], records: [record(sender)] })
  function visit(node, path = 'schema') {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node.type)) throw new Error(`${path}.type must not be an array`)
    for (const [key, value] of Object.entries(node)) visit(value, `${path}.${key}`)
  }
  for (const tool of ctx.toolDefinitions.values()) {
    visit(tool.parameters, `${tool.name}.parameters`)
    visit(tool.output.schema, `${tool.name}.output.schema`)
  }
})

test('Notice, Policy, and Relay writes append audit events', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx, stateFile } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  await ctx.commandDefinitions.get('notice').handler({ rawInput: '30m temporary', agent: sender, signal: signal() })
  await ctx.commandDefinitions.get('policy').handler({ rawInput: 'standing', agent: sender, signal: signal() })
  await ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-b', message: 'relay' }, { agent: sender, signal: signal(), callId: 'audit' })
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  const kinds = state.events.map(event => event.kind)
  assert.equal(kinds.includes('notice.published'), true)
  assert.equal(kinds.includes('policy.published'), true)
  assert.equal(kinds.includes('relay.accepted'), true)
})
