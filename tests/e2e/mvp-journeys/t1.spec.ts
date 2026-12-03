import { testJourneyAcrossViewports } from '../journey-driver';
import { runT1ContractCreditOrder } from './helpers/t1-contract-order';
import { runT1CommercialMiddle } from './helpers/t1-commercial';
import { runT1ConversionTail } from './helpers/t1-tail';
import { runT1LeadConversion } from './helpers/t1-crm';

testJourneyAcrossViewports(
  process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full',
  'T1',
  async (journey) => {
    const crm = await runT1LeadConversion(journey);
    const commercial = await runT1CommercialMiddle(journey, crm);
    const order = await runT1ContractCreditOrder(journey, commercial);
    await runT1ConversionTail(journey, order);
  },
);
