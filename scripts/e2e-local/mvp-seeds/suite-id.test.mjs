import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectedJourneyDatabase, journeyIdsForSuite } from './suite-id.mjs';

test('batch suites seed the full ordered prefix through their target journey', () => {
  for (let count = 1; count <= 7; count += 1) {
    assert.deepEqual(
      journeyIdsForSuite(`mvp-t${count}-batch`),
      ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].slice(0, count),
    );
  }
  assert.equal(journeyIdsForSuite('mvp-full')?.length, 7);
  assert.equal(journeyIdsForSuite('mvp-t8-batch'), undefined);
  assert.equal(journeyIdsForSuite('mvp-t3-preview'), undefined);
});

test('full suite retains its established isolated viewport database names', () => {
  assert.equal(expectedJourneyDatabase('mvp-full', 'desktop'), 'kingturf_test_gov_mvp_desktop');
  assert.equal(expectedJourneyDatabase('mvp-full', 'mobile'), 'kingturf_test_gov_mvp_mobile');
});

test('batch database identity binds target journey and one viewport to a random name', () => {
  const name = 'kingturf_test_gov_mvp_t3_a1b2c3d4e5f6_mobile';
  assert.equal(expectedJourneyDatabase('mvp-t3-batch', 'mobile', name), name);
  assert.throws(
    () => expectedJourneyDatabase('mvp-t2-batch', 'mobile', name),
    /unique disposable viewport database/u,
  );
  assert.throws(
    () => expectedJourneyDatabase('mvp-t3-batch', 'desktop', name),
    /unique disposable viewport database/u,
  );
  assert.throws(
    () => expectedJourneyDatabase('mvp-t3-batch', 'mobile', 'kingturf_test_gov_mvp'),
    /unique disposable viewport database/u,
  );
});

test('account self-service keeps five dedicated scenarios in isolated viewport databases', () => {
  assert.deepEqual(journeyIdsForSuite('account-self-service'), ['A01', 'A02', 'A03', 'A04', 'A05']);
  const desktop = 'kingturf_test_account_0a0500000000_desktop';
  const mobile = 'kingturf_test_account_a1b2c3d4e5f6_mobile';
  assert.equal(expectedJourneyDatabase('account-self-service', 'desktop', desktop), desktop);
  assert.equal(expectedJourneyDatabase('account-self-service', 'mobile', mobile), mobile);
  assert.throws(
    () => expectedJourneyDatabase('account-self-service', 'mobile', 'kingturf_test_prod_mobile'),
    /unique disposable viewport database/u,
  );
});
