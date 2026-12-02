import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JsonObject, PermissionKey } from '@kingturf/types';
import type { ApiDependencies, ApiRequest } from '../src/app.ts';
import { qualityAttempts } from '../src/routes/dispatch/quality.ts';
import { dispatchFastifyRouteGroup } from '../src/routes/fastify/registry.ts';
import { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import { PostgresQualityRepository } from '../src/quality-repositories.js';
import { ownedPostgres } from './fixtures/owned-postgres.js';
import { ownedHttpApi } from './fixtures/owned-http-api.js';

const id = (value: JsonObject): string => {
  if (typeof value.id !== 'string') throw new Error('Fixture ID missing');
  return value.id;
};
const event = (idempotencyKey: string) => ({
  reason: 'Fixed quality evidence',
  evidence: { checked: true },
  idempotencyKey,
});

describe('quality repository and immutable ledgers on real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof ownedPostgres>> | undefined;
  let quality: PostgresQualityRepository;
  let itemId: string, lotId: string;
  const owned = () => {
    if (!fixture) throw new Error('Owned quality fixture missing');
    return fixture;
  };
  const planInput = () => ({
    code: 'QUALITY-1',
    name: 'Fixed inspection plan',
    itemVersionId: itemId,
    inspectionStage: 'INCOMING' as const,
    samplingMethod: 'ONE',
    acceptanceRule: { allRequired: true },
    effectiveAt: '2026-01-01T00:00:00Z',
    publish: false,
    characteristics: [
      {
        code: 'LENGTH',
        name: 'Length',
        dataType: 'NUMERIC' as const,
        unitCode: 'M',
        lowerLimit: '10',
        upperLimit: '12',
        required: true,
        instructions: 'Inclusive limits',
      },
      {
        code: 'PACK',
        name: 'Packaging',
        dataType: 'BOOLEAN' as const,
        required: true,
        instructions: 'Check packaging',
      },
      {
        code: 'MARK',
        name: 'Mark',
        dataType: 'TEXT' as const,
        required: true,
        instructions: 'Read mark',
      },
    ],
  });
  const openInput = (planVersionId: string) => ({
    inspectionNumber: 'INSPECTION-1',
    planVersionId,
    lotId,
    sourceType: 'SYNTHETIC_LOT',
    sourceId: lotId,
    sampleSize: '1',
  });
  const counts = async () =>
    (
      await owned().db.query(
        'SELECT (SELECT count(*)::integer FROM quality_inspection_events) inspections,(SELECT count(*)::integer FROM inventory_lot_quality_events) lots,(SELECT count(*)::integer FROM quality_inspection_results) results,(SELECT count(*)::integer FROM audit_events) audits,(SELECT count(*)::integer FROM domain_event_outbox) outbox',
      )
    ).rows[0];
  const open = async () => {
    const { context, db } = owned();
    const plan = await quality.createPlan(planInput(), context, randomUUID());
    await quality.publishPlan(id(plan), context, randomUUID());
    const inspection = await quality.openInspection(openInput(id(plan)), context, randomUUID());
    const characteristics = (
      await db.query<{ id: string; code: string }>(
        'SELECT id,code FROM quality_plan_characteristics WHERE inspection_plan_version_id=$1 ORDER BY sequence',
        [id(plan)],
      )
    ).rows;
    const characteristic = (code: string) => {
      const row = characteristics.find((value) => value.code === code);
      if (!row) throw new Error('Fixture characteristic missing');
      return row.id;
    };
    return { plan, inspection, characteristic };
  };
  const results = async (
    inspectionId: string,
    characteristic: (code: string) => string,
    length = '10',
    passed = true,
  ) => {
    for (const input of [
      { characteristicId: characteristic('LENGTH'), measuredNumeric: length, passed },
      { characteristicId: characteristic('PACK'), measuredBoolean: true, passed: true },
      { characteristicId: characteristic('MARK'), measuredText: 'KT-FIXED', passed: true },
    ])
      await quality.recordResult(
        inspectionId,
        {
          ...input,
          notes: 'Fixed observation',
          occurredAt: '2026-01-02T00:00:00Z',
          idempotencyKey: randomUUID(),
        },
        owned().context,
        randomUUID(),
      );
  };
  beforeEach(async () => {
    fixture = await ownedPostgres('quality_pg');
    quality = new PostgresQualityRepository(fixture.db);
    const item = await new PostgresManufacturingRepository(fixture.db).createItem(
      {
        sku: 'QUALITY-RAW',
        name: 'Quality material',
        itemType: 'RAW_MATERIAL',
        baseUnitCode: 'M',
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      fixture.context,
      randomUUID(),
    );
    itemId = id(item);
    // Explicit synthetic QUARANTINE lot with real tenant/item FKs; not procurement receipt proof.
    const lot = (
      await fixture.db.query<{ id: string }>(
        "INSERT INTO inventory_lots(tenant_id,lot_number,item_version_id,quality_status) VALUES($1,'QUALITY-LOT',$2,'QUARANTINE') RETURNING id",
        [fixture.company, itemId],
      )
    ).rows[0];
    if (!lot) throw new Error('Fixture lot missing');
    lotId = lot.id;
  }, 30_000);
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  const routeScope = (actor = owned().context.actor, fields: readonly string[] | null = null) => ({
    authorization: {
      actor,
      permissions: new Map(
        (
          ['quality-plan:read', 'quality:read', 'traceability:read', 'quality:inspect'] as const
        ).map((key: PermissionKey) => [key, { scopes: ['COMPANY'] as const, fields }]),
      ),
    },
    correlationId: randomUUID(),
    dependencies: { quality, commercial: {} } as unknown as ApiDependencies,
  });
  const bridge = (request: ApiRequest, scope = routeScope()) =>
    dispatchFastifyRouteGroup(request, scope);

  it('requires a real production roll for roll-based inspections', async () => {
    const { context } = owned();
    const plan = await quality.createPlan(planInput(), context, randomUUID());
    await quality.publishPlan(id(plan), context, randomUUID());
    const before = await counts();

    await expect(
      quality.openInspection(
        {
          ...openInput(id(plan)),
          sourceType: 'PRODUCTION_ROLL',
          sourceId: lotId,
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });

    expect(await counts()).toEqual(before);
  });

  it('preserves each default quality list and adds scoped detail, filters and keyset pages', async () => {
    await open();
    await quality.createPlan({ ...planInput(), code: 'QUALITY-2' }, owned().context, randomUUID());
    for (const [path, key] of [
      ['/api/v1/quality-plans', 'id'],
      ['/api/v1/quality-inspections', 'id'],
      ['/api/v1/lot-traceability', 'lotId'],
    ] as const) {
      const request = { method: 'GET', pathname: path };
      const scope = routeScope();
      const [attempt] = qualityAttempts({ ...scope, context: scope.authorization, request });
      if (attempt?.kind !== 'pending') throw new Error('Missing legacy quality attempt');
      const legacy = attempt.project(await attempt.pending);
      expect(await bridge(request, scope)).toEqual(legacy);
      expect(legacy?.statusCode).toBe(200);
      const list = legacy?.body as { items: JsonObject[] };
      expect(list.items).toHaveLength(path.endsWith('plans') ? 2 : 1);
      const rowId = list.items[0]?.[key];
      if (typeof rowId !== 'string') throw new Error('Fixture row missing ID');
      const detail = { method: 'GET', pathname: `${path}/${rowId}` };
      expect(await bridge(detail, scope)).toEqual({ statusCode: 200, body: list.items[0] });
      expect(await bridge(detail, routeScope(owned().otherContext.actor))).toMatchObject({
        statusCode: 404,
      });
      expect(await bridge(detail, routeScope(owned().context.actor, []))).toMatchObject({
        statusCode: 200,
        body: key === 'id' ? { id: list.items[0]?.id } : {},
      });
    }
    const pathname = '/api/v1/quality-plans';
    const method = 'GET';
    const first = await bridge({ method, pathname, query: { query: 'quality-', limit: '1' } });
    expect(first?.body).toMatchObject({
      items: [{ code: 'QUALITY-1' }],
    });
    const cursor = (first?.body as { nextCursor: string }).nextCursor;
    expect(typeof cursor).toBe('string');
    expect((await bridge({ method, pathname, query: { limit: '1', cursor } }))?.body).toMatchObject(
      { items: [{ code: 'QUALITY-2' }], nextCursor: null },
    );
    expect((await bridge({ method, pathname, query: { state: 'DRAFT' } }))?.body).toMatchObject({
      items: [{ code: 'QUALITY-2' }],
    });
    expect(
      await bridge(
        { method, pathname, query: { query: 'quality' } },
        routeScope(owned().context.actor, []),
      ),
    ).toMatchObject({ statusCode: 403 });
  });

  it('serves only valid, searchable inspection sources to the default inspector permission', async () => {
    const { context } = owned();
    for (const code of ['PICKER-A', 'PICKER-B']) {
      const plan = await quality.createPlan({ ...planInput(), code }, context, randomUUID());
      await quality.publishPlan(id(plan), context, randomUUID());
    }
    const inspectorScope = {
      ...routeScope(),
      authorization: {
        actor: context.actor,
        permissions: new Map<PermissionKey, { scopes: readonly ['COMPANY']; fields: null }>([
          ['quality:inspect', { scopes: ['COMPANY'] as const, fields: null }],
        ]),
      },
    };
    const first = await bridge(
      {
        method: 'GET',
        pathname: '/api/v1/quality-inspection-sources',
        query: { kind: 'plans', query: 'PICKER', itemVersionId: itemId, limit: '1' },
      },
      inspectorScope,
    );
    expect(first).toMatchObject({ statusCode: 200, body: { items: [{ itemVersionId: itemId }] } });
    const cursor = (first?.body as { nextCursor?: string }).nextCursor;
    expect(cursor).toBeTruthy();
    const second = await bridge(
      {
        method: 'GET',
        pathname: '/api/v1/quality-inspection-sources',
        query: { kind: 'plans', query: 'PICKER', itemVersionId: itemId, limit: '1', cursor },
      },
      inspectorScope,
    );
    expect(second).toMatchObject({
      statusCode: 200,
      body: { items: [{ itemVersionId: itemId }], nextCursor: null },
    });
    expect(
      await bridge(
        {
          method: 'GET',
          pathname: '/api/v1/quality-inspection-sources',
          query: { kind: 'rolls', query: 'NO-SOURCE' },
        },
        inspectorScope,
      ),
    ).toMatchObject({ statusCode: 200, body: { items: [], nextCursor: null } });
    const http = await ownedHttpApi(owned());
    try {
      const inspector = await http.user(owned().employee, owned().company);
      await inspector.grant(['quality:inspect'], ['COMPANY']);
      const response = await inspector.request(
        `/api/v1/quality-inspection-sources?kind=plans&query=PICKER&itemVersionId=${itemId}&limit=1`,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ items: [{ itemVersionId: itemId }] });
      const ledger = await inspector.request('/api/v1/quality-inspections?limit=1');
      expect(ledger.status).toBe(200);
      expect(((await ledger.json()) as { items: unknown }).items).toBeInstanceOf(Array);
    } finally {
      await http.close();
    }
  });

  it('delegates quality writes and maps only allowlisted guard failures while recomputing totals', async () => {
    const { inspection } = await open();
    const pathname = '/api/v1/quality-inspections';
    const summary = { method: 'GET', pathname, query: { state: 'CANCELLED', summary: 'true' } };
    expect((await bridge(summary))?.body).toMatchObject({
      items: [],
      summary: { open: '1', sampled: '0', completed: '0' },
    });
    const post = (action: string) =>
      bridge({
        method: 'POST',
        pathname: `${pathname}/${id(inspection)}/${action}`,
        body: event(action.toUpperCase()),
      });
    expect(await post('sample')).toMatchObject({ statusCode: 201 });
    expect((await bridge(summary))?.body).toMatchObject({
      items: [],
      summary: { open: '0', sampled: '1', completed: '0' },
    });
    expect(await post('complete')).toMatchObject({
      statusCode: 409,
      body: { error: { message: '请登记全部必检项目的结果后再完成检验。' } },
    });
    expect(
      (
        await bridge({
          method: 'GET',
          pathname: '/api/v1/lot-traceability',
          query: { summary: 'true' },
        })
      )?.body,
    ).toMatchObject({ summary: { quarantine: '1' } });
  });

  it('submits the original plan form payload over the real HTTP listener', async () => {
    const fixture = owned();
    const http = await ownedHttpApi(fixture);
    try {
      const user = await http.user(fixture.employee, fixture.company);
      await user.grant(['quality-plan:manage', 'quality-plan:read'], ['COMPANY']);
      const input = {
        code: 'QUALITY-HTTP',
        name: 'Original form',
        itemVersionId: itemId,
        inspectionStage: 'INCOMING',
        samplingMethod: '全检',
        acceptanceRule: { description: '全部必检项通过' },
        effectiveAt: '2026-01-01T00:00:00.000Z',
        characteristics: [
          {
            code: 'LENGTH',
            name: 'Length',
            dataType: 'NUMERIC',
            lowerLimit: '10',
            upperLimit: '12',
            required: true,
            instructions: '',
          },
        ],
        publish: true,
      };
      const response = await user.request('/api/v1/quality-plans', 'POST', input);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        status: 'PUBLISHED',
        characteristics: [{ instructions: '' }],
      });
      const plans = await quality.list('plans', fixture.context);
      expect(plans).toMatchObject([
        { code: 'QUALITY-HTTP', characteristics: [{ instructions: '' }] },
      ]);
      for (const instructions of [' ', null, 3]) {
        const invalid = await user.request('/api/v1/quality-plans', 'POST', {
          ...input,
          code: 'INVALID-INSTRUCTIONS',
          characteristics: [{ ...input.characteristics[0], instructions }],
        });
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toMatchObject({
          error: { message: 'instructions is required' },
        });
      }
    } finally {
      await http.close();
    }
  }, 20_000);

  it.each(['10', '12'])(
    'pins published plan, typed results and inclusive boundary %s through release',
    async (length) => {
      const { context, db } = owned();
      const { plan, inspection, characteristic } = await open();
      await quality.transitionInspection(
        id(inspection),
        'SAMPLED',
        event('SAMPLE'),
        context,
        randomUUID(),
      );
      await results(id(inspection), characteristic, length);
      await quality.transitionInspection(
        id(inspection),
        'COMPLETED',
        event('COMPLETE'),
        context,
        randomUUID(),
      );
      const correlation = randomUUID();
      await quality.dispose(id(inspection), 'RELEASED', event('RELEASE'), context, correlation);
      expect(await quality.list('plans', context)).toMatchObject([
        {
          id: id(plan),
          status: 'PUBLISHED',
          characteristics: [
            { code: 'LENGTH', sequence: 1 },
            { code: 'PACK', sequence: 2 },
            { code: 'MARK', sequence: 3 },
          ],
        },
      ]);
      expect(await quality.list('inspections', context)).toMatchObject([
        {
          id: id(inspection),
          inspection_plan_version_id: id(plan),
          state: 'DISPOSITIONED',
          stateSequence: 4,
          results: [
            { measured_numeric: Number(length), passed: true },
            { measured_boolean: true, passed: true },
            { measured_text: 'KT-FIXED', passed: true },
          ],
          events: [
            { state: 'OPEN', sequence: 1 },
            { state: 'SAMPLED', sequence: 2 },
            { state: 'COMPLETED', sequence: 3 },
            { state: 'DISPOSITIONED', sequence: 4 },
          ],
        },
      ]);
      expect(await quality.list('lots', context)).toMatchObject([
        {
          lotId,
          qualityStatus: 'RELEASED',
          inspectionId: id(inspection),
          movements: [],
          usedByOrders: [],
          producedRolls: [],
          qualityEvents: [
            { state: 'QUARANTINE', sequence: 1 },
            { state: 'RELEASED', sequence: 2 },
          ],
        },
      ]);
      expect(
        (
          await db.query(
            'SELECT a.action,a.target_type,a.target_id,o.event_type,o.aggregate_type,o.aggregate_id FROM audit_events a JOIN domain_event_outbox o ON o.correlation_id=a.correlation_id WHERE a.correlation_id=$1',
            [correlation],
          )
        ).rows,
      ).toEqual([
        {
          action: 'quality-inspection.released',
          target_type: 'quality-inspection',
          target_id: id(inspection),
          event_type: 'quality-inspection.released',
          aggregate_type: 'quality-inspection',
          aggregate_id: id(inspection),
        },
      ]);
      await expect(
        db.query('UPDATE quality_plan_characteristics SET name=$1 WHERE id=$2', [
          'changed',
          characteristic('LENGTH'),
        ]),
      ).rejects.toMatchObject({
        code: 'P0001',
        message: 'published quality plan characteristics are immutable',
      });
      await expect(
        db.query('DELETE FROM quality_inspection_results WHERE inspection_id=$1', [id(inspection)]),
      ).rejects.toMatchObject({ code: 'P0001', message: 'quality evidence is immutable' });
    },
  );

  it('rejects premature completion, wrong types, wrong numeric verdicts and duplicate observations without evidence writes', async () => {
    const { context } = owned();
    const { inspection, characteristic } = await open();
    const inspectionId = id(inspection);
    await quality.transitionInspection(
      inspectionId,
      'SAMPLED',
      event('SAMPLE'),
      context,
      randomUUID(),
    );
    const before = await counts();
    await expect(
      quality.transitionInspection(
        inspectionId,
        'COMPLETED',
        event('EARLY'),
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({
      code: 'P0001',
      message: 'inspection completion requires all mandatory results',
    });
    for (const input of [
      { characteristicId: characteristic('LENGTH'), measuredNumeric: '9', passed: true },
      { characteristicId: characteristic('LENGTH'), measuredText: '10', passed: true },
      { characteristicId: characteristic('PACK'), measuredNumeric: '1', passed: true },
    ])
      await expect(
        quality.recordResult(
          inspectionId,
          { ...input, notes: '', occurredAt: '2026-01-02T00:00:00Z', idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'P0001' });
    expect(await counts()).toEqual(before);
    await results(inspectionId, characteristic);
    const recorded = await counts();
    await expect(
      quality.recordResult(
        inspectionId,
        {
          characteristicId: characteristic('LENGTH'),
          measuredNumeric: '10',
          passed: true,
          notes: '',
          occurredAt: '2026-01-02T00:00:00Z',
          idempotencyKey: 'DUPLICATE',
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await counts()).toEqual(recorded);
  });

  it('rejects release of a failed inspection but permits inspected rejection', async () => {
    const { context } = owned();
    const { inspection, characteristic } = await open();
    await quality.transitionInspection(
      id(inspection),
      'SAMPLED',
      event('SAMPLE'),
      context,
      randomUUID(),
    );
    await results(id(inspection), characteristic, '12.000001', false);
    await quality.transitionInspection(
      id(inspection),
      'COMPLETED',
      event('COMPLETE'),
      context,
      randomUUID(),
    );
    const before = await counts();
    await expect(
      quality.dispose(id(inspection), 'RELEASED', event('BAD-RELEASE'), context, randomUUID()),
    ).rejects.toMatchObject({ code: 'P0001', message: 'failed inspection cannot release lot' });
    expect(await counts()).toEqual(before);
    await quality.dispose(id(inspection), 'REJECTED', event('REJECT'), context, randomUUID());
    expect(await quality.list('lots', context)).toMatchObject([
      { lotId, qualityStatus: 'REJECTED' },
    ]);
    expect(await quality.list('inspections', context)).toMatchObject([{ state: 'DISPOSITIONED' }]);
  });

  it('keeps GROUP tenant-bound, denies narrow scopes, and refuses unpublished or foreign plan use', async () => {
    const { context, otherContext } = owned();
    const draft = await quality.createPlan(planInput(), context, randomUUID());
    await expect(
      quality.openInspection(openInput(id(draft)), context, randomUUID()),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(quality.publishPlan(id(draft), otherContext, randomUUID())).rejects.toMatchObject({
      code: 'not_found',
    });
    await quality.publishPlan(id(draft), context, randomUUID());
    await expect(
      quality.openInspection(openInput(id(draft)), otherContext, randomUUID()),
    ).rejects.toMatchObject({ code: 'conflict' });
    await quality.openInspection(openInput(id(draft)), context, randomUUID());
    for (const view of ['plans', 'inspections', 'lots'] as const) {
      expect(await quality.list(view, { ...context, scopes: ['GROUP'] })).toHaveLength(1);
      expect(await quality.list(view, { ...otherContext, scopes: ['GROUP'] })).toEqual([]);
    }
    const inspectionId = id((await quality.list('inspections', context))[0] ?? {});
    const before = await counts();
    for (const scopes of [[], ['SELF'], ['TEAM']] as const) {
      const denied = { ...context, scopes };
      for (const view of ['plans', 'inspections', 'lots'] as const)
        await expect(quality.list(view, denied)).rejects.toMatchObject({ code: 'forbidden' });
      for (const operation of [
        () => quality.createPlan({ ...planInput(), code: 'DENIED' }, denied, randomUUID()),
        () => quality.publishPlan(id(draft), denied, randomUUID()),
        () => quality.openInspection(openInput(id(draft)), denied, randomUUID()),
        () =>
          quality.transitionInspection(
            inspectionId,
            'SAMPLED',
            event('DENIED'),
            denied,
            randomUUID(),
          ),
        () =>
          quality.recordResult(
            inspectionId,
            {
              characteristicId: randomUUID(),
              measuredNumeric: '10',
              passed: true,
              notes: '',
              occurredAt: '2026-01-02T00:00:00Z',
              idempotencyKey: 'DENIED',
            },
            denied,
            randomUUID(),
          ),
        () => quality.dispose(inspectionId, 'RELEASED', event('DENIED'), denied, randomUUID()),
      ])
        await expect(operation()).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(
      quality.transitionInspection(
        inspectionId,
        'SAMPLED',
        event('FOREIGN'),
        otherContext,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      quality.dispose(inspectionId, 'RELEASED', event('FOREIGN'), otherContext, randomUUID()),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(await counts()).toEqual(before);
  });

  it('rolls back the first disposition ledger insert when the later inspection key conflicts', async () => {
    const { context } = owned();
    const { inspection, characteristic } = await open();
    await quality.transitionInspection(
      id(inspection),
      'SAMPLED',
      event('DISPOSE:INSPECTION'),
      context,
      randomUUID(),
    );
    await results(id(inspection), characteristic);
    await quality.transitionInspection(
      id(inspection),
      'COMPLETED',
      event('COMPLETE'),
      context,
      randomUUID(),
    );
    const before = await counts();
    await expect(
      quality.dispose(id(inspection), 'RELEASED', event('DISPOSE'), context, randomUUID()),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await counts()).toEqual(before);
    expect(await quality.list('lots', context)).toMatchObject([
      { qualityStatus: 'QUARANTINE', qualityEvents: [{ state: 'QUARANTINE', sequence: 1 }] },
    ]);
    expect(await quality.list('inspections', context)).toMatchObject([
      { state: 'COMPLETED', stateSequence: 3 },
    ]);
    await quality.dispose(
      id(inspection),
      'RELEASED',
      event('RETRY-FRESH-KEY'),
      context,
      randomUUID(),
    );
    expect(await quality.list('lots', context)).toMatchObject([{ qualityStatus: 'RELEASED' }]);
  });
});
