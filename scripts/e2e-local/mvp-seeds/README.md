# Isolated MVP journey fixture contract

Journey fixtures are created only when `E2E_LOCAL_MVP_JOURNEYS=1` and the bootstrap
also has `E2E_LOCAL_MVP_ACCEPTANCE=1` and `E2E_LOCAL_GOVERNANCE=1`. The local `mvp-tN-batch`
runner creates a new random disposable database per viewport and executes the manifest prefix
`t1.mjs` through `tN.mjs` sequentially in that database. The full `mvp-full` suite runs against
`kingturf_test_gov_mvp_desktop` and `kingturf_test_gov_mvp_mobile`. Each mode aggregates and
verifies the two viewport reports after both runs complete. Seeds create fixture rows only for the
selected viewport; they must not make desktop and mobile orders compete in the same MRP run. Both modes run after migrations,
synthetic role accounts, and the current P1 synthetic
baseline are ready. A missing required seeder is a hard failure; there is no skip/pass fallback.

Each module exports:

```js
export async function seedMvpJourneyFixture(
  database,
  { companyId, accounts, runId, journeyFixtures },
) {
  // Insert only synthetic rows into the supplied disposable database.
  return {
    // Return the fixture for the selected viewport only; M4 uses a separate DB per viewport.
    [process.env.MVP_JOURNEY_VIEWPORT]: {
      /* opaque ids and test references */
    },
  };
}
```

`accounts` is an in-memory map keyed by manifest role code. Each role has a distinct
synthetic employee and `employeeId`; its password is generated and stored only in the
0600 credentials file. Do not return credentials from a fixture seeder. Later seeds
receive earlier fixture maps, so T3 can use T2 baseline IDs without depending on P1
sample/demo data. The Playwright process receives only safe fixture JSON as
`MVP_JOURNEY_FIXTURE_DATA` and uses `E2E_LOCAL_DATABASE_URL` for isolated read-only
oracle queries. T2 fixture setup may build on the current synthetic P1 order/contract graph;
the M0 smoke never runs that P1 seed. Neither value is written into the browser evidence report.

The seeder creates the oracle login only after all fixtures exist. It has no role memberships,
is not a superuser, and receives `CONNECT`, schema `USAGE`, and table/sequence `SELECT` only.
The browser never receives the administrator connection. Each fixture module may export
`cleanupMvpJourneyFixture(database, context)`; cleanup runs in reverse order from the runner's
`finally` path, then the oracle role is dropped. The cleanup runner also verifies fixture supplied
trigger/function names are absent from `pg_trigger` and `pg_proc`. A cleanup failure fails the run;
the disposable database is still torn down.
