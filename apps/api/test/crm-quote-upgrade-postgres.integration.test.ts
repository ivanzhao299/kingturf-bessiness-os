import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertMigrationsCurrent, migrate, migrationStatus } from '@kingturf/database';
import { expect, it } from 'vitest';
import { PostgresCrmRepository } from '../src/crm-repositories.js';
import { ownedPostgres } from './fixtures/owned-postgres.js';

const migrations = fileURLToPath(new URL('../../../packages/database/migrations', import.meta.url));

it('upgrades the mainline 0106 registry with retained activity and scoped grants', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'kt-crm-upgrade-'));
  let fixture: Awaited<ReturnType<typeof ownedPostgres>> | undefined;
  try {
    const names = (await readdir(migrations))
      .filter((name) => /^\d{4}_.*[.]sql$/u.test(name))
      .sort();
    const activities = '0107_lead_activities.sql';
    const followUps = '0108_crm_follow_ups.sql';
    expect(names.slice(105, 108)).toEqual([
      '0106_workflow_source_version_bindings.sql',
      activities,
      followUps,
    ]);
    const main = names.slice(0, 106);
    await Promise.all(main.map((name) => copyFile(join(migrations, name), join(prefix, name))));
    fixture = await ownedPostgres('crm_quote_upgrade', prefix);
    const { db, company, context } = fixture;
    const crm = new PostgresCrmRepository(db);
    const customer = await crm.createCustomer(
      { name: 'U01 historical customer', customerNumber: 'U01', tags: [] },
      context.actor,
      randomUUID(),
    );
    const old = await crm.createActivity(
      customer.id,
      {
        leadId: null,
        type: 'NOTE',
        occurredAt: '2026-12-17T12:00:00Z',
        summary: 'U01 historical activity',
        details: {},
      },
      context.actor,
      randomUUID(),
      randomUUID(),
      context.scopes,
      context.anchors,
    );
    await db.query(
      "UPDATE role_permission_grants g SET data_scopes=ARRAY['SELF']::data_scope[] FROM roles r JOIN permissions p ON p.capability='lead:read' WHERE g.role_id=r.id AND g.permission_id=p.id AND r.organization_id=$1 AND r.code='KT_LEAD_OPERATOR'",
      [company],
    );
    const before = await migrationStatus(db, prefix);
    expect(before.map((row) => row.name)).toEqual(main);
    expect(before.every((row) => row.state === 'applied')).toBe(true);

    await copyFile(join(migrations, activities), join(prefix, activities));
    await migrate(db, prefix);
    expect(
      await crm.listActivities(customer.id, context.actor, context.scopes, context.anchors),
    ).toMatchObject([{ id: old.id, summary: old.summary }]);
    const grants = await db.query(
      "SELECT r.code,p.capability,g.data_scopes::text[] AS scopes FROM role_permission_grants g JOIN roles r ON r.id=g.role_id JOIN permissions p ON p.id=g.permission_id WHERE r.organization_id=$1 AND ((r.code='KT_LEAD_OPERATOR' AND p.capability IN ('customer-activity:read','customer-activity:create')) OR (r.code='KT_CUSTOMER_STEWARD' AND p.capability='lead:read')) ORDER BY r.code,p.capability",
      [company],
    );
    expect(grants.rows).toEqual([
      { code: 'KT_CUSTOMER_STEWARD', capability: 'lead:read', scopes: ['COMPANY'] },
      { code: 'KT_LEAD_OPERATOR', capability: 'customer-activity:create', scopes: ['SELF'] },
      { code: 'KT_LEAD_OPERATOR', capability: 'customer-activity:read', scopes: ['SELF'] },
    ]);
    await expect(
      db.query(
        "INSERT INTO customer_activities(tenant_id,activity_type,occurred_at,actor_id,summary,idempotency_key) VALUES($1,'NOTE',now(),$2,'Missing subject',$3)",
        [company, context.actor.employeeId, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await copyFile(join(migrations, followUps), join(prefix, followUps));
    await migrate(db, prefix);
    await migrate(db, prefix);
    const after = await migrationStatus(db, prefix);
    expect(after.slice(0, 106)).toEqual(before);
    expect(after).toHaveLength(108);
    expect(after.every((row) => row.state === 'applied')).toBe(true);
    await expect(assertMigrationsCurrent(db, prefix)).resolves.toBeUndefined();
  } finally {
    try {
      await fixture?.close();
    } finally {
      await rm(prefix, { recursive: true, force: true });
    }
  }
}, 30000);
