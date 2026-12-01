import { allow, error, objectBody, permittedDto, string, uuid, version } from '../../app-values.ts';
import { authorizeQuery } from '../../policy.ts';
import { peopleFilter } from '../../people-filter.ts';
import { projectedReply, type RouteAttempts, type RouteDispatchContext } from './context.ts';
function projectEmployees<T extends Record<string, unknown>>(
  page: { items: readonly T[]; nextCursor: string | null },
  fields: readonly string[] | null,
) {
  return fields ? { ...page, items: page.items.map((row) => permittedDto(row, fields)) } : page;
}
export function* employeesAttempts(scope: RouteDispatchContext): RouteAttempts {
  const { request, dependencies, context, correlationId } = scope;
  const employeeMatch = /^\/api\/v1\/employees(?:\/([0-9a-f-]+))?$/u.exec(request.pathname);
  if (employeeMatch) {
    const id = employeeMatch[1];
    if (request.method === 'GET' && !id) {
      const grant = authorizeQuery(context, 'employee:read');
      const fields = context.permissions.get('employee:read')?.fields ?? null;
      yield projectedReply(
        dependencies.employees.list(
          context.actor.companyId,
          grant.scopes,
          context.actor.employeeId,
          grant.anchors,
          peopleFilter(request.query, false, fields),
          // UI-M2：可选组织过滤（uuid；非法值 400，加性契约）。
          request.query?.organization
            ? uuid(request.query.organization, 'organization')
            : undefined,
        ),
        (resolvedBody) => {
          return {
            statusCode: 200,
            body: projectEmployees(resolvedBody, fields),
          };
        },
      );
    }
    if (request.method === 'GET' && id) {
      const grant = authorizeQuery(context, 'employee:read');
      yield projectedReply(
        dependencies.employees.findById(
          uuid(id, 'employeeId'),
          context.actor.companyId,
          grant.scopes,
          context.actor.employeeId,
          grant.anchors,
        ),
        (found) => {
          return found
            ? {
                statusCode: 200,
                body: permittedDto(found, context.permissions.get('employee:read')?.fields ?? null),
              }
            : error(404, 'not_found', 'Employee not found', correlationId);
        },
      );
    }
    if (request.method === 'POST' && !id) {
      authorizeQuery(context, 'employee:create');
      const b = objectBody(request.body);
      allow(b, ['organizationId', 'employeeNumber', 'displayName', 'email']);
      yield projectedReply(
        dependencies.employees.create(
          {
            companyId: context.actor.companyId,
            organizationId: uuid(b.organizationId, 'organizationId'),
            employeeNumber: string(b.employeeNumber, 'employeeNumber'),
            displayName: string(b.displayName, 'displayName'),
            email: string(b.email, 'email'),
            active: true,
          },
          context.actor,
          correlationId,
        ),
        (created) => {
          return { statusCode: 201, body: created };
        },
      );
    }
    if (request.method === 'PATCH' && id) {
      const b = objectBody(request.body);
      allow(b, ['displayName', 'email', 'organizationId', 'active', 'version']);
      const fields = Object.keys(b).filter((k) => k !== 'version');
      const grant = authorizeQuery(context, 'employee:update', fields);
      const patch = {
        ...(typeof b.displayName === 'string'
          ? { displayName: string(b.displayName, 'displayName') }
          : {}),
        ...(typeof b.email === 'string' ? { email: string(b.email, 'email') } : {}),
        ...(typeof b.organizationId === 'string'
          ? { organizationId: uuid(b.organizationId, 'organizationId') }
          : {}),
        ...(typeof b.active === 'boolean' ? { active: b.active } : {}),
      };
      yield projectedReply(
        dependencies.employees.update(
          uuid(id, 'employeeId'),
          context.actor.companyId,
          patch,
          version(b.version),
          context.actor,
          grant.scopes,
          grant.anchors,
          correlationId,
        ),
        (updated) => {
          return { statusCode: 200, body: updated };
        },
      );
    }
  }
}
