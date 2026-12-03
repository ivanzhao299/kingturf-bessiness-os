import { DomainError } from '@kingturf/domain';
import {
  allow,
  decimal,
  integer,
  jsonObject,
  mutationDto,
  objectBody,
  permittedDto,
  string,
  uuid,
} from '../../app-values.ts';
import { guardRejection } from '../../pg-rejections.ts';
import { authorizeQuery } from '../../policy.ts';
import { shipmentsAttempts } from '../dispatch/shipments.ts';
import { legacyRequest, runLegacyAttempts } from './legacy-attempts.ts';
import type { FastifyRouteGroupApp, FastifyRouteScope } from './registry.ts';

const pathname = '/api/v1/shipment-releases';
const states = ['EXCEPTION_PENDING', 'READY', 'APPROVED', 'RELEASED', 'REJECTED'];
const searchFields = ['request_number', 'orderNumber', 'productionOrderNumber', 'lotNumber'];
const shipmentGuardHints = {
  'release event sequence must be contiguous': '放行申请已更新，请刷新后再操作。',
  'ready release can only be released': '待放行的申请只能执行仓库放行。',
  'exception requires approval decision': '请先完成发货例外审批。',
  'approved exception can only be released': '已批准的例外申请只能执行仓库放行。',
  'terminal release state is immutable': '该放行申请已结案。',
  'shipment requester cannot approve own exception': '请由发货申请人以外的人员审批例外。',
  'shipment requires released gate': '请先完成仓库放行再登记发运。',
  'shipment event sequence must be contiguous': '发运状态已更新，请刷新后再操作。',
  'invalid shipment transition': '当前发运状态无法办理该操作。',
  'in-transit shipment can only be delivered': '运输中的发运单只能登记签收。',
  'delivered shipment is immutable': '该发运单已签收。',
  'delivery requires receiver, timestamp, and proof reference':
    '签收须填写签收人、时间和回单编号。',
  'shipment roll quality is not released': '成品卷尚未完成复检放行，不能发车。',
  'shipment dispatch source assignment changed':
    '出库单与运单的订单行、工单或成品卷关联已变化，不能发车。',
  'shipment dispatch contract gate failed': '合同状态已变化，不能发车。',
  'shipment dispatch production gate failed': '工单状态已变化，不能发车。',
  'shipment dispatch cost gate failed': '成本尚未有效批准，不能发车。',
  'shipment dispatch sales line gate failed': '订单行或整卷分配已变化，不能发车。',
  'shipment credit decision is not approved or current': '客户信用审批已失效，不能发车。',
  'shipment has overdue receivable': '客户存在逾期应收，不能发车。',
  'shipment payment gate changed before dispatch': '本票付款条件已变化，请刷新核对后再发车。',
  'warehouse issue gates changed': '出库条件已变化，请刷新并核对放行状态、质量和库存。',
  'shipment quota is already posted': '该发运配额已由另一张出库单过账，请刷新查看。',
  'shipment allocations exceed posted issue quantity':
    '该出库单的可分配数量已被其他运单占用，请刷新后重试。',
  'shipment return requires completed passing inspection': '退货批次须检验合格并放行后才可入库。',
};

function shipmentRepository(scope: FastifyRouteScope) {
  const repo = scope.dependencies.shipments;
  if (!repo) throw Object.assign(new Error('Shipment dependency unavailable'), { statusCode: 503 });
  return repo;
}

function readContext(scope: FastifyRouteScope) {
  const { authorization } = scope;
  const grant = authorizeQuery(authorization, 'shipment:read');
  return { actor: authorization.actor, scopes: grant.scopes, anchors: grant.anchors };
}

function registerShipmentReads(app: FastifyRouteGroupApp, scope: FastifyRouteScope) {
  const fields = scope.authorization.permissions.get('shipment:read')?.fields ?? null;
  const canRead = (field: string) => fields === null || fields.includes(field);
  app.get(pathname, { config: { rateLimit: { max: 60, timeWindow: 60_000 } } }, async (request) => {
    const { state, query, limit, cursor, summary } = request.query as Readonly<
      Record<string, string | undefined>
    >;
    const repo = shipmentRepository(scope);
    if (!(state || query || limit || cursor || summary))
      return (await runLegacyAttempts(scope, legacyRequest(request), shipmentsAttempts)).body;
    const context = readContext(scope);
    if (state && !states.includes(state))
      throw new DomainError('invalid_request', 'state is unsupported');
    if ((state && !canRead('state')) || (query && !searchFields.every(canRead)))
      throw new DomainError('forbidden', 'Field permission denied');
    if (query && query.length > 100)
      throw new DomainError('invalid_request', 'query exceeds 100 characters');
    if (summary && summary !== 'true')
      throw new DomainError('invalid_request', 'summary is unsupported');
    const filter = {
      limit: limit ? integer(Number(limit), 'limit', 1, 100) : 50,
      ...(state ? { state } : {}),
      ...(query?.trim() ? { query: query.trim() } : {}),
      ...(cursor ? { cursor: uuid(cursor, 'cursor') } : {}),
    };
    const [page, counts] = await Promise.all([
      repo.listShipmentPage(filter, context),
      summary && canRead('state') && canRead('shipments') ? repo.shipmentCounts(context) : null,
    ]);
    return {
      items: page.items.map((item) => permittedDto(item, fields)),
      nextCursor: page.nextCursor,
      ...(counts ? { summary: counts } : {}),
    };
  });
  app.get(
    `${pathname}/:id`,
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request) => {
      const context = readContext(scope);
      const id = uuid((request.params as { id: string }).id, 'releaseRequestId');
      const row = await shipmentRepository(scope).findShipmentRelease(id, context);
      if (!row) throw new DomainError('not_found', 'Shipment release not found');
      return permittedDto(row, fields);
    },
  );
}

function registerShipmentSourceRoutes(app: FastifyRouteGroupApp, scope: FastifyRouteScope) {
  app.get(
    '/api/v1/shipment-request-sources',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request) => {
      const grant = authorizeQuery(scope.authorization, 'shipment:request', [
        'salesOrderNumber',
        'salesOrderLineId',
        'lineDescription',
        'productionOrderNumber',
        'productionRollId',
        'finishedLotId',
        'rollNumber',
        'lotNumber',
        'quantity',
        'baseUnitCode',
        'sku',
      ]);
      const { query, cursor, limit } = request.query as Readonly<
        Record<string, string | undefined>
      >;
      if (query && query.length > 100)
        throw new DomainError('invalid_request', 'query exceeds 100 characters');
      let cursorLineId: string | undefined;
      let cursorRollId: string | undefined;
      if (cursor) {
        const parts = cursor.split(':');
        if (parts.length !== 2) throw new DomainError('invalid_request', 'cursor is invalid');
        cursorLineId = uuid(parts[0], 'cursor line');
        cursorRollId = uuid(parts[1], 'cursor roll');
      }
      const filter = {
        limit: limit ? integer(Number(limit), 'limit', 1, 100) : 25,
        ...(query?.trim() ? { query: query.trim() } : {}),
        ...(cursorLineId && cursorRollId ? { cursorLineId, cursorRollId } : {}),
      };
      return shipmentRepository(scope).listShipmentRequestSources(filter, {
        actor: scope.authorization.actor,
        scopes: grant.scopes,
        anchors: grant.anchors,
      });
    },
  );
  app.get(
    '/api/v1/warehouse-issue-locations',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request) => {
      const grant = authorizeQuery(scope.authorization, 'warehouse:issue', [
        'id',
        'code',
        'name',
        'availableQuantity',
      ]);
      const { releaseRequestId } = request.query as Readonly<Record<string, string | undefined>>;
      if (!releaseRequestId)
        throw new DomainError('invalid_request', 'releaseRequestId is required');
      return {
        items: await shipmentRepository(scope).listWarehouseIssueLocations(
          uuid(releaseRequestId, 'releaseRequestId'),
          { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
        ),
      };
    },
  );
}

function registerWarehouseIssueRoutes(app: FastifyRouteGroupApp, scope: FastifyRouteScope) {
  app.post(
    '/api/v1/warehouse-issues',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request) => {
      const parsed = objectBody(request.body);
      allow(parsed, ['issueNumber', 'releaseRequestId', 'locationId', 'reason', 'idempotencyKey']);
      const grant = authorizeQuery(scope.authorization, 'warehouse:issue', Object.keys(parsed));
      const result = await shipmentRepository(scope).createWarehouseIssue(
        {
          issueNumber: string(parsed.issueNumber, 'issueNumber'),
          releaseRequestId: uuid(parsed.releaseRequestId, 'releaseRequestId'),
          locationId: uuid(parsed.locationId, 'locationId'),
          reason: string(parsed.reason, 'reason'),
          idempotencyKey: string(parsed.idempotencyKey, 'idempotencyKey'),
        },
        { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
        scope.correlationId,
      );
      return mutationDto(result, scope.authorization, 'shipment:read');
    },
  );
  app.post(
    '/api/v1/warehouse-issues/:id/post',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request) => {
      const parsed = objectBody(request.body);
      allow(parsed, ['reason', 'evidence', 'idempotencyKey']);
      const grant = authorizeQuery(scope.authorization, 'warehouse:issue', Object.keys(parsed));
      let result;
      try {
        result = await shipmentRepository(scope).postWarehouseIssue(
          uuid((request.params as { id: string }).id, 'id'),
          {
            reason: string(parsed.reason, 'reason'),
            evidence: jsonObject(parsed.evidence ?? {}, 'evidence'),
            idempotencyKey: string(parsed.idempotencyKey, 'idempotencyKey'),
          },
          { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
          scope.correlationId,
        );
      } catch (error: unknown) {
        const hint = guardRejection(error, shipmentGuardHints);
        if (hint) throw new DomainError('conflict', hint);
        throw error;
      }
      return mutationDto(result, scope.authorization, 'shipment:read');
    },
  );
  app.post(
    '/api/v1/warehouse-issues/:id/cancel',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request) => {
      const parsed = objectBody(request.body);
      allow(parsed, ['reason', 'idempotencyKey']);
      const grant = authorizeQuery(scope.authorization, 'warehouse:issue', Object.keys(parsed));
      const result = await shipmentRepository(scope).cancelWarehouseIssue(
        uuid((request.params as { id: string }).id, 'id'),
        {
          reason: string(parsed.reason, 'reason'),
          idempotencyKey: string(parsed.idempotencyKey, 'idempotencyKey'),
        },
        { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
        scope.correlationId,
      );
      return mutationDto(result, scope.authorization, 'shipment:read');
    },
  );
}

function registerShipmentLifecycleRoutes(app: FastifyRouteGroupApp, scope: FastifyRouteScope) {
  app.post(
    `${pathname}/:id/shipments`,
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request) => {
      const parsed = objectBody(request.body);
      allow(parsed, [
        'shipmentNumber',
        'warehouseIssueId',
        'quantity',
        'carrierName',
        'trackingNumber',
        'idempotencyKey',
      ]);
      const grant = authorizeQuery(scope.authorization, 'shipment:dispatch', Object.keys(parsed));
      let result;
      try {
        result = await shipmentRepository(scope).confirmShipment(
          uuid((request.params as { id: string }).id, 'releaseRequestId'),
          {
            shipmentNumber: string(parsed.shipmentNumber, 'shipmentNumber'),
            warehouseIssueId: uuid(parsed.warehouseIssueId, 'warehouseIssueId'),
            quantity: decimal(parsed.quantity, 'quantity'),
            carrierName: string(parsed.carrierName, 'carrierName'),
            trackingNumber: string(parsed.trackingNumber, 'trackingNumber'),
            idempotencyKey: string(parsed.idempotencyKey, 'idempotencyKey'),
          },
          { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
          scope.correlationId,
        );
      } catch (error: unknown) {
        const hint = guardRejection(error, shipmentGuardHints);
        if (hint) throw new DomainError('conflict', hint);
        throw error;
      }
      return mutationDto(result, scope.authorization, 'shipment:read');
    },
  );
  app.post(
    '/api/v1/shipments/:id/dispatch',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request) => {
      const parsed = objectBody(request.body);
      allow(parsed, ['dispatchedAt', 'location', 'evidence', 'idempotencyKey']);
      const grant = authorizeQuery(scope.authorization, 'shipment:dispatch', Object.keys(parsed));
      let result;
      try {
        result = await shipmentRepository(scope).dispatchConfirmedShipment(
          uuid((request.params as { id: string }).id, 'shipmentId'),
          {
            dispatchedAt: string(parsed.dispatchedAt, 'dispatchedAt'),
            location: string(parsed.location, 'location'),
            evidence: jsonObject(parsed.evidence ?? {}, 'evidence'),
            idempotencyKey: string(parsed.idempotencyKey, 'idempotencyKey'),
          },
          { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
          scope.correlationId,
        );
      } catch (error: unknown) {
        const hint = guardRejection(error, shipmentGuardHints);
        if (hint) throw new DomainError('conflict', hint);
        throw error;
      }
      return mutationDto(result, scope.authorization, 'shipment:read');
    },
  );
  app.post(
    '/api/v1/shipments/:id/cancel',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request) => {
      const parsed = objectBody(request.body);
      allow(parsed, ['reason', 'idempotencyKey']);
      const grant = authorizeQuery(scope.authorization, 'shipment:dispatch', Object.keys(parsed));
      const result = await shipmentRepository(scope).cancelConfirmedShipment(
        uuid((request.params as { id: string }).id, 'shipmentId'),
        {
          reason: string(parsed.reason, 'reason'),
          idempotencyKey: string(parsed.idempotencyKey, 'idempotencyKey'),
        },
        { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
        scope.correlationId,
      );
      return mutationDto(result, scope.authorization, 'shipment:read');
    },
  );
}

function registerShipmentReturnRoutes(app: FastifyRouteGroupApp, scope: FastifyRouteScope) {
  app.get(
    '/api/v1/shipment-return-locations',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async () => {
      const grant = authorizeQuery(scope.authorization, 'shipment:return', ['id', 'code', 'name']);
      return {
        items: await shipmentRepository(scope).listShipmentReturnLocations({
          actor: scope.authorization.actor,
          scopes: grant.scopes,
          anchors: grant.anchors,
        }),
      };
    },
  );
  app.get(
    '/api/v1/shipment-return-putaway-locations',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async () => {
      const grant = authorizeQuery(scope.authorization, 'shipment:return', ['id', 'code', 'name']);
      return {
        items: await shipmentRepository(scope).listShipmentReturnPutawayLocations({
          actor: scope.authorization.actor,
          scopes: grant.scopes,
          anchors: grant.anchors,
        }),
      };
    },
  );
  app.get(
    '/api/v1/shipment-return-sources',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request) => {
      const grant = authorizeQuery(scope.authorization, 'quality:inspect', [
        'id',
        'returnNumber',
        'shipmentNumber',
        'returnLotId',
        'lotNumber',
        'itemVersionId',
        'itemName',
        'sku',
        'quantity',
        'sourceType',
      ]);
      const { query, cursor, limit } = request.query as Readonly<
        Record<string, string | undefined>
      >;
      if (query && query.length > 100)
        throw new DomainError('invalid_request', 'query exceeds 100 characters');
      const page = await shipmentRepository(scope).listShipmentReturnSources(
        {
          limit: limit ? integer(Number(limit), 'limit', 1, 100) : 25,
          ...(query?.trim() ? { query: query.trim() } : {}),
          ...(cursor ? { cursor: uuid(cursor, 'cursor') } : {}),
        },
        { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
      );
      return {
        ...page,
        items: page.items.map((item) =>
          permittedDto(
            item,
            scope.authorization.permissions.get('quality:inspect')?.fields ?? null,
          ),
        ),
      };
    },
  );
  app.post(
    '/api/v1/shipments/:id/returns',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request) => {
      const parsed = objectBody(request.body);
      allow(parsed, [
        'returnNumber',
        'quantity',
        'quarantineLocationId',
        'reason',
        'idempotencyKey',
      ]);
      const grant = authorizeQuery(scope.authorization, 'shipment:return', Object.keys(parsed));
      const result = await shipmentRepository(scope).receiveReturn(
        uuid((request.params as { id: string }).id, 'shipmentId'),
        {
          returnNumber: string(parsed.returnNumber, 'returnNumber'),
          quantity: decimal(parsed.quantity, 'quantity'),
          quarantineLocationId: uuid(parsed.quarantineLocationId, 'quarantineLocationId'),
          reason: string(parsed.reason, 'reason'),
          idempotencyKey: string(parsed.idempotencyKey, 'idempotencyKey'),
        },
        { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
        scope.correlationId,
      );
      return mutationDto(result, scope.authorization, 'shipment:read');
    },
  );
  app.post(
    '/api/v1/shipment-returns/:id/disposition',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request) => {
      const parsed = objectBody(request.body);
      allow(parsed, ['state', 'reason', 'evidence', 'putawayLocationId', 'idempotencyKey']);
      const grant = authorizeQuery(scope.authorization, 'shipment:return', Object.keys(parsed));
      const state = string(parsed.state, 'state');
      if (state !== 'POSTED' && state !== 'REJECTED')
        throw new DomainError('invalid_request', 'state must be POSTED or REJECTED');
      let result;
      try {
        result = await shipmentRepository(scope).postReturn(
          uuid((request.params as { id: string }).id, 'returnReceiptId'),
          {
            state,
            reason: string(parsed.reason, 'reason'),
            evidence: jsonObject(parsed.evidence ?? {}, 'evidence'),
            ...(state === 'POSTED'
              ? { putawayLocationId: uuid(parsed.putawayLocationId, 'putawayLocationId') }
              : {}),
            idempotencyKey: string(parsed.idempotencyKey, 'idempotencyKey'),
          },
          { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
          scope.correlationId,
        );
      } catch (error: unknown) {
        const hint = guardRejection(error, shipmentGuardHints);
        if (hint) throw new DomainError('conflict', hint);
        throw error;
      }
      return mutationDto(result, scope.authorization, 'shipment:read');
    },
  );
}

function registerShipmentLegacyRoutes(app: FastifyRouteGroupApp, scope: FastifyRouteScope) {
  for (const path of [
    pathname,
    ...['approve-exception', 'reject-exception', 'release', 'dispatch'].map(
      (action) => `${pathname}/:id/${action}`,
    ),
    '/api/v1/shipments/:id/in-transit',
    '/api/v1/shipments/:id/deliver',
  ]) {
    app.post(path, async (request, reply) => {
      shipmentRepository(scope);
      try {
        const result = await runLegacyAttempts(scope, legacyRequest(request), shipmentsAttempts);
        void reply.code(result.statusCode);
        return result.body;
      } catch (error: unknown) {
        const hint = guardRejection(error, shipmentGuardHints);
        if (hint) throw new DomainError('conflict', hint);
        throw error;
      }
    });
  }
}

export function registerShipmentRoutes(app: FastifyRouteGroupApp, scope: FastifyRouteScope) {
  registerShipmentReads(app, scope);
  registerShipmentSourceRoutes(app, scope);
  registerWarehouseIssueRoutes(app, scope);
  registerShipmentLifecycleRoutes(app, scope);
  registerShipmentReturnRoutes(app, scope);
  registerShipmentLegacyRoutes(app, scope);
}
