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
  if (suiteId === 'mvp-full') return `kingturf_test_gov_mvp_${journey.viewport.id}`;
  if (suiteId === 'mvp-j04-specialty')
    return `kingturf_test_gov_mvp_t2_0a0400000000_${journey.viewport.id}`;
  const match = /^mvp-t([1-7])-batch$/u.exec(suiteId);
  const databaseName = process.env.E2E_LOCAL_DATABASE ?? '';
  if (!match || !/^kingturf_test_gov_mvp_t[1-7]_[a-f0-9]{12}_(desktop|mobile)$/u.test(databaseName))
    throw new Error('unsupported suite or disposable database for local database oracle');
  const databaseSuite = /_t([1-7])_/u.exec(databaseName)?.[1];
  if (Number(match[1]) !== Number(databaseSuite))
    throw new Error('local database oracle suite does not match disposable database');
  if (!databaseName.endsWith(`_${journey.viewport.id}`))
    throw new Error('local database oracle viewport does not match disposable database');
  const expectedDatabaseName = databaseName;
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
