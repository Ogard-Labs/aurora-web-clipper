import test from 'node:test'
import assert from 'node:assert/strict'
import { registerWebConnect } from './webConnect.js'
import { connectWithAurora } from './webSignIn.js'
import { hashVerifier } from './oauth.js'

const app = { origin: 'https://app.aurora.ink', tab: { id: 9 }, frameId: 0 }
function event() {
  const listeners = new Set()
  return { addListener: f => listeners.add(f), removeListener: f => listeners.delete(f),
    emit(...args) { for (const f of listeners) f(...args) }, listeners }
}

async function start(saveSession = async () => {}) {
  const runtime = { id: 'a'.repeat(32), onMessageExternal: event() }
  const tabs = { onRemoved: event(), async create({ url }) {
    assert.equal(url, 'https://app.aurora.ink/?clipperConnect=' + runtime.id)
    return { id: 9 }
  } }
  let ready
  const waiting = new Promise(resolve => { ready = resolve })
  const { addListener } = runtime.onMessageExternal
  runtime.onMessageExternal.addListener = f => { addListener(f); ready() }
  const requests = []
  const result = connectWithAurora({ runtime, tabs, saveSession, fetchImpl: async (url, init) => {
    requests.push({ url, init })
    return Response.json({ accessToken: 'access', refreshToken: 'refresh', user: { id: 'one' } })
  } })
  await waiting
  return { runtime, tabs, result, requests, send: runtime.onMessageExternal.emit }
}

test('installation replies reveal no connection state and only reach Aurora top frames', () => {
  const runtime = { onMessageExternal: event(), getManifest: () => ({ version: '1.2.3' }) }
  registerWebConnect(runtime)
  const replies = []
  for (const sender of [app, { ...app, origin: 'https://app.aurora.ink.example' }, { ...app, frameId: 2 }]) {
    runtime.onMessageExternal.emit({ type: 'aurora.clipper.status' }, sender, r => replies.push(r))
  }
  assert.deepEqual(replies, [{ installed: true, version: '1.2.3' }])
})

test('only the initiating tab can complete a sign-in, once, without web cookies', async () => {
  let saved
  const { runtime, result, requests, send } = await start(async session => { saved = session })
  let challenge
  send({ type: 'aurora.clipper.challenge' }, app, r => { challenge = r.challenge })
  assert.equal(challenge.length, 43)
  const message = { type: 'aurora.clipper.approve', code: 'c'.repeat(43), challenge }
  const replies = []
  const reply = r => replies.push(r)
  for (const sender of [{ ...app, tab: { id: 8 } }, { ...app, origin: 'https://aurora.ink' }, { ...app, frameId: 1 }]) {
    send(message, sender, reply)
  }
  send({ ...message, challenge: 'other' }, app, reply)
  assert.equal(requests.length, 0)
  send(message, app, reply)
  send(message, app, reply)
  await result
  assert.equal(saved.refreshToken, 'refresh')
  assert.equal(requests.length, 1)
  const { url, init } = requests[0]
  assert.equal(url, 'https://api.aurora.ink/auth/clipper/exchange')
  assert.equal(init.credentials, 'omit')
  assert.equal(await hashVerifier(JSON.parse(init.body).verifier), challenge)
  assert.deepEqual(replies, [{ ok: true }])
  assert.equal(runtime.onMessageExternal.listeners.size, 0)
})

test('a failed session save never tells the web app it connected', async () => {
  const { result, send } = await start(async () => { throw new Error('storage unavailable') })
  let challenge
  send({ type: 'aurora.clipper.challenge' }, app, r => { challenge = r.challenge })
  let reply
  send({ type: 'aurora.clipper.approve', code: 'c'.repeat(43), challenge }, app, r => { reply = r })
  await assert.rejects(result, /could not confirm/)
  assert.deepEqual(reply, { ok: false })
})

test('closing the approval tab abandons the request', async () => {
  const { runtime, result, requests, tabs } = await start()
  tabs.onRemoved.emit(9)
  await assert.rejects(result, /cancelled/)
  assert.equal(requests.length, 0)
  assert.equal(runtime.onMessageExternal.listeners.size, 0)
})
