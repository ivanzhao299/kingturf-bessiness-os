import { runT4CashSteps } from './helpers/t4-cash';
import { testJourneyAcrossViewports } from '../journey-driver';

testJourneyAcrossViewports(process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full', 'T4', runT4CashSteps);
