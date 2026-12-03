import { runT3QualitySteps } from './helpers/logistics-quality';
import { runCostT3Steps } from './helpers/manufacturing-cost';
import { testJourneyAcrossViewports, type JourneyRunContext } from '../journey-driver';

type T3Fixture = Readonly<{
  workOrderNumber: string;
  policyId: string;
  accountantEmployeeId: string;
  approverEmployeeId: string;
  supervisorEmployeeId: string;
  qualityPlanVersionId: string;
  qualityReinspectionPlanVersionId: string;
  qualityFailSample: string;
  qualityPassSample: string;
}>;

function fixtureFor(viewportId: string): T3Fixture {
  let fixtures: Record<string, Record<string, T3Fixture>>;
  try {
    fixtures = JSON.parse(process.env.MVP_JOURNEY_FIXTURE_DATA ?? '{}') as Record<
      string,
      Record<string, T3Fixture>
    >;
  } catch {
    throw new Error('synthetic MVP journey fixtures are unavailable');
  }
  const fixture = fixtures.T3?.[viewportId];
  if (!fixture) throw new Error(`T3 fixture for ${viewportId} must be provisioned`);
  return fixture;
}

async function executeT3(journey: JourneyRunContext): Promise<void> {
  const fixture = fixtureFor(journey.viewport.id);
  await runCostT3Steps(journey, fixture);
  await runT3QualitySteps(journey, {
    workOrderNumber: fixture.workOrderNumber,
    qualityPlanVersionId: fixture.qualityPlanVersionId,
    qualityReinspectionPlanVersionId: fixture.qualityReinspectionPlanVersionId,
    qualityFailSample: fixture.qualityFailSample,
    qualityPassSample: fixture.qualityPassSample,
  });
}

testJourneyAcrossViewports(process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full', 'T3', executeT3);
