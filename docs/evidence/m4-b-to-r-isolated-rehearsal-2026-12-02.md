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

The first sanitized result is in the project-local ignored scratch directory `tmp/mvp-work/recovery-b2r-prep/run-20960-56d051-final/isolated-b-to-r-rehearsal.json`. After the harness was extended to exercise failed startup and the application write fence, a second real run produced `tmp/mvp-work/recovery-b2r-prep/run-20960-56d051-fenced-2/isolated-b-to-r-rehearsal.json`. Both reports contain only source/image identities, migration and registry hashes, statuses, and boolean replay results. Generated passwords, session tokens, request payloads, and database connection values were removed; each run cleaned its temporary Docker containers and network. Production was not accessed, and no artifact was pushed or deployed.

The second run additionally exercised these steps against the same disposable database:

1. Stopped and removed B, then confirmed no healthy API answered at the loopback endpoint (the Docker forwarding endpoint returned 502).
2. Started the exact B image with the deliberately invalid configuration `API_PORT=0`; its real API process exited with code 1 before becoming ready. This injects a deterministic startup failure without changing the image or database.
3. Started exact R with `KINGTURF_WRITE_FENCE=enabled`; `/health`, `/ready`, and `/version` matched R, while an authenticated mutation returned 503.
4. Recreated only the run-owned R API container with the same image and database and the fence disabled. The original B request replayed with an identical receipt, publish and its replay matched, authorized read succeeded, and the full 96-row migration registry including `applied_at` stayed unchanged.

The report records `candidate_failure_exit_code: 1`, outage probe status 502 after both B stop and failed start, `fenced_write_status: 503`, equal draft/publish replay receipts, and `registry_unchanged: true`. These are actual local observations, not a simulated JSON fixture.

One stricter experiment added Docker's `--internal` flag to the bridge. Host-loopback published-port probes could not reach the API on that network, so the run stopped at readiness and cleaned its resources. That variant was reverted. The reusable script uses a dedicated RFC 2544 bridge, publishes only on `127.0.0.1`, and contains no production endpoint or credential input.

## What this proves and does not prove

It demonstrates a real API image switch B→R against the same isolated schema, with DB-backed authentication, authorized read/write, idempotent retry across the switch, and unchanged migration registry. The second run additionally verifies the API's write-fence middleware and that the candidate image fails startup when given an invalid port configuration. The failure injection is a controlled configuration error, not evidence that the candidate's ordinary startup is defective; the outage probe's 502 is the local Docker forwarding endpoint after the owned API container was removed.

This does not exercise a real restore, production deploy switch, Web image, release orchestration lock, public endpoint, or independent approval. It did not produce `compatible_application_recovery_drill_v1` and must not be substituted for the exact final B/R/C report. The authenticated operation is a synthetic tenant-setting draft/publish and replay, not a business acceptance test.

## Final B/R/C material order

The mid-stage identities above are for development rehearsal only. Once the final candidate B is integrated, CI-verified, and selected as the exact legacy/business baseline, use this order for a later, separately authorized formal run:

1. Freeze B's full commit SHA and exact API/Web OCI identities. When a recovery application needs new changes, build R on top of B. An existing main-history revision can supply the recovery application if its complete SQL manifest matches B, its independently published image pair differs, and it passes the same target-schema recovery drill. The recovery source bundle must prove that L and R both belong to the pinned main history. Use the final candidate artifacts and migration manifest for this drill.
2. Merge/fix R so its full SHA is on `main`; pass the new full CI and release gates. Only then run the existing `release-images.yml` `workflow_dispatch` for R. That trusted run builds the API and Web images and the original recovery export; it binds R to both OCI digests, the complete SQL manifest, a `source.bundle` containing the exact origin/main snapshot M plus R, `provenance.json`, and the raw `recovery.tar.gz`/metadata files.
3. After the original run succeeds, create C on main selecting the exact B/R identities and artifact source. Independently produce and check the isolated recovery drill report against those exact OCI digests, source refs, and manifest. Keep the original downloaded bytes; the approval/report hashes must be computed from those immutable originals.
4. Have the independent reviewer verify the full C selection, report, tar, source bundle, provenance, and Git ancestry. Only after a separate explicit approval should the approved transport path stage the original material and run the manual/automatic recovery layers. Do not make a production change as part of this local preparation.

The export tool itself rejects a local imitation: `scripts/recovery_material_transport.py export` requires the trusted repository, `workflow_dispatch`, `refs/heads/main`, a successful run identity, R already on trusted main, fixed control bytes, and matching API/Web digests. In this mid-stage state those conditions are not met, so no original formal package was exported and no approval was created. This is the safeguard, not an unfinished step of the local rehearsal.
