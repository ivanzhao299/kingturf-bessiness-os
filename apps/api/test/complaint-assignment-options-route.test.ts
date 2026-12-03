import { describe, expect, it, vi } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import { buildApp, type ApiDependencies } from '../src/app.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
const employeeId = '33333333-3333-4333-8333-333333333333';
const anchorId = '44444444-4444-4444-8444-444444444444';
const actor = { companyId: tenantId, employeeId: actorId };
const anchors = [{ scope: 'TEAM', organizationId: anchorId }] as const;
const candidate = { id: employeeId, name: '质量调查员', employeeNumber: 'Q-001' };

function fixture(
  permissions: readonly (readonly [
    PermissionKey,
    { scopes: readonly ('SELF' | 'TEAM' | 'COMPANY')[]; fields: null },
  ])[],
) {
  const authorization: AuthorizationContext = {
    actor,
    permissions: new Map(permissions),
    scopeAnchors: new Map(permissions.map(([capability]) => [capability, anchors])),
  };
  const repository = { listAssignmentOptions: vi.fn().mockResolvedValue([candidate]) };
  const app = buildApp({
    auth: {
      authenticate: vi.fn().mockResolvedValue(authorization),
    } as unknown as ApiDependencies['auth'],
    employees: {} as ApiDependencies['employees'],
    organizations: {} as ApiDependencies['organizations'],
    complaints: repository as unknown as NonNullable<ApiDependencies['complaints']>,
  });
  return { app, repository };
}

describe('complaint assignment options route', () => {
  it('returns minimal candidate identities under complaint:assign and preserves actor scope', async () => {
    const { app, repository } = fixture([['complaint:assign', { scopes: ['TEAM'], fields: null }]]);
    const response = await app.dispatch({
      method: 'GET',
      pathname: '/api/v1/complaint-assignment-options',
      headers: { authorization: 'Bearer fixture' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ items: [candidate] });
    expect(repository.listAssignmentOptions).toHaveBeenCalledExactlyOnceWith({
      actor,
      scopes: ['TEAM'],
      anchors,
    });
  });

  it('does not expose candidates to complaint readers or triage-only actors', async () => {
    for (const capability of ['complaint:read', 'complaint:triage'] as const) {
      const { app, repository } = fixture([[capability, { scopes: ['COMPANY'], fields: null }]]);
      const response = await app.dispatch({
        method: 'GET',
        pathname: '/api/v1/complaint-assignment-options',
        headers: { authorization: 'Bearer fixture' },
      });

      expect(response.statusCode).toBe(403);
      expect(repository.listAssignmentOptions).not.toHaveBeenCalled();
    }
  });
});
