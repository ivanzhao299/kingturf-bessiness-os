import { DomainError, type PeopleFilter, type AuthorizationContext } from '@kingturf/domain';
import { authorizeOneOf, uuid } from './app-values.ts';
import { parsePageFilter } from './pagination.ts';

export function peopleFilter(
  query: Readonly<Record<string, unknown>> = {},
  identities = false,
  fields: readonly string[] | null = null,
): PeopleFilter {
  const page = parsePageFilter(query);
  if (page.cursor) uuid(page.cursor, 'cursor');
  const q = query.q;
  if (q !== undefined && (typeof q !== 'string' || q.length > 120))
    throw new DomainError('invalid_request', 'Search must be at most 120 characters');
  const status = query.status;
  if (
    status !== undefined &&
    !(
      status === 'active' ||
      status === 'inactive' ||
      (identities && (status === 'accounts' || status === 'unprovisioned'))
    )
  )
    throw new DomainError('invalid_request', 'Unsupported directory status');
  const sort = query.sort;
  if (sort !== undefined && sort !== 'name' && sort !== 'number')
    throw new DomainError('invalid_request', 'Unsupported people sort order');
  const required = [
    sort === 'name' ? 'displayName' : sort === 'number' ? 'employeeNumber' : '',
    query.organization ? 'organizationId' : '',
    status && !identities ? 'active' : '',
    identities && status ? 'identityId' : '',
    identities && (status === 'active' || status === 'inactive') ? 'identityActive' : '',
    query.role ? 'roles' : '',
    query.employeeId ? 'employeeId' : '',
  ].filter(Boolean);
  if (fields && required.some((field) => !fields.includes(field)))
    throw new DomainError('forbidden', 'Field permission denied');
  const searchFields = ['displayName', 'employeeNumber', identities ? 'loginName' : 'email'].filter(
    (field) => !fields || fields.includes(field),
  );
  if (q && !searchFields.length) throw new DomainError('forbidden', 'Field permission denied');
  return {
    ...page,
    ...(sort ? { sort } : {}),
    ...(q && fields ? { searchFields } : {}),
    ...(identities && query.employeeId ? { employeeId: uuid(query.employeeId, 'employeeId') } : {}),
    ...(q ? { q: q.trim() } : {}),
    ...(status ? { status } : {}),
    ...(identities && query.role ? { role: uuid(query.role, 'role') } : {}),
  };
}

export function peopleConditions(
  values: unknown[],
  filter: PeopleFilter,
  identity: boolean,
): string {
  const conditions = [];
  if (filter.q) {
    values.push(filter.q);
    const argument = '$' + String(values.length);
    const available: Record<string, string> = {
      displayName: 'e.display_name',
      employeeNumber: 'e.employee_number',
      ...(identity ? { loginName: 'i.login_name' } : { email: 'e.normalized_email' }),
    };
    const columns = Object.entries(available)
      .filter(([field]) => !filter.searchFields || filter.searchFields.includes(field))
      .map(([, column]) => column);
    conditions.push(
      '(' +
        columns
          .map((column) => 'strpos(lower(' + column + '),lower(' + argument + '))>0')
          .join(' OR ') +
        ')',
    );
  }
  if (filter.employeeId) {
    values.push(filter.employeeId);
    conditions.push('e.id=$' + String(values.length) + '::uuid');
  }
  if (filter.role && identity) {
    values.push(filter.role);
    conditions.push(
      'EXISTS (SELECT 1 FROM employee_role_assignments a JOIN roles r ON r.id=a.role_id AND r.organization_id=e.company_id AND r.deleted_at IS NULL WHERE a.employee_id=e.id AND a.role_id=$' +
        String(values.length) +
        '::uuid)',
    );
  }
  if (filter.status === 'accounts') conditions.push('i.id IS NOT NULL');
  if (filter.status === 'unprovisioned') conditions.push('i.id IS NULL AND e.active');
  if (filter.status === 'active' || filter.status === 'inactive') {
    values.push(filter.status === 'active');
    conditions.push((identity ? 'i.active' : 'e.active') + '=$' + String(values.length));
  }
  return conditions.length ? ' AND ' + conditions.join(' AND ') : '';
}

export function peopleOrder(filter: PeopleFilter, values: unknown[]) {
  const column =
    filter.sort === 'name'
      ? 'display_name'
      : filter.sort === 'number'
        ? 'employee_number'
        : 'created_at';
  const direction = filter.sort ? 'ASC' : 'DESC';
  const order = 'e.' + column + ' ' + direction + ',e.id ' + direction;
  if (!filter.cursor) return { order, keyset: '' };
  values.push(filter.cursor);
  const keyset =
    ' AND (e.' +
    column +
    ',e.id)' +
    (filter.sort ? '>' : '<') +
    '(SELECT x.' +
    column +
    ',x.id FROM employees x WHERE x.company_id=$1 AND x.id=$' +
    String(values.length) +
    '::uuid)';
  return { order, keyset };
}

export function authorizeIdentityManagement(
  context: AuthorizationContext,
  fields?: readonly string[],
) {
  const grant = authorizeOneOf(context, 'identity:manage', 'authorization:manage', fields);
  if (!grant.scopes.some((scope) => scope === 'GROUP' || scope === 'COMPANY'))
    throw new DomainError('forbidden', 'Permission denied');
}
