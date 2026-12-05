import assert from 'node:assert/strict';

export const MVP_JOURNEY_IDS = Object.freeze(['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']);
export const ACCOUNT_SELF_SERVICE_JOURNEY_IDS = Object.freeze(['A01', 'A02', 'A03', 'A04', 'A05']);

export function journeyIdsForSuite(suiteId) {
  if (suiteId === 'account-self-service') return ACCOUNT_SELF_SERVICE_JOURNEY_IDS;
  if (suiteId === 'mvp-full') return MVP_JOURNEY_IDS;
  if (suiteId === 'mvp-j04-specialty') return MVP_JOURNEY_IDS.slice(0, 2);
  const match = /^mvp-t([1-7])-batch$/u.exec(suiteId);
  if (!match) return undefined;
  const count = Number(match[1]);
  return MVP_JOURNEY_IDS.slice(0, count);
}

export function expectedJourneyDatabase(suiteId, viewportId, requestedName) {
  if (suiteId === 'account-self-service') {
    assert.ok(
      ['desktop', 'mobile'].includes(viewportId),
      'account self-service requires a viewport',
    );
    assert.ok(
      typeof requestedName === 'string' &&
        new RegExp(`^kingturf_test_account_[a-f0-9]{12}_${viewportId}$`, 'u').test(requestedName),
      'account self-service requires its unique disposable viewport database',
    );
    return requestedName;
  }
  if (suiteId === 'mvp-j04-specialty') {
    assert.ok(['desktop', 'mobile'].includes(viewportId), 'J04 specialty requires a viewport');
    return `kingturf_test_gov_mvp_t2_0a0400000000_${viewportId}`;
  }
  if (suiteId === 'mvp-full') {
    assert.ok(['desktop', 'mobile'].includes(viewportId), 'full journey requires a viewport');
    return `kingturf_test_gov_mvp_${viewportId}`;
  }
  const match = /^mvp-t([1-7])-batch$/u.exec(suiteId);
  assert.ok(match, 'unsupported MVP journey suite');
  assert.ok(['desktop', 'mobile'].includes(viewportId), 'batch journey requires a viewport');
  const count = Number(match[1]);
  assert.ok(
    typeof requestedName === 'string' &&
      new RegExp(`^kingturf_test_gov_mvp_t${count}_[a-f0-9]{12}_${viewportId}$`, 'u').test(
        requestedName,
      ),
    'batch journey requires its unique disposable viewport database name',
  );
  return requestedName;
}
