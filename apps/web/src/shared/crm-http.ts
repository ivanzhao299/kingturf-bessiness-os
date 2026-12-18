import type { SessionContext } from '../session';
import { json, requestId } from '../http';
import type {
  ActivityDisplayRow,
  CrmApi,
  Customer,
  Employee,
  FollowUpPorts,
  FollowUpRoot,
  FollowUpRow,
  Lead,
} from '../crm/types';
import { parseResponseRecord, type ResponseParser } from './response-parser';
import {
  parseResponseItems,
  parseCustomer360Response,
  parseCustomerPage,
  parseCursorPage,
} from './api-response-parser';

function listActiveEmployeePage(context: SessionContext, cursor?: string) {
  const query = new URLSearchParams({ status: 'active', limit: '100' });
  if (cursor) query.set('cursor', cursor);
  return json<{ items: readonly Employee[]; nextCursor: string | null }>(
    `/api/v1/employees?${query.toString()}`,
    context,
    undefined,
    parseCursorPage,
  );
}

function createFollowUps(
  root: FollowUpRoot,
  context: SessionContext,
): Omit<FollowUpPorts, 'canSeeAll'> {
  const base = `/api/v1/${root}`;
  return {
    list: (all) =>
      json(
        `${base}/follow-ups?view=${all ? 'all' : 'mine'}`,
        context,
        undefined,
        parseResponseRecord,
      ),
    get: async (id) =>
      (
        await json<{ item: FollowUpRow | null }>(
          `${base}/${id}/follow-up`,
          context,
          undefined,
          parseResponseRecord,
        )
      ).item,
    write: (id, command) =>
      json(
        `${base}/${id}/follow-up`,
        context,
        { method: 'PUT', body: JSON.stringify(command) },
        parseResponseRecord,
      ),
  };
}

function createLeadActivityApi(
  context: SessionContext,
): Pick<CrmApi, 'listLeadActivities' | 'createLeadActivity'> {
  return {
    async listLeadActivities(leadId) {
      return (
        await json<{ items: ActivityDisplayRow[] }>(
          `/api/v1/leads/${leadId}/activities`,
          context,
          undefined,
          parseResponseItems,
        )
      ).items;
    },
    createLeadActivity: (leadId, input, key) =>
      json(
        `/api/v1/leads/${leadId}/activities`,
        context,
        { method: 'POST', body: JSON.stringify(input), headers: { 'idempotency-key': key } },
        parseResponseRecord,
      ),
  };
}

export function createFetchCrmApi(context: SessionContext): CrmApi {
  const post = <T>(
    path: string,
    body: unknown,
    headers?: HeadersInit,
    decode: ResponseParser<unknown> | null = null,
  ) =>
    json<T>(
      path,
      context,
      {
        method: 'POST',
        body: JSON.stringify(body),
        ...(headers === undefined ? {} : { headers }),
      },
      decode,
    );
  return {
    // TD-CRM-006：既有信用端点（同一封装：超时 / 关联 ID / 错误映射沿用）；行形态为 pg 蛇形列名。
    async listCreditLimits() {
      return (
        await json<{ items: Record<string, unknown>[] }>(
          '/api/v1/credit-limits',
          context,
          undefined,
          parseResponseItems,
        )
      ).items;
    },
    async listCreditDecisions() {
      return (
        await json<{ items: Record<string, unknown>[] }>(
          '/api/v1/credit-decisions',
          context,
          undefined,
          parseResponseItems,
        )
      ).items;
    },
    async listEmployees() {
      return (
        await json<{ items: Employee[] }>(
          '/api/v1/employees',
          context,
          undefined,
          parseResponseItems,
        )
      ).items;
    },
    listEmployeesPage: (cursor) => listActiveEmployeePage(context, cursor),
    async listLeadConversionCustomers(leadId, query) {
      const params = new URLSearchParams({ q: query });
      const result = await json<{ items: { id: string; customerNumber: string; name: string }[] }>(
        `/api/v1/leads/${encodeURIComponent(leadId)}/conversion-customers?${params.toString()}`,
        context,
        undefined,
        parseResponseItems,
      );
      return result.items;
    },
    async convertLead(lead, input, idempotencyKey) {
      return post(
        `/api/v1/leads/${encodeURIComponent(lead.id)}/convert`,
        { ...input, expectedVersion: lead.version },
        { 'Idempotency-Key': idempotencyKey },
        parseResponseRecord,
      );
    },
    async websiteLeadInquiry(leadId) {
      const result = await json<{ item: import('../crm/types').LeadWebsiteInquiry | null }>(
        `/api/v1/leads/${encodeURIComponent(leadId)}/website-inquiry`,
        context,
        undefined,
        parseResponseRecord,
      );
      return result.item;
    },
    async listCustomers() {
      return (
        await json<{ items: Customer[] }>(
          '/api/v1/customers',
          context,
          undefined,
          parseResponseItems,
        )
      ).items;
    },
    async listCustomerPage(queryText, cursor, status, limit = 50) {
      const query = new URLSearchParams({ limit: String(limit) });
      if (queryText.trim()) query.set('q', queryText.trim());
      if (cursor) query.set('cursor', cursor);
      if (status && status !== 'ALL') query.set('status', status);
      return json<{
        items: readonly Customer[];
        nextCursor: string | null;
        summary: Readonly<{ total: number; active: number; newThisMonth: number }>;
      }>(`/api/v1/customers?${query.toString()}`, context, undefined, parseCustomerPage);
    },
    customer360: (id) =>
      json(`/api/v1/customers/${id}/360`, context, undefined, parseCustomer360Response),
    createCustomer: (input) => post('/api/v1/customers', input, undefined, parseResponseRecord),
    createContact: (customerId, input) =>
      post(`/api/v1/customers/${customerId}/contacts`, input, undefined, parseResponseRecord),
    transitionCustomer: (customer, status, reason) =>
      json(
        `/api/v1/customers/${customer.id}`,
        context,
        {
          method: 'PATCH',
          body: JSON.stringify({ status, reason, expectedVersion: customer.version }),
        },
        parseResponseRecord,
      ),
    addContact: (id, name, email) =>
      post(`/api/v1/customers/${id}/contacts`, {
        name,
        email,
        title: null,
        phone: null,
        primary: false,
      }),
    addActivity: (id, summary) =>
      post(
        `/api/v1/customers/${id}/activities`,
        { leadId: null, type: 'NOTE', occurredAt: new Date().toISOString(), summary, details: {} },
        { 'idempotency-key': requestId() },
      ),
    createActivity: (customerId, input) =>
      post(
        `/api/v1/customers/${customerId}/activities`,
        input,
        { 'idempotency-key': requestId() },
        parseResponseRecord,
      ),
    assignCustomer: (customer, assigneeId, reason) =>
      post(
        `/api/v1/customers/${customer.id}/ownership`,
        {
          assigneeId,
          reason,
          expectedVersion: customer.version,
          reassignment: customer.ownerId !== null,
        },
        undefined,
        parseResponseRecord,
      ),
    followUps: (root) => createFollowUps(root, context),
    ...createLeadActivityApi(context),
    async listPool() {
      return (
        await json<{ items: Lead[] }>('/api/v1/leads/pool', context, undefined, parseResponseItems)
      ).items;
    },
    async listLeads() {
      return (
        await json<{ items: Lead[] }>('/api/v1/leads', context, undefined, parseResponseItems)
      ).items;
    },
    createLead: (input) => post('/api/v1/leads', input, undefined, parseResponseRecord),
    claimLead: (lead) =>
      post(
        `/api/v1/leads/${lead.id}/claim`,
        { expectedVersion: lead.version },
        { 'idempotency-key': requestId() },
        parseResponseRecord,
      ),
    transitionLead: (lead, status, reason) =>
      post(
        `/api/v1/leads/${lead.id}/transition`,
        {
          status,
          reason,
          expectedVersion: lead.version,
        },
        undefined,
        parseResponseRecord,
      ),
    assignLead: (lead, assigneeId, reason) =>
      post(
        `/api/v1/leads/${lead.id}/${lead.ownerId === null ? 'assign' : 'reassign'}`,
        {
          assigneeId,
          reason,
          expectedVersion: lead.version,
        },
        undefined,
        parseResponseRecord,
      ),
    releaseLead: (lead, reason) =>
      post(
        `/api/v1/leads/${lead.id}/release`,
        { reason, expectedVersion: lead.version },
        undefined,
        parseResponseRecord,
      ),
  };
}
