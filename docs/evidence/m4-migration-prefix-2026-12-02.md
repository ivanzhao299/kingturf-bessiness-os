# M4 isolated migration prefix rehearsal

## Run binding

- Verdict: `PASS` for the fixed-0082 prefix → exact 20960ae7 candidate migration CLI rehearsal.
- Prefix source commit: `e7cd326e8e8d9a520027b64152caa49eaca0e3bd`, whose last migration is `0082_tenant_setting_publish_receipt.sql`.
- Candidate source commit: `20960ae74c9bd18ede8b30da0009b246781dab69`, clean checkout from project-internal `tmp/mvp-integrated-qa`.
- Locally built candidate API image ID: `sha256:eba168c495002540ad0512025e3dedb78cb79c356eb9f4d81670c00cf69b7ab7`.
- Image binding: all 386 embedded API/config/database/domain/types source and migration files matched the candidate Git tree by blob ID.
- Build context: a Git archive allowlist containing only the API Dockerfile, lock/workspace/package manifests, relevant API/package source trees, and migrations. The context contained no environment files, package-manager auth file, or keys. The image was built locally; it was not pushed.
- Environment: run-owned PostgreSQL 17.7 on a private RFC 2544 bridge with its data directory on tmpfs. No production host/database, credentials, deployment control, or B/R/C approval was accessed.

## Rehearsal result

The tracked `scripts/operations/rehearse_0082_migration_prefix.sh` checked the image and candidate source bindings, then invoked the exact production CLI `node --experimental-transform-types packages/database/src/cli.ts migrate` against the isolated database.

- Prefix phase: 82 migrations, last `0082_tenant_setting_publish_receipt.sql`, all `applied`, `FULLY_MATCHED`.
- Candidate phase: 96 migrations, last `0096_posted_shipment_quality_reinspection.sql`, all `applied`, `FULLY_MATCHED`.
- Migrations `0083` through `0096` (14 files, including 0095 and 0096) were applied by the real CLI and matched the candidate image's checksum registry.
- Sanitized machine receipt and status reports: `/tmp/kingturf-m4-migration-20261202-20960ae7`.

This is a local rehearsal of the complete 20960ae7 mid-stage candidate, not a final production B/R/C approval. Final approval still requires the intended CI/review gates and an exact final candidate binding. The same script must be rerun if the final merged commit or image changes.
