import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { checkStore } from './chrome-web-store-status.mjs'

const config = { itemId: 'a'.repeat(32), publisherId: 'pub-1', token: 'test-only', tag: 'v1.2.3' }
const channel = (crxVersion, deployPercentage = 100) => ({ crxVersion, deployPercentage })
const live = (...distributionChannels) => ({ state: 'PUBLISHED', distributionChannels })
const review = state => ({ state, distributionChannels: [channel('1.2.3')] })
const check = (submittedItemRevisionStatus, publishedItemRevisionStatus, extra = {}) => checkStore({
  ...config,
  fetchImpl: async (url, init) => {
    assert.equal(url, `https://chromewebstore.googleapis.com/v2/publishers/pub-1/items/${config.itemId}:fetchStatus`)
    assert.equal(init.method, 'GET')
    assert.equal(init.body, undefined)
    assert.equal(init.headers.Authorization, 'Bearer test-only')
    assert.equal(init.redirect, 'error')
    return Response.json({ itemId: config.itemId, publishedItemRevisionStatus, submittedItemRevisionStatus, ...extra })
  },
})

test('first publication and staged updates remain distinct from a public match', async () => {
  const pending = await check(review('PENDING_REVIEW'))
  assert.equal(pending.result, 'Store status · PENDING_REVIEW · v1.2.3 · AWAITING_PUBLICATION')
  const staged = await check(review('STAGED'), live(channel('1.2.2')))
  assert.equal(staged.result, 'Store status · STAGED · v1.2.3 · AWAITING_PUBLICATION')
  assert.match(staged.summary, /Approved and awaiting manual publication/)
  assert.match(staged.summary, /Published revision — PUBLISHED · 1\.2\.2/)
  assert.equal(staged.level, 'notice')
  const published = await check(null, live(channel('1.2.3')))
  assert.equal(published.result, 'Store status · PUBLISHED · v1.2.3 · MATCH')
})

test('an older public version, partial rollout and unknown distribution have distinct results', async () => {
  assert.match((await check(null, live(channel('1.2.2')))).result, /· MISMATCH$/)
  assert.match((await check(null, live(channel('1.2.3', 0), channel('1.2.2')))).result, /· MISMATCH$/)
  assert.match((await check(null, live(channel('1.2.3', 35), channel('1.2.2', 65)))).result, /· ROLLOUT$/)
  assert.match((await check(null, live())).result, /· UNKNOWN_VERSION$/)
  assert.match((await check(null, live({ deployPercentage: 100 }))).result, /· UNKNOWN_VERSION$/)
  assert.match((await check({ state: 'STAGED' })).result, /· UNKNOWN_VERSION$/)
  assert.match((await check(null, review('PUBLISHED_TO_TESTERS'))).result, /· NOT_PUBLIC$/)
  assert.match((await check(null, live(channel('1.2.3')), { takenDown: true })).result, /TAKEN_DOWN · v1.2.3 · NOT_PUBLIC$/)
})

test('rejection and cancellation warn even if the public package still matches', async () => {
  for (const state of ['REJECTED', 'CANCELLED']) {
    const decision = await check(review(state), live(channel('1.2.3')))
    assert.equal(decision.level, 'warning')
    assert.equal(decision.result, `Store status · ${state} · v1.2.3 · MATCH`)
  }
})

test('rejects unexpected metadata, credentials and API errors without printing response bodies', async () => {
  await assert.rejects(checkStore({ ...config, token: '' }), /configuration/)
  await assert.rejects(checkStore({ ...config, tag: 'v1.2.3\nresult=wrong' }), /configuration/)
  await assert.rejects(check(null, null, { itemId: 'b'.repeat(32) }), /unexpected Chrome/)
  await assert.rejects(check(review('NEW_STATE')), /Unrecognized/)
  await assert.rejects(check(null, live(channel('1.2.3\nother=value'))), /version/)
  await assert.rejects(check(null, live(channel('1.2.3', 101))), /percentage/)
  await assert.rejects(checkStore({
    ...config, fetchImpl: async () => new Response('do not print', { status: 403 }),
  }), { message: 'Chrome Web Store status returned HTTP 403.' })
})

test('manual and scheduled checks stay on main, avoid deployments and suppress repeated annotations', async () => {
  const workflow = await readFile(new URL('../.github/workflows/chrome-web-store-status.yml', import.meta.url), 'utf8')
  assert.match(workflow, /workflow_dispatch:/)
  // A single late or dropped trigger must not consume the entire six-hour window.
  assert.match(workflow, /schedule:\s*- cron: '23 \*\/2 \* \* \*'/)
  assert.match(workflow, /github.ref == 'refs\/heads\/main'/)
  assert.match(workflow, /name: chrome-web-store\s+deployment: false/)
  assert.match(workflow, /access_token_scopes: https:\/\/www.googleapis.com\/auth\/chromewebstore\.readonly\n/)
  assert.match(workflow, /--event schedule/)
  assert.match(workflow, /--status success/)
  assert.match(workflow, /"\$RESULT" != "\$previous"/)
  assert.doesNotMatch(workflow, /:upload|:publish|contents: write|issues: write/)
})
