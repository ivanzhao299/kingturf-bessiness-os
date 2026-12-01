import { expect, it } from 'vitest';
import type { Database } from '@kingturf/database';
import type { DataScope, PermissionKey } from '@kingturf/types';

type User = { employeeId: string; roleId: string; token: string };
type Grant = { scopes: readonly DataScope[]; fields: readonly string[] | null; anchor?: string };
type Context = {
  db: Database;
  origin: string;
  company: string;
  teamA: string;
  owner: User;
  outsider: User;
  companyGrant: Grant;
  selfGrant: Grant;
  user: (company: string, team: string) => Promise<User>;
  grants: (actor: User, items: Partial<Record<PermissionKey, Grant>>) => Promise<void>;
  response: (path: string, token: string) => Promise<Response>;
};

export function registerGovernanceAuthorizationCases(fixture: () => Context) {
  it('binds identity changes to company delegation and the displayed version', async () => {
    const { db, owner, user, company, teamA, grants, selfGrant, companyGrant, origin } = fixture();
    const manager = await user(company, teamA);
    await grants(manager, { 'identity:manage': selfGrant });
    const identity = (
      await db.query<{ id: string; version: number }>(
        'SELECT id,version FROM identities WHERE employee_id=$1',
        [owner.employeeId],
      )
    ).rows[0];
    if (!identity) throw new Error('Fixture identity missing');
    const patch = (expectedVersion: number) =>
      fetch(origin + '/api/v1/identities/' + identity.id + '/state', {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + manager.token, 'content-type': 'application/json' },
        body: JSON.stringify({ active: true, expectedVersion }),
      });
    expect((await patch(identity.version)).status).toBe(403);
    await grants(manager, { 'identity:manage': companyGrant });
    expect((await patch(identity.version)).status).toBe(204);
    expect((await patch(identity.version)).status).toBe(409);
  });

  it('searches only visible employee fields and preserves narrow rows on list and detail', async () => {
    const { user, company, teamA, grants, response } = fixture();
    const reader = await user(company, teamA);
    await grants(reader, { 'employee:read': { scopes: ['SELF'], fields: ['displayName'] } });
    const byName = await response('/employees?q=' + reader.employeeId, reader.token);
    expect(byName.status).toBe(200);
    const page = (await byName.json()) as { items: Record<string, unknown>[] };
    expect(page.items).toEqual([{ id: reader.employeeId, displayName: reader.employeeId }]);
    const byEmail = await response('/employees?q=example.test', reader.token);
    expect(((await byEmail.json()) as { items: unknown[] }).items).toEqual([]);
    const detail = await response('/employees/' + reader.employeeId, reader.token);
    expect(await detail.json()).toEqual(page.items[0]);
  });

  it('projects company identity profiles using the selected capability', async () => {
    const { user, company, teamA, grants, response, companyGrant, outsider } = fixture();
    const reader = await user(company, teamA);
    for (const capability of ['authorization:read', 'identity:read'] as const) {
      await grants(reader, { [capability]: { scopes: ['COMPANY'], fields: ['displayName'] } });
      const result = await response('/user-access-profiles', reader.token);
      expect(result.status).toBe(200);
      const page = (await result.json()) as { items: Record<string, unknown>[] };
      expect(page.items.length).toBeGreaterThan(0);
      for (const row of page.items) expect(Object.keys(row)).toEqual(['displayName']);
    }
    await grants(reader, {
      'authorization:read': companyGrant,
      'identity:read': { scopes: ['COMPANY'], fields: ['employeeId'] },
    });
    const result = await response('/user-access-profiles', reader.token);
    const page = (await result.json()) as { items: { employeeId: string }[] };
    expect(page.items.map((item) => item.employeeId)).toContain(reader.employeeId);
    expect(page.items.map((item) => item.employeeId)).not.toContain(outsider.employeeId);
    for (const row of page.items) expect(Object.keys(row)).toEqual(['employeeId']);
  });
}
