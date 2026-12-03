import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertNoMvpRollbackHooks } from './registry.mjs';

const fixtures = {
  T1: {
    desktop: {
      rollbackTriggerName: 'mvp_t1_trigger_desktop',
      rollbackFunctionName: 'mvp_t1_failure_desktop',
      rollbackSchemaName: 'mvp_t1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    mobile: {
      rollbackTriggerName: 'mvp_t1_trigger_mobile',
      rollbackFunctionName: 'mvp_t1_failure_mobile',
      rollbackSchemaName: 'mvp_t1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    },
  },
};

test('cleanup oracle checks T1 trigger, function, and private schema removal', async () => {
  const statements = [];
  const database = {
    async query(sql, parameters) {
      statements.push({ sql, parameters });
      return { rowCount: 0, rows: [] };
    },
  };
  await assertNoMvpRollbackHooks(database, fixtures);
  assert.equal(statements.length, 3);
  assert.deepEqual(statements[0].parameters, [['mvp_t1_trigger_desktop', 'mvp_t1_trigger_mobile']]);
  assert.deepEqual(statements[1].parameters, [['mvp_t1_failure_desktop', 'mvp_t1_failure_mobile']]);
  assert.deepEqual(statements[2].parameters, [
    ['mvp_t1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'mvp_t1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
  ]);
});

test('cleanup fails if any random T1 hook schema survives', async () => {
  const database = {
    async query(sql) {
      return { rowCount: sql.includes('WHERE nspname=ANY') ? 1 : 0, rows: [] };
    },
  };
  await assert.rejects(
    assertNoMvpRollbackHooks(database, fixtures),
    /rollback test schema remains after cleanup/,
  );
});
