# M4 isolated migration prefix rehearsal

## Run binding

- Verdict: `PASS` for the exact 0082-prefix CLI rehearsal.
- Prefix source commit: `e7cd326e8e8d9a520027b64152caa49eaca0e3bd` (ends at `0082_tenant_setting_publish_receipt.sql`).
- Candidate source commit: `6b67c28b340bc3f5a1f751676811d83fa83823ed`.
- Candidate API image ID: `sha256:967e89e39b3794a6cde93d53ec820c2c0d4c349f460a8b29bbd36fa096162d08`.
- Image binding: the embedded API/config/database/domain/types source files and every embedded migration were compared by Git blob identity against the candidate commit; 350 files matched exactly.
- Environment: a run-owned PostgreSQL 17.7 container on a private RFC 2544 bridge, with its database directory on tmpfs. No production host, database, credential, or deployment control was accessed.

## What ran

The tracked `scripts/operations/rehearse_0082_migration_prefix.sh` exported migration files from the fixed prefix commit, checked the image's embedded migration manifest against the candidate commit, and invoked the real `node --experimental-transform-types packages/database/src/cli.ts migrate` command against the isolated database. It then required the `status` CLI output to contain exactly 82 migrations, all `applied`, after the prefix run and after the candidate run. Both registries returned `FULLY_MATCHED`. The sanitized machine receipt was retained at `/tmp/kingturf-m4-migration-20261202-source-match3`.

This committed candidate itself contains only migrations through 0082. The run therefore validates prefix import, the production CLI, and exact checksums, but it exercises no post-0082 migration suffix. The current 0083+ files are still being authored and were not used as a committed candidate. After the current work is merged, rerun the same script on the exact final candidate image and commit; that run must prove the real suffix is applied and fully matched before the recovery/release gate can pass.
