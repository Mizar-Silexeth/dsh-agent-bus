import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  const stateFile = options.stateFile ?? path.join(root, 'state.json')
  const ctx = mockContext(options)
  // The shipped default is sealed (post 2026-12-07 incident); the delivery
  // machinery tests below exercise limited mode unless a test overrides it.
  const dispose = await apply(ctx, { stateFile, relayMessageSealed: false, relayMessageMode: 'limited', ...config })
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
  await ctx.toolDefinitions.get('relay_message').execute({ target_session_id: 'session-b', message: 'Resume and review.', delivery: 'queue' }, { agent: sender, signal: signal(), callId: 'cold' })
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

test('Relay defaults to inject so an omitted delivery mode never wakes the target', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  const receipt = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b',
    message: 'Background context only.',
  }, { agent: sender, signal: signal(), callId: 'default-inject' })
  assert.equal(receipt.accepted, true)
  assert.equal(receipt.delivery, 'inject')
  assert.equal(target.calls.length, 1)
  assert.equal(target.calls[0].method, 'inject')
})

test('Relay blocks pure acknowledgements and records a blocked audit event', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx, stateFile } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  const receipt = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b',
    message: '已停止',
    delivery: 'queue',
  }, { agent: sender, signal: signal(), callId: 'ack-1' })
  assert.equal(receipt.accepted, false)
  assert.equal(receipt.blocked, true)
  assert.equal(receipt.reason, 'pure-acknowledgement')
  assert.equal(target.calls.length, 0)
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(state.events.some(event => event.kind === 'relay.blocked' && event.data.reason === 'pure-acknowledgement'), true)
})

test('Relay blocks duplicate content even when the model changes request and call ids', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  const first = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b',
    message: 'Please review the patch.',
    delivery: 'queue',
    request_id: 'review-1',
  }, { agent: sender, signal: signal(), callId: 'call-1' })
  const second = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b',
    message: '  please   review the patch.  ',
    delivery: 'queue',
    request_id: 'review-2',
  }, { agent: sender, signal: signal(), callId: 'call-2' })
  assert.equal(first.accepted, true)
  assert.equal(second.accepted, false)
  assert.equal(second.reason, 'duplicate-content')
  assert.equal(target.calls.length, 1)
})

test('Relay stop directive silences the reverse direction and survives restart', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const first = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  const stop = await first.ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b',
    message: '请不要再发送任何后续消息，保持静默。',
    delivery: 'steer',
  }, { agent: sender, signal: signal(), callId: 'stop-1' })
  assert.equal(stop.accepted, true)
  assert.equal(target.calls.length, 1)
  await first.dispose()

  const second = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)], stateFile: first.stateFile })
  const reply = await second.ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-a',
    message: '我需要补充一个不同的技术状态。',
    delivery: 'queue',
  }, { agent: target, signal: signal(), callId: 'reply-1' })
  assert.equal(reply.accepted, false)
  assert.equal(reply.reason, 'silence-active')
  assert.equal(sender.calls.length, 0)
})

test('Relay enforces the configured per-sender rate limit', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const firstTarget = createAgent('session-b', '/work/b', 'Beta')
  const secondTarget = createAgent('session-c', '/work/c', 'Gamma')
  const { ctx } = await setup(t, { maxRelaysPerWindow: 1, relayWindowMs: 60_000 }, {
    agents: [sender, firstTarget, secondTarget],
    records: [record(sender), record(firstTarget), record(secondTarget)],
  })
  const first = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b', message: 'task one', delivery: 'queue',
  }, { agent: sender, signal: signal(), callId: 'rate-1' })
  const second = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-c', message: 'task two', delivery: 'queue',
  }, { agent: sender, signal: signal(), callId: 'rate-2' })
  assert.equal(first.accepted, true)
  assert.equal(second.accepted, false)
  assert.equal(second.reason, 'sender-rate-limit')
  assert.equal(firstTarget.calls.length, 1)
  assert.equal(secondTarget.calls.length, 0)
})

test('cold inject is blocked without resuming the target Agent', async t => {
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
  const receipt = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b',
    message: 'Non-urgent context for a cold Session.',
    delivery: 'inject',
  }, { agent: sender, signal: signal(), callId: 'cold-inject' })
  assert.equal(receipt.accepted, false)
  assert.equal(receipt.reason, 'target-not-live')
  assert.equal(resumed, 0)
  assert.equal(target.calls.length, 0)
})

test('cold inject race after the initial live check never resumes the target', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  let resumed = 0
  const { ctx } = await setup(t, {}, {
    agents: [sender, target],
    records: [record(sender), record(target)],
    resolveAgent: id => {
      resumed += 1
      return { agent: target }
    },
  })
  const originalGet = ctx.agents.get
  let targetReads = 0
  ctx.agents.get = id => {
    if (id === 'session-b') {
      targetReads += 1
      if (targetReads === 1) return target
      return undefined
    }
    return originalGet(id)
  }
  const receipt = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b', message: 'race context', delivery: 'inject',
  }, { agent: sender, signal: signal(), callId: 'cold-inject-race' })
  assert.equal(receipt.accepted, false)
  assert.equal(receipt.reason, 'target-not-live')
  assert.equal(resumed, 0)
  assert.equal(target.calls.length, 0)
})

test('explicit request_id is sender-scoped and rejects payload conflicts', async t => {
  const senderA = createAgent('session-a', '/work/a', 'Alpha')
  const senderB = createAgent('session-b', '/work/b', 'Beta')
  const target = createAgent('session-c', '/work/c', 'Gamma')
  const { ctx } = await setup(t, {}, { agents: [senderA, senderB, target], records: [record(senderA), record(senderB), record(target)] })
  const first = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-c', message: 'from A', delivery: 'queue', request_id: 'shared-id',
  }, { agent: senderA, signal: signal(), callId: 'shared-call-a' })
  const second = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-c', message: 'from B', delivery: 'queue', request_id: 'shared-id',
  }, { agent: senderB, signal: signal(), callId: 'shared-call-b' })
  assert.equal(first.accepted, true)
  assert.equal(second.accepted, true)
  await assert.rejects(
    ctx.toolDefinitions.get('relay_message').execute({
      target_session_id: 'session-c', message: 'different payload', delivery: 'queue', request_id: 'shared-id',
    }, { agent: senderA, signal: signal(), callId: 'shared-call-a-2' }),
    /conflicts with a different payload/,
  )
  assert.equal(target.calls.length, 2)
})

test('structured Relay acknowledgements inject without waking and are idempotent', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx, stateFile } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  const args = { target_session_id: 'session-b', request_id: 'request-1', decision: 'stopped', note: 'Work is complete.' }
  const first = await ctx.toolDefinitions.get('relay_ack').execute(args, { agent: sender, signal: signal(), callId: 'ack-call-1' })
  const second = await ctx.toolDefinitions.get('relay_ack').execute(args, { agent: sender, signal: signal(), callId: 'ack-call-2' })
  assert.equal(first.accepted, true)
  assert.equal(first.delivered, true)
  assert.equal(first.ackId, second.ackId)
  assert.equal(target.calls.length, 1)
  assert.equal(target.calls[0].method, 'inject')
  assert.equal(target.calls[0].message.source.form, 'relay-ack')
  await assert.rejects(
    ctx.toolDefinitions.get('relay_ack').execute({ ...args, decision: 'accepted' }, { agent: sender, signal: signal(), callId: 'ack-call-3' }),
    /conflicts with a different decision/,
  )
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(state.acks.length, 1)
  assert.equal(state.events.some(event => event.kind === 'relay.ack_delivered'), true)
})

test('structured Relay acknowledgements never resume a cold target', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  let resumed = 0
  const { ctx } = await setup(t, {}, {
    agents: [sender],
    records: [record(sender), record(target)],
    resolveAgent: id => {
      resumed += 1
      return { agent: target }
    },
  })
  const receipt = await ctx.toolDefinitions.get('relay_ack').execute({
    target_session_id: 'session-b', request_id: 'cold-ack', decision: 'done',
  }, { agent: sender, signal: signal(), callId: 'cold-ack-call' })
  assert.equal(receipt.accepted, true)
  assert.equal(receipt.delivered, false)
  assert.equal(resumed, 0)
  assert.equal(target.calls.length, 0)
})

test('structured Relay acknowledgements have their own rate limit', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, { maxAcksPerWindow: 1, ackWindowMs: 60_000 }, { agents: [sender, target], records: [record(sender), record(target)] })
  const first = await ctx.toolDefinitions.get('relay_ack').execute({
    target_session_id: 'session-b', request_id: 'ack-1', decision: 'done',
  }, { agent: sender, signal: signal(), callId: 'ack-rate-1' })
  const second = await ctx.toolDefinitions.get('relay_ack').execute({
    target_session_id: 'session-b', request_id: 'ack-2', decision: 'done',
  }, { agent: sender, signal: signal(), callId: 'ack-rate-2' })
  assert.equal(first.accepted, true)
  assert.equal(second.accepted, false)
  assert.equal(second.reason, 'ack-rate-limit')
  assert.equal(target.calls.length, 1)
})

test('corrupt guard state fails closed instead of silently disabling spam protection', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-plugin-corrupt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateFile = path.join(root, 'state.json')
  await writeFile(stateFile, '{broken', 'utf8')
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const ctx = mockContext({ agents: [sender, target], records: [record(sender), record(target)] })
  const dispose = await apply(ctx, { stateFile, relayMessageSealed: false, relayMessageMode: 'limited' })
  t.after(() => dispose())
  const receipt = await ctx.toolDefinitions.get('relay_message').execute({
    target_session_id: 'session-b', message: 'task after corruption', delivery: 'queue',
  }, { agent: sender, signal: signal(), callId: 'corrupt-state' })
  assert.equal(receipt.accepted, false)
  assert.equal(receipt.reason, 'guard-state-unavailable')
  assert.equal(target.calls.length, 0)
})

test('concurrent different-content Relays cannot exceed the sender budget', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const firstTarget = createAgent('session-b', '/work/b', 'Beta')
  const secondTarget = createAgent('session-c', '/work/c', 'Gamma')
  const { ctx } = await setup(t, { maxRelaysPerWindow: 1, relayWindowMs: 60_000 }, {
    agents: [sender, firstTarget, secondTarget],
    records: [record(sender), record(firstTarget), record(secondTarget)],
  })
  const receipts = await Promise.all([
    ctx.toolDefinitions.get('relay_message').execute({
      target_session_id: 'session-b', message: 'concurrent task one', delivery: 'queue', request_id: 'different-1',
    }, { agent: sender, signal: signal(), callId: 'different-call-1' }),
    ctx.toolDefinitions.get('relay_message').execute({
      target_session_id: 'session-c', message: 'concurrent task two', delivery: 'queue', request_id: 'different-2',
    }, { agent: sender, signal: signal(), callId: 'different-call-2' }),
  ])
  assert.equal(receipts.filter(receipt => receipt.accepted).length, 1)
  assert.equal(receipts.filter(receipt => receipt.reason === 'sender-rate-limit').length, 1)
  assert.equal(firstTarget.calls.length + secondTarget.calls.length, 1)
})

test('concurrent duplicate Relays reserve atomically and deliver only once', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  const args = { target_session_id: 'session-b', message: 'Please review concurrently.', delivery: 'queue' }
  const receipts = await Promise.all([
    ctx.toolDefinitions.get('relay_message').execute({ ...args, request_id: 'concurrent-1' }, { agent: sender, signal: signal(), callId: 'concurrent-call-1' }),
    ctx.toolDefinitions.get('relay_message').execute({ ...args, request_id: 'concurrent-2' }, { agent: sender, signal: signal(), callId: 'concurrent-call-2' }),
  ])
  assert.equal(receipts.filter(receipt => receipt.accepted).length, 1)
  assert.equal(receipts.filter(receipt => receipt.reason === 'duplicate-content').length, 1)
  assert.equal(target.calls.length, 1)
})

test('sealed default mechanically refuses relay_message for every delivery mode', async t => {
  const sender = createAgent('session-a', '/work/a', 'Alpha')
  const target = createAgent('session-b', '/work/b', 'Beta')
  const { ctx } = await setup(t, {}, { agents: [sender, target], records: [record(sender), record(target)] })
  // setup() unseals for machinery tests; re-apply with shipped defaults.
  const { ctx: sealedCtx } = await setup(t, { relayMessageSealed: true }, {
    agents: [sender, target], records: [record(sender), record(target)],
  })
  for (const delivery of ['inject', 'queue', 'steer']) {
    const receipt = await sealedCtx.toolDefinitions.get('relay_message').execute({
      target_session_id: 'session-b', message: `freeze notice ${delivery}`, delivery,
    }, { agent: sender, signal: signal(), callId: `seal-${delivery}` })
    assert.equal(receipt.accepted, false, delivery)
    assert.equal(receipt.blocked, true, delivery)
    assert.match(receipt.reason, /^relay-message-sealed/, delivery)
  }
  assert.equal(target.calls.length, 0)
  const events = sealedCtx.__store === undefined ? [] : []
  void events
  void ctx
})
