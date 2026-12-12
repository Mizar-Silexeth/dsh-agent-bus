import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createBusStore, emptyBusState } from '../store.js'

test('store creates a missing parent directory before acquiring its lock', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-store-mkdir-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = path.join(root, 'nested', 'deeper', 'state.json')
  const store = createBusStore(filePath)
  await store.mutate(draft => { draft.policy = { id: 'p1', text: 'nested', createdAt: 1, updatedAt: 1, createdBy: 'owner' } })
  await store.close()
  const reloaded = createBusStore(filePath)
  assert.equal(reloaded.getState().policy.text, 'nested')
  await reloaded.close()
})

test('store persists mutations and reloads them', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = path.join(root, 'state.json')
  const store = createBusStore(filePath)
  await store.mutate(draft => {
    draft.notices.push({ id: 'n1', text: 'x', createdAt: 1, expiresAt: 2, createdBy: 'owner' })
    draft.policy = { id: 'p1', text: 'y', createdAt: 1, updatedAt: 1, createdBy: 'owner' }
  })
  await store.close()

  const reloaded = createBusStore(filePath)
  assert.equal(reloaded.getState().notices[0].id, 'n1')
  assert.equal(reloaded.getState().policy.id, 'p1')
  await reloaded.close()
})

test('two store instances serialize writes without losing updates', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-store-multi-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = path.join(root, 'state.json')
  const first = createBusStore(filePath)
  const second = createBusStore(filePath)
  await Promise.all([
    first.mutate(draft => { draft.notices.push({ id: 'n1', text: 'one', createdAt: 1, expiresAt: 10, createdBy: 'owner' }) }),
    second.mutate(draft => { draft.notices.push({ id: 'n2', text: 'two', createdAt: 2, expiresAt: 20, createdBy: 'owner' }) }),
  ])
  assert.deepEqual(first.getState().notices.map(notice => notice.id).sort(), ['n1', 'n2'])
  assert.deepEqual(second.getState().notices.map(notice => notice.id).sort(), ['n1', 'n2'])
  await first.close()
  await second.close()
})

test('store keeps a .bak before replacing an existing state file', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-store-bak-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = path.join(root, 'state.json')
  const store = createBusStore(filePath)
  await store.mutate(draft => { draft.policy = { id: 'p1', text: 'one', createdAt: 1, updatedAt: 1, createdBy: 'owner' } })
  await store.mutate(draft => { draft.policy = { id: 'p2', text: 'two', createdAt: 1, updatedAt: 2, createdBy: 'owner' } })
  await store.close()
  assert.match(await readFile(`${filePath}.bak`, 'utf8'), /one/)
  assert.match(await readFile(filePath, 'utf8'), /two/)
})

test('corrupt state is backed up and replaced by a clean state', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-store-corrupt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = path.join(root, 'state.json')
  await writeFile(filePath, '{not json', 'utf8')
  const warnings = []
  const store = createBusStore(filePath, { onWarning: message => warnings.push(message) })
  assert.deepEqual(store.getState(), emptyBusState())
  assert.equal(store.isDegraded(), true)
  assert.equal(warnings.length, 2)
  const files = await readdir(root)
  assert.equal(files.some(file => file.includes('.corrupt-')), true)
  await store.close()
})

test('runtime state deletion degrades guards instead of resetting them silently', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-store-delete-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = path.join(root, 'state.json')
  const warnings = []
  const store = createBusStore(filePath, { onWarning: message => warnings.push(message) })
  await store.mutate(draft => { draft.policy = { id: 'p1', text: 'keep', createdAt: 1, updatedAt: 1, createdBy: 'owner' } })
  await unlink(filePath)
  assert.deepEqual(store.getState(), emptyBusState())
  assert.equal(store.isDegraded(), true)
  assert.equal(warnings.some(message => message.includes('disappeared')), true)
  await store.close()
})

test('corrupt recovery does not overwrite the last good .bak', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bus-store-corrupt-bak-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = path.join(root, 'state.json')
  const store = createBusStore(filePath)
  await store.mutate(draft => { draft.policy = { id: 'p1', text: 'good', createdAt: 1, updatedAt: 1, createdBy: 'owner' } })
  await store.mutate(draft => { draft.policy = { id: 'p2', text: 'better', createdAt: 1, updatedAt: 2, createdBy: 'owner' } })
  await store.close()
  assert.match(await readFile(`${filePath}.bak`, 'utf8'), /good/)
  await writeFile(filePath, '{broken', 'utf8')
  const recovered = createBusStore(filePath, { onWarning() {} })
  assert.deepEqual(recovered.getState(), emptyBusState())
  await recovered.mutate(draft => { draft.policy = { id: 'p3', text: 'new', createdAt: 3, updatedAt: 3, createdBy: 'owner' } })
  await recovered.close()
  assert.match(await readFile(`${filePath}.bak`, 'utf8'), /good/)
})
