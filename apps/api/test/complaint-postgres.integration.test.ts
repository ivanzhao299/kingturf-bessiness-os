import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, type SqlClient } from '@kingturf/database';
import { PostgresComplaintRepository } from '../src/complaint-repositories.js';
import type { ApiDependencies } from '../src/app.ts';
import { complaintsAttempts } from '../src/routes/dispatch/complaints.ts';
import { dispatchFastifyRouteGroup } from '../src/routes/fastify/registry.ts';
import type { AuthorizationContext } from '@kingturf/domain';
import { ownedHttpApi } from './fixtures/owned-http-api.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; complaint PostgreSQL tests may not be skipped');

const hash = 'a'.repeat(64);

describe('KT-L20 PostgreSQL complaint, NCR, and CAPA integrity', () => {
  const schema = `complaint_${randomUUID().replaceAll('-', '')}`,
    company = randomUUID(),
    otherCompany = randomUUID(),
    team = randomUUID(),
    otherTeam = randomUUID(),
    reporter = randomUUID(),
    investigator = randomUUID(),
    approver = randomUUID(),
    owner = randomUUID(),
    verifier = randomUUID(),
    outsider = randomUUID(),
    customer = randomUUID(),
    otherCustomer = randomUUID(),
    policy = randomUUID(),
    subTeam = randomUUID(),
    subSubTeam = randomUUID(),
    subOwner = randomUUID();
  let admin: Database, db: Database, repository: PostgresComplaintRepository;

  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    db = new Database(scoped.toString());
    await migrate(db);
    await db.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'KT','KingTurf','COMPANY'),($2,'OTHER','Other','COMPANY')",
      [company, otherCompany],
    );
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$2,'QA','Quality','TEAM'),($3,$4,'OQA','Other Quality','TEAM')",
      [team, company, otherTeam, otherCompany],
    );
    // A1-P1-1 negative fixture: SUBQA hangs one relationship below the QA anchor
    // and SUBSUB one more, so SUBSUB sits two relationships (depth 2) away.
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$3,'SUBQA','Sub quality','TEAM'),($4,$2,$1,'SUBSUB','Sub sub quality','TEAM')",
      [subTeam, company, team, subSubTeam],
    );
    await db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'SUBOWNER','Sub Owner','subowner@kt.test')",
      [subOwner, company, subSubTeam],
    );
    await db.query(
      `INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES
       ($1,$2,$3,'REPORTER','Reporter','reporter@kt.test'),($4,$2,$3,'INVESTIGATOR','Investigator','investigator@kt.test'),
       ($5,$2,$3,'APPROVER','Approver','approver@kt.test'),($6,$2,$3,'OWNER','Owner','owner@kt.test'),
       ($7,$2,$3,'VERIFIER','Verifier','verifier@kt.test'),($8,$9,$10,'OUTSIDER','Outsider','outsider@other.test')`,
      [
        reporter,
        company,
        team,
        investigator,
        approver,
        owner,
        verifier,
        outsider,
        otherCompany,
        otherTeam,
      ],
    );
    await db.query(
      `INSERT INTO customers(id,tenant_id,customer_number,name,normalized_name,status,owner_id,owner_organization_id,created_by,updated_by) VALUES
       ($1,$2,'C-1','Customer','customer','ACTIVE',$3,$4,$3,$3),
       ($5,$6,'C-2','Other Customer','other customer','ACTIVE',$7,$8,$7,$7)`,
      [customer, company, reporter, team, otherCustomer, otherCompany, outsider, otherTeam],
    );
    await db.query(
      `INSERT INTO complaint_sla_policy_versions(id,tenant_id,policy_code,version,severity,response_hours,containment_hours,root_cause_hours,closure_hours,effective_at,published_at,canonical_hash,created_by)
       VALUES($1,$2,'MAJOR-STANDARD',1,'MAJOR',4,8,72,240,'2026-01-01','2026-01-01',$3,$4)`,
      [policy, company, hash, approver],
    );
    repository = new PostgresComplaintRepository(db);
  });

  afterAll(async () => {
    await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.close();
  });

  async function createComplaint(number: string, key: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO customer_complaints(
        id,tenant_id,complaint_number,customer_id,sla_policy_version_id,channel,defect_category,severity,
        occurred_at,reported_at,description,customer_request,initial_snapshot,response_due_at,
        containment_due_at,root_cause_due_at,closure_due_at,reported_by,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,$3,$4,$5,'CUSTOMER_SERVICE','PILE_HEIGHT','MAJOR','2026-08-01 00:00Z','2026-08-02 00:00Z',
        'Customer reports pile height outside the approved specification','Investigate and replace',
        '{"source":"customer"}','2026-08-02 04:00Z','2026-08-02 08:00Z','2026-08-05 00:00Z','2026-08-12 00:00Z',$6,$7,$8,$9)`,
      [id, company, number, customer, policy, reporter, randomUUID(), key, hash],
    );
    return id;
  }

  async function addComplaintEvent(
    complaintId: string,
    sequence: number,
    state: string,
    actor: string,
    key: string,
  ): Promise<void> {
    await db.query(
      `INSERT INTO customer_complaint_events(tenant_id,complaint_id,sequence,state,reason,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,$3,$4,'state evidence','{}',$5,$6,$7,$8,$9)`,
      [company, complaintId, sequence, state, actor, sequence - 1, randomUUID(), key, hash],
    );
  }

  it('only offers delivered, owned shipment sources and rejects arbitrary complaint source IDs', async () => {
    const context = {
      actor: { companyId: company, employeeId: reporter },
      scopes: ['COMPANY'] as const,
      anchors: [],
    };
    expect(await repository.listSourceOptions(context)).toEqual([]);
    const before = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM customer_complaints WHERE tenant_id=$1',
      [company],
    );
    await expect(
      repository.createComplaint(
        {
          complaintNumber: 'CMP-UNKNOWN-SHIPMENT',
          customerId: customer,
          shipmentId: randomUUID(),
          slaPolicyVersionId: policy,
          channel: 'CUSTOMER_SERVICE',
          defectCategory: 'OTHER',
          severity: 'MAJOR',
          occurredAt: '2026-08-20T08:00:00.000Z',
          reportedAt: '2026-08-21T08:00:00.000Z',
          description: 'Unknown shipment must never become a complaint source',
          customerRequest: 'Check source access',
          initialSnapshot: { customerReference: 'CMP-UNKNOWN-SHIPMENT' },
          idempotencyKey: 'complaint-unknown-shipment',
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      repository.createComplaint(
        {
          complaintNumber: 'CMP-UNLINKED-LOT',
          customerId: customer,
          inventoryLotId: randomUUID(),
          slaPolicyVersionId: policy,
          channel: 'CUSTOMER_SERVICE',
          defectCategory: 'OTHER',
          severity: 'MAJOR',
          occurredAt: '2026-08-20T08:00:00.000Z',
          reportedAt: '2026-08-21T08:00:00.000Z',
          description: 'Lot IDs require a linked delivered shipment source',
          customerRequest: 'Check source access',
          initialSnapshot: { customerReference: 'CMP-UNLINKED-LOT' },
          idempotencyKey: 'complaint-unlinked-lot',
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const after = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM customer_complaints WHERE tenant_id=$1',
      [company],
    );
    expect(after.rows).toEqual(before.rows);
  });

  it('preserves existing complaint paging and SLA access on the production bridge', async () => {
    const complaint = await createComplaint('CMP-BRIDGE', 'bridge-complaint');
    await addComplaintEvent(complaint, 1, 'REPORTED', reporter, 'bridge-reported');
    const authorization: AuthorizationContext = {
      actor: { companyId: company, employeeId: reporter },
      permissions: new Map([
        ['complaint:read', { scopes: ['COMPANY'], fields: null }],
        ['complaint-sla:read', { scopes: ['COMPANY'], fields: null }],
      ]),
    };
    const scope = {
      authorization,
      dependencies: { complaints: repository, commercial: {} } as unknown as ApiDependencies,
      correlationId: randomUUID(),
    };
    for (const pathname of [
      '/api/v1/complaints',
      `/api/v1/complaints/${complaint}`,
      '/api/v1/complaint-sla-policies',
    ]) {
      const request = { method: 'GET', pathname };
      let legacy;
      for (const attempt of complaintsAttempts({ ...scope, context: authorization, request })) {
        if (attempt.kind !== 'pending') throw new Error('Unexpected complaint route attempt');
        legacy = attempt.project(await attempt.pending);
        if (legacy) break;
      }
      expect(legacy?.statusCode).toBe(200);
      expect(await dispatchFastifyRouteGroup(request, scope)).toEqual(
        JSON.parse(JSON.stringify(legacy)),
      );
    }
    expect(
      (
        await dispatchFastifyRouteGroup(
          {
            method: 'GET',
            pathname: '/api/v1/complaints',
            query: { limit: '1', query: 'CMP-BRIDGE' },
          },
          scope,
        )
      )?.body,
    ).toMatchObject({ items: [{ id: complaint }], nextCursor: null });
  });

  it('enforces tenant relationships, command identity, versions, and complaint state gates', async () => {
    await expect(
      db.query(
        `INSERT INTO customer_complaints(
          tenant_id,complaint_number,customer_id,sla_policy_version_id,channel,defect_category,severity,occurred_at,reported_at,
          description,customer_request,initial_snapshot,response_due_at,containment_due_at,root_cause_due_at,closure_due_at,
          reported_by,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,'CROSS-TENANT',$2,$3,'EMAIL','OTHER','MAJOR',now(),now(),'Cross tenant complaint is invalid','Investigate','{}',now(),now(),now(),now(),$4,$5,'cross-tenant',$6)`,
        [company, otherCustomer, policy, reporter, randomUUID(), hash],
      ),
    ).rejects.toThrow();

    const complaint = await createComplaint('CMP-1', 'complaint-1');
    await expect(createComplaint('CMP-1-REPLAY', 'complaint-1')).rejects.toThrow(
      /unique|duplicate/iu,
    );
    await expect(
      addComplaintEvent(complaint, 1, 'TRIAGED', investigator, 'complaint-wrong-start'),
    ).rejects.toThrow(/begin at REPORTED version 0/u);
    await addComplaintEvent(complaint, 1, 'REPORTED', reporter, 'complaint-reported');
    await expect(
      addComplaintEvent(complaint, 2, 'CLOSED', approver, 'complaint-illegal-close'),
    ).rejects.toThrow(/illegal complaint transition/u);
    await addComplaintEvent(complaint, 2, 'TRIAGED', investigator, 'complaint-triaged');
    await expect(
      db.query(
        `INSERT INTO customer_complaint_events(tenant_id,complaint_id,sequence,state,reason,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,3,'INVESTIGATING','wrong expected version','{}',$3,0,$4,'complaint-version-conflict',$5)`,
        [company, complaint, investigator, randomUUID(), hash],
      ),
    ).rejects.toThrow(/version conflict/u);
    await addComplaintEvent(complaint, 3, 'INVESTIGATING', investigator, 'complaint-investigating');
    await expect(
      addComplaintEvent(complaint, 4, 'CLOSED', reporter, 'complaint-self-close'),
    ).rejects.toThrow(/reporter cannot close own complaint/u);
    await expect(
      addComplaintEvent(complaint, 4, 'CLOSED', approver, 'complaint-unverified-close'),
    ).rejects.toThrow(/direct complaint closure requires structured investigation evidence/u);
  });

  it('requires structured root cause and separates NCR investigation from disposition approval', async () => {
    const complaint = await createComplaint('CMP-2', 'complaint-2');
    await addComplaintEvent(complaint, 1, 'REPORTED', reporter, 'complaint-2-reported');
    await addComplaintEvent(complaint, 2, 'TRIAGED', investigator, 'complaint-2-triaged');
    await addComplaintEvent(
      complaint,
      3,
      'INVESTIGATING',
      investigator,
      'complaint-2-investigating',
    );
    const ncr = randomUUID();
    await db.query(
      `INSERT INTO nonconformance_reports(id,tenant_id,ncr_number,complaint_id,defect_type,affected_scope,responsible_organization_id,investigator_id,created_by,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,'NCR-1',$3,'Pile height','Customer shipment',$4,$5,$6,$7,'ncr-1',$8)`,
      [ncr, company, complaint, team, investigator, reporter, randomUUID(), hash],
    );
    const addNcrEvent = async (
      sequence: number,
      state: string,
      key: string,
      extra = '',
      values: unknown[] = [],
    ) =>
      db.query(
        `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash${extra ? ',root_cause_method,disposition,approved_by' : ''})
         VALUES($1,$2,$3,$4,'NCR evidence','{}','{}',$5,$6,$7,$8,$9${extra})`,
        [
          company,
          ncr,
          sequence,
          state,
          investigator,
          sequence - 1,
          randomUUID(),
          key,
          hash,
          ...values,
        ],
      );
    await addNcrEvent(1, 'OPEN', 'ncr-open');
    await expect(addNcrEvent(2, 'ROOT_CAUSE_CONFIRMED', 'ncr-skip')).rejects.toThrow(
      /illegal NCR transition/u,
    );
    await addNcrEvent(2, 'CONTAINED', 'ncr-contained');
    await expect(addNcrEvent(3, 'ROOT_CAUSE_CONFIRMED', 'ncr-empty-root')).rejects.toThrow(
      /structured analysis/u,
    );
    await db.query(
      `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause_method,root_cause,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,3,'ROOT_CAUSE_CONFIRMED','Analysis complete','FIVE_WHY','{"cause":"tufting setup"}','{}',$3,2,$4,'ncr-root',$5)`,
      [company, ncr, investigator, randomUUID(), hash],
    );
    await expect(
      db.query(
        `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause,evidence,actor_id,approved_by,disposition,expected_version,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,4,'DISPOSITIONED','Disposition','{}','{"approval":"self"}',$3,$3,'REWORK',3,$4,'ncr-self-approve',$5)`,
        [company, ncr, investigator, randomUUID(), hash],
      ),
    ).rejects.toThrow(/investigator cannot approve own disposition/u);
    await db.query(
      `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause,evidence,actor_id,approved_by,disposition,expected_version,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,4,'DISPOSITIONED','Approved disposition','{}','{"approval":"independent"}',$3,$3,'REWORK',3,$4,'ncr-approved',$5)`,
      [company, ncr, approver, randomUUID(), hash],
    );
    await expect(
      db.query("UPDATE nonconformance_reports SET affected_scope='Changed' WHERE id=$1", [ncr]),
    ).rejects.toThrow(/immutable/u);
    await expect(db.query('DELETE FROM ncr_events WHERE ncr_id=$1', [ncr])).rejects.toThrow(
      /immutable/u,
    );
    const readContext = {
      actor: { companyId: company, employeeId: owner },
      scopes: ['COMPANY'] as const,
      anchors: [],
    };
    expect((await repository.listCapaWork({ limit: 100 }, readContext)).items).toEqual([]);
    expect(await repository.getCapaWork(ncr, readContext)).toBeNull();
    const pending = await repository.listCapaWork({ limit: 100 }, readContext, readContext);
    expect(pending.items).toHaveLength(1);
    expect(pending.items[0]).toMatchObject({
      id: ncr,
      ncrNumber: 'NCR-1',
      state: 'PENDING_CAPA',
      targetAt: null,
      complaint: { id: complaint, version: 3, severity: 'MAJOR' },
      ncr: {
        id: ncr,
        state: 'DISPOSITIONED',
        version: 4,
        rootCause: { summary: 'tufting setup' },
      },
      capa: null,
    });
  });

  it('hides depth-2 sub-team complaints from a TEAM anchor (A1-P1-1)', async () => {
    // The complaint scope predicate rides on the customer ownership columns
    // (cu.owner_organization_id): a customer owned by the depth-2 sub-team must
    // stay invisible behind the depth<=1 TEAM anchor.
    const subCustomer = randomUUID();
    await db.query(
      `INSERT INTO customers(id,tenant_id,customer_number,name,normalized_name,status,owner_id,owner_organization_id,created_by,updated_by) VALUES
       ($1,$2,'C-SUB','Sub Customer','sub customer','ACTIVE',$3,$4,$3,$3)`,
      [subCustomer, company, subOwner, subSubTeam],
    );
    const subContext = {
      actor: { companyId: company, employeeId: subOwner },
      scopes: ['COMPANY'] as const,
      anchors: [],
    };
    const created = await repository.createComplaint(
      {
        complaintNumber: 'CMP-DEPTH-1',
        customerId: subCustomer,
        slaPolicyVersionId: policy,
        channel: 'CUSTOMER_SERVICE',
        defectCategory: 'COLOUR_DIFFERENCE',
        severity: 'MAJOR',
        occurredAt: '2026-08-20T08:00:00.000Z',
        reportedAt: '2026-08-21T08:00:00.000Z',
        description: 'Sub-team complaint used to verify the TEAM depth gate',
        customerRequest: 'Verify the depth gate',
        initialSnapshot: { customerReference: 'CMP-DEPTH-1' },
        idempotencyKey: 'repo-complaint-depth',
      },
      subContext,
      randomUUID(),
    );
    const teamAnchor = {
      actor: { companyId: company, employeeId: investigator },
      scopes: ['TEAM'] as const,
      anchors: [{ scope: 'TEAM' as const, organizationId: team }],
    };
    // The depth-1 complaint of the investigator's own team stays visible while
    // the depth-2 sub-team complaint is now hidden (previously leaked).
    const visible = await repository.list({ limit: 50 }, teamAnchor);
    expect(visible.items.some((item) => item.id === created.id)).toBe(false);
  });

  it('requires completed CAPA actions and an independent verifier', async () => {
    const complaint = await createComplaint('CMP-3', 'complaint-3');
    const ncr = randomUUID(),
      action = randomUUID();
    await addComplaintEvent(complaint, 1, 'REPORTED', reporter, 'complaint-3-reported');
    await addComplaintEvent(complaint, 2, 'TRIAGED', investigator, 'complaint-3-triaged');
    await addComplaintEvent(
      complaint,
      3,
      'INVESTIGATING',
      investigator,
      'complaint-3-investigating',
    );
    await db.query(
      `INSERT INTO nonconformance_reports(id,tenant_id,ncr_number,complaint_id,defect_type,affected_scope,responsible_organization_id,investigator_id,created_by,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,'NCR-2',$3,'Backing','Production lot',$4,$5,$6,$7,'ncr-2',$8)`,
      [ncr, company, complaint, team, investigator, reporter, randomUUID(), hash],
    );
    await db.query(
      `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash) VALUES
       ($1,$2,1,'OPEN','Opened','{}','{}',$3,0,$4,'ncr-2-open',$5)`,
      [company, ncr, investigator, randomUUID(), hash],
    );
    await addComplaintEvent(complaint, 4, 'NCR_OPEN', approver, 'complaint-3-ncr-open');
    await db.query(
      `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,2,'CONTAINED','Contained','{}','{}',$3,1,$4,'ncr-2-contained',$5)`,
      [company, ncr, investigator, randomUUID(), hash],
    );
    await db.query(
      `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause_method,root_cause,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,3,'ROOT_CAUSE_CONFIRMED','Root cause','FISHBONE','{"cause":"process control"}','{}',$3,2,$4,'ncr-2-root',$5)`,
      [company, ncr, investigator, randomUUID(), hash],
    );
    await db.query(
      `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause,evidence,actor_id,approved_by,disposition,expected_version,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,4,'DISPOSITIONED','Disposition approved','{}','{"approval":"independent"}',$3,$3,'REWORK',3,$4,'ncr-2-disposition',$5)`,
      [company, ncr, approver, randomUUID(), hash],
    );
    // Use the same valid dispositioned NCR to isolate the date CHECK from lifecycle guards.
    const boundaryInsert = (client: SqlClient, microseconds: number) =>
      client.query<{ valid: boolean; difference: string }>(
        `INSERT INTO capa_cases(tenant_id,capa_number,ncr_id,owner_id,target_at,created_at,risk_level,root_cause_snapshot,created_by,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,$3,$4,timestamptz '2030-01-01 00:00:00Z'+$7*interval '1 microsecond',timestamptz '2030-01-01 08:00:00+08','MAJOR','{"cause":"process control"}',$4,$5,$2,$6)
       RETURNING target_at>created_at valid,extract(epoch FROM(target_at-created_at))::text difference`,
        [
          company,
          `date-boundary-${String(microseconds)}`,
          ncr,
          owner,
          randomUUID(),
          hash,
          microseconds,
        ],
      );
    for (const microseconds of [-1, 0])
      await expect(boundaryInsert(db, microseconds)).rejects.toMatchObject({
        code: '23514',
        constraint: 'capa_cases_target_check',
      });
    await db.transaction(async (tx) => {
      await tx.query('SAVEPOINT date_boundary');
      const result = await boundaryInsert(tx, 1);
      expect(result.rows[0]?.valid).toBe(true);
      expect(Number(result.rows[0]?.difference)).toBe(0.000001);
      await tx.query('ROLLBACK TO SAVEPOINT date_boundary');
    });
    const createInput = {
      capaNumber: 'CAPA-1',
      ncrId: ncr,
      ownerId: owner,
      targetAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      riskLevel: 'MAJOR' as const,
      complaintExpectedVersion: 4,
      evidence: { disposition: 'independent' },
      idempotencyKey: 'capa-1',
    };
    const createContext = {
      actor: { companyId: company, employeeId: owner },
      scopes: ['COMPANY'] as const,
      anchors: [],
    };
    await expect(
      repository.createCapa(
        createInput,
        {
          ...createContext,
          actor: { companyId: otherCompany, employeeId: outsider },
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    const outsideTeamRequest = randomUUID();
    await expect(
      repository.createCapa(
        createInput,
        {
          actor: { companyId: company, employeeId: subOwner },
          scopes: ['TEAM'],
          anchors: [{ scope: 'TEAM', organizationId: subSubTeam }],
        },
        outsideTeamRequest,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    const wrongSnapshotRequest = randomUUID();
    await expect(
      repository.createCapa(
        { ...createInput, rootCauseSnapshot: { conclusion: 'different cause' } },
        createContext,
        wrongSnapshotRequest,
      ),
    ).rejects.toThrow(/root cause snapshot must match confirmed NCR evidence/u);
    const rejectedWrites = await db.query(
      `SELECT
         (SELECT count(*)::int FROM capa_cases WHERE tenant_id=$1 AND ncr_id=$2) AS cases,
         (SELECT count(*)::int FROM capa_events WHERE correlation_id=ANY($3::uuid[])) AS capa_events,
         (SELECT count(*)::int FROM customer_complaint_events WHERE correlation_id=ANY($3::uuid[])) AS complaint_events,
         (SELECT count(*)::int FROM audit_events WHERE correlation_id=ANY($3::uuid[])) AS audit_events,
         (SELECT count(*)::int FROM domain_event_outbox WHERE correlation_id=ANY($3::uuid[])) AS outbox_events`,
      [company, ncr, [outsideTeamRequest, wrongSnapshotRequest]],
    );
    expect(rejectedWrites.rows).toEqual([
      { cases: 0, capa_events: 0, complaint_events: 0, audit_events: 0, outbox_events: 0 },
    ]);
    const legacyCreateInput = { ...createInput, rootCauseSnapshot: { cause: 'process control' } };
    await db.transaction(async (tx) => {
      // Roll back the legacy-first scenario so the same NCR can also prove omitted-first replay.
      await tx.query('SAVEPOINT legacy_capa_create');
      const legacyRepository = new PostgresComplaintRepository({
        query: tx.query.bind(tx),
        transaction: async (work) => work(tx),
      });
      const legacy = await legacyRepository.createCapa(
        legacyCreateInput,
        createContext,
        randomUUID(),
      );
      const replay = await legacyRepository.createCapa(createInput, createContext, randomUUID());
      expect(typeof legacy.id).toBe('string');
      expect(replay).toMatchObject({ id: legacy.id, replayed: true });
      await tx.query('ROLLBACK TO SAVEPOINT legacy_capa_create');
    });
    const created = await repository.createCapa(createInput, createContext, randomUUID());
    const capa = created.id;
    if (typeof capa !== 'string') throw new Error('Expected CAPA identifier');
    const snapshot = await db.query(
      'SELECT root_cause_snapshot FROM capa_cases WHERE tenant_id=$1 AND id=$2',
      [company, capa],
    );
    expect(snapshot.rows).toEqual([{ root_cause_snapshot: { cause: 'process control' } }]);
    await expect(
      repository.createCapa(legacyCreateInput, createContext, randomUUID()),
    ).resolves.toMatchObject({ id: capa, replayed: true });
    const addCapaEvent = (sequence: number, state: string, key: string) =>
      db.query(
        `INSERT INTO capa_events(tenant_id,capa_id,sequence,state,reason,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,$3,$4,'CAPA evidence','{}',$5,$6,$7,$8,$9)`,
        [company, capa, sequence, state, owner, sequence - 1, randomUUID(), key, hash],
      );
    await db.query(
      `INSERT INTO capa_actions(id,tenant_id,capa_id,action_type,description,owner_id,due_at,created_by,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,$3,'CORRECTIVE','Reset tufting process controls',$4,statement_timestamp()+interval '15 days',$4,$5,'capa-action-1',$6)`,
      [action, company, capa, owner, randomUUID(), hash],
    );
    const verify = (actor: string, key: string) =>
      db.query(
        `INSERT INTO capa_verifications(tenant_id,capa_id,verifier_id,verified_at,standard,sample_scope,observation_until,result,evidence,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,$3,statement_timestamp(),'Internal CAPA standard','Three production lots',statement_timestamp(),'PASSED','{"report":"CAPA-VERIFY-1"}',$4,$5,$6)`,
        [company, capa, actor, randomUUID(), key, hash],
      );
    await expect(verify(verifier, 'verify-too-early')).rejects.toThrow(
      /all actions complete and ready state/u,
    );
    await addCapaEvent(2, 'ACTIONS_IN_PROGRESS', 'capa-in-progress');
    await expect(verify(verifier, 'verify-incomplete')).rejects.toThrow(
      /all actions complete and ready state/u,
    );
    await expect(
      db.query(
        `INSERT INTO capa_action_completions(tenant_id,capa_action_id,completed_by,completed_at,evidence,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,$3,now(),'{}',$4,'cross-tenant-completion',$5)`,
        [otherCompany, action, outsider, randomUUID(), hash],
      ),
    ).rejects.toThrow();
    await expect(addCapaEvent(3, 'READY_FOR_VERIFICATION', 'capa-ready-too-early')).rejects.toThrow(
      /readiness requires completed actions/u,
    );
    await db.query(
      `INSERT INTO capa_action_completions(tenant_id,capa_action_id,completed_by,completed_at,evidence,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,$3,now(),'{"result":"implemented"}',$4,'completion-1',$5)`,
      [company, action, owner, randomUUID(), hash],
    );
    await addCapaEvent(3, 'READY_FOR_VERIFICATION', 'capa-ready');
    await expect(verify(owner, 'verify-self')).rejects.toThrow(
      /CAPA owner, creator, or investigator cannot verify effectiveness/u,
    );
    await verify(verifier, 'verify-independent');
    await expect(verify(verifier, 'verify-independent')).rejects.toThrow(/unique|duplicate/iu);
    const workContext = {
      actor: { companyId: company, employeeId: verifier },
      scopes: ['COMPANY'] as const,
      anchors: [],
    };
    const list = await repository.listCapaWork({ limit: 100 }, workContext);
    const listed = list.items.find((item) => item.id === ncr);
    expect(listed?.capa).toMatchObject({
      id: capa,
      capaNumber: 'CAPA-1',
      state: 'READY_FOR_VERIFICATION',
    });
    expect(listed?.capa).not.toHaveProperty('actions');
    expect(listed?.capa).not.toHaveProperty('verifications');
    expect(listed).not.toHaveProperty('customerName');
    expect(listed).not.toHaveProperty('description');
    const detail = await repository.getCapaWork(ncr, workContext);
    expect(detail?.capa).toMatchObject({ id: capa });
    const detailCapa = detail?.capa as Record<string, unknown> | undefined;
    const actions = detailCapa?.actions as Record<string, unknown>[] | undefined;
    const completion = actions?.[0]?.completion as Record<string, unknown> | null;
    expect(actions?.[0]).toMatchObject({
      id: action,
      description: 'Reset tufting process controls',
    });
    expect(completion?.evidenceText).toBe('implemented');
    expect(typeof completion?.id).toBe('string');
    expect(detailCapa?.verifications).toMatchObject([
      { result: 'PASSED', evidenceText: 'CAPA-VERIFY-1' },
    ]);
    const bridgeScope = {
      authorization: {
        actor: workContext.actor,
        // Deliberately no complaint:read and no capa:manage.
        permissions: new Map([['capa:read', { scopes: ['COMPANY'], fields: null }]]),
      } as unknown as AuthorizationContext,
      dependencies: { complaints: repository, commercial: {} } as unknown as ApiDependencies,
      correlationId: randomUUID(),
    };
    const detailResponse = await dispatchFastifyRouteGroup(
      { method: 'GET', pathname: `/api/v1/capa-work/${ncr}` },
      bridgeScope,
    );
    expect(detailResponse?.statusCode).toBe(200);
    expect(detailResponse?.body).toMatchObject({ id: ncr, capa: { actions: [{ id: action }] } });
    expect(detailResponse?.body).not.toHaveProperty('customerName');
    await addCapaEvent(4, 'VERIFIED', 'capa-verified');
    await addComplaintEvent(complaint, 6, 'VERIFIED', verifier, 'complaint-3-verified');
    await expect(
      addComplaintEvent(complaint, 7, 'CLOSED', approver, 'complaint-3-close-too-early'),
    ).rejects.toThrow(/complaint closure requires closed NCR and CAPA/u);
    await addCapaEvent(5, 'CLOSED', 'capa-closed');
    await db.query(
      `INSERT INTO ncr_events(tenant_id,ncr_id,sequence,state,reason,root_cause,evidence,actor_id,expected_version,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,5,'CLOSED','Verified CAPA archived','{}','{"verification":"CAPA-VERIFY-1"}',$3,4,$4,'ncr-2-closed',$5)`,
      [company, ncr, approver, randomUUID(), hash],
    );
    await addComplaintEvent(complaint, 7, 'CLOSED', approver, 'complaint-3-closed');
    await expect(
      db.query('UPDATE capa_actions SET description=$1 WHERE id=$2', ['Changed', action]),
    ).rejects.toThrow(/immutable/u);
  });

  it('pages complaints and preserves deterministic mixed batch triage replay', async () => {
    const context = {
      actor: { companyId: company, employeeId: investigator },
      scopes: ['COMPANY'] as const,
      anchors: [],
    };
    const create = (number: string, key: string) =>
      repository.createComplaint(
        {
          complaintNumber: number,
          customerId: customer,
          slaPolicyVersionId: policy,
          channel: 'CUSTOMER_SERVICE',
          defectCategory: 'COLOUR_DIFFERENCE',
          severity: 'MAJOR',
          occurredAt: '2026-08-20T08:00:00.000Z',
          reportedAt: '2026-08-21T08:00:00.000Z',
          description: 'Customer reports a visible colour difference between delivered rolls',
          customerRequest: 'Investigate root cause and provide corrective action',
          initialSnapshot: { customerReference: number },
          idempotencyKey: key,
        },
        context,
        randomUUID(),
      );
    const first = await create('CMP-BATCH-1', 'repo-complaint-1');
    const second = await create('CMP-BATCH-2', 'repo-complaint-2');
    if (typeof first.id !== 'string' || typeof second.id !== 'string') {
      throw new Error('Expected complaint identifiers');
    }
    const pageOne = await repository.list({ limit: 1, query: 'CMP-BATCH' }, context);
    expect(pageOne.items).toHaveLength(1);
    expect(pageOne.nextCursor).toBeTypeOf('string');
    if (!pageOne.nextCursor) throw new Error('Expected a second complaint page');
    const pageTwo = await repository.list(
      { limit: 1, query: 'CMP-BATCH', cursor: pageOne.nextCursor },
      context,
    );
    expect(pageTwo.items).toHaveLength(1);
    expect(pageTwo.nextCursor).toBeNull();
    const mixed = await repository.batchTriage(
      {
        batchKey: 'repo-batch-1',
        items: [
          {
            id: first.id,
            expectedVersion: 1,
            assignedTo: investigator,
            reason: 'Assign first complaint for investigation',
          },
          {
            id: second.id,
            expectedVersion: 99,
            assignedTo: investigator,
            reason: 'This row carries a stale expected version',
          },
        ],
      },
      context,
      randomUUID(),
    );
    expect(mixed).toMatchObject({ requested: 2, succeeded: 1, rejected: 1, failed: 0 });
    const replay = await repository.batchTriage(
      {
        batchKey: 'repo-batch-1',
        items: [
          {
            id: first.id,
            expectedVersion: 1,
            assignedTo: investigator,
            reason: 'Assign first complaint for investigation',
          },
          {
            id: second.id,
            expectedVersion: 99,
            assignedTo: investigator,
            reason: 'This row carries a stale expected version',
          },
        ],
      },
      context,
      randomUUID(),
    );
    expect(replay).toEqual(mixed);
    expect(
      (
        await db.query(
          "SELECT count(*)::int n FROM audit_events WHERE organization_id=$1 AND action='complaint.batch-triaged'",
          [company],
        )
      ).rows[0],
    ).toEqual({ n: 1 });
  });
  it('limits investigation state transitions to coordinators while preserving the assigned investigator', async () => {
    const http = await ownedHttpApi({ db, schema });
    try {
      const coordinator = await http.user(reporter, company);
      await coordinator.grant(
        ['complaint:create', 'complaint:read', 'complaint:triage', 'complaint:assign'],
        ['COMPANY'],
      );
      const investigatorUser = await http.user(investigator, company);
      await investigatorUser.grant(['complaint:read', 'ncr:read', 'ncr:manage'], ['COMPANY']);
      const write = async (
        user: Awaited<ReturnType<typeof http.user>>,
        path: string,
        payload: Record<string, unknown>,
        keyName: 'idempotencyKey' | 'batchKey' = 'idempotencyKey',
      ) => {
        const uuid = randomUUID();
        const rejected = await user.request(path, 'POST', { ...payload, [keyName]: uuid });
        expect(rejected.status).toBe(400);
        expect(await rejected.json()).toMatchObject({
          error: { message: 'Code must be 1-64 uppercase letters, digits, underscore, or hyphen' },
        });
        return user.request(path, 'POST', { ...payload, [keyName]: `CMP-${uuid.toUpperCase()}` });
      };
      const created = await write(coordinator, '/api/v1/complaints', {
        complaintNumber: 'CMP-HTTP',
        customerId: customer,
        slaPolicyVersionId: policy,
        channel: 'EMAIL',
        defectCategory: 'OTHER',
        severity: 'MAJOR',
        occurredAt: '2026-08-01T00:00:00.000Z',
        reportedAt: '2026-08-02T00:00:00.000Z',
        description: 'Customer reports quality variance',
        customerRequest: 'Investigate',
        initialSnapshot: { customerReference: 'E-CMP' },
      });
      expect(created.status).toBe(201);
      const createdRow = (await created.json()) as { id: string; state: string };
      expect(createdRow).toMatchObject({ state: 'REPORTED' });
      const detail = await coordinator.request(`/api/v1/complaints/${createdRow.id}`);
      expect(detail.status).toBe(200);
      const row = (await detail.json()) as { id: string; version: number; state: string };
      expect(row).toMatchObject({ id: createdRow.id, version: 1, state: 'REPORTED' });
      const assigned = await write(
        coordinator,
        '/api/v1/complaints/batch-triage',
        {
          items: [
            {
              id: row.id,
              expectedVersion: row.version,
              assignedTo: investigator,
              reason: 'Assign real investigation',
            },
          ],
        },
        'batchKey',
      );
      expect(assigned.status).toBe(200);
      expect(await assigned.json()).toMatchObject({ succeeded: 1 });
      const afterAssignment = await db.query<{ state: string; assigned_to: string | null }>(
        'SELECT state,assigned_to FROM customer_complaint_effective_states WHERE tenant_id=$1 AND complaint_id=$2',
        [company, row.id],
      );
      expect(afterAssignment.rows).toEqual([{ state: 'TRIAGED', assigned_to: investigator }]);
      const investigatorDenied = await investigatorUser.request(
        `/api/v1/complaints/${row.id}/investigate`,
        'POST',
        {
          expectedVersion: 2,
          reason: 'The assignee cannot change coordination state without complaint:triage',
          evidence: { reference: 'E-INVESTIGATOR-DENIED' },
          idempotencyKey: `CMP-${randomUUID().toUpperCase()}`,
        },
      );
      expect(investigatorDenied.status).toBe(403);
      expect(await investigatorDenied.json()).toMatchObject({ error: { code: 'forbidden' } });
      const deniedRequestId = investigatorDenied.headers.get('x-correlation-id');
      expect(deniedRequestId).toMatch(/^[0-9a-f-]{36}$/iu);
      const deniedReceipts = await db.query(
        "SELECT id FROM audit_events WHERE action='complaint.investigating' AND target_id=$1 AND correlation_id=$2 AND outcome='SUCCESS'",
        [row.id, deniedRequestId],
      );
      expect(deniedReceipts.rows).toEqual([]);
      const unchanged = await db.query<{ state: string; assigned_to: string | null }>(
        'SELECT state,assigned_to FROM customer_complaint_effective_states WHERE tenant_id=$1 AND complaint_id=$2',
        [company, row.id],
      );
      expect(unchanged.rows).toEqual([{ state: 'TRIAGED', assigned_to: investigator }]);
      const updated = await write(coordinator, `/api/v1/complaints/${row.id}/investigate`, {
        expectedVersion: 2,
        reason:
          'Coordinator follows up the assigned investigator and starts the investigation phase',
        evidence: { reference: 'E-COORDINATOR-INVESTIGATION-START' },
      });
      expect(updated.status).toBe(201);
      expect(await updated.json()).toMatchObject({ state: 'INVESTIGATING', version: 3 });
      const coordinatorRequestId = updated.headers.get('x-correlation-id');
      expect(coordinatorRequestId).toMatch(/^[0-9a-f-]{36}$/iu);
      const coordinatorReceipt = await db.query<{ id: string }>(
        "SELECT id FROM audit_events WHERE action='complaint.investigating' AND target_id=$1 AND correlation_id=$2 AND outcome='SUCCESS'",
        [row.id, coordinatorRequestId],
      );
      expect(coordinatorReceipt.rows).toHaveLength(1);
      const finalState = await db.query<{ state: string; assigned_to: string | null }>(
        'SELECT state,assigned_to FROM customer_complaint_effective_states WHERE tenant_id=$1 AND complaint_id=$2',
        [company, row.id],
      );
      expect(finalState.rows).toEqual([{ state: 'INVESTIGATING', assigned_to: investigator }]);
    } finally {
      await http.close();
    }
  }, 20_000);
});
