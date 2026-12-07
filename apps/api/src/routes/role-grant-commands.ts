import { DomainError, type Actor, type AuthorizationRepository } from '@kingturf/domain';
import { DATA_SCOPES, type DataScope } from '@kingturf/types';
import { allow, objectBody, strings, uuid } from '../app-values.ts';
import { defineRoute, type RouteMatch } from './types.ts';

const path =
  (name: string) =>
  (candidate: string): RouteMatch | null =>
    candidate === '/api/v1/grants/' + name ? { params: [] } : null;

function settings(body: Record<string, unknown>) {
  const scopes = strings(body.scopes, 'scopes');
  if (!scopes.length || scopes.some((s) => !DATA_SCOPES.includes(s as DataScope)))
    throw new DomainError('invalid_request', '请选择有效的数据范围');
  const fields = body.fields === null ? null : strings(body.fields, 'fields');
  if (fields?.some((field) => !/^[A-Za-z][A-Za-z0-9]*$/u.test(field)))
    throw new DomainError('invalid_request', '字段名须以英文字母开头，只能包含字母和数字');
  return { scopes: scopes as readonly DataScope[], fields };
}
export function expectedGrantSettings(value: unknown) {
  const expected = objectBody(value);
  allow(expected, ['fields', 'scopes']);
  return settings(expected);
}
function item(value: unknown) {
  const row = objectBody(value);
  allow(row, ['permissionId', 'fields', 'scopes']);
  return { permissionId: uuid(row.permissionId, 'permissionId'), ...settings(row) };
}
function batch(body: Record<string, unknown>) {
  allow(body, ['roleId', 'items']);
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 200)
    throw new DomainError('invalid_request', '每批请选择 1 至 200 项能力');
  const items = body.items.map(item);
  if (new Set(items.map((row) => row.permissionId)).size !== items.length)
    throw new DomainError('invalid_request', '同一批次出现重复能力');
  return { roleId: uuid(body.roleId, 'roleId'), items };
}
export function roleGrantCommands(
  repository: AuthorizationRepository,
  actor: Actor,
  correlationId: string,
  body: Record<string, unknown>,
) {
  return [
    defineRoute({
      method: 'POST',
      match: path('batch'),
      validate: () => batch(body),
      handler: async (_request, _match, input) => {
        await repository.addRoleGrants(input.roleId, input.items, actor, correlationId);
        return { statusCode: 201, body: { added: input.items.length, correlationId } };
      },
    }),
    defineRoute({
      method: 'POST',
      match: path('edit'),
      validate: () => {
        allow(body, ['roleId', 'item', 'expected']);
        return {
          roleId: uuid(body.roleId, 'roleId'),
          item: item(body.item),
          expected: expectedGrantSettings(body.expected),
        };
      },
      handler: async (_request, _match, input) => {
        await repository.editRoleGrant(
          input.roleId,
          input.item,
          input.expected,
          actor,
          correlationId,
        );
        return { statusCode: 204, body: {} };
      },
    }),
  ];
}
