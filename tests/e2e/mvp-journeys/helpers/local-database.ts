type LocalJourneyContext = Readonly<{ viewport: Readonly<{ id: string }> }>;

/** Narrow query surface for read-only journey oracles; keeps pg implementation types out of E2E lint. */
export type JourneyOracleDatabase = Readonly<{
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  query<Row = unknown>(
    text: string,
    values?: readonly unknown[],
  ): Promise<Readonly<{ rows: Row[]; rowCount: number | null }>>;
  close(): Promise<void>;
}>;

/** Guard the read-only oracle against the exact disposable database for this suite/viewport. */
function expectedName(journey: LocalJourneyContext): string {
  const suiteId = process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full';
  const expectedDatabaseName =
    suiteId === 'mvp-full'
      ? `kingturf_test_gov_mvp_${journey.viewport.id}`
      : suiteId === 'mvp-t1-batch'
        ? 'kingturf_test_gov_mvp'
        : '';
  if (!expectedDatabaseName) throw new Error('unsupported suite for local database oracle');
  return expectedDatabaseName;
}

export async function openJourneyOracleDatabase(
  connection: string,
  journey: LocalJourneyContext,
): Promise<JourneyOracleDatabase> {
  const { assertE2ELocalDatabaseTarget, Database } =
    await import('../../../../packages/database/dist/index.js');
  assertE2ELocalDatabaseTarget(connection, process.env.NODE_ENV, expectedName(journey));
  return new Database(connection);
}

export async function assertJourneyOracleTarget(
  connection: string,
  journey: LocalJourneyContext,
): Promise<void> {
  const { assertE2ELocalDatabaseTarget } =
    await import('../../../../packages/database/dist/index.js');
  assertE2ELocalDatabaseTarget(connection, process.env.NODE_ENV, expectedName(journey));
}
