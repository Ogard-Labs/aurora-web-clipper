import assert from 'node:assert/strict'
import { createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from 'node:crypto'
import test from 'node:test'
import { captureEnvelopeVersionFor, openCaptureEnvelope, sealCapturePayload, validateCapturePayload } from './captureEnvelope.js'
import { CAPTURE_ENVELOPE_V2_VECTOR as vector } from './captureEnvelopeV2.vector.js'
import { ml_kem768 } from './vendor/noble/post-quantum/ml-kem.js'

const context = { workspaceId: 'workspace000001', captureId: 'capture00000001', clientId: 'client000000001', generation: 1, version: 1 }
const payload = { version: 1, captureId: context.captureId, objectId: 'object000000001', objectType: 'bookmark', title: 'Aurora', sourceUrl: 'https://aurora.ink', description: null, inbox: true, content: null, capturedAt: '2026-07-15T09:00:00.000Z' }

async function keypair() {
  const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
  const encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  return { publicKey: encode(await crypto.subtle.exportKey('raw', pair.publicKey)), privateKey: encode(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).slice(-32)) }
}

// --- An independent reading of the envelope protocol, built on node:crypto, so the
// clipper's writer is checked against the definition and not only against its
// own opener.
const bytes = (value) => Buffer.from(value, 'base64')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const x25519Private = (raw) => createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, bytes(raw)]), format: 'der', type: 'pkcs8' })
const x25519Public = (raw) => createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, bytes(raw)]), format: 'der', type: 'spki' })
const publicFromPrivate = (raw) => createPublicKey(x25519Private(raw)).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')

function aadFor({ workspaceId, captureId, clientId, generation }, version) {
  return `${workspaceId}|clipper-capture|${captureId}|${clientId}|${generation}|v${version}`
}

function referenceDecrypt(ciphertext, ikm, info, aad) {
  assert.ok(ciphertext.startsWith('__e2ee__'))
  const blob = JSON.parse(ciphertext.slice('__e2ee__'.length))
  assert.equal(blob.v, 2)
  const sealed = bytes(blob.ct)
  const key = Buffer.from(hkdfSync('sha256', ikm, Buffer.alloc(0), info, 32))
  const decipher = createDecipheriv('aes-256-gcm', key, bytes(blob.iv))
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(sealed.subarray(-16))
  return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString('utf8'))
}

function vectorKemPair() {
  const pair = ml_kem768.keygen(bytes(vector.kemSeed))
  return { publicKey: Buffer.from(pair.publicKey).toString('base64'), secretKey: Buffer.from(pair.secretKey).toString('base64') }
}

test('seals and opens a capture with the Aurora protocol envelope', async () => {
  const recipient = await keypair()
  const envelope = await sealCapturePayload(payload, recipient.publicKey, context)
  assert.equal(envelope.version, 1)
  assert.match(envelope.ciphertext, /^__e2ee__\{"v":2,/)
  assert.deepEqual(await openCaptureEnvelope(envelope, recipient.privateKey, context), payload)
})

test('rejects tampering and context substitution', async () => {
  const recipient = await keypair()
  const envelope = await sealCapturePayload(payload, recipient.publicKey, context)
  const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -2)}AA` }
  await assert.rejects(() => openCaptureEnvelope(tampered, recipient.privateKey, context))
  await assert.rejects(() => openCaptureEnvelope(envelope, recipient.privateKey, { ...context, generation: 2 }))
})

test('version 1 is unchanged: X25519 only, "aurora-clipper-capture-v1", AAD ending |v1', async () => {
  const recipient = await keypair()
  const envelope = await sealCapturePayload(payload, { publicKey: recipient.publicKey }, context)
  assert.deepEqual(Object.keys(envelope).sort(), ['ciphertext', 'ephemeralPublicKey', 'version'])
  const ecdh = diffieHellman({ privateKey: x25519Private(recipient.privateKey), publicKey: x25519Public(envelope.ephemeralPublicKey) })
  assert.deepEqual(referenceDecrypt(envelope.ciphertext, ecdh, 'aurora-clipper-capture-v1', aadFor(context, 1)), payload)
})

test('the vector keys are the recipient AuroraCloud serves', () => {
  // The vendored ML-KEM-768 makes the same pair from the seed as the Aurora apps' library.
  assert.equal(vectorKemPair().publicKey, vector.recipient.kemPublicKey)
  assert.equal(bytes(vector.recipient.kemPublicKey).length, 1184)
  assert.equal(publicFromPrivate(vector.x25519PrivateKey), vector.recipient.publicKey)
})

test('opens the version 2 envelope pinned by the Aurora apps', async () => {
  const opened = await openCaptureEnvelope(vector.envelope, vector.x25519PrivateKey, vector.context, vectorKemPair().secretKey)
  assert.deepEqual(opened, vector.payload)
})

test('the reference reading of the protocol opens the pinned version 2 envelope', () => {
  const { envelope } = vector
  const ecdh = diffieHellman({ privateKey: x25519Private(vector.x25519PrivateKey), publicKey: x25519Public(envelope.ephemeralPublicKey) })
  const kemShared = ml_kem768.decapsulate(bytes(envelope.kemCiphertext), bytes(vectorKemPair().secretKey))
  const ikm = Buffer.concat([ecdh, Buffer.from(kemShared)])
  assert.deepEqual(referenceDecrypt(envelope.ciphertext, ikm, 'aurora-clipper-capture-v2', aadFor(vector.context, 2)), vector.payload)
})

test('a version 2 seal is ECDH ‖ ML-KEM-768 through HKDF "aurora-clipper-capture-v2", with the version in the AAD', async () => {
  const envelope = await sealCapturePayload(vector.payload, vector.recipient, vector.context)

  assert.deepEqual(Object.keys(envelope).sort(), ['ciphertext', 'ephemeralPublicKey', 'kemCiphertext', 'version'])
  assert.equal(envelope.version, 2)
  assert.equal(bytes(envelope.ephemeralPublicKey).length, 32)
  assert.equal(bytes(envelope.kemCiphertext).length, 1088)
  assert.match(envelope.ciphertext, /^__e2ee__\{"v":2,"iv":"[A-Za-z0-9+/=]+","ct":"[A-Za-z0-9+/=]+"\}$/)
  assert.equal(bytes(JSON.parse(envelope.ciphertext.slice(8)).iv).length, 12)

  const ecdh = diffieHellman({ privateKey: x25519Private(vector.x25519PrivateKey), publicKey: x25519Public(envelope.ephemeralPublicKey) })
  const kemShared = Buffer.from(ml_kem768.decapsulate(bytes(envelope.kemCiphertext), bytes(vectorKemPair().secretKey)))
  assert.deepEqual(referenceDecrypt(envelope.ciphertext, Buffer.concat([ecdh, kemShared]), 'aurora-clipper-capture-v2', aadFor(vector.context, 2)), vector.payload)
  assert.deepEqual(await openCaptureEnvelope(envelope, vector.x25519PrivateKey, vector.context, vectorKemPair().secretKey), vector.payload)

  // Whoever breaks X25519 alone has the ECDH secret and nothing more: it opens neither way.
  assert.throws(() => referenceDecrypt(envelope.ciphertext, ecdh, 'aurora-clipper-capture-v2', aadFor(vector.context, 2)))
  assert.throws(() => referenceDecrypt(envelope.ciphertext, ecdh, 'aurora-clipper-capture-v1', aadFor(vector.context, 1)))
  // The version is in the AAD, so a version 2 envelope cannot pass as version 1.
  assert.throws(() => referenceDecrypt(envelope.ciphertext, Buffer.concat([ecdh, kemShared]), 'aurora-clipper-capture-v2', aadFor(vector.context, 1)))
})

test('every version 2 capture gets a fresh X25519 key and a fresh ML-KEM ciphertext', async () => {
  const first = await sealCapturePayload(vector.payload, vector.recipient, vector.context)
  const second = await sealCapturePayload(vector.payload, vector.recipient, vector.context)
  assert.notEqual(first.ephemeralPublicKey, second.ephemeralPublicKey)
  assert.notEqual(first.kemCiphertext, second.kemCiphertext)
})

test('a version 2 envelope needs the ML-KEM key to open, and refuses tampering and relabelling', async () => {
  const envelope = await sealCapturePayload(vector.payload, vector.recipient, vector.context)
  const { secretKey } = vectorKemPair()
  await assert.rejects(() => openCaptureEnvelope(envelope, vector.x25519PrivateKey, vector.context), /CAPTURE_KEY_UNAVAILABLE/)
  await assert.rejects(() => openCaptureEnvelope(envelope, vector.x25519PrivateKey, { ...vector.context, version: 1 }, secretKey), /CAPTURE_CONTEXT_MISMATCH/)
  const { kemCiphertext: _kemCiphertext, ...asVersion1 } = { ...envelope, version: 1 }
  await assert.rejects(() => openCaptureEnvelope(asVersion1, vector.x25519PrivateKey, { ...vector.context, version: 1 }))
  const kem = bytes(envelope.kemCiphertext)
  kem[0] ^= 1
  await assert.rejects(() => openCaptureEnvelope({ ...envelope, kemCiphertext: kem.toString('base64') }, vector.x25519PrivateKey, vector.context, secretKey))
  await assert.rejects(() => openCaptureEnvelope(envelope, vector.x25519PrivateKey, { ...vector.context, generation: 4 }, secretKey))
})

test('version 2 is never sealed to X25519 alone', async () => {
  await assert.rejects(() => sealCapturePayload(vector.payload, vector.recipient.publicKey, vector.context), /CAPTURE_KEM_KEY_REQUIRED/)
  await assert.rejects(() => sealCapturePayload(vector.payload, { publicKey: vector.recipient.publicKey }, vector.context), /CAPTURE_KEM_KEY_REQUIRED/)
  await assert.rejects(() => sealCapturePayload(vector.payload, { ...vector.recipient, kemPublicKey: vector.recipient.kemPublicKey.slice(0, 64) }, vector.context), /CAPTURE_KEM_KEY_INVALID/)
})

test('an ML-KEM key of the right length that fails the FIPS 203 modulus check is refused as an invalid key', async () => {
  // 1184 bytes of 0xFF decode to coefficients of 4095, above the modulus 3329.
  const outOfRange = Buffer.alloc(1184, 0xff).toString('base64')
  assert.equal(captureEnvelopeVersionFor({ generation: 3, envelopeVersion: 2, publicKey: vector.recipient.publicKey, kemPublicKey: outOfRange }), 2)
  await assert.rejects(() => sealCapturePayload(vector.payload, { ...vector.recipient, kemPublicKey: outOfRange }, vector.context), (error) => error.message === 'CAPTURE_KEM_KEY_INVALID')
})

test('the envelope version follows the capture key: 2 with an ML-KEM half, 1 only without one', () => {
  const { publicKey, kemPublicKey } = vector.recipient
  assert.equal(captureEnvelopeVersionFor({ generation: 3, envelopeVersion: 2, publicKey, kemPublicKey }), 2)
  assert.equal(captureEnvelopeVersionFor({ generation: 1, envelopeVersion: 1, publicKey }), 1)
  // An AuroraCloud from before both-keys capture keys serves no kemPublicKey.
  assert.equal(captureEnvelopeVersionFor({ generation: 1, publicKey }), 1)
  // A key that says it is both-keys but comes without its ML-KEM half is not sealed to X25519 alone.
  assert.throws(() => captureEnvelopeVersionFor({ generation: 3, envelopeVersion: 2, publicKey }), /CAPTURE_KEM_KEY_REQUIRED/)
  assert.throws(() => captureEnvelopeVersionFor({ generation: 3, envelopeVersion: 2, publicKey, kemPublicKey: 'AAAA' }), /CAPTURE_KEM_KEY_INVALID/)
  assert.throws(() => captureEnvelopeVersionFor({ generation: 3, envelopeVersion: 2, publicKey, kemPublicKey: `${kemPublicKey.slice(1)}!` }), /CAPTURE_KEM_KEY_INVALID/)
})

test('validateCapturePayload accepts safe link marks inside TipTap content and rejects unsafe or malformed link marks', async () => {
  const safeContent = {
    type: 'doc',
    content: [
      {
        type: 'blockquote',
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: 'Web', marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://aurora.ink/docs', target: '_blank', rel: 'noopener noreferrer' } }] },
                      { type: 'text', text: 'Mail', marks: [{ type: 'link', attrs: { href: 'mailto:security@aurora.ink', target: '_blank', rel: 'noopener noreferrer' } }] },
                      { type: 'text', text: 'Tel', marks: [{ type: 'link', attrs: { href: 'tel:+4712345678', target: '_blank', rel: 'noopener noreferrer' } }] },
                      { type: 'text', text: 'Http', marks: [{ type: 'link', attrs: { href: 'http://example.com/a', target: '_blank', rel: 'noopener noreferrer' } }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  }
  const validWithLinks = { ...payload, objectType: 'page', content: safeContent }
  assert.equal(validateCapturePayload(validWithLinks), validWithLinks)

  const recipient = await keypair()
  const sealed = await sealCapturePayload(validWithLinks, recipient.publicKey, context)
  assert.deepEqual(await openCaptureEnvelope(sealed, recipient.privateKey, context), validWithLinks)

  const unsafeHrefs = [
    'javascript:alert(document.domain)',
    'JAVASCRIPT:alert(1)',
    'java\t\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://aurora.ink/123',
    'custom:payload',
    '/relative/path',
    '#anchor',
    '',
    '   ',
    ' https://aurora.ink ',
    'https://aurora.ink/\u0000bad',
    null,
    123,
  ]

  for (const badHref of unsafeHrefs) {
    const nestedBadContent = {
      type: 'doc',
      content: [
        {
          type: 'blockquote',
          content: [
            {
              type: 'paragraph',
              content: [
                {
                  type: 'text',
                  text: 'Click me',
                  marks: [{ type: 'bold' }, { type: 'link', attrs: { href: badHref, target: '_blank' } }],
                },
              ],
            },
          ],
        },
      ],
    }
    const badPayload = { ...payload, objectType: 'page', content: nestedBadContent }
    assert.throws(() => validateCapturePayload(badPayload), /CAPTURE_CONTENT_INVALID/, `expected href=${JSON.stringify(badHref)} to fail`)
    await assert.rejects(() => sealCapturePayload(badPayload, recipient.publicKey, context), /CAPTURE_CONTENT_INVALID/)
  }

  // Missing attrs on a link mark or malformed marks/content arrays are rejected too.
  assert.throws(
    () => validateCapturePayload({
      ...payload,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link' }] }] }] },
    }),
    /CAPTURE_CONTENT_INVALID/,
  )
  assert.throws(
    () => validateCapturePayload({
      ...payload,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: 'not-an-array' }] }] },
    }),
    /CAPTURE_CONTENT_INVALID/,
  )

  for (const badSourceUrl of [
    'javascript:alert(document.domain)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'custom:payload',
    'mailto:help@aurora.ink',
    ' https://aurora.ink ',
  ]) {
    assert.throws(() => validateCapturePayload({ ...payload, sourceUrl: badSourceUrl }), /CAPTURE_URL_INVALID/)
  }
})
