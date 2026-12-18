import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const projectRoot = fileURLToPath(new URL('..', import.meta.url))

function sha256(contents) {
  return createHash('sha256').update(contents).digest('hex')
}

function readCentralDirectoryEntries(contents) {
  const entries = []

  for (let offset = 0; offset <= contents.length - 46; offset += 1) {
    if (contents.readUInt32LE(offset) !== 0x02014b50) continue

    const nameLength = contents.readUInt16LE(offset + 28)
    const extraLength = contents.readUInt16LE(offset + 30)
    const commentLength = contents.readUInt16LE(offset + 32)
    entries.push({
      commentLength,
      compressionMethod: contents.readUInt16LE(offset + 10),
      dosDate: contents.readUInt16LE(offset + 14),
      dosTime: contents.readUInt16LE(offset + 12),
      externalAttributes: contents.readUInt32LE(offset + 38),
      extraLength,
      madeByPlatform: contents.readUInt8(offset + 5),
      name: contents.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'),
    })
    offset += 45 + nameLength + extraLength + commentLength
  }

  return entries
}

test('release package uses the exact lexical public-file allowlist', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

  await execFileAsync(process.execPath, ['scripts/package.mjs'], { cwd: projectRoot })

  const archivePath = `dist/auroradocs-web-clipper-${pkg.version}.zip`
  const archiveUrl = new URL(`../${archivePath}`, import.meta.url)
  const { stdout } = await execFileAsync('unzip', ['-Z1', archivePath], { cwd: projectRoot })
  const entries = stdout.trim().split('\n')

  assert.deepEqual(entries, [
    'LICENSE',
    'NOTICE',
    'README.md',
    'icons/icon-128.png',
    'icons/icon-16.png',
    'icons/icon-32.png',
    'icons/icon-48.png',
    'icons/providers/apple-sign-in-logo-black.png',
    'icons/providers/apple-sign-in-logo-white.png',
    'icons/providers/github-invertocat.svg',
    'icons/providers/google-g-logo.png',
    'icons/providers/microsoft-symbol.svg',
    'manifest.json',
    'src/auth.js',
    'src/background.js',
    'src/capture.js',
    'src/captureEnvelope.js',
    'src/clipperApi.js',
    'src/clipperState.js',
    'src/menus.js',
    'src/oauth.js',
    'src/permissions.js',
    'src/popup.html',
    'src/popup.js',
    'src/popupState.js',
    'src/theme.css',
    'src/tiptapHtml.js',
    'src/vendor/Readability.LICENSE.md',
    'src/vendor/Readability.js',
    'src/vendor/noble/curves/LICENSE',
    'src/vendor/noble/curves/abstract/fft.js',
    'src/vendor/noble/hashes/LICENSE',
    'src/vendor/noble/hashes/_u64.js',
    'src/vendor/noble/hashes/sha3.js',
    'src/vendor/noble/hashes/utils.js',
    'src/vendor/noble/post-quantum/LICENSE',
    'src/vendor/noble/post-quantum/_crystals.js',
    'src/vendor/noble/post-quantum/ml-kem.js',
    'src/vendor/noble/post-quantum/utils.js',
    'src/webConnect.js',
    'src/webSignIn.js',
    'src/welcome.html',
    'src/welcome.js',
  ])
})

test('release package bytes use fixed platform-independent stored entries', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

  await execFileAsync(process.execPath, ['scripts/package.mjs'], { cwd: projectRoot })

  const archiveUrl = new URL(`../dist/auroradocs-web-clipper-${pkg.version}.zip`, import.meta.url)
  const firstArchive = await readFile(archiveUrl)
  const entries = readCentralDirectoryEntries(firstArchive)

  assert.equal(entries.length, 43)
  for (const entry of entries) {
    assert.equal(entry.compressionMethod, 0, `${entry.name} must use ZIP STORE`)
    assert.equal(entry.dosDate, 33, `${entry.name} must use 1980-01-01`)
    assert.equal(entry.dosTime, 0, `${entry.name} must use 00:00:00`)
    assert.equal(entry.madeByPlatform, 3, `${entry.name} must use fixed Unix metadata`)
    assert.equal(entry.externalAttributes >>> 16, 0o100644, `${entry.name} must use mode 100644`)
    assert.equal(entry.extraLength, 0, `${entry.name} must not contain platform-specific extra data`)
    assert.equal(entry.commentLength, 0, `${entry.name} must not contain comments`)
  }

  const firstHash = sha256(firstArchive)

  await new Promise((resolve) => setTimeout(resolve, 2200))
  await execFileAsync(process.execPath, ['scripts/package.mjs'], { cwd: projectRoot })
  const secondHash = sha256(await readFile(archiveUrl))

  assert.equal(secondHash, firstHash)
})

// The extension has no bundler: the worker and the popup load ES modules by
// path, so a bare specifier or a module left out of the package breaks the
// installed extension even when the tests pass against node_modules.
test('every module the packaged extension imports is in the package, by a relative path', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  await execFileAsync(process.execPath, ['scripts/package.mjs'], { cwd: projectRoot })

  const archivePath = `dist/auroradocs-web-clipper-${pkg.version}.zip`
  const entries = (await execFileAsync('unzip', ['-Z1', archivePath], { cwd: projectRoot })).stdout.trim().split('\n')
  const imports = []
  for (const file of entries.filter((name) => name.endsWith('.js'))) {
    const source = (await execFileAsync('unzip', ['-p', archivePath, file], { cwd: projectRoot, maxBuffer: 16 * 1024 * 1024 })).stdout
    for (const match of source.matchAll(/^[ \t]*(?:import|export)\s[^'";]*?\sfrom\s*['"]([^'"]+)['"]|^[ \t]*import\s*['"]([^'"]+)['"]/gm)) {
      const specifier = match[1] ?? match[2]
      assert.match(specifier, /^\.\.?\//, `${file} imports ${specifier} by a bare specifier`)
      const target = path.posix.join(path.posix.dirname(file), specifier)
      assert.ok(entries.includes(target), `${file} imports ${target}, which is not in the package`)
      imports.push(target)
    }
  }
  assert.ok(imports.includes('src/vendor/noble/post-quantum/ml-kem.js'), 'the capture envelope loads the vendored ML-KEM-768')
})

test('the Chrome Web Store package is the release package without the manifest key', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  await execFileAsync(process.execPath, ['scripts/package.mjs'], { cwd: projectRoot })
  await execFileAsync(process.execPath, ['scripts/package.mjs', '--store'], { cwd: projectRoot })

  const release = `dist/auroradocs-web-clipper-${pkg.version}.zip`
  const store = `dist/auroradocs-web-clipper-${pkg.version}-chrome-web-store.zip`
  const list = async (archive) => (await execFileAsync('unzip', ['-Z1', archive], { cwd: projectRoot })).stdout
  assert.equal(await list(store), await list(release))

  const storeManifest = JSON.parse((await execFileAsync('unzip', ['-p', store, 'manifest.json'], { cwd: projectRoot })).stdout)
  const sourceManifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
  assert.equal(storeManifest.key, undefined)
  const { key: _key, ...expected } = sourceManifest
  assert.deepEqual(storeManifest, expected)
})
