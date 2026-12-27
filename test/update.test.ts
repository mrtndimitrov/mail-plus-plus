import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { isNewer, Updates } from '../src/main/update.ts'

const DAY = 24 * 60 * 60_000

function setUp(t: TestContext, tag: unknown = 'v1.1.0', status = 200) {
  const dir = mkdtempSync(join(tmpdir(), 'mail-update-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'update.json')
  const world = { tag, status, time: 100 * DAY, requests: [] as { url: string; headers: Record<string, string> }[] }
  const fetch = (async (url: string, options: RequestInit) => {
    world.requests.push({ url, headers: options.headers as Record<string, string> })
    if (world.status === 0) throw new TypeError('fetch failed')
    return Response.json({ tag_name: world.tag }, { status: world.status })
  }) as unknown as typeof globalThis.fetch
  return { world, file, open: (current = '1.0.0') => new Updates(current, file, fetch, () => world.time) }
}

test('versions are compared as numbers', () => {
  assert.ok(isNewer('1.10.0', '1.9.9'))
  assert.ok(isNewer('v2.0.0', '1.9.9'))
  assert.ok(!isNewer('1.0.0', '1.0.0'))
  assert.ok(!isNewer('1.0.0', '1.0.1'))
  assert.ok(!isNewer('1.1.0-beta', '1.0.0'))
  assert.ok(!isNewer(null, '1.0.0'))
})

test('a new version is noticed, asking once a day at most', async (t) => {
  const { world, open } = setUp(t)
  const updates = open()
  assert.equal(updates.notice(), null)
  await updates.look()
  assert.equal(updates.notice(), '1.1.0')
  world.time += DAY - 1
  await updates.look()
  await open().look()
  assert.equal(world.requests.length, 1)
  world.time += 1
  await updates.look()
  assert.equal(world.requests.length, 2)
  assert.equal(open('1.1.0').notice(), null)
})

test('the request says nothing about the person or their version', async (t) => {
  const { world, open } = setUp(t)
  await open('1.0.7').check()
  assert.equal(world.requests[0]!.url, 'https://api.github.com/repos/mrtndimitrov/mail-plus-plus/releases/latest')
  assert.deepEqual(world.requests[0]!.headers, { 'User-Agent': 'mail-plus-plus', Accept: 'application/vnd.github+json' })
})

test('a skipped version stays quiet, a later one does not', async (t) => {
  const { world, open } = setUp(t)
  const updates = open()
  await updates.look()
  updates.skip('1.1.0')
  assert.equal(updates.notice(), null)
  assert.equal(open().notice(), null)
  world.tag = 'v1.2.0'
  world.time += DAY
  await updates.look()
  assert.equal(updates.notice(), '1.2.0')
})

test('turned off, it only asks when told to', async (t) => {
  const { world, open } = setUp(t)
  const updates = open()
  updates.setAuto(false)
  await updates.look()
  assert.equal(world.requests.length, 0)
  assert.deepEqual(await updates.check(), { latest: '1.1.0', newer: true })
  assert.equal(updates.notice(), null)
  assert.deepEqual(open().setup(), { current: '1.0.0', auto: false })
})

test('without an answer it stays quiet by itself and explains when asked', async (t) => {
  const { world, file, open } = setUp(t, 'v1.1.0', 0)
  writeFileSync(file, 'not JSON')
  const updates = open()
  await updates.look()
  assert.equal(updates.notice(), null)
  await assert.rejects(updates.check(), /Can't reach GitHub/)
  world.status = 404
  await assert.rejects(updates.check(), /couldn't tell/)
  world.status = 200
  world.tag = 'nightly'
  await assert.rejects(updates.check(), /couldn't tell/)
  world.tag = 'v1.1.0'
  await updates.look()
  assert.equal(updates.notice(), '1.1.0')
})
