import type { ApiDependencies } from '../app.ts';
import type { DataScope } from '@kingturf/types';
import type { ScopeAnchor } from '@kingturf/domain';
import { defineRoute, type RouteDefinition, type RouteMatch } from './types.ts';
import { parseSearchPage, type PageFilter } from '../pagination.ts';

type Workflows = NonNullable<ApiDependencies['workflows']>;
type StartArgs = Parameters<Workflows['start']>;
type ListArgs = Parameters<Workflows['listTasks']>;
type DecisionArgs = Parameters<Workflows['decide']>;
type HistoryArgs = Parameters<Workflows['taskHistory']>;
type RebindArgs = Parameters<Workflows['rebindSourceVersion']>;
type StartInput = Readonly<{
  definitionId: StartArgs[0];
  subjectType: StartArgs[1];
  subjectId: StartArgs[2];
  key: StartArgs[3];
  definitionVersion: number;
  subjectVersion: number;
}>;
type ListInput = Readonly<{
  actor: ListArgs[0];
  filter: PageFilter;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
type DecisionInput = Readonly<{
  taskId: DecisionArgs[0];
  decision: DecisionArgs[1];
  comment: DecisionArgs[2];
  key: DecisionArgs[3];
  version: DecisionArgs[4];
}>;
type WriteParsers = Readonly<{
  objectBody: (body: unknown) => Record<string, unknown>;
  allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
  uuid: (value: unknown, name: string) => string;
  string: (value: unknown, name: string) => string;
  version: (value: unknown) => number;
}>;
type StartContext = Readonly<{
  repository: Pick<Workflows, 'start'>;
  actor: StartArgs[4];
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
  correlationId: StartArgs[5];
  parsers: WriteParsers;
  missingKey: () => never;
}>;
type ListContext = Readonly<{
  repository: Pick<Workflows, 'listTasks'>;
  actor: ListArgs[0];
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
  parsers: Readonly<{ uuid: (value: unknown, name: string) => string }>;
}>;
type SourceListContext = Readonly<{
  repository: Pick<Workflows, 'listWorkflowEmployees'>;
  actor: ListArgs[0];
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
  parsers: Readonly<{ uuid: (value: unknown, name: string) => string }>;
}>;
type WorkflowChoiceContext = Readonly<{
  repository: Pick<Workflows, 'listWorkflowChoices'>;
  actor: StartArgs[4];
  parsers: Readonly<{ uuid: (value: unknown, name: string) => string }>;
}>;
type DecisionContext = Readonly<{
  repository: Pick<Workflows, 'decide'>;
  actor: DecisionArgs[5];
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
  correlationId: DecisionArgs[6];
  parsers: WriteParsers & Readonly<{ version: (value: unknown) => number }>;
  missingKey: () => never;
}>;
type HistoryContext = Readonly<{
  repository: Pick<Workflows, 'taskHistory'>;
  actor: HistoryArgs[1];
  scopes: HistoryArgs[2];
  anchors: HistoryArgs[3];
  auditScopes?: readonly import('@kingturf/types').DataScope[];
  auditAnchors?: readonly import('@kingturf/domain').ScopeAnchor[];
  allowAuditFallback?: boolean;
  parsers: Readonly<{ uuid: (value: unknown, name: string) => string }>;
}>;
type RebindContext = Readonly<{
  repository: Pick<Workflows, 'rebindSourceVersion'>;
  actor: RebindArgs[7];
  scopes: RebindArgs[8];
  anchors: RebindArgs[9];
  correlationId: RebindArgs[10];
  parsers: WriteParsers;
  missingKey: () => never;
}>;

function matchStart(pathname: string): RouteMatch | null {
  const match = /^\/api\/v1\/workflows\/([0-9a-f-]+)\/instances$/u.exec(pathname);
  return match?.[1] ? { params: [match[1]] } : null;
}

function matchDecision(pathname: string): RouteMatch | null {
  const match = /^\/api\/v1\/workflow-tasks\/([0-9a-f-]+)\/decisions$/u.exec(pathname);
  return match?.[1] ? { params: [match[1]] } : null;
}

function matchHistory(pathname: string): RouteMatch | null {
  const match = /^\/api\/v1\/workflow-tasks\/([0-9a-f-]+)\/history$/u.exec(pathname);
  return match?.[1] ? { params: [match[1]] } : null;
}

export function workflowRuntimeStartRoutes(context: StartContext): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      match: matchStart,
      validate: (request, match): StartInput => {
        const key = request.headers?.['idempotency-key'];
        if (!key) context.missingKey();
        const p = context.parsers;
        const b = p.objectBody(request.body);
        p.allow(b, ['subjectType', 'subjectId', 'definitionVersion', 'subjectVersion']);
        return {
          definitionId: p.uuid(match.params[0], 'workflowId'),
          subjectType: p.string(b.subjectType, 'subjectType'),
          subjectId: p.uuid(b.subjectId, 'subjectId'),
          key,
          definitionVersion: p.version(b.definitionVersion),
          subjectVersion: p.version(b.subjectVersion),
        };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 201,
        body: await context.repository.start(
          input.definitionId,
          input.subjectType,
          input.subjectId,
          input.key,
          context.actor,
          context.correlationId,
          context.scopes,
          context.anchors,
          input.definitionVersion,
          input.subjectVersion,
        ),
      }),
    }),
  ];
}

export function workflowRuntimeTaskListRoutes(context: ListContext): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => (pathname === '/api/v1/workflow-tasks' ? { params: [] } : null),
      validate: (request): ListInput => {
        const filter = parseSearchPage(request.query);
        return {
          actor: context.actor,
          filter: {
            ...filter,
            ...(filter.cursor ? { cursor: context.parsers.uuid(filter.cursor, 'cursor') } : {}),
          },
          scopes: context.scopes,
          anchors: context.anchors,
        };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: await context.repository.listTasks(
          input.actor,
          input.filter,
          input.scopes,
          input.anchors,
        ),
      }),
    }),
  ];
}

export function workflowRuntimeSourceListRoutes(
  context: SourceListContext,
): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/workflow-sources/employees' ? { params: [] } : null,
      validate: (request) => {
        const filter = parseSearchPage(request.query);
        return {
          actor: context.actor,
          scopes: context.scopes,
          anchors: context.anchors,
          filter: {
            ...filter,
            ...(filter.cursor ? { cursor: context.parsers.uuid(filter.cursor, 'cursor') } : {}),
          },
        };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: await context.repository.listWorkflowEmployees(
          input.actor,
          input.scopes,
          input.anchors,
          input.filter,
        ),
      }),
    }),
  ];
}

export function workflowRuntimeChoiceRoutes(
  context: WorkflowChoiceContext,
): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/workflow-sources/definitions' ? { params: [] } : null,
      validate: (request) => {
        const filter = parseSearchPage(request.query);
        return {
          tenantId: context.actor.companyId,
          filter: {
            ...filter,
            ...(filter.cursor ? { cursor: context.parsers.uuid(filter.cursor, 'cursor') } : {}),
          },
        };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: await context.repository.listWorkflowChoices(input.tenantId, input.filter),
      }),
    }),
  ];
}

export function workflowRuntimeTaskHistoryRoutes(
  context: HistoryContext,
): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: matchHistory,
      validate: (_request, match) => context.parsers.uuid(match.params[0], 'taskId'),
      handler: async (_request, _match, taskId) => ({
        statusCode: 200,
        body: await context.repository.taskHistory(
          taskId,
          context.actor,
          context.scopes,
          context.anchors,
          context.auditScopes ?? [],
          context.auditAnchors ?? [],
          context.allowAuditFallback ?? false,
        ),
      }),
    }),
  ];
}

export function workflowRuntimeDecisionRoutes(
  context: DecisionContext,
): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      match: matchDecision,
      validate: (request, match): DecisionInput => {
        const key = request.headers?.['idempotency-key'];
        if (!key) context.missingKey();
        const p = context.parsers;
        const b = p.objectBody(request.body);
        p.allow(b, ['decision', 'comment', 'version']);
        return {
          taskId: p.uuid(match.params[0], 'taskId'),
          decision: p.string(b.decision, 'decision'),
          comment: b.comment == null ? null : p.string(b.comment, 'comment'),
          key,
          version: p.version(b.version),
        };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: await context.repository.decide(
          input.taskId,
          input.decision,
          input.comment,
          input.key,
          input.version,
          context.actor,
          context.correlationId,
          context.scopes,
          context.anchors,
        ),
      }),
    }),
  ];
}

export function workflowRuntimeRebindRoutes(context: RebindContext): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      match: (pathname) => {
        const match = /^\/api\/v1\/workflow-tasks\/([0-9a-f-]+)\/source-rebind$/u.exec(pathname);
        return match?.[1] ? { params: [match[1]] } : null;
      },
      validate: (request, match) => {
        const key = request.headers?.['idempotency-key'];
        if (!key) context.missingKey();
        const p = context.parsers;
        const b = p.objectBody(request.body);
        p.allow(b, [
          'subjectType',
          'subjectId',
          'subjectVersion',
          'taskVersion',
          'instanceVersion',
        ]);
        return {
          taskId: p.uuid(match.params[0], 'taskId'),
          subjectType: p.string(b.subjectType, 'subjectType'),
          subjectId: p.uuid(b.subjectId, 'subjectId'),
          subjectVersion: p.version(b.subjectVersion),
          taskVersion: p.version(b.taskVersion),
          instanceVersion: p.version(b.instanceVersion),
          key,
        };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: await context.repository.rebindSourceVersion(
          input.taskId,
          input.subjectType,
          input.subjectId,
          input.subjectVersion,
          input.taskVersion,
          input.instanceVersion,
          input.key,
          context.actor,
          context.scopes,
          context.anchors,
          context.correlationId,
        ),
      }),
    }),
  ];
}
