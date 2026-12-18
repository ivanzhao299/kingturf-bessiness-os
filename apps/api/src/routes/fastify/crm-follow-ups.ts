import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import { allow, boundedString, calendarDate, integer, objectBody, uuid } from '../../app-values.ts';
import type { FollowUpSubject } from '../../crm-follow-ups.ts';
import { authorizeQuery } from '../../policy.ts';
import type { FastifyRouteGroupApp, FastifyRouteScope } from './registry.ts';

const kinds = [
  { root: 'leads', kind: 'LEAD', read: 'lead:read', reassign: 'lead:reassign', name: 'title' },
  {
    root: 'customers',
    kind: 'CUSTOMER',
    read: 'customer:read',
    reassign: 'customer-ownership:reassign',
    name: 'name',
  },
] as const satisfies readonly {
  root: string;
  kind: FollowUpSubject;
  read: PermissionKey;
  reassign: PermissionKey;
  name: string;
}[];

function allows(
  authorization: AuthorizationContext,
  capability: PermissionKey,
  fields: readonly string[],
) {
  const grant = authorization.permissions.get(capability);
  return (
    grant &&
    grant.scopes.length > 0 &&
    fields.every((field) => grant.fields === null || grant.fields.includes(field))
  );
}

function supervisorGrant(authorization: AuthorizationContext, capability: PermissionKey) {
  const fields = ['assigneeId', 'reason'];
  return allows(authorization, capability, fields)
    ? authorizeQuery(authorization, capability, fields)
    : null;
}

function readGrant(authorization: AuthorizationContext, reassign: PermissionKey, all = false) {
  const activityFields = ['summary', 'details'];
  const supervisor = supervisorGrant(authorization, reassign);
  if (all) {
    const assignment = authorizeQuery(authorization, reassign, ['assigneeId', 'reason']);
    return { action: assignment, supervisor: assignment };
  }
  const activity = allows(authorization, 'customer-activity:read', activityFields)
    ? authorizeQuery(authorization, 'customer-activity:read', activityFields)
    : null;
  if (!supervisor)
    return {
      action: activity ?? authorizeQuery(authorization, 'customer-activity:read', activityFields),
    };
  return {
    action: activity
      ? {
          scopes: [...activity.scopes, ...supervisor.scopes],
          anchors: [...activity.anchors, ...supervisor.anchors],
        }
      : supervisor,
    supervisor,
  };
}

function commandOf(raw: unknown) {
  const body = objectBody(raw);
  if (body.action === 'schedule') {
    allow(body, ['action', 'id', 'summary', 'dueOn', 'expectedVersion']);
    const version = integer(body.expectedVersion, 'expectedVersion', 0, 2_147_483_646);
    const id = body.id === undefined || body.id === null ? null : uuid(body.id, 'id');
    if ((version === 0) !== (id === null))
      throw new DomainError('invalid_request', '待办更新需要标识和版本');
    return {
      action: body.action,
      summary: boundedString(body.summary, 'summary', 500),
      dueOn: calendarDate(body.dueOn, 'dueOn'),
      expectedVersion: version,
      id,
    } as const;
  }
  if (body.action === 'complete') {
    allow(body, ['action', 'id', 'expectedVersion']);
    return {
      action: body.action,
      id: uuid(body.id, 'id'),
      expectedVersion: integer(body.expectedVersion, 'expectedVersion', 1, 2_147_483_646),
    } as const;
  }
  throw new DomainError('invalid_request', 'Unknown follow-up action');
}

export function registerCrmFollowUpRoutes(app: FastifyRouteGroupApp, scope: FastifyRouteScope) {
  const { authorization } = scope;
  const { actor } = authorization;
  const repository = () => {
    const followUps = scope.dependencies.crm?.followUps;
    if (!followUps)
      throw Object.assign(new Error('CRM dependency unavailable'), { statusCode: 503 });
    return followUps;
  };
  const subjectId = (params: unknown) => uuid((params as { id: string }).id, 'subjectId');

  for (const { root, kind, read, reassign, name } of kinds) {
    const path = `/api/v1/${root}/:id/follow-up`;
    const readAccess = (all = false) => ({
      subject: authorizeQuery(authorization, read),
      ...readGrant(authorization, reassign, all),
    });
    app.get(`/api/v1/${root}/follow-ups`, async (request) => {
      const all = (request.query as { view?: string }).view === 'all';
      const access = readAccess(all);
      const result = await repository().list(kind, actor, access, !all);
      const fields = authorization.permissions.get(read)?.fields;
      return fields && !fields.includes(name)
        ? { ...result, items: result.items.map((item) => ({ ...item, subjectName: undefined })) }
        : result;
    });
    app.get(path, async (request) => ({
      item: await repository().get(kind, subjectId(request.params), actor, readAccess()),
    }));
    app.put(path, { config: { rateLimit: { max: 120, timeWindow: 60_000 } } }, async (request) => {
      const subject = authorizeQuery(authorization, read);
      const command = commandOf(request.body);
      const action = authorizeQuery(
        authorization,
        'customer-activity:create',
        command.action === 'complete'
          ? ['summary', 'details', 'type', 'occurredAt']
          : ['summary', 'details'],
      );
      const supervisor = supervisorGrant(authorization, reassign);
      return {
        item: await repository().write(
          kind,
          subjectId(request.params),
          actor,
          { subject, action, ...(supervisor ? { supervisor } : {}) },
          command,
          scope.correlationId,
        ),
      };
    });
  }
}
