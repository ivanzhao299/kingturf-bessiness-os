import { describe, expect, it, vi } from 'vitest';
import { buildApp, type ApiDependencies, type ApiRequest } from '../src/app.js';

const correlationId = '11111111-1111-4111-8111-111111111111';
const actor = { employeeId: 'employee', companyId: 'company' };
const profile = {
  displayName: '企业姓名',
  employeeNumber: 'E-01',
  organizationName: '销售部',
  workEmail: 'employee@example.test',
  preferredName: 'Sam',
  version: 7,
};

function fixture() {
  const getOwnProfile = vi.fn().mockResolvedValue(profile);
  const updateOwnPreferredName = vi.fn(
    (_actor: typeof actor, preferredName: string | null, _expectedVersion: number) => {
      void _actor;
      void _expectedVersion;
      return Promise.resolve({ ...profile, preferredName, version: 8 });
    },
  );
  const app = buildApp({
    auth: {
      authenticate: vi.fn().mockResolvedValue({ actor, permissions: new Map() }),
    } as unknown as ApiDependencies['auth'],
    employees: { getOwnProfile, updateOwnPreferredName } as unknown as ApiDependencies['employees'],
    organizations: {} as ApiDependencies['organizations'],
  });
  const dispatch = (request: ApiRequest) =>
    app.dispatch({
      ...request,
      headers: {
        authorization: 'Bearer fixture-token',
        'x-correlation-id': correlationId,
        ...request.headers,
      },
    });
  return { dispatch, getOwnProfile, updateOwnPreferredName };
}

describe('self profile API contracts', () => {
  it('returns only the authenticated employee profile without requiring business permissions', async () => {
    const f = fixture();
    const response = await f.dispatch({ method: 'GET', pathname: '/api/v1/me/profile' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual(profile);
    expect(f.getOwnProfile).toHaveBeenCalledExactlyOnceWith(actor);
  });

  it('normalizes the preferred name to NFC, trims it, and binds the version to the authenticated actor', async () => {
    const f = fixture();
    const response = await f.dispatch({
      method: 'PATCH',
      pathname: '/api/v1/me/profile',
      body: { preferredName: '  Jose\u0301  ', expectedVersion: 7 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ ...profile, preferredName: 'José', version: 8 });
    expect(f.updateOwnPreferredName).toHaveBeenCalledExactlyOnceWith(
      actor,
      'José',
      7,
      correlationId,
    );
  });

  it('rejects query parameters and attempts to name another employee or company', async () => {
    const f = fixture();
    expect(
      (
        await f.dispatch({
          method: 'GET',
          pathname: '/api/v1/me/profile',
          hasQuery: true,
          query: { employeeId: 'other' },
        })
      ).statusCode,
    ).toBe(400);
    for (const field of ['employeeId', 'companyId', 'targetId']) {
      const response = await f.dispatch({
        method: 'PATCH',
        pathname: '/api/v1/me/profile',
        body: { preferredName: 'Sam', expectedVersion: 7, [field]: 'other' },
      });
      expect(response.statusCode).toBe(400);
    }
    expect(f.getOwnProfile).not.toHaveBeenCalled();
    expect(f.updateOwnPreferredName).not.toHaveBeenCalled();
  });

  it('validates required fields, version, 40 Unicode code points, controls and bidi controls', async () => {
    const f = fixture();
    const invalidBodies: readonly unknown[] = [
      { expectedVersion: 7 },
      { preferredName: 12, expectedVersion: 7 },
      { preferredName: 'x'.repeat(41), expectedVersion: 7 },
      { preferredName: 'line\nbreak', expectedVersion: 7 },
      { preferredName: 'hidden\u202econtrol', expectedVersion: 7 },
      { preferredName: 'Sam', expectedVersion: 0 },
    ];
    for (const body of invalidBodies)
      expect(
        (await f.dispatch({ method: 'PATCH', pathname: '/api/v1/me/profile', body })).statusCode,
      ).toBe(400);
    expect(f.updateOwnPreferredName).not.toHaveBeenCalled();
  });

  it('clears the preferred name when given null or trimmed empty text', async () => {
    const f = fixture();
    for (const preferredName of [null, '   ']) {
      const response = await f.dispatch({
        method: 'PATCH',
        pathname: '/api/v1/me/profile',
        body: { preferredName, expectedVersion: 7 },
      });
      expect(response.statusCode).toBe(200);
      expect(f.updateOwnPreferredName).toHaveBeenLastCalledWith(actor, null, 7, correlationId);
    }
  });
});
