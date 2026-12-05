import { seedAccountSelfServiceFixture } from './account-self-service-fixture.mjs';

export function seedMvpJourneyFixture(database, context) {
  return seedAccountSelfServiceFixture(database, { ...context, journeyId: 'A01' });
}
