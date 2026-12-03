import { runT6FinanceSteps } from './helpers/t6-finance';
import { testJourneyAcrossViewports } from '../journey-driver';

testJourneyAcrossViewports(process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full', 'T6', runT6FinanceSteps);
