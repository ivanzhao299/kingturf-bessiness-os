import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, type SqlClient } from '@kingturf/database';
import type { AuthorizationContext, ObjectAccessAuthorizer, ObjectStorage } from '@kingturf/domain';
import { PostgresEmployeeRepository } from '../src/repositories.js';
import { PostgresBusinessDocumentRepository } from '../src/business-document-repositories.js';
import { PostgresBusinessDocumentArchiveRepository } from '../src/business-document-archive-repositories.js';
import {
  businessDocumentListReadRoutes,
  projectBusinessDocumentDetail,
} from '../src/routes/business-document-reads.js';
import { dispatchRoutes } from '../src/routes/types.js';
import {
  InProcessEventDispatcher,
  EmployeeObjectInstanceResolver,
  PostgresAttachmentRepository,
  PostgresBusinessObjectRepository,
  PostgresEventRepository,
  PostgresTransactionalEventPublisher,
  PostgresNotificationRepository,
  PostgresRegistryObjectAccessAuthorizer,
} from '../src/foundation-repositories.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; foundation PostgreSQL tests may not be skipped');

describe('JTF-P0-E12..E15 PostgreSQL acceptance', () => {
  const schema = `foundation_${randomUUID().replaceAll('-', '')}`;
  const company = randomUUID(),
    otherCompany = randomUUID(),
    organization = randomUUID(),
    restrictedOrganization = randomUUID(),
    otherOrganization = randomUUID();
  const employee = randomUUID(),
    recipient = randomUUID(),
    restrictedRecipient = randomUUID(),
    outsider = randomUUID();
  const customer = randomUUID();
  const actor = { companyId: company, employeeId: employee } as const;
  let admin: Database, db: Database;
  let failStorageDelete = false;
  const objects = new Map<string, Uint8Array>();
  const storage: ObjectStorage = {
    put(key, bytes) {
      objects.set(key, bytes);
      return Promise.resolve();
    },
    get(key) {
      return Promise.resolve(objects.get(key) ?? null);
    },
    delete(key) {
      if (failStorageDelete) return Promise.reject(new Error('local storage unavailable'));
      objects.delete(key);
      return Promise.resolve();
    },
  };
  const canAccess: ObjectAccessAuthorizer['authorize'] = (type, id, candidate, scopes) =>
    Promise.resolve(
      type === 'employee' &&
        id === recipient &&
        candidate.companyId === company &&
        scopes.includes('COMPANY'),
    );
  const access = {
    authorize: canAccess,
    authorizeInTransaction(
      _tx: SqlClient,
      type: string,
      id: string,
      candidate: typeof actor,
      scopes: readonly import('@kingturf/types').DataScope[],
    ) {
      return canAccess(type, id, candidate, scopes);
    },
  };

  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    db = new Database(scoped.toString());
    await migrate(db);
    await db.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'FOUND','Foundation','COMPANY'),($2,'OTHER','Other','COMPANY')",
      [company, otherCompany],
    );
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$4,'TEAM','Team','TEAM'),($2,$4,'RESTRICTED','Restricted team','TEAM'),($3,$5,'OTHERTEAM','Other team','TEAM')",
      [organization, restrictedOrganization, otherOrganization, company, otherCompany],
    );
    await db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$5,$6,'ACT','Actor','actor@foundation.test'),($2,$5,$6,'REC','Recipient','recipient@foundation.test'),($3,$5,$7,'REST','Restricted','restricted@foundation.test'),($4,$8,$9,'OUT','Outsider','outsider@foundation.test')",
      [
        employee,
        recipient,
        restrictedRecipient,
        outsider,
        company,
        organization,
        restrictedOrganization,
        otherCompany,
        otherOrganization,
      ],
    );
    await db.query(
      "INSERT INTO customers(id,tenant_id,customer_number,name,normalized_name,created_by,updated_by) VALUES($1,$2,'DOC-CUSTOMER','Document Customer','document customer',$3,$3)",
      [customer, company, employee],
    );
  });
  afterAll(async () => {
    await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.close();
  });

  it('creates idempotent tenant inbox records atomically and isolates recipients', async () => {
    const repo = new PostgresNotificationRepository(db),
      correlationId = randomUUID();
    const input = {
      kind: 'generic',
      title: 'Notice',
      message: 'Safe message',
      recipients: [recipient],
      idempotencyKey: 'notice-1',
    };
    const first = await repo.create(input, actor, correlationId, ['COMPANY']);
    expect((await repo.create(input, actor, randomUUID(), ['COMPANY'])).id).toBe(first.id);
    expect(
      (
        await repo.create({ ...input, recipients: [recipient, recipient] }, actor, randomUUID(), [
          'COMPANY',
        ])
      ).id,
    ).toBe(first.id);
    await expect(
      repo.create({ ...input, message: 'Changed' }, actor, randomUUID(), ['COMPANY']),
    ).rejects.toThrow(/different notification/u);
    await expect(
      repo.create({ ...input, recipients: [restrictedRecipient] }, actor, randomUUID(), [
        'COMPANY',
      ]),
    ).rejects.toThrow(/different notification/u);
    await expect(
      repo.create({ ...input, recipients: [outsider] }, actor, randomUUID(), ['COMPANY']),
    ).rejects.toThrow(/outside the granted data scope/u);
    expect(
      (
        await db.query<{ count: string }>(
          'SELECT count(*)::text count FROM notification_recipients WHERE tenant_id=$1 AND notification_id=$2',
          [company, first.id],
        )
      ).rows[0]?.count,
    ).toBe('1');
    // B2（TD-API-003）：仓储 list 统一返回 { items, nextCursor } 分页信封。
    expect(
      (await repo.list({ companyId: company, employeeId: recipient })).items.map((x) => x.id),
    ).toEqual([first.id]);
    expect((await repo.list({ companyId: otherCompany, employeeId: outsider })).items).toEqual([]);
    await repo.setRead(first.id, true, { companyId: company, employeeId: recipient }, randomUUID());
    expect(await repo.unread({ companyId: company, employeeId: recipient })).toBe(0);
    await expect(
      repo.create(
        { ...input, idempotencyKey: 'rollback', recipients: [recipient, outsider] },
        actor,
        randomUUID(),
        ['COMPANY'],
      ),
    ).rejects.toThrow();
    expect(
      (await db.query("SELECT 1 FROM notifications WHERE idempotency_key='rollback'")).rowCount,
    ).toBe(0);
    expect(
      (await db.query('SELECT 1 FROM audit_events WHERE correlation_id=$1', [correlationId]))
        .rowCount,
    ).toBe(1);
    await expect(
      repo.create({ ...input, idempotencyKey: 'self-denied' }, actor, randomUUID(), ['SELF']),
    ).rejects.toThrow(/outside the granted data scope/u);
    await expect(
      repo.create(
        { ...input, recipients: [restrictedRecipient], idempotencyKey: 'anchor-denied' },
        actor,
        randomUUID(),
        [],
        [{ scope: 'TEAM', organizationId: organization }],
      ),
    ).rejects.toThrow(/outside the granted data scope/u);
    expect(
      (
        await repo.create(
          { ...input, idempotencyKey: 'anchor-allowed' },
          actor,
          randomUUID(),
          [],
          [{ scope: 'TEAM', organizationId: organization }],
        )
      ).tenantId,
    ).toBe(company);
  });

  it('drops recipients whose organization is deactivated (A1-P2-1)', async () => {
    const repo = new PostgresNotificationRepository(db);
    // With the strict actor-organization validation restored, a TEAM-scoped
    // notification no longer reaches employees sitting in a deactivated team.
    await db.query('UPDATE organizations SET active=false WHERE id=$1', [organization]);
    try {
      await expect(
        repo.create(
          {
            kind: 'generic',
            title: 'Deactivated',
            message: 'Deactivated organization',
            recipients: [recipient],
            idempotencyKey: 'notice-deactivated',
          },
          actor,
          randomUUID(),
          ['TEAM'],
        ),
      ).rejects.toThrow(/outside the granted data scope/u);
    } finally {
      await db.query('UPDATE organizations SET active=true WHERE id=$1', [organization]);
    }
  });

  it('pins translations and approved customer delivery while exposing only administrator audit data', async () => {
    const repository = new PostgresBusinessDocumentRepository(db),
      context = { actor, scopes: ['COMPANY'] as const };
    const created = await repository.create(
      {
        templateKey: '13-quotes',
        title: 'International customer quotation',
        route: 'quotes',
        customerId: customer,
        content: { body: '受控报价正文' },
      },
      actor,
      randomUUID(),
    );
    await expect(
      repository.createTranslation(
        created.id,
        { expectedVersion: 1, targetLocale: 'en-US' },
        context,
        randomUUID(),
      ),
    ).rejects.toThrow(/not configured/u);
    const translation = await repository.createTranslation(
      created.id,
      {
        expectedVersion: 1,
        targetLocale: 'en-US',
        content: { body: 'Controlled quotation content' },
      },
      context,
      randomUUID(),
    );
    expect(translation).toMatchObject({ targetLocale: 'en-US', status: 'READY' });
    await repository.configureConnector(
      'EMAIL',
      {
        provider: 'RESEND',
        displayName: 'International sales email',
        senderIdentity: 'sales@example.test',
        secretReference: 'KINGTURF_CONNECTOR_EMAIL_TOKEN',
        configuration: { region: 'global' },
        status: 'READY',
        expectedVersion: 0,
      },
      actor,
      randomUUID(),
    );
    if (typeof translation.id !== 'string') {
      throw new Error('expected translation id');
    }
    const sendInput = {
      expectedVersion: 1,
      channel: 'EMAIL',
      recipientName: 'Buyer',
      recipientAddress: 'buyer@example.test',
      subject: 'Quotation',
      message: 'Please review.',
      translationId: translation.id,
      idempotencyKey: 'document-send-integration-1',
    };
    await expect(repository.dispatch(created.id, sendInput, context, randomUUID())).rejects.toThrow(
      /approved version/u,
    );
    await repository.transition(
      created.id,
      { expectedVersion: 1, action: 'SUBMITTED', reason: 'ready for independent review' },
      context,
      randomUUID(),
    );
    await repository.transition(
      created.id,
      { expectedVersion: 1, action: 'APPROVED', reason: 'commercial content approved' },
      { actor: { companyId: company, employeeId: recipient }, scopes: ['COMPANY'] },
      randomUUID(),
    );
    const first = await repository.dispatch(created.id, sendInput, context, randomUUID());
    expect(first).toMatchObject({ channel: 'EMAIL', status: 'QUEUED' });
    expect(await repository.dispatch(created.id, sendInput, context, randomUUID())).toEqual(first);
    const ordinaryReader = await repository.get(created.id, context);
    const deliveryReceipts = ordinaryReader.deliveryReceipts as readonly Record<string, unknown>[];
    const safeReceipt = deliveryReceipts[0];
    expect(safeReceipt?.receiptId).toBe(first.id);
    expect(safeReceipt?.documentVersion).toBe(1);
    expect(safeReceipt?.channel).toBe('EMAIL');
    expect(safeReceipt?.status).toBe('QUEUED');
    expect(ordinaryReader.dispatches).toEqual([]);
    expect(JSON.stringify(deliveryReceipts)).not.toContain('buyer@example.test');
    expect(JSON.stringify(deliveryReceipts)).not.toContain('recipientName');
    await expect(
      repository.dispatch(
        created.id,
        { ...sendInput, subject: 'Changed quotation' },
        context,
        randomUUID(),
      ),
    ).rejects.toThrow(/Idempotency key/u);
    await repository.recordClientActivity(created.id, 'PRINTED', 1, context, randomUUID());
    const full = await repository.get(created.id, { ...context, includeAudit: true });
    expect(full.translations).toHaveLength(1);
    expect(full.dispatches).toHaveLength(1);
    expect(JSON.stringify(full.dispatches)).not.toContain('buyer@example.test');
    const log = await repository.activityLog(actor, { documentId: created.id });
    expect(log.map((item) => item.action)).toEqual(
      expect.arrayContaining([
        'business-document.create',
        'business-document.translation-created',
        'business-document.send-requested',
        'business-document.printed',
      ]),
    );
    expect(log.some((item) => item.actorName === 'Actor')).toBe(true);
  });

  it('projects persisted document detail fields across nested collections', async () => {
    const repository = new PostgresBusinessDocumentRepository(db),
      context = { actor, scopes: ['COMPANY'] as const };
    const created = await repository.create(
      {
        templateKey: '13-quotes',
        title: 'Projection fixture',
        route: 'quotes',
        content: { body: 'controlled body' },
      },
      actor,
      randomUUID(),
    );
    const translation = await repository.createTranslation(
      created.id,
      {
        expectedVersion: 1,
        targetLocale: 'en-US',
        content: { body: 'translated body' },
      },
      context,
      randomUUID(),
    );
    expect(translation.id).toEqual(expect.any(String));
    const full = await repository.get(created.id, { ...context, includeAudit: true });
    const projected = projectBusinessDocumentDetail(full, [
      'title',
      'versions.content',
      'translations.targetLocale',
      'reviewEvents.action',
      'dispatches.channel',
    ]);
    expect(projected).toMatchObject({
      id: created.id,
      title: 'Projection fixture',
      versions: [{ content: { body: 'controlled body' } }],
      translations: [{ targetLocale: 'en-US' }],
    });
    expect(projected).not.toHaveProperty('route');
    expect((projected.versions as Record<string, unknown>[])[0]).not.toHaveProperty(
      'canonicalHash',
    );
    expect((projected.translations as Record<string, unknown>[])[0]).not.toHaveProperty('content');
  });

  it('requires compare-and-swap versions for notification preferences under concurrency', async () => {
    const repo = new PostgresNotificationRepository(db);
    const otherActor = { companyId: otherCompany, employeeId: outsider } as const;
    const created = await repo.setPreference('IN_APP', true, 0, actor, randomUUID());
    expect(created.version).toBe(1);
    await repo.setPreference('IN_APP', false, 0, otherActor, randomUUID());
    await expect(repo.setPreference('IN_APP', false, 0, actor, randomUUID())).rejects.toThrow(
      /version conflict/u,
    );

    const concurrent = await Promise.allSettled([
      repo.setPreference('IN_APP', false, 1, actor, randomUUID()),
      repo.setPreference('IN_APP', true, 1, actor, randomUUID()),
    ]);
    expect(concurrent.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(concurrent.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect((await repo.preferences(actor))[0]?.version).toBe(2);
    expect(await repo.preferences(otherActor)).toEqual([
      { channel: 'IN_APP', enabled: false, version: 1 },
    ]);
    expect(
      (
        await db.query<{ count: string }>(
          "SELECT count(*)::text count FROM audit_events WHERE organization_id=$1 AND actor_id=$2 AND action='notification.preference.update'",
          [company, employee],
        )
      ).rows[0]?.count,
    ).toBe('2');
  });

  it('allows every consumer exactly once and reports counts only for its tenant', async () => {
    const notifications = new PostgresNotificationRepository(db);
    const event = await notifications.create(
      {
        kind: 'event',
        title: 'Event',
        message: 'Message',
        recipients: [recipient],
        idempotencyKey: 'event-1',
      },
      actor,
      randomUUID(),
      ['COMPANY'],
    );
    const events = new PostgresEventRepository(db);
    const seenA: string[] = [],
      seenB: string[] = [];
    await new InProcessEventDispatcher(events, actor, 'consumer-a', (e) => {
      seenA.push(e.eventId);
      return Promise.resolve();
    }).pollOnce('worker-a');
    await new InProcessEventDispatcher(events, actor, 'consumer-b', (e) => {
      seenB.push(e.eventId);
      return Promise.resolve();
    }).pollOnce('worker-b');
    const eventRow = await db.query<{ event_id: string }>(
      'SELECT event_id FROM notifications WHERE id=$1',
      [event.id],
    );
    expect(eventRow.rows[0]).toBeDefined();
    const eventId = eventRow.rows[0]?.event_id;
    if (!eventId) throw new Error('notification event was not linked');
    await expect(events.complete(eventId, actor, 'never-claimed', randomUUID())).rejects.toThrow(
      /not held/u,
    );
    expect(
      (
        await db.query(
          'SELECT 1 FROM event_consumer_checkpoints WHERE tenant_id=$1 AND consumer_name=$2 AND event_id=$3',
          [company, 'never-claimed', eventId],
        )
      ).rowCount,
    ).toBe(0);
    expect(seenA).toContain(eventRow.rows[0]?.event_id);
    expect(seenB).toEqual(seenA);
    await new InProcessEventDispatcher(events, actor, 'consumer-a', (e) => {
      seenA.push(e.eventId);
      return Promise.resolve();
    }).pollOnce('worker-a2');
    expect(new Set(seenA).size).toBe(seenA.length);
    expect(Object.values(await events.counts(company)).reduce((a, b) => a + b, 0)).toBeGreaterThan(
      0,
    );
    expect(Object.values(await events.counts(otherCompany)).reduce((a, b) => a + b, 0)).toBe(0);
    await notifications.create(
      {
        kind: 'other-event',
        title: 'Other tenant event',
        message: 'Isolated',
        recipients: [outsider],
        idempotencyKey: 'other-event-1',
      },
      { companyId: otherCompany, employeeId: outsider },
      randomUUID(),
      ['SELF'],
    );
    const failed = await events.claim(actor, 'consumer-failing', 'reused-worker', 1);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.tenantId).toBe(company);
    const claimAudit = await db.query<{
      actor_id: string;
      organization_id: string;
      correlation_id: string;
      metadata: Record<string, unknown>;
    }>(
      "SELECT actor_id,organization_id,correlation_id,metadata FROM audit_events WHERE action='event.delivery.claim' AND target_id=$1 AND metadata->>'consumer'=$2",
      [failed[0]?.eventId, 'consumer-failing'],
    );
    expect(claimAudit.rows).toEqual([
      {
        actor_id: employee,
        organization_id: company,
        correlation_id: failed[0]?.correlationId,
        metadata: { consumer: 'consumer-failing', worker: 'reused-worker' },
      },
    ]);
    expect(JSON.stringify(claimAudit.rows[0]?.metadata)).not.toContain(failed[0]?.claimToken);
    expect(
      await events.claim(
        { companyId: otherCompany, employeeId: outsider },
        'consumer-failing',
        'other-worker',
        20,
      ),
    ).toHaveLength(1);
    if (!failed[0]) throw new Error('expected a tenant-qualified claim');
    await db.query(
      "UPDATE event_consumer_deliveries SET lease_until=now()-interval '1 second' WHERE tenant_id=$1 AND consumer_name=$2 AND event_id=$3",
      [company, 'consumer-failing', failed[0].eventId],
    );
    const reclaimed = await events.claim(actor, 'consumer-failing', 'reused-worker', 1);
    expect(reclaimed[0]?.claimToken).not.toBe(failed[0].claimToken);
    await expect(
      events.fail(
        failed[0].eventId,
        actor,
        'consumer-failing',
        failed[0].claimToken,
        'stale_handler',
        1,
      ),
    ).rejects.toThrow(/not found/u);
    if (!reclaimed[0]) throw new Error('expected an expired claim to be reclaimed');
    await events.fail(
      reclaimed[0].eventId,
      actor,
      'consumer-failing',
      reclaimed[0].claimToken,
      'safe_code',
      1,
    );
    expect((await events.counts(company)).DEAD_LETTER).toBe(1);
    await expect(events.claim(actor, '', 'worker')).rejects.toThrow(/consumer/u);
    await expect(events.claim(actor, 'consumer', 'worker', 0)).rejects.toThrow(/limit/u);
    await expect(events.claim(actor, 'consumer', 'worker', 1, 1)).rejects.toThrow(/leaseSeconds/u);
    await expect(
      events.claim({ companyId: 'bad-tenant', employeeId: employee }, 'consumer', 'worker'),
    ).rejects.toThrow(/actor/u);
    await expect(
      events.fail(randomUUID(), actor, 'consumer', randomUUID(), 'Unsafe Code', 0),
    ).rejects.toThrow(/errorCode/u);
    expect(
      (
        await db.query(
          "SELECT 1 FROM audit_events WHERE organization_id=$1 AND actor_id=$2 AND action LIKE 'event.delivery.%'",
          [company, employee],
        )
      ).rowCount,
    ).toBeGreaterThan(0);
  });

  it('publishes through a caller-owned transaction and rolls back with its business mutation', async () => {
    const publisher = new PostgresTransactionalEventPublisher();
    const envelope = {
      eventType: 'generic.changed',
      eventVersion: 1,
      tenantId: company,
      aggregateType: 'generic',
      aggregateId: randomUUID(),
      aggregateVersion: 1,
      occurredAt: new Date().toISOString(),
      actorId: employee,
      correlationId: randomUUID(),
      causationId: null,
      payload: { safe: true },
    } as const;
    const eventId = await db.transaction((tx) => publisher.enqueue(tx, envelope));
    expect(
      (
        await db.query('SELECT 1 FROM domain_event_outbox WHERE id=$1 AND tenant_id=$2', [
          eventId,
          company,
        ])
      ).rowCount,
    ).toBe(1);
    await expect(
      db.transaction(async (tx) => {
        await publisher.enqueue(tx, { ...envelope, aggregateId: randomUUID() });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(
      (
        await db.query(
          "SELECT count(*)::text count FROM domain_event_outbox WHERE tenant_id=$1 AND event_type='generic.changed'",
          [company],
        )
      ).rows[0],
    ).toEqual({ count: '1' });
  });

  it('enforces authorized object binding and attachment integrity', async () => {
    const repo = new PostgresAttachmentRepository(db, storage, access),
      bytes = Buffer.from('safe file');
    const created = await repo.create(
      {
        name: 'safe.txt',
        mimeType: 'text/plain',
        size: bytes.length,
        checksum: createHash('sha256').update(bytes).digest('hex'),
      },
      actor,
      randomUUID(),
    );
    await expect(
      repo.upload(
        created.id,
        bytes,
        { companyId: company, employeeId: recipient },
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/not found/u);
    await expect(
      repo.upload(created.id, Buffer.from('wrong'), actor, ['COMPANY'], [], randomUUID()),
    ).rejects.toThrow(/mismatch/u);
    await repo.upload(created.id, bytes, actor, ['COMPANY'], [], randomUUID());
    await expect(
      repo.bind(created.id, 'employee', outsider, actor, ['COMPANY'], [], randomUUID()),
    ).rejects.toThrow(/not found/u);
    await repo.bind(created.id, 'employee', recipient, actor, ['COMPANY'], [], randomUUID());
    expect(await repo.download(created.id, actor, ['SELF'], [])).toBeNull();
    expect((await repo.download(created.id, actor, ['COMPANY'], []))?.bytes).toEqual(bytes);
    await expect(repo.remove(created.id, 2, actor, ['SELF'], [], randomUUID())).rejects.toThrow(
      /not found/u,
    );
    expect(
      (await db.query<{ state: string }>('SELECT state FROM attachments WHERE id=$1', [created.id]))
        .rows[0]?.state,
    ).toBe('AVAILABLE');

    failStorageDelete = true;
    await expect(repo.remove(created.id, 2, actor, ['COMPANY'], [], randomUUID())).rejects.toThrow(
      /storage unavailable/u,
    );
    expect(
      (await db.query<{ state: string }>('SELECT state FROM attachments WHERE id=$1', [created.id]))
        .rows[0]?.state,
    ).toBe('DELETE_PENDING');
    failStorageDelete = false;
    await repo.remove(created.id, 2, actor, ['COMPANY'], [], randomUUID());
    expect(
      (await db.query<{ state: string }>('SELECT state FROM attachments WHERE id=$1', [created.id]))
        .rows[0]?.state,
    ).toBe('DELETED');
  });

  it('resolves concrete employee attachment targets through a published type and fails closed', async () => {
    const registry = new PostgresBusinessObjectRepository(db);
    const definition = await registry.create(
      'EMPLOYEE',
      'Employee',
      { fields: [{ key: 'reference', label: 'Reference', type: 'string', required: true }] },
      actor,
      randomUUID(),
    );
    const authorizer = new PostgresRegistryObjectAccessAuthorizer(
      db,
      new Map([
        ['employee', new EmployeeObjectInstanceResolver(new PostgresEmployeeRepository(db))],
      ]),
    );
    expect(await authorizer.authorize('employee', recipient, actor, ['COMPANY'])).toBe(false);
    await registry.publish(definition.id, 1, actor, randomUUID());
    expect(await authorizer.authorize('employee', recipient, actor, ['COMPANY'])).toBe(true);
    expect(await authorizer.authorize('employee', recipient, actor, ['SELF'])).toBe(false);
    expect(
      await authorizer.authorize(
        'employee',
        recipient,
        actor,
        [],
        [{ scope: 'TEAM', organizationId: organization }],
      ),
    ).toBe(true);
    expect(
      await authorizer.authorize(
        'employee',
        restrictedRecipient,
        actor,
        [],
        [{ scope: 'TEAM', organizationId: organization }],
      ),
    ).toBe(false);
    expect(await authorizer.authorize('employee', randomUUID(), actor, ['COMPANY'])).toBe(false);
    expect(await authorizer.authorize('employee', definition.id, actor, ['COMPANY'])).toBe(false);
    expect(await authorizer.authorize('unknown_type', definition.id, actor, ['COMPANY'])).toBe(
      false,
    );
    expect(await authorizer.authorize('employee', outsider, actor, ['COMPANY'])).toBe(false);

    const bytes = Buffer.from('registry attachment');
    const attachments = new PostgresAttachmentRepository(db, storage, authorizer);
    const attachment = await attachments.create(
      {
        name: 'registry.txt',
        mimeType: 'text/plain',
        size: bytes.length,
        checksum: createHash('sha256').update(bytes).digest('hex'),
      },
      actor,
      randomUUID(),
    );
    await attachments.upload(attachment.id, bytes, actor, ['COMPANY'], [], randomUUID());
    await expect(
      attachments.bind(
        attachment.id,
        'unknown_type',
        definition.id,
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/not found/u);
    await attachments.bind(
      attachment.id,
      'employee',
      recipient,
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect((await attachments.download(attachment.id, actor, ['COMPANY'], []))?.bytes).toEqual(
      bytes,
    );
    expect(await attachments.download(attachment.id, actor, ['SELF'], [])).toBeNull();
    expect(
      await attachments.download(
        attachment.id,
        { companyId: otherCompany, employeeId: outsider },
        ['COMPANY'],
        [],
      ),
    ).toBeNull();
  });

  it('versions registry schemas and makes published versions immutable', async () => {
    const repo = new PostgresBusinessObjectRepository(db);
    const target = await repo.create(
      'GENERIC_TARGET',
      'Generic target',
      { fields: [{ key: 'name', label: 'Name', type: 'string', required: true }] },
      actor,
      randomUUID(),
    );
    const definition = await repo.create(
      'GENERIC_OBJECT',
      'Generic object',
      {
        fields: [
          {
            key: 'target',
            label: 'Target',
            type: 'relationship',
            required: true,
            targetDefinitionId: target.id,
            cardinality: 'ONE',
          },
        ],
      },
      actor,
      randomUUID(),
    );
    expect(definition.versions?.[0]).toMatchObject({
      tenantId: company,
      version: 1,
      schema: {
        fields: [
          {
            key: 'target',
            type: 'relationship',
            targetDefinitionId: target.id,
            cardinality: 'ONE',
          },
        ],
      },
    });
    const publishedDefinition = await repo.publish(definition.id, 1, actor, randomUUID());
    expect(publishedDefinition.version).toBe(2);
    const published = publishedDefinition.versions?.find((item) => item.version === 1);
    expect(published?.status).toBe('PUBLISHED');
    await expect(
      db.query("UPDATE business_object_versions SET schema='{}' WHERE id=$1", [published?.id]),
    ).rejects.toThrow(/published/u);
    const relationship = await db.query<{ id: string }>(
      'SELECT id FROM business_object_relationships WHERE version_id=$1',
      [published?.id],
    );
    expect(relationship.rows[0]).toBeDefined();
    await expect(
      db.query("UPDATE business_object_relationships SET cardinality='MANY' WHERE id=$1", [
        relationship.rows[0]?.id,
      ]),
    ).rejects.toThrow(/immutable/u);
    await expect(
      db.query('DELETE FROM business_object_relationships WHERE id=$1', [relationship.rows[0]?.id]),
    ).rejects.toThrow(/immutable/u);
    const afterAdd = await repo.addVersion(
      definition.id,
      { fields: [{ key: 'active', label: 'Active', type: 'boolean', required: false }] },
      actor,
      randomUUID(),
    );
    expect(afterAdd.version).toBe(3);
    expect(afterAdd.versions?.map((item) => item.version)).toEqual([1, 2]);
    expect((await repo.find(definition.id, company))?.version).toBe(3);
    expect((await repo.find(definition.id, company))?.versions).toHaveLength(2);
    expect(await repo.find(definition.id, otherCompany)).toBeNull();
  });
  it('TD-SEC-010 characterization: known full send input replays outside current creator scope', async () => {
    const repository = new PostgresBusinessDocumentRepository(db);
    const context = { actor, scopes: ['COMPANY'] as const };
    const document = await repository.create(
      {
        templateKey: '13-quotes',
        title: 'SEC010 synthetic',
        route: 'quotes',
        customerId: customer,
        content: { body: 'Synthetic only' },
      },
      actor,
      randomUUID(),
    );
    const currentConnector = (
      await db.query<{ version: number; status: string }>(
        "SELECT version,status FROM business_document_connectors WHERE tenant_id=$1 AND connector='EMAIL'",
        [company],
      )
    ).rows[0];
    if (currentConnector) expect(currentConnector.status).toBe('READY');
    else
      await repository.configureConnector(
        'EMAIL',
        {
          provider: 'RESEND',
          displayName: 'Synthetic adapter',
          senderIdentity: 'sender@example.test',
          secretReference: 'KINGTURF_CONNECTOR_EMAIL_TOKEN',
          configuration: {},
          status: 'READY',
          expectedVersion: 0,
        },
        actor,
        randomUUID(),
      );
    await repository.transition(
      document.id,
      { expectedVersion: 1, action: 'SUBMITTED', reason: 'Synthetic submit' },
      context,
      randomUUID(),
    );
    await repository.transition(
      document.id,
      { expectedVersion: 1, action: 'APPROVED', reason: 'Synthetic independent approval' },
      { actor: { companyId: company, employeeId: recipient }, scopes: ['COMPANY'] },
      randomUUID(),
    );
    const input = {
      expectedVersion: 1,
      channel: 'EMAIL',
      recipientName: 'Synthetic buyer',
      recipientAddress: 'synthetic@example.test',
      subject: 'Synthetic evidence',
      message: 'No provider call',
      idempotencyKey: randomUUID(),
    };
    await repository.dispatch(document.id, input, context, randomUUID());
    const narrowed = {
      actor: { companyId: company, employeeId: recipient },
      scopes: ['SELF'] as const,
    };
    await expect(repository.get(document.id, narrowed)).rejects.toMatchObject({
      code: 'not_found',
    });
    const before = (
      await db.query(
        'SELECT (SELECT count(*)::int FROM business_document_dispatches) dispatches,(SELECT count(*)::int FROM audit_events) audits,(SELECT count(*)::int FROM domain_event_outbox) outbox',
      )
    ).rows;
    await expect(
      repository.dispatch(
        document.id,
        { ...input, idempotencyKey: randomUUID() },
        narrowed,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      repository.dispatch(document.id, input, narrowed, randomUUID()),
    ).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(
      repository.dispatch(
        document.id,
        { ...input, subject: 'Unknown original body' },
        narrowed,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(
      (
        await db.query(
          'SELECT (SELECT count(*)::int FROM business_document_dispatches) dispatches,(SELECT count(*)::int FROM audit_events) audits,(SELECT count(*)::int FROM domain_event_outbox) outbox',
        )
      ).rows,
    ).toEqual(before);
  });

  it('3B saved-document search and cursor pages are stable and creator scoped on PostgreSQL', async () => {
    const repository = new PostgresBusinessDocumentRepository(db);
    const context = { actor, scopes: ['COMPANY'] as const };
    const documents = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        repository.create(
          {
            templateKey: '13-quotes',
            title: `Page marker ${String(index).padStart(2, '0')}`,
            route: 'quotes',
            content: { body: 'Synthetic pagination fixture' },
          },
          actor,
          randomUUID(),
        ),
      ),
    );
    const documentIds = documents.map((document) => document.id);
    await db.query(
      'UPDATE business_documents SET updated_at=$2 WHERE tenant_id=$1 AND id=ANY($3::uuid[])',
      [company, '2026-11-15T12:00:00.000Z', documentIds],
    );
    const first = await repository.listPage('quotes', context, {
      limit: 8,
      query: 'Page marker',
      searchTitle: true,
    });
    expect(first.items).toHaveLength(8);
    expect(first.total).toBe(10);
    expect(first.nextCursor).toBe(first.items[7]?.id);
    const second = await repository.listPage('quotes', context, {
      limit: 8,
      query: 'Page marker',
      ...(first.nextCursor ? { cursor: first.nextCursor } : {}),
      searchTitle: true,
    });
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    const pageIds = [...first.items, ...second.items].map((item) => item.id);
    expect(pageIds.every((id) => typeof id === 'string')).toBe(true);
    expect(new Set(pageIds.filter((id): id is string => typeof id === 'string')).size).toBe(10);

    const privateEmployee = randomUUID();
    await db.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$5,$6)',
      [
        privateEmployee,
        company,
        organization,
        `DOC-${privateEmployee.slice(0, 8)}`,
        'Private author',
        `${privateEmployee}@owned.test`,
      ],
    );
    const privateDocument = await repository.create(
      {
        templateKey: '13-quotes',
        title: 'Private page marker',
        route: 'quotes',
        content: { body: 'Private synthetic content' },
      },
      { companyId: company, employeeId: privateEmployee },
      randomUUID(),
    );
    const privateContext = {
      actor: { companyId: company, employeeId: privateEmployee },
      scopes: [] as const,
    };
    const privatePage = await repository.listPage('quotes', privateContext, {
      limit: 8,
      query: 'Private page marker',
      searchTitle: true,
    });
    expect(privatePage.items.map((item) => item.id)).toEqual([privateDocument.id]);
    expect(privatePage.total).toBe(1);
    expect(
      await repository.listPage(
        'quotes',
        { actor, scopes: [] },
        {
          limit: 8,
          query: 'Private page marker',
          searchTitle: true,
        },
      ),
    ).toMatchObject({ items: [], total: 0 });
    await expect(repository.get(privateDocument.id, { actor, scopes: [] })).rejects.toMatchObject({
      code: 'not_found',
    });
    const foreignCursorId = first.nextCursor ?? documents[0]?.id;
    if (!foreignCursorId) throw new Error('Expected a company-scoped page cursor');
    const foreignCursor = await repository.listPage('quotes', privateContext, {
      limit: 8,
      cursor: foreignCursorId,
      searchTitle: true,
    });
    expect(foreignCursor.items).toEqual([]);
    expect(foreignCursor.total).toBe(1);

    const restrictedAuthorization = {
      actor,
      permissions: new Map([['business-document:read', { scopes: ['COMPANY'], fields: ['id'] }]]),
    } as unknown as AuthorizationContext;
    const listRoutes = businessDocumentListReadRoutes({
      repository: () => repository,
      authorization: restrictedAuthorization,
      grant: { scopes: ['COMPANY'], anchors: [] } as never,
    });
    const legacyList = await dispatchRoutes(listRoutes, {
      method: 'GET',
      pathname: '/api/v1/business-documents',
    });
    const legacyItems = (legacyList?.body as { items?: readonly Record<string, unknown>[] }).items;
    expect(legacyItems?.length).toBeGreaterThan(0);
    expect(legacyItems?.every((item) => Object.keys(item).every((field) => field === 'id'))).toBe(
      true,
    );
  });

  it('3D archives only authorized documents with an audit receipt and exposes scoped history', async () => {
    const repository = new PostgresBusinessDocumentArchiveRepository(db);
    const context = { actor, scopes: ['COMPANY'] as const };
    const documents = new PostgresBusinessDocumentRepository(db);
    const document = await documents.create(
      {
        templateKey: '13-quotes',
        title: 'Archive history marker',
        route: 'quotes',
        content: { body: 'Synthetic archive fixture' },
      },
      actor,
      randomUUID(),
    );
    await expect(
      repository.archive(
        document.id,
        { expectedVersion: 99, reason: 'Stale version' },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(
      await repository.archive(
        document.id,
        { expectedVersion: 1, reason: 'Superseded draft' },
        context,
        randomUUID(),
      ),
    ).toMatchObject({ id: document.id, state: 'ARCHIVED', currentVersion: 1 });
    const history = await repository.listArchivedPage('quotes', context, {
      limit: 1,
      query: 'Archive history marker',
    });
    expect(history).toMatchObject({ total: 1, items: [{ id: document.id, state: 'ARCHIVED' }] });
    const active = await documents.listPage('quotes', context, { limit: 10, searchTitle: true });
    expect(active.items.map((item) => item.id)).not.toContain(document.id);
    expect(
      (
        await db.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM audit_events WHERE action='business-document.archive' AND target_id=$1 AND organization_id=$2",
          [document.id, company],
        )
      ).rows[0]?.count,
    ).toBe('1');
    const privateEmployee = randomUUID();
    await db.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$5,$6)',
      [
        privateEmployee,
        company,
        organization,
        `ARC-${privateEmployee.slice(0, 8)}`,
        'Private archive reader',
        `${privateEmployee}@archive.test`,
      ],
    );
    await expect(
      repository.archive(
        document.id,
        { expectedVersion: 1, reason: 'Unauthorized attempt' },
        { actor: { companyId: company, employeeId: privateEmployee }, scopes: [] },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      await repository.listArchivedPage(
        'quotes',
        {
          actor: { companyId: company, employeeId: privateEmployee },
          scopes: [],
        },
        { limit: 10 },
      ),
    ).toMatchObject({ items: [], total: 0 });
    await expect(
      repository.archive(
        document.id,
        { expectedVersion: 1, reason: 'Repeat request' },
        context,
        randomUUID(),
      ),
    ).resolves.toMatchObject({ state: 'ARCHIVED' });
  });

  it('TD-CONN-001: connector updates use compare-and-swap after initial creation', async () => {
    const repository = new PostgresBusinessDocumentRepository(db);
    const first = await repository.configureConnector(
      'TRANSLATION',
      {
        provider: 'SYNTHETIC',
        displayName: 'Synthetic connector',
        senderIdentity: 'sender@example.test',
        secretReference: 'KINGTURF_CONNECTOR_SYNTHETIC_TOKEN',
        configuration: {},
        status: 'READY',
        expectedVersion: 0,
      },
      actor,
      randomUUID(),
    );
    expect(first).toMatchObject({ connector: 'TRANSLATION', version: 1 });
    const second = await repository.configureConnector(
      'TRANSLATION',
      {
        provider: 'SYNTHETIC',
        displayName: 'Synthetic connector v2',
        senderIdentity: 'sender@example.test',
        secretReference: 'KINGTURF_CONNECTOR_SYNTHETIC_TOKEN',
        configuration: { version: 2 },
        status: 'READY',
        expectedVersion: 1,
      },
      actor,
      randomUUID(),
    );
    expect(second).toMatchObject({
      connector: 'TRANSLATION',
      version: 2,
      displayName: 'Synthetic connector v2',
    });
    await expect(
      repository.configureConnector(
        'TRANSLATION',
        {
          provider: 'SYNTHETIC',
          displayName: 'Stale update',
          senderIdentity: 'sender@example.test',
          secretReference: 'KINGTURF_CONNECTOR_SYNTHETIC_TOKEN',
          configuration: {},
          status: 'READY',
          expectedVersion: 1,
        },
        actor,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(
      (
        await db.query<{ version: number; display_name: string }>(
          "SELECT version,display_name FROM business_document_connectors WHERE tenant_id=$1 AND connector='TRANSLATION'",
          [company],
        )
      ).rows[0],
    ).toEqual({ version: 2, display_name: 'Synthetic connector v2' });

    const concurrent = await Promise.allSettled(
      ['Concurrent A', 'Concurrent B'].map((displayName) =>
        repository.configureConnector(
          'TRANSLATION',
          {
            provider: 'SYNTHETIC',
            displayName,
            senderIdentity: 'sender@example.test',
            secretReference: 'KINGTURF_CONNECTOR_SYNTHETIC_TOKEN',
            configuration: {},
            status: 'READY',
            expectedVersion: 2,
          },
          actor,
          randomUUID(),
        ),
      ),
    );
    expect(concurrent.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(concurrent.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(
      (
        await db.query<{ version: number }>(
          "SELECT version FROM business_document_connectors WHERE tenant_id=$1 AND connector='TRANSLATION'",
          [company],
        )
      ).rows[0],
    ).toEqual({ version: 3 });
  });

  it('TD-CONN-001: connector creation fences expectedVersion and isolates failed CAS writes', async () => {
    const repository = new PostgresBusinessDocumentRepository(db);
    const connector = 'TELEGRAM';
    const otherActor = { companyId: otherCompany, employeeId: outsider } as const;
    const input = (displayName: string, expectedVersion: number, configuration = {}) => ({
      provider: 'SYNTHETIC',
      displayName,
      senderIdentity: 'sender@example.test',
      secretReference: 'KINGTURF_CONNECTOR_SYNTHETIC_TOKEN',
      configuration,
      status: 'READY' as const,
      expectedVersion,
    });
    const snapshot = async () => {
      const row = (
        await db.query<{ connectors: string; audits: string; outbox: string }>(
          `SELECT
             (SELECT count(*)::text FROM business_document_connectors
               WHERE connector=$1 AND tenant_id IN ($2,$3)) connectors,
             (SELECT count(*)::text FROM audit_events) audits,
             (SELECT count(*)::text FROM domain_event_outbox) outbox`,
          [connector, company, otherCompany],
        )
      ).rows[0];
      if (!row) throw new Error('Connector CAS snapshot query returned no row');
      return row;
    };
    const expectConflictWithoutWrites = async (
      owner: typeof actor | typeof otherActor,
      expectedVersion: number,
      displayName: string,
    ) => {
      const before = await snapshot();
      await expect(
        repository.configureConnector(
          connector,
          input(displayName, expectedVersion),
          owner,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect(await snapshot()).toEqual(before);
    };

    await expectConflictWithoutWrites(actor, 999, 'Initial stale');
    expect(
      (
        await db.query(
          'SELECT 1 FROM business_document_connectors WHERE tenant_id=$1 AND connector=$2',
          [company, connector],
        )
      ).rowCount,
    ).toBe(0);

    const beforeCreate = await snapshot();
    const created = await repository.configureConnector(
      connector,
      input('Synthetic connector', 0),
      actor,
      randomUUID(),
    );
    expect(created).toMatchObject({ connector, version: 1 });
    const afterCreate = await snapshot();
    expect(Number(afterCreate.connectors)).toBe(Number(beforeCreate.connectors) + 1);
    expect(Number(afterCreate.audits)).toBe(Number(beforeCreate.audits) + 1);
    expect(afterCreate.outbox).toBe(beforeCreate.outbox);

    await expectConflictWithoutWrites(actor, 0, 'Duplicate initial');
    await expectConflictWithoutWrites(actor, 999, 'Wrong current version');

    const updated = await repository.configureConnector(
      connector,
      input('Synthetic connector v2', 1, { revision: 2 }),
      actor,
      randomUUID(),
    );
    expect(updated).toMatchObject({ connector, version: 2, displayName: 'Synthetic connector v2' });
    await expectConflictWithoutWrites(actor, 0, 'Stale zero update');
    await expectConflictWithoutWrites(actor, 999, 'Stale high update');

    const beforeConcurrent = await snapshot();
    const concurrent = await Promise.allSettled(
      ['Concurrent A', 'Concurrent B'].map((displayName) =>
        repository.configureConnector(connector, input(displayName, 2), actor, randomUUID()),
      ),
    );
    expect(concurrent.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(concurrent.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const afterConcurrent = await snapshot();
    expect(Number(afterConcurrent.audits)).toBe(Number(beforeConcurrent.audits) + 1);
    expect(afterConcurrent.outbox).toBe(beforeConcurrent.outbox);

    const otherCreated = await repository.configureConnector(
      connector,
      input('Other tenant connector', 0),
      otherActor,
      randomUUID(),
    );
    expect(otherCreated).toMatchObject({ connector, version: 1 });
    const rows = (
      await db.query<{ tenant_id: string; version: number; display_name: string }>(
        'SELECT tenant_id,version,display_name FROM business_document_connectors WHERE connector=$1 ORDER BY tenant_id',
        [connector],
      )
    ).rows;
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.tenant_id === company)).toMatchObject({ version: 3 });
    expect(rows.find((row) => row.tenant_id === otherCompany)).toMatchObject({
      version: 1,
      display_name: 'Other tenant connector',
    });
    await expectConflictWithoutWrites(otherActor, 0, 'Other duplicate initial');
  });
});
