import { testJourneyAcrossViewports, journeyFixtures } from '../journey-driver';
import { runT2ProcurementSteps } from './helpers/t2-procurement';

type Fixture = Parameters<typeof runT2ProcurementSteps>[1];

testJourneyAcrossViewports(
  process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full',
  'T2',
  async (journey) => {
    const fixture = journeyFixtures<Record<string, Fixture>>('T2')[journey.viewport.id];
    if (!fixture) throw new Error(`T2 ${journey.viewport.id} fixture is missing`);
    await runT2ProcurementSteps(journey, fixture);
  },
);
