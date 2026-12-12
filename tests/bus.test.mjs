import assert from 'node:assert/strict'
import test from 'node:test'
import {
  activeNotices,
  boundedTimerDelay,
  createNotice,
  createPolicy,
  createRelayAckMessage,
  createRelayMessage,
  parseDuration,
  renderNotices,
  renderPolicy,
  renderRelayProtocol,
  requireText,
} from '../bus.js'

test('duration parser accepts explicit short-term units and rejects ambiguity', () => {
  assert.equal(parseDuration('30s'), 30_000)
  assert.equal(parseDuration('15m'), 900_000)
  assert.equal(parseDuration('2h'), 7_200_000)
  assert.equal(parseDuration('7d'), 604_800_000)
  assert.throws(() => parseDuration('30'), /duration must look like/)
  assert.throws(() => parseDuration('0m'), /positive integer/)
  assert.throws(() => parseDuration('31d'), /between 1 second and 30 days/)
})

test('timer delay is bounded to the Node setTimeout limit', () => {
  assert.equal(boundedTimerDelay(2_592_000_000), 2_147_483_647)
  assert.equal(boundedTimerDelay(1_000), 1_000)
  assert.equal(boundedTimerDelay(0), 1)
})

test('notice rendering excludes expired rows and states temporary non-task semantics', () => {
  const now = 1_000_000
  const notices = [
    createNotice({ id: 'n1', text: 'traffic limited', ttlMs: 1_000, now, createdBy: 'owner' }),
    createNotice({ id: 'n2', text: 'expired', ttlMs: 1_000, now: now - 10_000, createdBy: 'owner' }),
  ]
  assert.deepEqual(activeNotices(notices, now + 500).map(notice => notice.id), ['n1'])
  assert.equal(activeNotices(notices, now + 1_001).length, 0)
  const text = renderNotices(notices, now + 500)
  assert.match(text, /short-term notices, not new tasks/)
  assert.match(text, /traffic limited/)
  assert.doesNotMatch(text, /expired/)
})

test('policy rendering is explicit and standing until cleared', () => {
  const policy = createPolicy({ id: 'p1', text: 'Do not download large files.', now: 10, createdBy: 'owner' })
  const text = renderPolicy(policy)
  assert.match(text, /explicitly published; remains until cleared/)
  assert.match(text, /Do not download large files/)
  assert.equal(renderPolicy(null), '')
})

test('relay protocol text forbids acknowledgement loops and explains delivery modes', () => {
  const text = renderRelayProtocol()
  assert.match(text, /Never send pure acknowledgements/)
  assert.match(text, /If a Relay asks you to stop, remain silent/)
  assert.match(text, /Use inject for non-urgent context/)
})

test('relay message carries agent-message source and sender identity', () => {
  const message = createRelayMessage({
    messageId: 'm1',
    senderSessionId: 'session-a',
    senderName: 'Alpha',
    text: 'Please review the patch.',
  })
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'session-a',
  })
  assert.match(message.content[0].text, /Agent Alpha \(session-a\) sent a message via Relay/)
  assert.match(message.content[0].text, /Please review the patch/)
})

test('structured Relay acknowledgement carries request and decision without free-text approval ambiguity', () => {
  const message = createRelayAckMessage({
    messageId: 'ack-m1',
    senderSessionId: 'session-a',
    senderName: 'Alpha',
    requestId: 'request-1',
    decision: 'stopped',
    note: 'Done.',
  })
  assert.equal(message.source.form, 'relay-ack')
  assert.match(message.content[0].text, /request_id: request-1/)
  assert.match(message.content[0].text, /decision: stopped/)
  assert.match(message.content[0].text, /note: Done\./)
})

test('text validation rejects blank and oversized values', () => {
  assert.equal(requireText('  hello  ', 'message', 10), 'hello')
  assert.throws(() => requireText('   ', 'message', 10), /must not be empty/)
  assert.throws(() => requireText('123456', 'message', 5), /at most 5/)
})
