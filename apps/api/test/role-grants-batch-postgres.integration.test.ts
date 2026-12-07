import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownedHttpApi } from './fixtures/owned-http-api.js';
import { ownedPostgres } from './fixtures/owned-postgres.js';

type Settings = { permissionId: string; scopes: string[]; fields: string[] | null };
describe('role grant commands over HTTP and PostgreSQL', () => {
  let db: Awaited<ReturnType<typeof ownedPostgres>>;
  let api: Awaited<ReturnType<typeof ownedHttpApi>>;
  let admin: Awaited<ReturnType<typeof api.user>>;
  let reader: Awaited<ReturnType<typeof api.user>>;
  let ids: string[];
  let cleanupHttp: (() => Promise<void>) | undefined;
  let cleanupDb: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    db = await ownedPostgres('role_batch');
    cleanupDb = db.close;
    api = await ownedHttpApi(db);
    cleanupHttp = api.close;
    admin = await api.user(db.employee, db.company);
    reader = await api.user(db.otherEmployee, db.otherCompany);
    await admin.grant(['role:read', 'role:manage', 'audit:read'], ['COMPANY']);
    await reader.grant(['role:read'], ['COMPANY']);
    ids = (
      await db.db.query<{ id: string }>('SELECT id FROM permissions ORDER BY id LIMIT 4')
    ).rows.map((r) => r.id);
    expect(ids).toHaveLength(4);
  }, 60000);
  afterAll(async () => {
    try {
      await cleanupHttp?.();
    } finally {
      await cleanupDb?.();
    }
  });
  async function role(company = db.company) {
    const id = randomUUID();
    await db.db.query(
      "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,$1::uuid::text,'验收角色')",
      [id, company],
    );
    return id;
  }
  function grant(index: number): Settings {
    const permissionId = ids[index];
    if (!permissionId) throw new Error('缺少验收能力');
    return { permissionId, scopes: ['SELF'], fields: ['id'] };
  }
  const post = (roleId: string, items: Settings[]) =>
    admin.request('/api/v1/grants/batch', 'POST', { roleId, items });
  const grants = async (id: string) =>
    (
      await db.db.query<Settings>(
        'SELECT permission_id AS "permissionId",data_scopes::text[] AS scopes,field_allowlist AS fields FROM role_permission_grants WHERE role_id=$1 ORDER BY permission_id',
        [id],
      )
    ).rows;
  const audits = async (id: string) =>
    (
      await db.db.query<{ metadata: Settings; correlation_id: string }>(
        "SELECT metadata,correlation_id FROM audit_events WHERE target_id=$1 AND action='authorization.grant' ORDER BY metadata->>'permissionId'",
        [id],
      )
    ).rows;
  it('adds three grants, preserves existing scopes and fields, and exposes each audit through the audit API', async () => {
    const id = await role();
    const prior = { ...grant(3), scopes: ['GROUP', 'TEAM'], fields: ['id', 'code'] };
    expect((await admin.request('/api/v1/grants', 'POST', { roleId: id, ...prior })).status).toBe(
      204,
    );
    const before = await grants(id);
    const items = [grant(0), { ...grant(1), fields: null }, grant(2)];
    const response = await post(id, items);
    expect(response.status).toBe(201);
    const { added, correlationId } = (await response.json()) as {
      added: number;
      correlationId: string;
    };
    expect(added).toBe(3);
    expect(await grants(id)).toEqual([...items, ...before]);
    const events = (await audits(id)).filter((e) => e.correlation_id === correlationId);
    expect(events.map((e) => e.metadata)).toEqual(items);
    const observed = await admin.request('/api/v1/audit-events?correlationId=' + correlationId);
    expect(observed.status).toBe(200);
    const page = (await observed.json()) as { items: { id: string }[] };
    expect(page.items).toHaveLength(3);
    const auditItems: Settings[] = [];
    for (const event of page.items) {
      const detail = await admin.request('/api/v1/audit-events/' + event.id);
      expect(detail.status).toBe(200);
      const entry = (await detail.json()) as { metadata: Settings };
      auditItems.push(entry.metadata);
      expect(entry).toMatchObject({
        targetId: id,
        actorId: db.employee,
        correlationId,
        action: 'authorization.grant',
      });
    }
    expect(auditItems.sort((a, b) => a.permissionId.localeCompare(b.permissionId))).toEqual(items);
    expect((await post(id, items)).status).toBe(409);
    expect(await grants(id)).toEqual([...items, ...before]);
    expect(await audits(id)).toHaveLength(4);
  });
  it('rolls back rows and audits for a conflict on the last item and for a late audit failure', async () => {
    const id = await role();
    expect((await post(id, [grant(2)])).status).toBe(201);
    const prior = await grants(id),
      events = await audits(id);
    expect((await post(id, [grant(0), grant(1), grant(2)])).status).toBe(409);
    expect(await grants(id)).toEqual(prior);
    expect(await audits(id)).toEqual(events);
    await db.db
      .query(`CREATE FUNCTION reject_role_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.action='authorization.grant' AND NEW.metadata->'fields' ? 'rejectAudit' THEN RAISE EXCEPTION 'synthetic late audit failure'; END IF; RETURN NEW; END $$`);
    await db.db.query(
      'CREATE TRIGGER reject_role_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_role_audit()',
    );
    expect((await post(id, [grant(0), { ...grant(1), fields: ['rejectAudit'] }])).status).toBe(500);
    expect(await grants(id)).toEqual(prior);
    expect(await audits(id)).toEqual(events);
  });
  it('rejects unauthorized, cross-company, invalid and overlapping writes without partial results', async () => {
    const id = await role(db.otherCompany);
    expect((await post(id, [grant(0)])).status).toBe(404);
    expect(
      (await reader.request('/api/v1/grants/batch', 'POST', { roleId: id, items: [grant(0)] }))
        .status,
    ).toBe(403);
    expect(await grants(id)).toEqual([]);
    expect(await audits(id)).toEqual([]);
    const mine = await role();
    for (const items of [
      [],
      Array.from({ length: 201 }, () => grant(0)),
      [grant(0), grant(0)],
      [{ ...grant(0), scopes: ['invalid'] }],
      [{ ...grant(0), fields: ['invalid field'] }],
    ]) {
      expect((await post(mine, items)).status).toBe(400);
    }
    expect((await post(mine, [grant(0), { ...grant(1), permissionId: randomUUID() }])).status).toBe(
      409,
    );
    expect(await grants(mine)).toEqual([]);
    expect(await audits(mine)).toEqual([]);
    const results = await Promise.all([
      post(mine, [grant(0), grant(1)]),
      post(mine, [grant(1), grant(2)]),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const winner = results[0].status === 201 ? [grant(0), grant(1)] : [grant(1), grant(2)];
    expect(await grants(mine)).toEqual(winner);
    expect((await audits(mine)).map((e) => e.metadata)).toEqual(winner);
  });
  it('edits only a matching original grant and never recreates a revoked one', async () => {
    const id = await role();
    const old = grant(0);
    await post(id, [old]);
    const edited = { ...old, scopes: ['GROUP', 'TEAM'], fields: ['code'] };
    const change = () =>
      admin.request('/api/v1/grants/edit', 'POST', {
        roleId: id,
        item: edited,
        expected: { scopes: old.scopes, fields: old.fields },
      });
    expect((await change()).status).toBe(204);
    expect((await change()).status).toBe(409);
    expect(await grants(id)).toEqual([edited]);
    expect(
      (
        await admin.request('/api/v1/grants', 'DELETE', {
          roleId: id,
          permissionId: old.permissionId,
        })
      ).status,
    ).toBe(204);
    expect((await change()).status).toBe(409);
    expect(await grants(id)).toEqual([]);
  });
  it('paginates only the requested role and keeps company and cursor boundaries', async () => {
    const id = await role();
    const other = await role();
    expect((await post(id, [grant(0), grant(1)])).status).toBe(201);
    expect((await post(other, [grant(2)])).status).toBe(201);
    const query = '/api/v1/grants?limit=1&roleId=';
    const first = await admin.request(query + id);
    expect(first.status).toBe(200);
    const page = (await first.json()) as {
      items: { roleId: string; permissionId: string }[];
      nextCursor: string;
    };
    expect(page.items.map((r) => r.roleId)).toEqual([id]);
    expect(page.nextCursor).toBeTruthy();
    // Removing the boundary record between two requests must not truncate this role's remaining page.
    const firstId = page.items[0]?.permissionId;
    expect(
      (await admin.request('/api/v1/grants', 'DELETE', { roleId: id, permissionId: firstId }))
        .status,
    ).toBe(204);
    const second = await admin.request(query + id + '&cursor=' + page.nextCursor);
    expect(second.status).toBe(200);
    const end = (await second.json()) as typeof page;
    expect(end.items.map((r) => r.roleId)).toEqual([id]);
    expect(end.nextCursor).toBeNull();
    expect([...page.items, ...end.items].map((r) => r.permissionId).sort()).toEqual([
      grant(0).permissionId,
      grant(1).permissionId,
    ]);
    expect((await admin.request(query + other + '&cursor=' + page.nextCursor)).status).toBe(400);
    expect((await admin.request(query + 'invalid')).status).toBe(400);
    const malformed = id + '.' + '-'.repeat(36);
    expect((await admin.request(query + id + '&cursor=' + malformed)).status).toBe(400);
    const foreignCursor = await reader.request(
      '/api/v1/grants?cursor=' + other + '.' + grant(2).permissionId,
    );
    expect(foreignCursor.status).toBe(200);
    expect(await foreignCursor.json()).toEqual({ items: [], nextCursor: null });
    const foreign = await reader.request(query + id);
    expect(foreign.status).toBe(200);
    expect(await foreign.json()).toEqual({ items: [], nextCursor: null });
  });
  it('revokes only the reviewed settings, preserving concurrent edits and auditing the removed grant', async () => {
    const id = await role();
    const original = { ...grant(0), fields: null };
    const changed = { ...grant(0), fields: [], scopes: ['GROUP', 'TEAM'] };
    expect((await post(id, [original])).status).toBe(201);
    const expected = { scopes: original.scopes, fields: original.fields };
    const revoke = (scopes: string[], fields: string[] | null) =>
      admin.request('/api/v1/grants', 'DELETE', {
        roleId: id,
        permissionId: original.permissionId,
        expected: { scopes, fields },
      });
    expect(
      (await admin.request('/api/v1/grants/edit', 'POST', { roleId: id, item: changed, expected }))
        .status,
    ).toBe(204);
    expect((await revoke(original.scopes, original.fields)).status).toBe(409);
    expect((await revoke(changed.scopes, null)).status).toBe(409);
    const log = () =>
      db.db.query<{ metadata: { previous: { scopes: string[]; fields: string[] } } }>(
        "SELECT metadata FROM audit_events WHERE action='authorization.revoke' AND target_id=$1",
        [id],
      );
    expect((await log()).rows).toEqual([]);
    expect(await grants(id)).toEqual([changed]);
    expect((await revoke(['TEAM', 'GROUP'], [])).status).toBe(204);
    expect((await revoke(changed.scopes, [])).status).toBe(409);
    expect((await log()).rows).toEqual([
      {
        metadata: {
          permissionId: original.permissionId,
          previous: { scopes: changed.scopes, fields: [] },
        },
      },
    ]);
    expect(await grants(id)).toEqual([]);
  });
  it('enforces effective read/write fields and reflects revocation in the active session', async () => {
    const limited = await role(),
      broad = await role();
    const employeePath = '/api/v1/employees/' + db.employee;
    const lookup = async (code: string) => {
      const row = (
        await db.db.query<{ id: string }>('SELECT id FROM permissions WHERE capability=$1', [code])
      ).rows[0];
      if (!row) throw new Error('missing employee capability');
      return row.id;
    };
    const attach = (id: string) =>
      db.db.query('INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)', [
        db.employee,
        id,
      ]);
    const read: Settings = {
      permissionId: await lookup('employee:read'),
      scopes: ['SELF'],
      fields: ['id'],
    };
    const write: Settings = {
      permissionId: await lookup('employee:update'),
      scopes: ['SELF'],
      fields: ['displayName'],
    };
    await attach(limited);
    expect((await post(limited, [read, write])).status).toBe(201);
    expect((await admin.request('/api/v1/permissions')).status).toBe(403);
    const own = await admin.request(employeePath);
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({ id: db.employee });
    expect((await admin.request('/api/v1/employees/' + db.otherEmployee)).status).toBe(404);
    expect((await admin.request(employeePath, 'PATCH', { active: false, version: 1 })).status).toBe(
      403,
    );
    await attach(broad);
    expect((await post(broad, [{ ...read, fields: null }])).status).toBe(201);
    const original = (await (await admin.request(employeePath)).json()) as {
      id: string;
      displayName: string;
      version: number;
    };
    expect(original).toMatchObject({ id: db.employee, displayName: 'Owned A' });
    expect(
      (
        await admin.request(employeePath, 'PATCH', {
          displayName: '更新后',
          version: original.version,
        })
      ).status,
    ).toBe(200);
    expect(await grants(limited)).toEqual(
      [read, write].sort((a, b) => a.permissionId.localeCompare(b.permissionId)),
    );
    await admin.grant(['role:manage'], []);
    try {
      expect((await post(broad, [write])).status).toBe(403);
    } finally {
      await admin.grant(['role:manage'], ['COMPANY']);
    }
    expect(await grants(broad)).toEqual([{ ...read, fields: null }]);
    expect(await audits(broad)).toHaveLength(1);
  });
});
