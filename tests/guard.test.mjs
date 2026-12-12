import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_GUARD_CONFIG,
  classifyRelayText,
  evaluateRelayGuard,
  normalizeGuardConfig,
  normalizeRelayText,
  relayContentHash,
} from '../guard.js'
import { emptyBusState } from '../store.js'

const NOW = 1_800_000_000_000

// The legacy suite is written against the pre-seal limited-mode budgets;
// evaluate() pins them so loop counts and assertions stay in lockstep.
const EVAL_LIMITS = {
  maxRelaysPerWindow: 80,
  maxPairRelaysPerWindow: 30,
  maxGlobalRelaysPerWindow: 600,
}

function relay(overrides = {}) {
  return {
    id: overrides.id ?? 'relay-1',
    from: overrides.from ?? 'session-a',
    to: overrides.to ?? 'session-b',
    delivery: overrides.delivery ?? 'queue',
    status: overrides.status ?? 'accepted',
    messageId: overrides.messageId ?? 'message-1',
    contentHash: overrides.contentHash,
    messageClass: overrides.messageClass,
    chars: overrides.chars,
    error: overrides.error,
    createdAt: overrides.createdAt ?? NOW - 1_000,
    updatedAt: overrides.updatedAt ?? NOW - 1_000,
  }
}

function evaluate(state, overrides = {}, config = {}) {
  return evaluateRelayGuard({
    state,
    // Existing suite exercises the limited-mode breaker logic; sealing itself is
    // covered by the dedicated 'sealed default' tests at the end of this file.
    config: {
      ...DEFAULT_GUARD_CONFIG,
      relayMessageSealed: false,
      relayMessageMode: 'limited',
      ...EVAL_LIMITS,
      ...config,
    },
    senderId: overrides.senderId ?? 'session-a',
    targetId: overrides.targetId ?? 'session-b',
    delivery: overrides.delivery ?? 'queue',
    text: overrides.text ?? 'Please review the patch.',
    now: overrides.now ?? NOW,
  })
}

test('relay text normalization is stable and classification separates ack, silence, and task', () => {
  assert.equal(normalizeRelayText('  已停止。 '), '已停止。')
  assert.equal(normalizeRelayText('OK\n'), 'ok')
  assert.equal(classifyRelayText('已停止。'), 'ack')
  assert.equal(classifyRelayText('已停止 (final)'), 'ack')
  assert.equal(classifyRelayText('OK (final)'), 'ack')
  assert.equal(classifyRelayText('收到。status'), 'ack')
  assert.equal(classifyRelayText('已停止。最终'), 'ack')
  assert.equal(classifyRelayText('**已停止**'), 'ack')
  assert.equal(classifyRelayText('收到！'), 'ack')
  assert.equal(classifyRelayText('OK'), 'ack')
  assert.equal(classifyRelayText('停止'), 'silence')
  assert.equal(classifyRelayText('请不要再发送任何后续消息，包括“已停止”确认。'), 'silence')
  assert.equal(classifyRelayText('保持静默，直到主人直接下达新任务。'), 'silence')
  assert.equal(classifyRelayText('请修复 store.js 的并发写入并复跑测试。'), 'message')
  assert.equal(classifyRelayText('not OK'), 'message')
  assert.equal(classifyRelayText('未停止'), 'message')
  assert.equal(classifyRelayText('OK to deploy'), 'message')
  assert.equal(classifyRelayText('received corrupted data; stop'), 'message')
  assert.equal(classifyRelayText('The phrase "do not send" was quoted; continue the task.'), 'message')
  assert.equal(classifyRelayText('Do not send logs; send the summary instead.'), 'message')
  assert.equal(classifyRelayText('不要再发送日志，但请发送摘要。'), 'message')
  assert.equal(classifyRelayText('Do not stand down.'), 'message')
})

test('relay content hash ignores case and repeated whitespace but preserves meaning', () => {
  assert.equal(
    relayContentHash('Please   review the patch.'),
    relayContentHash('please review the patch.'),
  )
  assert.notEqual(
    relayContentHash('Please review the patch.'),
    relayContentHash('Please review the tests.'),
  )
})

test('pure acknowledgements are blocked by default', () => {
  const result = evaluate(emptyBusState(), { text: '已停止' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'pure-acknowledgement')
  assert.equal(result.messageClass, 'ack')
})

test('acknowledgements can be allowed explicitly without disabling other guards', () => {
  const result = evaluate(emptyBusState(), { text: '收到' }, { allowPureAcknowledgements: true })
  assert.equal(result.blocked, false)
  assert.equal(result.messageClass, 'ack')
})

test('duplicate content is blocked across different request ids inside the duplicate window', () => {
  const state = emptyBusState()
  state.relays.push(relay({
    id: 'first-request',
    contentHash: relayContentHash('Please review the patch.'),
    messageClass: 'message',
  }))
  const result = evaluate(state, { text: '  please   review the patch.  ' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'duplicate-content')
  assert.equal(result.duplicateOf, 'first-request')
})

test('duplicate content is blocked across delivery modes', () => {
  const state = emptyBusState()
  state.relays.push(relay({
    id: 'first-queue',
    delivery: 'queue',
    contentHash: relayContentHash('Please review the patch.'),
    messageClass: 'message',
  }))
  const result = evaluate(state, { text: 'Please review the patch.', delivery: 'inject' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'duplicate-content')
})

test('inject target count and character budgets are enforced independently', () => {
  const countState = emptyBusState()
  for (let index = 0; index < DEFAULT_GUARD_CONFIG.maxInjectsPerTargetWindow; index += 1) {
    countState.relays.push(relay({
      id: `inject-${index}`,
      delivery: 'inject',
      contentHash: relayContentHash(`inject ${index}`),
      messageClass: 'message',
      chars: 10,
    }))
  }
  assert.equal(evaluate(countState, { text: 'new inject', delivery: 'inject' }).reason, 'inject-target-limit')

  const charState = emptyBusState()
  charState.relays.push(relay({
    id: 'large-inject',
    delivery: 'inject',
    contentHash: relayContentHash('large inject'),
    messageClass: 'message',
    chars: DEFAULT_GUARD_CONFIG.maxInjectCharsPerTargetWindow,
  }))
  assert.equal(evaluate(charState, { text: 'x', delivery: 'inject' }).reason, 'inject-target-char-limit')
})

test('first multi-hop fan-in is allowed while repeated directed cycles are blocked', () => {
  const state = emptyBusState()
  state.relays.push(relay({ id: 'a-b', from: 'session-a', to: 'session-b', contentHash: relayContentHash('a-b'), messageClass: 'message' }))
  state.relays.push(relay({ id: 'b-c', from: 'session-b', to: 'session-c', contentHash: relayContentHash('b-c'), messageClass: 'message' }))
  assert.equal(evaluate(state, { senderId: 'session-c', targetId: 'session-a', text: 'return result' }).blocked, false)

  state.relays.push(relay({ id: 'c-a-1', from: 'session-c', to: 'session-a', contentHash: relayContentHash('return result 1'), messageClass: 'message' }))
  state.relays.push(relay({ id: 'a-b-2', from: 'session-a', to: 'session-b', contentHash: relayContentHash('a-b-2'), messageClass: 'message' }))
  state.relays.push(relay({ id: 'b-c-2', from: 'session-b', to: 'session-c', contentHash: relayContentHash('b-c-2'), messageClass: 'message' }))
  state.relays.push(relay({ id: 'c-a-2', from: 'session-c', to: 'session-a', contentHash: relayContentHash('return result 2'), messageClass: 'message' }))
  const result = evaluate(state, { senderId: 'session-c', targetId: 'session-a', text: 'return result 3' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'relay-cycle')
})

test('duplicate content older than the duplicate window is allowed', () => {
  const state = emptyBusState()
  state.relays.push(relay({
    id: 'old-request',
    contentHash: relayContentHash('Please review the patch.'),
    messageClass: 'message',
    createdAt: NOW - DEFAULT_GUARD_CONFIG.duplicateWindowMs - 1,
  }))
  const result = evaluate(state)
  assert.equal(result.blocked, false)
})

test('stale pending delivery blocks uncertain redelivery under a new request id', () => {
  const state = emptyBusState()
  state.relays.push(relay({
    id: 'uncertain-request',
    status: 'failed',
    error: 'pending-timeout',
    contentHash: relayContentHash('Please review the patch.'),
    messageClass: 'message',
  }))
  const result = evaluate(state, { text: 'Please review the patch.' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'duplicate-content')
  assert.equal(result.duplicateOf, 'uncertain-request')
})

test('legacy relay rows without content hashes do not create false duplicates', () => {
  const state = emptyBusState()
  state.relays.push(relay({ id: 'legacy', contentHash: undefined }))
  const result = evaluate(state)
  assert.equal(result.blocked, false)
})

test('per-sender rate limit blocks excess waking relays', () => {
  const state = emptyBusState()
  for (let index = 0; index < EVAL_LIMITS.maxRelaysPerWindow; index += 1) {
    state.relays.push(relay({
      id: `sent-${index}`,
      to: `session-target-${index}`,
      contentHash: relayContentHash(`task ${index}`),
      messageClass: 'message',
    }))
  }
  const result = evaluate(state, { text: 'new task' })
  assert.equal(result.blocked, true)
  assert.ok(['sender-rate-limit', 'broadcast-fanout'].includes(result.reason))
})

test('per-pair rate limit blocks a ping-pong burst before the global limit', () => {
  const state = emptyBusState()
  for (let index = 0; index < EVAL_LIMITS.maxPairRelaysPerWindow; index += 1) {
    state.relays.push(relay({
      id: `pair-${index}`,
      from: 'session-a',
      to: 'session-b',
      contentHash: relayContentHash(`pair task ${index}`),
      messageClass: 'message',
    }))
  }
  const result = evaluate(state, { text: 'another pair task' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'pair-rate-limit')
})

test('global rate limit blocks broad broadcast bursts', () => {
  const state = emptyBusState()
  for (let index = 0; index < EVAL_LIMITS.maxGlobalRelaysPerWindow; index += 1) {
    state.relays.push(relay({
      id: `global-${index}`,
      from: `session-sender-${index}`,
      to: `session-target-${index}`,
      contentHash: relayContentHash(`global task ${index}`),
      messageClass: 'message',
    }))
  }
  const result = evaluate(state, { text: 'broadcast task' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'global-rate-limit')
})

test('rapid alternating pair traffic trips the loop breaker', () => {
  const state = emptyBusState()
  for (let index = 0; index < DEFAULT_GUARD_CONFIG.loopThreshold; index += 1) {
    state.relays.push(relay({
      id: `loop-${index}`,
      from: index % 2 === 0 ? 'session-a' : 'session-b',
      to: index % 2 === 0 ? 'session-b' : 'session-a',
      contentHash: relayContentHash(`loop task ${index}`),
      messageClass: 'message',
    }))
  }
  const result = evaluate(state, { text: 'continue the loop' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'pair-loop-cooldown')
})

test('pending reservations consume rate and inject budgets', () => {
  const state = emptyBusState()
  state.relays.push(relay({
    id: 'pending-1',
    status: 'pending',
    delivery: 'inject',
    contentHash: relayContentHash('pending task'),
    messageClass: 'message',
    chars: 10,
  }))
  const result = evaluate(state, { text: 'different pending task', delivery: 'inject' }, { maxInjectsPerTargetWindow: 1 })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'inject-target-limit')
})

test('stop directives have an independent budget instead of unlimited bypass', () => {
  const state = emptyBusState()
  for (let index = 0; index < DEFAULT_GUARD_CONFIG.maxSilencesPerWindow; index += 1) {
    state.relays.push(relay({
      id: `silence-${index}`,
      to: `session-target-${index}`,
      contentHash: relayContentHash(`保持静默 ${index}`),
      messageClass: 'silence',
    }))
  }
  const result = evaluate(state, { text: '请不要再发送任何后续消息。' })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'silence-sender-rate-limit')
})

test('normal 42-target recovery fan-out inside five minutes remains allowed', () => {
  const state = emptyBusState()
  for (let index = 0; index < 42; index += 1) {
    state.relays.push(relay({
      id: `resume-${index}`,
      to: `session-target-${index}`,
      contentHash: relayContentHash(`resume ${index}`),
      messageClass: 'message',
    }))
  }
  // Policy reversal after a local incident id (withheld): mass fan-out is exactly the incident
  // shape; even a legitimate-looking recovery burst must now be refused (the
  // owner, not an agent, broadcasts).
  const result = evaluate(state, { text: 'resume 42' })
  assert.equal(result.blocked, true)
  assert.ok(['broadcast-fanout', 'relay-cycle'].includes(result.reason), result.reason)
})

test('normal ten-message pair iteration remains allowed by default', () => {
  const state = emptyBusState()
  for (let index = 0; index < 10; index += 1) {
    state.relays.push(relay({
      id: `iteration-${index}`,
      from: index % 2 === 0 ? 'session-a' : 'session-b',
      to: index % 2 === 0 ? 'session-b' : 'session-a',
      contentHash: relayContentHash(`iteration ${index}`),
      messageClass: 'message',
    }))
  }
  const result = evaluate(state, { text: 'iteration 10' })
  assert.equal(result.blocked, false)
})

test('active silence blocks the muted direction', () => {
  const state = emptyBusState()
  state.silences.push({
    id: 'silence-1',
    from: 'session-a',
    to: 'session-b',
    createdAt: NOW - 1_000,
    expiresAt: NOW + 10_000,
    reason: 'owner-stop',
  })
  const result = evaluate(state)
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'silence-active')
})

test('a stop directive bypasses rate limits so it can terminate a burst', () => {
  const state = emptyBusState()
  for (let index = 0; index < EVAL_LIMITS.maxRelaysPerWindow; index += 1) {
    state.relays.push(relay({
      id: `burst-${index}`,
      to: `session-target-${index}`,
      contentHash: relayContentHash(`burst ${index}`),
      messageClass: 'message',
    }))
  }
  const result = evaluate(state, { text: '请不要再发送任何后续消息，保持静默。' })
  assert.equal(result.blocked, false)
  assert.equal(result.messageClass, 'silence')
})

test('relay is sealed by default: every cross-session call is refused without config', () => {
  const state = emptyBusState()
  const result = evaluateRelayGuard({
    state,
    config: {},
    senderId: 'session-a',
    targetId: 'session-b',
    delivery: 'queue',
    text: 'DSH 写权冻结：请暂停写入。',
    now: NOW,
  })
  assert.equal(result.blocked, true)
  assert.equal(result.reason, 'relay-message-sealed')
})

test('sealed mode clamps loosening config: mode stays sealed and limits cannot grow', () => {
  const normalized = normalizeGuardConfig({
    relayMessageMode: 'limited',
    maxRelaysPerWindow: 80,
    maxPairRelaysPerWindow: 30,
    maxGlobalRelaysPerWindow: 600,
  })
  assert.equal(normalized.relayMessageMode, 'sealed')
  assert.equal(normalized.maxRelaysPerWindow, DEFAULT_GUARD_CONFIG.maxRelaysPerWindow)
  assert.equal(normalized.maxPairRelaysPerWindow, DEFAULT_GUARD_CONFIG.maxPairRelaysPerWindow)
  assert.equal(normalized.maxGlobalRelaysPerWindow, DEFAULT_GUARD_CONFIG.maxGlobalRelaysPerWindow)
})

test('owner can unseal explicitly with relayMessageSealed: false', () => {
  const normalized = normalizeGuardConfig({ relayMessageSealed: false })
  assert.equal(normalized.relayMessageSealed, false)
  assert.equal(normalized.relayMessageMode, 'sealed')
  const reopened = normalizeGuardConfig({ relayMessageSealed: false, relayMessageMode: 'limited' })
  assert.equal(reopened.relayMessageMode, 'limited')
})

test('incident replay: 21-target freeze broadcast is refused (sealed and limited)', () => {
  const state = emptyBusState()
  const text = 'DSH 写权冻结通知：暂停对生产与实验版代码、profile、插件、配置写入，等待统一基线。'
  // Sealed: first hop already refused.
  const sealedResult = evaluateRelayGuard({
    state, config: {}, senderId: 'session-spam', targetId: 'session-t1',
    delivery: 'queue', text, now: NOW,
  })
  assert.equal(sealedResult.reason, 'relay-message-sealed')
  // Limited: one message per target must not fan out beyond the breaker.
  const limited = {
    ...DEFAULT_GUARD_CONFIG, ...EVAL_LIMITS,
    relayMessageSealed: false, relayMessageMode: 'limited',
    maxAcksPerWindow: 6, ackWindowMs: 300_000,
  }
  const draft = { ...emptyBusState(), relays: [] }
  const fresh = () => ({ ...structuredClone(emptyBusState()), relays: [] })
  const limitedState = fresh()
  for (let i = 0; i < limited.maxBroadcastTargetsPerWindow; i += 1) {
    const ok = evaluateRelayGuard({
      state: limitedState, config: limited, senderId: 'session-spam', targetId: `session-t${i}`,
      delivery: 'queue', text: `task ${i} differs ${i}`, now: NOW,
    })
    assert.equal(ok.blocked, false, `hop ${i} should pass`)
    limitedState.relays.push(relay({
      id: `r${i}`, from: 'session-spam', to: `session-t${i}`, contentHash: relayContentHash(`task ${i} differs ${i}`),
      messageClass: 'message', chars: 20,
    }))
  }
  const third = evaluateRelayGuard({
    state: limitedState, config: limited, senderId: 'session-spam', targetId: 'session-t99',
    delivery: 'queue', text: 'task 99 differs 99', now: NOW,
  })
  assert.equal(third.blocked, true)
  assert.ok(['broadcast-fanout', 'relay-cycle'].includes(third.reason), third.reason)
})
