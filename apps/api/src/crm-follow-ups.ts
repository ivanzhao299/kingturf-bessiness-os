import { randomUUID } from 'node:crypto';
import type { Database, SqlClient } from '@kingturf/database';
import { DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { DataScope } from '@kingturf/types';
import { writeCrmAuditEvent } from './audit-outbox.ts';
import { recordScopeSql, type RecordScopeOptions } from './scope-sql.ts';

export type FollowUpSubject = 'LEAD' | 'CUSTOMER';

type Grant = Readonly<{ scopes: readonly DataScope[]; anchors: readonly ScopeAnchor[] }>;
export type FollowUpAccess = Readonly<{ subject: Grant; action: Grant; supervisor?: Grant }>;

type FollowUpRow = Readonly<{
  id: string;
  lead_id: string | null;
  customer_id: string | null;
  owner_id: string | null;
  summary: string;
  due_date: string;
  version: number;
  activity_id: string | null;
  subject_name?: string;
}>;

type FollowUpCommand =
  | Readonly<{
      action: 'schedule';
      id: string | null;
      summary: string;
      dueOn: string;
      expectedVersion: number;
    }>
  | Readonly<{ action: 'complete'; id: string; expectedVersion: number }>;

const CRM_SCOPE: RecordScopeOptions = { companyShortCircuit: true, anchorGuard: 'typed' };
const businessDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

const isLead = (kind: FollowUpSubject) => kind === 'LEAD';

function followUp(row: FollowUpRow, today: string) {
  return {
    id: row.id,
    subjectId: row.lead_id ?? row.customer_id,
    subjectType: row.lead_id ? 'LEAD' : 'CUSTOMER',
    ...('subject_name' in row ? { subjectName: row.subject_name } : {}),
    ownerId: row.owner_id,
    summary: row.summary,
    dueOn: row.due_date,
    dueBucket: row.due_date < today ? 'OVERDUE' : row.due_date === today ? 'TODAY' : 'UPCOMING',
    version: row.version,
    activityId: row.activity_id,
  };
}

function subjectScopes(actor: Actor, access: FollowUpAccess, values: unknown[]) {
  const scope = recordScopeSql(
    access.subject.scopes,
    access.subject.anchors,
    actor,
    's',
    values.length + 1,
    CRM_SCOPE,
  );
  values.push(...scope.values);
  const scoped = recordScopeSql(
    access.action.scopes,
    access.action.anchors,
    actor,
    's',
    values.length + 1,
    CRM_SCOPE,
  );
  values.push(...scoped.values);
  const offset = values.push(actor.employeeId);
  const secured = recordScopeSql(
    access.supervisor?.scopes ?? [],
    access.supervisor?.anchors ?? [],
    actor,
    's',
    values.length + 1,
    CRM_SCOPE,
  );
  values.push(...secured.values);
  return {
    sql: `(${scope.sql} AND ${scoped.sql} AND (s.owner_id=$${String(offset)} OR ${secured.sql}))`,
  };
}

async function requireSubject(
  tx: SqlClient,
  kind: FollowUpSubject,
  id: string,
  actor: Actor,
  access: FollowUpAccess,
) {
  const table = isLead(kind) ? 'leads' : 'customers';
  const values: unknown[] = [actor.companyId, id];
  const scope = subjectScopes(actor, access, values);
  const found = (
    await tx.query<{ owner_id: string | null }>(
      `SELECT s.owner_id FROM ${table} s WHERE s.tenant_id=$1 AND s.id=$2 AND s.deleted_at IS NULL AND ${scope.sql} FOR UPDATE`,
      values,
    )
  ).rows[0];
  if (!found) throw new DomainError('not_found', 'CRM subject not found');
  return found;
}

async function getOpen(tx: SqlClient, kind: FollowUpSubject, tenant: string, subjectId: string) {
  return (
    await tx.query<FollowUpRow>(
      'SELECT q.*,q.due_on::text AS due_date FROM crm_follow_ups q WHERE q.tenant_id=$1 AND CASE WHEN $2 THEN q.lead_id ELSE q.customer_id END=$3 AND q.completed_at IS NULL',
      [tenant, isLead(kind), subjectId],
    )
  ).rows[0];
}

export async function transferCrmFollowUp(
  tx: SqlClient,
  kind: FollowUpSubject,
  tenant: string,
  subjectId: string,
  priorOwner: string | null,
  nextOwner: string | null,
) {
  const row = (
    await tx.query<FollowUpRow>(
      'UPDATE crm_follow_ups q SET owner_id=$4,version=version+1 WHERE q.tenant_id=$1 AND CASE WHEN $2 THEN q.lead_id ELSE q.customer_id END=$3 AND q.completed_at IS NULL AND q.owner_id IS DISTINCT FROM $4 RETURNING q.*,q.due_on::text AS due_date',
      [tenant, isLead(kind), subjectId, nextOwner],
    )
  ).rows[0];
  return row
    ? {
        followUp: { id: row.id, summary: row.summary, dueOn: row.due_date, priorOwner, nextOwner },
      }
    : {};
}

async function schedule(
  tx: SqlClient,
  kind: FollowUpSubject,
  subjectId: string,
  ownerId: string | null,
  actor: Actor,
  command: Extract<FollowUpCommand, { action: 'schedule' }>,
  correlationId: string,
) {
  if (!ownerId) throw new DomainError('conflict', '请先为记录分配负责人');
  const open = await getOpen(tx, kind, actor.companyId, subjectId);
  if ((open?.id ?? null) !== command.id || (open?.version ?? 0) !== command.expectedVersion)
    throw new DomainError('conflict', '待办已变更，请刷新后再操作');
  const rows = open
    ? await tx.query<FollowUpRow>(
        'UPDATE crm_follow_ups SET summary=$2,due_on=$3,version=version+1 WHERE id=$1 AND tenant_id=$4 RETURNING *,due_on::text AS due_date',
        [open.id, command.summary, command.dueOn, actor.companyId],
      )
    : await tx.query<FollowUpRow>(
        'INSERT INTO crm_follow_ups(tenant_id,lead_id,customer_id,owner_id,summary,due_on) VALUES($1,$2,$3,$4,$5,$6) RETURNING *,due_on::text AS due_date',
        [
          actor.companyId,
          isLead(kind) ? subjectId : null,
          isLead(kind) ? null : subjectId,
          ownerId,
          command.summary,
          command.dueOn,
        ],
      );
  const row = rows.rows[0];
  if (!row) throw new DomainError('conflict', '待办保存失败');
  await writeCrmAuditEvent(
    tx,
    open ? 'crm.follow-up-rescheduled' : 'crm.follow-up-scheduled',
    actor,
    kind.toLowerCase(),
    subjectId,
    correlationId,
    row.version,
    { followUpId: row.id, ownerId, dueOn: row.due_date },
    { type: 'crm-follow-up', id: row.id, version: row.version },
  );
  return row;
}

async function complete(
  tx: SqlClient,
  kind: FollowUpSubject,
  subjectId: string,
  ownerId: string | null,
  actor: Actor,
  command: Extract<FollowUpCommand, { action: 'complete' }>,
  correlationId: string,
) {
  if (!ownerId) throw new DomainError('conflict', '请先为记录分配负责人');
  const row = (
    await tx.query<FollowUpRow>(
      'SELECT *,due_on::text AS due_date FROM crm_follow_ups WHERE tenant_id=$1 AND id=$2 AND CASE WHEN $3 THEN lead_id ELSE customer_id END=$4',
      [actor.companyId, command.id, isLead(kind), subjectId],
    )
  ).rows[0];
  if (!row) throw new DomainError('not_found', '待办不存在');
  if (row.activity_id && row.version === command.expectedVersion + 1) return row;
  if (row.activity_id || row.version !== command.expectedVersion)
    throw new DomainError('conflict', '待办已变更，请刷新后再操作');
  const activity = (
    await tx.query<{ id: string }>(
      "INSERT INTO customer_activities(tenant_id,lead_id,customer_id,activity_type,occurred_at,actor_id,summary,details,idempotency_key) VALUES($1,$2,$3,'FOLLOW_UP_COMPLETED',now(),$4,$5,$6,$7) RETURNING id",
      [
        actor.companyId,
        row.lead_id,
        row.customer_id,
        actor.employeeId,
        row.summary,
        { followUpId: row.id, dueOn: row.due_date },
        randomUUID(),
      ],
    )
  ).rows[0];
  if (!activity) throw new DomainError('conflict', '完成活动保存失败');
  const updated = (
    await tx.query<FollowUpRow>(
      'UPDATE crm_follow_ups SET completed_at=now(),activity_id=$2,version=version+1 WHERE id=$1 AND tenant_id=$3 RETURNING *,due_on::text AS due_date',
      [row.id, activity.id, actor.companyId],
    )
  ).rows[0];
  if (!updated) throw new DomainError('conflict', '待办完成失败');
  await writeCrmAuditEvent(
    tx,
    'crm.follow-up-completed',
    actor,
    kind.toLowerCase(),
    subjectId,
    correlationId,
    updated.version,
    { followUpId: row.id, activityId: activity.id },
    { type: 'crm-follow-up', id: row.id, version: updated.version },
  );
  return updated;
}

export class PostgresCrmFollowUps {
  public constructor(private readonly db: SqlClient & Pick<Database, 'transaction'>) {}

  public async get(kind: FollowUpSubject, id: string, actor: Actor, access: FollowUpAccess) {
    return this.db.transaction(async (tx) => {
      await requireSubject(tx, kind, id, actor, access);
      const row = await getOpen(tx, kind, actor.companyId, id);
      return row ? followUp(row, businessDay.format()) : null;
    });
  }

  public async list(kind: FollowUpSubject, actor: Actor, access: FollowUpAccess, mine: boolean) {
    const table = isLead(kind) ? 'leads' : 'customers';
    const today = businessDay.format();
    const values: unknown[] = [
      actor.companyId,
      isLead(kind),
      mine ? actor.employeeId : null,
      today,
    ];
    const scope = subjectScopes(actor, access, values);
    const rows = (
      await this.db.query<FollowUpRow & { bucket_position: string }>(
        `WITH ranked AS (
         SELECT q.*,q.due_on::text AS due_date,${kind === 'LEAD' ? 's.title' : 's.name'} AS subject_name,
           row_number() OVER (
          PARTITION BY CASE WHEN q.due_on < $4::date THEN 0 WHEN q.due_on = $4::date THEN 1 ELSE 2 END
          ORDER BY q.due_on,q.id
           ) AS bucket_position
         FROM crm_follow_ups q JOIN ${table} s
           ON s.tenant_id=q.tenant_id AND s.id=CASE WHEN $2 THEN q.lead_id ELSE q.customer_id END
         WHERE q.tenant_id=$1 AND q.completed_at IS NULL AND q.owner_id IS NOT NULL
           AND ($3::uuid IS NULL OR q.owner_id=$3) AND s.deleted_at IS NULL AND ${scope.sql}
       )
       SELECT * FROM ranked WHERE bucket_position <= 101 ORDER BY due_on,id`,
        values,
      )
    ).rows;
    return {
      items: rows
        .filter((row) => Number(row.bucket_position) <= 100)
        .map((row) => followUp(row, today)),
      hasMore: rows.some((row) => Number(row.bucket_position) === 101),
    };
  }

  public write(
    kind: FollowUpSubject,
    id: string,
    actor: Actor,
    access: FollowUpAccess,
    command: FollowUpCommand,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const { owner_id: ownerId } = await requireSubject(tx, kind, id, actor, access);
      const mutate =
        command.action === 'schedule'
          ? schedule(tx, kind, id, ownerId, actor, command, correlationId)
          : complete(tx, kind, id, ownerId, actor, command, correlationId);
      return followUp(await mutate, businessDay.format());
    });
  }
}
