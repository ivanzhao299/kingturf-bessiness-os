import { type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { recordScopeSql } from './scope-sql.ts';

type Db = SqlClient & Pick<Database, 'transaction'>;
type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
  /** Source grants are supplied by the HTTP route. Direct repository callers retain the original scope. */
  sources?: Readonly<
    Record<string, Readonly<{ scopes: readonly DataScope[]; anchors: readonly ScopeAnchor[] }>>
  >;
}>;
export class PostgresDashboardRepository {
  public constructor(private readonly db: Db) {}
  public async get(
    input: { from: string; to: string; currency: string },
    context: Context,
  ): Promise<JsonObject> {
    // A1-P1-1（A-F2）：relationshipOnly 退役——dashboard 与其他域对齐缺省
    // organizationJoin 形态（TEAM 锚点 depth<=1）。
    const parameters: unknown[] = [context.actor.companyId, input.from, input.to, input.currency];
    const scopeFor = (capability: string): string => {
      const source = context.sources?.[capability];
      if (context.sources && !source) return 'false';
      const dashboard = recordScopeSql(
        context.scopes,
        context.anchors,
        context.actor,
        'c',
        parameters.length + 1,
      );
      parameters.push(...dashboard.values);
      if (!source) return dashboard.sql;
      const sourceScope = recordScopeSql(
        source.scopes,
        source.anchors,
        context.actor,
        'c',
        parameters.length + 1,
      );
      parameters.push(...sourceScope.values);
      return `(${dashboard.sql}) AND (${sourceScope.sql})`;
    };
    const ordersScope = scopeFor('sales-order:read');
    const quotesScope = scopeFor('quote:read');
    const commissionsScope = scopeFor('commission:read');
    const opportunitiesScope = scopeFor('opportunity:read');
    const arScope = scopeFor('ar:read');
    const allocationsScope = scopeFor('reconciliation:read');
    const risksScope = scopeFor('risk:read');
    const row = (
      await this.db.query<{ item: JsonObject }>(
        `WITH
      visible_orders AS(SELECT o.*,qr.margin FROM sales_orders o JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id JOIN quote_revisions qr ON qr.id=o.quote_revision_id AND qr.tenant_id=o.tenant_id WHERE o.tenant_id=$1 AND o.status='RELEASED' AND o.currency=$4 AND o.created_at>=$2 AND o.created_at<$3 AND ${ordersScope}),
      visible_quote_orders AS(SELECT o.*,qr.margin FROM sales_orders o JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id JOIN quote_revisions qr ON qr.id=o.quote_revision_id AND qr.tenant_id=o.tenant_id WHERE o.tenant_id=$1 AND o.status='RELEASED' AND o.currency=$4 AND o.created_at>=$2 AND o.created_at<$3 AND ${quotesScope}),
      visible_commissions AS(SELECT cc.* FROM effective_commission_cases cc JOIN sales_orders o ON o.id=cc.sales_order_id AND o.tenant_id=cc.tenant_id JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id WHERE cc.tenant_id=$1 AND cc.currency=$4 AND cc.accounting_period>=to_char($2::timestamptz AT TIME ZONE 'UTC','YYYY-MM') AND cc.accounting_period<=to_char(($3::timestamptz - interval '1 day') AT TIME ZONE 'UTC','YYYY-MM') AND ${commissionsScope}),
      visible_commission_events AS(SELECT le.* FROM commission_ledger_entries le JOIN effective_commission_cases cc ON cc.id=le.commission_case_id AND cc.tenant_id=le.tenant_id JOIN sales_orders o ON o.id=cc.sales_order_id AND o.tenant_id=cc.tenant_id JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id WHERE le.tenant_id=$1 AND cc.currency=$4 AND le.state IN('PAID','CLAWED_BACK') AND le.occurred_at>=$2 AND le.occurred_at<$3 AND ${commissionsScope}),
      visible_opportunities AS(SELECT op.* FROM opportunities op JOIN customers c ON c.id=op.customer_id AND c.tenant_id=op.tenant_id WHERE op.tenant_id=$1 AND op.currency=$4 AND op.created_at>=$2 AND op.created_at<$3 AND ${opportunitiesScope}),
      visible_ar AS(SELECT b.*,d.sales_order_id,d.document_number,d.document_type FROM ar_open_item_balances b JOIN ar_documents d ON d.id=b.ar_document_id AND d.tenant_id=b.tenant_id JOIN customers c ON c.id=b.customer_id AND c.tenant_id=b.tenant_id WHERE b.tenant_id=$1 AND b.currency=$4 AND d.posted_at<=now() AND ${arScope}),
      visible_allocations AS(SELECT a.* FROM allocation_entries a JOIN ar_open_items oi ON oi.id=a.ar_open_item_id AND oi.tenant_id=a.tenant_id JOIN ar_documents d ON d.id=oi.ar_document_id AND d.tenant_id=oi.tenant_id JOIN customers c ON c.id=oi.customer_id AND c.tenant_id=oi.tenant_id WHERE a.tenant_id=$1 AND a.currency=$4 AND d.document_type='INVOICE' AND a.created_at>=$2 AND a.created_at<$3 AND ${allocationsScope}),
      visible_risks AS(SELECT re.*,rt.id task_id,rt.effective_state,rt.assignee_employee_id FROM risk_evaluations re JOIN sales_orders o ON o.id=re.sales_order_id AND o.tenant_id=re.tenant_id JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id LEFT JOIN effective_risk_tasks rt ON rt.risk_evaluation_id=re.id AND rt.tenant_id=re.tenant_id WHERE re.tenant_id=$1 AND re.created_at<=now() AND ${risksScope})
      SELECT jsonb_build_object(
        'filters',jsonb_build_object('from',$2::timestamptz,'to',$3::timestamptz,'currency',$4),
        'refreshedAt',now(),
        'metrics',jsonb_build_object(
          'weightedForecast',jsonb_build_object('value',coalesce((SELECT sum(value*probability_basis_points/10000) FROM visible_opportunities WHERE status NOT IN('WON','LOST')),0),'unit',$4,'basis','opportunities created in period × probability','source','opportunities'),
          'bookedRevenue',jsonb_build_object('value',coalesce((SELECT sum(total) FROM visible_orders),0),'unit',$4,'basis','orders created in period','source','sales_orders'),
          'grossMargin',jsonb_build_object('value',coalesce((SELECT sum(margin) FROM visible_quote_orders),0),'unit',$4,'basis','period order pinned quote margin (estimate)','source','quote_revisions'),
          'cashCollected',jsonb_build_object('value',coalesce((SELECT sum(amount) FROM visible_allocations),0),'unit',$4,'basis','allocation posting date','source','allocation_entries'),
          'invoiceOutstanding',jsonb_build_object('value',coalesce((SELECT sum(remaining_amount) FROM visible_ar WHERE document_type='INVOICE'),0),'unit',$4,'basis','current open invoice balance','source','ar_open_item_balances'),
          'unappliedCredit',jsonb_build_object('value',coalesce((SELECT sum(remaining_amount) FROM visible_ar WHERE document_type='CREDIT_NOTE'),0),'unit',$4,'basis','current unapplied credit','source','ar_open_item_balances'),
          'openReceivable',jsonb_build_object('value',coalesce((SELECT sum(CASE WHEN document_type='INVOICE' THEN remaining_amount ELSE -remaining_amount END) FROM visible_ar),0),'unit',$4,'basis','current invoice balance minus unapplied credit','source','ar_open_item_balances'),
          'overdueReceivable',jsonb_build_object('value',coalesce((SELECT sum(remaining_amount) FROM visible_ar WHERE document_type='INVOICE' AND due_at<now()),0),'unit',$4,'basis','current overdue invoices only','source','ar_open_item_balances'),
          'releasedOrders',jsonb_build_object('value',(SELECT count(*) FROM visible_orders),'unit','orders','basis','currently released orders created in period','source','sales_orders'),
          'activeRisks',jsonb_build_object('value',(SELECT count(*) FROM visible_risks WHERE effective_state IS NULL OR effective_state<>'CLOSED'),'unit','cases','basis','current responsibility-task state','source','risk_evaluations'),
          'criticalRisks',jsonb_build_object('value',(SELECT count(*) FROM visible_risks WHERE severity='CRITICAL' AND (effective_state IS NULL OR effective_state<>'CLOSED')),'unit','cases','basis','current responsibility-task state','source','risk_evaluations'),
          'commissionAccrued',jsonb_build_object('value',coalesce((SELECT sum(commission_amount) FROM visible_commissions WHERE effective_state<>'CANCELLED'),0),'unit',$4,'basis','non-cancelled commission cases by attribution month; clawback does not erase original accrual','source','commission_cases'),
          'commissionPaid',jsonb_build_object('value',coalesce((SELECT sum(amount) FROM visible_commission_events WHERE state='PAID'),0),'unit',$4,'basis','commission payment ledger events by occurred_at','source','commission_ledger_entries'),
          'commissionClawedBack',jsonb_build_object('value',coalesce((SELECT sum(amount) FROM visible_commission_events WHERE state='CLAWED_BACK'),0),'unit',$4,'basis','commission clawback ledger events by occurred_at','source','commission_ledger_entries')
        ),
        'drilldowns',jsonb_build_object(
          'orders',coalesce((SELECT jsonb_agg(x ORDER BY (x->>'total')::numeric DESC) FROM(SELECT jsonb_build_object('id',id,'orderNumber',order_number,'total',total,'status',status) x FROM visible_orders ORDER BY total DESC,id LIMIT 20)s),'[]'::jsonb),
          'overdue',coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'documentNumber',document_number,'remaining',remaining_amount,'dueAt',due_at) ORDER BY due_at) FROM visible_ar WHERE document_type='INVOICE' AND remaining_amount>0 AND due_at<now()),'[]'::jsonb),
          'risks',coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'salesOrderId',sales_order_id,'severity',severity,'score',score,'taskId',task_id,'state',effective_state,'assigneeEmployeeId',assignee_employee_id) ORDER BY score DESC,created_at DESC) FROM visible_risks WHERE effective_state IS NULL OR effective_state<>'CLOSED'),'[]'::jsonb)
        )
      ) item`,
        parameters,
      )
    ).rows[0];
    return (
      row?.item ?? {
        filters: input,
        refreshedAt: new Date().toISOString(),
        metrics: {},
        drilldowns: {},
      }
    );
  }
}
