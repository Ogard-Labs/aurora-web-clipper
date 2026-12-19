import assert from 'node:assert/strict'
import test from 'node:test'
import { publishToChromeWebStore } from './publish-chrome-web-store.mjs'

const VALID_ITEM_ID = 'aknfkfnafcppbgknjbibgpcgfhlpgcme'
const SAMPLE_ZIP = new Uint8Array([0x50, 0x4b, 0x05, 0x06])

test('uploads and submits for STAGED_PUBLISH when upload succeeds synchronously', async () => {
  const calls = []
  const result = await publishToChromeWebStore({
    publisherId: 'pub-123',
    itemId: VALID_ITEM_ID,
    accessToken: 'secret-token',
    zipBytes: SAMPLE_ZIP,
    expectedVersion: 'v0.5.0',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body })
      if (url.endsWith(':upload')) {
        return new Response(JSON.stringify({ itemId: VALID_ITEM_ID, crxVersion: '0.5.0', uploadState: 'SUCCEEDED' }), { status: 200 })
      }
      if (url.endsWith(':publish')) {
        return new Response(JSON.stringify({ itemId: VALID_ITEM_ID, state: 'PENDING_REVIEW' }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    },
  })

  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, `https://chromewebstore.googleapis.com/upload/v2/publishers/pub-123/items/${VALID_ITEM_ID}:upload`)
  assert.equal(calls[0].headers['Content-Type'], 'application/zip')
  assert.equal(calls[1].url, `https://chromewebstore.googleapis.com/v2/publishers/pub-123/items/${VALID_ITEM_ID}:publish`)
  assert.equal(calls[1].body, JSON.stringify({ publishType: 'STAGED_PUBLISH' }))
  assert.deepEqual(result, {
    itemId: VALID_ITEM_ID,
    crxVersion: '0.5.0',
    uploadState: 'SUCCEEDED',
    submitted: true,
    publishType: 'STAGED_PUBLISH',
    state: 'PENDING_REVIEW',
  })
})

test('submission cannot opt into automatic publication', async () => {
  await assert.rejects(publishToChromeWebStore({
    publisherId: 'fixture', itemId: VALID_ITEM_ID, accessToken: 'fixture',
    publishType: 'DEFAULT_PUBLISH', zipBytes: new Uint8Array([1]),
    fetchImpl: () => assert.fail('unexpected request'),
  }), /staged review/)
})

test('polls fetchStatus until async upload succeeds and supports STAGED_PUBLISH', async () => {
  const states = ['IN_PROGRESS', 'SUCCEEDED']
  let sleeps = 0
  let now = 0

  const result = await publishToChromeWebStore({
    publisherId: 'pub-123',
    itemId: VALID_ITEM_ID,
    accessToken: 'secret-token',
    zipBytes: SAMPLE_ZIP,
    publishType: 'STAGED_PUBLISH',
    pollIntervalMs: 1000,
    maxWaitMs: 10_000,
    nowImpl: () => now,
    sleepImpl: async (ms) => {
      sleeps += 1
      now += ms
    },
    fetchImpl: async (url, init) => {
      if (url.endsWith(':upload')) {
        return new Response(JSON.stringify({ uploadState: 'IN_PROGRESS', crxVersion: '0.5.0' }), { status: 200 })
      }
      if (url.endsWith(':fetchStatus')) {
        return new Response(JSON.stringify({ lastAsyncUploadState: states.shift() }), { status: 200 })
      }
      if (url.endsWith(':publish')) {
        assert.equal(init.body, JSON.stringify({ publishType: 'STAGED_PUBLISH' }))
        return new Response(JSON.stringify({ state: 'STAGED' }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    },
  })

  assert.equal(sleeps, 2)
  assert.equal(result.submitted, true)
  assert.equal(result.state, 'STAGED')
})

test('skips publish when uploadOnly is true', async () => {
  const urls = []
  const result = await publishToChromeWebStore({
    publisherId: 'pub-123',
    itemId: VALID_ITEM_ID,
    accessToken: 'secret-token',
    zipBytes: SAMPLE_ZIP,
    uploadOnly: true,
    fetchImpl: async (url) => {
      urls.push(url)
      return new Response(JSON.stringify({ uploadState: 'SUCCEEDED', crxVersion: '0.5.0' }), { status: 200 })
    },
  })

  assert.equal(urls.length, 1)
  assert.equal(result.submitted, false)
  assert.equal(result.state, null)
})

test('rejects version mismatch, failed uploads, invalid IDs, and HTTP errors without leaking the token', async () => {
  await assert.rejects(
    () => publishToChromeWebStore({
      publisherId: 'pub-123',
      itemId: 'not-an-id',
      accessToken: 'tok',
      zipBytes: SAMPLE_ZIP,
    }),
    /Invalid Chrome Web Store extension ID/,
  )

  let publishCalled = false
  await assert.rejects(
    () => publishToChromeWebStore({
      publisherId: 'pub-123',
      itemId: VALID_ITEM_ID,
      accessToken: 'super-secret-value',
      zipBytes: SAMPLE_ZIP,
      expectedVersion: '0.5.0',
      fetchImpl: async (url) => {
        if (url.endsWith(':publish')) publishCalled = true
        return new Response(JSON.stringify({ uploadState: 'SUCCEEDED', crxVersion: '0.4.9' }), { status: 200 })
      },
    }),
    /does not match expected release version/,
  )
  assert.equal(publishCalled, false)

  await assert.rejects(
    () => publishToChromeWebStore({
      publisherId: 'pub-123',
      itemId: VALID_ITEM_ID,
      accessToken: 'super-secret-value',
      zipBytes: SAMPLE_ZIP,
      fetchImpl: async () => new Response('denied for super-secret-value', { status: 403 }),
    }),
    (err) => err instanceof Error && err.message.includes('HTTP 403') && !err.message.includes('super-secret-value'),
  )
})
