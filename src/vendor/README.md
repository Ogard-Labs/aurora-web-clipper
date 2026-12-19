# Vendored code

| File | Source | Version | Licence |
|---|---|---|---|
| `Readability.js` | `@mozilla/readability` on npm, hardened `_fixRelativeUris` with an explicit `http:`, `https:`, `mailto:`, `tel:` (and `#hash`) link-scheme allowlist | 0.6.0 (tarball sha512 `juG5VWh4qAivzTAeMzvY9xs9HY5rAcr2E4I7tiSSCokRFi7XIZCAu92ZkSTsIj1OPceCifL3cpfteP3pDT9/QQ==`) | Apache-2.0, `Readability.LICENSE.md` |
| `noble/post-quantum/ml-kem.js`, `_crystals.js`, `utils.js` | `@noble/post-quantum` on npm, import paths rewritten | 0.6.1 (tarball sha512 `+pormrDZwjRw05U8ADK4JpHejo87+gBd+muRBB/ozztH5yhDLMDF4jHQWN3NQQAsu1zBNPWTG0ZwVI0CR29H0A==`) | MIT, `noble/post-quantum/LICENSE` |
| `noble/hashes/sha3.js`, `_u64.js`, `utils.js` | `@noble/hashes` on npm, import paths rewritten | 2.2.0 (tarball sha512 `IYqDGiTXab6FniAgnSdZwgWbomxpy9FtYvLKs7wCUs2a8RkITG+DFGO1DM9cr+E3/RgADRpFjrKVaJ1z6sjtEg==`) | MIT, `noble/hashes/LICENSE` |
| `noble/curves/abstract/fft.js` | `@noble/curves` on npm, import paths rewritten | 2.2.0 (tarball sha512 `T/BoHgFXirb0ENSPBquzX0rcjXeM6Lo892a2jlYJkqk83LqZx0l1Of7DzlKJ6jkpvMrkHSnAcgb5JegL8SeIkQ==`) | MIT, `noble/curves/LICENSE` |

The clipper injects `Readability.js` into a tab only when the user chooses Clip article. Nothing is fetched at run time.

The `noble/` files are the ML-KEM-768 code that seals encrypted clips to a both-keys workspace capture key (envelope `version: 2`), and the SHA-3 and NTT code it needs. They are the versions the Aurora apps' core used when they were added. The extension has no bundler, so `node scripts/vendor-noble.mjs` copies them from the pinned devDependencies with two edits: each `@noble/…` import becomes a relative path, and the `sourceMappingURL` line is dropped (the maps are not shipped). `scripts/vendor-noble.test.mjs` fails if the committed files differ from that copy. To update them, change the three exact devDependency versions, run `pnpm install` and `node scripts/vendor-noble.mjs`, and update this table.
