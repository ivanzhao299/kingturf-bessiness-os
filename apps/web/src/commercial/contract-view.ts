import { el } from '../dom';
import { openForm } from '../shared/forms';
import type { CreditContractViewContext } from './credit-contract-view-ports';
import { createContractDocumentPanel } from './contract-documents';
import { openContractPaymentPlanForm } from './payment-plan-form';

function appendContractHeading(
  context: CreditContractViewContext,
  issuedQuotes: readonly Record<string, unknown>[],
  heading: HTMLElement,
  copy: HTMLElement,
): void {
  const { workspace, status, controller, permissions } = context;
  const { textValue } = context.ports;
  if (permissions.has('contract:revise') && issuedQuotes.length > 0) {
    const createContract = el('button', 'primary', '＋ 新建合同');
    createContract.addEventListener('click', () => {
      const choices = issuedQuotes.flatMap((item) => {
        // The issued quote read model already carries the customer pinned to the
        // quote. Contract specialists have quote:read but intentionally do not
        // have opportunity:read, so deriving this from the full opportunity list
        // made the authorized quote selector empty for that role.
        const customerId = textValue(item.customerId, '');
        if (!customerId) return [];
        return [
          {
            quoteRevisionId: textValue(item.id, ''),
            quoteSnapshotId: textValue(item.issuedSnapshotId, ''),
            quoteNumber: textValue(item.quoteNumber, '报价'),
            customerId,
            opportunityId: textValue(item.opportunityId, ''),
            currency: textValue(item.currency, ''),
            total: textValue(item.total, ''),
          },
        ];
      });
      openContractPaymentPlanForm(
        workspace,
        choices,
        async ({ quote, contractNumber, content, stages }) => {
          await controller.submit('/api/v1/contracts', {
            customerId: quote.customerId,
            opportunityId: quote.opportunityId,
            contractNumber,
            quoteRevisionId: quote.quoteRevisionId,
            quoteSnapshotId: quote.quoteSnapshotId,
            content,
            paymentPlanStages: stages,
          });
          await controller.load();
          status.textContent = controller.message;
        },
      );
    });
    heading.append(copy, createContract);
  } else heading.append(copy);
}

function createContractCard(
  context: CreditContractViewContext,
  contract: Record<string, unknown>,
): HTMLElement {
  const { workspace, status, controller, permissions } = context;
  const { textValue, recordText, recordValue } = context.ports;
  const state = recordText(contract, 'effectiveStatus', 'effectiveStatus', 'DRAFT');
  const content = recordValue(contract.content);
  const card = el('article', 'qtc-card');
  card.append(
    el(
      'p',
      'eyebrow',
      `${recordText(contract, 'contractNumber', 'contractNumber', '合同')} · 第 ${recordText(contract, 'revision', 'revision', '1')} 版`,
    ),
    el('strong', '', state === 'SIGNED' ? '合同已签署' : '合同待签署'),
    el('span', `ctr-state state-${state.toLocaleLowerCase()}`, state),
    el('p', 'muted', `付款：${textValue(content.paymentTerms, '—')}`),
    el('p', 'muted', `交付：${textValue(content.deliveryTerms, '—')}`),
    el(
      'code',
      'input-hash',
      `签署存证 ${recordText(contract, 'contentHash', 'content_hash').slice(0, 16)}…`,
    ),
  );
  const documentPanel = createContractDocumentPanel(context, contract);
  card.append(documentPanel);
  const paymentPlanVersionId = recordText(contract, 'paymentPlanVersionId', 'paymentPlanVersionId');
  if (state === 'DRAFT' && !paymentPlanVersionId && permissions.has('contract:revise')) {
    const quote = (controller.views.get('/api/v1/quotes') ?? []).find(
      (item) => item.id === contract.quote_revision_id,
    );
    const customerId = quote ? textValue(quote.customerId, '') : '';
    if (quote && customerId) {
      const supplement = el('button', 'secondary', '补录付款计划');
      supplement.addEventListener('click', () => {
        openContractPaymentPlanForm(
          workspace,
          [
            {
              quoteRevisionId: textValue(quote.id, ''),
              quoteSnapshotId: textValue(contract.quote_snapshot_id, ''),
              quoteNumber: textValue(quote.quoteNumber, '报价'),
              customerId: customerId,
              opportunityId: textValue(quote.opportunityId, ''),
              currency: textValue(quote.currency, ''),
              total: textValue(quote.total, ''),
            },
          ],
          async ({ stages }) => {
            await controller.submit(
              `/api/v1/contracts/${textValue(contract.id, '')}/payment-plan`,
              {
                paymentPlanStages: stages,
              },
            );
            await controller.load();
            status.textContent = controller.message;
          },
          'supplement',
        );
      });
      card.append(supplement);
    }
  }
  if (state === 'DRAFT' && permissions.has('contract:sign')) {
    const sign = el('button', 'primary', '记录签署回执');
    sign.addEventListener('click', () => {
      openForm(
        workspace,
        '记录合同签署',
        '签署平台回执、签署时间和载荷哈希将作为不可变证据保存。',
        [
          { name: 'provider', label: '签署平台', required: true, value: '线下盖章' },
          { name: 'providerReceiptId', label: '回执编号', required: true },
          { name: 'signedAt', label: '签署日期', type: 'date', required: true },
          { name: 'signer', label: '签署人 / 经办人', required: true },
        ],
        '确认签署',
        async (values) => {
          await controller.submit(`/api/v1/contracts/${textValue(contract.id, '')}/sign`, {
            provider: values.provider ?? '',
            providerReceiptId: values.providerReceiptId ?? '',
            payload: { signer: values.signer ?? '', acknowledged: true },
            signedAt: new Date(`${values.signedAt ?? ''}T12:00:00.000Z`).toISOString(),
          });
          await controller.load();
          status.textContent = controller.message;
        },
      );
    });
    card.append(sign);
  }
  return card;
}

export function appendContractView(context: CreditContractViewContext): void {
  const { workspace, controller } = context;
  const contractPanel = el('section', 'qtc-workbench contract-workbench');
  const heading = el('div', 'pipeline-heading');
  const copy = el('div');
  copy.append(el('h2', '', '合同与签署'), el('p', '', '合同版本、报价依据与签署记录'));
  const issuedQuotes = (controller.views.get('/api/v1/quotes') ?? []).filter(
    (item) => item.status === 'ISSUED' && typeof item.issuedSnapshotId === 'string',
  );
  appendContractHeading(context, issuedQuotes, heading, copy);
  contractPanel.append(heading);
  const contracts = controller.views.get('/api/v1/contracts') ?? [];
  const list = el('div', 'qtc-list');
  for (const contract of contracts) {
    const card = createContractCard(context, contract);
    list.append(card);
  }
  if (contracts.length === 0) list.append(el('p', 'pipeline-empty', '暂无合同修订。'));
  contractPanel.append(list);
  workspace.append(contractPanel);
}
