// Node 24 provides WHATWG URL; keep its required surface local without DOM/Node type dependencies.
type ParsedUrl = Readonly<
  Record<
    | 'href'
    | 'origin'
    | 'pathname'
    | 'protocol'
    | 'hostname'
    | 'username'
    | 'password'
    | 'search'
    | 'hash',
    string
  >
>;
declare const URL: new (value: string) => ParsedUrl;

export type WorkbenchOidcConfig = Readonly<{
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}>;

const CALLBACK_PATH = '/api/v1/auth/workbench/callback';

function secureUrl(value: string, production: boolean): ParsedUrl | null {
  let url: ParsedUrl;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === 'https:') return url;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return !production && url.protocol === 'http:' && loopback ? url : null;
}

/** Workbench sign-in stays off until both the client id and its secret are configured. */
export function parseWorkbenchOidcEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  nodeEnv: 'development' | 'test' | 'production',
  fail: (message: string) => never,
): WorkbenchOidcConfig | null {
  const clientId = env.WORKBENCH_OIDC_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.WORKBENCH_OIDC_CLIENT_SECRET?.trim() ?? '';
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret)
    fail('WORKBENCH_OIDC_CLIENT_ID and WORKBENCH_OIDC_CLIENT_SECRET must be set together');
  const production = nodeEnv === 'production';
  const issuer = env.WORKBENCH_OIDC_ISSUER ?? 'https://id.cnjinhu.com';
  const issuerUrl = secureUrl(issuer, production);
  if (issuerUrl?.origin !== issuer) fail('WORKBENCH_OIDC_ISSUER must be an HTTPS origin');
  const redirectUri = env.WORKBENCH_OIDC_REDIRECT_URI ?? `https://erp.kingturf.cn${CALLBACK_PATH}`;
  const redirect = secureUrl(redirectUri, production);
  if (redirect?.href !== redirectUri || redirect.pathname !== CALLBACK_PATH)
    fail(`WORKBENCH_OIDC_REDIRECT_URI must be an HTTPS URL ending in ${CALLBACK_PATH}`);
  return Object.freeze({ issuer, clientId, clientSecret, redirectUri });
}
