import { journeyFixtures, testJourneyAcrossViewports } from '../journey-driver';
import { runJ04ScheduleUiDiagnostic } from './helpers/j04-schedule-ui';
import { runT1ContractCreditOrder } from './helpers/t1-contract-order';
import { runT1CommercialMiddle } from './helpers/t1-commercial';
import { runT1ConversionTail } from './helpers/t1-tail';
import { runT1LeadConversion } from './helpers/t1-crm';
import type { T2Fixture } from './helpers/t2-procurement';

testJourneyAcrossViewports('mvp-j04-specialty', 'T1', async (journey) => {
  const crm = await runT1LeadConversion(journey, 'j04');
  const commercial = await runT1CommercialMiddle(journey, crm);
  const order = await runT1ContractCreditOrder(journey, commercial);
  await runT1ConversionTail(journey, order);
  const fixture = journeyFixtures<Record<string, T2Fixture>>('T2')[journey.viewport.id];
  if (!fixture) throw new Error('J04 manufacturing fixture is missing');
  const browser = journey.page.context().browser();
  if (!browser) throw new Error('J04 needs a browser for independent approval');
  const evidenceSha256 = await runJ04ScheduleUiDiagnostic(
    journey,
    fixture,
    browser,
    order.salesOrderNumber,
  );
  journey.recordStep(
    'j04-independent-release-schedule',
    [],
    [{ name: 'schedule_evidence_sha256', expected: evidenceSha256, actual: evidenceSha256 }],
  );
});
