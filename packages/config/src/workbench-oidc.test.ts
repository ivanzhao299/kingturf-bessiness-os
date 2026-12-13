import { describe, expect, it } from 'vitest';
import { parseWorkbenchOidcEnvironment } from './workbench-oidc.ts';

const parse = (
  env: Record<string, string | undefined>,
  nodeEnv: 'development' | 'test' | 'production' = 'production',
) =>
  parseWorkbenchOidcEnvironment(env, nodeEnv, (message) => {
    throw new Error(message);
  });
const client = { WORKBENCH_OIDC_CLIENT_ID: 'erp', WORKBENCH_OIDC_CLIENT_SECRET: 'unit-only' };

describe('workbench sign-in configuration', () => {
  it('is off by default and when compose passes empty values', () => {
    expect(parse({})).toBeNull();
    expect(parse({ WORKBENCH_OIDC_CLIENT_ID: '', WORKBENCH_OIDC_CLIENT_SECRET: '' })).toBeNull();
  });
  it('uses the fixed issuer and callback', () => {
    expect(parse(client)).toEqual({
      issuer: 'https://id.cnjinhu.com',
      clientId: 'erp',
      clientSecret: 'unit-only',
      redirectUri: 'https://erp.kingturf.cn/api/v1/auth/workbench/callback',
    });
  });
  it.each([
    { WORKBENCH_OIDC_CLIENT_ID: 'erp' },
    { WORKBENCH_OIDC_CLIENT_SECRET: 'unit-only' },
    { ...client, WORKBENCH_OIDC_ISSUER: 'http://id.cnjinhu.com' },
    { ...client, WORKBENCH_OIDC_ISSUER: 'http://127.0.0.1:9000' },
    { ...client, WORKBENCH_OIDC_ISSUER: 'https://id.cnjinhu.com/path' },
    { ...client, WORKBENCH_OIDC_REDIRECT_URI: 'https://erp.kingturf.cn/elsewhere' },
    {
      ...client,
      WORKBENCH_OIDC_REDIRECT_URI: 'https://u@erp.kingturf.cn/api/v1/auth/workbench/callback',
    },
  ])('rejects an incomplete or unsafe setup (case %#)', (env) => {
    expect(() => parse(env)).toThrow('WORKBENCH_OIDC');
  });
  it('allows loopback HTTP outside production only', () => {
    const env = { ...client, WORKBENCH_OIDC_ISSUER: 'http://127.0.0.1:9000' };
    expect(parse(env, 'test')?.issuer).toBe('http://127.0.0.1:9000');
  });
});
