import { resolveSafeHref, resolveSafeHttpUrl } from './tiptapHtml.js'
import { ml_kem768 } from './vendor/noble/post-quantum/ml-kem.js'

// The capture envelope, as Aurora's capture protocol defines it.
//
// `version: 1` seals a capture to the workspace capture key's X25519 half: an
// ephemeral X25519 key, HKDF(ECDH, "aurora-clipper-capture-v1"), AES-256-GCM.
// `version: 2` seals it to both halves of a both-keys capture key:
// the same ephemeral X25519 key plus an ML-KEM-768 encapsulation to the key's
// `kemPublicKey`, and HKDF(ECDH ‖ ML-KEM shared, "aurora-clipper-capture-v2").
// Opening a version 2 envelope takes both private halves of the capture key.
// AuroraCloud keeps both of them wrapped under the workspace key, so a waiting
// capture is only as well protected as that workspace key's copies are.
// The clipper seals version 2 whenever the capture key has an ML-KEM half,
// and version 1 when it has none.

export const CAPTURE_PLAINTEXT_LIMIT_BYTES = 1_048_576
export const E2EE_MARKER = '__e2ee__'

const ID_PATTERN = /^[a-z0-9]{15}$/
const KDF_CONTEXT = 'aurora-clipper-capture-v1'
const KDF_CONTEXT_V2 = 'aurora-clipper-capture-v2'
// FIPS 203 ML-KEM-768: the encapsulation key and the ciphertext.
const KEM_PUBLIC_KEY_BYTES = 1184
const KEM_CIPHERTEXT_BYTES = 1088
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

function b64encode(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  for (const byte of input) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function b64decode(value) {
  const binary = atob(value)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

function toArrayBuffer(bytes) {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

function decodedBytes(value, length) {
  if (typeof value !== 'string' || !BASE64_PATTERN.test(value)) return null
  try {
    const bytes = b64decode(value)
    return bytes.length === length ? bytes : null
  } catch {
    return null
  }
}

function assertId(value, error = 'CAPTURE_ID_INVALID') {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new Error(error)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertEncryptedCiphertext(ciphertext) {
  if (typeof ciphertext !== 'string' || !ciphertext.startsWith(E2EE_MARKER)) throw new Error('CAPTURE_ENCRYPTION_REQUIRED')
  try {
    const blob = JSON.parse(ciphertext.slice(E2EE_MARKER.length))
    const iv = typeof blob.iv === 'string' ? b64decode(blob.iv) : null
    const ct = typeof blob.ct === 'string' ? b64decode(blob.ct) : null
    if (!isRecord(blob) || blob.v !== 2 || !iv || iv.length !== 12 || !ct || ct.length < 16) throw new Error()
  } catch {
    throw new Error('CAPTURE_ENCRYPTION_REQUIRED')
  }
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/

function assertValidCaptureContent(content) {
  if (!isRecord(content) || content.type !== 'doc') throw new Error('CAPTURE_CONTENT_INVALID')
  const stack = [content]
  while (stack.length > 0) {
    const node = stack.pop()
    if (!isRecord(node) || typeof node.type !== 'string') throw new Error('CAPTURE_CONTENT_INVALID')
    if (node.marks !== undefined) {
      if (!Array.isArray(node.marks)) throw new Error('CAPTURE_CONTENT_INVALID')
      for (const mark of node.marks) {
        if (!isRecord(mark) || typeof mark.type !== 'string') throw new Error('CAPTURE_CONTENT_INVALID')
        if (mark.type === 'link') {
          if (
            !isRecord(mark.attrs) ||
            typeof mark.attrs.href !== 'string' ||
            mark.attrs.href.trim() !== mark.attrs.href ||
            CONTROL_CHAR_PATTERN.test(mark.attrs.href) ||
            !resolveSafeHref(mark.attrs.href)
          ) {
            throw new Error('CAPTURE_CONTENT_INVALID')
          }
        }
      }
    }
    if (node.content !== undefined) {
      if (!Array.isArray(node.content)) throw new Error('CAPTURE_CONTENT_INVALID')
      for (const child of node.content) stack.push(child)
    }
  }
}

export function validateCapturePayload(value) {
  if (!isRecord(value) || value.version !== 1) throw new Error('CAPTURE_PAYLOAD_INVALID')
  assertId(value.captureId)
  assertId(value.objectId)
  if (value.objectType !== 'bookmark' && value.objectType !== 'page') throw new Error('CAPTURE_OBJECT_TYPE_INVALID')
  if (typeof value.title !== 'string') throw new Error('CAPTURE_TITLE_INVALID')
  if (
    typeof value.sourceUrl !== 'string' ||
    value.sourceUrl.trim() !== value.sourceUrl ||
    CONTROL_CHAR_PATTERN.test(value.sourceUrl) ||
    !resolveSafeHttpUrl(value.sourceUrl)
  ) {
    throw new Error('CAPTURE_URL_INVALID')
  }
  if (value.description !== null && typeof value.description !== 'string') throw new Error('CAPTURE_DESCRIPTION_INVALID')
  if (value.inbox !== true) throw new Error('CAPTURE_INBOX_INVALID')
  if (value.content !== null) assertValidCaptureContent(value.content)
  if (typeof value.capturedAt !== 'string' || !Number.isFinite(Date.parse(value.capturedAt)) || new Date(value.capturedAt).toISOString() !== value.capturedAt) throw new Error('CAPTURE_TIMESTAMP_INVALID')
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > CAPTURE_PLAINTEXT_LIMIT_BYTES) throw new Error('CAPTURE_TOO_LARGE')
  return value
}

function validateContext(context) {
  assertId(context.workspaceId)
  assertId(context.captureId)
  assertId(context.clientId)
  if (!Number.isSafeInteger(context.generation) || context.generation < 1) throw new Error('CAPTURE_GENERATION_INVALID')
  if (context.version !== 1 && context.version !== 2) throw new Error('CAPTURE_VERSION_UNSUPPORTED')
}

// The envelope version to seal to a capture key as AuroraCloud serves it
// (`{ generation, envelopeVersion, publicKey, kemPublicKey }`): 2 when the key
// has an ML-KEM half, 1 only when it has none. A key that says it is version 2
// but comes without `kemPublicKey` is refused rather than sealed to X25519 alone.
export function captureEnvelopeVersionFor(captureKey) {
  if (captureKey?.kemPublicKey !== undefined && captureKey?.kemPublicKey !== null) {
    if (!decodedBytes(captureKey.kemPublicKey, KEM_PUBLIC_KEY_BYTES)) throw new Error('CAPTURE_KEM_KEY_INVALID')
    return 2
  }
  if (captureKey?.envelopeVersion === 2) throw new Error('CAPTURE_KEM_KEY_REQUIRED')
  return 1
}

export function captureEnvelopeAad(context) {
  validateContext(context)
  return `${context.workspaceId}|clipper-capture|${context.captureId}|${context.clientId}|${context.generation}|v${context.version}`
}

const X25519_PKCS8_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20])

function x25519Pkcs8(raw) {
  const result = new Uint8Array(X25519_PKCS8_PREFIX.length + raw.length)
  result.set(X25519_PKCS8_PREFIX)
  result.set(raw, X25519_PKCS8_PREFIX.length)
  return result
}

async function generateKeypair() {
  const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  const privateKey = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  return { publicKey: b64encode(publicKey), privateKey: b64encode(privateKey.slice(-32)) }
}

async function sharedSecret(privateKey, publicKey) {
  const importedPrivate = await crypto.subtle.importKey('pkcs8', toArrayBuffer(x25519Pkcs8(b64decode(privateKey))), { name: 'X25519' }, false, ['deriveBits'])
  const importedPublic = await crypto.subtle.importKey('raw', toArrayBuffer(b64decode(publicKey)), { name: 'X25519' }, false, [])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: importedPublic }, importedPrivate, 256))
}

// HKDF-SHA-256 with an empty salt to an AES-256-GCM key. Version 1 feeds it the
// X25519 shared secret; version 2 feeds it ECDH ‖ ML-KEM shared secret (32
// bytes each, in that order), as Aurora's both-keys key copies do.
async function deriveKey(secret, info = KDF_CONTEXT) {
  const base = await crypto.subtle.importKey('raw', toArrayBuffer(secret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new ArrayBuffer(0), info: new TextEncoder().encode(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

async function encryptString(value, key, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: new TextEncoder().encode(aad) },
    key,
    toArrayBuffer(new TextEncoder().encode(value)),
  )
  return E2EE_MARKER + JSON.stringify({ v: 2, iv: b64encode(iv), ct: b64encode(ciphertext) })
}

async function decryptString(ciphertext, key, aad) {
  assertEncryptedCiphertext(ciphertext)
  const blob = JSON.parse(ciphertext.slice(E2EE_MARKER.length))
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(b64decode(blob.iv)), additionalData: new TextEncoder().encode(aad) },
    key,
    toArrayBuffer(b64decode(blob.ct)),
  )
  return new TextDecoder().decode(plaintext)
}

function concatBytes(first, second) {
  const result = new Uint8Array(first.length + second.length)
  result.set(first)
  result.set(second, first.length)
  return result
}

// Seals a capture. `recipient` is the capture key as AuroraCloud serves it,
// `{ publicKey, kemPublicKey }`, or a bare X25519 public key. `context.version`
// 1 seals to the X25519 half alone; 2 needs `kemPublicKey` too.
export async function sealCapturePayload(payload, recipient, context) {
  const valid = validateCapturePayload(payload)
  if (valid.captureId !== context.captureId) throw new Error('CAPTURE_CONTEXT_MISMATCH')
  const aad = captureEnvelopeAad(context)
  const keys = typeof recipient === 'string' ? { publicKey: recipient, kemPublicKey: null } : (recipient ?? {})
  const ephemeral = await generateKeypair()
  const ecdh = await sharedSecret(ephemeral.privateKey, keys.publicKey)
  if (context.version === 2) {
    if (keys.kemPublicKey === undefined || keys.kemPublicKey === null) throw new Error('CAPTURE_KEM_KEY_REQUIRED')
    const kemPublicKey = decodedBytes(keys.kemPublicKey, KEM_PUBLIC_KEY_BYTES)
    if (!kemPublicKey) throw new Error('CAPTURE_KEM_KEY_INVALID')
    let kem
    try {
      kem = ml_kem768.encapsulate(kemPublicKey)
    } catch {
      // A key of the right length can still fail FIPS 203's modulus check.
      throw new Error('CAPTURE_KEM_KEY_INVALID')
    }
    const key = await deriveKey(concatBytes(ecdh, kem.sharedSecret), KDF_CONTEXT_V2)
    return {
      version: 2,
      ephemeralPublicKey: ephemeral.publicKey,
      kemCiphertext: b64encode(kem.cipherText),
      ciphertext: await encryptString(JSON.stringify(valid), key, aad),
    }
  }
  const key = await deriveKey(ecdh, KDF_CONTEXT)
  return { version: 1, ephemeralPublicKey: ephemeral.publicKey, ciphertext: await encryptString(JSON.stringify(valid), key, aad) }
}

// Opens a capture of either version, as the Aurora apps that drain captures
// do. The clipper itself never opens one; this is here to check its writer.
// A version 2 envelope needs the capture key's ML-KEM-768 private key
// (`recipientKemSecretKey`), and its version must match the context's, which
// is in the AAD.
export async function openCaptureEnvelope(envelope, recipientPrivateKey, context, recipientKemSecretKey = null) {
  if (!envelope || (envelope.version !== 1 && envelope.version !== 2)) throw new Error('CAPTURE_VERSION_UNSUPPORTED')
  if (envelope.version !== context.version) throw new Error('CAPTURE_CONTEXT_MISMATCH')
  assertEncryptedCiphertext(envelope.ciphertext)
  const ecdh = await sharedSecret(recipientPrivateKey, envelope.ephemeralPublicKey)
  let key
  if (envelope.version === 2) {
    if (!recipientKemSecretKey) throw new Error('CAPTURE_KEY_UNAVAILABLE')
    const kemCiphertext = decodedBytes(envelope.kemCiphertext, KEM_CIPHERTEXT_BYTES)
    if (!kemCiphertext) throw new Error('CAPTURE_ENCRYPTION_REQUIRED')
    key = await deriveKey(concatBytes(ecdh, ml_kem768.decapsulate(kemCiphertext, b64decode(recipientKemSecretKey))), KDF_CONTEXT_V2)
  } else {
    key = await deriveKey(ecdh, KDF_CONTEXT)
  }
  const payload = validateCapturePayload(JSON.parse(await decryptString(envelope.ciphertext, key, captureEnvelopeAad(context))))
  if (payload.captureId !== context.captureId) throw new Error('CAPTURE_CONTEXT_MISMATCH')
  return payload
}
