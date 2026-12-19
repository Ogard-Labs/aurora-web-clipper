import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { item, promote } from './release-health.mjs'

const commit = 'a'.repeat(40)
const asset = 'auroradocs-web-clipper-0.5.2.zip'
const sha256 = createHash('sha256').update('fixture').digest('hex')
const mirror = 'https://downloads.aurora.ink/web-clipper'
const zip = mirror + '/releases/v0.5.2/' + asset

function scenario(changes = {}) {
  const writes = []
  const options = {
    itemId: item, publisherId: 'fixture', tag: 'v0.5.2', commit, token: 'fixture',
    fetchImpl: async (url, init) => {
      if (url.startsWith('https://chromewebstore.googleapis.com/')) {
        assert.equal(init.redirect, 'error')
        if (url.endsWith(':fetchStatus')) return Response.json({
          itemId: item, takenDown: changes.down,
          submittedItemRevisionStatus: {
            state: changes.state ?? 'STAGED',
            distributionChannels: changes.channels ?? [{ crxVersion: '0.5.2' }],
          },
        })
        assert.ok(url.endsWith(':publish'))
        assert.equal(init.method, 'POST')
        writes.push(JSON.parse(init.body))
        return Response.json({ itemId: item, state: 'PUBLISHED' })
      }
      if (!url.endsWith('/releases/latest')) assert.equal(init.headers, undefined)
      if (url.endsWith('/releases/latest')) return Response.json({
        tag_name: changes.tag ?? 'v0.5.2', assets: [{ name: asset, digest: 'sha256:' + sha256 }],
      })
      if (url === mirror + '/latest.json') return Response.json({ version: '0.5.2', asset, sha256, url: changes.url ?? zip })
      if (url === zip) return new Response(changes.bytes ?? 'fixture')
      if (url.endsWith('/deployment.json')) return Response.json({ commit: changes.commit ?? commit })
      if (url.endsWith('/ready')) return Response.json({ ok: true, status: changes.health ?? 'ready', runtime: { version: 'api.aaaaaaa' } })
      throw new Error('Unexpected request')
    },
  }
  return { writes, options }
}

test('the approved release is promoted once without another upload', async () => {
  const { writes, options } = scenario()
  await promote(options)
  assert.deepEqual(writes, [{ publishType: 'DEFAULT_PUBLISH' }])
})

test('separately deployed API revisions require a matching explicit commit', async () => {
  const { writes, options } = scenario({ commit: 'b'.repeat(40) })
  await assert.rejects(promote({ ...options, commit: 'b'.repeat(40) }))
  await promote({ ...options, commit: 'b'.repeat(40), apiCommit: commit })
  assert.equal(writes.length, 1)
})

test('no promotion on a stale deployment, wrong item, bad mirror or ambiguous review', async () => {
  for (const changes of [
    { tag: 'v0.5.3' }, { bytes: 'other' }, { url: 'https://example.org/other.zip' },
    { commit: 'b'.repeat(40) }, { health: 'degraded' }, { down: true },
    { state: 'PENDING_REVIEW' }, { state: 'REJECTED' }, { channels: [] },
    { channels: [{ crxVersion: '0.5.1' }] },
    { channels: [{ crxVersion: '0.5.2' }, { crxVersion: '0.5.1' }] },
  ]) {
    const { writes, options } = scenario(changes)
    await assert.rejects(promote(options))
    assert.deepEqual(writes, [])
  }
  const { writes, options } = scenario()
  await assert.rejects(promote({ ...options, itemId: 'b'.repeat(32) }))
  assert.deepEqual(writes, [])
})

test('review and publication are distinct, serialized and monitored', () => {
  const read = name => readFileSync(new URL('../.github/workflows/' + name + '.yml', import.meta.url), 'utf8')
  assert.match(read('release'), /CWS_PUBLISH_TYPE: STAGED_PUBLISH/)
  assert.doesNotMatch(read('release'), /DEFAULT_PUBLISH/)
  for (const file of ['release', 'promote']) assert.match(read(file), /concurrency: chrome-web-store-write/)
  assert.match(read('promote'), /workflow_dispatch:/)
  assert.doesNotMatch(read('promote'), /push:|:upload|package:store/)
  assert.match(read('chrome-web-store-status'), /workflows: \[Release, Publish approved Web Clipper\]/)
})
