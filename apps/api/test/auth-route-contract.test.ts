// Fixed contracts captured from app.ts at 0fdd996, before auth route extraction.
import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '@kingturf/domain';
import { buildApp, type ApiDependencies, type ApiRequest } from '../src/app.js';

const correlationId = '11111111-1111-4111-8111-111111111111';
const actor = { employeeId: 'employee', companyId: 'company' };
const context = {
  actor,
  permissions: new Map([
    ['role:read', { scopes: ['SELF'], fields: null }],
    ['identity:read', { scopes: ['SELF'], fields: null }],
  ]),
};
function fixture() {
  const auth = {
    login: vi.fn().mockResolvedValue({ token: 'fixture-token', expiresAt: '2030-01-01' }),
    authenticate: vi.fn().mockResolvedValue(context),
    logout: vi.fn().mockResolvedValue(undefined),
    changePassword: vi.fn().mockResolvedValue(undefined),
  };
  const getOwnProfile = vi.fn().mockResolvedValue({
    displayName: 'User',
    employeeNumber: 'E01',
    organizationName: 'Sales',
    workEmail: 'user@example.test',
    preferredName: 'Sam',
    version: 1,
  });
  const updateOwnPreferredName = vi.fn(
    (
      _actor: { employeeId: string; companyId: string },
      preferredName: string | null,
      _expectedVersion: number,
    ) => {
      void _actor;
      void _expectedVersion;
      return Promise.resolve({
        displayName: 'User',
        employeeNumber: 'E01',
        organizationName: 'Sales',
        workEmail: 'user@example.test',
        preferredName,
        version: 2,
      });
    },
  );
  const app = buildApp({
    auth: auth as unknown as ApiDependencies['auth'],
    employees: { getOwnProfile, updateOwnPreferredName } as unknown as ApiDependencies['employees'],
    organizations: {} as ApiDependencies['organizations'],
  });
  const dispatch = (request: ApiRequest) =>
    app.dispatch({
      ...request,
      headers: {
        authorization: 'Bearer fixture-token',
        'x-correlation-id': correlationId,
        ...(request.method === 'POST' && request.pathname === '/api/v1/auth/token-login'
          ? { authorization: undefined, 'content-type': 'application/json' }
          : {}),
        ...request.headers,
      },
    });
  return { auth, getOwnProfile, updateOwnPreferredName, dispatch };
}
const envelope = (statusCode: number, code: string, message: string) => ({
  statusCode,
  body: { error: { code, message, correlationId } },
  headers: {
    'x-correlation-id': correlationId,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'strict-origin-when-cross-origin',

    'content-security-policy-report-only':
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  },
});

const authEnvelope = (statusCode: number, code: string, message: string) => {
  const result = envelope(statusCode, code, message);
  return { ...result, headers: { ...result.headers, 'cache-control': 'no-store' } };
};
describe('auth HTTP contracts frozen at 0fdd996; S4 machine carrier mapping', () => {
  it('login is pre-auth, normalizes the login but preserves credential bytes, and accepts extra fields', async () => {
    const { auth, dispatch } = fixture();
    expect(
      await dispatch({
        method: 'POST',
        pathname: '/api/v1/auth/token-login',
        body: { login: ' user ', password: ' fixture-password ', extra: true },
      }),
    ).toEqual({
      statusCode: 200,
      body: { token: 'fixture-token', expiresAt: '2030-01-01' },
      headers: {
        'cache-control': 'no-store',
        'x-correlation-id': correlationId,
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'SAMEORIGIN',
        'referrer-policy': 'strict-origin-when-cross-origin',

        'content-security-policy-report-only':
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
      },
    });
    // A-F2a (A2-F7): the login identifier is normalized, the password is not trimmed.
    expect(auth.login).toHaveBeenCalledExactlyOnceWith('user', ' fixture-password ', correlationId);
    expect(auth.authenticate).not.toHaveBeenCalled();
    auth.login.mockResolvedValueOnce(null);
    expect(
      await dispatch({
        method: 'POST',
        pathname: '/api/v1/auth/token-login',
        body: { login: 'user', password: 'fixture-password' },
      }),
    ).toEqual(authEnvelope(401, 'authentication_required', 'Invalid credentials'));
  });
  it('global dependency failure precedes login validation; invalid bodies do not call login', async () => {
    expect(
      await buildApp().dispatch({
        method: 'POST',
        pathname: '/api/v1/auth/token-login',
        body: null,
        headers: { 'x-correlation-id': correlationId },
      }),
    ).toEqual(authEnvelope(503, 'internal_error', 'Application dependencies are unavailable'));
    const { auth, dispatch } = fixture();
    expect(
      await dispatch({ method: 'POST', pathname: '/api/v1/auth/token-login', body: null }),
    ).toEqual(authEnvelope(400, 'invalid_request', 'A JSON object body is required'));
    expect(
      await dispatch({ method: 'POST', pathname: '/api/v1/auth/token-login', body: {} }),
    ).toEqual(authEnvelope(400, 'invalid_request', 'login is required'));
    expect(auth.login).not.toHaveBeenCalled();
  });
  it('logout/session authenticate once per request and preserve exact arguments and response', async () => {
    const { auth, getOwnProfile, dispatch } = fixture();
    expect(await dispatch({ method: 'POST', pathname: '/api/v1/auth/logout', body: null })).toEqual(
      {
        statusCode: 204,
        body: {},
        headers: {
          'x-correlation-id': correlationId,
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'SAMEORIGIN',
          'referrer-policy': 'strict-origin-when-cross-origin',

          'content-security-policy-report-only':
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
        },
      },
    );
    expect(auth.logout).toHaveBeenCalledExactlyOnceWith('fixture-token', context, correlationId);
    expect(auth.authenticate).toHaveBeenCalledExactlyOnceWith('fixture-token');
    expect(await dispatch({ method: 'GET', pathname: '/api/v1/auth/session' })).toEqual({
      statusCode: 200,
      body: {
        ...actor,
        displayName: 'User',
        employeeNumber: 'E01',
        preferredName: 'Sam',
        credentialState: 'OK',
        permissions: ['identity:read', 'role:read'],
      },
      headers: {
        'x-correlation-id': correlationId,
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'SAMEORIGIN',
        'referrer-policy': 'strict-origin-when-cross-origin',

        'content-security-policy-report-only':
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
      },
    });
    expect(getOwnProfile).toHaveBeenCalledExactlyOnceWith(actor);
    expect(auth.authenticate).toHaveBeenCalledTimes(2);
    getOwnProfile.mockResolvedValueOnce(null);
    expect((await dispatch({ method: 'GET', pathname: '/api/v1/auth/session' })).body).toEqual({
      ...actor,
      displayName: null,
      employeeNumber: null,
      preferredName: null,
      credentialState: 'OK',
      permissions: ['identity:read', 'role:read'],
    });
  });
  it('credential parses only allowed fields and preserves service failure priority', async () => {
    const { auth, dispatch } = fixture();
    expect(
      await dispatch({
        method: 'PUT',
        pathname: '/api/v1/auth/credential',
        body: { currentPassword: ' old ', password: ' new ' },
      }),
    ).toEqual({
      statusCode: 204,
      body: {},
      headers: {
        'x-correlation-id': correlationId,
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'SAMEORIGIN',
        'referrer-policy': 'strict-origin-when-cross-origin',

        'content-security-policy-report-only':
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
      },
    });
    // A-F2a (A2-F7): credential bytes round-trip without trimming.
    expect(auth.changePassword).toHaveBeenCalledExactlyOnceWith(
      context,
      ' old ',
      ' new ',
      'fixture-token',
      correlationId,
      'unknown',
    );
    auth.changePassword.mockClear();
    expect(
      await dispatch({
        method: 'PUT',
        pathname: '/api/v1/auth/credential',
        body: { currentPassword: 'old', password: 'new', target: true },
      }),
    ).toEqual(envelope(400, 'invalid_request', 'Unsupported fields: target'));
    expect(auth.changePassword).not.toHaveBeenCalled();
    auth.changePassword.mockRejectedValueOnce(
      new DomainError('forbidden', 'Current password is incorrect'),
    );
    expect(
      await dispatch({
        method: 'PUT',
        pathname: '/api/v1/auth/credential',
        body: { currentPassword: 'wrong', password: 'short' },
      }),
    ).toEqual(envelope(403, 'forbidden', 'Current password is incorrect'));
  });
  it('unauthenticated mutations and unsupported method/path preserve session/fallback behavior', async () => {
    const { auth, dispatch } = fixture();
    for (const pathname of [
      '/api/v1/auth/logout',
      '/api/v1/auth/session',
      '/api/v1/auth/credential',
    ]) {
      expect(
        await dispatch({
          method: pathname.endsWith('logout')
            ? 'POST'
            : pathname.endsWith('session')
              ? 'GET'
              : 'PUT',
          pathname,
          body: null,
          headers: { authorization: '' },
        }),
      ).toEqual(envelope(401, 'authentication_required', 'A valid session is required'));
    }
    expect(auth.authenticate).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
    expect(auth.changePassword).not.toHaveBeenCalled();
    for (const request of [
      { method: 'GET', pathname: '/api/v1/auth/login' },
      { method: 'POST', pathname: '/api/v1/auth/session' },
      { method: '', pathname: '' },
      { method: 'POST', pathname: '/api/v1/auth/refresh' },
    ]) {
      expect(await dispatch(request)).toEqual(envelope(404, 'not_found', 'Route not found'));
    }
    expect(auth.authenticate).toHaveBeenCalledTimes(4);
  });
});
