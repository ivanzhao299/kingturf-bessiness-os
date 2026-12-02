import {
  journeyFixtures,
  testJourneyAcrossViewports,
  type JourneyRunContext,
} from '../journey-driver';
import { runT5ShipmentSteps, type T5ShipmentFixture } from './helpers/logistics-shipment';

type ViewportFixtures = Record<string, T5ShipmentFixture>;

async function executeT5(journey: JourneyRunContext): Promise<void> {
  const t2 =
    journeyFixtures<Record<string, { workOrderNumber: string; quarantineLocationId: string }>>(
      'T2',
    )[journey.viewport.id];
  const t3 =
    journeyFixtures<Record<string, Omit<T5ShipmentFixture, 'workOrderNumber'>>>('T3')[
      journey.viewport.id
    ];
  const t5 = journeyFixtures<ViewportFixtures>('T5')[journey.viewport.id];
  if (!t2 || !t3 || !t5) throw new Error(`T5 ${journey.viewport.id} fixtures must exist`);
  await runT5ShipmentSteps(
    journey,
    {
      ...t5,
      ...t3,
      workOrderNumber: t2.workOrderNumber,
    },
    t2.quarantineLocationId,
  );
}

testJourneyAcrossViewports(process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full', 'T5', executeT5);
