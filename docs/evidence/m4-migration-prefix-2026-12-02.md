# M4 isolated migration prefix rehearsal

## Run binding

- Verdict: `PASS` for fixed-0082 prefix → candidate migration CLI rehearsal.
- Prefix source commit: `e7cd326e8e8d9a520027b64152caa49eaca0e3bd`, whose last migration is `0082_tenant_setting_publish_receipt.sql`.
- Candidate source commit: `58d13f1cab3401d65f27d2624c2351f2370790f2` (the clean project worktree supplied for PR #74).
- Candidate API image ID: `sha256:ff52cae1a5ffbba9fce5d24b15b334eaf710665cab793bdb9c0271356a7a9e9f`.
- Image binding: API, config, database, domain and type source files plus migrations were compared by Git blob identity against the candidate commit; all 363 files matched exactly.
- Environment: run-owned PostgreSQL 17.7 on a private RFC 2544 bridge, database data on tmpfs. No production host, database, credential, or deployment control was accessed.

## Rehearsal result

The tracked `scripts/operations/rehearse_0082_migration_prefix.sh` exported the exact 82-file prefix from the fixed commit and checked the image's complete migration manifest against candidate commit `58d13f1`. It invoked the image's real `node --experimental-transform-types packages/database/src/cli.ts migrate` command on that prefix, then invoked the same CLI on the full candidate image's migration directory.

- Prefix phase: 82 migrations, last `0082_tenant_setting_publish_receipt.sql`, all `applied`, `FULLY_MATCHED`.
- Candidate phase: 94 migrations, last `0094_production_roll_line_allocations.sql`, all `applied`, `FULLY_MATCHED`.
- The 12 migrations `0083` through `0094` were therefore actually applied in the isolated PostgreSQL database and matched their embedded checksum registry.
- Sanitized machine receipt and status reports: `/tmp/kingturf-m4-migration-20261202-58d13f1`.

An earlier rehearsal on commit `6b67c28` proved the 0082 prefix mechanics but had no post-0082 suffix; the `58d13f1` run above supersedes it and does test the 12-migration suffix. The current 0095+ changes were not part of that clean candidate. After the final implementation is merged, rerun this exact script on the final source commit and OCI image to prove its complete migration suffix before signing the final recovery/release receipt. A successful isolated rehearsal does not itself approve any release, B/R/C material, or production write.
