import { createHash } from 'node:crypto';
import {
  DomainError,
  assertCustomerTransition,
  assertLeadTransition,
  assertSeparationOfDuties,
  normalizeContactEmail,
  normalizeContactPhone,
  normalizeCustomerIdentity,
  type Actor,
  type ScopeAnchor,
} from '@kingturf/domain';
import { PostgresCrmFollowUps, transferCrmFollowUp } from './crm-follow-ups.ts';
import { isUniqueViolation } from './pg-rejections.ts';
import type { Database, SqlClient } from '@kingturf/database';
import { recordScopeSql, type RecordScopeOptions } from './scope-sql.ts';
import { writeCrmAuditEvent as auditEvent } from './audit-outbox.ts';
import type {
  ActivityDto,
  ContactDto,
  Customer360Dto,
  CustomerDto,
  DataScope,
  JsonObject,
  LeadDto,
  OpportunityDto,
} from '@kingturf/types';

type Db = SqlClient & Pick<Database, 'transaction'>;
type CustomerRow = {
  id: string;
  tenant_id: string;
  customer_number: string;
  name: string;
  normalized_name: string;
  status: CustomerDto['status'];
  owner_id: string | null;
  owner_organization_id: string | null;
  tags: string[];
  version: number;
  created_at: string;
  updated_at: string;
};
type LeadRow = {
  id: string;
  tenant_id: string;
  customer_id: string | null;
  title: string;
  source: string;
  status: LeadDto['status'];
  owner_id: string | null;
  owner_organization_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
};
type ActivityRow = {
  id: string;
  customer_id: string | null;
  lead_id: string | null;
  activity_type: string;
  occurred_at: string;
  actor_id: string;
  summary: string;
  details: JsonObject;
  idempotency_key: string;
};
type ActivityInput = Readonly<{
  type: string;
  occurredAt: string;
  summary: string;
  details: JsonObject;
}>;
type ContactRow = {
  id: string;
  customer_id: string;
  name: string;
  title: string | null;
  normalized_email: string | null;
  normalized_phone: string | null;
  is_primary: boolean;
  version: number;
  created_at: string;
};
type OwnershipRow = {
  id: string;
  customer_id: string;
  owner_id: string;
  organization_id: string;
  assigned_by: string;
  reason: string;
  started_at: string;
  ended_at: string | null;
};
type OpportunityRow = {
  id: string;
  tenant_id: string;
  customer_id: string | null;
  lead_id: string | null;
  name: string;
  status: OpportunityDto['status'];
  owner_id: string;
  owner_organization_id: string;
  value: string;
  currency: string;
  probability_basis_points: number;
  expected_close_date: string;
  version: number;
  created_at: string;
  updated_at: string;
};
const required = <T>(value: T | null | undefined, message: string): T => {
  if (!value) throw new DomainError('conflict', message);
  return value;
};
const timestamp = (value: string | Date): string =>
  value instanceof Date ? value.toISOString() : value;
const canonicalJson = (value: unknown): string =>
  value !== null && typeof value === 'object'
    ? Array.isArray(value)
      ? `[${value.map(canonicalJson).join(',')}]`
      : `{${Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
          .join(',')}}`
    : JSON.stringify(value);
const customer = (r: CustomerRow): CustomerDto => ({
  id: r.id,
  tenantId: r.tenant_id,
  customerNumber: r.customer_number,
  name: r.name,
  normalizedName: r.normalized_name,
  status: r.status,
  ownerId: r.owner_id,
  ownerOrganizationId: r.owner_organization_id,
  tags: r.tags,
  version: r.version,
  createdAt: timestamp(r.created_at),
  updatedAt: timestamp(r.updated_at),
});
const lead = (r: LeadRow): LeadDto => ({
  id: r.id,
  tenantId: r.tenant_id,
  customerId: r.customer_id,
  title: r.title,
  source: r.source,
  status: r.status,
  ownerId: r.owner_id,
  ownerOrganizationId: r.owner_organization_id,
  version: r.version,
  createdAt: timestamp(r.created_at),
  updatedAt: timestamp(r.updated_at),
});
// 与 createActivity/customer360 activities 投影逐字段一致（U3-CRM-4 复用）。
const activityDto = (r: ActivityRow): ActivityDto => ({
  id: r.id,
  customerId: r.customer_id,
  leadId: r.lead_id,
  type: r.activity_type,
  occurredAt: r.occurred_at,
  actorId: r.actor_id,
  summary: r.summary,
  details: r.details,
});
const opportunity = (r: OpportunityRow): OpportunityDto => ({
  id: r.id,
  tenantId: r.tenant_id,
  customerId: r.customer_id,
  leadId: r.lead_id,
  name: r.name,
  status: r.status,
  ownerId: r.owner_id,
  ownerOrganizationId: r.owner_organization_id,
  value: { amount: r.value, currency: r.currency },
  probabilityBasisPoints: r.probability_basis_points,
  expectedCloseDate: r.expected_close_date,
  version: r.version,
  createdAt: timestamp(r.created_at),
  updatedAt: timestamp(r.updated_at),
});
// 数据范围谓词已收敛至 scope-sql.ts 的 recordScopeSql（批次 1b，TD-DUP-001）。
// CRM 语义差异以显式选项表达：GROUP/COMPANY 短路、锚点按类型清单放行、SELF 可附无主池子句。
// 与迁移前的两处纯外观差异（EXISTS 后空格、关联别名 scoped→osr）不影响语义，见 scope-sql-crm.test.ts 对拍说明。
const CRM_SCOPE: RecordScopeOptions = { companyShortCircuit: true, anchorGuard: 'typed' };
const CRM_SCOPE_POOL: RecordScopeOptions = {
  companyShortCircuit: true,
  anchorGuard: 'typed',
  includeUnownedPool: true,
};
// U3-CRM-1（ADR-0015）：线索 keyset 分页契约（单一来源，fastify/leads.ts 引用）。
export type LeadPageFilter = Readonly<{
  limit: number;
  cursor?: string;
  status?: string;
  pool?: boolean;
}>;
// TD-CRM-003：线索行 + 最近一次活动时间（加性键排在既有键之后；无活动或无活动读权限为 null）。
// 既有键的顺序与取值和 lead() 逐字节相同（legacy listLeads 与 lead() 本身不动）。
export type LeadPageItem = ReturnType<typeof lead> & Readonly<{ lastActivityAt: string | null }>;
// TD-CRM-003：最近一次活动的可见范围——路由按 customer-activity:read 授权给出（项目所有者
// 2026-11-26 确认按来源域读权限门控）；null = 无活动读权限，不聚合，字段恒为 null。
type CrmGrant = Readonly<{
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
export type LeadActivityGrant = CrmGrant & Readonly<{ leads?: CrmGrant }>;

function visibleLeadActivities(actor: Actor, activity: CrmGrant, values: unknown[]) {
  const scoped = recordScopeSql(
    activity.scopes,
    activity.anchors,
    actor,
    'act_c',
    values.length + 1,
    CRM_SCOPE,
  );
  values.push(...scoped.values);
  const leadScope = recordScopeSql(
    activity.scopes,
    activity.anchors,
    actor,
    'l',
    values.length + 1,
    CRM_SCOPE,
  );
  values.push(...leadScope.values);
  return {
    sql: `((a.customer_id IS NULL AND ${leadScope.sql}) OR EXISTS(
    SELECT 1 FROM customers act_c WHERE act_c.id=a.customer_id AND act_c.tenant_id=a.tenant_id
    AND act_c.deleted_at IS NULL AND ${scoped.sql}
  ))`,
  };
}
export type LeadPage = Readonly<{
  items: readonly LeadPageItem[];
  nextCursor: string | null;
}>;
export type LeadConversionCustomer = Readonly<{
  id: string;
  customerNumber: string;
  name: string;
}>;
export type LeadWebsiteInquiry = Readonly<{
  externalRef: string;
  contactName: string;
  companyName: string | null;
  contact: string;
  country: string | null;
  application: string;
  projectBrief: string | null;
  locale: 'zh' | 'en';
  sourcePage: string | null;
  receivedAt: string;
}>;
export type LeadConversionResult = Readonly<{
  receiptId: string;
  leadId: string;
  customerId: string;
  opportunityId: string;
  leadVersion: number;
  status: 'CONVERTED';
}>;
export type LeadConversionInput = Readonly<{
  customerId: string;
  expectedVersion: number;
  opportunityName: string;
  value: string;
  currency: string;
  probabilityBasisPoints: number;
  expectedCloseDate: string;
  reason: string;
}>;
type LeadActivityRow = LeadRow & Readonly<{ last_activity_at: string | Date | null }>;
const leadPageItem = (r: LeadActivityRow): LeadPageItem => ({
  ...lead(r),
  lastActivityAt: r.last_activity_at === null ? null : timestamp(r.last_activity_at),
});

export class PostgresCrmRepository {
  public readonly followUps: PostgresCrmFollowUps;
  public constructor(private readonly db: Db) {
    this.followUps = new PostgresCrmFollowUps(db);
  }
  private async requireScopedSubject(
    tx: SqlClient,
    table: 'customers' | 'leads',
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    includeUnownedPool = false,
    lock: 'update' | 'no-key-update' = 'update',
  ): Promise<CustomerRow | LeadRow> {
    const alias = table === 'customers' ? 'c' : 'l';
    const authorized = recordScopeSql(
      scopes,
      anchors,
      actor,
      alias,
      3,
      includeUnownedPool ? CRM_SCOPE_POOL : CRM_SCOPE,
    );
    const row = (
      await tx.query<CustomerRow | LeadRow>(
        `SELECT ${alias}.* FROM ${table} ${alias} WHERE ${alias}.id=$1 AND ${alias}.tenant_id=$2 AND ${alias}.deleted_at IS NULL AND ${authorized.sql}${lock === 'update' ? ' FOR UPDATE' : ' FOR NO KEY UPDATE'}`,
        [id, actor.companyId, ...authorized.values],
      )
    ).rows[0];
    if (!row)
      throw new DomainError(
        'not_found',
        `${table === 'customers' ? 'Customer' : 'Lead'} not found`,
      );
    return row;
  }
  public async listCustomers(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    const s = recordScopeSql(scopes, anchors, actor, 'c', 2, CRM_SCOPE);
    return (
      await this.db.query<CustomerRow>(
        `SELECT c.* FROM customers c WHERE c.tenant_id=$1 AND c.deleted_at IS NULL AND ${s.sql} ORDER BY c.updated_at DESC,c.id LIMIT 100`,
        [actor.companyId, ...s.values],
      )
    ).rows.map(customer);
  }
  // Additive 3B path: keyset paging for the CRM console. The old listCustomers method
  // stays unchanged for legacy callers. Search fields are explicit so callers can
  // avoid matching values the current user is not allowed to see.
  public async listCustomerPage(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    filter: Readonly<{
      limit: number;
      cursor?: string;
      query?: string;
      searchName: boolean;
      searchNumber: boolean;
      status?: string;
    }>,
  ) {
    const secured = recordScopeSql(scopes, anchors, actor, 'c', 2, CRM_SCOPE);
    const values: unknown[] = [actor.companyId, ...secured.values];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${String(values.length)}`;
    };
    const clauses = ['c.tenant_id=$1', 'c.deleted_at IS NULL', secured.sql];
    const query = filter.query?.trim();
    if (query) {
      const searchable: string[] = [];
      if (filter.searchName) searchable.push(`c.name ILIKE ${add(`%${query}%`)}`);
      if (filter.searchNumber) searchable.push(`c.customer_number ILIKE ${add(`%${query}%`)}`);
      clauses.push(searchable.length ? `(${searchable.join(' OR ')})` : 'FALSE');
    }
    if (filter.status) clauses.push(`c.status=${add(filter.status)}`);
    const countValues = [...values];
    // The count reuses only SQL fragments built here; every filter value is bound through `add`.
    const customerPageCountPredicates = [...clauses];
    if (filter.cursor) {
      values.push(filter.cursor);
      clauses.push(
        `EXISTS(SELECT 1 FROM customers page_cursor WHERE page_cursor.tenant_id=$1 AND page_cursor.id=$${String(values.length)}::uuid AND page_cursor.deleted_at IS NULL AND (c.updated_at < page_cursor.updated_at OR (c.updated_at=page_cursor.updated_at AND c.id > page_cursor.id)))`,
      );
    }
    const limit = Math.min(Math.max(filter.limit, 1), 100);
    values.push(limit + 1);
    const rows = (
      await this.db.query<CustomerRow>(
        `SELECT c.* FROM customers c WHERE ${clauses.join(' AND ')} ORDER BY c.updated_at DESC,c.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    const summary = (
      await this.db.query<{ total: string; active: string; newThisMonth: string }>(
        `SELECT count(*)::text AS total,
          count(*) FILTER (WHERE c.status='ACTIVE')::text AS active,
          count(*) FILTER (WHERE c.created_at >= date_trunc('month', now()))::text AS "newThisMonth"
         FROM customers c WHERE ${customerPageCountPredicates.join(' AND ')}`,
        countValues,
      )
    ).rows[0];
    return {
      items: rows.slice(0, limit).map(customer),
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
      summary: {
        total: Number(summary?.total ?? '0'),
        active: Number(summary?.active ?? '0'),
        newThisMonth: Number(summary?.newThisMonth ?? '0'),
      },
    };
  }
  public async findCustomer(
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    const s = recordScopeSql(scopes, anchors, actor, 'c', 3, CRM_SCOPE);
    const r = (
      await this.db.query<CustomerRow>(
        `SELECT c.* FROM customers c WHERE c.id=$1 AND c.tenant_id=$2 AND c.deleted_at IS NULL AND ${s.sql}`,
        [id, actor.companyId, ...s.values],
      )
    ).rows[0];
    return r ? customer(r) : null;
  }
  public async createCustomer(
    input: { name: string; customerNumber: string; tags: readonly string[] },
    actor: Actor,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const r = (
        await tx.query<CustomerRow>(
          'INSERT INTO customers(tenant_id,customer_number,name,normalized_name,tags,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$6) RETURNING *',
          [
            actor.companyId,
            input.customerNumber,
            input.name,
            normalizeCustomerIdentity(input.name),
            input.tags,
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!r) throw new DomainError('conflict', 'Customer could not be created');
      const receiptId = required(
        await auditEvent(
          tx,
          'customer.created',
          actor,
          'customer',
          r.id,
          correlationId,
          r.version,
          {
            customerNumber: r.customer_number,
          },
        ),
        'Customer audit receipt missing',
      );
      return { ...customer(r), receiptId };
    });
  }
  public async transitionCustomer(
    id: string,
    to: CustomerDto['status'],
    expectedVersion: number,
    reason: string,
    actor: Actor,
    correlationId: string,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    return this.db.transaction(async (tx) => {
      const locked = (await this.requireScopedSubject(
        tx,
        'customers',
        id,
        actor,
        scopes,
        anchors,
      )) as CustomerRow;
      assertCustomerTransition(locked.status, to);
      if (locked.version !== expectedVersion)
        throw new DomainError('conflict', 'Customer version is stale');
      const row = required(
        (
          await tx.query<CustomerRow>(
            'UPDATE customers SET status=$3,version=version+1,updated_at=now(),updated_by=$4 WHERE id=$1 AND tenant_id=$2 RETURNING *',
            [id, actor.companyId, to, actor.employeeId],
          )
        ).rows[0],
        'Customer update failed',
      );
      await tx.query(
        'INSERT INTO customer_lifecycle_history(tenant_id,customer_id,from_status,to_status,actor_id,reason) VALUES($1,$2,$3,$4,$5,$6)',
        [actor.companyId, id, locked.status, to, actor.employeeId, reason],
      );
      await auditEvent(
        tx,
        'customer.lifecycle-changed',
        actor,
        'customer',
        id,
        correlationId,
        row.version,
        { from: locked.status, to, reason },
      );
      return customer(row);
    });
  }
  public async createContact(
    customerId: string,
    input: {
      name: string;
      title: string | null;
      email: string | null;
      phone: string | null;
      primary: boolean;
    },
    actor: Actor,
    correlationId: string,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    return this.db
      .transaction(async (tx) => {
        await this.requireScopedSubject(tx, 'customers', customerId, actor, scopes, anchors);
        const email = input.email === null ? null : normalizeContactEmail(input.email);
        const phone = input.phone === null ? null : normalizeContactPhone(input.phone);
        if (email === null && phone === null)
          throw new DomainError('invalid_request', 'Contact email or phone is required');
        const r = (
          await tx.query<{
            id: string;
            customer_id: string;
            name: string;
            title: string | null;
            normalized_email: string | null;
            normalized_phone: string | null;
            is_primary: boolean;
            version: number;
            created_at: string;
          }>(
            'INSERT INTO customer_contacts(tenant_id,customer_id,name,title,normalized_email,normalized_phone,is_primary,created_by,updated_by) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$8 WHERE EXISTS(SELECT 1 FROM customers WHERE id=$2 AND tenant_id=$1 AND deleted_at IS NULL) RETURNING *',
            [
              actor.companyId,
              customerId,
              input.name,
              input.title,
              email,
              phone,
              input.primary,
              actor.employeeId,
            ],
          )
        ).rows[0];
        if (!r) throw new DomainError('not_found', 'Customer not found');
        await auditEvent(
          tx,
          'customer.contact-created',
          actor,
          'customer',
          customerId,
          correlationId,
          1,
          { contactId: r.id },
          { type: 'customer-contact', id: r.id, version: r.version },
        );
        return {
          id: r.id,
          customerId: r.customer_id,
          name: r.name,
          title: r.title,
          email: r.normalized_email,
          phone: r.normalized_phone,
          primary: r.is_primary,
          version: r.version,
          createdAt: r.created_at,
        } satisfies ContactDto;
      })
      .catch((error: unknown) => {
        if (isUniqueViolation(error, 'customer_primary_contact_unique'))
          throw new DomainError('conflict', '客户已有主要联系人');
        if (isUniqueViolation(error, 'customer_email_identity_unique'))
          throw new DomainError('conflict', '联系人邮箱已登记');
        if (isUniqueViolation(error, 'customer_phone_identity_unique'))
          throw new DomainError('conflict', '联系人电话已登记');
        throw error;
      });
  }

  // U3-CRM-3（ADR-0015）：联系人列表/详情只读（additive）——与 customer360 contacts
  // 同表同谓词；sensitive 联系方式门由仓储按 sensitive 参数折叠（同 360 映射）。
  public async listContacts(
    customerId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    sensitive: Readonly<{ email: boolean; phone: boolean }>,
  ): Promise<readonly JsonObject[]> {
    await this.requireScopedSubject(this.db, 'customers', customerId, actor, scopes, anchors);
    return (
      await this.db.query<ContactRow>(
        'SELECT * FROM customer_contacts WHERE tenant_id=$1 AND customer_id=$2 AND deleted_at IS NULL ORDER BY is_primary DESC,created_at',
        [actor.companyId, customerId],
      )
    ).rows.map((r) => ({
      id: r.id,
      customerId: r.customer_id,
      name: r.name,
      title: r.title,
      ...(sensitive.email ? { email: r.normalized_email } : {}),
      ...(sensitive.phone ? { phone: r.normalized_phone } : {}),
      primary: r.is_primary,
      version: r.version,
      createdAt: r.created_at,
    }));
  }
  public async findContact(
    contactId: string,
    customerId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    sensitive: Readonly<{ email: boolean; phone: boolean }>,
  ): Promise<JsonObject | null> {
    const authorized = recordScopeSql(scopes, anchors, actor, 'c', 3, CRM_SCOPE);
    const row = (
      await this.db.query<ContactRow & { customer_id: string }>(
        `SELECT cc.* FROM customer_contacts cc JOIN customers c ON c.id=cc.customer_id AND c.tenant_id=cc.tenant_id WHERE cc.id=$1 AND cc.tenant_id=$2 AND cc.customer_id=$3 AND c.deleted_at IS NULL AND cc.deleted_at IS NULL AND ${authorized.sql}`,
        [contactId, actor.companyId, customerId, ...authorized.values],
      )
    ).rows[0];
    if (!row) return null;
    return {
      id: row.id,
      customerId: row.customer_id,
      name: row.name,
      title: row.title,
      ...(sensitive.email ? { email: row.normalized_email } : {}),
      ...(sensitive.phone ? { phone: row.normalized_phone } : {}),
      primary: row.is_primary,
      version: row.version,
      createdAt: row.created_at,
    };
  }

  // U3-CRM-4（ADR-0015）：客户活动列表/详情只读（additive）——customer360 activities
  // 同表同谓词同排序同投影（ActivityDto：type=activity_type；不含租户/幂等键列）。
  public async listActivities(
    customerId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<readonly ActivityDto[]> {
    await this.requireScopedSubject(this.db, 'customers', customerId, actor, scopes, anchors);
    return (
      await this.db.query<ActivityRow>(
        'SELECT * FROM customer_activities WHERE tenant_id=$1 AND customer_id=$2 ORDER BY occurred_at DESC,id LIMIT 100',
        [actor.companyId, customerId],
      )
    ).rows.map(activityDto);
  }
  public async findActivity(
    activityId: string,
    customerId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<ActivityDto | null> {
    await this.requireScopedSubject(this.db, 'customers', customerId, actor, scopes, anchors);
    const row = (
      await this.db.query<ActivityRow>(
        'SELECT * FROM customer_activities WHERE id=$1 AND tenant_id=$2 AND customer_id=$3 LIMIT 1',
        [activityId, actor.companyId, customerId],
      )
    ).rows[0];
    return row ? activityDto(row) : null;
  }
  public async listLeads(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    pool = false,
  ) {
    const authorized = recordScopeSql(
      scopes,
      anchors,
      actor,
      'l',
      2,
      pool ? CRM_SCOPE_POOL : CRM_SCOPE,
    );
    const predicate = pool ? `(l.status='POOL' AND ${authorized.sql})` : authorized.sql;
    return (
      await this.db.query<LeadRow>(
        `SELECT l.* FROM leads l WHERE l.tenant_id=$1 AND l.deleted_at IS NULL AND ${predicate} ORDER BY l.created_at,l.id LIMIT 100`,
        [actor.companyId, ...authorized.values],
      )
    ).rows.map(lead);
  }

  // U3-CRM-1（ADR-0015）：线索 keyset cursor 分页只读（additive）——排序键
  // (created_at,id) 与 listLeads 一致；pool 过滤同 CRM_SCOPE_POOL 语义。
  // TD-CRM-003：每行附最近一次活动时间（该线索名下活动的最大 occurred_at）。聚合只统计
  // 活动读授权范围内可见客户的活动（与 customer360 / listActivities 的客户可见性同谓词），
  // 且只对本语句按线索 DataScope 筛出的行求值——看不到的线索不产生任何活动时间。
  // 无活动读授权（activity=null）时可见范围谓词为 FALSE，不产生任何活动时间。
  public async listLeadPage(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    filter: LeadPageFilter,
    activity: LeadActivityGrant | null = null,
  ): Promise<LeadPage> {
    const authorized = recordScopeSql(
      scopes,
      anchors,
      actor,
      'l',
      2,
      filter.pool ? CRM_SCOPE_POOL : CRM_SCOPE,
    );
    const values: unknown[] = [actor.companyId, ...authorized.values];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${String(values.length)}`;
    };
    const predicate = filter.pool ? `(l.status='POOL' AND ${authorized.sql})` : authorized.sql;
    const clauses: string[] = [];
    if (filter.status) clauses.push(`l.status=${add(filter.status)}`);
    if (filter.cursor) {
      const parameter = add(filter.cursor);
      clauses.push(
        `(l.created_at,l.id)>(SELECT x.created_at,x.id FROM leads x WHERE x.tenant_id=$1 AND x.id=${parameter}::uuid)`,
      );
    }
    const subject = activity?.leads ?? { scopes, anchors };
    const leadScope = recordScopeSql(
      subject.scopes,
      subject.anchors,
      actor,
      'l',
      values.length + 1,
      CRM_SCOPE,
    );
    values.push(...leadScope.values);
    const scoped = visibleLeadActivities(actor, activity ?? { scopes: [], anchors: [] }, values);
    const limit = Math.min(Math.max(filter.limit, 1), 100);
    values.push(limit + 1);
    const rows = (
      await this.db.query<LeadActivityRow>(
        `SELECT l.*,(SELECT max(a.occurred_at) FROM customer_activities a WHERE a.tenant_id=l.tenant_id AND a.lead_id=l.id AND ${leadScope.sql} AND ${scoped.sql}) AS last_activity_at FROM leads l WHERE l.tenant_id=$1 AND l.deleted_at IS NULL AND ${predicate}${clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : ''} ORDER BY l.created_at,l.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return {
      items: rows.map(leadPageItem),
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }
  // U3-COM-7（ADR-0015）沿用：单行只读（additive；listLeads 同谓词）。
  public async findLead(
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<LeadRow | null> {
    const authorized = recordScopeSql(scopes, anchors, actor, 'l', 2, CRM_SCOPE);
    const row = (
      await this.db.query<LeadRow>(
        `SELECT l.* FROM leads l WHERE l.id=$1 AND l.tenant_id=$2 AND l.deleted_at IS NULL AND ${authorized.sql}`,
        [id, actor.companyId, ...authorized.values],
      )
    ).rows[0];
    return row ?? null;
  }
  public async createLead(
    input: { title: string; source: string; customerId: string | null; pool: boolean },
    actor: Actor,
    correlationId: string,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    return this.db.transaction(async (tx) => {
      if (input.customerId)
        await this.requireScopedSubject(tx, 'customers', input.customerId, actor, scopes, anchors);
      const row = (
        await tx.query<LeadRow>(
          'INSERT INTO leads(tenant_id,customer_id,title,source,status,owner_organization_id,created_by,updated_by) SELECT $1,$2,$3,$4,$5,(SELECT organization_id FROM employees WHERE id=$6 AND company_id=$1),$6,$6 RETURNING *',
          [
            actor.companyId,
            input.customerId,
            input.title,
            input.source,
            input.pool ? 'POOL' : 'NEW',
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'Customer not found');
      await auditEvent(tx, 'lead.created', actor, 'lead', row.id, correlationId, row.version, {
        source: row.source,
        status: row.status,
      });
      return lead(row);
    });
  }

  public async claimLead(
    id: string,
    expectedVersion: number,
    actor: Actor,
    correlationId: string,
    idempotencyKey: string,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    return this.db.transaction(async (tx) => {
      const requestFingerprint = canonicalJson({
        leadId: id,
        expectedVersion,
        claimantId: actor.employeeId,
      });
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        actor.companyId,
        idempotencyKey,
      ]);
      const locked = (await this.requireScopedSubject(
        tx,
        'leads',
        id,
        actor,
        scopes,
        anchors,
        true,
      )) as LeadRow;
      const prior = (
        await tx.query<{
          command_type: string;
          subject_id: string;
          payload: { lead: LeadDto; receiptId?: string };
          request_fingerprint: string;
        }>(
          'SELECT command_type,subject_id,payload,request_fingerprint FROM crm_command_results WHERE tenant_id=$1 AND idempotency_key=$2',
          [actor.companyId, idempotencyKey],
        )
      ).rows[0];
      if (prior) {
        if (
          prior.command_type !== 'LEAD_CLAIM' ||
          prior.subject_id !== id ||
          prior.request_fingerprint !== requestFingerprint
        )
          throw new DomainError('conflict', 'Idempotency-Key was used for a different command');
        return { ...prior.payload.lead, receiptId: prior.payload.receiptId ?? '' };
      }
      if (locked.status !== 'POOL')
        throw new DomainError('conflict', `Illegal lead transition: ${locked.status} -> CLAIMED`);
      assertLeadTransition(locked.status, 'CLAIMED');
      if (locked.version !== expectedVersion)
        throw new DomainError('conflict', 'Lead version is stale');
      const r = required(
        (
          await tx.query<LeadRow>(
            "UPDATE leads SET status='CLAIMED',owner_id=$3,owner_organization_id=(SELECT organization_id FROM employees WHERE id=$3 AND company_id=$2),version=version+1,updated_at=now(),updated_by=$3 WHERE id=$1 AND tenant_id=$2 RETURNING *",
            [id, actor.companyId, actor.employeeId],
          )
        ).rows[0],
        'Lead claim failed',
      );
      await tx.query(
        "INSERT INTO crm_assignments(tenant_id,subject_type,subject_id,assignee_id,organization_id,assigned_by,reason) VALUES($1,'LEAD',$2,$3,$4,$3,'Pool claim')",
        [actor.companyId, id, actor.employeeId, r.owner_organization_id],
      );
      await tx.query(
        "INSERT INTO lead_transitions(tenant_id,lead_id,from_status,to_status,actor_id,reason) VALUES($1,$2,$3,'CLAIMED',$4,'Pool claim')",
        [actor.companyId, id, locked.status, actor.employeeId],
      );
      const handoff = await transferCrmFollowUp(
        tx,
        'LEAD',
        actor.companyId,
        id,
        locked.owner_id,
        actor.employeeId,
      );
      const receiptId = required(
        await auditEvent(tx, 'lead.claimed', actor, 'lead', id, correlationId, r.version, {
          from: locked.status,
          to: 'CLAIMED',
          ...handoff,
        }),
        'Lead claim audit receipt missing',
      );
      const dto = lead(r);
      await tx.query(
        "INSERT INTO crm_command_results(tenant_id,idempotency_key,command_type,subject_id,payload,request_fingerprint) VALUES($1,$2,'LEAD_CLAIM',$3,$4,$5)",
        [actor.companyId, idempotencyKey, id, { lead: dto, receiptId }, requestFingerprint],
      );
      return { ...dto, receiptId };
    });
  }

  public async listConversionCustomers(
    leadId: string,
    query: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<readonly LeadConversionCustomer[]> {
    const leadScope = recordScopeSql(scopes, anchors, actor, 'l', 5, CRM_SCOPE);
    const customerScope = recordScopeSql(
      scopes,
      anchors,
      actor,
      'c',
      5 + leadScope.values.length,
      CRM_SCOPE,
    );
    const normalized = query.trim().toLocaleLowerCase('en-US');
    if (normalized.length < 2)
      throw new DomainError('invalid_request', 'Search must contain at least two characters');
    return (
      await this.db.query<LeadConversionCustomer>(
        'SELECT c.id,c.customer_number AS "customerNumber",c.name ' +
          'FROM leads l JOIN customers c ON c.tenant_id=l.tenant_id AND c.deleted_at IS NULL ' +
          'WHERE l.id=$1 AND l.tenant_id=$2 AND l.deleted_at IS NULL ' +
          "AND l.status IN ('CLAIMED','QUALIFIED') AND l.owner_id=$3 " +
          'AND ' +
          leadScope.sql +
          ' AND ' +
          customerScope.sql +
          " AND c.status IN ('PROSPECT','ACTIVE') " +
          "AND (lower(c.name) LIKE $4 || '%' OR lower(c.customer_number) LIKE $4 || '%' OR c.id::text LIKE $4 || '%') " +
          'ORDER BY lower(c.name),c.id LIMIT 25',
        [
          leadId,
          actor.companyId,
          actor.employeeId,
          normalized,
          ...leadScope.values,
          ...customerScope.values,
        ],
      )
    ).rows;
  }

  public async ownedWebsiteInquiry(
    leadId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<LeadWebsiteInquiry | null> {
    const leadScope = recordScopeSql(scopes, anchors, actor, 'l', 3, CRM_SCOPE);
    const row = (
      await this.db.query<Omit<LeadWebsiteInquiry, 'receivedAt'> & { receivedAt: string | Date }>(
        'SELECT i.external_ref AS "externalRef",i.contact_name AS "contactName",' +
          'i.company_name AS "companyName",i.contact,i.country,i.application,i.project_brief AS "projectBrief",' +
          'i.locale,i.source_page AS "sourcePage",i.received_at AS "receivedAt" ' +
          'FROM leads l JOIN website_lead_ingests i ON i.lead_id=l.id AND i.tenant_id=l.tenant_id ' +
          'WHERE l.id=$1 AND l.tenant_id=$2 AND l.deleted_at IS NULL AND l.owner_id=$3 ' +
          "AND l.status IN ('CLAIMED','QUALIFIED','CONVERTED') AND " +
          leadScope.sql,
        [leadId, actor.companyId, actor.employeeId, ...leadScope.values],
      )
    ).rows[0];
    return row === undefined ? null : { ...row, receivedAt: timestamp(row.receivedAt) };
  }

  public async convertLead(
    id: string,
    input: LeadConversionInput,
    actor: Actor,
    correlationId: string,
    idempotencyKey: string,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<LeadConversionResult> {
    return this.db.transaction(async (tx) => {
      const requestFingerprint = createHash('sha256')
        .update(
          canonicalJson({
            leadId: id,
            customerId: input.customerId,
            expectedVersion: input.expectedVersion,
            opportunityName: input.opportunityName,
            value: input.value,
            currency: input.currency,
            probabilityBasisPoints: input.probabilityBasisPoints,
            expectedCloseDate: input.expectedCloseDate,
            reason: input.reason,
            actorId: actor.employeeId,
          }),
        )
        .digest('hex');
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        actor.companyId,
        idempotencyKey,
      ]);
      const locked = (await this.requireScopedSubject(
        tx,
        'leads',
        id,
        actor,
        scopes,
        anchors,
        true,
      )) as LeadRow;
      const prior = (
        await tx.query<{
          lead_id: string;
          customer_id: string;
          opportunity_id: string;
          source_version: number;
          request_fingerprint: string;
          receipt_id: string;
        }>(
          'SELECT lead_id,customer_id,opportunity_id,source_version,request_fingerprint,receipt_id ' +
            'FROM lead_conversions WHERE tenant_id=$1 AND idempotency_key=$2',
          [actor.companyId, idempotencyKey],
        )
      ).rows[0];
      if (prior) {
        if (prior.lead_id !== id || prior.request_fingerprint !== requestFingerprint)
          throw new DomainError('conflict', 'Idempotency-Key was used for a different command');
        return {
          receiptId: prior.receipt_id,
          leadId: prior.lead_id,
          customerId: prior.customer_id,
          opportunityId: prior.opportunity_id,
          leadVersion: prior.source_version + 1,
          status: 'CONVERTED',
        };
      }
      if (locked.owner_id !== actor.employeeId)
        throw new DomainError('forbidden', 'Only the current lead owner may convert this lead');
      if (locked.status !== 'CLAIMED' && locked.status !== 'QUALIFIED')
        throw new DomainError('conflict', 'Only a claimed lead can be converted');
      if (locked.version !== input.expectedVersion)
        throw new DomainError('conflict', 'Lead version is stale');
      if (locked.customer_id !== null && locked.customer_id !== input.customerId)
        throw new DomainError('conflict', 'Select the customer already linked to this lead');
      const selectedCustomer = (await this.requireScopedSubject(
        tx,
        'customers',
        input.customerId,
        actor,
        scopes,
        anchors,
      )) as CustomerRow;
      if (selectedCustomer.status !== 'PROSPECT' && selectedCustomer.status !== 'ACTIVE')
        throw new DomainError('conflict', 'Customer is not available for lead conversion');
      const priorOpportunity = (
        await tx.query<{ id: string }>(
          'SELECT id FROM opportunities WHERE tenant_id=$1 AND lead_id=$2 AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
          [actor.companyId, id],
        )
      ).rows[0];
      if (priorOpportunity)
        throw new DomainError('conflict', 'An opportunity already references this lead');
      assertLeadTransition(locked.status, 'CONVERTED');
      const employee = (
        await tx.query<{ organization_id: string }>(
          'SELECT organization_id FROM employees WHERE id=$1 AND company_id=$2 AND active AND deleted_at IS NULL',
          [actor.employeeId, actor.companyId],
        )
      ).rows[0];
      if (!employee) throw new DomainError('forbidden', 'Active employee required');
      const created = (
        await tx.query<OpportunityRow>(
          'INSERT INTO opportunities(' +
            'tenant_id,customer_id,lead_id,name,owner_id,owner_organization_id,value,currency,' +
            'probability_basis_points,expected_close_date,created_by,updated_by' +
            ') VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$5,$5) RETURNING *',
          [
            actor.companyId,
            selectedCustomer.id,
            id,
            input.opportunityName,
            actor.employeeId,
            employee.organization_id,
            input.value,
            input.currency,
            input.probabilityBasisPoints,
            input.expectedCloseDate,
          ],
        )
      ).rows[0];
      if (!created) throw new DomainError('conflict', 'Opportunity could not be created');
      const updated = required(
        (
          await tx.query<LeadRow>(
            "UPDATE leads SET customer_id=$3,status='CONVERTED',version=version+1," +
              'updated_at=now(),updated_by=$4 ' +
              "WHERE id=$1 AND tenant_id=$2 AND version=$5 AND status IN ('CLAIMED','QUALIFIED') " +
              'AND owner_id=$4 RETURNING *',
            [id, actor.companyId, selectedCustomer.id, actor.employeeId, input.expectedVersion],
          )
        ).rows[0],
        'Lead changed during conversion',
      );
      await tx.query(
        'INSERT INTO lead_transitions(tenant_id,lead_id,from_status,to_status,actor_id,reason) ' +
          "VALUES($1,$2,$3,'CONVERTED',$4,$5)",
        [actor.companyId, id, locked.status, actor.employeeId, input.reason],
      );
      const receiptId = required(
        await auditEvent(tx, 'lead.converted', actor, 'lead', id, correlationId, updated.version, {
          customerId: selectedCustomer.id,
          opportunityId: created.id,
        }),
        'Lead conversion audit receipt missing',
      );
      await auditEvent(
        tx,
        'opportunity.created',
        actor,
        'opportunity',
        created.id,
        correlationId,
        created.version,
        { leadId: id, customerId: selectedCustomer.id },
      );
      await tx.query(
        'INSERT INTO lead_conversions(' +
          'tenant_id,lead_id,customer_id,opportunity_id,actor_id,source_version,' +
          'idempotency_key,request_fingerprint,reason,receipt_id' +
          ') VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [
          actor.companyId,
          id,
          selectedCustomer.id,
          created.id,
          actor.employeeId,
          input.expectedVersion,
          idempotencyKey,
          requestFingerprint,
          input.reason,
          receiptId,
        ],
      );
      return {
        receiptId,
        leadId: id,
        customerId: selectedCustomer.id,
        opportunityId: created.id,
        leadVersion: updated.version,
        status: 'CONVERTED',
      } satisfies LeadConversionResult;
    });
  }

  public async transitionLead(
    id: string,
    to: LeadDto['status'],
    expectedVersion: number,
    reason: string,
    actor: Actor,
    correlationId: string,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    requiredFrom?: LeadDto['status'],
  ) {
    if (to === 'CONVERTED')
      throw new DomainError('conflict', 'Lead conversion requires the atomic conversion command');
    return this.db.transaction(async (tx) => {
      const locked = (await this.requireScopedSubject(
        tx,
        'leads',
        id,
        actor,
        scopes,
        anchors,
      )) as LeadRow;
      if (requiredFrom !== undefined && locked.status !== requiredFrom)
        throw new DomainError('conflict', `Lead must be ${requiredFrom} for this transition`);
      assertLeadTransition(locked.status, to);
      if (locked.version !== expectedVersion)
        throw new DomainError('conflict', 'Lead version is stale');
      const clearOwner = to === 'POOL';
      if (clearOwner)
        await tx.query(
          "UPDATE crm_assignments SET ended_at=now(),version=version+1 WHERE tenant_id=$1 AND subject_type='LEAD' AND subject_id=$2 AND ended_at IS NULL",
          [actor.companyId, id],
        );
      const row = required(
        (
          await tx.query<LeadRow>(
            'UPDATE leads SET status=$3,owner_id=CASE WHEN $4 THEN NULL ELSE owner_id END,owner_organization_id=CASE WHEN $4 THEN NULL ELSE owner_organization_id END,version=version+1,updated_at=now(),updated_by=$5 WHERE id=$1 AND tenant_id=$2 RETURNING *',
            [id, actor.companyId, to, clearOwner, actor.employeeId],
          )
        ).rows[0],
        'Lead update failed',
      );
      await tx.query(
        'INSERT INTO lead_transitions(tenant_id,lead_id,from_status,to_status,actor_id,reason) VALUES($1,$2,$3,$4,$5,$6)',
        [actor.companyId, id, locked.status, to, actor.employeeId, reason],
      );
      const handoff = clearOwner
        ? await transferCrmFollowUp(tx, 'LEAD', actor.companyId, id, locked.owner_id, null)
        : {};
      await auditEvent(
        tx,
        'lead.lifecycle-changed',
        actor,
        'lead',
        id,
        correlationId,
        row.version,
        { from: locked.status, to, reason, ...handoff },
      );
      return lead(row);
    });
  }
  public async assign(
    subjectType: 'CUSTOMER' | 'LEAD',
    subjectId: string,
    assigneeId: string,
    expectedVersion: number,
    reason: string,
    actor: Actor,
    correlationId: string,
    reassignment: boolean,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    assertSeparationOfDuties(actor.employeeId, assigneeId, reassignment);
    return this.db.transaction(async (tx) => {
      const table = subjectType === 'CUSTOMER' ? 'customers' : 'leads';
      const locked = await this.requireScopedSubject(tx, table, subjectId, actor, scopes, anchors);
      if (locked.version !== expectedVersion)
        throw new DomainError('conflict', 'Subject version is stale');
      const assignee = (
        await tx.query<{ organization_id: string }>(
          'SELECT organization_id FROM employees WHERE id=$1 AND company_id=$2 AND active',
          [assigneeId, actor.companyId],
        )
      ).rows[0];
      if (!assignee) throw new DomainError('not_found', 'Assignee not found');
      const active = (
        await tx.query<{ id: string }>(
          'SELECT id FROM crm_assignments WHERE tenant_id=$1 AND subject_type=$2 AND subject_id=$3 AND ended_at IS NULL FOR UPDATE',
          [actor.companyId, subjectType, subjectId],
        )
      ).rows[0];
      if (reassignment !== Boolean(active))
        throw new DomainError(
          'conflict',
          reassignment ? 'No active assignment to reassign' : 'Subject is already assigned',
        );
      if (active)
        await tx.query(
          'UPDATE crm_assignments SET ended_at=now(),version=version+1 WHERE id=$1 AND tenant_id=$2',
          [active.id, actor.companyId],
        );
      await tx.query(
        'INSERT INTO crm_assignments(tenant_id,subject_type,subject_id,assignee_id,organization_id,assigned_by,reason) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [
          actor.companyId,
          subjectType,
          subjectId,
          assigneeId,
          assignee.organization_id,
          actor.employeeId,
          reason,
        ],
      );
      if (subjectType === 'CUSTOMER') {
        await tx.query(
          'UPDATE customer_ownership_history SET ended_at=now() WHERE tenant_id=$1 AND customer_id=$2 AND ended_at IS NULL',
          [actor.companyId, subjectId],
        );
        await tx.query(
          'INSERT INTO customer_ownership_history(tenant_id,customer_id,owner_id,organization_id,assigned_by,reason) VALUES($1,$2,$3,$4,$5,$6)',
          [
            actor.companyId,
            subjectId,
            assigneeId,
            assignee.organization_id,
            actor.employeeId,
            reason,
          ],
        );
      }
      const poolAssignment = subjectType === 'LEAD' && (locked as LeadRow).status === 'POOL';
      if (poolAssignment) {
        assertLeadTransition((locked as LeadRow).status, 'CLAIMED');
        await tx.query(
          "INSERT INTO lead_transitions(tenant_id,lead_id,from_status,to_status,actor_id,reason) VALUES($1,$2,'POOL','CLAIMED',$3,$4)",
          [actor.companyId, subjectId, actor.employeeId, reason],
        );
      }
      const updated = required(
        (
          await tx.query<CustomerRow | LeadRow>(
            `UPDATE ${table} SET owner_id=$3,owner_organization_id=$4${poolAssignment ? ",status='CLAIMED'" : ''},version=version+1,updated_at=now(),updated_by=$5 WHERE id=$1 AND tenant_id=$2 RETURNING *`,
            [subjectId, actor.companyId, assigneeId, assignee.organization_id, actor.employeeId],
          )
        ).rows[0],
        'Assignment update failed',
      );
      const handoff = await transferCrmFollowUp(
        tx,
        subjectType,
        actor.companyId,
        subjectId,
        locked.owner_id,
        assigneeId,
      );
      await auditEvent(
        tx,
        reassignment ? 'crm.reassigned' : 'crm.assigned',
        actor,
        subjectType.toLowerCase(),
        subjectId,
        correlationId,
        updated.version,
        {
          assigneeId,
          reason,
          ...handoff,
          ...(poolAssignment ? { from: 'POOL', to: 'CLAIMED' } : {}),
        },
      );
      return subjectType === 'CUSTOMER'
        ? customer(updated as CustomerRow)
        : lead(updated as LeadRow);
    });
  }

  public async createActivity(
    customerId: string,
    input: {
      leadId: string | null;
      type: string;
      occurredAt: string;
      summary: string;
      details: JsonObject;
    },
    actor: Actor,
    correlationId: string,
    idempotencyKey: string,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        actor.companyId,
        idempotencyKey,
      ]);
      const prior = (
        await tx.query<ActivityRow>(
          'SELECT * FROM customer_activities WHERE tenant_id=$1 AND idempotency_key=$2',
          [actor.companyId, idempotencyKey],
        )
      ).rows[0];
      if (prior) {
        await this.requireScopedSubject(tx, 'customers', customerId, actor, scopes, anchors);
        const requested = canonicalJson({
          customerId,
          leadId: input.leadId,
          type: input.type,
          occurredAt: new Date(input.occurredAt).toISOString(),
          summary: input.summary,
          details: input.details,
        });
        const existing = canonicalJson({
          customerId: prior.customer_id,
          leadId: prior.lead_id,
          type: prior.activity_type,
          occurredAt: new Date(prior.occurred_at).toISOString(),
          summary: prior.summary,
          details: prior.details,
        });
        if (requested !== existing)
          throw new DomainError('conflict', 'Idempotency-Key was used for a different activity');
        return {
          id: prior.id,
          customerId: prior.customer_id,
          leadId: prior.lead_id,
          type: prior.activity_type,
          occurredAt: prior.occurred_at,
          actorId: prior.actor_id,
          summary: prior.summary,
          details: prior.details,
        } satisfies ActivityDto;
      }
      if (input.leadId !== null) {
        // Acquire the lead FK lock before the customer lock, as lead conversion does.
        await tx.query(
          'SELECT id FROM leads WHERE id=$1 AND customer_id=$2 AND tenant_id=$3 FOR KEY SHARE',
          [input.leadId, customerId, actor.companyId],
        );
      }
      await this.requireScopedSubject(tx, 'customers', customerId, actor, scopes, anchors);
      const row = (
        await tx.query<ActivityRow>(
          'INSERT INTO customer_activities(tenant_id,customer_id,lead_id,activity_type,occurred_at,actor_id,summary,details,idempotency_key) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE EXISTS(SELECT 1 FROM customers WHERE id=$2 AND tenant_id=$1 AND deleted_at IS NULL) AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM leads WHERE id=$3 AND customer_id=$2 AND tenant_id=$1)) RETURNING *',
          [
            actor.companyId,
            customerId,
            input.leadId,
            input.type,
            input.occurredAt,
            actor.employeeId,
            input.summary,
            input.details,
            idempotencyKey,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'Customer or related lead not found');
      await auditEvent(
        tx,
        'customer.activity-created',
        actor,
        'customer',
        customerId,
        correlationId,
        1,
        { activityId: row.id, type: row.activity_type },
        { type: 'customer-activity', id: row.id, version: 1 },
      );
      return {
        id: row.id,
        customerId: row.customer_id,
        leadId: row.lead_id,
        type: row.activity_type,
        occurredAt: row.occurred_at,
        actorId: row.actor_id,
        summary: row.summary,
        details: row.details,
      } satisfies ActivityDto;
    });
  }
  public async listLeadActivities(
    leadId: string,
    actor: Actor,
    lead: CrmGrant,
    activity: CrmGrant,
  ) {
    const values: unknown[] = [actor.companyId, leadId];
    const scope = recordScopeSql(
      lead.scopes,
      lead.anchors,
      actor,
      'l',
      values.length + 1,
      CRM_SCOPE,
    );
    values.push(...scope.values);
    const scoped = visibleLeadActivities(actor, activity, values);
    const rows = (
      await this.db.query<ActivityRow | { id: null }>(
        `SELECT a.* FROM leads l
         LEFT JOIN customer_activities a ON a.tenant_id=l.tenant_id AND a.lead_id=l.id AND ${scoped.sql}
         WHERE l.tenant_id=$1 AND l.id=$2 AND l.deleted_at IS NULL AND ${scope.sql}
         ORDER BY a.occurred_at DESC,a.id LIMIT 100`,
        values,
      )
    ).rows;
    if (rows.length === 0) throw new DomainError('not_found', 'Lead not found');
    return rows.filter((row): row is ActivityRow => row.id !== null).map(activityDto);
  }

  public async createLeadActivity(
    leadId: string,
    input: ActivityInput,
    actor: Actor,
    correlationId: string,
    idempotencyKey: string,
    lead: CrmGrant,
    activity: CrmGrant,
  ) {
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        actor.companyId,
        idempotencyKey,
      ]);
      // Match lead conversion's lead-then-customer lock order. Non-key locks
      // keep foreign-key checks for concurrent customer activities compatible.
      const locked = (await this.requireScopedSubject(
        tx,
        'leads',
        leadId,
        actor,
        lead.scopes,
        lead.anchors,
        false,
        'no-key-update',
      )) as LeadRow;
      await this.requireScopedSubject(
        tx,
        'leads',
        leadId,
        actor,
        activity.scopes,
        activity.anchors,
        false,
        'no-key-update',
      );
      const customerId = locked.customer_id;
      const prior = (
        await tx.query<ActivityRow>(
          'SELECT * FROM customer_activities WHERE tenant_id=$1 AND idempotency_key=$2',
          [actor.companyId, idempotencyKey],
        )
      ).rows[0];
      // A replay of a lead-only activity still authorizes against the recorded subject.
      if (customerId && prior?.customer_id !== null)
        await this.requireScopedSubject(
          tx,
          'customers',
          customerId,
          actor,
          activity.scopes,
          activity.anchors,
          false,
          'no-key-update',
        );
      if (prior) {
        if (
          (prior.customer_id !== null && prior.customer_id !== customerId) ||
          prior.lead_id !== leadId ||
          prior.activity_type !== input.type ||
          prior.summary !== input.summary ||
          new Date(prior.occurred_at).toISOString() !== new Date(input.occurredAt).toISOString() ||
          canonicalJson(prior.details) !== canonicalJson(input.details)
        )
          throw new DomainError('conflict', 'Idempotency-Key was used for a different activity');
        return activityDto(prior);
      }
      const row = required(
        (
          await tx.query<ActivityRow>(
            'INSERT INTO customer_activities(tenant_id,lead_id,customer_id,activity_type,occurred_at,actor_id,summary,details,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
            [
              actor.companyId,
              leadId,
              customerId,
              input.type,
              input.occurredAt,
              actor.employeeId,
              input.summary,
              input.details,
              idempotencyKey,
            ],
          )
        ).rows[0],
        'Lead activity could not be created',
      );
      await auditEvent(
        tx,
        'lead.activity-created',
        actor,
        'lead',
        leadId,
        correlationId,
        1,
        {
          activityId: row.id,
          type: row.activity_type,
        },
        { type: 'customer-activity', id: row.id, version: 1 },
      );
      return activityDto(row);
    });
  }
  public async customer360(
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    sensitive: Readonly<{ email: boolean; phone: boolean }>,
    sections: Readonly<{
      ownership?: Readonly<{ scopes: readonly DataScope[]; anchors: readonly ScopeAnchor[] }>;
      leads?: Readonly<{ scopes: readonly DataScope[]; anchors: readonly ScopeAnchor[] }>;
      opportunities?: Readonly<{ scopes: readonly DataScope[]; anchors: readonly ScopeAnchor[] }>;
      activities?: Readonly<{ scopes: readonly DataScope[]; anchors: readonly ScopeAnchor[] }>;
    }> = {},
  ): Promise<Customer360Dto | null> {
    const c = await this.findCustomer(id, actor, scopes, anchors);
    if (!c) return null;
    const ownershipVisible = sections.ownership
      ? await this.findCustomer(id, actor, sections.ownership.scopes, sections.ownership.anchors)
      : null;
    const activityVisible = sections.activities
      ? await this.findCustomer(id, actor, sections.activities.scopes, sections.activities.anchors)
      : null;
    const leadScope = sections.leads
      ? recordScopeSql(sections.leads.scopes, sections.leads.anchors, actor, 'l', 3, CRM_SCOPE)
      : null;
    const opportunityScope = sections.opportunities
      ? recordScopeSql(
          sections.opportunities.scopes,
          sections.opportunities.anchors,
          actor,
          'op',
          3,
          CRM_SCOPE,
        )
      : null;
    const [contacts, ownership, leads, opportunities, activities] = await Promise.all([
      this.db.query<ContactRow>(
        'SELECT * FROM customer_contacts WHERE tenant_id=$1 AND customer_id=$2 AND deleted_at IS NULL ORDER BY is_primary DESC,created_at',
        [actor.companyId, id],
      ),
      ownershipVisible
        ? this.db.query<OwnershipRow>(
            'SELECT * FROM customer_ownership_history WHERE tenant_id=$1 AND customer_id=$2 ORDER BY started_at DESC',
            [actor.companyId, id],
          )
        : Promise.resolve({ rows: [] as OwnershipRow[] }),
      leadScope
        ? this.db.query<LeadRow>(
            `SELECT l.* FROM leads l WHERE l.tenant_id=$1 AND l.customer_id=$2 AND l.deleted_at IS NULL AND ${leadScope.sql} ORDER BY l.created_at DESC`,
            [actor.companyId, id, ...leadScope.values],
          )
        : Promise.resolve({ rows: [] as LeadRow[] }),
      opportunityScope
        ? this.db.query<OpportunityRow>(
            `SELECT op.* FROM opportunities op WHERE op.tenant_id=$1 AND op.customer_id=$2 AND op.deleted_at IS NULL AND ${opportunityScope.sql} ORDER BY op.updated_at DESC,op.id`,
            [actor.companyId, id, ...opportunityScope.values],
          )
        : Promise.resolve({ rows: [] as OpportunityRow[] }),
      activityVisible
        ? this.db.query<ActivityRow>(
            'SELECT * FROM customer_activities WHERE tenant_id=$1 AND customer_id=$2 ORDER BY occurred_at DESC,id LIMIT 100',
            [actor.companyId, id],
          )
        : Promise.resolve({ rows: [] as ActivityRow[] }),
    ]);
    return {
      customer: c,
      contacts: contacts.rows.map((r) => ({
        id: r.id,
        customerId: r.customer_id,
        name: r.name,
        title: r.title,
        ...(sensitive.email ? { email: r.normalized_email } : {}),
        ...(sensitive.phone ? { phone: r.normalized_phone } : {}),
        primary: r.is_primary,
        version: r.version,
        createdAt: r.created_at,
      })),
      ownership: ownership.rows.map((r) => ({
        id: r.id,
        customerId: r.customer_id,
        ownerId: r.owner_id,
        organizationId: r.organization_id,
        assignedBy: r.assigned_by,
        reason: r.reason,
        startedAt: r.started_at,
        endedAt: r.ended_at,
      })),
      leads: leads.rows.map(lead),
      opportunities: opportunities.rows.map(opportunity),
      activities: activities.rows.map(
        (r) =>
          ({
            id: r.id,
            customerId: r.customer_id,
            leadId: r.lead_id,
            type: r.activity_type,
            occurredAt: r.occurred_at,
            actorId: r.actor_id,
            summary: r.summary,
            details: r.details,
          }) satisfies ActivityDto,
      ),
      unavailableSections: ['orders', 'finance'],
    };
  }
}
