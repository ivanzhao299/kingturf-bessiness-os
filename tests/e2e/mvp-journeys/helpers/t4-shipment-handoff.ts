import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { JourneyRunContext } from '../../journey-driver';

const sourceSteps = {
  prepaid: 'shipment.release-prepayment',
  credit: 'shipment.release-credit-sale',
} as const;
type HandoffKind = keyof typeof sourceSteps;

export type T4ShipmentHandoff = Readonly<{
  schemaVersion: 1;
  runId: string;
  viewportId: string;
  sourceJourney: 'T4';
  sourceStep: (typeof sourceSteps)[HandoffKind];
  tenantId: string;
  salesOrderId: string;
  salesOrderLineId: string;
  productionOrderId: string;
  productionRollId: string;
  releaseRequestId: string;
  requestNumber: string;
  requestCorrelationId: string;
  releaseCorrelationId: string;
}>;

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);

const handoffLocation = (viewportId: string, kind: HandoffKind) => {
  const output = process.env.E2E_LOCAL_OUT;
  if (!output || !isAbsolute(output))
    throw new Error('E2E_LOCAL_OUT must point to the isolated journey output directory');
  const runId = process.env.MVP_JOURNEY_RUN_ID;
  if (!runId || !/^[A-Za-z0-9_-]{1,80}$/u.test(runId))
    throw new Error('MVP_JOURNEY_RUN_ID must be a safe run identifier');
  const root = resolve(output);
  const directory = resolve(root, 'journey-handoffs');
  const fileName = kind === 'credit' ? 't4-credit-shipment' : 't4-shipment';
  if (!directory.startsWith(`${root}${sep}`))
    throw new Error('T4 shipment handoff escaped its output directory');
  return {
    runId,
    directory,
    path: join(directory, `${runId}.${viewportId}.${fileName}.json`),
  };
};

const assertValues = (
  values: Omit<
    T4ShipmentHandoff,
    'schemaVersion' | 'runId' | 'viewportId' | 'sourceJourney' | 'sourceStep'
  >,
) => {
  for (const [label, value] of Object.entries(values)) {
    if (label === 'requestNumber') {
      if (!/^[A-Za-z0-9_-]{1,100}$/u.test(value))
        throw new Error('T4 shipment handoff request number is invalid');
    } else if (!isUuid(value)) {
      throw new Error(`T4 shipment handoff ${label} must be a UUID`);
    }
  }
};

export async function writeT4ShipmentHandoff(
  context: Pick<JourneyRunContext, 'viewport'>,
  values: Omit<
    T4ShipmentHandoff,
    'schemaVersion' | 'runId' | 'viewportId' | 'sourceJourney' | 'sourceStep'
  >,
  kind: HandoffKind = 'prepaid',
): Promise<void> {
  assertValues(values);
  const location = handoffLocation(context.viewport.id, kind);
  await mkdir(location.directory, { recursive: true, mode: 0o700 });
  await chmod(location.directory, 0o700);
  const handoff: T4ShipmentHandoff = {
    schemaVersion: 1,
    runId: location.runId,
    viewportId: context.viewport.id,
    sourceJourney: 'T4',
    sourceStep: sourceSteps[kind],
    ...values,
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

export async function readT4ShipmentHandoff(
  context: Pick<JourneyRunContext, 'viewport'>,
  kind: HandoffKind = 'prepaid',
): Promise<T4ShipmentHandoff> {
  const location = handoffLocation(context.viewport.id, kind);
  const metadata = await stat(location.path);
  if ((metadata.mode & 0o077) !== 0)
    throw new Error('T4 shipment handoff permissions must exclude group and other users');
  const value: unknown = JSON.parse(await readFile(location.path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('T4 shipment handoff must be a JSON object');
  const handoff = value as Record<string, unknown>;
  const expectedKeys = [
    'productionOrderId',
    'productionRollId',
    'releaseCorrelationId',
    'releaseRequestId',
    'requestCorrelationId',
    'requestNumber',
    'runId',
    'salesOrderId',
    'salesOrderLineId',
    'schemaVersion',
    'sourceJourney',
    'sourceStep',
    'tenantId',
    'viewportId',
  ].sort();
  if (JSON.stringify(Object.keys(handoff).sort()) !== JSON.stringify(expectedKeys))
    throw new Error('T4 shipment handoff contains missing or unexpected fields');
  if (
    handoff.schemaVersion !== 1 ||
    handoff.runId !== location.runId ||
    handoff.viewportId !== context.viewport.id ||
    handoff.sourceJourney !== 'T4' ||
    handoff.sourceStep !== sourceSteps[kind] ||
    typeof handoff.requestNumber !== 'string'
  )
    throw new Error('T4 shipment handoff does not match this run, viewport, or source step');
  const values = {
    tenantId: handoff.tenantId,
    salesOrderId: handoff.salesOrderId,
    salesOrderLineId: handoff.salesOrderLineId,
    productionOrderId: handoff.productionOrderId,
    productionRollId: handoff.productionRollId,
    releaseRequestId: handoff.releaseRequestId,
    requestNumber: handoff.requestNumber,
    requestCorrelationId: handoff.requestCorrelationId,
    releaseCorrelationId: handoff.releaseCorrelationId,
  };
  assertValues(
    values as Omit<
      T4ShipmentHandoff,
      'schemaVersion' | 'runId' | 'viewportId' | 'sourceJourney' | 'sourceStep'
    >,
  );
  return handoff as T4ShipmentHandoff;
}
