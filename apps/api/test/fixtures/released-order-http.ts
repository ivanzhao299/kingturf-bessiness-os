/** Seed a valid commercial→QTC→legal graph through the application's real HTTP API.
 * Receipts are synthetic local evidence; no provider or production endpoint is called. */
export async function releasedOrderFixture(
  request: (
    path: string,
    token: string,
    body?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
  builder: string,
  approver: string,
  stopAfterSignature = false,
  quoteLineQuantity = '1',
  options: Readonly<{
    fullyFunded?: boolean;
    shipmentStageCount?: number;
    orderReleaseFixedAmount?: string;
    keyPrefix?: string;
    skipCommissionAccrual?: boolean;
    existingCustomer?: Readonly<{ id: string; creditLimitId: string; creditValidUntil: string }>;
    quotePricing?: Readonly<{
      subtotal: string;
      discount: string;
      total: string;
      cost: string;
      margin: string;
      marginBasisPoints: number;
      discountBasisPoints: number;
    }>;
    productLine?: Readonly<{
      itemVersionId: string;
      requiredAt: string;
      quantity?: string;
      salesUnitCode: string;
      baseUnitCode: string;
      conversionFactor?: string;
      baseQuantity: string;
    }>;
    productLineQuantities?: readonly string[];
    lookupOrderLineId?: (orderId: string) => Promise<string>;
  }> = {},
): Promise<{
  orderId: string;
  customerId: string;
  opportunityId: string;
  collectionId: string;
  handoffId: string;
  quoteRevisionId: string;
  quoteSnapshotId: string;
  creditDecisionId: string;
  contractRevisionId: string;
  signatureEvidenceId: string;
  orderLineId: string;
  itemVersionId: string;
  requiredAt: string;
  arDocumentId: string;
  paymentId: string;
  reconciliationRunId: string;
}> {
  const resolvedQuantity = options.productLine?.quantity ?? quoteLineQuantity;
  const shipmentStageCount = options.shipmentStageCount ?? 1;
  if (!Number.isInteger(shipmentStageCount) || shipmentStageCount < 1 || shipmentStageCount > 12)
    throw new Error('Fixture shipment stage count must be between 1 and 12');
  if (!/^\d+$/u.test(resolvedQuantity) || BigInt(resolvedQuantity) <= 0n)
    throw new Error('Fixture quote quantity must be a positive integer');
  const pricing = options.quotePricing ?? {
    subtotal: '1000000',
    discount: '50000',
    total: '950000',
    cost: '700000',
    margin: '250000',
    marginBasisPoints: 2631,
    discountBasisPoints: 500,
  };
  const { subtotal: quoteGross, discount: quoteDiscount, total: quoteNet } = pricing;
  const named = (value: string) => (options.keyPrefix ? `${options.keyPrefix}-${value}` : value);
  const quoteUnitPrice = (BigInt(quoteGross) / BigInt(resolvedQuantity)).toString();
  const lineQuantities = options.productLineQuantities ?? [resolvedQuantity];
  if (
    lineQuantities.length === 0 ||
    lineQuantities.some((quantity) => !/^\d+$/u.test(quantity) || BigInt(quantity) <= 0n) ||
    lineQuantities.reduce((sum, quantity) => sum + BigInt(quantity), 0n) !==
      BigInt(resolvedQuantity)
  )
    throw new Error('Fixture product line quantities must sum to the signed product quantity');
  const id = (item: Record<string, unknown>, key = 'id'): string => {
    const value = item[key];
    if (typeof value !== 'string') throw new Error(`Fixture missing ${key}`);
    return value;
  };
  const customerId =
    options.existingCustomer?.id ??
    id(
      await request('/customers', builder, {
        name: 'Synthetic authorization customer',
        customerNumber: named('AUTH-CUSTOMER'),
        tags: [],
      }),
    );
  const opportunity = await request('/opportunities', builder, {
    customerId,
    leadId: null,
    name: 'SENSITIVE-OPPORTUNITY',
    value: quoteNet,
    currency: 'CNY',
    probabilityBasisPoints: 6000,
    expectedCloseDate: '2099-06-30',
  });
  const ctr = await request('/ctrs', builder, {
    opportunityId: id(opportunity),
    code: named('AUTH-CTR'),
    title: 'Synthetic turf requirements',
    requirements: { pileHeightMm: 50 },
  });
  await request(`/ctr-versions/${id(ctr)}/submit`, builder, { expectedVersion: 1 });
  await request(`/ctr-versions/${id(ctr)}/decision`, builder, {
    decision: 'APPROVED',
    reason: 'Synthetic approved requirements',
  });
  const solution = await request('/technical-solutions', builder, {
    opportunityId: id(opportunity),
    code: named('AUTH-TS'),
    ctrVersionId: id(ctr),
    specification: { secret: 'SENSITIVE-TECHNICAL', pileHeightMm: 50 },
    assumptions: [],
    final: true,
  });
  const model = await request('/cost-models', builder, {
    code: named('AUTH-COST'),
    name: 'Synthetic cost',
    currency: 'CNY',
    publish: true,
    rules: [],
  });
  const cost = await request('/cost-evaluations', builder, {
    modelVersionId: id(model),
    technicalSolutionRevisionId: id(solution),
    currency: 'CNY',
    lines: [
      {
        key: 'turf',
        description: 'Synthetic turf',
        quantity: '1',
        unit: 'EA',
        unitCost: pricing.cost,
        currency: 'CNY',
      },
    ],
    context: {},
  });
  const policy = await request('/sales-policies', builder, {
    code: named('AUTH-POLICY'),
    name: 'Synthetic policy',
    publish: true,
    rules: [],
  });
  const evaluation = await request('/sales-policy-evaluations', builder, {
    policyVersionId: id(policy),
    costDecisionId: id(cost),
    context: {
      marginBasisPoints: pricing.marginBasisPoints,
      discountBasisPoints: pricing.discountBasisPoints,
    },
  });
  const quote = await request('/quotes', builder, {
    quoteNumber: named('AUTH-QUOTE'),
    opportunityId: id(opportunity),
    ctrVersionId: id(ctr),
    technicalSolutionRevisionId: id(solution),
    costDecisionId: id(cost),
    policyVersionId: id(policy),
    policyEvaluationId: id(evaluation),
    currency: 'CNY',
    subtotal: quoteGross,
    discount: quoteDiscount,
    total: quoteNet,
    costTotal: pricing.cost,
    margin: pricing.margin,
    marginBasisPoints: pricing.marginBasisPoints,
    validUntil: '2099-06-30T23:59:59Z',
    lines: lineQuantities.map((quantity) => {
      const lineGross = (BigInt(quantity) * BigInt(quoteUnitPrice)).toString();
      return {
        description: 'Turf',
        quantity,
        unitCode: options.productLine?.salesUnitCode ?? 'EA',
        unitPrice: quoteUnitPrice,
        total: lineGross,
      };
    }),
  });
  await request(`/quote-revisions/${id(quote)}/approve`, builder, {
    decision: 'APPROVED',
    reason: 'Synthetic quote review',
  });
  await request(`/quote-revisions/${id(quote)}/issue`, builder, {});
  const quoteList = await request('/quotes', builder);
  const issued = (quoteList.items as Record<string, unknown>[]).find(
    (item) => item.id === quote.id,
  );
  if (!issued) throw new Error('Issued quote unavailable');
  const creditLimitId =
    options.existingCustomer?.creditLimitId ??
    id(
      await request('/credit-limits', builder, {
        customerId,
        currency: 'CNY',
        amount: '5000000',
        effectiveAt: '2026-01-01T00:00:00Z',
        expiresAt: '2099-12-31T23:59:59Z',
      }),
    );
  const credit = await request('/credit-decisions', builder, {
    customerId,
    quoteRevisionId: id(quote),
    quoteSnapshotId: id(issued, 'issuedSnapshotId'),
    creditLimitId,
    validUntil: options.existingCustomer?.creditValidUntil ?? '2099-03-31T23:59:59Z',
  });
  await request(`/credit-decisions/${id(credit)}/approve`, approver, {
    decision: 'APPROVED',
    reason: 'Independent synthetic credit approval',
  });
  const contract = await request('/contracts', builder, {
    customerId,
    opportunityId: id(opportunity),
    contractNumber: named('AUTH-CONTRACT'),
    quoteRevisionId: id(quote),
    quoteSnapshotId: id(issued, 'issuedSnapshotId'),
    content: { paymentTerms: 'Synthetic payment terms' },
    paymentPlanStages: [
      {
        stageCode: 'PREPAYMENT',
        dueEvent: 'ORDER_RELEASE',
        dueAt: null,
        cumulativeKind: options.orderReleaseFixedAmount === undefined ? 'RATIO' : 'FIXED',
        cumulativeRatio: options.orderReleaseFixedAmount === undefined ? '0' : null,
        cumulativeFixedAmount: options.orderReleaseFixedAmount ?? null,
      },
      ...Array.from({ length: shipmentStageCount }, (_, index) => ({
        stageCode: shipmentStageCount === 1 ? 'FINAL' : `SHIPMENT_${String(index + 1)}`,
        dueEvent: 'SHIPMENT' as const,
        dueAt: null,
        cumulativeKind: 'RATIO' as const,
        cumulativeRatio: '1',
        cumulativeFixedAmount: null,
      })),
    ],
  });
  const signed = await request(`/contracts/${id(contract)}/sign`, builder, {
    provider: 'LOCAL_TEST_EVIDENCE',
    providerReceiptId: named('SYNTHETIC-RECEIPT'),
    payload: { acknowledged: true },
    signedAt: '2026-08-16T12:00:00Z',
  });
  if (stopAfterSignature)
    return {
      orderId: '',
      customerId,
      opportunityId: id(opportunity),
      collectionId: '',
      handoffId: '',
      quoteRevisionId: id(quote),
      quoteSnapshotId: id(issued, 'issuedSnapshotId'),
      creditDecisionId: id(credit),
      contractRevisionId: id(contract),
      signatureEvidenceId: id(signed),
      orderLineId: '',
      itemVersionId: options.productLine?.itemVersionId ?? '',
      requiredAt: options.productLine?.requiredAt ?? '',
      arDocumentId: '',
      paymentId: '',
      reconciliationRunId: '',
    };
  const order = await request('/sales-orders', builder, {
    customerId,
    opportunityId: id(opportunity),
    orderNumber: 'AUTH-ORDER',
    quoteRevisionId: id(quote),
    quoteSnapshotId: id(issued, 'issuedSnapshotId'),
    creditDecisionId: id(credit),
    contractRevisionId: id(contract),
    signatureEvidenceId: id(signed),
    currency: 'CNY',
    total: quoteNet,
    lines: [
      {
        description: 'Synthetic order',
        quantity: resolvedQuantity,
        unitPrice: quoteUnitPrice,
        total: quoteNet,
        quoteLineId: (issued.lines as Record<string, unknown>[])[0]?.id as string,
        lineKind: options.productLine ? 'PRODUCT' : 'SERVICE',
        ...(options.productLine
          ? {
              itemVersionId: options.productLine.itemVersionId,
              salesUnitCode: options.productLine.salesUnitCode,
              baseUnitCode: options.productLine.baseUnitCode,
              baseQuantity: options.productLine.baseQuantity,
              requiredAt: options.productLine.requiredAt,
              ...(options.productLine.conversionFactor === undefined
                ? {}
                : { conversionFactor: options.productLine.conversionFactor }),
            }
          : { salesUnitCode: 'EA' }),
      },
    ],
  });
  const orderLineId = options.lookupOrderLineId ? await options.lookupOrderLineId(id(order)) : '';
  const receivable = await request('/ar-open-items', builder, {
    customerId,
    salesOrderId: id(order),
    documentNumber: 'SENSITIVE-AR',
    documentType: 'INVOICE',
    currency: 'CNY',
    amount: quoteNet,
    dueAt: options.fullyFunded ? '2099-12-31T23:59:59Z' : '2026-01-01T00:00:00Z',
  });
  const session = await request('/auth/session', builder);
  const payment = await request('/bank-payments', builder, {
    customerId,
    currency: 'CNY',
    amount: options.fullyFunded ? quoteNet : '100000',
    receivedAt: '2026-08-16T12:00:00Z',
    bankReference: 'SENSITIVE-PAYMENT',
    rawPayload: { source: 'LOCAL_TEST' },
  });
  const reconciliationPreview = await request('/reconciliation-previews', builder, {
    paymentId: id(payment),
  });
  const reconciliation = await request('/reconciliation-runs', builder, {
    paymentId: id(payment),
    previewFingerprint: id(reconciliationPreview, 'previewFingerprint'),
  });
  if (!options.skipCommissionAccrual) {
    const commissionPolicy = await request('/commission-policies', builder, {
      code: 'AUTH-COM',
      name: 'Synthetic commission',
      applicability: { currency: 'CNY', channel: 'DIRECT' },
      baseRateBasisPoints: 300,
      minimumMarginBasisPoints: 2000,
      releaseCollectionBasisPoints: 10000,
      effectiveAt: '2026-01-01T00:00:00Z',
      rules: [],
      publish: true,
    });
    await request('/commission-periods/2026-08/open', builder, {});
    await request('/commissions/accrue', builder, {
      salesOrderId: id(order),
      beneficiaryEmployeeId: id(session, 'employeeId'),
      policyVersionId: id(commissionPolicy),
      accountingPeriod: '2026-08',
    });
  }
  const riskPolicy = await request('/risk-policies', builder, {
    code: 'AUTH-RISK',
    name: 'Synthetic risk',
    minimumMarginBasisPoints: 2500,
    overdueGraceDays: 0,
    creditWarningDays: 30,
    effectiveAt: '2026-01-01T00:00:00Z',
    rules: [],
    publish: true,
  });
  await request('/risk-evaluations', builder, {
    salesOrderId: id(order),
    policyVersionId: id(riskPolicy),
    assigneeEmployeeId: id(session, 'employeeId'),
    validUntil: '2099-01-01T00:00:00Z',
    dueAt: '2099-01-01T00:00:00Z',
  });
  const collection = options.fullyFunded
    ? undefined
    : await request('/collection-cases', builder, {
        caseNumber: 'AUTH-COLLECTION',
        arOpenItemId: id(receivable),
        assignedTo: id(session, 'employeeId'),
        priority: 'HIGH',
        reason: 'Synthetic overdue receivable',
        idempotencyKey: 'AUTH-COLLECTION',
      });
  if (collection)
    await request(`/collection-cases/${id(collection)}/followups`, builder, {
      channel: 'PHONE',
      occurredAt: '2026-08-01T08:00:00Z',
      contactPerson: 'Synthetic debtor',
      outcome: 'Synthetic unpaid',
      evidence: {},
      idempotencyKey: 'AUTH-FOLLOWUP',
    });
  const handoff = collection
    ? await request(`/collection-cases/${id(collection)}/legal-handoffs`, builder, {
        handoffNumber: 'SENSITIVE-LEGAL-HANDOFF',
        reason: 'Synthetic handoff',
        idempotencyKey: 'AUTH-HANDOFF',
      })
    : undefined;
  if (handoff)
    await request(`/legal-handoffs/${id(handoff)}/accept`, approver, {
      reason: 'SENSITIVE-LEGAL-REASON',
      evidence: { reference: 'SENSITIVE-LEGAL-EVIDENCE' },
      idempotencyKey: 'AUTH-LEGAL-ACCEPT',
    });
  if (handoff)
    await request(`/legal-handoffs/${id(handoff)}/evidence-packages`, approver, {
      packageNumber: 'SENSITIVE-PACKAGE',
      idempotencyKey: 'AUTH-PACKAGE',
    });
  return {
    orderId: id(order),
    customerId,
    opportunityId: id(opportunity),
    collectionId: collection ? id(collection) : '',
    handoffId: handoff ? id(handoff) : '',
    quoteRevisionId: id(quote),
    quoteSnapshotId: id(issued, 'issuedSnapshotId'),
    creditDecisionId: id(credit),
    contractRevisionId: id(contract),
    signatureEvidenceId: id(signed),
    orderLineId,
    itemVersionId: options.productLine?.itemVersionId ?? '',
    requiredAt: options.productLine?.requiredAt ?? '',
    arDocumentId: id(receivable),
    paymentId: id(payment),
    reconciliationRunId: id(reconciliation),
  };
}
