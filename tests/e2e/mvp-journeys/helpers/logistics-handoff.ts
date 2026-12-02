import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { EvidenceObservation, JourneyRunContext } from '../../journey-driver';

export type QualityIsolationHandoff = Readonly<{
  schemaVersion: 1;
  runId: string;
  viewportId: string;
  sourceJourney: 'T3';
  sourceStep: 'quality.isolate-roll';
  orderId: string;
  rollId: string;
  statusCode: number;
  errorCode: string;
  correlationId: string;
  observedState: 'QUARANTINE';
}>;

const safeRunId = (value: string | undefined): string => {
  if (!value || !/^[A-Za-z0-9_-]{1,80}$/u.test(value))
    throw new Error('MVP_JOURNEY_RUN_ID must be a safe run identifier');
  return value;
};

const handoffPath = (
  context: Pick<JourneyRunContext, 'viewport'>,
): { directory: string; path: string; runId: string } => {
  const output = process.env.E2E_LOCAL_OUT;
  if (!output || !isAbsolute(output))
    throw new Error('E2E_LOCAL_OUT must point to the isolated journey output directory');
  const runId = safeRunId(process.env.MVP_JOURNEY_RUN_ID);
  const root = resolve(output);
  const directory = resolve(root, 'journey-handoffs');
  if (!directory.startsWith(`${root}${sep}`))
    throw new Error('Journey handoff path escaped its output directory');
  return { directory, path: join(directory, `${runId}.${context.viewport.id}.json`), runId };
};

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);

export async function writeQualityIsolationHandoff(
  context: Pick<JourneyRunContext, 'viewport'>,
  values: Readonly<{
    orderId: string;
    rollId: string;
    statusCode: number;
    errorCode: string;
    correlationId: string;
    observedState: string;
  }>,
): Promise<void> {
  if (!isUuid(values.orderId) || !isUuid(values.rollId) || !isUuid(values.correlationId))
    throw new Error('T3 quality isolation handoff contains a malformed business UUID');
  if (values.statusCode !== 404 || values.errorCode !== 'not_found')
    throw new Error(
      'T3 blocked shipment handoff must contain the real quality-gate not-found response',
    );
  if (values.observedState !== 'QUARANTINE')
    throw new Error('T3 blocked shipment handoff must read the quarantined lot state');
  const location = handoffPath(context);
  await mkdir(location.directory, { recursive: true, mode: 0o700 });
  await chmod(location.directory, 0o700);
  const handoff: QualityIsolationHandoff = {
    schemaVersion: 1,
    runId: location.runId,
    viewportId: context.viewport.id,
    sourceJourney: 'T3',
    sourceStep: 'quality.isolate-roll',
    orderId: values.orderId,
    rollId: values.rollId,
    statusCode: values.statusCode,
    errorCode: values.errorCode,
    correlationId: values.correlationId,
    observedState: 'QUARANTINE',
  };
  const temporary = `${location.path}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(`${JSON.stringify(handoff)}\n`, { encoding: 'utf8' });
    await file.sync();
  } finally {
    await file.close();
  }
  await chmod(temporary, 0o600);
  await rename(temporary, location.path);
  await chmod(location.path, 0o600);
}

export async function readQualityIsolationHandoff(
  context: Pick<JourneyRunContext, 'viewport'>,
): Promise<QualityIsolationHandoff> {
  const location = handoffPath(context);
  const metadata = await stat(location.path);
  if ((metadata.mode & 0o077) !== 0)
    throw new Error('T3 quality isolation handoff permissions must exclude group and other users');
  const value: unknown = JSON.parse(await readFile(location.path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('T3 quality isolation handoff must be a JSON object');
  const handoff = value as Record<string, unknown>;
  const keys = Object.keys(handoff).sort();
  const expectedKeys = [
    'correlationId',
    'errorCode',
    'observedState',
    'orderId',
    'rollId',
    'runId',
    'schemaVersion',
    'sourceJourney',
    'sourceStep',
    'statusCode',
    'viewportId',
  ].sort();
  if (JSON.stringify(keys) !== JSON.stringify(expectedKeys))
    throw new Error('T3 quality isolation handoff contains missing or unexpected fields');
  if (
    handoff.schemaVersion !== 1 ||
    handoff.runId !== location.runId ||
    handoff.viewportId !== context.viewport.id ||
    handoff.sourceJourney !== 'T3' ||
    handoff.sourceStep !== 'quality.isolate-roll' ||
    handoff.observedState !== 'QUARANTINE' ||
    handoff.statusCode !== 404 ||
    handoff.errorCode !== 'not_found' ||
    !isUuid(handoff.orderId) ||
    !isUuid(handoff.rollId) ||
    !isUuid(handoff.correlationId)
  )
    throw new Error(
      'T3 quality isolation handoff does not match this run, viewport, or rejection contract',
    );
  return handoff as QualityIsolationHandoff;
}

export function handoffObservation(handoff: QualityIsolationHandoff): EvidenceObservation {
  return {
    outcome: 'observed',
    actorRole: 'KT_SHIPMENT_REQUESTER',
    objectId: handoff.rollId,
    requestId: handoff.correlationId,
    statusCode: handoff.statusCode,
    errorCode: handoff.errorCode,
  };
}
