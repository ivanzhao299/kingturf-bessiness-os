# MVP cross-role browser evidence

`manifest.json` is the required-case registry for T1–T7. Each journey must run at desktop 1440×900 and mobile 390×844. Changes to required cases, step order, or expected command outcomes change the manifest SHA and need review alongside the acceptance-plan change.

The evidence file is an output of the real Playwright cases, not a hand-authored success fixture. Each step must be emitted only after the browser action and its database/API assertions finish. It records stable object/request/receipt UUIDs, technical role keys, expected/actual low-sensitivity assertion values, and command outcomes. It must not include names, credentials, request bodies, screenshots, URLs, or full logs.

After the browser job finishes, the workflow calls:

```sh
pnpm journey:evidence:verify -- \
  --report "$EVIDENCE_REPORT" \
  --suite mvp-full \
  --commit-sha "$GITHUB_SHA" \
  --run-id "$GITHUB_RUN_ID" \
  --api-digest "$API_DIGEST" \
  --web-digest "$WEB_DIGEST"
```

The release checker requires all 14 journey/viewport pairs, exact required steps, no skips or duplicates, correct observed browser dimensions, successful assertions, receipts for committed commands, an error code and no success receipt for rejected commands, HTTP 500 plus the manifest's exact error code and no receipt for a rolled-back transaction, idempotent receipt reuse, and the current commit/run/image/manifest identities. The browser recorder emits evidence after the actual role operations and their API or PostgreSQL assertions complete. The workflow uploads and consumes that report in the same run.

`pnpm journey:t1:local` is a compatibility alias for the manifest-driven local batch runner. Set `MVP_JOURNEY_SUITE_ID=mvp-tN-batch` and use `pnpm journey:batch:local` to run the ordered T1..TN prefix in separate random disposable databases for desktop and mobile; the runner merges and verifies both reports. A disabled suite is accepted only with the explicit local acceptance flags and the disposable loopback database guard. These local batch results remain outside `releaseSuites` and cannot satisfy the complete M4 T1–T7 release gate.

PR browser scope is driven by the checked-in manifest: `mandatorySuites` always run,
`journeyDomains` maps changed domains to required journey IDs, and each enabled suite's
`prBatch` declares the dependency chain (`journeyIds`, `requires`) and local runner. The
selector chooses the smallest enabled batch that covers each affected dependency chain;
uncovered changed journeys block the merged-tree summary. The enabled PR batches cover
T1–T7, and the T7 batch reruns its full T1–T6 dependency chain in both viewports.
The release validator uses `mvp-full` to repeat all seven journeys on the pinned OCI images.

For a real local M0 run, set `E2E_LOCAL_ADMIN_DATABASE_URL` in the shell environment and run `pnpm journey:smoke:governance`. This creates only the fixed disposable database `kingturf_test_gov_mvp`; the existing local e2e harness provisions synthetic accounts, loads the guarded governance fixtures, runs two independent Playwright contexts (1440×900 and 390×844), writes the evidence outside the repository, validates it, and tears the harness down. The database connection value is not printed. The report binds local API source and built Web content fingerprints; those fingerprints are not OCI image digests.

The production release verify job runs `pnpm journey:candidate-images` after the API and Web images are pushed, scanned, imported, and smoke-started. It pulls by immutable `sha256` digest, starts the API and Web images on a private Docker network, prepares only the disposable governance database, runs the M0 browser cases against the actual Web image, and verifies the report against both emitted OCI digests. The job uploads sanitized JSON evidence even when the browser step fails if the reporter produced a report. This remains a candidate-image M0 smoke, not M4 T1–T7 acceptance.

The `mvp-full` suite runs separately on the two candidate images after all seven journeys are enabled. M0 checks governance role handoff.
