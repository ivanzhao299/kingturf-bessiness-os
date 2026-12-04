import { z } from 'zod';
import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { ApiRequest, ApiResponse } from '../api-types.ts';
import { authorizeBatch, type BusinessDataRepository } from './repository.ts';
import { parseBatch, parseRecord, previewBatch, recordKinds } from './model.ts';
import { authorizeQuery } from '../policy.ts';

export async function dispatchBusinessData(
  request: ApiRequest,
  repository: BusinessDataRepository | undefined,
  context: AuthorizationContext,
  correlationId: string,
): Promise<ApiResponse | null> {
  if (!request.pathname.startsWith('/api/v1/business-data/')) return null;
  // Deny before revealing whether persistence is configured.
  authorizeQuery(context, 'business-data:read');
  if (!repository)
    return {
      statusCode: 503,
      body: { error: { code: 'unavailable', message: '基础台账暂不可用', correlationId } },
    };
  if (request.method === 'GET' && request.pathname === '/api/v1/business-data/records') {
    const query = z
      .strictObject({
        kind: z.enum(
          recordKinds as [(typeof recordKinds)[number], ...(typeof recordKinds)[number][]],
        ),
        cursor: z.uuid().optional(),
      })
      .safeParse(request.query ?? {});
    if (!query.success)
      throw new DomainError('invalid_request', '请选择台账类型，或重新从第一页查询');
    return {
      statusCode: 200,
      body: await repository.list(context, query.data.kind, query.data.cursor ?? null),
    };
  }
  if (request.method === 'POST' && request.pathname === '/api/v1/business-data/batches/preview') {
    const records = parseBatch(request.body);
    authorizeBatch(records, context);
    return { statusCode: 200, body: previewBatch(records) };
  }
  if (request.method === 'POST' && request.pathname === '/api/v1/business-data/batches')
    return {
      statusCode: 200,
      body: await repository.saveBatch(parseBatch(request.body), context, correlationId),
    };
  const id = /^\/api\/v1\/business-data\/records\/([a-f0-9-]+)$/u.exec(request.pathname)?.[1];
  if (request.method === 'PUT' && id) {
    const body = z
      .strictObject({ expectedVersion: z.number().int().positive(), record: z.unknown() })
      .safeParse(request.body);
    if (!z.uuid().safeParse(id).success || !body.success)
      throw new DomainError('invalid_request', '记录编号或版本不正确');
    return {
      statusCode: 200,
      body: await repository.update(
        id,
        body.data.expectedVersion,
        parseRecord(body.data.record),
        context,
        correlationId,
      ),
    };
  }
  throw new DomainError('not_found', '基础台账操作不存在');
}
