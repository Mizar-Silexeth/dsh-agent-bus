/**
 * Relay / Notice / Policy agent bus for DeepSeek Harness.
 *
 * Relay is addressed Agent-to-Agent delivery. Notice is temporary owner context
 * with mandatory expiry. Policy is explicit standing owner context. Notice and
 * Policy never wake an idle Agent.
 */

import { createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {
  activeNotices,
  boundedTimerDelay,
  createNotice,
  createPolicy,
  createRelayAckMessage,
  createRelayMessage,
  noticeUsage,
  parseDuration,
  publicBusState,
  renderNotices,
  renderPolicy,
  renderRelayProtocol,
  requireText,
} from './bus.js'
import {
  classifyRelayText,
  createSilence,
  evaluateRelayGuard,
  normalizeGuardConfig,
  relayContentHash,
} from './guard.js'
import { createBusStore } from './store.js'

export const inject = [
  'systemPrompt',
  'commands',
  'tools',
  'workingDirectory',
  'sessionQuery',
  'agents',
  'sessionController',
]

const RELAY_PENDING_STALE_MS = 5 * 60_000

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function integer(value, fallback, minimum, maximum) {
  if (!Number.isSafeInteger(value)) return fallback
  return Math.min(maximum, Math.max(minimum, value))
}

function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2))
  return value
}

function defaultStateFile() {
  if (typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.length > 0) {
    return path.join(process.env.DSH_PROFILE_DIR, 'agent-bus-state.json')
  }
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  const profile = typeof process.env.DSH_PROFILE === 'string' && process.env.DSH_PROFILE.length > 0
    ? process.env.DSH_PROFILE
    : 'default'
  return path.join(dshHome, 'agent-bus', `${profile}-state.json`)
}

function jsonOutput(schema) {
  return {
    schema,
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

function callingAgent(exec, toolName) {
  if (exec?.agent === undefined) throw new Error(`${toolName} requires a calling Agent`)
  return exec.agent
}

function throwIfAborted(signal) {
  signal?.throwIfAborted?.()
}

function commandError(error) {
  return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
}

function commandSuccess(text) {
  return { kind: 'success', text }
}

function formatNoticeList(state, now) {
  const notices = activeNotices(state.notices, now)
  if (notices.length === 0) return 'No active notices.'
  return notices.map(notice => {
    const expiresAt = new Date(notice.expiresAt).toISOString()
    return `${notice.id}\texpires ${expiresAt}\t${notice.text}`
  }).join('\n')
}

function formatPolicy(state) {
  if (state.policy === null) return 'No active policy.'
  return `${state.policy.id}\t${state.policy.text}`
}

function sameWorkspace(left, right) {
  return typeof left === 'string' && typeof right === 'string' && path.resolve(left) === path.resolve(right)
}

function appendEvent(draft, kind, actor, data = {}) {
  draft.events.push({
    id: `event-${randomUUID()}`,
    kind,
    at: Date.now(),
    actor: String(actor),
    data,
  })
}

export function apply(ctx, config = {}) {
  if (!bool(config.enabled, true)) return async () => {}

  const relayScope = config.relayScope ?? 'all'
  if (relayScope !== 'all' && relayScope !== 'workspace') {
    throw new Error('relayScope must be "all" or "workspace"')
  }

  const stateFile = expandHome(typeof config.stateFile === 'string' && config.stateFile.trim().length > 0
    ? config.stateFile.trim()
    : defaultStateFile())
  const maxNoticeChars = integer(config.maxNoticeChars, 4_000, 1, 32_000)
  const maxPolicyChars = integer(config.maxPolicyChars, 8_000, 1, 32_000)
  const maxRelayChars = integer(config.maxRelayChars, 16_000, 1, 64_000)
  const maxSessions = integer(config.maxSessions, 50, 1, 200)
  const maxRelays = integer(config.maxRelays, 200, 200, 10_000)
  const maxActiveNotices = integer(config.maxActiveNotices, 20, 1, 200)
  const maxNoticeContextChars = integer(config.maxNoticeContextChars, 16_000, 1, 64_000)
  const guardConfig = normalizeGuardConfig(config)
  const disposers = []
  const unsettledReceipts = new Map()
  const unsettledFingerprints = new Map()
  let disposed = false
  let expiryTimer

  const store = createBusStore(stateFile, {
    maxRelays,
    onWarning: message => ctx.logger?.warn?.(message),
  })

  function scheduleExpiry() {
    if (disposed) return
    if (expiryTimer !== undefined) clearTimeout(expiryTimer)
    expiryTimer = undefined
    const now = Date.now()
    const next = activeNotices(store.getState().notices, now)
      .reduce((minimum, notice) => Math.min(minimum, notice.expiresAt), Number.POSITIVE_INFINITY)
    if (!Number.isFinite(next)) return
    expiryTimer = setTimeout(async () => {
      expiryTimer = undefined
      if (disposed) return
      const cutoff = Date.now()
      const expired = store.getState().notices.filter(notice => notice.expiresAt <= cutoff)
      if (expired.length === 0) {
        scheduleExpiry()
        return
      }
      try {
        await store.mutate(draft => {
          const ids = new Set(expired.map(notice => notice.id))
          draft.notices = draft.notices.filter(notice => !ids.has(notice.id))
          appendEvent(draft, 'notice.expired', 'system', { ids: [...ids] })
        })
      } catch (error) {
        ctx.logger?.warn?.(`agent-bus: failed to remove expired notices: ${String(error)}`)
      } finally {
        scheduleExpiry()
      }
    }, boundedTimerDelay(next - now))
    expiryTimer.unref?.()
  }

  async function effectiveCwd(sessionId, fallback, signal) {
    throwIfAborted(signal)
    try {
      return await ctx.sessionQuery.inspectSession(
        sessionId,
        session => ctx.workingDirectory.get(session),
        signal,
      )
    } catch (error) {
      if (fallback === undefined) throw error
      ctx.logger?.warn?.(`agent-bus: failed to read effective cwd for ${sessionId}: ${String(error)}`)
      return fallback
    }
  }

  async function visibleSessions(signal) {
    throwIfAborted(signal)
    const result = await ctx.sessionController.list({}, signal)
    throwIfAborted(signal)
    return result.items
  }

  disposers.push(ctx.systemPrompt.section({
    name: 'agent-bus:policy',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY') + 50,
    interpolate: false,
    text: () => renderPolicy(store.getState().policy),
  }))

  disposers.push(ctx.systemPrompt.context({
    name: 'agent-bus:notices',
    order: ctx.systemPrompt.getContextOrder('APPROVAL_POLICY') + 5,
    required: true,
    interpolate: false,
    text: () => renderNotices(store.getState().notices),
  }))

  disposers.push(ctx.systemPrompt.context({
    name: 'agent-bus:relay-protocol',
    order: ctx.systemPrompt.getContextOrder('APPROVAL_POLICY') + 10,
    required: true,
    interpolate: false,
    text: () => renderRelayProtocol(),
  }))

  disposers.push(ctx.commands.register({
    definitionId: '@local/dsh-agent-bus/notice',
    name: 'notice',
    description: 'Publish a temporary global notice to all Agents without waking them',
    input: { hint: '<duration> <text> | list | clear <id|all>' },
    recordInput: false,
    handler: async invocation => {
      try {
        throwIfAborted(invocation.signal)
        const input = invocation.rawInput.trim()
        if (input.length === 0 || input === 'list') {
          return commandSuccess(formatNoticeList(store.getState(), Date.now()))
        }
        if (input === 'clear all') {
          await store.mutate(draft => {
            const ids = draft.notices.map(notice => notice.id)
            draft.notices = []
            appendEvent(draft, 'notice.cleared', invocation.agent.id, { ids })
          })
          scheduleExpiry()
          return commandSuccess('Cleared all notices.')
        }
        if (input.startsWith('clear ')) {
          const id = input.slice('clear '.length).trim()
          if (id.length === 0) return commandError(new Error('usage: /notice clear <id|all>'))
          const removed = await store.mutate(draft => {
            const before = draft.notices.length
            draft.notices = draft.notices.filter(notice => notice.id !== id)
            const count = before - draft.notices.length
            if (count > 0) appendEvent(draft, 'notice.cleared', invocation.agent.id, { ids: [id] })
            return count
          })
          scheduleExpiry()
          return commandSuccess(removed === 0 ? `Notice not found: ${id}` : `Cleared notice ${id}.`)
        }
        const separator = input.search(/\s/)
        if (separator < 0) {
          return commandError(new Error('usage: /notice <duration> <text>; duration is required, for example 30m'))
        }
        const duration = input.slice(0, separator)
        const text = requireText(input.slice(separator + 1), 'notice text', maxNoticeChars)
        const ttlMs = parseDuration(duration)
        throwIfAborted(invocation.signal)
        const now = Date.now()
        const notice = createNotice({
          id: `notice-${randomUUID()}`,
          text,
          ttlMs,
          now,
          createdBy: String(invocation.agent.id),
        })
        await store.mutate(draft => {
          const usage = noticeUsage(draft.notices, now)
          if (usage.count >= maxActiveNotices) {
            throw new Error(`active notice limit reached (${maxActiveNotices})`)
          }
          if (usage.chars + text.length > maxNoticeContextChars) {
            throw new Error(`active notice context limit reached (${maxNoticeContextChars} characters)`)
          }
          draft.notices.push(notice)
          appendEvent(draft, 'notice.published', invocation.agent.id, { id: notice.id, expiresAt: notice.expiresAt })
        })
        scheduleExpiry()
        return commandSuccess(`Published ${notice.id}; expires ${new Date(notice.expiresAt).toISOString()}.`)
      } catch (error) {
        return commandError(error)
      }
    },
  }))

  disposers.push(ctx.commands.register({
    definitionId: '@local/dsh-agent-bus/policy',
    name: 'policy',
    description: 'Publish or clear the explicit standing global policy',
    input: { hint: '<text> | list | clear' },
    recordInput: false,
    handler: async invocation => {
      try {
        throwIfAborted(invocation.signal)
        const input = invocation.rawInput.trim()
        if (input.length === 0 || input === 'list') {
          return commandSuccess(formatPolicy(store.getState()))
        }
        if (input === 'clear') {
          const previous = store.getState().policy
          await store.mutate(draft => {
            draft.policy = null
            appendEvent(draft, 'policy.cleared', invocation.agent.id, { id: previous?.id ?? null })
          })
          return commandSuccess('Cleared the global policy.')
        }
        const text = requireText(input, 'policy text', maxPolicyChars)
        throwIfAborted(invocation.signal)
        const policy = createPolicy({
          id: `policy-${randomUUID()}`,
          text,
          now: Date.now(),
          createdBy: String(invocation.agent.id),
          previous: store.getState().policy,
        })
        await store.mutate(draft => {
          draft.policy = policy
          appendEvent(draft, 'policy.published', invocation.agent.id, { id: policy.id })
        })
        return commandSuccess(`Published ${policy.id}. It remains active until /policy clear.`)
      } catch (error) {
        return commandError(error)
      }
    },
  }))

  disposers.push(ctx.commands.register({
    definitionId: '@local/dsh-agent-bus/status',
    name: 'agentbus',
    description: 'Show active notices, policy, recent Relay receipts, and audit events',
    input: { hint: 'status | help' },
    recordInput: false,
    handler: async invocation => {
      try {
        throwIfAborted(invocation.signal)
        const input = invocation.rawInput.trim()
        if (input === 'help') {
          return commandSuccess([
            '/notice <duration> <text>  publish temporary global context (for example /notice 30m traffic is limited)',
            '/notice list | clear <id|all>',
            '/policy <text> | list | clear  explicit standing policy',
            '/agentbus status',
            'Agents use relay_sessions and relay_message for addressed Relay delivery.',
          ].join('\n'))
        }
        return commandSuccess(JSON.stringify(publicBusState(store.getState()), null, 2))
      } catch (error) {
        return commandError(error)
      }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'relay_sessions',
    description: 'List visible independent Sessions that can receive a Relay message, with ids, titles, working directories, and live Agent state.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Optional case-insensitive filter over Session id, title, or working directory.' },
        limit: { type: 'integer', description: 'Maximum rows to return, from 1 to 200. Defaults to 50.' },
      },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      required: ['sessions'],
      properties: {
        sessions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title', 'cwd', 'live', 'origin', 'parentSessionId'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              cwd: { type: 'string' },
              live: { type: 'boolean' },
              origin: { type: 'string' },
              parentSessionId: { type: 'string' },
            },
          },
        },
      },
    }),
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = callingAgent(exec, 'relay_sessions')
      throwIfAborted(exec.signal)
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      const limit = integer(args.limit, maxSessions, 1, 200)
      const callerCwd = relayScope === 'workspace' ? ctx.workingDirectory.get(agent.session) : undefined
      const items = (await visibleSessions(exec.signal))
        .filter(item => item.sessionId !== agent.id && item.origin !== 'subagent')
      let rows = items.map(item => {
        const projectedTitle = item.projections?.values?.title
        return {
          id: String(item.sessionId),
          title: typeof projectedTitle === 'string' && projectedTitle.length > 0
            ? projectedTitle
            : String(item.sessionId),
          cwd: item.cwd ?? '',
          live: ctx.agents.get(item.sessionId) !== undefined,
          origin: item.origin ?? '',
          parentSessionId: item.parentSessionId ?? '',
        }
      })
      rows = rows.filter(row => query.length === 0
        || row.id.toLowerCase().includes(query)
        || row.title.toLowerCase().includes(query)
        || row.cwd.toLowerCase().includes(query))
      if (relayScope === 'workspace') {
        const accepted = []
        for (const row of rows) {
          throwIfAborted(exec.signal)
          const cwd = await effectiveCwd(row.id, row.cwd || undefined, exec.signal)
          if (!sameWorkspace(cwd, callerCwd)) continue
          accepted.push({ ...row, cwd: cwd ?? '' })
          if (accepted.length >= limit) break
        }
        rows = accepted
      } else {
        rows = rows.slice(0, limit)
      }
      throwIfAborted(exec.signal)
      return { sessions: rows }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'relay_message',
    description: 'Send an addressed message to another visible independent Session. Defaults to inject; queue and steer wake an idle target. While the bus runs in sealed mode (the shipped default after the 2026-12-07 broadcast incident) every call is refused with reason relay-message-sealed. In limited mode: pure acknowledgements, duplicates, rate-limit bursts, broadcasts, and silenced directions are blocked.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['target_session_id', 'message'],
      properties: {
        target_session_id: { type: 'string', description: 'Exact target Session id from relay_sessions.' },
        message: { type: 'string', description: 'Message text to deliver.' },
        delivery: { type: 'string', enum: ['queue', 'steer', 'inject'], description: 'Delivery mode. Defaults to inject; queue and steer wake the target.' },
        request_id: { type: 'string', description: 'Optional caller-minted idempotency key. Reuse it only when retrying the same Relay.' },
      },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      required: ['accepted', 'relayId', 'messageId', 'targetSessionId', 'delivery', 'auditPersisted'],
      properties: {
        accepted: { type: 'boolean' },
        blocked: { type: 'boolean' },
        reason: { type: 'string' },
        duplicateOf: { type: 'string' },
        relayId: { type: 'string' },
        messageId: { type: 'string' },
        targetSessionId: { type: 'string' },
        delivery: { type: 'string', enum: ['queue', 'steer', 'inject'] },
        auditPersisted: { type: 'boolean' },
      },
    }),
    async execute(args, exec) {
      const sender = callingAgent(exec, 'relay_message')
      throwIfAborted(exec.signal)
      const targetId = requireText(args.target_session_id, 'target_session_id', 512)
      const text = requireText(args.message, 'message', maxRelayChars)
      const delivery = args.delivery ?? guardConfig.defaultDelivery
      if (!['queue', 'steer', 'inject'].includes(delivery)) throw new Error('delivery must be queue, steer, or inject')
      if (targetId === String(sender.id)) throw new Error('Relay target must be a different Session')

      // Hard seal (default): refuse before any visibility lookup, reservation, or wake.
      if (guardConfig.relayMessageMode === 'sealed') {
        await store.mutate(draft => {
          appendEvent(draft, 'relay.blocked', sender.id, {
            id: `relay-sealed-${randomUUID()}`,
            to: targetId,
            delivery,
            reason: 'relay-message-sealed',
          })
        }).catch(() => {})
        return {
          accepted: false,
          blocked: true,
          reason: 'relay-message-sealed: Cross-session Relay is sealed by owner policy. Do not send to, wake, steer, or inject into any other conversation. End your turn and report to your own user instead. Do not retry and do not seek side channels (task board reruns, GUI automation, teammate tools). Only the owner can unseal.',
          relayId: '',
          messageId: '',
          targetSessionId: targetId,
          delivery,
          auditPersisted: true,
        }
      }

      const visible = await visibleSessions(exec.signal)
      const targetSummary = visible.find(item => String(item.sessionId) === targetId)
      if (targetSummary === undefined) throw new Error(`target Session not found or not visible: ${targetId}`)
      if (targetSummary.origin === 'subagent') {
        throw new Error('subagent Sessions use subagent messaging; Relay targets independent ordinary Sessions')
      }
      if (relayScope === 'workspace') {
        const senderCwd = ctx.workingDirectory.get(sender.session)
        const targetCwd = await effectiveCwd(targetId, undefined, exec.signal)
        if (!sameWorkspace(targetCwd, senderCwd)) {
          throw new Error('target Session is outside the caller workspace; relayScope is workspace')
        }
      }

      const explicitRequestId = typeof args.request_id === 'string' && args.request_id.trim().length > 0
        ? args.request_id.trim()
        : undefined
      if (explicitRequestId !== undefined && explicitRequestId.length > 512) {
        throw new Error('request_id must be at most 512 characters')
      }
      const contentHash = relayContentHash(text)
      const requestFingerprint = createHash('sha256')
        .update(JSON.stringify([String(sender.id), targetId, delivery, contentHash]))
        .digest('hex')
      const digest = createHash('sha256')
        .update(JSON.stringify([String(sender.id), targetId, delivery, contentHash, String(exec.callId ?? '')]))
        .digest('hex')
      const requestId = explicitRequestId === undefined ? `relay-${digest}` : `${sender.id}:${explicitRequestId}`
      const matchesRequest = relay => relay.id === requestId
        || (explicitRequestId !== undefined && relay.clientRequestId === explicitRequestId && relay.from === String(sender.id))

      const memoryReceipt = unsettledReceipts.get(requestId)
      if (memoryReceipt !== undefined) {
        if (unsettledFingerprints.get(requestId) !== requestFingerprint) {
          throw new Error('Relay request_id conflicts with a different payload, target, or delivery mode')
        }
        return memoryReceipt
      }

      const prior = store.getState().relays.find(matchesRequest)
      if (prior !== undefined && prior.requestFingerprint !== undefined && prior.requestFingerprint !== requestFingerprint) {
        throw new Error('Relay request_id conflicts with a different payload, target, or delivery mode')
      }
      if (prior?.status === 'accepted') {
        return {
          accepted: true,
          relayId: prior.id,
          messageId: prior.messageId,
          targetSessionId: prior.to,
          delivery: prior.delivery,
          auditPersisted: true,
        }
      }
      if (prior?.status === 'pending') {
        if (Date.now() - prior.updatedAt <= RELAY_PENDING_STALE_MS) {
          throw new Error('this Relay request is already in progress')
        }
        await store.mutate(draft => {
          const row = draft.relays.find(item => item.id === requestId)
          if (row !== undefined) {
            row.status = 'failed'
            row.error = 'pending-timeout'
            row.updatedAt = Date.now()
          }
          appendEvent(draft, 'relay.stale', sender.id, { id: requestId })
        })
        throw new Error('Relay receipt is stale after a pending timeout; check the target and retry with a new request_id')
      }

      if (delivery === 'inject' && ctx.agents.get(targetId) === undefined) {
        await store.mutate(draft => {
          appendEvent(draft, 'relay.blocked', sender.id, {
            id: requestId,
            to: targetId,
            delivery,
            reason: 'target-not-live',
            contentHash,
            requestFingerprint,
          })
        })
        return {
          accepted: false,
          blocked: true,
          reason: 'target-not-live',
          relayId: requestId,
          messageId: '',
          targetSessionId: targetId,
          delivery,
          auditPersisted: true,
        }
      }

      throwIfAborted(exec.signal)
      const title = await ctx.sessionQuery.readTitle(sender.id, exec.signal).catch(() => undefined)
      const senderName = title?.title ?? String(sender.id)
      const messageId = `relay-${randomUUID()}`
      const message = createRelayMessage({
        messageId,
        senderSessionId: String(sender.id),
        senderName,
        text,
      })

      // Reserve and guard in one serialized state mutation. This closes the
      // check-then-act race where two different request ids could both pass.
      const reservation = await store.mutate(draft => {
        const existing = draft.relays.find(matchesRequest)
        if (existing !== undefined && existing.requestFingerprint !== undefined && existing.requestFingerprint !== requestFingerprint) {
          const error = new Error('Relay request_id conflicts with a different payload, target, or delivery mode')
          error.code = 'RELAY_REQUEST_CONFLICT'
          throw error
        }
        if (existing?.status === 'accepted') return { kind: 'accepted', relay: existing }
        if (existing?.status === 'pending') {
          if (Date.now() - existing.updatedAt <= RELAY_PENDING_STALE_MS) return { kind: 'pending' }
          existing.status = 'failed'
          existing.error = 'pending-timeout'
          existing.updatedAt = Date.now()
          appendEvent(draft, 'relay.stale', sender.id, { id: requestId })
          return { kind: 'stale' }
        }

        const now = Date.now()
        if (store.isDegraded()) {
          const guard = {
            blocked: true,
            reason: 'guard-state-unavailable',
            messageClass: classifyRelayText(text),
            contentHash,
          }
          appendEvent(draft, 'relay.blocked', sender.id, {
            id: requestId,
            to: targetId,
            delivery,
            reason: guard.reason,
            contentHash,
            messageClass: guard.messageClass,
          })
          return { kind: 'blocked', guard }
        }
        const guard = evaluateRelayGuard({
          state: draft,
          config: guardConfig,
          senderId: String(sender.id),
          targetId,
          delivery,
          text,
          now,
        })
        if (guard.blocked) {
          appendEvent(draft, 'relay.blocked', sender.id, {
            id: requestId,
            to: targetId,
            delivery,
            reason: guard.reason,
            duplicateOf: guard.duplicateOf,
            contentHash: guard.contentHash,
            messageClass: guard.messageClass,
          })
          if (guard.reason === 'pair-loop-cooldown') {
            const pair = [
              createSilence({
                id: `silence-${randomUUID()}`,
                from: String(sender.id),
                to: targetId,
                reason: 'pair-loop-cooldown',
                now,
                ttlMs: guardConfig.loopCooldownMs,
              }),
              createSilence({
                id: `silence-${randomUUID()}`,
                from: targetId,
                to: String(sender.id),
                reason: 'pair-loop-cooldown',
                now,
                ttlMs: guardConfig.loopCooldownMs,
              }),
            ]
            draft.silences = [...(draft.silences ?? []), ...pair]
            appendEvent(draft, 'relay.silence', sender.id, {
              to: targetId,
              reason: 'pair-loop-cooldown',
              expiresAt: pair[0].expiresAt,
            })
          }
          return { kind: 'blocked', guard }
        }

        draft.relays = draft.relays.filter(item => item.id !== requestId)
        draft.relays.push({
          id: requestId,
          from: String(sender.id),
          to: targetId,
          delivery,
          status: 'pending',
          messageId,
          contentHash,
          messageClass: guard.messageClass,
          chars: text.length,
          requestFingerprint,
          clientRequestId: explicitRequestId,
          createdAt: now,
          updatedAt: now,
        })
        appendEvent(draft, 'relay.pending', sender.id, { id: requestId, to: targetId, delivery })
        return { kind: 'reserved', guard }
      })

      if (reservation.kind === 'accepted') {
        const accepted = reservation.relay
        return {
          accepted: true,
          relayId: accepted.id,
          messageId: accepted.messageId,
          targetSessionId: accepted.to,
          delivery: accepted.delivery,
          auditPersisted: true,
        }
      }
      if (reservation.kind === 'pending') throw new Error('this Relay request is already in progress')
      if (reservation.kind === 'stale') {
        throw new Error('Relay receipt is stale after a pending timeout; check the target and retry with a new request_id')
      }
      if (reservation.kind === 'blocked') {
        return {
          accepted: false,
          blocked: true,
          reason: reservation.guard.reason === 'relay-message-sealed'
            ? 'relay-message-sealed: Cross-session Relay is sealed by owner policy. Do not send to, wake, steer, or inject into any other conversation. End your turn and report to your own user instead. Do not retry and do not seek side channels (task board reruns, GUI automation, teammate tools). Only the owner can unseal.'
            : reservation.guard.reason,
          ...(reservation.guard.duplicateOf === undefined ? {} : { duplicateOf: reservation.guard.duplicateOf }),
          relayId: requestId,
          messageId: '',
          targetSessionId: targetId,
          delivery,
          auditPersisted: true,
        }
      }

      let target
      try {
        throwIfAborted(exec.signal)
        target = ctx.agents.get(targetId)
        if (target === undefined) {
          if (delivery === 'inject') {
            const error = new Error('target Session is no longer live')
            error.code = 'RELAY_TARGET_NOT_LIVE'
            throw error
          }
          const resolved = await ctx.sessionController.resolveAgent(targetId)
          throwIfAborted(exec.signal)
          if ('error' in resolved) throw new Error(`target Session cannot be resumed: ${resolved.error.code}`)
          target = resolved.agent
        }
        if (delivery === 'inject') target.inject(message)
        else if (delivery === 'steer') target.steer(message)
        else target.followup(message)
      } catch (error) {
        await store.mutate(draft => {
          const row = draft.relays.find(item => item.id === requestId)
          if (row !== undefined) {
            row.status = 'failed'
            row.error = error instanceof Error ? error.message : String(error)
            row.updatedAt = Date.now()
          }
          appendEvent(draft, 'relay.failed', sender.id, { id: requestId, error: row?.error ?? String(error) })
        }).catch(auditError => ctx.logger?.warn?.(`agent-bus: failed to record Relay failure: ${String(auditError)}`))
        if (error?.code === 'RELAY_TARGET_NOT_LIVE') {
          return {
            accepted: false,
            blocked: true,
            reason: 'target-not-live',
            relayId: requestId,
            messageId,
            targetSessionId: targetId,
            delivery,
            auditPersisted: true,
          }
        }
        throw error
      }

      const receipt = {
        accepted: true,
        relayId: requestId,
        messageId,
        targetSessionId: targetId,
        delivery,
        auditPersisted: true,
      }
      try {
        await store.mutate(draft => {
          const now = Date.now()
          const row = draft.relays.find(item => item.id === requestId)
          if (row !== undefined) {
            row.status = 'accepted'
            row.updatedAt = now
            if (row.messageClass === 'silence') {
              const silence = createSilence({
                id: `silence-${randomUUID()}`,
                from: targetId,
                to: String(sender.id),
                reason: 'relay-stop-directive',
                now,
                ttlMs: guardConfig.silenceMs,
              })
              draft.silences = [
                ...(draft.silences ?? []).filter(item => !(item.from === silence.from && item.to === silence.to)),
                silence,
              ]
              appendEvent(draft, 'relay.silence', sender.id, {
                to: targetId,
                reason: silence.reason,
                expiresAt: silence.expiresAt,
              })
            }
          }
          appendEvent(draft, 'relay.accepted', sender.id, { id: requestId, messageId, to: targetId, delivery })
        })
      } catch (error) {
        receipt.auditPersisted = false
        unsettledReceipts.set(requestId, receipt)
        unsettledFingerprints.set(requestId, requestFingerprint)
        ctx.logger?.warn?.(`agent-bus: Relay delivered but audit update failed: ${String(error)}`)
      }
      return receipt
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'relay_ack',
    description: 'Record a structured, non-waking Relay acknowledgement or decision. Duplicate decisions are idempotent; conflicting decisions for the same request are rejected.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['target_session_id', 'request_id', 'decision'],
      properties: {
        target_session_id: { type: 'string', description: 'Exact target Session id from relay_sessions.' },
        request_id: { type: 'string', description: 'Relay request being acknowledged.' },
        decision: { type: 'string', enum: ['accepted', 'rejected', 'stopped', 'done', 'needs-info'] },
        note: { type: 'string', description: 'Optional short structured note; never wakes the target.' },
      },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      required: ['accepted', 'ackId', 'targetSessionId', 'requestId', 'decision', 'delivered', 'auditPersisted'],
      properties: {
        accepted: { type: 'boolean' },
        blocked: { type: 'boolean' },
        reason: { type: 'string' },
        ackId: { type: 'string' },
        targetSessionId: { type: 'string' },
        requestId: { type: 'string' },
        decision: { type: 'string', enum: ['accepted', 'rejected', 'stopped', 'done', 'needs-info'] },
        delivered: { type: 'boolean' },
        auditPersisted: { type: 'boolean' },
      },
    }),
    async execute(args, exec) {
      const sender = callingAgent(exec, 'relay_ack')
      throwIfAborted(exec.signal)
      const targetId = requireText(args.target_session_id, 'target_session_id', 512)
      const requestId = requireText(args.request_id, 'request_id', 512)
      const decision = args.decision
      if (!['accepted', 'rejected', 'stopped', 'done', 'needs-info'].includes(decision)) {
        throw new Error('decision must be accepted, rejected, stopped, done, or needs-info')
      }
      const note = typeof args.note === 'string' && args.note.trim().length > 0 ? args.note.trim() : undefined
      if (note !== undefined && note.length > 1_000) throw new Error('note must be at most 1000 characters')
      if (targetId === String(sender.id)) throw new Error('Relay acknowledgement target must be a different Session')

      const visible = await visibleSessions(exec.signal)
      const targetSummary = visible.find(item => String(item.sessionId) === targetId)
      if (targetSummary === undefined) throw new Error(`target Session not found or not visible: ${targetId}`)
      if (targetSummary.origin === 'subagent') {
        throw new Error('subagent Sessions use subagent messaging; Relay targets independent ordinary Sessions')
      }
      if (relayScope === 'workspace') {
        const senderCwd = ctx.workingDirectory.get(sender.session)
        const targetCwd = await effectiveCwd(targetId, undefined, exec.signal)
        if (!sameWorkspace(targetCwd, senderCwd)) {
          throw new Error('target Session is outside the caller workspace; relayScope is workspace')
        }
      }

      const key = `${sender.id}:${targetId}:${requestId}`
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([String(sender.id), targetId, requestId, decision, note ?? '']))
        .digest('hex')
      const prior = store.getState().acks.find(ack => ack.id === key)
      if (prior !== undefined && prior.fingerprint !== undefined && prior.fingerprint !== fingerprint) {
        throw new Error('Relay acknowledgement conflicts with a different decision or note for the same request')
      }
      if (prior !== undefined) {
        return {
          accepted: true,
          ackId: prior.id,
          targetSessionId: prior.to,
          requestId: prior.requestId,
          decision: prior.decision,
          delivered: prior.delivered ?? false,
          auditPersisted: true,
        }
      }

      const reservation = await store.mutate(draft => {
        const now = Date.now()
        const existing = draft.acks.find(ack => ack.id === key)
        if (existing !== undefined) {
          if (existing.fingerprint !== undefined && existing.fingerprint !== fingerprint) {
            const error = new Error('Relay acknowledgement conflicts with a different decision or note for the same request')
            error.code = 'RELAY_ACK_CONFLICT'
            throw error
          }
          return { kind: 'existing', ack: existing }
        }
        const recent = draft.acks.filter(ack => ack.from === String(sender.id) && ack.createdAt >= now - guardConfig.ackWindowMs)
        if (recent.length >= guardConfig.maxAcksPerWindow) {
          appendEvent(draft, 'relay.ack_blocked', sender.id, { to: targetId, requestId, decision, reason: 'ack-rate-limit' })
          return { kind: 'blocked' }
        }
        const recentPairAcks = recent.filter(ack => ack.to === targetId)
        if (recentPairAcks.length >= guardConfig.maxPairAcksPerWindow) {
          appendEvent(draft, 'relay.ack_blocked', sender.id, { to: targetId, requestId, decision, reason: 'ack-pair-rate-limit' })
          return { kind: 'blocked' }
        }
        const ack = {
          id: key,
          from: String(sender.id),
          to: targetId,
          requestId,
          decision,
          note,
          fingerprint,
          delivered: false,
          createdAt: now,
        }
        draft.acks.push(ack)
        appendEvent(draft, 'relay.ack', sender.id, { id: key, to: targetId, requestId, decision })
        return { kind: 'reserved', ack }
      })

      if (reservation.kind === 'blocked') {
        return {
          accepted: false,
          blocked: true,
          reason: 'ack-rate-limit',
          ackId: key,
          targetSessionId: targetId,
          requestId,
          decision,
          delivered: false,
          auditPersisted: true,
        }
      }

      const ack = reservation.ack
      let delivered = ack.delivered ?? false
      if (!delivered) {
        const target = ctx.agents.get(targetId)
        if (target !== undefined) {
          try {
            const title = await ctx.sessionQuery.readTitle(sender.id, exec.signal).catch(() => undefined)
            const message = createRelayAckMessage({
              messageId: `relay-ack-${randomUUID()}`,
              senderSessionId: String(sender.id),
              senderName: title?.title ?? String(sender.id),
              requestId,
              decision,
              note,
            })
            target.inject(message)
            delivered = true
            await store.mutate(draft => {
              const row = draft.acks.find(item => item.id === key)
              if (row !== undefined) row.delivered = true
              appendEvent(draft, 'relay.ack_delivered', sender.id, { id: key, to: targetId, requestId, decision })
            })
          } catch (error) {
            ctx.logger?.warn?.(`agent-bus: failed to inject structured Relay acknowledgement: ${String(error)}`)
          }
        }
      }

      return {
        accepted: true,
        ackId: ack.id,
        targetSessionId: ack.to,
        requestId: ack.requestId,
        decision: ack.decision,
        delivered,
        auditPersisted: true,
      }
    },
  }))

  scheduleExpiry()

  return async () => {
    if (disposed) return
    disposed = true
    if (expiryTimer !== undefined) clearTimeout(expiryTimer)
    for (const dispose of disposers.reverse()) {
      try {
        await dispose?.()
      } catch (error) {
        ctx.logger?.warn?.(`agent-bus: disposer failed: ${String(error)}`)
      }
    }
    await store.close()
  }
}
