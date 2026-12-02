# M4 isolated B→R API failover and idempotent replay rehearsal

## Scope

This is a preparatory, local-only runtime rehearsal. It is **not** a production recovery, compatible recovery approval, signed report, or final B/R/C evidence. The output schema is `isolated_b_to_r_rehearsal_v1` and explicitly sets `formal_recovery_proof: false`.

The rehearsal used two local API images whose source trees were checked against their exact Git commits:

- B candidate: `20960ae74c9bd18ede8b30da0009b246781dab69`, API image `sha256:eba168c495002540ad0512025e3dedb78cb79c356eb9f4d81670c00cf69b7ab7`.
- R candidate: `56d051c6b0b205d64f55dfa2dbfbbc0bdd1871a4`, API image `sha256:4e6cf446c21ee46ebaa270e77c78939fe5353767ee38327feacef243f1c68004`.

The Git ancestry is B→R: `56d051c6` is a direct child of `20960ae7`. Both source commits contain the same 96-file migration manifest through `0096_posted_shipment_quality_reinspection.sql`, with manifest SHA-256 `2e28054b9c25f3a7547683a831bac685d5b3c87c8ea03ac22661d15795030029`. The R image source verifier matched 387 API/config/database/domain/types files to the exact R commit. The B image was independently source-verified in the preceding M4 runtime run.

## Actual isolated run

Command:

```sh
python3 scripts/operations/rehearse_b_to_r_isolated.py \
  sha256:eba168c495002540ad0512025e3dedb78cb79c356eb9f4d81670c00cf69b7ab7 \
  20960ae74c9bd18ede8b30da0009b246781dab69 \
  sha256:4e6cf446c21ee46ebaa270e77c78939fe5353767ee38327feacef243f1c68004 \
  56d051c6b0b205d64f55dfa2dbfbbc0bdd1871a4 \
  tmp/mvp-work/recovery-b2r-prep/run-20960-56d051
```

The script created a dedicated Docker bridge, a PostgreSQL 17 container with tmpfs data, and API containers using generated synthetic credentials. It migrated the disposable database using B's embedded CLI, authenticated to B, wrote a synthetic tenant setting with an idempotency key, stopped B, then started R on the **same** database. The same authenticated session and exact write were replayed on R; the response receipt matched B. R then published the setting and replayed that publish with the same key; both receipts matched. An authorized GET observed one published version. The complete migration registry, including `applied_at`, had the same before/after hash, and the source manifest contained all 96 migrations.

The finalized sanitized result is in the project-local ignored scratch directory `tmp/mvp-work/recovery-b2r-prep/run-20960-56d051-final/isolated-b-to-r-rehearsal.json`. It contains only source/image identities, migration and registry hashes, statuses, and boolean replay results. Generated passwords, session tokens, request payloads, and database connection values were removed; the temporary Docker containers/network were cleaned up. Production was not accessed, and no artifact was pushed or deployed.

One stricter experiment added Docker's `--internal` flag to the bridge. Host-loopback published-port probes could not reach the API on that network, so the run stopped at readiness and cleaned its resources. That variant was reverted. The reusable script uses a dedicated RFC 2544 bridge, publishes only on `127.0.0.1`, and contains no production endpoint or credential input.

## What this proves and does not prove

It demonstrates a real API image switch B→R against the same isolated schema, with DB-backed authentication, authorized read/write, idempotent retry across the switch, and unchanged migration registry. The forced B stop models failover; it does not prove recovery from a naturally occurring release failure or exercise the full production-side write-fence, backup/restore, deployment switch, or independent approval controls.

The run did not produce `compatible_application_recovery_drill_v1` and must not be substituted for the exact final B/R/C report. Before release, rerun with the final immutable B and R artifacts after migration integration, then use the controlled recovery-material workflow and its independently checked source bundle, OCI digests, report, and human approval. The authenticated operation used here is a synthetic tenant-setting draft/publish and its idempotent replay; it is not a business acceptance test.
