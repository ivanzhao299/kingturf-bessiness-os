# Runtime monitoring MVP

This runbook adds an application-level read-only sampler to the existing release operations. The project currently has no shared metrics or alerting service wired into deployment, so the sampler uses the existing API probes, payload-free request completion logs, and aggregate event queue state in PostgreSQL. It writes alert transitions to a private local file; it does not page or send data to an external service.

## What it observes

`scripts/operations/runtime_health_watch.py sample` checks `/health`, `/ready`, and `/version` on a loopback HTTP address. The version response must match the supplied full release commit SHA. It reads only `statusCode` and `durationMs` from `http.request.completed` log records; request paths, identities, payloads, and raw log lines are discarded. It runs one fixed aggregate SQL query in the PostgreSQL container to count pending/processing/dead-letter event deliveries and the oldest pending age.

Default thresholds are a 5% 5xx rate with at least 20 requests in the 5 minute window, p95 latency over 1,500 ms, more than 100 pending events, pending age over 300 seconds, or any dead-letter event. Readiness, health, version, or queue query failure is also an alert. Thresholds are CLI flags so operators can tune them after observing the actual workload. An empty request window does not report a false latency alarm.

Alert transitions are `TRIGGERED` and `RECOVERED`, kept in an atomically updated mode-0600 state file. The production mode accepts only the fixed Compose project and service names and is read-only. It must be run by an operator on the deployment host after reviewing the target and thresholds; this project task did not inspect production.

Example production-host invocation (operator supplies the actual loopback port and approved release SHA):

```sh
python3 scripts/operations/runtime_health_watch.py sample \
  --scope production-read-only \
  --run-id release-observation-01 \
  --api-container kingturf-erp-production-api-1 \
  --db-container kingturf-erp-production-postgres-1 \
  --base-url http://127.0.0.1:3000 \
  --expected-sha <full-approved-release-sha> \
  --state-file /var/lib/kingturf/runtime-health-state.json
```

Run it from a supervised timer at the desired interval. Capture stdout as the sanitized sample, and alert on a non-empty `transitions` array. Keep stdout and the state file under operational access controls. Do not pass credentials or connection strings; database access is through `docker exec` and the existing PostgreSQL container environment, without printing it.

## Isolated trigger and recovery rehearsal

Run the real-container harness on a development machine with Docker and the candidate API image already available locally:

```sh
scripts/operations/rehearse_runtime_alerts.sh \
  <immutable-api-image-ref-or-local-image-id> <full-candidate-git-sha> \
  /tmp/kingturf-runtime-watch-<new-id>
```

Use an OCI image reference pinned with `@sha256:` or the full local `sha256:` image ID, plus a full source commit SHA. The harness first binds the image's copied API/config/database/domain/type source trees and migration files to that committed Git tree by file hash. It creates a run-labeled private Docker bridge, a PostgreSQL 17 container whose data directory is tmpfs, and a local API container. It tests baseline health, stops only its own database to trigger readiness/5xx/queue-unavailable alerts, restarts it and verifies recovery, then inserts one synthetic event in the ephemeral database to trigger queue backlog and latency thresholds and records a synthetic delivery to verify recovery. The only retained outputs are sanitized monitor samples and a source/image binding record. Temporary environment files and owned containers/network are removed on exit. Never point this harness at an existing database or service.

For local source debugging only, `MVP_RUNTIME_API_SOURCE=checkout` read-only mounts the current database implementation into the local image. An optional `MVP_RUNTIME_SERVER_PATCH=/tmp/server.ts` read-only mount can overlay a server entry copied from that image with a sanitized diagnostic callback. These overlays are for engineering diagnosis; release evidence must use the exact merged image with neither variable set.

## Migration recovery rehearsal

Before release, run the tracked CLI drill against a candidate API image and a complete committed candidate SHA:

```sh
scripts/operations/rehearse_0082_migration_prefix.sh \
  <candidate-api-image-id-or-digest> <full-candidate-git-sha> \
  /tmp/kingturf-migration-drill-<new-id>
```

It verifies the fixed 0082 prefix commit, compares the full migration file manifest from the candidate commit to the migration files embedded in the API image, applies the prefix through the production `packages/database/src/cli.ts migrate` command, requires an exact `FULLY_MATCHED` prefix status, then applies the remaining candidate migrations through the same CLI and requires the full candidate set to be `FULLY_MATCHED`. PostgreSQL uses tmpfs on a run-owned container. The receipt records the real image ID and supplied commit SHA; never edit or pre-fill either value. The default prefix SHA is the commit that introduced `0082_tenant_setting_publish_receipt.sql`; pass a different SHA only when it still ends at exactly migration 0082.

This drill validates migration mechanics and checksums. It does not approve a release, sign a B/R/C recovery material, or replace the separately approved production-like backup/restore recovery rehearsal.

## Isolated B→R API and idempotency rehearsal

To exercise an application failover on one unchanged disposable schema, provide immutable local API image IDs and full Git SHAs for both versions:

```sh
python3 scripts/operations/rehearse_b_to_r_isolated.py \
  <B-api-image-sha256-id> <B-full-git-sha> \
  <R-api-image-sha256-id> <R-full-git-sha> \
  tmp/mvp-work/recovery-b2r/<new-run-id>
```

The script verifies both image source trees against their exact commits and requires identical complete migration manifests. It creates a run-owned bridge, a PostgreSQL 17 tmpfs database, and a generated synthetic authorized account; applies migrations, writes a tenant setting through B, stops B, injects a real but controlled B startup rejection with invalid `API_PORT=0`, then starts R against the same database behind `KINGTURF_WRITE_FENCE=enabled`. It verifies the fence rejects an authenticated mutation with 503, then restarts only the owned R API with the same image/database and fence disabled, replays the same draft and publish idempotency keys, and performs an authorized read. It checks the migration ledger including `applied_at` is unchanged and removes temporary credentials, containers, and network. The sanitized output is named `isolated-b-to-r-rehearsal.json`.

This rehearsal deliberately emits `isolated_b_to_r_rehearsal_v1` with `formal_recovery_proof: false`. It exercises the application's write-fence middleware, but not production deployment fencing, backup/restore, Web switching, or the orchestration lock. It does not create compatible recovery approval material and cannot replace the approved B/R/C workflow. Use only disposable local images and synthetic inputs. The 2026-12-02 mid-stage rehearsal and exact final material ordering are recorded in [M4 B→R evidence](../evidence/m4-b-to-r-isolated-rehearsal-2026-12-02.md).

## Current limitations

- No external notification or alert delivery service is configured. A supervised timer and its operator-owned notification path are needed for continuous alerting.
- The default thresholds are starting values; review them against normal application traffic before treating them as an SLO.
- The monitor uses the existing API JSON logs. Missing or changed completion events can reduce sample counts; verify telemetry contract tests when changing the request lifecycle.
- Queue counts are aggregate across tenants, matching operational backlog monitoring; the sampler never returns event identities or payloads.
- A real isolated trigger/recovery run using a local API image plus read-only source overlays passed; the evidence and remaining release gate are recorded in `docs/evidence/m4-runtime-monitoring-2026-12-02.md`. Repeat against the exact final merged image before treating it as candidate evidence.
- The migration drill requires a fully committed candidate and matching local API image. A working tree migration, partial image, or unbound recovery approval is not a release receipt.

## Application switch evidence (TD-REL-022)

After precheck and image import, the application release runner starts three independent read-only GET loops. The existing required health, readiness and version gates and the recovery decision stay in control. The sampler stops on runner exit or after 600 seconds. The existing results artifact includes these files when available.

- `public-probes.jsonl` records UTC start and end times, monotonic elapsed milliseconds, HTTP status when received, and a category per attempt. The default interval is two seconds per endpoint with a three-second socket timeout. Sequence numbers reflect completion order. Only the expected and previous approved SHA can appear. A timeout on one route leaves the others running.
- `release-timeline.jsonl` contains host UTC events. Repeated events can reflect a second start after the write fence is lifted or recovery. Docker timestamps show container start and the latest successful health check retained at inspection. Compare them with the host observation time and allow for clock differences across hosts.
- `observation.json` reports evidence availability. The runner marks early sampler expiry or incomplete data as `partial`. The host uses its existing access to read at most the last 2 MiB of the current ingress log. Status counts cover whole seconds from the first timeline event through the last complete second, including synthetic requests. Rotation, truncation, missing prior coverage or unparsed lines can limit the sample. Missing access is `unavailable`. A missing artifact, early precheck failure or incomplete observation cannot establish zero errors.

For an isolated run supply `--origin http://127.0.0.1:PORT` to `scripts/operations/release_probe.py`, with `--expected-sha`, optional `--previous-sha` and a new `--output` path. Keep transitions, non-200 responses, transport errors and malformed responses separate. The gap between successes cannot establish outage duration or affected user counts. No automatic retries of business operations are involved.
