import { el } from '../dom';
import { registerRelatedRecord } from './related-record';
import { openOrderReleaseForm } from './order-release-form';
import type { FulfillmentViewContext } from './fulfillment-view-ports';
import { allocateSignedDiscount } from './order-discount-allocation';

export function appendSalesOrdersView(context: FulfillmentViewContext): void {
  const { workspace, status, controller, permissions } = context;
  const { recordText, textValue, recordValue, displayMoney } = context.ports;
  const panel = el('section', 'qtc-workbench order-workbench');
  const heading = el('div', 'pipeline-heading');
  const copy = el('div');
  copy.append(el('h2', '', '订单释放'), el('p', '', '报价、信用、合同与订单依据'));
  const quotes = (controller.views.get('/api/v1/quotes') ?? []).filter(
    (item) => item.status === 'ISSUED' && typeof item.issuedSnapshotId === 'string',
  );
  const decisions = (controller.views.get('/api/v1/credit-decisions') ?? []).filter(
    (item) => recordText(item, 'effectiveStatus', 'effective_status') === 'APPROVED',
  );
  const contracts = (controller.views.get('/api/v1/contracts') ?? []).filter(
    (item) =>
      recordText(item, 'effectiveStatus', 'effectiveStatus') === 'SIGNED' &&
      Boolean(recordText(item, 'signatureEvidenceId', 'signatureEvidenceId')),
  );
  const releaseOptions = recordValue(
    (controller.views.get('/api/v1/sales-order-release-options') ?? [])[0],
  );
  const rawItemVersions = Array.isArray(releaseOptions.itemVersions)
    ? releaseOptions.itemVersions.map(recordValue)
    : [];
  const rawUnitConversions = Array.isArray(releaseOptions.unitConversions)
    ? releaseOptions.unitConversions.map(recordValue)
    : [];
  const releaseActions = el('div', 'order-release-choices');
  if (permissions.has('sales-order:create')) {
    for (const quote of quotes) {
      const quoteId = textValue(quote.id, '');
      const quoteContracts = contracts.filter(
        (contract) =>
          recordText(contract, 'quoteRevisionId', 'quote_revision_id') === quoteId &&
          Boolean(recordText(contract, 'paymentPlanVersionId', 'paymentPlanVersionId')),
      );
      const quoteDecisions = decisions.filter(
        (decision) => recordText(decision, 'quoteRevisionId', 'quote_revision_id') === quoteId,
      );
      const rawQuoteLines = Array.isArray(quote.lines) ? quote.lines.map(recordValue) : [];
      if (!quoteContracts.length || !quoteDecisions.length || !rawQuoteLines.length) continue;
      let allocations: ReturnType<typeof allocateSignedDiscount>;
      try {
        allocations = allocateSignedDiscount(
          rawQuoteLines.map((line) => ({
            quoteLineId: recordText(line, 'id', 'id'),
            lineNumber: Number(recordText(line, 'lineNumber', 'line_number')),
            grossTotal: recordText(line, 'total', 'total'),
          })),
          recordText(quote, 'discount', 'discount', '0'),
        );
      } catch {
        continue;
      }
      const orderLines = rawQuoteLines.map((line) => {
        const id = recordText(line, 'id', 'id');
        const net = allocations.find((entry) => entry.quoteLineId === id);
        return {
          id,
          line_number: Number(recordText(line, 'lineNumber', 'line_number')),
          description: recordText(line, 'description', 'description'),
          quantity: recordText(line, 'quantity', 'quantity'),
          unit_code: recordText(line, 'unitCode', 'unit_code'),
          unit_price: recordText(line, 'unitPrice', 'unit_price'),
          netTotal: net?.netTotal ?? '0.000000',
        };
      });
      const create = el('button', 'primary', `释放 ${textValue(quote.quoteNumber, '报价')}`);
      create.addEventListener('click', () => {
        openOrderReleaseForm(
          workspace,
          {
            quoteRevisionId: quoteId,
            quoteSnapshotId: textValue(quote.issuedSnapshotId, ''),
            customerId: textValue(quote.customerId, ''),
            opportunityId: textValue(quote.opportunityId, ''),
            quoteNumber: textValue(quote.quoteNumber, '报价'),
            currency: recordText(quote, 'currency', 'currency'),
            total: recordText(quote, 'total', 'total'),
            lines: orderLines,
            creditDecisions: quoteDecisions.map((decision) => ({
              id: textValue(decision.id, ''),
              valid_until: recordText(decision, 'validUntil', 'valid_until'),
            })),
            contracts: quoteContracts.map((contract) => ({
              id: textValue(contract.id, ''),
              contract_number: recordText(contract, 'contractNumber', 'contract_number'),
              signature_evidence_id: recordText(
                contract,
                'signatureEvidenceId',
                'signatureEvidenceId',
              ),
              payment_plan_version_id: recordText(
                contract,
                'paymentPlanVersionId',
                'paymentPlanVersionId',
              ),
            })),
            itemVersions: rawItemVersions.map((item) => ({
              id: recordText(item, 'id', 'id'),
              sku: recordText(item, 'sku', 'sku'),
              name: recordText(item, 'name', 'name'),
              base_unit_code: recordText(item, 'baseUnitCode', 'base_unit_code'),
            })),
            unitConversions: rawUnitConversions.map((conversion) => ({
              sales_unit_code: recordText(conversion, 'salesUnitCode', 'sales_unit_code'),
              base_unit_code: recordText(conversion, 'baseUnitCode', 'base_unit_code'),
              conversion_factor: recordText(conversion, 'conversionFactor', 'conversion_factor'),
            })),
          },
          async (payload) => {
            await controller.submit('/api/v1/sales-orders', payload);
            await controller.load();
            status.textContent = controller.message;
          },
        );
      });
      releaseActions.append(create);
    }
  }
  heading.append(copy, releaseActions);
  panel.append(heading);
  const list = el('div', 'qtc-list');
  const related = new Map<string, HTMLElement>();
  for (const order of controller.views.get('/api/v1/sales-orders') ?? []) {
    const card = el('article', 'qtc-card');
    if (typeof order.id === 'string') related.set(order.id, card);
    card.append(
      el('p', 'eyebrow', recordText(order, 'orderNumber', 'order_number', '销售订单')),
      el(
        'strong',
        '',
        displayMoney(
          recordText(order, 'currency', 'currency'),
          recordText(order, 'total', 'total', '—'),
        ),
      ),
      el('span', 'ctr-state state-released', recordText(order, 'status', 'status', 'RELEASED')),
      el(
        'p',
        'version-pin',
        `报价 ${recordText(order, 'quoteRevisionId', 'quote_revision_id').slice(0, 8)} · 信用 ${recordText(order, 'creditDecisionId', 'credit_decision_id').slice(0, 8)} · 合同 ${recordText(order, 'contractRevisionId', 'contract_revision_id').slice(0, 8)}`,
      ),
    );
    list.append(card);
  }
  if (!list.childElementCount) list.append(el('p', 'pipeline-empty', '暂无已释放订单。'));
  panel.append(list);
  workspace.append(panel);
  queueMicrotask(() => {
    if (!panel.isConnected) return;
    registerRelatedRecord(workspace, panel, 'sales-orders', (id) => {
      const card = related.get(id);
      if (!card) return;
      globalThis.requestAnimationFrame(() => {
        card.setAttribute('tabindex', '-1');
        card.focus();
        card.scrollIntoView({ block: 'center' });
      });
    });
  });
}
