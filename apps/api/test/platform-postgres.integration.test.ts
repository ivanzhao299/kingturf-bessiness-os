import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '@kingturf/database';
import {
  EmployeeObjectInstanceResolver,
  PostgresRegistryObjectAccessAuthorizer,
} from '../src/foundation-object-access.js';
import { PostgresEmployeeRepository } from '../src/repositories.js';
import {
  PostgresAuditRepository,
  PostgresMasterDataRepository,
  PostgresNumberRepository,
  PostgresRuleRepository,
  PostgresWorkflowRepository,
} from '../src/platform-repositories.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; PostgreSQL integration tests may not be skipped');
const schema = `platform_${randomUUID().replaceAll('-', '')}`;
let admin: Database, db: Database;
const company = randomUUID(),
  otherCompany = randomUUID(),
  region = randomUUID(),
  department = randomUUID(),
  organization = randomUUID(),
  otherOrganization = randomUUID();
const requester = randomUUID(),
  approver = randomUUID(),
  outsider = randomUUID();
const auditFixture = {
  siblingTeam: randomUUID(),
  siblingDepartment: randomUUID(),
  siblingDepartmentTeam: randomUUID(),
  siblingRegion: randomUUID(),
  siblingRegionDepartment: randomUUID(),
  siblingRegionTeam: randomUUID(),
  inactiveTeam: randomUUID(),
  inactiveDepartment: randomUUID(),
  inactiveRegion: randomUUID(),
  deletedTeam: randomUUID(),
  deletedDepartment: randomUUID(),
  deletedRegion: randomUUID(),
  foreignDepartment: randomUUID(),
  foreignRegion: randomUUID(),
  siblingTeamActor: randomUUID(),
  siblingDepartmentActor: randomUUID(),
  siblingRegionActor: randomUUID(),
} as const;
const actor = { companyId: company, employeeId: requester };
const approverActor = { companyId: company, employeeId: approver };
const spec = {
  states: ['PENDING', 'APPROVED'],
  initialState: 'PENDING',
  terminalStates: ['APPROVED'],
  transitions: [{ from: 'PENDING', to: 'APPROVED', decision: 'approve' }],
  steps: [
    {
      key: 'review',
      order: 1,
      eligibleRoles: [],
      eligibleActors: [approver],
      quorum: 1,
      separateFromRequester: true,
    },
  ],
} as const;

describe('JTF-P0-E07..E11 PostgreSQL scenarios', () => {
  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    db = new Database(scoped.toString());
    await migrate(db);
    await db.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'PLATFORM','Platform','COMPANY'),($2,'OTHER','Other','COMPANY')",
      [company, otherCompany],
    );
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$4,NULL,'REGION','Region','REGION'),($2,$4,$1,'DEPARTMENT','Department','DEPARTMENT'),($3,$4,$2,'TEAM','Team','TEAM'),($5,$6,NULL,'OTHER-TEAM','Other team','TEAM')",
      [region, department, organization, company, otherOrganization, otherCompany],
    );
    await db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$4,$5,'REQ','Requester','req@example.test'),($2,$4,$5,'APR','Approver','apr@example.test'),($3,$6,$7,'OUT','Outsider','out@example.test')",
      [requester, approver, outsider, company, organization, otherCompany, otherOrganization],
    );
  });
  afterAll(async () => {
    await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.close();
  });

  it('returns each scoped audit event once across tied timestamps and rejects a missing anchor', async () => {
    const action = 'governance.query.acceptance';
    await db.query(
      `INSERT INTO audit_events(id,action,outcome,actor_id,organization_id,correlation_id,occurred_at,metadata)
      SELECT md5('fixture-'||i)::uuid,$1,'SUCCESS',$2,$3,gen_random_uuid(),timestamptz '2026-11-01 09:00:00Z' + ((i%17)*interval '1 microsecond'),'{}'
      FROM generate_series(1,113) i`,
      [action, requester, company],
    );
    const expected = await db.query<{ id: string }>(
      'SELECT id FROM audit_events WHERE organization_id=$1 AND action=$2 ORDER BY occurred_at DESC,id DESC',
      [company, action],
    );
    const repo = new PostgresAuditRepository(db);
    const list = (cursor?: string) =>
      repo.list(
        company,
        { action, limit: 50, ...(cursor ? { cursor } : {}) },
        ['COMPANY'],
        requester,
        [],
      );
    const a = await list();
    const b = await list(a.nextCursor ?? undefined);
    const c = await list(b.nextCursor ?? undefined);
    expect(c.nextCursor).toBeNull();
    expect([...a.items, ...b.items, ...c.items].map((row) => row.id)).toEqual(
      expected.rows.map((row) => row.id),
    );
    await expect(list(randomUUID())).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('versions, reads by effective time, logically deletes entries, and audits atomically', async () => {
    const repo = new PostgresMasterDataRepository(db),
      firstEffective = '2025-01-01T00:00:00.000Z',
      secondEffective = '2026-01-01T00:00:00.000Z';
    const category = (await repo.createCategory(
      {
        code: 'COLOR',
        name: 'Color',
        description: null,
        effectiveFrom: firstEffective,
        effectiveTo: null,
      },
      actor,
      randomUUID(),
    )) as { category_id?: string; id?: string };
    const categoryId =
      category.category_id ??
      (
        await db.query<{ category_id: string }>(
          'SELECT category_id FROM master_category_versions WHERE id=$1',
          [category.id],
        )
      ).rows[0]?.category_id;
    expect(categoryId).toBeTruthy();
    if (!categoryId) throw new Error('Expected category fixture');
    await repo.updateCategory(
      categoryId,
      {
        name: 'Colour',
        description: null,
        effectiveFrom: secondEffective,
        effectiveTo: null,
        version: 1,
      },
      actor,
      randomUUID(),
    );
    // B2（TD-API-003）：仓储 list 统一返回 { items, nextCursor } 分页信封；
    // 列表行 SQL 含 name/version 等列，测试按需读取。
    const categoryAt = async (iso: string): Promise<{ name?: string } | undefined> =>
      (await repo.listCategories(company, new Date(iso))).items[0] as { name?: string } | undefined;
    expect((await categoryAt(firstEffective))?.name).toBe('Color');
    expect((await categoryAt(secondEffective))?.name).toBe('Colour');
    await expect(
      repo.updateCategory(
        categoryId,
        {
          name: 'Stale',
          description: null,
          effectiveFrom: secondEffective,
          effectiveTo: null,
          version: 1,
        },
        actor,
        randomUUID(),
      ),
    ).rejects.toThrow(/stale/u);
    const created = (await repo.createEntry(
      {
        categoryId,
        code: 'RED',
        label: 'Red',
        value: { hex: '#f00' },
        effectiveFrom: firstEffective,
        effectiveTo: null,
      },
      actor,
      randomUUID(),
    )) as { entry_id: string };
    await repo.updateEntry(
      created.entry_id,
      {
        label: 'Crimson',
        value: { hex: '#c00' },
        effectiveFrom: secondEffective,
        effectiveTo: null,
        version: 1,
      },
      actor,
      randomUUID(),
    );
    expect((await repo.findEntry(created.entry_id, company, new Date(firstEffective)))?.label).toBe(
      'Red',
    );
    expect(
      (await repo.findEntry(created.entry_id, company, new Date(secondEffective)))?.label,
    ).toBe('Crimson');
    expect(await repo.findEntry(created.entry_id, otherCompany)).toBeNull();
    await expect(
      repo.updateEntry(
        created.entry_id,
        {
          label: 'Stale',
          value: {},
          effectiveFrom: secondEffective,
          effectiveTo: null,
          version: 1,
        },
        actor,
        randomUUID(),
      ),
    ).rejects.toThrow(/stale/u);
    await repo.deleteEntry(created.entry_id, 2, actor, randomUUID());
    expect(await repo.findEntry(created.entry_id, company)).toBeNull();
    expect(
      (await db.query('SELECT 1 FROM audit_events WHERE target_id=$1', [created.entry_id]))
        .rowCount,
    ).toBe(3);
    await expect(
      repo.deleteCategory(categoryId, 2, { ...actor, companyId: otherCompany }, randomUUID()),
    ).rejects.toThrow();
    await repo.deleteCategory(categoryId, 2, actor, randomUUID());
    expect((await repo.listCategories(company, new Date(secondEffective))).items).toEqual([]);
    await expect(
      repo.createCategory(
        {
          code: 'ROLLBACK',
          name: 'Rollback',
          description: null,
          effectiveFrom: firstEffective,
          effectiveTo: null,
        },
        actor,
        'not-a-uuid',
      ),
    ).rejects.toThrow();
    expect((await db.query("SELECT 1 FROM master_categories WHERE code='ROLLBACK'")).rowCount).toBe(
      0,
    );
  });

  it('allocates unique numbers concurrently and preserves idempotent allocation', async () => {
    const repo = new PostgresNumberRepository(db);
    const definition = (await repo.createDefinition(
      {
        code: 'GENERIC',
        prefix: 'N-',
        suffix: '',
        padding: 4,
        startingValue: 1,
        increment: 1,
        resetPeriod: 'NEVER',
      },
      actor,
      randomUUID(),
    )) as { id: string };
    await repo.publish(definition.id, 1, actor, randomUUID());
    expect((await repo.list(company)).items).toEqual([
      expect.objectContaining({ id: definition.id, code: 'GENERIC' }),
    ]);
    expect((await repo.list(otherCompany)).items).toEqual([]);
    const values = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        repo.allocate(definition.id, `key-${String(i)}`, actor, randomUUID()),
      ),
    );
    expect(new Set(values.map((v) => v.value)).size).toBe(12);
    const first = await repo.allocate(definition.id, 'stable', actor, randomUUID());
    const retryCorrelation = randomUUID();
    const [retry, concurrentRetry] = await Promise.all([
      repo.allocate(definition.id, 'stable', actor, retryCorrelation),
      repo.allocate(definition.id, 'stable', actor, randomUUID()),
    ]);
    expect(retry).toEqual(first);
    expect(concurrentRetry).toEqual(first);
    await expect(
      db.query('UPDATE issued_numbers SET rendered_value=$2 WHERE id=$1', [first.id, 'changed']),
    ).rejects.toThrow(/immutable/u);
    await expect(db.query('DELETE FROM issued_numbers WHERE id=$1', [first.id])).rejects.toThrow(
      /immutable/u,
    );
    await repo.createVersion(
      definition.id,
      {
        prefix: 'V2-',
        suffix: '',
        padding: 4,
        startingValue: 100,
        increment: 1,
        resetPeriod: 'NEVER',
      },
      actor,
      randomUUID(),
    );
    await repo.publish(definition.id, 2, actor, randomUUID());
    expect(
      await repo.allocate(
        definition.id,
        'stable',
        actor,
        randomUUID(),
        new Date(),
        first.definitionVersionId,
      ),
    ).toEqual(first);
    await expect(
      repo.allocate(
        definition.id,
        'another',
        actor,
        randomUUID(),
        new Date(),
        first.definitionVersionId,
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    // Pre-MVP receipts were unique only within each version.
    await db.query(
      `INSERT INTO issued_numbers(tenant_id,definition_version_id,period_key,sequence_value,rendered_value,requester_id,idempotency_key,correlation_id)
      SELECT tenant_id,id,'NEVER',999,'historical-V2', $2,'stable',$3 FROM number_definition_versions WHERE definition_id=$1 AND version=2`,
      [definition.id, actor.employeeId, randomUUID()],
    );
    await expect(repo.allocate(definition.id, 'stable', actor, randomUUID())).rejects.toMatchObject(
      { code: 'conflict' },
    );
    await expect(
      db.query(
        "UPDATE number_definition_versions SET prefix='X' WHERE definition_id=$1 AND version=1",
        [definition.id],
      ),
    ).rejects.toThrow(/immutable/u);
    await expect(
      db.query('DELETE FROM number_definition_versions WHERE definition_id=$1 AND version=1', [
        definition.id,
      ]),
    ).rejects.toThrow(/immutable/u);
  });

  it('returns the exact stored rule snapshot on retry and protects published versions', async () => {
    const repo = new PostgresRuleRepository(db);
    const definition = (await repo.create(
      {
        code: 'GENERIC_RULE',
        ast: {
          op: 'eq',
          left: { op: 'input', path: 'flag' },
          right: { op: 'literal', value: true },
        },
        requiredInputs: ['flag'],
      },
      actor,
      randomUUID(),
    )) as { id: string };
    await repo.publish(definition.id, 1, actor, randomUUID());
    expect((await repo.list(company)).items).toEqual([
      expect.objectContaining({ id: definition.id, code: 'GENERIC_RULE' }),
    ]);
    expect((await repo.list(otherCompany)).items).toEqual([]);
    const first = await repo.evaluate(definition.id, { flag: true }, 'same', actor, randomUUID());
    await expect(
      repo.evaluate(definition.id, { flag: false }, 'same', actor, randomUUID()),
    ).rejects.toMatchObject({ code: 'conflict' });
    const retry = await repo.evaluate(definition.id, { flag: true }, 'same', actor, randomUUID());
    expect(retry).toEqual(first);
    expect(
      (
        await db.query("SELECT 1 FROM audit_events WHERE action='rule.evaluate' AND target_id=$1", [
          first.id,
        ])
      ).rowCount,
    ).toBe(1);
    await repo.createVersion(
      definition.id,
      { ast: { op: 'literal', value: false }, requiredInputs: [] },
      actor,
      randomUUID(),
    );
    await repo.publish(definition.id, 2, actor, randomUUID());
    expect(
      await repo.evaluate(
        definition.id,
        { flag: true },
        'same',
        actor,
        randomUUID(),
        first.ruleVersionId,
      ),
    ).toEqual(first);
    await expect(
      repo.evaluate(definition.id, { flag: true }, 'new', actor, randomUUID(), first.ruleVersionId),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      db.query(
        "UPDATE rule_definition_versions SET required_inputs='{}' WHERE definition_id=$1 AND version=1",
        [definition.id],
      ),
    ).rejects.toThrow(/immutable/u);
    await expect(
      db.query('DELETE FROM rule_definition_versions WHERE definition_id=$1 AND version=1', [
        definition.id,
      ]),
    ).rejects.toThrow(/immutable/u);
  });

  it('runs an idempotent workflow with assignment, SoD, transitions, and immutable history', async () => {
    const objectDefinitionId = randomUUID();
    const objectVersionId = randomUUID();
    await db.query(
      "INSERT INTO business_object_definitions(id,tenant_id,code,name,created_by) VALUES($1,$2,'EMPLOYEE','Employee',$3)",
      [objectDefinitionId, company, requester],
    );
    await db.query(
      "INSERT INTO business_object_versions(id,tenant_id,definition_id,version,status,schema,created_by,published_at) VALUES($1,$2,$3,1,'PUBLISHED','{}'::jsonb,$4,now())",
      [objectVersionId, company, objectDefinitionId, requester],
    );
    const objectAccess = new PostgresRegistryObjectAccessAuthorizer(
      db,
      new Map([
        ['employee', new EmployeeObjectInstanceResolver(new PostgresEmployeeRepository(db))],
      ]),
    );
    const repo = new PostgresWorkflowRepository(db, undefined, objectAccess);
    const definition = (await repo.create({ code: 'GENERIC_FLOW', spec }, actor, randomUUID())) as {
      id: string;
    };
    await repo.publish(definition.id, 1, actor, randomUUID());
    const choices = await repo.listWorkflowChoices(company, { limit: 10 });
    expect(choices.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: definition.id, code: 'GENERIC_FLOW', version: 1 }),
      ]),
    );
    expect(
      Object.keys(choices.items.find((item) => item.id === definition.id) ?? {}).sort(),
    ).toEqual(['code', 'id', 'version']);
    const subjectVersion = (
      await db.query<{ version: number }>('SELECT version FROM employees WHERE id=$1', [approver])
    ).rows[0]?.version;
    if (!subjectVersion) throw new Error('Expected employee source version');
    expect((await repo.list(company)).items).toEqual([
      expect.objectContaining({ id: definition.id, code: 'GENERIC_FLOW' }),
    ]);
    expect((await repo.list(otherCompany)).items).toEqual([]);
    const subject = approver,
      started = (await repo.start(
        definition.id,
        'employee',
        subject,
        'start-key',
        actor,
        randomUUID(),
        ['COMPANY'],
        [],
        1,
        subjectVersion,
      )) as { id: string };
    expect(
      (
        (await repo.start(
          definition.id,
          'employee',
          subject,
          'start-key',
          actor,
          randomUUID(),
          ['COMPANY'],
          [],
          1,
          subjectVersion,
        )) as { id: string }
      ).id,
    ).toBe(started.id);
    await expect(
      repo.start(
        definition.id,
        'unregistered',
        subject,
        'unknown-type',
        actor,
        randomUUID(),
        ['COMPANY'],
        [],
        1,
        subjectVersion,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      repo.start(
        definition.id,
        'employee',
        approver,
        'out-of-scope',
        actor,
        randomUUID(),
        ['SELF'],
        [],
        1,
        subjectVersion,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    const sourcePage = await repo.listWorkflowEmployees(actor, ['COMPANY'], [], { limit: 50 });
    expect(sourcePage.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: approver, employeeNumber: 'APR', version: subjectVersion }),
      ]),
    );
    const task = (await repo.listTasks(approverActor, { limit: 50 }, ['COMPANY'])).items[0] as
      | { id: string }
      | undefined;
    expect(task).toBeTruthy();
    if (!task) throw new Error('Expected workflow task');
    const secondRequester = randomUUID();
    await db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'REQ-2','Requester 2','req2@example.test')",
      [secondRequester, company, organization],
    );
    const secondActorStart = (await repo.start(
      definition.id,
      'employee',
      requester,
      'start-key',
      { companyId: company, employeeId: secondRequester },
      randomUUID(),
      ['COMPANY'],
      [],
      1,
      1,
    )) as { id: string };
    expect(secondActorStart.id).not.toBe(started.id);
    const selfScopedTasks = await repo.listTasks(approverActor, { limit: 1 }, ['SELF']);
    expect(selfScopedTasks.items).toHaveLength(1);
    expect(selfScopedTasks.items[0]).toMatchObject({
      subject_id: approver,
      sourceVersion: subjectVersion,
    });
    expect(
      (
        await repo.listTasks({ companyId: otherCompany, employeeId: outsider }, { limit: 50 }, [
          'COMPANY',
        ])
      ).items,
    ).toEqual([]);
    await expect(
      repo.start(
        definition.id,
        'generic-subject',
        randomUUID(),
        'foreign-start',
        { companyId: otherCompany, employeeId: outsider },
        randomUUID(),
        [],
        [],
        1,
        1,
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "UPDATE workflow_definition_versions SET spec='{}' WHERE definition_id=$1 AND version=1",
        [definition.id],
      ),
    ).rejects.toThrow(/immutable/u);
    await expect(
      repo.decide(task.id, 'approve', null, 'bad', 1, actor, randomUUID(), ['COMPANY']),
    ).rejects.toThrow();
    const decision = (await repo.decide(
      task.id,
      'approve',
      null,
      'decision-key',
      1,
      approverActor,
      randomUUID(),
      ['COMPANY'],
    )) as { id: string };
    expect(
      (
        (await repo.decide(
          task.id,
          'approve',
          null,
          'decision-key',
          1,
          approverActor,
          randomUUID(),
          ['COMPANY'],
        )) as { id: string }
      ).id,
    ).toBe(decision.id);
    await expect(
      repo.decide(task.id, 'approve', 'changed', 'decision-key', 1, approverActor, randomUUID(), [
        'COMPANY',
      ]),
    ).rejects.toThrow();
    expect(
      (
        await db.query<{ state: string }>('SELECT state FROM workflow_instances WHERE id=$1', [
          started.id,
        ])
      ).rows[0]?.state,
    ).toBe('APPROVED');
    await db.query(
      `UPDATE workflow_tasks SET created_at=created_at-interval '1 day'
        WHERE instance_id=$1`,
      [secondActorStart.id],
    );
    await repo.start(
      definition.id,
      'employee',
      requester,
      'cursor-a',
      { companyId: company, employeeId: secondRequester },
      randomUUID(),
      ['COMPANY'],
      [],
      1,
      1,
    );
    await repo.start(
      definition.id,
      'employee',
      requester,
      'cursor-b',
      { companyId: company, employeeId: secondRequester },
      randomUUID(),
      ['COMPANY'],
      [],
      1,
      1,
    );
    const firstSlice = await repo.listTasks(approverActor, { limit: 1 }, ['COMPANY']);
    expect(firstSlice.items).toHaveLength(1);
    expect(firstSlice.nextCursor).toBeTruthy();
    const cursorTask = firstSlice.items[0] as { id: string; version: number } | undefined;
    if (!cursorTask || !firstSlice.nextCursor)
      throw new Error('Expected a second workflow task page');
    await repo.decide(
      cursorTask.id,
      'approve',
      null,
      'cursor-page-decision',
      cursorTask.version,
      approverActor,
      randomUUID(),
      ['COMPANY'],
    );
    const nextSlice = await repo.listTasks(
      approverActor,
      { limit: 1, cursor: firstSlice.nextCursor },
      ['COMPANY'],
    );
    expect(nextSlice.items).toHaveLength(1);
    expect(nextSlice.items[0]).not.toMatchObject({ id: cursorTask.id });
    await db.query('UPDATE employees SET version=version+1 WHERE id=$1', [requester]);
    await expect(
      repo.decide(
        (await repo.listTasks(approverActor, { limit: 50 }, ['COMPANY'])).items.find(
          (item) => (item as { instance_id?: string }).instance_id === secondActorStart.id,
        )?.id as string,
        'approve',
        null,
        'stale-source-decision',
        1,
        approverActor,
        randomUUID(),
        ['COMPANY'],
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(
      (
        (await repo.start(
          definition.id,
          'employee',
          requester,
          'start-key',
          { companyId: company, employeeId: secondRequester },
          randomUUID(),
          ['COMPANY'],
          [],
          1,
          1,
        )) as { id: string }
      ).id,
    ).toBe(secondActorStart.id);
    await expect(
      repo.start(
        definition.id,
        'employee',
        requester,
        'start-key',
        actor,
        randomUUID(),
        ['COMPANY'],
        [],
        1,
        1,
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      db.query('DELETE FROM workflow_decisions WHERE id=$1', [decision.id]),
    ).rejects.toThrow(/immutable/u);
    await expect(
      db.query("UPDATE workflow_decisions SET comment='changed' WHERE id=$1", [decision.id]),
    ).rejects.toThrow(/immutable/u);
    const transition = (
      await db.query<{ id: string }>(
        'SELECT id FROM workflow_transitions WHERE instance_id=$1 ORDER BY occurred_at DESC LIMIT 1',
        [started.id],
      )
    ).rows[0];
    expect(transition).toBeTruthy();
    if (transition) {
      await expect(
        db.query("UPDATE workflow_transitions SET reason='changed' WHERE id=$1", [transition.id]),
      ).rejects.toThrow(/immutable/u);
      await expect(
        db.query('DELETE FROM workflow_transitions WHERE id=$1', [transition.id]),
      ).rejects.toThrow(/immutable/u);
    }
    await expect(
      db.query('DELETE FROM workflow_definition_versions WHERE definition_id=$1 AND version=1', [
        definition.id,
      ]),
    ).rejects.toThrow(/immutable/u);
    await repo.createVersion(definition.id, spec, actor, randomUUID());
    await repo.publish(definition.id, 2, actor, randomUUID());
    expect(
      (await repo.listWorkflowChoices(company, { limit: 10 })).items.find(
        (item) => item.id === definition.id,
      ),
    ).toMatchObject({ id: definition.id, code: 'GENERIC_FLOW', version: 2 });
    const approvedV1Retry = (await repo.start(
      definition.id,
      'employee',
      approver,
      'start-key',
      actor,
      randomUUID(),
      ['COMPANY'],
      [],
      1,
      subjectVersion,
    )) as { id: string };
    expect(approvedV1Retry.id).toBe(started.id);
    const definitionV2Id = (
      await db.query<{ id: string }>(
        'SELECT id FROM workflow_definition_versions WHERE definition_id=$1 AND version=2',
        [definition.id],
      )
    ).rows[0]?.id;
    if (!definitionV2Id) throw new Error('Expected published workflow v2');
    const concurrentStarts = (await Promise.all(
      Array.from({ length: 2 }, () =>
        repo.start(
          definition.id,
          'employee',
          approver,
          'concurrent-start-key',
          actor,
          randomUUID(),
          ['COMPANY'],
          [],
          2,
          subjectVersion,
        ),
      ),
    )) as { id: string }[];
    expect(concurrentStarts[0]?.id).toBeTruthy();
    expect(concurrentStarts[1]?.id).toBe(concurrentStarts[0]?.id);
    const startReceiptCount = await db.query<{ count: string }>(
      `SELECT count(*)::text count FROM workflow_start_receipts
        WHERE tenant_id=$1 AND actor_id=$2 AND action='workflow.instance.start' AND idempotency_key='concurrent-start-key'`,
      [company, requester],
    );
    expect(startReceiptCount.rows[0]?.count).toBe('1');
    const concurrentAuditCount = await db.query<{ count: string }>(
      `SELECT count(*)::text count FROM audit_events
        WHERE action='workflow.instance.start' AND target_id=$1`,
      [concurrentStarts[0]?.id],
    );
    expect(concurrentAuditCount.rows[0]?.count).toBe('1');
    await expect(
      repo.start(
        definition.id,
        'employee',
        requester,
        'concurrent-start-key',
        actor,
        randomUUID(),
        ['COMPANY'],
        [],
        2,
        2,
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const concurrentInstanceCount = await db.query<{ count: string }>(
      `SELECT count(DISTINCT i.id)::text count FROM workflow_instances i
        JOIN workflow_start_receipts r ON r.instance_id=i.id AND r.tenant_id=i.tenant_id
        WHERE r.tenant_id=$1 AND r.actor_id=$2 AND r.action='workflow.instance.start'
          AND r.idempotency_key='concurrent-start-key' AND i.definition_version_id=$3`,
      [company, requester, definitionV2Id],
    );
    expect(concurrentInstanceCount.rows[0]?.count).toBe('1');
  });

  it('rebinds an in-progress legacy employee task only by explicit audited action', async () => {
    let objectDefinitionId = (
      await db.query<{ id: string }>(
        "SELECT id FROM business_object_definitions WHERE tenant_id=$1 AND lower(code)='employee' AND deleted_at IS NULL",
        [company],
      )
    ).rows[0]?.id;
    if (!objectDefinitionId) {
      objectDefinitionId = randomUUID();
      await db.query(
        "INSERT INTO business_object_definitions(id,tenant_id,code,name,created_by) VALUES($1,$2,'EMPLOYEE','Employee',$3)",
        [objectDefinitionId, company, requester],
      );
    }
    const published = await db.query(
      "SELECT id FROM business_object_versions WHERE tenant_id=$1 AND definition_id=$2 AND status='PUBLISHED' LIMIT 1",
      [company, objectDefinitionId],
    );
    if (!published.rowCount)
      await db.query(
        "INSERT INTO business_object_versions(id,tenant_id,definition_id,version,status,schema,created_by,published_at) VALUES($1,$2,$3,1,'PUBLISHED','{}'::jsonb,$4,now())",
        [randomUUID(), company, objectDefinitionId, requester],
      );
    const objectAccess = new PostgresRegistryObjectAccessAuthorizer(
      db,
      new Map([
        ['employee', new EmployeeObjectInstanceResolver(new PostgresEmployeeRepository(db))],
      ]),
    );
    const repo = new PostgresWorkflowRepository(db, undefined, objectAccess);
    const definition = (await repo.create(
      { code: 'GENERIC_REBIND', spec },
      actor,
      randomUUID(),
    )) as {
      id: string;
    };
    await repo.publish(definition.id, 1, actor, randomUUID());
    const definitionVersionId = (
      await db.query<{ id: string }>(
        'SELECT id FROM workflow_definition_versions WHERE definition_id=$1 AND version=1',
        [definition.id],
      )
    ).rows[0]?.id;
    if (!definitionVersionId) throw new Error('Expected published workflow version');
    const instanceId = randomUUID();
    const taskId = randomUUID();
    await db.query(
      `INSERT INTO workflow_instances(id,tenant_id,definition_version_id,state,requester_id,subject_type,subject_id,idempotency_key,correlation_id)
       VALUES($1,$2,$3,'PENDING',$4,'employee',$5,'legacy-start-key',$6)`,
      [instanceId, company, definitionVersionId, requester, approver, randomUUID()],
    );
    await db.query(
      `INSERT INTO workflow_tasks(id,tenant_id,instance_id,step_key,status,assigned_actor_id,assigned_role_code)
       VALUES($1,$2,$3,'review','OPEN',$4,NULL)`,
      [taskId, company, instanceId, approver],
    );
    const legacyRetry = (await repo.start(
      definition.id,
      'employee',
      approver,
      'legacy-start-key',
      actor,
      randomUUID(),
      ['COMPANY'],
    )) as { id: string; sourceVersion: number | null };
    expect(legacyRetry).toMatchObject({ id: instanceId, sourceVersion: null });
    await expect(
      repo.start(
        definition.id,
        'employee',
        requester,
        'new-unversioned-start',
        actor,
        randomUUID(),
        ['COMPANY'],
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      repo.decide(taskId, 'approve', null, 'legacy-decision', 1, approverActor, randomUUID(), [
        'COMPANY',
      ]),
    ).rejects.toMatchObject({ code: 'conflict' });
    const sourceVersion = (
      await db.query<{ version: number }>('SELECT version FROM employees WHERE id=$1', [approver])
    ).rows[0]?.version;
    if (!sourceVersion) throw new Error('Expected employee source version');
    const rebound = await repo.rebindSourceVersion(
      taskId,
      'employee',
      approver,
      sourceVersion,
      1,
      1,
      'legacy-rebind-key',
      approverActor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(rebound).toMatchObject({
      sourceVersion,
      taskVersion: 2,
      instanceVersion: 2,
      replayed: false,
    });
    const secondInstanceId = randomUUID();
    const secondTaskId = randomUUID();
    await db.query(
      `INSERT INTO workflow_instances(id,tenant_id,definition_version_id,state,requester_id,subject_type,subject_id,idempotency_key,correlation_id)
       VALUES($1,$2,$3,'PENDING',$4,'employee',$5,'second-legacy-start-key',$6)`,
      [secondInstanceId, company, definitionVersionId, requester, approver, randomUUID()],
    );
    await db.query(
      `INSERT INTO workflow_tasks(id,tenant_id,instance_id,step_key,status,assigned_actor_id,assigned_role_code)
       VALUES($1,$2,$3,'review','OPEN',$4,NULL)`,
      [secondTaskId, company, secondInstanceId, approver],
    );
    await expect(
      repo.rebindSourceVersion(
        secondTaskId,
        'employee',
        approver,
        sourceVersion,
        1,
        1,
        'legacy-rebind-key',
        approverActor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      db.query<{ version: number }>('SELECT version FROM workflow_tasks WHERE id=$1', [
        secondTaskId,
      ]),
    ).resolves.toMatchObject({ rows: [{ version: 1 }] });
    await expect(
      db.query<{ version: number }>('SELECT version FROM workflow_instances WHERE id=$1', [
        secondInstanceId,
      ]),
    ).resolves.toMatchObject({ rows: [{ version: 1 }] });
    await expect(
      db.query(
        "SELECT id FROM audit_events WHERE action='workflow.instance.source.rebind' AND target_id=$1",
        [secondInstanceId],
      ),
    ).resolves.toMatchObject({ rowCount: 0 });
    await expect(
      db.query(
        "SELECT 1 FROM workflow_start_receipts WHERE tenant_id=$1 AND actor_id=$2 AND action='workflow.instance.source.rebind' AND idempotency_key='legacy-rebind-key'",
        [company, approver],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      db.query('UPDATE workflow_instances SET subject_id=$2 WHERE id=$1', [instanceId, outsider]),
    ).rejects.toThrow(/workflow source tenant boundary violation/u);
    expect(
      await repo.rebindSourceVersion(
        taskId,
        'employee',
        approver,
        sourceVersion,
        1,
        1,
        'legacy-rebind-key',
        approverActor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).toMatchObject({ sourceVersion, taskVersion: 2, instanceVersion: 2, replayed: true });
    const history = await repo.taskHistory(taskId, approverActor, ['COMPANY']);
    expect(history).toMatchObject({
      sourceVersion,
      task: { sourceVersion, sourceReboundBy: approver },
    });
    expect(
      'sourceReboundAt' in history.task && typeof history.task.sourceReboundAt === 'string',
    ).toBe(true);
    await expect(
      db.query(
        "SELECT id FROM audit_events WHERE action='workflow.instance.source.rebind' AND target_id=$1",
        [instanceId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await db.query('UPDATE employees SET version=version+1 WHERE id=$1', [approver]);
    const nextSourceVersion = (
      await db.query<{ version: number }>('SELECT version FROM employees WHERE id=$1', [approver])
    ).rows[0]?.version;
    if (!nextSourceVersion) throw new Error('Expected updated employee source version');
    await expect(
      repo.decide(
        taskId,
        'approve',
        null,
        'stale-source-decision',
        2,
        approverActor,
        randomUUID(),
        ['COMPANY'],
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const refreshed = await repo.rebindSourceVersion(
      taskId,
      'employee',
      approver,
      nextSourceVersion,
      2,
      2,
      'stale-source-rebind-key',
      approverActor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(refreshed).toMatchObject({
      sourceVersion: nextSourceVersion,
      taskVersion: 3,
      instanceVersion: 3,
    });
    const refreshedHistory = await repo.taskHistory(taskId, approverActor, ['COMPANY']);
    expect(refreshedHistory).toMatchObject({
      sourceVersion: nextSourceVersion,
      sourceCurrentVersion: nextSourceVersion,
      sourceStale: false,
      task: { instanceVersion: 3 },
    });
    await expect(
      db.query(
        "SELECT id FROM audit_events WHERE action='workflow.instance.source.rebind' AND target_id=$1",
        [instanceId],
      ),
    ).resolves.toMatchObject({ rowCount: 2 });
    await expect(
      repo.decide(taskId, 'approve', null, 'legacy-decision', 3, approverActor, randomUUID(), [
        'COMPANY',
      ]),
    ).resolves.toMatchObject({ decision: 'approve' });
    expect(
      await repo.rebindSourceVersion(
        taskId,
        'employee',
        approver,
        sourceVersion,
        1,
        1,
        'legacy-rebind-key',
        approverActor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).toMatchObject({
      sourceVersion,
      taskVersion: 2,
      instanceVersion: 2,
      replayed: true,
    });
    await expect(
      db.query(
        "SELECT id FROM audit_events WHERE action='workflow.instance.source.rebind' AND target_id=$1",
        [instanceId],
      ),
    ).resolves.toMatchObject({ rowCount: 2 });
    await db.query('UPDATE employees SET active=false WHERE id=$1', [approver]);
    await expect(repo.taskHistory(taskId, actor, ['COMPANY'])).rejects.toMatchObject({
      code: 'not_found',
    });
    const historicalSummary = await repo.taskHistory(taskId, actor, ['COMPANY'], [], ['COMPANY']);
    if (!('summary' in historicalSummary)) throw new Error('Expected an audit history summary');
    expect(historicalSummary.task).toMatchObject({ id: taskId, status: 'DECIDED' });
    expect(historicalSummary.sourceResolved).toBe(false);
    expect(
      historicalSummary.summary.some(
        (event) =>
          event.action === 'workflow.instance.source.rebind' && event.outcome === 'SUCCESS',
      ),
    ).toBe(true);
    expect(
      historicalSummary.summary.some(
        (event) =>
          event.action === 'workflow.task.decide' &&
          event.outcome === 'SUCCESS' &&
          event.decision === 'approve',
      ),
    ).toBe(true);
    expect(JSON.stringify(historicalSummary)).not.toMatch(
      /comment|actorId|subjectId|displayName|email|reason/iu,
    );
    const auditReader = randomUUID();
    await db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'AUD-HISTORY','Audit history reader','audit-history@example.test')",
      [auditReader, company, organization],
    );
    await expect(
      repo.taskHistory(
        taskId,
        { companyId: company, employeeId: auditReader },
        [],
        [],
        ['COMPANY'],
        [],
        true,
      ),
    ).resolves.toMatchObject({ sourceResolved: false, task: { id: taskId, status: 'DECIDED' } });
    await expect(
      repo.taskHistory(
        taskId,
        { companyId: company, employeeId: auditReader },
        [],
        [],
        [],
        [],
        true,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    const auditAndWorkflowSummary = await repo.taskHistory(
      taskId,
      { companyId: company, employeeId: auditReader },
      ['COMPANY'],
      [],
      ['COMPANY'],
      [],
      true,
    );
    expect(auditAndWorkflowSummary).toMatchObject({ sourceResolved: false, task: { id: taskId } });
    await expect(
      repo.taskHistory(
        taskId,
        actor,
        ['COMPANY'],
        [{ scope: 'TEAM', organizationId: organization }],
        ['TEAM'],
        [],
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      repo.taskHistory(
        taskId,
        { companyId: otherCompany, employeeId: outsider },
        ['COMPANY'],
        [],
        ['COMPANY'],
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    const resolvableInstanceId = randomUUID();
    const resolvableTaskId = randomUUID();
    await db.query(
      `INSERT INTO workflow_instances(id,tenant_id,definition_version_id,state,requester_id,subject_type,subject_id,source_version,idempotency_key,correlation_id)
       VALUES($1,$2,$3,'APPROVED',$4,'employee',$4,1,'resolvable-legacy-start',$5)`,
      [resolvableInstanceId, company, definitionVersionId, requester, randomUUID()],
    );
    await db.query(
      `INSERT INTO workflow_tasks(id,tenant_id,instance_id,step_key,status,assigned_actor_id,assigned_role_code)
       VALUES($1,$2,$3,'review','DECIDED',$4,NULL)`,
      [resolvableTaskId, company, resolvableInstanceId, approver],
    );
    await expect(
      repo.taskHistory(resolvableTaskId, actor, [], [], ['COMPANY']),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      repo.taskHistory(
        resolvableTaskId,
        { companyId: company, employeeId: auditReader },
        ['COMPANY'],
        [],
        ['COMPANY'],
        [],
        true,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await db.query('UPDATE employees SET active=true WHERE id=$1', [approver]);
  });

  it('applies the audit DataScope security matrix to list and find', async () => {
    const repo = new PostgresAuditRepository(db);
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type,active,deleted_at) VALUES($1,$2,NULL,'AUD-FOREIGN-R','Foreign region','REGION',true,NULL)",
      [auditFixture.foreignRegion, otherCompany],
    );
    await db.query(
      `INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type,active,deleted_at) VALUES
       ($1,$13,$14,'AUD-TEAM-2','Audit team 2','TEAM',true,NULL),
       ($2,$13,$15,'AUD-DEPT-2','Audit department 2','DEPARTMENT',true,NULL),
       ($3,$13,$2,'AUD-DEPT-TEAM','Audit department team','TEAM',true,NULL),
       ($4,$13,NULL,'AUD-REGION-2','Audit region 2','REGION',true,NULL),
       ($5,$13,$4,'AUD-REGION-DEPT','Audit region department','DEPARTMENT',true,NULL),
       ($6,$13,$5,'AUD-REGION-TEAM','Audit region team','TEAM',true,NULL),
       ($7,$13,$14,'AUD-INACTIVE-T','Inactive team','TEAM',false,NULL),
       ($8,$13,$15,'AUD-INACTIVE-D','Inactive department','DEPARTMENT',false,NULL),
       ($9,$13,NULL,'AUD-INACTIVE-R','Inactive region','REGION',false,NULL),
       ($10,$13,$14,'AUD-DELETED-T','Deleted team','TEAM',true,now()),
       ($11,$13,$15,'AUD-DELETED-D','Deleted department','DEPARTMENT',true,now()),
       ($12,$13,NULL,'AUD-DELETED-R','Deleted region','REGION',true,now()),
       ($16,$18,$17,'AUD-FOREIGN-D','Foreign department','DEPARTMENT',true,NULL)`,
      [
        auditFixture.siblingTeam,
        auditFixture.siblingDepartment,
        auditFixture.siblingDepartmentTeam,
        auditFixture.siblingRegion,
        auditFixture.siblingRegionDepartment,
        auditFixture.siblingRegionTeam,
        auditFixture.inactiveTeam,
        auditFixture.inactiveDepartment,
        auditFixture.inactiveRegion,
        auditFixture.deletedTeam,
        auditFixture.deletedDepartment,
        auditFixture.deletedRegion,
        company,
        department,
        region,
        auditFixture.foreignDepartment,
        auditFixture.foreignRegion,
        otherCompany,
      ],
    );
    await db.query(
      `INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES
       ($1,$7,$4,'AUD-T','Audit team actor','audit-team@example.test'),
       ($2,$7,$5,'AUD-D','Audit department actor','audit-department@example.test'),
       ($3,$7,$6,'AUD-R','Audit region actor','audit-region@example.test')`,
      [
        auditFixture.siblingTeamActor,
        auditFixture.siblingDepartmentActor,
        auditFixture.siblingRegionActor,
        auditFixture.siblingTeam,
        auditFixture.siblingDepartmentTeam,
        auditFixture.siblingRegionTeam,
        company,
      ],
    );
    const eventIds = {
      self: randomUUID(),
      team: randomUUID(),
      department: randomUUID(),
      region: randomUUID(),
      company: randomUUID(),
      foreign: randomUUID(),
    } as const;
    await db.query(
      `INSERT INTO audit_events(id,action,outcome,actor_id,organization_id,correlation_id,metadata) VALUES
       ($1,'scope.self','SUCCESS',$7,$12,$13,'{}'),
       ($2,'scope.team','SUCCESS',$8,$12,$13,'{}'),
       ($3,'scope.department','SUCCESS',$9,$12,$13,'{}'),
       ($4,'scope.region','SUCCESS',$10,$12,$13,'{}'),
       ($5,'scope.company','SUCCESS',$11,$12,$13,'{}'),
       ($6,'scope.foreign','SUCCESS',$7,$14,$13,'{}')`,
      [
        eventIds.self,
        eventIds.team,
        eventIds.department,
        eventIds.region,
        eventIds.company,
        eventIds.foreign,
        requester,
        approver,
        auditFixture.siblingTeamActor,
        auditFixture.siblingDepartmentActor,
        auditFixture.siblingRegionActor,
        company,
        randomUUID(),
        otherCompany,
      ],
    );

    const cases = [
      { scope: 'SELF', action: 'scope.self', candidate: eventIds.self },
      { scope: 'COMPANY', action: 'scope.company', candidate: eventIds.company },
      { scope: 'GROUP', action: 'scope.company', candidate: eventIds.company },
    ] as const;
    for (const testCase of cases) {
      const listed = await repo.list(
        company,
        { action: testCase.action },
        [testCase.scope],
        requester,
        [],
      );
      expect(listed.items.map((event) => event.id)).toContain(testCase.candidate);
      expect(
        await repo.find(testCase.candidate, company, [testCase.scope], requester, []),
      ).not.toBeNull();
      expect(
        await repo.find(eventIds.foreign, otherCompany, [testCase.scope], requester, []),
      ).toBeNull();
      expect(
        (
          await repo.list(
            otherCompany,
            { action: 'scope.foreign' },
            [testCase.scope],
            requester,
            [],
          )
        ).items,
      ).toEqual([]);
    }

    const typedCases = [
      {
        scope: 'TEAM',
        anchor: organization,
        positive: eventIds.team,
        outside: eventIds.department,
        wrongType: department,
        inactive: auditFixture.inactiveTeam,
        deleted: auditFixture.deletedTeam,
        foreign: otherOrganization,
      },
      {
        scope: 'DEPARTMENT',
        anchor: department,
        positive: eventIds.department,
        outside: eventIds.region,
        wrongType: organization,
        inactive: auditFixture.inactiveDepartment,
        deleted: auditFixture.deletedDepartment,
        foreign: auditFixture.foreignDepartment,
      },
      {
        scope: 'REGION',
        anchor: region,
        positive: eventIds.region,
        outside: eventIds.company,
        wrongType: department,
        inactive: auditFixture.inactiveRegion,
        deleted: auditFixture.deletedRegion,
        foreign: auditFixture.foreignRegion,
      },
    ] as const;
    for (const testCase of typedCases) {
      const anchorCases = [
        { condition: 'valid', organizationId: testCase.anchor, allowed: true },
        { condition: 'missing', organizationId: undefined, allowed: false },
        { condition: 'null', organizationId: null, allowed: false },
        { condition: 'wrong-type', organizationId: testCase.wrongType, allowed: false },
        { condition: 'inactive', organizationId: testCase.inactive, allowed: false },
        { condition: 'deleted', organizationId: testCase.deleted, allowed: false },
        { condition: 'foreign-tenant', organizationId: testCase.foreign, allowed: false },
      ] as const;
      for (const anchorCase of anchorCases) {
        const anchors =
          anchorCase.organizationId === undefined
            ? []
            : [{ scope: testCase.scope, organizationId: anchorCase.organizationId }];
        const listed = await repo.list(
          company,
          { action: `scope.${testCase.scope.toLowerCase()}` },
          [testCase.scope],
          requester,
          anchors,
        );
        const found = await repo.find(
          testCase.positive,
          company,
          [testCase.scope],
          requester,
          anchors,
        );
        if (anchorCase.allowed) {
          expect(
            listed.items.map((event) => event.id),
            `${testCase.scope} ${anchorCase.condition} list`,
          ).toContain(testCase.positive);
          expect(found, `${testCase.scope} ${anchorCase.condition} find`).not.toBeNull();
        } else {
          expect(
            listed.items.map((event) => event.id),
            `${testCase.scope} ${anchorCase.condition} list`,
          ).not.toContain(testCase.positive);
          expect(found, `${testCase.scope} ${anchorCase.condition} find`).toBeNull();
        }
      }

      const validAnchor = [{ scope: testCase.scope, organizationId: testCase.anchor }];
      expect(
        await repo.find(testCase.outside, company, [testCase.scope], requester, validAnchor),
      ).toBeNull();
    }
    expect(
      (
        await repo.list(company, {}, [], requester, [
          { scope: 'TEAM', organizationId: organization },
        ])
      ).items,
    ).toEqual([]);
    expect(
      (
        await repo.list(company, {}, ['TEAM'], outsider, [
          { scope: 'TEAM', organizationId: organization },
        ])
      ).items,
    ).toEqual([]);
    expect(
      await repo.find(eventIds.self, company, ['TEAM'], outsider, [
        { scope: 'TEAM', organizationId: organization },
      ]),
    ).toBeNull();
  });
});
