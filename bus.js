/** Pure contracts and renderers for the three agent-bus channels. */

const DURATION_UNITS_MS = Object.freeze({
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
})

export const MIN_NOTICE_MS = 1_000
export const MAX_NOTICE_MS = 30 * 86_400_000
export const MAX_TIMER_DELAY_MS = 2_147_483_647

export function parseDuration(value) {
  const input = typeof value === 'string' ? value.trim().toLowerCase() : ''
  const match = /^(\d+)([smhd])$/.exec(input)
  if (match === null) {
    throw new Error('duration must look like 30s, 15m, 2h, or 7d')
  }
  const amount = Number(match[1])
  const unit = match[2]
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('duration must be a positive integer')
  }
  const milliseconds = amount * DURATION_UNITS_MS[unit]
  if (!Number.isSafeInteger(milliseconds) || milliseconds < MIN_NOTICE_MS || milliseconds > MAX_NOTICE_MS) {
    throw new Error('duration must be between 1 second and 30 days')
  }
  return milliseconds
}

export function boundedTimerDelay(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return 1
  return Math.min(Math.floor(milliseconds), MAX_TIMER_DELAY_MS)
}

export function requireText(value, label, maxChars) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must not be empty`)
  }
  const text = value.trim()
  if (text.length > maxChars) {
    throw new Error(`${label} must be at most ${maxChars} characters`)
  }
  return text
}

export function createNotice({ id, text, ttlMs, now, createdBy }) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_NOTICE_MS || ttlMs > MAX_NOTICE_MS) {
    throw new Error('notice ttl is outside the supported range')
  }
  return Object.freeze({
    id,
    text,
    createdAt: now,
    expiresAt: now + ttlMs,
    createdBy,
  })
}

export function createPolicy({ id, text, now, createdBy, previous = null }) {
  return Object.freeze({
    id,
    text,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    createdBy,
  })
}

export function activeNotices(notices, now = Date.now()) {
  if (!Array.isArray(notices)) return []
  return notices
    .filter(notice => notice && Number.isSafeInteger(notice.expiresAt) && notice.expiresAt > now)
    .slice()
    .sort((left, right) => left.createdAt - right.createdAt || String(left.id).localeCompare(String(right.id)))
}

export function noticeUsage(notices, now = Date.now()) {
  const active = activeNotices(notices, now)
  return {
    count: active.length,
    chars: active.reduce((total, notice) => total + notice.text.length, 0),
  }
}

export function renderNotices(notices, now = Date.now()) {
  const active = activeNotices(notices, now)
  if (active.length === 0) return ''
  const rows = active.map(notice => {
    const expiresAt = new Date(notice.expiresAt).toISOString()
    return `- [${notice.id}] expires ${expiresAt}: ${notice.text}`
  })
  return [
    'Temporary operational notices from the owner:',
    'These are short-term notices, not new tasks. Apply them only where relevant. Do not change the current objective or quality bar unless a notice explicitly requires it.',
    ...rows,
  ].join('\n')
}

export function renderPolicy(policy) {
  if (policy === null || policy === undefined) return ''
  return [
    'Owner-defined global policy (explicitly published; remains until cleared):',
    policy.text,
    'Apply this policy within the current task. Do not start unrelated work.',
  ].join('\n')
}

export function renderRelayProtocol() {
  return [
    'Inter-agent Relay protocol:',
    '- HARD RULE (owner, 2026-12-07): agents must never use Relay to send to, wake, steer, inject into, interrupt, or pollute any other conversation, in any circumstance. The bus is sealed by default and relay_message calls are refused mechanically; do not retry, and do not seek side channels (task board reruns, GUI automation, teammate tools) to reach other sessions.',
    '- End your turn and report to your own user instead. Only the owner may unseal the bus.',
    '- Relay is for actionable tasks or explicitly requested status, not conversation.',
    '- Never send pure acknowledgements such as “收到”, “OK”, or “已停止”; use relay_ack when a structured response is explicitly required.',
    '- If a Relay asks you to stop, remain silent, or send no further messages, do not reply.',
    '- Use inject for non-urgent context. Use queue only when the target must act, and steer only to interrupt incorrect in-flight behavior.',
    '- If no reply was explicitly requested, finish locally and do not Relay an acknowledgement.',
  ].join('\n')
}

export function createRelayMessage({ messageId, senderSessionId, senderName, text }) {
  const safeName = typeof senderName === 'string' && senderName.trim().length > 0
    ? senderName.trim()
    : senderSessionId
  return Object.freeze({
    id: messageId,
    role: 'user',
    source: Object.freeze({
      kind: 'agent-message',
      form: 'relay',
      senderSessionId,
    }),
    content: Object.freeze([
      Object.freeze({
        type: 'text',
        text: `Agent ${safeName} (${senderSessionId}) sent a message via Relay:\n${text}`,
      }),
    ]),
  })
}

export function createRelayAckMessage({ messageId, senderSessionId, senderName, requestId, decision, note }) {
  const safeName = typeof senderName === 'string' && senderName.trim().length > 0
    ? senderName.trim()
    : senderSessionId
  const suffix = typeof note === 'string' && note.trim().length > 0 ? `\nnote: ${note.trim()}` : ''
  return Object.freeze({
    id: messageId,
    role: 'user',
    source: Object.freeze({
      kind: 'agent-message',
      form: 'relay-ack',
      senderSessionId,
    }),
    content: Object.freeze([
      Object.freeze({
        type: 'text',
        text: `Agent ${safeName} (${senderSessionId}) sent a structured Relay acknowledgement:\nrequest_id: ${requestId}\ndecision: ${decision}${suffix}`,
      }),
    ]),
  })
}

export function publicBusState(state, now = Date.now()) {
  const notices = activeNotices(state.notices, now)
  return {
    notices: notices.map(notice => ({
      id: notice.id,
      text: notice.text,
      createdAt: new Date(notice.createdAt).toISOString(),
      expiresAt: new Date(notice.expiresAt).toISOString(),
      createdBy: notice.createdBy,
    })),
    policy: state.policy === null ? null : {
      id: state.policy.id,
      text: state.policy.text,
      createdAt: new Date(state.policy.createdAt).toISOString(),
      updatedAt: new Date(state.policy.updatedAt).toISOString(),
      createdBy: state.policy.createdBy,
    },
    recentRelays: state.relays.slice(-20).reverse().map(relay => ({
      id: relay.id,
      from: relay.from,
      to: relay.to,
      delivery: relay.delivery,
      status: relay.status,
      messageId: relay.messageId ?? null,
      createdAt: new Date(relay.createdAt).toISOString(),
      updatedAt: new Date(relay.updatedAt ?? relay.createdAt).toISOString(),
      error: relay.error ?? null,
    })),
    activeSilences: (state.silences ?? []).filter(silence => silence.expiresAt > now).map(silence => ({
      id: silence.id,
      from: silence.from,
      to: silence.to,
      reason: silence.reason,
      createdAt: new Date(silence.createdAt).toISOString(),
      expiresAt: new Date(silence.expiresAt).toISOString(),
    })),
    recentAcks: (state.acks ?? []).slice(-20).reverse().map(ack => ({
      id: ack.id,
      from: ack.from,
      to: ack.to,
      requestId: ack.requestId,
      decision: ack.decision,
      note: ack.note ?? null,
      createdAt: new Date(ack.createdAt).toISOString(),
    })),
    recentEvents: state.events.slice(-20).reverse().map(event => ({
      id: event.id,
      kind: event.kind,
      at: new Date(event.at).toISOString(),
      actor: event.actor,
      data: event.data,
    })),
  }
}
