import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqlClient } from '@kingturf/database';
import type { AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies } from '../src/app.js';
import type { DataScope, PermissionKey } from '@kingturf/types';
import { dispatchFastifyRouteGroup } from '../src/routes/fastify/registry.js';
import { PostgresCrmRepository } from '../src/crm-repositories.js';
import { PostgresCommercialRepository } from '../src/commercial-repositories.js';
import { ownedPostgres } from './fixtures/owned-postgres.js';

const id = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('Fixture identifier missing');
  return value;
};
const idOf = (value: { id: string }): string => id(value.id);

function barrier() {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

// TD-CRM-003（TD-TEST-022 同类缺口）：线索列表的加性键 lastActivityAt 由 listLeadPage 的一条
// 参数化聚合 SQL 产生。这里让它在真实 PostgreSQL schema 上执行，钉定四件事：
// ① 取该线索名下活动的最大 occurred_at（多条取最新；挂在别的线索或只挂客户的活动不计）；
// ② 既有 11 个键与 legacy listLeads 逐字节相同（键序 + 取值），legacy 行不含加性键；
// 03 无 customer-activity:read 授权 → 不聚合，字段恒为 null；
// ④ 数据范围：看不到的线索不出现在结果里；活动读授权范围内看不到其客户的线索，字段为 null。
describe('lead lastActivityAt aggregate on the real PostgreSQL schema (TD-CRM-003)', () => {
  let fixture: Awaited<ReturnType<typeof ownedPostgres>> | undefined;
  let repository: PostgresCrmRepository;

  beforeEach(async () => {
    fixture = await ownedPostgres('crm_lead_activity');
    repository = new PostgresCrmRepository(fixture.db);
  }, 30_000);
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  const activity = (customerId: string, leadId: string | null, occurredAt: string) => {
    if (!fixture) throw new Error('Owned fixture not initialized');
    const { actor, scopes, anchors } = fixture.context;
    return repository.createActivity(
      customerId,
      { leadId, type: 'CALL', occurredAt, summary: `Call at ${occurredAt}`, details: {} },
      actor,
      randomUUID(),
      randomUUID(),
      scopes,
      anchors,
    );
  };

  it('aggregates the latest activity of each lead; existing keys stay byte-identical to legacy', async () => {
    if (!fixture) throw new Error('Owned fixture not initialized');
    const { actor, scopes, anchors } = fixture.context;
    const customerA = await repository.createCustomer(
      { name: 'Activity customer A', customerNumber: 'CUST-LA-1', tags: [] },
      actor,
      randomUUID(),
    );
    const customerB = await repository.createCustomer(
      { name: 'Activity customer B', customerNumber: 'CUST-LA-2', tags: [] },
      actor,
      randomUUID(),
    );
    const customerAId = idOf(customerA);
    const customerBId = idOf(customerB);
    const lead1 = await repository.createLead(
      { title: 'Two activities', source: 'WEBSITE', customerId: customerAId, pool: false },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    const lead2 = await repository.createLead(
      { title: 'One activity', source: 'EXPO', customerId: customerBId, pool: false },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    const lead3 = await repository.createLead(
      { title: 'No activity', source: 'REFERRAL', customerId: customerAId, pool: false },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    const pooled = await repository.createLead(
      { title: 'Pool lead without customer', source: 'WEBSITE', customerId: null, pool: true },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    const lead1Id = idOf(lead1);
    const lead2Id = idOf(lead2);
    const lead3Id = idOf(lead3);
    // 同一线索两条：较早一条不得盖过较新一条。
    await activity(customerAId, lead1Id, '2026-01-02T03:04:05.000Z');
    await activity(customerAId, lead1Id, '2026-03-04T05:06:07.000Z');
    await activity(customerBId, lead2Id, '2026-02-02T03:04:05.000Z');
    // 只挂客户、不挂线索的活动（时间最晚）不得计入该客户名下的任何线索。
    await activity(customerAId, null, '2026-12-31T23:59:59.000Z');

    const grant = { scopes, anchors };
    const page = await repository.listLeadPage(actor, scopes, anchors, { limit: 100 }, grant);
    const lastOf = new Map(page.items.map((row) => [row.id, row.lastActivityAt]));
    expect(lastOf.get(lead1Id)).toBe('2026-03-04T05:06:07.000Z');
    expect(lastOf.get(lead2Id)).toBe('2026-02-02T03:04:05.000Z');
    expect(lastOf.get(lead3Id)).toBeNull();
    expect(lastOf.get(idOf(pooled))).toBeNull();
    expect(page.nextCursor).toBeNull();

    // ② 既有键逐字节守恒：加性项去掉末尾的 lastActivityAt 键后，JSON 字节序列等于 legacy 行。
    //（legacy listLeads 不带 pool 时同样返回公海线索，故四条逐一比对。）
    const legacyById = new Map(
      (await repository.listLeads(actor, scopes, anchors)).map((row) => [row.id, row]),
    );
    expect(page.items).toHaveLength(4);
    for (const item of page.items) {
      const legacy = legacyById.get(item.id);
      if (!legacy) throw new Error('Legacy row missing for a listed lead');
      expect('lastActivityAt' in legacy).toBe(false);
      const { lastActivityAt, ...existing } = item;
      expect(JSON.stringify(existing)).toBe(JSON.stringify(legacy));
      expect(lastActivityAt).toBe(lastOf.get(item.id));
    }
    const pool = await repository.listLeadPage(
      actor,
      scopes,
      anchors,
      { limit: 100, pool: true },
      grant,
    );
    expect(pool.items.map((row) => row.id)).toEqual([idOf(pooled)]);
    const pooledLegacy = (await repository.listLeads(actor, scopes, anchors, true)).find(
      (row) => row.id === idOf(pooled),
    );
    const pooledRow = pool.items[0];
    if (!pooledRow || !pooledLegacy) throw new Error('Pool lead row missing');
    const { lastActivityAt: pooledLast, ...pooledExisting } = pooledRow;
    expect(pooledLast).toBeNull();
    expect(JSON.stringify(pooledExisting)).toBe(JSON.stringify(pooledLegacy));
  });

  it('does not aggregate without the activity read grant', async () => {
    if (!fixture) throw new Error('Owned fixture not initialized');
    const { actor, scopes, anchors } = fixture.context;
    const customer = await repository.createCustomer(
      { name: 'Grant customer', customerNumber: 'CUST-LA-G', tags: [] },
      actor,
      randomUUID(),
    );
    const customerId = idOf(customer);
    const lead = await repository.createLead(
      { title: 'Granted lead', source: 'WEBSITE', customerId, pool: false },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    await activity(customerId, idOf(lead), '2026-01-02T03:04:05.000Z');
    const implicit = await repository.listLeadPage(actor, scopes, anchors, { limit: 10 });
    expect(implicit.items.map((row) => row.lastActivityAt)).toEqual([null]);
    const explicit = await repository.listLeadPage(
      actor,
      scopes,
      anchors,
      { limit: 10 },
      { scopes: [], anchors },
    );
    expect(explicit.items.map((row) => row.lastActivityAt)).toEqual([null]);
  });

  it('is bound by the lead DataScope and by the activity grant’s customer visibility', async () => {
    if (!fixture) throw new Error('Owned fixture not initialized');
    const { db, company } = fixture;
    const { actor, scopes, anchors } = fixture.context;
    const { otherContext } = fixture;
    const peerTeam = randomUUID();
    const peer = randomUUID();
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$2,'PEER','Peer','TEAM')",
      [peerTeam, company],
    );
    await db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'PEER','Peer','peer@owned.test')",
      [peer, company, peerTeam],
    );
    const peerActor = { companyId: company, employeeId: peer };
    const customer = await repository.createCustomer(
      { name: 'Scoped customer', customerNumber: 'CUST-LA-S', tags: [] },
      actor,
      randomUUID(),
    );
    const customerId = idOf(customer);
    const mine = await repository.createLead(
      { title: 'Owned by fixture actor', source: 'WEBSITE', customerId, pool: true },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    // 两条线索都从公海创建后各认领给本人，数据范围按负责人区分。
    await repository.claimLead(
      idOf(mine),
      mine.version,
      actor,
      randomUUID(),
      randomUUID(),
      ['SELF'],
      [],
    );
    // peer 的线索：由 fixture actor 以 COMPANY 范围创建，再认领给 peer。
    const theirs = await repository.createLead(
      { title: 'Owned by peer', source: 'WEBSITE', customerId, pool: true },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    await repository.claimLead(
      idOf(theirs),
      theirs.version,
      peerActor,
      randomUUID(),
      randomUUID(),
      ['SELF'],
      [],
    );
    await activity(customerId, idOf(mine), '2026-01-02T03:04:05.000Z');
    await activity(customerId, idOf(theirs), '2026-02-02T03:04:05.000Z');

    // 数据范围受限的账号（peer，仅本人）：看不到 fixture actor 的线索，自然也拿不到它的活动时间。
    const selfScopes = ['SELF'] as const;
    const selfPage = await repository.listLeadPage(
      peerActor,
      selfScopes,
      [],
      { limit: 100 },
      { scopes: ['COMPANY'], anchors: [] },
    );
    expect(selfPage.items.map((row) => row.id)).toEqual([idOf(theirs)]);
    expect(selfPage.items[0]?.lastActivityAt).toBe('2026-02-02T03:04:05.000Z');

    // 活动读授权同样只到本人：活动的客户此刻归 fixture actor（无负责人→不可见），线索可见但时间为 null。
    const narrowActivity = await repository.listLeadPage(
      peerActor,
      selfScopes,
      [],
      { limit: 100 },
      { scopes: selfScopes, anchors: [] },
    );
    expect(narrowActivity.items.map((row) => [row.id, row.lastActivityAt])).toEqual([
      [idOf(theirs), null],
    ]);
    // 客户负责人改为 peer 后，同一授权下时间出现——线索读权限没有放宽活动的可见面。
    await repository.assign(
      'CUSTOMER',
      customerId,
      peer,
      customer.version,
      'peer takes over',
      actor,
      randomUUID(),
      false,
      scopes,
      anchors,
    );
    const afterOwnership = await repository.listLeadPage(
      peerActor,
      selfScopes,
      [],
      { limit: 100 },
      { scopes: selfScopes, anchors: [] },
    );
    expect(afterOwnership.items.map((row) => [row.id, row.lastActivityAt])).toEqual([
      [idOf(theirs), '2026-02-02T03:04:05.000Z'],
    ]);

    // 活动读授权范围比线索读授权宽时，时间仍只跟随已列出的线索（fixture actor 看不到 peer 的线索）。
    const actorSelf = await repository.listLeadPage(
      actor,
      selfScopes,
      [],
      { limit: 100 },
      { scopes: ['COMPANY'], anchors: [] },
    );
    expect(actorSelf.items.map((row) => [row.id, row.lastActivityAt])).toEqual([
      [idOf(mine), '2026-01-02T03:04:05.000Z'],
    ]);

    // 租户隔离：另一家公司读不到任何线索。
    const foreign = await repository.listLeadPage(
      otherContext.actor,
      ['COMPANY'],
      [],
      { limit: 100 },
      { scopes: ['COMPANY'], anchors: [] },
    );
    expect(foreign.items).toEqual([]);
  });

  it('records an unconverted lead activity through HTTP routes and protects its timeline and replay', async () => {
    if (!fixture) throw new Error('Owned fixture not initialized');
    const { actor, scopes, anchors } = fixture.context;
    const commercial = new PostgresCommercialRepository(fixture.db);
    const item = await repository.createLead(
      { title: 'L01 synthetic lead', source: 'EXPO', customerId: null, pool: true },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    await repository.claimLead(
      item.id,
      item.version,
      actor,
      randomUUID(),
      randomUUID(),
      ['SELF'],
      [],
    );
    const pathname = `/api/v1/leads/${item.id}/activities`;
    const auth = (
      subject = actor,
      lead: readonly DataScope[] = ['SELF'],
      read: readonly DataScope[] = ['SELF'],
      create: readonly DataScope[] = ['SELF'],
    ) =>
      ({
        actor: subject,
        permissions: new Map<PermissionKey, { scopes: readonly DataScope[]; fields: null }>([
          ['lead:read', { scopes: lead, fields: null }],
          ['customer-activity:read', { scopes: read, fields: null }],
          ['customer-activity:create', { scopes: create, fields: null }],
        ]),
      }) as AuthorizationContext;
    const occurredAt = '2026-12-17T12:00:00.000Z';
    const headers = { 'idempotency-key': randomUUID() };
    const body = { type: 'NOTE', summary: 'L01 sample call', occurredAt };
    const call = (method: 'GET' | 'POST', authorization = auth(), input = body) =>
      dispatchFastifyRouteGroup(
        { pathname, method, headers, ...(method === 'POST' ? { body: input } : {}) },
        {
          authorization,
          correlationId: randomUUID(),
          dependencies: { crm: repository, commercial } as ApiDependencies,
        },
      );
    expect((await call('POST', auth(actor, ['SELF'], ['SELF'], [])))?.statusCode).toBe(403);
    expect((await call('GET', auth(actor, [], ['SELF'])))?.statusCode).toBe(403);
    const created = await call('POST');
    expect(created?.statusCode).toBe(201);
    expect((await call('POST'))?.body).toEqual(created?.body);
    expect(
      (await call('POST', auth(), { ...body, summary: 'Different payload' }))?.statusCode,
    ).toBe(409);
    expect((await call('GET'))?.body).toEqual({
      items: [
        expect.objectContaining({
          customerId: null,
          leadId: item.id,
          occurredAt,
          summary: body.summary,
        }),
      ],
    });
    expect((await call('GET', auth(fixture.otherContext.actor)))?.statusCode).toBe(404);
    const ownScope = { scopes: ['SELF'] as const, anchors };
    const page = await repository.listLeadPage(actor, scopes, anchors, { limit: 100 }, ownScope);
    expect(page.items.find((row) => row.id === item.id)?.lastActivityAt).toBe(occurredAt);
    await expect(
      fixture.db.query(
        'UPDATE customer_activities SET lead_id=NULL WHERE tenant_id=$1 AND lead_id=$2',
        [actor.companyId, item.id],
      ),
    ).rejects.toMatchObject({ code: 'P0001' });
    const persisted = await fixture.db.query(
      'SELECT id FROM customer_activities WHERE tenant_id=$1 AND lead_id=$2',
      [actor.companyId, item.id],
    );
    expect(persisted.rowCount).toBe(1);
  });

  it('shares activities recorded on a linked lead with Customer 360 only within both subject scopes', async () => {
    if (!fixture) throw new Error('Owned fixture not initialized');
    const { actor, scopes, anchors } = fixture.context;
    const company = { scopes, anchors };
    const self = { scopes: ['SELF'] as const, anchors };
    const customer = await repository.createCustomer(
      { name: 'C02 linked activity customer', customerNumber: 'C02-A1', tags: [] },
      actor,
      randomUUID(),
    );
    const lead = await repository.createLead(
      { title: 'C02 linked lead', source: 'EXPO', customerId: customer.id, pool: true },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    await repository.claimLead(
      lead.id,
      lead.version,
      actor,
      randomUUID(),
      randomUUID(),
      ['SELF'],
      [],
    );
    const input = {
      type: 'NOTE',
      summary: 'C02 shared activity',
      occurredAt: '2026-12-17T12:00:00Z',
      details: {},
    };
    const key = randomUUID();
    await expect(
      repository.createLeadActivity(lead.id, input, actor, randomUUID(), key, self, self),
    ).rejects.toMatchObject({ code: 'not_found' });
    const result = await repository.createLeadActivity(
      lead.id,
      input,
      actor,
      randomUUID(),
      key,
      self,
      company,
    );
    const replay = await repository.createLeadActivity(
      lead.id,
      input,
      actor,
      randomUUID(),
      key,
      self,
      company,
    );
    expect(replay.id).toBe(result.id);
    expect(result.customerId).toBe(customer.id);
    expect(await repository.listLeadActivities(lead.id, actor, self, company)).toMatchObject([
      { id: result.id },
    ]);
    expect(await repository.listLeadActivities(lead.id, actor, self, self)).toEqual([]);
    const view = await repository.customer360(
      customer.id,
      actor,
      scopes,
      anchors,
      { email: false, phone: false },
      {
        activities: company,
      },
    );
    expect(view?.activities).toMatchObject([{ id: result.id, leadId: lead.id }]);
  });

  it.each(['customer', 'lead'] as const)(
    'serializes lead conversion with a concurrent linked %s activity',
    async (entry) => {
      if (!fixture) throw new Error('Owned fixture not initialized');
      const {
        db,
        context: { actor, scopes, anchors },
      } = fixture;
      const grant = { scopes, anchors };
      const customer = await repository.createCustomer(
        { name: 'Concurrent conversion customer', customerNumber: 'C02-CONCURRENT', tags: [] },
        actor,
        randomUUID(),
      );
      const lead = await repository.createLead(
        { title: 'Concurrent lead', source: 'EXPO', customerId: customer.id, pool: true },
        actor,
        randomUUID(),
        scopes,
        anchors,
      );
      const claimed = await repository.claimLead(
        lead.id,
        lead.version,
        actor,
        randomUUID(),
        randomUUID(),
        scopes,
        anchors,
      );
      const leadLocked = barrier();
      const activityUsingLead = barrier();
      // Pause conversion after PG grants its lead lock. The activity transaction then
      // runs until it attempts its first lead lock, explicit or through the FK.
      const intercept = (tx: SqlClient, conversion: boolean): SqlClient => ({
        // Keep the query's typed projection while coordinating the two transactions.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
        query: async <T extends Record<string, unknown>>(
          sql: string,
          values?: readonly unknown[],
        ): Promise<Readonly<{ rows: T[]; rowCount: number | null }>> => {
          const leadLock = /FROM leads .* FOR (?:UPDATE|NO KEY UPDATE|KEY SHARE)$/u.test(sql);
          const activityInsert = sql.startsWith('INSERT INTO customer_activities(');
          if (!conversion && (leadLock || activityInsert)) activityUsingLead.release();
          const result = await tx.query<T>(sql, values);
          if (conversion && leadLock) {
            leadLocked.release();
            await activityUsingLead.wait;
          }
          return result;
        },
      });
      const observed = (conversion: boolean) =>
        new PostgresCrmRepository({
          query: db.query.bind(db),
          transaction: (work) => db.transaction((tx) => work(intercept(tx, conversion))),
        });
      const converting = observed(true).convertLead(
        lead.id,
        {
          customerId: customer.id,
          expectedVersion: claimed.version,
          opportunityName: 'C02 conversion',
          value: '100.00',
          currency: 'USD',
          probabilityBasisPoints: 5000,
          expectedCloseDate: '2030-01-01',
          reason: 'Qualified sample',
        },
        actor,
        randomUUID(),
        randomUUID(),
        scopes,
        anchors,
      );
      await Promise.race([leadLocked.wait, converting]);
      const writer = observed(false);
      const input = {
        type: 'NOTE',
        summary: 'Concurrent activity',
        occurredAt: '2026-12-17T12:00:00Z',
        details: {},
      };
      const writing =
        entry === 'lead'
          ? writer.createLeadActivity(
              lead.id,
              input,
              actor,
              randomUUID(),
              randomUUID(),
              grant,
              grant,
            )
          : writer.createActivity(
              customer.id,
              { ...input, leadId: lead.id },
              actor,
              randomUUID(),
              randomUUID(),
              scopes,
              anchors,
            );
      const [converted, written] = await Promise.allSettled([converting, writing]);
      expect(converted).toMatchObject({ status: 'fulfilled', value: { status: 'CONVERTED' } });
      expect(written).toMatchObject({
        status: 'fulfilled',
        value: { customerId: customer.id, leadId: lead.id },
      });
      expect(await repository.listLeadActivities(lead.id, actor, grant, grant)).toMatchObject([
        { customerId: customer.id, summary: input.summary },
      ]);
    },
    15_000,
  );

  it('replays an activity on its original lead and keeps the open follow-up there after conversion', async () => {
    if (!fixture) throw new Error('Owned fixture not initialized');
    const { actor, scopes, anchors } = fixture.context;
    const company = { scopes, anchors };
    const self = { scopes: ['SELF'] as const, anchors };
    const customer = await repository.createCustomer(
      { name: 'Customer for later conversion', customerNumber: 'L01-CONVERSION', tags: [] },
      actor,
      randomUUID(),
    );
    const lead = await repository.createLead(
      { title: 'L01 conversion', source: 'EXPO', customerId: null, pool: true },
      actor,
      randomUUID(),
      scopes,
      anchors,
    );
    const claimed = await repository.claimLead(
      lead.id,
      lead.version,
      actor,
      randomUUID(),
      randomUUID(),
      scopes,
      anchors,
    );
    const input = {
      type: 'NOTE',
      summary: 'Before conversion',
      occurredAt: '2026-12-17T12:00:00Z',
      details: {},
    };
    const key = randomUUID();
    const write = () =>
      repository.createLeadActivity(lead.id, input, actor, randomUUID(), key, self, self);
    const created = await write();
    const followUp = await repository.followUps.write(
      'LEAD',
      lead.id,
      actor,
      { subject: self, action: self },
      {
        action: 'schedule',
        id: null,
        expectedVersion: 0,
        summary: 'Call again',
        dueOn: '2030-01-01',
      },
      randomUUID(),
    );
    await repository.convertLead(
      lead.id,
      {
        customerId: customer.id,
        expectedVersion: claimed.version,
        opportunityName: 'L01 opportunity',
        value: '100.00',
        currency: 'USD',
        probabilityBasisPoints: 5000,
        expectedCloseDate: '2030-01-01',
        reason: 'Qualified sample',
      },
      actor,
      randomUUID(),
      randomUUID(),
      scopes,
      anchors,
    );
    expect(await write()).toEqual(created);
    expect(await repository.listLeadActivities(lead.id, actor, self, self)).toMatchObject([
      { id: created.id, customerId: null },
    ]);
    expect(await repository.listActivities(customer.id, actor, scopes, anchors)).toEqual([]);
    const companyAccess = { subject: company, action: company, supervisor: company };
    expect(await repository.followUps.get('LEAD', lead.id, actor, companyAccess)).toMatchObject({
      id: followUp.id,
    });
    expect(
      await repository.followUps.get('CUSTOMER', customer.id, actor, companyAccess),
    ).toBeNull();
  });
});
