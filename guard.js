/** Deterministic Relay anti-spam guards. No delivery or I/O happens here. */

import { createHash } from 'node:crypto'

export const DEFAULT_GUARD_CONFIG = Object.freeze({
  // INCIDENT (local id withheld): an agent fan-out broadcast "freeze" notice to 21
  // independent Sessions inside two minutes (one message per target slipped past
  // every per-pair limit). Cross-session wake delivery is sealed by default now.
  relayMessageMode: 'sealed',
  defaultDelivery: 'inject',
  maxRelaysPerWindow: 8,
  maxPairRelaysPerWindow: 4,
  maxGlobalRelaysPerWindow: 40,
  maxBroadcastTargetsPerWindow: 2,
  broadcastWindowMs: 3_600_000,
  maxInjectsPerTargetWindow: 32,
  maxInjectCharsPerTargetWindow: 128_000,
  injectWindowMs: 300_000,
  relayWindowMs: 300_000,
  duplicateWindowMs: 600_000,
  loopThreshold: 20,
  loopWindowMs: 600_000,
  loopCooldownMs: 120_000,
  maxCycleHops: 4,
  cycleRepeatThreshold: 2,
  maxSilencesPerWindow: 3,
  maxPairSilencesPerWindow: 2,
  maxGlobalSilencesPerWindow: 10,
  silenceWindowMs: 300_000,
  silenceMs: 1_800_000,
  maxAcksPerWindow: 6,
  maxPairAcksPerWindow: 2,
  ackWindowMs: 300_000,
  allowPureAcknowledgements: false,
})

const DELIVERY_MODES = new Set(['queue', 'steer', 'inject'])
const RELAY_MESSAGE_MODES = new Set(['sealed', 'limited'])

const ACK_COMPACT = new Set([
  '好', '好的', '明白', '明白了', '收到', '已收到', '已读', '确认', '已确认',
  '了解', '知道了', '知道', 'ok', 'okay', 'k', '嗯', '嗯嗯',
  '已停止', '已停下', '已经停止', '已终止', '已关闭', '已收口',
  '保持静默', '继续静默', '不再发送', '不会回复', '不再回复',
  '无需进一步操作', '没有更多操作', '本会话不再采取额外动作',
])

export function normalizeRelayText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

function compactForClassification(value) {
  return normalizeRelayText(value).replace(/[\s\p{P}\p{S}]+/gu, '')
}

const ACK_DECORATIONS = ['final', 'status', 'done', 'ack', 'acknowledged', '最终', '状态', '回执', '完毕', '完成']

function stripAckDecorations(value) {
  let current = value
  for (;;) {
    let changed = false
    for (const suffix of ACK_DECORATIONS) {
      if (current.endsWith(suffix)) {
        const base = current.slice(0, -suffix.length)
        if (ACK_COMPACT.has(base)) {
          current = base
          changed = true
          break
        }
      }
    }
    if (!changed) return current
  }
}

function withoutQuotedText(value) {
  return value
    .replace(/"[^"]*"/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/'[^']*'/g, ' ')
    .replace(/‘[^’]*’/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ')
}

export function classifyRelayText(value) {
  const text = normalizeRelayText(value)
  const compact = stripAckDecorations(compactForClassification(text))
  const unquoted = withoutQuotedText(text)
  if (/do not stand[\s-]?down|不要(?:进入)?stand[\s-]?down/i.test(unquoted)) return 'message'
  if (
    /^(?:停止|停下|住手|stop)[。.!！,，\s]*$/.test(unquoted)
    || /(?:不要|请勿|禁止)(?:再)?(?:发送|回复|回应)(?:任何)?(?:后续)?(?:消息|信息|留言|messages?)/i.test(unquoted)
    || /(?:保持|维持|进入)(?:静默|沉默)/i.test(unquoted)
    || /(?:remain|stay)(?:\s+in)?\s+silent/i.test(unquoted)
    || /stand[\s-]?down/i.test(unquoted)
    || /no further messages?/i.test(unquoted)
    || /do not (?:send|reply|respond)(?: any)?(?: further)? messages?/i.test(unquoted)
    || /^do not (?:reply|respond)[。.!！,，\s]*$/i.test(unquoted)
    || /(?:只|仅)(?:能|可)?(?:回复|回应).{0,30}(?:已停止|stopped)/i.test(unquoted)
  ) {
    return 'silence'
  }
  if (ACK_COMPACT.has(compact) || /^已读(?:最终)?standdown/.test(compact)) return 'ack'
  return 'message'
}

function normalizeRelayFingerprint(value) {
  return normalizeRelayText(value)
    .replace(/[.,!?;:，。！？；：、…“”‘’'"`*()[\]{}<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function relayContentHash(value) {
  return createHash('sha256').update(normalizeRelayFingerprint(value)).digest('hex')
}

export function normalizeGuardConfig(config = {}) {
  const integer = (value, fallback, minimum, maximum) => Number.isSafeInteger(value)
    ? Math.min(maximum, Math.max(minimum, value))
    : fallback
  // Owner hard floor (2026-12-07): unless the owner explicitly unseals in the
  // profile patch (relayMessageSealed: false), the seal is absolute — a stale or
  // hand-written config can only keep it on, never loosen it, and per-window
  // limits cannot exceed the conservative sealed-era defaults.
  const sealed = typeof config.relayMessageSealed === 'boolean' ? config.relayMessageSealed : true
  if (sealed) {
    const clamped = { ...config, relayMessageMode: 'sealed', relayMessageSealed: false }
    for (const key of ['maxRelaysPerWindow', 'maxPairRelaysPerWindow', 'maxGlobalRelaysPerWindow']) {
      clamped[key] = Math.min(integer(config[key], DEFAULT_GUARD_CONFIG[key], 1, 10_000), DEFAULT_GUARD_CONFIG[key])
    }
    return normalizeGuardConfigInner(clamped)
  }
  return normalizeGuardConfigInner(config)
}

function normalizeGuardConfigInner(config = {}) {
  const integer = (value, fallback, minimum, maximum) => Number.isSafeInteger(value)
    ? Math.min(maximum, Math.max(minimum, value))
    : fallback
  return {
    relayMessageSealed: false,
    relayMessageMode: RELAY_MESSAGE_MODES.has(config.relayMessageMode)
      ? config.relayMessageMode
      : DEFAULT_GUARD_CONFIG.relayMessageMode,
    defaultDelivery: DELIVERY_MODES.has(config.defaultDelivery) ? config.defaultDelivery : DEFAULT_GUARD_CONFIG.defaultDelivery,
    maxRelaysPerWindow: integer(config.maxRelaysPerWindow, DEFAULT_GUARD_CONFIG.maxRelaysPerWindow, 1, 10_000),
    maxPairRelaysPerWindow: integer(config.maxPairRelaysPerWindow, DEFAULT_GUARD_CONFIG.maxPairRelaysPerWindow, 1, 10_000),
    maxGlobalRelaysPerWindow: integer(config.maxGlobalRelaysPerWindow, DEFAULT_GUARD_CONFIG.maxGlobalRelaysPerWindow, 1, 100_000),
    maxBroadcastTargetsPerWindow: integer(config.maxBroadcastTargetsPerWindow, DEFAULT_GUARD_CONFIG.maxBroadcastTargetsPerWindow, 1, 10_000),
    broadcastWindowMs: integer(config.broadcastWindowMs, DEFAULT_GUARD_CONFIG.broadcastWindowMs, 1_000, 86_400_000),
    maxInjectsPerTargetWindow: integer(config.maxInjectsPerTargetWindow, DEFAULT_GUARD_CONFIG.maxInjectsPerTargetWindow, 1, 10_000),
    maxInjectCharsPerTargetWindow: integer(config.maxInjectCharsPerTargetWindow, DEFAULT_GUARD_CONFIG.maxInjectCharsPerTargetWindow, 1, 10_000_000),
    injectWindowMs: integer(config.injectWindowMs, DEFAULT_GUARD_CONFIG.injectWindowMs, 1_000, 86_400_000),
    relayWindowMs: integer(config.relayWindowMs, DEFAULT_GUARD_CONFIG.relayWindowMs, 1_000, 86_400_000),
    duplicateWindowMs: integer(config.duplicateWindowMs, DEFAULT_GUARD_CONFIG.duplicateWindowMs, 1_000, 86_400_000),
    loopThreshold: integer(config.loopThreshold, DEFAULT_GUARD_CONFIG.loopThreshold, 3, 10_000),
    loopWindowMs: integer(config.loopWindowMs, DEFAULT_GUARD_CONFIG.loopWindowMs, 1_000, 86_400_000),
    loopCooldownMs: integer(config.loopCooldownMs, DEFAULT_GUARD_CONFIG.loopCooldownMs, 1_000, 86_400_000),
    maxCycleHops: integer(config.maxCycleHops, DEFAULT_GUARD_CONFIG.maxCycleHops, 2, 20),
    cycleRepeatThreshold: integer(config.cycleRepeatThreshold, DEFAULT_GUARD_CONFIG.cycleRepeatThreshold, 1, 100),
    maxSilencesPerWindow: integer(config.maxSilencesPerWindow, DEFAULT_GUARD_CONFIG.maxSilencesPerWindow, 1, 10_000),
    maxPairSilencesPerWindow: integer(config.maxPairSilencesPerWindow, DEFAULT_GUARD_CONFIG.maxPairSilencesPerWindow, 1, 10_000),
    maxGlobalSilencesPerWindow: integer(config.maxGlobalSilencesPerWindow, DEFAULT_GUARD_CONFIG.maxGlobalSilencesPerWindow, 1, 100_000),
    silenceWindowMs: integer(config.silenceWindowMs, DEFAULT_GUARD_CONFIG.silenceWindowMs, 1_000, 86_400_000),
    silenceMs: integer(config.silenceMs, DEFAULT_GUARD_CONFIG.silenceMs, 1_000, 86_400_000),
    maxAcksPerWindow: integer(config.maxAcksPerWindow, DEFAULT_GUARD_CONFIG.maxAcksPerWindow, 1, 10_000),
    maxPairAcksPerWindow: integer(config.maxPairAcksPerWindow, DEFAULT_GUARD_CONFIG.maxPairAcksPerWindow, 1, 10_000),
    ackWindowMs: integer(config.ackWindowMs, DEFAULT_GUARD_CONFIG.ackWindowMs, 1_000, 86_400_000),
    allowPureAcknowledgements: typeof config.allowPureAcknowledgements === 'boolean'
      ? config.allowPureAcknowledgements
      : DEFAULT_GUARD_CONFIG.allowPureAcknowledgements,
  }
}

function budgetRelays(state, now) {
  return (state.relays ?? []).filter(relay => (
    (relay.status === 'accepted' || relay.status === 'pending') && relay.createdAt <= now
  ))
}

function activeSilence(state, from, to, now) {
  return (state.silences ?? []).find(silence => (
    silence.from === from
    && silence.to === to
    && silence.expiresAt > now
  ))
}

function samePair(left, right) {
  return (left.from === right.from && left.to === right.to)
    || (left.from === right.to && left.to === right.from)
}

function injectBudgetReason(state, targetId, text, config, now) {
  const injects = budgetRelays(state, now).filter(relay => (
    relay.to === targetId
    && relay.delivery === 'inject'
    && relay.createdAt >= now - config.injectWindowMs
  ))
  if (injects.length >= config.maxInjectsPerTargetWindow) return 'inject-target-limit'
  const chars = injects.reduce((total, relay) => total + (relay.chars ?? 0), 0)
  if (chars + text.length > config.maxInjectCharsPerTargetWindow) return 'inject-target-char-limit'
  return undefined
}

function directionChanges(rows) {
  let changes = 0
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index - 1].from !== rows[index].from) changes += 1
  }
  return changes
}

function hasDirectedCyclePath(rows, startId, endId, maxHops) {
  const adjacency = new Map()
  for (const row of rows) {
    const list = adjacency.get(row.from) ?? []
    list.push(row.to)
    adjacency.set(row.from, list)
  }
  const queue = [{ id: startId, hops: 0, nodes: [startId] }]
  const visited = new Set()
  while (queue.length > 0) {
    const current = queue.shift()
    if (current.id === endId && current.hops >= 2 && new Set(current.nodes).size >= 3) return true
    if (current.hops >= maxHops) continue
    for (const next of adjacency.get(current.id) ?? []) {
      const nodes = [...current.nodes, next]
      const key = `${next}:${current.hops + 1}:${[...new Set(nodes)].sort().join(',')}`
      if (visited.has(key)) continue
      visited.add(key)
      queue.push({ id: next, hops: current.hops + 1, nodes })
    }
  }
  return false
}

/**
 * Evaluate all non-I/O guards against a consistent state snapshot.
 * The caller must run this inside the same serialized mutation that reserves
 * the pending Relay, otherwise concurrent calls can both pass.
 */
export function evaluateRelayGuard({
  state,
  config,
  senderId,
  targetId,
  delivery,
  text,
  now,
}) {
  const resolved = normalizeGuardConfig(config)
  const messageClass = classifyRelayText(text)
  const contentHash = relayContentHash(text)
  const base = { blocked: false, messageClass, contentHash }

  // Sealed mode (default): agents may not relay to any other Session at all.
  // The owner's hard rule 2026-12-07: no agent may interrupt, wake, inject into,
  // or pollute another conversation, in any circumstance.
  if (resolved.relayMessageMode === 'sealed') {
    return { ...base, blocked: true, reason: 'relay-message-sealed' }
  }

  if (activeSilence(state, senderId, targetId, now) !== undefined) {
    return { ...base, blocked: true, reason: 'silence-active' }
  }

  if (messageClass === 'ack' && !resolved.allowPureAcknowledgements) {
    return { ...base, blocked: true, reason: 'pure-acknowledgement' }
  }

  const duplicate = (state.relays ?? []).find(relay => (
    (relay.status === 'accepted' || relay.status === 'pending' || (relay.status === 'failed' && relay.error === 'pending-timeout'))
    && relay.from === senderId
    && relay.to === targetId
    && relay.contentHash === contentHash
    && relay.createdAt >= now - resolved.duplicateWindowMs
  ))
  if (duplicate !== undefined) {
    return { ...base, blocked: true, reason: 'duplicate-content', duplicateOf: duplicate.id }
  }

  const recent = budgetRelays(state, now).filter(relay => relay.createdAt >= now - resolved.relayWindowMs)

  // Stop directives get a separate emergency budget so they can cut through a
  // burst, but they cannot bypass all limits or the inject character budget.
  if (messageClass === 'silence') {
    const silences = budgetRelays(state, now).filter(relay => (
      relay.messageClass === 'silence' && relay.createdAt >= now - resolved.silenceWindowMs
    ))
    if (silences.filter(relay => samePair(relay, { from: senderId, to: targetId })).length >= resolved.maxPairSilencesPerWindow) {
      return { ...base, blocked: true, reason: 'silence-pair-rate-limit' }
    }
    if (silences.filter(relay => relay.from === senderId).length >= resolved.maxSilencesPerWindow) {
      return { ...base, blocked: true, reason: 'silence-sender-rate-limit' }
    }
    if (silences.length >= resolved.maxGlobalSilencesPerWindow) {
      return { ...base, blocked: true, reason: 'silence-global-rate-limit' }
    }
    if (delivery === 'inject') {
      const reason = injectBudgetReason(state, targetId, text, resolved, now)
      if (reason !== undefined) return { ...base, blocked: true, reason }
    }
    return base
  }

  const recentPair = budgetRelays(state, now)
    .filter(relay => samePair(relay, { from: senderId, to: targetId }) && relay.createdAt >= now - resolved.loopWindowMs)
    .sort((left, right) => left.createdAt - right.createdAt)

  if (recentPair.length >= resolved.loopThreshold && directionChanges(recentPair) >= 2) {
    return { ...base, blocked: true, reason: 'pair-loop-cooldown' }
  }

  const cycleRows = budgetRelays(state, now).filter(relay => relay.createdAt >= now - resolved.loopWindowMs)
  const repeatedDirection = cycleRows.filter(relay => relay.from === senderId && relay.to === targetId).length
  if (
    repeatedDirection >= resolved.cycleRepeatThreshold
    && hasDirectedCyclePath(cycleRows, targetId, senderId, resolved.maxCycleHops)
  ) {
    return { ...base, blocked: true, reason: 'relay-cycle' }
  }

  if (delivery === 'inject') {
    const reason = injectBudgetReason(state, targetId, text, resolved, now)
    if (reason !== undefined) return { ...base, blocked: true, reason }
  }

  const pairCount = recent.filter(relay => samePair(relay, { from: senderId, to: targetId })).length
  if (pairCount >= resolved.maxPairRelaysPerWindow) {
    return { ...base, blocked: true, reason: 'pair-rate-limit' }
  }

  const senderCount = recent.filter(relay => relay.from === senderId).length
  if (senderCount >= resolved.maxRelaysPerWindow) {
    return { ...base, blocked: true, reason: 'sender-rate-limit' }
  }

  // Fan-out breaker: one message per target used to bypass every per-pair limit
  // (21 targets × 1 message was accepted in the 2026-12-07 incident). Count the
  // distinct targets this sender reached inside a long window instead.
  const fanoutRows = budgetRelays(state, now).filter(relay => (
    relay.from === senderId && relay.createdAt >= now - resolved.broadcastWindowMs
  ))
  const fanoutTargets = new Set(fanoutRows.map(relay => relay.to))
  if (!fanoutTargets.has(targetId) && fanoutTargets.size >= resolved.maxBroadcastTargetsPerWindow) {
    return { ...base, blocked: true, reason: 'broadcast-fanout' }
  }

  if (recent.length >= resolved.maxGlobalRelaysPerWindow) {
    return { ...base, blocked: true, reason: 'global-rate-limit' }
  }

  return base
}

export function createSilence({ id, from, to, reason, now, ttlMs }) {
  return {
    id,
    from,
    to,
    reason,
    createdAt: now,
    expiresAt: now + ttlMs,
  }
}
