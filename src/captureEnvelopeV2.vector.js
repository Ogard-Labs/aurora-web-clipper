// Test data, not part of the extension package (scripts/package.mjs lists what
// ships). A copy of the web clipper capture envelope `version: 2` that the
// Aurora apps pin for the clipper, made there with their reference writer:
//
// - `x25519PrivateKey`: the capture key's X25519 private key (32 bytes).
// - `kemSeed`: the 64-byte seed of its ML-KEM-768 pair, for
//   `ml_kem768.keygen(seed)` in @noble/post-quantum (FIPS 203 `d ‖ z`).
// - `recipient`: the public halves AuroraCloud serves the clipper.
// - `context`: what the AAD names; `envelope`: as the clipper submits it.
//
// These keys open this envelope to this payload. ML-KEM encapsulation is
// randomised, so a new seal never matches it byte for byte, but every seal to
// `recipient` must open with the same keys.
export const CAPTURE_ENVELOPE_V2_VECTOR = {
  "x25519PrivateKey": "AQgPFh0kKzI5QEdOVVxjanF4f4aNlJuiqbC3vsXM09o=",
  "kemSeed": "BRIfLDlGU2BteoeUoa67yNXi7/wJFiMwPUpXZHF+i5ilsr/M2ebzAA0aJzRBTltodYKPnKm2w9Dd6vcEER4rOA==",
  "recipient": {
    "publicKey": "yP7Kgb4ZbN8sreq/E8SQPXYy3OSVWqaLbl2a3vVOJhY=",
    "kemPublicKey": "Kddl6AgxgokTAlabNxKoVuVk/dSEsHBrDGhWjVq37cdCz3RFnWRZVFWmDyZ5c6pV5Dxb5hklo4Iur8ykReNtxGVWNuMeb8m+wziyU/lCkACO9/QNvdtJwVxpD2dVojobPIXP1SB+caYHCGpvxtdKBQgPQydpAaGcr9uN53cdWOoH8PEFa5BRJ7IiI9COdRcxmfE6sTxdzTtRrHhPhOUgSEomK4RaiXxBzycySra6VFx4ycyrNhBR4LulNJivJiQPoNVm0VcmhPS0LiU+bQUshIZQkVBjw1ZB4RIe+NnP0XtmezURA8VtGVAHyTdtDAiqJoOWgUSQ6rTDZBdalFMyZ6GTOGLMTDO88KE9H6K51sUILuyhSAZy8lJsvgE77/FNyQijhuC2M8h2ECPL7XYN6sZwm8Mo2GWsguEjB7Zz2WcR27J6TZOSMNJbU9WUFpoxi+AgD6M1UOlBjio7MOlxntwJ1fxDBvGr/QIeqxRjeopyxZMdJdybVtsOarZ3UisQ8lMH27gEpndM4FuHsJdqSyJ7/myvIKeeZABPvSex7qAYs6uP+mKfLch/GSePlRaOlORGYKM3DFN3lWeOsvBWJgYJdpdAWDtRspGGKSehk4c3xqN/QLePAGcczLy4isNCezeRXtWHgpmPhAUWR3B9SJlUcrqtP2SnzKVOHAc02wh1HGFKNPKLhPLBtaaBc1WrYZV8SGt6z/vAkryKe0Y4fzO1PtNy9xaNMacc0AhTmSiwzfkeg1qpf2or5tMnuHpq5HhwHXWlmiUXnLFJl7slUoUwFHJBcKHEm4LCvOvDJ5Ak4fpExTx6/cQ/C9IhFkkPO3TJDnKWvli5qRFo8voMPTeKO8rJWfNXglyZdqjJ7pRPKbReltc0XZtHhDGiDPHF06MifHF/0gRhl3djbAyxQNtcUNKjMCM0RhAwvuNOTrGm8CtzP5zNpCkPoWi8A5VoNzJBVCco0AAw0fJR6Dc3yyFa29wd51l4Z1oM0NdbEnSKvdp6mFJinGNpfRRa8saYVLBuA/N8SwZOTJpMA/KtTQgecBgOlUckeSGRgRgIa2K093J/RrJOPnm6PyggnzK1ECA1v5NYViMvg2QiaMApLsa/jpRiOCFj0wogtLy3tEOTEOydChSBk5B/wHaXNClnzxoWxrPHFViVH6kVQAc2z2mSYrVLcjq7Lswnt0to7klCh1le+Bg4ittJ6IPGe/pcImwO7wN6CFGinTRnWRLB6hBoMQtt/NAXyAnI+/wsOueN/vBymZYO7vuhgmYqkPpCLBeQ81ai6pCQErFWI6m55FCigstTBYmmg2izWDFZ2QEKw+UsyXR1PDQuWCeVFjOd+2kd+UsToiOtl+tqCcIdr+YwSjZC1tIGe1I4SXZh/oitEifKNVe+KldrbhfFp/mX6geSnnZAfjdqunTETNhQSAR3bzm7uDJ2JBiKY1Aeg7QE2UOMreCxHcOsYYVkR/sHK5F2HCKIePAbLra0shumZMLHWIJDFgOyWkSf/rhBC5EFWFgXd1YqqbIYH9nARxOtkyZGLT6EISHEmX+aqTJBfGeFFiWBbeZuDWVjdDRinzk="
  },
  "context": {
    "workspaceId": "workspace000002",
    "captureId": "capture00000002",
    "clientId": "client000000002",
    "generation": 3,
    "version": 2
  },
  "payload": {
    "version": 1,
    "captureId": "capture00000002",
    "objectId": "object000000002",
    "objectType": "bookmark",
    "title": "Post-quantum capture",
    "sourceUrl": "https://example.com/pq",
    "description": "Sealed to both keys.",
    "inbox": true,
    "content": null,
    "capturedAt": "2026-12-04T12:00:00.000Z"
  },
  "envelope": {
    "version": 2,
    "ephemeralPublicKey": "vw+7Wi/HZsK8Bel5Csdbh139pIoyDO5NNUcLCEEtR3E=",
    "kemCiphertext": "jo6lbihPcS1AH9vohQJZuuQAqqFyWoV3d2SqZzgq/Zlyl15oN4rqcwcr4gMpw/D32jcdOREqD55oJ+wSnZbyQiXwsAn84xfGTZhTES+Z0N7Ri0rRw1U14k2lFsMhqkNUrN/i4U681bTYXZSfTMDAvEexblGgk6gJ1n2takZy3/rjwfobnTGgZT4RtFjvaQUmpVuSr3jS/X0navvRDF7X47JVmDB2RpqfXsf7HcTLhIjTp8IxVyRRS3MMTiUHN3Sy/CfJ4fBgBVwvSfY5ReWWF3tJHpjXzYmL+EFdOKg97s0NIUHY4p1zgByEfbwdB1FWZI7VLyEU2FMJkscR8wnKA/YUrI9e83afV9lHaKZ+i3+AZtaJkAef7LR2dRt72N/ePIGNLVXVtE8Vipbm6z7+Avj8eSZFMnWzaKFC0T2/frB7/cUr1D3xTd3cGcdEF5nlGdGWFwqEVA/lnxJBHkxozp789Zbns6zyrYrvwRDsQErcUt+fBih7J/F3M10XTQVLGFLmzKVXPWlJc0jBByKesGWJi8dcvkxYIampKE4gFRv7YWlGo5r1QIkyAT0gDM1H20HihNTv7AjNEIvgrsHmt1g1YmjhhEyqlynGk+D2yEs5Ep9/PGb7ATkDjSi2C21GebZigQx7ZkwBpgpJEmoqYZ9NWSFoyKIoCfWnq0wO2r2ekThDiL6xq7DbsnFyZvwzk2SO48vM5w1Y8YlpaNX37yyedbMwHaLCAW4Wjad0yvsvZbvN8ygEAmO+hnKerP/y/d/yjInPeOUxoThKEg3UHVI7lcRdctXV9aXPuOOsDtbuewnMVAp/C3FcygdQtz41fGLmvx+Eu46j0XfgG2TmeP2tof3PzhjvBegzfnmB7/46W4mnS/dGMk9Ld8N6XLUY6bYnq9bKVSmpTUVimh3kpURTQL/cDug2G0UhRpxFwBYuYP3e7xiGSJcp3KhRRnK9vYNgKzONy7RGOu5msMemEnvRJE3Ow9bjdkWJi5r9MZZ1X6IE7h2Nz2y2CUKlO9/u2A3ZJnt7Ra/2NDQ1AatZk2fJB1s+cTps0rBb4Nq/U1co1vTcDcC8TO1wVprgWFbM/EjteKoDSt/TRr7RTQXvLfO0geT6xZu50SmZSIJZ2EiXNcmRDByDNG/GUTsw+QKbLgNmicy6fqz6gIIF0loWJzysVrFbSdy+bs40gJs8Xj47lbKFmxtUTSjKmsIQJJY7QJe7/KqeycX2FaPDf8ahXaj6rJYa0NfXN0Uh2SBoY/AabwPvBLxjw4Wa6NW5+qjGAK5BQQdGO8wO7dKeDQUVtrM6HcSlOMFi8xhC86EYFqmhoT5itGQSGkHKkYqtgbcDSqJGVmFhuoFWAmOUHDCAzE5clQnXnWVvqlBaw8KrBk9vyxhVRr6CA31PYbbfRd9H7N3wXd4Qs7sRY+kP0aS9tYH5t63RiM0JRecJetRHocA=",
    "ciphertext": "__e2ee__{\"v\":2,\"iv\":\"rKzYwL3CqHnCv05d\",\"ct\":\"idoKfP0tjmfQ8BjgjE/rM6VG4t2nRx+LUuOpE2tFJ+tfYg+72jy1Vz1QE2XkW2LzVrTyHVYHDP38W2Vl+1PxczwzhCIAQ4diwu1OIIWQ4zWu8fhsFFm7FlRH68yS4cYvUp3PN+YnFJQ7Cv0VPpkUfjHVTqdLNtny1U45Rf9gwdd/XoCuKBXP6meuaJjoMifmq28BDPRoW9RpdNoEsSAqFxbVmRcTKi9rMW/XOkIMjebPS0/gldBoxdG/xWw/k6+DM9V5vGvpb/B6Po8+Sm60uzc16z70iGkNVuXtCIoteNOrODg9ToTxi7yuFnUkbMatoSTkRIH4cB0tBs14M7ctjBNct6m4kO+YVjlKv7wUar6esSVUbMRaiAD5i4hk\"}"
  }
}
