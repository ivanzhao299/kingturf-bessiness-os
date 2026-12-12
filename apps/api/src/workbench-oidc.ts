import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import type { WorkbenchOidcConfig } from '@kingturf/config';

const TRANSACTION_SECONDS = 600;
const CLOCK_SKEW_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 10_000;
const MAXIMUM_RESPONSE_BYTES = 65_536;
const KEY_REFRESH_MS = 30_000;

/** The identity provider could not be reached or answered with something unusable. */
export class WorkbenchOidcError extends Error {}

export type WorkbenchTransaction = Readonly<{
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  /** Session generation that asked to bind; null for a sign-in. */
  binding: string | null;
  expiresAt: number;
}>;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Only same-site paths may be followed after sign-in. */
export function workbenchReturnPath(value: string | undefined): string {
  if (!value || value.length > 512 || !value.startsWith('/')) return '/';
  // Control characters and backslashes are normalized differently by browsers.
  if (Array.from(value).some((char) => char === '\\' || char < ' ' || char === '\u007f'))
    return '/';
  const base = 'https://return.invalid';
  try {
    const url = new URL(value, base);
    if (url.origin !== base || url.pathname.startsWith('/api/')) return '/';
    const path = `${url.pathname}${url.search}${url.hash}`;
    return path.startsWith('//') ? '/' : path;
  } catch {
    return '/';
  }
}

/** Keeps the pending sign-in in a signed, short-lived, browser-bound value. */
export class WorkbenchTransactions {
  public constructor(private readonly secret: string) {}

  public create(returnTo: string, binding: string | null, now = Date.now()): WorkbenchTransaction {
    const random = () => randomBytes(32).toString('base64url');
    return {
      state: random(),
      nonce: random(),
      verifier: random(),
      returnTo,
      binding,
      expiresAt: Math.floor(now / 1000) + TRANSACTION_SECONDS,
    };
  }

  private signature(payload: string): string {
    return createHmac('sha256', this.secret)
      .update(`kingturf:workbench-transaction:v1:${payload}`, 'utf8')
      .digest('base64url');
  }

  public seal(transaction: WorkbenchTransaction): string {
    const payload = Buffer.from(JSON.stringify(transaction), 'utf8').toString('base64url');
    return `${payload}.${this.signature(payload)}`;
  }

  public open(value: string, state: string, now = Date.now()): WorkbenchTransaction | null {
    const [payload, signature, extra] = value.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    if (!equal(signature, this.signature(payload))) return null;
    // The signature proves this process group wrote the payload.
    const transaction = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as WorkbenchTransaction;
    if (transaction.expiresAt <= Math.floor(now / 1000)) return null;
    return equal(transaction.state, state) ? transaction : null;
  }
}

export class WorkbenchOidcClient {
  private keys = new Map<string, KeyObject>();
  private keysFetchedAt = 0;

  public constructor(private readonly config: WorkbenchOidcConfig) {}

  public get issuer(): string {
    return this.config.issuer;
  }

  public authorizationUrl(transaction: WorkbenchTransaction): string {
    const url = new URL('/login/oauth/authorize', this.config.issuer);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      scope: 'openid',
      state: transaction.state,
      nonce: transaction.nonce,
      code_challenge: createHash('sha256').update(transaction.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return url.href;
  }

  /** Redeems the code and returns the verified subject. The id_token is then discarded. */
  public async subject(code: string, transaction: WorkbenchTransaction): Promise<string> {
    const response = await this.request('/api/login/oauth/access_token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code,
        redirect_uri: this.config.redirectUri,
        code_verifier: transaction.verifier,
      }).toString(),
    });
    const token = response.id_token;
    if (typeof token !== 'string') throw new WorkbenchOidcError('No id_token was returned');
    return this.verifiedSubject(token, transaction.nonce);
  }

  private async request(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    try {
      const response = await fetch(new URL(path, this.config.issuer), {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      if (!response.ok || text.length > MAXIMUM_RESPONSE_BYTES)
        throw new WorkbenchOidcError('Identity provider rejected the request');
      return record(JSON.parse(text));
    } catch (error) {
      if (error instanceof WorkbenchOidcError) throw error;
      // Never propagate the cause: it can carry the code or the client secret.
      throw new WorkbenchOidcError('Identity provider is unavailable');
    }
  }

  private async key(kid: string): Promise<KeyObject> {
    const known = this.keys.get(kid);
    if (known) return known;
    if (Date.now() - this.keysFetchedAt >= KEY_REFRESH_MS) {
      const { keys } = await this.request('/.well-known/jwks', {});
      const loaded = new Map<string, KeyObject>();
      for (const entry of Array.isArray(keys) ? keys.map(record) : []) {
        if (entry.kty !== 'RSA' || typeof entry.kid !== 'string') continue;
        if (entry.use !== undefined && entry.use !== 'sig') continue;
        try {
          loaded.set(entry.kid, createPublicKey({ key: entry as JsonWebKey, format: 'jwk' }));
        } catch {
          // An unusable key is the same as an absent one.
        }
      }
      this.keys = loaded;
      this.keysFetchedAt = Date.now();
    }
    const key = this.keys.get(kid);
    if (!key) throw new WorkbenchOidcError('id_token signing key is unknown');
    return key;
  }

  private async verifiedSubject(token: string, nonce: string): Promise<string> {
    const reject = (): never => {
      throw new WorkbenchOidcError('id_token is invalid');
    };
    const [head = '', payload = '', signature = '', extra] = token.split('.');
    if (extra !== undefined) reject();
    let header: Record<string, unknown> = {};
    let claims: Record<string, unknown> = {};
    try {
      header = record(JSON.parse(Buffer.from(head, 'base64url').toString('utf8')));
      claims = record(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    } catch {
      reject();
    }
    // RS256 only: the algorithm is never taken from the token.
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return reject();
    const key = await this.key(header.kid);
    const signed = Buffer.from(`${head}.${payload}`, 'utf8');
    if (!verify('sha256', signed, key, Buffer.from(signature, 'base64url'))) reject();
    const now = Math.floor(Date.now() / 1000);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const { exp, iat, nbf, sub } = claims;
    if (claims.iss !== this.config.issuer) reject();
    if (!audience.includes(this.config.clientId)) reject();
    if (audience.length > 1 && claims.azp !== this.config.clientId) reject();
    if (typeof exp !== 'number' || exp + CLOCK_SKEW_SECONDS <= now) reject();
    if (typeof iat !== 'number' || iat - CLOCK_SKEW_SECONDS > now) reject();
    if (typeof nbf === 'number' && nbf - CLOCK_SKEW_SECONDS > now) reject();
    if (typeof claims.nonce !== 'string' || !equal(claims.nonce, nonce)) reject();
    if (typeof sub !== 'string' || sub.length < 1 || sub.length > 255) return reject();
    return sub;
  }
}
