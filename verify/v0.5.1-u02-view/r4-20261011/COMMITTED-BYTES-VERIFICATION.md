# COMMITTED-BYTES SHA256 VERIFICATION — r1 / r2 / r3 / r4 (U02 #265, R4 run)

Every entry is the SHA256 of the EXACT bytes committed in the git blob
(`git cat-file blob <rev>:<path> | sha256sum`), not of a platform-checkout
rendering. Method notes:

- `verify/v0.5.1-u02-view/.gitattributes` = `* -text`, so fresh checkouts
  preserve LF bytes and worktree `sha256sum` equals the committed-bytes hash.
- r1/r2/r3 rows were computed at R4 start on HEAD
  `fec22b41f04a45a25ac117f33c644e28594096cd` (the #289 review head); the R4
  commits do not touch any r1/r2/r3 evidence file, so `HEAD:` and
  `fec22b41:` hashes are identical for them.
- r4 rows were computed from the final pre-commit worktree bytes (LF, staged
  under `* -text` so staged blobs are byte-identical). Post-commit and
  post-push re-verification results are published in the issue #265 R4
  terminal comment (a committed file cannot embed hashes of its own final
  commit).

## r1-20261010 — manifest vs committed bytes: 4/5 MATCH, 1 KNOWN MISMATCH (F289-03)

| file                        | manifest says                                          | committed bytes                                        | verdict |
|-----------------------------|--------------------------------------------------------|--------------------------------------------------------|---------|
| EVIDENCE.md                 | ed2019d7afb0cf8282af3228e518853168c12b36990d0ad97fd3e11cbcd34ab3 | ed2019d7afb0cf8282af3228e518853168c12b36990d0ad97fd3e11cbcd34ab3 | OK |
| RUN-LOG.md                  | c63576bddc148c84169fb33fdc13b3bdb969f94e60309efa1ba554aea769253e | c63576bddc148c84169fb33fdc13b3bdb969f94e60309efa1ba554aea769253e | OK |
| raw/fail-first-test.out.txt | d6cbd47b32ba19e9b9cc36cf5c8f7c7fa27e7fac7ee26d87b289f8fa14548418 | **06234a22c331c0c18b03475fee3d042d0850de6b9132aba122fef205fdeac581** | **MISMATCH — F289-03, see F289-03-CORRECTION.md (blob 65b20be3881081891f9afc3dc9ddada4813fb579)** |
| raw/test-green.out.txt      | 77803fc616b0f7b6b5259e320d7e692e96b0ec197a4d55d186a234e89ae54a5b | 77803fc616b0f7b6b5259e320d7e692e96b0ec197a4d55d186a234e89ae54a5b | OK |
| raw/typecheck.out.txt       | ca53ecc75d8149489f8407bab60db56d858219139c949c70048a73a08a146630 | ca53ecc75d8149489f8407bab60db56d858219139c949c70048a73a08a146630 | OK |

## r2-20261010 — manifest vs committed bytes: 5/5 MATCH (F284-03 correction from R3 intact)

| file                       | manifest (= committed)                                 | verdict |
|----------------------------|--------------------------------------------------------|---------|
| EVIDENCE.md                | 0080efba3bb2a9622f5d60d9cd72de6b445d299a278e83dd331267588096246c | OK |
| RUN-LOG.md                 | 931223c7aad3db45e522f8c0aa52b5dda75573971e5073660d9b1affe78e5b2e | OK |
| raw/fail-first-red.out.txt | e8b6c6cbab3f682089e570877912fcd160bb54bf0dbbd38c1a5d25cdcbee9083 | OK |
| raw/test-green.out.txt     | c495cd3073b4895367d6d62d8cb07ec2a84e7fd6c9014afd1ee913c69c671d38 | OK |
| raw/typecheck.out.txt      | d54156a23a46f01994b9cf64ffa55ac071abee2d8aa79476b2f1802a0bea1c09 | OK |

## r3-20261011 — manifest vs committed bytes: 5/5 MATCH

| file                       | manifest (= committed)                                 | verdict |
|----------------------------|--------------------------------------------------------|---------|
| EVIDENCE.md                | 2cbd9dcc1f7e21c737f91f231cc8ed12de5f85dbea3874e1a88638d38b276138 | OK |
| RUN-LOG.md                 | c071ab90df86ff0f2afcbec769141b054fe00abfa1590854f51465e4230fcd46 | OK |
| raw/fail-first-red.out.txt | 6a9f37095b66e4bda84ea1450c94c2502f481e1839201e133f3d118da206e8e1 | OK |
| raw/test-green.out.txt     | 7e1fd8bc52a6b4a9aae901002df1baf7f8167734c6e37dfff8b9f0befa3671dc | OK |
| raw/typecheck.out.txt      | d6cee968a9b139a36290702a5fc70fff6981ba0d26fede3fb0e2498eacd755e8 | OK |

## r4-20261011 — final pre-commit bytes (manifest = SHA256SUMS, excludes itself)

| file                            | sha256                                                 |
|---------------------------------|--------------------------------------------------------|
| EVIDENCE.md                     | (filled at manifest generation, see SHA256SUMS)         |
| RUN-LOG.md                      | (filled at manifest generation, see SHA256SUMS)         |
| F289-03-CORRECTION.md           | (filled at manifest generation, see SHA256SUMS)         |
| COMMITTED-BYTES-VERIFICATION.md | (filled at manifest generation, see SHA256SUMS)         |
| raw/fail-first-red.out.txt      | (filled at manifest generation, see SHA256SUMS)         |
| raw/test-green.out.txt          | (filled at manifest generation, see SHA256SUMS)         |
| raw/typecheck.out.txt           | (filled at manifest generation, see SHA256SUMS)         |

The r4 `SHA256SUMS` itself is excluded from its own manifest (self-reference
is impossible); its committed-bytes hash is published in the issue #265 R4
terminal comment together with the final HEAD/tree and the post-commit /
post-push verification of every r4 entry.
