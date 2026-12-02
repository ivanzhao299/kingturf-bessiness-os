# M4 runtime monitoring and isolated recovery rehearsal

## Result

The tracked sampler and isolated harness completed a real container trigger-to-recovery run on 2026-12-02. No production service was queried. The test used the locally cached API image `ghcr.io/ivanzhao299/kingturf-erp-api@sha256:967e89e39b3794a6cde93d53ec820c2c0d4c349f460a8b29bbd36fa096162d08`, PostgreSQL `17.7-alpine3.23`, a run-owned Docker bridge in the RFC 2544 benchmark range, and a tmpfs database.

This is an engineering proof for the implementation, not a release artifact proof: the image predates the current workspace edits. The isolated container received a read-only bind of the current `packages/database/src/index.ts` and a temporary `server.ts` copy from that local image with only the sanitized idle-pool error callback inserted. The final merged candidate image must repeat the same harness without source overlays before it can be treated as candidate evidence.

## Observed transitions

- Baseline: `/health`, `/ready`, and `/version` returned 200; queue counts were zero; no alert was active.
- Stopped only the test database: the API process remained running, `/ready` returned 503, and real `http.request.completed` records produced a 5xx rate of 16.7%. The sampler triggered `api_5xx_rate_high`, `readiness_or_version_failed`, and `event_queue_unavailable`.
- The API emitted one sanitized `database.pool.idle_client_error` event with PostgreSQL shutdown code `57P01`; no error message, query, request content, or credential was emitted.
- Restarted PostgreSQL: because Docker clears a stopped container's tmpfs, the harness reapplied the image's migration set with the real `packages/database/src/cli.ts migrate` command. Readiness and the event queue returned to healthy, and the service alerts recovered.
- Inserted one synthetic outbox event in the temporary database: pending queue and p95 latency alerts triggered; after recording its synthetic delivery and taking a clean one-second sample window, both alerts recovered. The final state file was empty and mode `0600`.

Sanitized samples were retained outside the repository at `/tmp/kingturf-m4-runtime-watch-20261202-final2` during the run. They contain only aggregate counts, status codes, timings, alert codes, and the supplied full Git SHA. No credentials or business payloads are retained.

## Fix made

`pg.Pool` emits `error` when an idle client connection fails. With no listener, Node treated the event as unhandled and terminated the API process before it could return the designed readiness 503. `Database` now always listens for that pool event, optionally passes the error to an injected operational callback, and leaves active query failures as rejected promises. The API callback emits only a validated error code and fixed event name.

## Exact 20960ae7 candidate rehearsal

After the 58d13f1 pre-fix negative and the working-tree source-overlay proof, the root agent supplied clean commit `20960ae74c9bd18ede8b30da0009b246781dab69`. Its API image was rebuilt from the clean minimal archive, all 386 source files were bound to that commit, and the same runtime harness passed **without any source overlay**. The image ID was `sha256:eba168c495002540ad0512025e3dedb78cb79c356eb9f4d81670c00cf69b7ab7`.

That exact-image run kept the API alive through the PostgreSQL stop, observed real HTTP 503 completion records and a sanitized `database.pool.idle_client_error` code `57P01`, and recovered readiness/queue state after restarting PostgreSQL and reapplying migrations to its cleared tmpfs. It then triggered and recovered 5xx, p95 latency, and synthetic queue-backlog alerts. All alert transitions cleared and the private state file ended empty. Sanitized reports: `/tmp/kingturf-m4-runtime-watch-20261202-20960ae7-final`.

This is local exact-image evidence for the 20960ae7 mid-stage candidate, not a final production B/R/C approval. If the final merged commit or image changes, rebuild and rerun this harness with no overlays. This document does not approve any recovery material or authorize production access.
