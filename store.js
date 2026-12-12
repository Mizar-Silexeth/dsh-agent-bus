/** Small atomic JSON persistence for notices, policy, relay receipts, and audit events. */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, statSync } from 'node:fs'
import { copyFile, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

const STATE_VERSION = 1
const LOCK_STALE_MS = 120_000
const LOCK_WAIT_MS = 30_000

export function emptyBusState() {
  return {
    version: STATE_VERSION,
    notices: [],
    policy: null,
    relays: [],
    silences: [],
    acks: [],
    events: [],
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15 && !Number.isNaN(new Date(value).getTime())
}

function validNotice(notice) {
  return isRecord(notice)
    && typeof notice.id === 'string'
    && typeof notice.text === 'string'
    && validTimestamp(notice.createdAt)
    && validTimestamp(notice.expiresAt)
    && notice.expiresAt > notice.createdAt
    && typeof notice.createdBy === 'string'
}

function validPolicy(policy) {
  return policy === null || (isRecord(policy)
    && typeof policy.id === 'string'
    && typeof policy.text === 'string'
    && validTimestamp(policy.createdAt)
    && validTimestamp(policy.updatedAt)
    && typeof policy.createdBy === 'string')
}

function validRelay(relay) {
  return isRecord(relay)
    && typeof relay.id === 'string'
    && typeof relay.from === 'string'
    && typeof relay.to === 'string'
    && ['queue', 'steer', 'inject'].includes(relay.delivery)
    && ['pending', 'accepted', 'failed'].includes(relay.status)
    && validTimestamp(relay.createdAt)
    && (relay.updatedAt === undefined || validTimestamp(relay.updatedAt))
    && (relay.messageId === undefined || typeof relay.messageId === 'string')
    && (relay.error === undefined || typeof relay.error === 'string')
    && (relay.contentHash === undefined || typeof relay.contentHash === 'string')
    && (relay.messageClass === undefined || ['ack', 'silence', 'message'].includes(relay.messageClass))
    && (relay.chars === undefined || (Number.isSafeInteger(relay.chars) && relay.chars >= 0))
    && (relay.requestFingerprint === undefined || typeof relay.requestFingerprint === 'string')
    && (relay.clientRequestId === undefined || typeof relay.clientRequestId === 'string')
}

function validSilence(silence) {
  return isRecord(silence)
    && typeof silence.id === 'string'
    && typeof silence.from === 'string'
    && typeof silence.to === 'string'
    && typeof silence.reason === 'string'
    && validTimestamp(silence.createdAt)
    && validTimestamp(silence.expiresAt)
    && silence.expiresAt > silence.createdAt
}

function validAck(ack) {
  return isRecord(ack)
    && typeof ack.id === 'string'
    && typeof ack.from === 'string'
    && typeof ack.to === 'string'
    && typeof ack.requestId === 'string'
    && ['accepted', 'rejected', 'stopped', 'done', 'needs-info'].includes(ack.decision)
    && (ack.note === undefined || typeof ack.note === 'string')
    && (ack.fingerprint === undefined || typeof ack.fingerprint === 'string')
    && (ack.delivered === undefined || typeof ack.delivered === 'boolean')
    && validTimestamp(ack.createdAt)
}

function validEvent(event) {
  return isRecord(event)
    && typeof event.id === 'string'
    && typeof event.kind === 'string'
    && validTimestamp(event.at)
    && typeof event.actor === 'string'
    && isRecord(event.data)
}

function validateState(value) {
  if (!isRecord(value) || value.version !== STATE_VERSION) throw new Error('unsupported state version')
  if (!Array.isArray(value.notices) || !value.notices.every(validNotice)) throw new Error('invalid notices')
  if (!validPolicy(value.policy)) throw new Error('invalid policy')
  if (!Array.isArray(value.relays) || !value.relays.every(validRelay)) throw new Error('invalid relays')
  if (value.silences !== undefined && (!Array.isArray(value.silences) || !value.silences.every(validSilence))) {
    throw new Error('invalid silences')
  }
  if (value.acks !== undefined && (!Array.isArray(value.acks) || !value.acks.every(validAck))) {
    throw new Error('invalid acks')
  }
  if (value.events !== undefined && (!Array.isArray(value.events) || !value.events.every(validEvent))) {
    throw new Error('invalid events')
  }
  const draft = structuredClone(value)
  draft.relays = draft.relays.map(relay => ({ ...relay, updatedAt: relay.updatedAt ?? relay.createdAt }))
  draft.silences ??= []
  draft.acks ??= []
  draft.events ??= []
  return draft
}

function backupCorruptFile(filePath, onWarning) {
  const backup = `${filePath}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`
  renameSync(filePath, backup)
  onWarning?.(`agent-bus: moved corrupt state to ${backup}`)
}

async function syncDirectory(directory) {
  try {
    const handle = await open(directory, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // Some platforms do not allow opening directories for fsync.
  }
}

async function writeAtomic(filePath, state) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  if (existsSync(filePath)) await copyFile(filePath, `${filePath}.bak`)
  const temporary = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, filePath)
    await syncDirectory(path.dirname(filePath))
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

async function acquireLock(filePath) {
  const lockPath = `${filePath}.lock`
  const token = randomUUID()
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(`${process.pid}\n${token}\n`, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      return { lockPath, token }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {})
          continue
        }
      } catch {
        // The lock disappeared between stat and unlink; retry immediately.
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for agent-bus state lock: ${lockPath}`)
      await delay(25)
    }
  }
}

async function releaseLock(lock) {
  try {
    const current = await readFile(lock.lockPath, 'utf8')
    if (!current.endsWith(`\n${lock.token}\n`)) return
    await unlink(lock.lockPath)
  } catch {
    // The lock is already gone or owned by a replacement process.
  }
}

export function createBusStore(filePath, { onWarning, maxRelays = 200, maxAcks = 500, maxEvents = 500 } = {}) {
  let state = emptyBusState()
  let stateMtime = 0
  let degraded = false

  function loadInitial() {
    if (!existsSync(filePath)) return
    try {
      state = validateState(JSON.parse(readFileSync(filePath, 'utf8')))
      stateMtime = statSync(filePath).mtimeMs
    } catch (error) {
      degraded = true
      backupCorruptFile(filePath, onWarning)
      onWarning?.(`agent-bus: starting with empty state after invalid ${filePath}: ${String(error)}`)
      state = emptyBusState()
      stateMtime = 0
    }
  }

  function refreshFromDisk() {
    if (!existsSync(filePath)) {
      if (stateMtime !== 0) {
        degraded = true
        state = emptyBusState()
        stateMtime = 0
        onWarning?.(`agent-bus: state file disappeared; Relay guards are degraded: ${filePath}`)
      }
      return
    }
    const mtime = statSync(filePath).mtimeMs
    if (mtime === stateMtime) return
    try {
      state = validateState(JSON.parse(readFileSync(filePath, 'utf8')))
      stateMtime = mtime
    } catch (error) {
      degraded = true
      stateMtime = mtime
      onWarning?.(`agent-bus: keeping last known good state after invalid external write; Relay guards are degraded: ${String(error)}`)
    }
  }

  loadInitial()
  let chain = Promise.resolve()
  let closed = false

  function mutate(mutator) {
    if (closed) return Promise.reject(new Error('agent-bus store is closed'))
    const operation = chain.then(async () => {
      if (closed) throw new Error('agent-bus store is closed')
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
      const lock = await acquireLock(filePath)
      try {
        refreshFromDisk()
        const draft = structuredClone(state)
        const now = Date.now()
        draft.silences = (draft.silences ?? []).filter(silence => silence.expiresAt > now)
        const result = await mutator(draft)
        if (draft.relays.length > maxRelays) draft.relays = draft.relays.slice(-maxRelays)
        if (draft.acks.length > maxAcks) draft.acks = draft.acks.slice(-maxAcks)
        if (draft.events.length > maxEvents) draft.events = draft.events.slice(-maxEvents)
        await writeAtomic(filePath, draft)
        state = draft
        stateMtime = statSync(filePath).mtimeMs
        return result
      } finally {
        await releaseLock(lock)
      }
    })
    chain = operation.catch(() => {})
    return operation
  }

  return {
    getState() {
      refreshFromDisk()
      return state
    },
    isDegraded() {
      return degraded
    },
    mutate,
    async close() {
      closed = true
      await chain
    },
  }
}
