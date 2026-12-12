import type { BrowserSessionConfig } from '@kingturf/config';
import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { ApiRequest, ApiResponse } from '../app.ts';
import { allow, error, objectBody, secret, uuid } from '../app-values.ts';
import {
  formatSessionCookie,
  parseSessionCarrier,
  type SessionCarrier,
} from '../middleware/session-carrier.ts';
import { authorizeIdentityManagement } from '../people-filter.ts';
import { CredentialChangeRateLimited, type AuthenticationService } from '../security.ts';
import { sameProof } from '../session-proof.ts';
import type { WorkbenchLoginService } from '../workbench-login.ts';
import {
  WorkbenchOidcError,
  workbenchReturnPath,
  type WorkbenchTransaction,
} from '../workbench-oidc.ts';
import { defineRoute, dispatchRoutes, type RouteDefinition } from './types.ts';

const ROOT = '/api/v1/auth/workbench';
const COOKIE = '__Host-kingturf-workbench';
const COOKIE_SECONDS = 600;

type Outcome = 'linked' | 'unlinked' | 'taken' | 'cancelled' | 'expired' | 'limited' | 'failed';
type WorkbenchContext = Readonly<{
  service: WorkbenchLoginService | undefined;
  auth: AuthenticationService;
  browserSession: BrowserSessionConfig;
  correlationId: string;
}>;
type AccountContext = WorkbenchContext &
  Readonly<{ token: string; carrier: SessionCarrier; authorization: AuthorizationContext }>;

const exact = (expected: string) => (path: string) => (path === expected ? { params: [] } : null);
const disabled = (context: WorkbenchContext): ApiResponse =>
  error(404, 'not_found', 'Route not found', context.correlationId);

function transactionCookie(value: string, maxAge: number): string {
  return `${COOKIE}=${value}; Path=/; Max-Age=${String(maxAge)}; HttpOnly; Secure; SameSite=Lax`;
}

function readTransactionCookie(request: ApiRequest): string | null {
  const raw = request.headersDistinct?.cookie ?? [request.headers?.cookie ?? ''];
  const values = raw
    .join('; ')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${COOKIE}=`));
  return values.length === 1 ? (values[0]?.slice(COOKIE.length + 1) ?? null) : null;
}

function redirect(location: string, cookies: readonly string[] = []): ApiResponse {
  return {
    statusCode: 302,
    headers: { location, 'set-cookie': [transactionCookie('', 0), ...cookies] },
    body: {},
  };
}
const outcome = (value: Outcome): ApiResponse => redirect(`/?workbench=${value}`);

async function completeLink(
  context: WorkbenchContext,
  service: WorkbenchLoginService,
  carrier: SessionCarrier,
  transaction: WorkbenchTransaction,
  subject: string,
): Promise<ApiResponse> {
  // Only the very session that confirmed its password may finish the link.
  if (
    carrier.kind !== 'cookie' ||
    !sameProof(context.auth.sessionGeneration(carrier.token), transaction.binding ?? '')
  )
    return outcome('expired');
  const authorization = await context.auth.authenticate(carrier.token);
  if (!authorization || authorization.credentialState === 'MUST_CHANGE') return outcome('expired');
  const linked = await service.link(
    authorization.actor,
    subject,
    carrier.token,
    context.correlationId,
  );
  return outcome(linked ? 'linked' : 'taken');
}

async function completeSignIn(
  context: WorkbenchContext,
  service: WorkbenchLoginService,
  transaction: WorkbenchTransaction,
  subject: string,
): Promise<ApiResponse> {
  const session = await service.signIn(subject, context.correlationId);
  if (session === 'locked') return outcome('limited');
  if (session === 'refused') return outcome('unlinked');
  const age = Math.min(
    context.browserSession.maxAgeSeconds,
    Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000),
  );
  return redirect(transaction.returnTo, [
    formatSessionCookie(context.browserSession, false, session.token, age),
    formatSessionCookie(
      context.browserSession,
      true,
      context.auth.issueCsrfProof(session.token),
      age,
    ),
  ]);
}

async function callback(
  context: WorkbenchContext,
  service: WorkbenchLoginService,
  request: ApiRequest,
): Promise<ApiResponse> {
  const { state = '', code = '', error: failure } = request.query ?? {};
  const pending = readTransactionCookie(request);
  const transaction = pending && state ? service.transactions.open(pending, state) : null;
  if (!transaction) return outcome('expired');
  if (failure !== undefined) return outcome('cancelled');
  if (!code || code.length > 2048) return outcome('failed');
  const carrier = parseSessionCarrier(request, context.browserSession);
  // Each browser transaction gets its own bucket, so failures from one client never lock
  // out the others; the address bucket still caps repeated attempts from one client.
  const decision = await service.limiter.attempt(
    `workbench:${state}`,
    request.peerAddress,
    request.forwardedFor,
    async () => {
      try {
        return await service.client.subject(code, transaction);
      } catch (cause) {
        if (cause instanceof WorkbenchOidcError) return null;
        throw cause;
      }
    },
  );
  if (decision.kind !== 'authenticated') return outcome('limited');
  if (decision.value === null) return outcome('failed');
  return transaction.binding === null
    ? completeSignIn(context, service, transaction, decision.value)
    : completeLink(context, service, carrier, transaction, decision.value);
}

/** Lets every other request skip this module without reading its dependency. */
export const isWorkbenchPath = ({ pathname }: ApiRequest): boolean =>
  pathname.startsWith(ROOT) ||
  (pathname.startsWith('/api/v1/identities/') && pathname.endsWith('/workbench-link'));

/** Routes that work without a session. With workbench sign-in off they do not exist. */
function workbenchLoginRoutes(context: WorkbenchContext): readonly RouteDefinition[] {
  const { service } = context;
  return [
    defineRoute({
      method: 'GET',
      match: exact(ROOT),
      validate: null, // Reveals only whether the login page may offer the button.
      handler: () => ({ statusCode: 200, body: { enabled: service !== undefined } }),
    }),
    defineRoute({
      method: 'GET',
      match: exact(`${ROOT}/start`),
      validate: (request) => workbenchReturnPath(request.query?.returnTo),
      handler: (_request, _match, returnTo) => {
        if (!service) return disabled(context);
        const transaction = service.begin(returnTo, null);
        return {
          statusCode: 302,
          headers: {
            location: service.client.authorizationUrl(transaction),
            'set-cookie': [
              transactionCookie(service.transactions.seal(transaction), COOKIE_SECONDS),
            ],
          },
          body: {},
        };
      },
    }),
    defineRoute({
      method: 'GET',
      match: exact(`${ROOT}/callback`),
      validate: null, // State, code and the signed cookie are validated together in callback().
      handler: (request) => (service ? callback(context, service, request) : disabled(context)),
    }),
  ];
}

/** Routes for the signed-in owner, and for administrators removing someone else's link. */
function workbenchAccountRoutes(context: AccountContext): readonly RouteDefinition[] {
  const { service, correlationId } = context;
  const { actor } = context.authorization;
  return [
    defineRoute({
      method: 'GET',
      match: exact(`${ROOT}/link`),
      validate: null, // Bodyless; always the caller's own link.
      handler: async () => {
        if (!service) return { statusCode: 200, body: { enabled: false, linkedAt: null } };
        const linkedAt = await service.linkedAt(actor);
        return {
          statusCode: 200,
          body: { enabled: true, linkedAt: linkedAt?.toISOString() ?? null },
        };
      },
    }),
    defineRoute({
      method: 'POST',
      match: exact(`${ROOT}/link`),
      validate: (request) => {
        const body = objectBody(request.body);
        allow(body, ['currentPassword']);
        return { currentPassword: secret(body.currentPassword, 'currentPassword') };
      },
      handler: async (request, _match, input) => {
        if (!service) return disabled(context);
        if (context.carrier.kind !== 'cookie')
          throw new DomainError('forbidden', 'Linking requires a browser session');
        const source = service.limiter.trustedClientAddress(
          request.peerAddress,
          request.forwardedFor,
        );
        try {
          await service.confirmPassword(
            actor,
            input.currentPassword,
            context.token,
            source ?? 'unknown',
          );
        } catch (cause) {
          if (!(cause instanceof CredentialChangeRateLimited)) throw cause;
          return {
            statusCode: 429,
            body: { error: { code: 'rate_limited', message: cause.message, correlationId } },
            headers: { 'retry-after': String(cause.retryAfter) },
          };
        }
        const transaction = service.begin('/', context.auth.sessionGeneration(context.token));
        return {
          statusCode: 200,
          headers: {
            'set-cookie': [
              transactionCookie(service.transactions.seal(transaction), COOKIE_SECONDS),
            ],
          },
          body: { authorizationUrl: service.client.authorizationUrl(transaction) },
        };
      },
    }),
    defineRoute({
      method: 'DELETE',
      match: exact(`${ROOT}/link`),
      validate: null, // Bodyless; always the caller's own link.
      handler: async () => {
        if (!service) return disabled(context);
        await service.unlink(actor, { employeeId: actor.employeeId }, correlationId);
        return { statusCode: 204, body: {} };
      },
    }),
    defineRoute({
      method: 'DELETE',
      match: (path) => {
        const match = /^\/api\/v1\/identities\/([0-9a-f-]+)\/workbench-link$/u.exec(path);
        return match ? { params: match.slice(1) } : null;
      },
      validate: (_request, match) => {
        authorizeIdentityManagement(context.authorization);
        return { identityId: uuid(match.params[0], 'identityId') };
      },
      handler: async (_request, _match, input) => {
        if (!service) return disabled(context);
        if (!(await service.unlink(actor, input, correlationId)))
          throw new DomainError('not_found', 'Workbench link not found');
        return { statusCode: 204, body: {} };
      },
    }),
  ];
}

type ServiceHolder = Readonly<{ workbenchLogin?: WorkbenchLoginService }>;

export const dispatchWorkbenchLogin = (
  request: ApiRequest,
  context: Omit<WorkbenchContext, 'service'>,
  { workbenchLogin: service }: ServiceHolder,
): Promise<ApiResponse | null> =>
  dispatchRoutes(workbenchLoginRoutes({ ...context, service }), request);

export const dispatchWorkbenchLink = (
  request: ApiRequest,
  context: Omit<AccountContext, 'service'>,
  { workbenchLogin: service }: ServiceHolder,
): Promise<ApiResponse | null> =>
  dispatchRoutes(workbenchAccountRoutes({ ...context, service }), request);
