import { assertStableCode } from '@kingturf/domain';
import {
  allow,
  array,
  decimal,
  integer,
  jsonObject,
  mutationDto,
  objectBody,
  permittedDto,
  string,
  timestamp,
  uuid,
} from '../../app-values.ts';
import { authorizeQuery } from '../../policy.ts';
import { capaActionRoutes } from '../capa-actions.ts';
import { capaCreateRoutes } from '../capa-create.ts';
import { capaWorkRoutes } from '../capa-work.ts';
import { capaLifecycleRoutes } from '../capa-lifecycle.ts';
import { complaintBatchTriageRoutes } from '../complaint-batch-triage.ts';
import { complaintAssignmentOptionRoutes } from '../complaint-assignment-options.ts';
import { complaintCreateRoutes } from '../complaint-create.ts';
import { complaintSourceOptionRoutes } from '../complaint-source-options.ts';
import { complaintReadRoutes } from '../complaint-reads.ts';
import { complaintSlaRoutes } from '../complaint-sla.ts';
import { complaintTransitionRoutes } from '../complaint-transitions.ts';
import { ncrCreateRoutes } from '../ncr-create.ts';
import { ncrTransitionRoutes } from '../ncr-transitions.ts';
import { dispatchRoutes } from '../types.ts';
import {
  dependencyPresent,
  routeReply,
  type DependencyScope,
  type RouteAttempts,
  type RouteDispatchContext,
} from './context.ts';
function* complaintsPart1(scope: DependencyScope<'complaints'>): RouteAttempts {
  const { request, dependencies, context, correlationId } = scope;
  yield routeReply(
    dispatchRoutes(
      complaintSlaRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        permittedDto,
        mutationDto: (value) => mutationDto(value, context, 'complaint-sla:read'),
        parsers: {
          objectBody,
          allow,
          string,
          stableCode: assertStableCode,
          integer,
          timestamp,
        },
      }),
      request,
    ),
    'truthy',
  );
  yield* complaintSourceOptionAttempts(scope);
  yield* complaintAssignmentOptionAttempts(scope);
  yield routeReply(
    dispatchRoutes(
      complaintReadRoutes({
        repository: dependencies.complaints,
        authorization: context,
        authorize: (capability) => authorizeQuery(context, capability),
        permittedDto,
        parsers: { string, uuid, integer, timestamp },
      }),
      request,
    ),
    'truthy',
  );
  yield* capaWorkAttempts(scope);
  yield routeReply(
    dispatchRoutes(
      complaintCreateRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        mutationDto: (value) => mutationDto(value, context, 'complaint:read'),
        parsers: {
          objectBody,
          allow,
          string,
          stableCode: assertStableCode,
          uuid,
          timestamp,
          jsonObject,
        },
      }),
      request,
    ),
    'truthy',
  );
  yield routeReply(
    dispatchRoutes(
      complaintBatchTriageRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        parsers: {
          objectBody,
          allow,
          array,
          uuid,
          integer,
          string,
          stableCode: assertStableCode,
        },
      }),
      request,
    ),
    'truthy',
  );
  yield routeReply(
    dispatchRoutes(
      complaintTransitionRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        mutationDto: (value) => mutationDto(value, context, 'complaint:read'),
        parsers: {
          objectBody,
          allow,
          uuid,
          integer,
          string,
          jsonObject,
          stableCode: assertStableCode,
        },
      }),
      request,
    ),
    'truthy',
  );
  yield routeReply(
    dispatchRoutes(
      ncrCreateRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        mutationDto: (value) => mutationDto(value, context, 'ncr:read'),
        parsers: {
          objectBody,
          allow,
          string,
          stableCode: assertStableCode,
          uuid,
          decimal,
          integer,
          jsonObject,
        },
      }),
      request,
    ),
    'truthy',
  );
  yield routeReply(
    dispatchRoutes(
      ncrTransitionRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        mutationDto: (value) => mutationDto(value, context, 'ncr:read'),
        parsers: {
          objectBody,
          allow,
          string,
          uuid,
          integer,
          jsonObject,
          stableCode: assertStableCode,
        },
      }),
      request,
    ),
    'truthy',
  );
  yield routeReply(
    dispatchRoutes(
      capaCreateRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        mutationDto: (value) => mutationDto(value, context, 'capa:read'),
        parsers: {
          objectBody,
          allow,
          string,
          stableCode: assertStableCode,
          uuid,
          timestamp,
          integer,
          jsonObject,
        },
      }),
      request,
    ),
    'truthy',
  );
  yield routeReply(
    dispatchRoutes(
      capaActionRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        mutationDto: (value) => mutationDto(value, context, 'capa:read'),
        parsers: {
          objectBody,
          allow,
          string,
          stableCode: assertStableCode,
          uuid,
          timestamp,
          integer,
          jsonObject,
        },
      }),
      request,
    ),
    'truthy',
  );
}

function* capaWorkAttempts(scope: DependencyScope<'complaints'>): RouteAttempts {
  const { request, dependencies, context } = scope;
  if (
    request.method !== 'GET' ||
    !/^\/api\/v1\/capa-work(?:\/[0-9a-f-]+)?$/u.test(request.pathname)
  )
    return;
  yield routeReply(
    dispatchRoutes(
      capaWorkRoutes({
        repository: dependencies.complaints,
        authorization: context,
        authorize: (capability) => authorizeQuery(context, capability),
        permittedDto,
        parsers: { string, uuid, integer },
      }),
      request,
    ),
    'truthy',
  );
}

function* complaintSourceOptionAttempts(scope: DependencyScope<'complaints'>): RouteAttempts {
  const { request, dependencies, context } = scope;
  if (
    request.method !== 'GET' ||
    (request.pathname !== '/api/v1/complaint-customer-options' &&
      request.pathname !== '/api/v1/complaint-source-options')
  )
    return;
  yield routeReply(
    dispatchRoutes(
      complaintSourceOptionRoutes({
        repository: dependencies.complaints,
        authorization: context,
        authorize: (capability) => authorizeQuery(context, capability),
      }),
      request,
    ),
    'truthy',
  );
}

function* complaintAssignmentOptionAttempts(scope: DependencyScope<'complaints'>): RouteAttempts {
  const { request, dependencies, context } = scope;
  if (request.method !== 'GET' || request.pathname !== '/api/v1/complaint-assignment-options')
    return;
  yield routeReply(
    dispatchRoutes(
      complaintAssignmentOptionRoutes({
        repository: dependencies.complaints,
        authorization: context,
        authorize: (capability) => authorizeQuery(context, capability),
      }),
      request,
    ),
    'truthy',
  );
}

function* complaintsPart2(scope: DependencyScope<'complaints'>): RouteAttempts {
  const { request, dependencies, context, correlationId } = scope;
  yield routeReply(
    dispatchRoutes(
      capaLifecycleRoutes({
        repository: dependencies.complaints,
        authorization: context,
        correlationId,
        authorize: (capability, fields) => authorizeQuery(context, capability, fields),
        mutationDto: (value) => mutationDto(value, context, 'capa:read'),
        parsers: {
          objectBody,
          allow,
          string,
          stableCode: assertStableCode,
          uuid,
          timestamp,
          integer,
          jsonObject,
        },
      }),
      request,
    ),
    'truthy',
  );
}
export function* complaintsAttempts(scope: RouteDispatchContext): RouteAttempts {
  if (dependencyPresent(scope, 'complaints')) {
    yield* complaintsPart1(scope);
    yield* complaintsPart2(scope);
  }
}
