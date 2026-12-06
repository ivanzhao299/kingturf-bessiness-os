import type { Database, SqlClient } from '@kingturf/database';
import {
  type Actor,
  type ObjectAccessAuthorizer,
  type ObjectInstanceResolver,
  type ScopeAnchor,
} from '@kingturf/domain';
import type { DataScope } from '@kingturf/types';
import { employeeScopedPredicate } from './scope-sql.ts';
import { pageEnvelope, type PageFilter } from './pagination.ts';

type TransactionalObjectInstanceResolver = ObjectInstanceResolver & {
  authorizeInstanceInTransaction?: (
    tx: SqlClient,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) => Promise<boolean>;
};

type VersionedTransactionalObjectInstanceResolver = TransactionalObjectInstanceResolver & {
  versionInTransaction?: (
    tx: SqlClient,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) => Promise<number | null>;
};

type WorkflowEmployeeSource = Readonly<{
  id: string;
  employeeNumber: string;
  displayName: string;
  organizationId: string;
  version: number;
}>;

const REGISTRY_SQL = `SELECT 1
  FROM business_object_definitions definition
 WHERE definition.tenant_id=$1
   AND lower(definition.code)=$2
   AND definition.deleted_at IS NULL
   AND EXISTS (
     SELECT 1 FROM business_object_versions version
      WHERE version.definition_id=definition.id
        AND version.tenant_id=definition.tenant_id
        AND version.status='PUBLISHED'
   )
   AND EXISTS (
     SELECT 1 FROM employees actor
      WHERE actor.id=$3 AND actor.company_id=$1
        AND actor.active AND actor.deleted_at IS NULL
   )
 LIMIT 1`;

/** Validates a published type and delegates concrete instance access to its fail-closed adapter. */
export class PostgresRegistryObjectAccessAuthorizer implements ObjectAccessAuthorizer {
  public constructor(
    private readonly db: Database,
    private readonly resolvers: ReadonlyMap<string, ObjectInstanceResolver>,
  ) {}

  public async authorize(
    objectType: string,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[] = [],
  ): Promise<boolean> {
    if (!/^[a-z][a-z0-9_.-]{0,63}$/u.test(objectType)) return false;
    const resolver = this.resolvers.get(objectType);
    if (!resolver) return false;
    if (!(await this.isRegistered(actor, objectType))) return false;
    return resolver.authorizeInstance(objectId, actor, scopes, anchors);
  }

  public async authorizeInTransaction(
    tx: SqlClient,
    objectType: string,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[] = [],
  ): Promise<boolean> {
    if (!/^[a-z][a-z0-9_.-]{0,63}$/u.test(objectType)) return false;
    const resolver = this.resolvers.get(objectType);
    if (!resolver) return false;
    const transactionalResolver = resolver as TransactionalObjectInstanceResolver;
    const authorize = transactionalResolver.authorizeInstanceInTransaction;
    if (typeof authorize !== 'function') return false;
    const registered = await tx.query(REGISTRY_SQL, [
      actor.companyId,
      objectType,
      actor.employeeId,
    ]);
    if (!registered.rowCount) return false;
    return authorize.call(transactionalResolver, tx, objectId, actor, scopes, anchors);
  }

  /** Employee-only workflow projection; scope filtering happens in SQL before keyset paging. */
  public async listWorkflowEmployeesInTransaction(
    tx: SqlClient,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    filter: PageFilter,
  ) {
    const registered = await tx.query(REGISTRY_SQL, [
      actor.companyId,
      'employee',
      actor.employeeId,
    ]);
    if (!registered.rowCount)
      return pageEnvelope<WorkflowEmployeeSource>([], filter, (row) => row.id);
    const scoped = employeeScopedPredicate(scopes, actor.employeeId, actor.companyId, anchors, 2);
    const values: unknown[] = [actor.companyId, ...scoped.values];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset += ` AND e.id>$${String(values.length)}::uuid`;
    }
    if (filter.q) {
      values.push(filter.q);
      keyset += ` AND strpos(lower(concat_ws(' ',e.employee_number,e.display_name)),lower($${String(values.length)}::text))>0`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await tx.query<{
        id: string;
        employee_number: string;
        display_name: string;
        organization_id: string;
        version: number;
      }>(
        `SELECT e.id,e.employee_number,e.display_name,e.organization_id,e.version
         FROM employees e
        WHERE e.company_id=$1 AND e.active AND e.deleted_at IS NULL
          AND ${scoped.predicate}${keyset}
        ORDER BY e.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return pageEnvelope(
      rows.map((row) => ({
        id: row.id,
        employeeNumber: row.employee_number,
        displayName: row.display_name,
        organizationId: row.organization_id,
        version: row.version,
      })),
      filter,
      (row) => row.id,
    );
  }

  public async employeeVersionInTransaction(
    tx: SqlClient,
    objectType: string,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<number | null> {
    if (objectType !== 'employee') return null;
    const resolver = this.resolvers.get(objectType) as
      | VersionedTransactionalObjectInstanceResolver
      | undefined;
    if (!resolver?.versionInTransaction) return null;
    const registered = await tx.query(REGISTRY_SQL, [
      actor.companyId,
      objectType,
      actor.employeeId,
    ]);
    if (!registered.rowCount) return null;
    return resolver.versionInTransaction(tx, objectId, actor, scopes, anchors);
  }

  private async isRegistered(actor: Actor, objectType: string): Promise<boolean> {
    const registered = await this.db.query(REGISTRY_SQL, [
      actor.companyId,
      objectType,
      actor.employeeId,
    ]);
    return Boolean(registered.rowCount);
  }
}

/** Adapter for the existing employee aggregate; it reuses the canonical E01 DataScope repository. */
export class EmployeeObjectInstanceResolver implements ObjectInstanceResolver {
  public constructor(
    private readonly employees: Pick<import('@kingturf/domain').EmployeeRepository, 'findById'>,
  ) {}
  public async authorizeInstanceInTransaction(
    tx: SqlClient,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[] = [],
  ): Promise<boolean> {
    const scoped = employeeScopedPredicate(scopes, actor.employeeId, actor.companyId, anchors, 3);
    const result = await tx.query(
      `SELECT e.id FROM employees e
       WHERE e.id=$1 AND e.company_id=$2 AND e.active AND e.deleted_at IS NULL
         AND ${scoped.predicate}
       FOR SHARE OF e`,
      [objectId, actor.companyId, ...scoped.values],
    );
    return Boolean(result.rowCount);
  }

  public async versionInTransaction(
    tx: SqlClient,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[] = [],
  ): Promise<number | null> {
    const scoped = employeeScopedPredicate(scopes, actor.employeeId, actor.companyId, anchors, 3);
    const result = await tx.query<{ version: number }>(
      `SELECT e.version FROM employees e
       WHERE e.id=$1 AND e.company_id=$2 AND e.active AND e.deleted_at IS NULL
         AND ${scoped.predicate}
       FOR SHARE OF e`,
      [objectId, actor.companyId, ...scoped.values],
    );
    return result.rows[0]?.version ?? null;
  }

  public async authorizeInstance(
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[] = [],
  ): Promise<boolean> {
    return Boolean(
      await this.employees.findById(objectId, actor.companyId, scopes, actor.employeeId, anchors),
    );
  }
}
