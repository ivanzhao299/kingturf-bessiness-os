import { randomUUID } from 'node:crypto';
import type { Actor, AuthorizationContext } from '@kingturf/domain';
import type { DataScope, PermissionKey } from '@kingturf/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApiDependencies } from '../src/app.js';
import { PostgresCommercialRepository } from '../src/commercial-repositories.js';
import { PostgresCrmRepository } from '../src/crm-repositories.js';
import { dispatchFastifyRouteGroup } from '../src/routes/fastify/registry.js';
import { ownedPostgres } from './fixtures/owned-postgres.js';

const subject = (body: unknown) => (body as { item?: unknown }).item;

function auth(actor: Actor, scope: DataScope, caps: readonly PermissionKey[]) {
  return {
    actor,
    permissions: new Map(caps.map((cap) => [cap, { scopes: [scope], fields: null }])),
  } as AuthorizationContext;
}

const leadCaps: readonly PermissionKey[] = [
  'lead:read',
  'customer-activity:read',
  'customer-activity:create',
  'lead-pool:release',
  'lead-pool:claim',
];
const customerCaps: readonly PermissionKey[] = [
  'customer:read',
  'customer-activity:read',
  'customer-activity:create',
  'customer-360:read',
];

describe('CRM follow-up synthetic acceptance on real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof ownedPostgres>>;
  let crm: PostgresCrmRepository;
  let deps: ApiDependencies;
  let newOwner: Actor;
  beforeEach(async () => {
    fixture = await ownedPostgres('crm_followups');
    crm = new PostgresCrmRepository(fixture.db);
    deps = { crm, commercial: new PostgresCommercialRepository(fixture.db) } as ApiDependencies;
    newOwner = { companyId: fixture.company, employeeId: randomUUID() };
    await fixture.db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'F02','Sample second salesperson','f02@sample.test')",
      [newOwner.employeeId, fixture.company, fixture.team],
    );
  }, 30_000);
  afterEach(async () => {
    await fixture.close();
  });

  const request = (
    authorization: AuthorizationContext,
    method: string,
    resource: string,
    body?: object,
  ) =>
    dispatchFastifyRouteGroup(
      {
        method,
        pathname: `/api/v1/${resource.split('?')[0] ?? ''}`,
        ...(typeof body === 'undefined' ? {} : { body }),
        ...(resource.includes('?')
          ? { query: Object.fromEntries(new URLSearchParams(resource.split('?')[1])) }
          : {}),
        headers: { 'idempotency-key': randomUUID() },
      },
      { authorization, correlationId: randomUUID(), dependencies: deps },
    );

  it('L01 transfers one overdue follow-up through lead reassignment and records one completion', async () => {
    const ctx = fixture.context;
    const first = auth(ctx.actor, 'SELF', leadCaps);
    const second = auth(newOwner, 'SELF', leadCaps);
    const manager = auth(ctx.actor, 'COMPANY', ['lead:read', 'lead:reassign']);
    const created = await crm.createLead(
      { title: 'L01 脱敏线索', source: 'EXPO', customerId: null, pool: true },
      ctx.actor,
      randomUUID(),
      ctx.scopes,
      ctx.anchors,
    );
    const lead = await crm.claimLead(
      created.id,
      created.version,
      ctx.actor,
      randomUUID(),
      randomUUID(),
      ['SELF'],
      [],
    );
    const task = `leads/${lead.id}/follow-up`;
    const reassign = {
      action: 'reassign',
      assigneeId: newOwner.employeeId,
      expectedVersion: lead.version,
      reason: 'L01 客户沟通交接',
    };
    const save = {
      action: 'schedule',
      summary: '发送 L01 脱敏样册',
      dueOn: '2001-01-01',
      expectedVersion: 0,
    };

    expect(
      (await request(auth(ctx.actor, 'SELF', ['lead:read']), 'PUT', task, save))?.statusCode,
    ).toBe(403);
    expect(
      (await request(first, 'PUT', task, { ...save, ownerId: newOwner.employeeId }))?.statusCode,
    ).toBe(400);
    expect((await request(first, 'PUT', task, { ...save, dueOn: '2026-02-30' }))?.statusCode).toBe(
      400,
    );
    const scheduled = await request(first, 'PUT', task, save);
    expect(scheduled?.statusCode).toBe(200);
    const open = subject(scheduled?.body) as { id: string; version: number };
    expect(open).toMatchObject({
      ownerId: ctx.actor.employeeId,
      summary: save.summary,
      dueBucket: 'OVERDUE',
      version: 1,
    });
    expect((await request(first, 'PUT', task, save))?.statusCode).toBe(409);

    const endpoint = `leads/${lead.id}/state`;
    expect((await request(first, 'PUT', endpoint, reassign))?.statusCode).toBe(403);
    expect(
      (await request(manager, 'PUT', endpoint, { ...reassign, expectedVersion: 1 }))?.statusCode,
    ).toBe(409);
    expect(
      (await request(manager, 'PUT', endpoint, { ...reassign, assigneeId: ctx.actor.employeeId }))
        ?.statusCode,
    ).toBe(403);
    expect(
      (await request(manager, 'PUT', endpoint, { ...reassign, assigneeId: fixture.otherEmployee }))
        ?.statusCode,
    ).toBe(404);
    expect((await request(manager, 'PUT', endpoint, reassign))?.statusCode).toBe(200);
    expect((await request(first, 'GET', task))?.statusCode).toBe(404);
    const companySales = auth(ctx.actor, 'COMPANY', leadCaps);
    expect((await request(companySales, 'GET', task))?.statusCode).toBe(404);
    expect(
      (
        await request(companySales, 'PUT', task, {
          ...save,
          id: open.id,
          expectedVersion: 2,
        })
      )?.statusCode,
    ).toBe(404);
    expect(
      (
        await request(companySales, 'PUT', task, {
          action: 'complete',
          id: open.id,
          expectedVersion: 2,
        })
      )?.statusCode,
    ).toBe(404);

    expect((await request(first, 'GET', 'leads/follow-ups'))?.body).toMatchObject({ items: [] });
    expect((await request(first, 'GET', 'leads/follow-ups?view=all'))?.statusCode).toBe(403);
    const assigned = { id: open.id, ownerId: newOwner.employeeId, version: 2, dueOn: save.dueOn };
    expect((await request(second, 'GET', 'leads/follow-ups'))?.body).toMatchObject({
      items: [assigned],
    });
    expect((await request(manager, 'GET', 'leads/follow-ups?view=all'))?.body).toMatchObject({
      items: [assigned],
    });
    const foreign = auth(fixture.otherContext.actor, 'COMPANY', leadCaps);
    expect((await request(foreign, 'GET', task))?.statusCode).toBe(404);

    const handoff = await fixture.db.query<{ payload: object }>(
      "SELECT payload FROM domain_event_outbox WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='crm.reassigned'",
      [fixture.company, lead.id],
    );
    expect(handoff.rows[0]?.payload).toMatchObject({
      reason: reassign.reason,
      followUp: {
        id: open.id,
        summary: save.summary,
        dueOn: save.dueOn,
        priorOwner: ctx.actor.employeeId,
        nextOwner: newOwner.employeeId,
      },
    });
    expect(
      (await request(second, 'PUT', task, { action: 'complete', id: open.id, expectedVersion: 1 }))
        ?.statusCode,
    ).toBe(409);
    const finish = { action: 'complete', id: open.id, expectedVersion: 2 };
    const outcomes = await Promise.all([
      request(second, 'PUT', task, finish),
      request(second, 'PUT', task, finish),
    ]);
    expect(outcomes.map((value) => value?.statusCode)).toEqual([200, 200]);
    expect(outcomes[0]?.body).toEqual(outcomes[1]?.body);
    const timeline = await request(second, 'GET', `leads/${lead.id}/activities`);
    expect(timeline?.body).toMatchObject({
      items: [
        {
          type: 'FOLLOW_UP_COMPLETED',
          summary: save.summary,
          customerId: null,
          actorId: newOwner.employeeId,
        },
      ],
    });
    expect((await request(manager, 'GET', task))?.body).toEqual({ item: null });
    const wrongActivity = (
      await fixture.db.query<{ id: string }>(
        "INSERT INTO customer_activities(tenant_id,lead_id,activity_type,occurred_at,actor_id,summary,idempotency_key) SELECT tenant_id,id,'NOTE',now(),$2,'Wrong subject',$3 FROM leads WHERE id=$1 RETURNING id",
        [lead.id, newOwner.employeeId, randomUUID()],
      )
    ).rows[0];
    expect(wrongActivity?.id).toBeDefined();
    const another = await crm.createLead(
      { title: 'Different subject', source: 'EXPO', customerId: null, pool: false },
      ctx.actor,
      randomUUID(),
      ctx.scopes,
      ctx.anchors,
    );
    await expect(
      fixture.db.query(
        "INSERT INTO crm_follow_ups(tenant_id,lead_id,summary,due_on,completed_at,activity_id) VALUES($1,$2,'伪造完成',current_date,now(),$3)",
        [fixture.company, another.id, wrongActivity?.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    const replacement = await request(second, 'PUT', task, { ...save, summary: '下一次跟进' });
    expect(replacement?.statusCode).toBe(200);
    expect(
      (await request(second, 'PUT', task, { ...save, id: open.id, expectedVersion: 1 }))
        ?.statusCode,
    ).toBe(409);
  });

  it('C02 exposes one customer follow-up, updates its Shanghai date bucket and keeps the completion in Customer 360', async () => {
    const ctx = fixture.context;
    const first = auth(ctx.actor, 'SELF', customerCaps);
    const second = auth(newOwner, 'SELF', customerCaps);
    const manager = auth(ctx.actor, 'COMPANY', [
      'customer:read',
      'customer-ownership:assign',
      'customer-ownership:reassign',
    ]);
    const customer = await crm.createCustomer(
      { name: 'C02 脱敏客户', customerNumber: 'C02-TEST', tags: [] },
      ctx.actor,
      randomUUID(),
    );
    const task = `customers/${customer.id}/follow-up`;
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format();
    const save = {
      action: 'schedule',
      summary: '确认 C02 到货要求',
      dueOn: today,
      expectedVersion: 0,
    };
    const firstAssignment = await crm.assign(
      'CUSTOMER',
      customer.id,
      ctx.actor.employeeId,
      customer.version,
      '初始化脱敏样单',
      ctx.actor,
      randomUUID(),
      false,
      ctx.scopes,
      ctx.anchors,
    );
    const saved = await request(first, 'PUT', task, save);
    expect(saved?.body).toMatchObject({ item: { dueBucket: 'TODAY' } });
    const scheduled = subject(saved?.body) as { id: string };
    expect(
      (
        await request(first, 'PUT', task, {
          ...save,
          id: scheduled.id,
          dueOn: '2099-01-01',
          expectedVersion: 1,
        })
      )?.body,
    ).toMatchObject({ item: { dueBucket: 'UPCOMING' } });
    await crm.assign(
      'CUSTOMER',
      customer.id,
      newOwner.employeeId,
      firstAssignment.version,
      '客户跟进交接',
      ctx.actor,
      randomUUID(),
      true,
      ctx.scopes,
      ctx.anchors,
    );
    expect((await request(first, 'GET', task))?.statusCode).toBe(404);
    const result = await request(manager, 'GET', 'customers/follow-ups?view=all');
    expect(result?.body).toMatchObject({ items: [{ ownerId: newOwner.employeeId, version: 3 }] });
    const item = subject((await request(second, 'GET', task))?.body) as { id: string };
    const complete = { action: 'complete', id: item.id, expectedVersion: 3 };
    expect((await request(second, 'PUT', task, complete))?.statusCode).toBe(200);
    const list = await request(second, 'GET', 'customers/follow-ups');
    expect(list?.body).toEqual({ items: [], hasMore: false });
    const view = await request(second, 'GET', `customers/${customer.id}/360`);
    expect(view?.body).toMatchObject({
      activities: [{ type: 'FOLLOW_UP_COMPLETED', summary: save.summary }],
    });
  });

  it('keeps today and upcoming visible when there are over 100 overdue items', async () => {
    const { actor } = fixture.context;
    const { employeeId, companyId } = actor;
    await fixture.db.query(
      `WITH leads_added AS (
        INSERT INTO leads(tenant_id,title,source,status,owner_id,owner_organization_id,created_by,updated_by)
        SELECT $1,'Queue example ' || n,'EXPO','CLAIMED',$2,$3,$2,$2 FROM generate_series(1,103) n
        RETURNING id,title
      )
      INSERT INTO crm_follow_ups(tenant_id,lead_id,owner_id,summary,due_on)
      SELECT $1,id,$2,title, CASE WHEN title='Queue example 102' THEN (now() AT TIME ZONE 'Asia/Shanghai')::date
                                  WHEN title='Queue example 103' THEN '2099-01-01'::date ELSE '2000-01-01'::date END
      FROM leads_added`,
      [companyId, employeeId, fixture.team],
    );
    const result = await request(auth(actor, 'SELF', leadCaps), 'GET', 'leads/follow-ups');
    expect(result?.statusCode).toBe(200);
    const body = result?.body as { items: { dueBucket: string }[]; hasMore: boolean };
    expect(body.hasMore).toBe(true);
    expect(body.items.filter((item) => item.dueBucket === 'OVERDUE')).toHaveLength(100);
    expect(body.items.filter((item) => item.dueBucket === 'TODAY')).toHaveLength(1);
    expect(body.items.filter((item) => item.dueBucket === 'UPCOMING')).toHaveLength(1);
  });
});
