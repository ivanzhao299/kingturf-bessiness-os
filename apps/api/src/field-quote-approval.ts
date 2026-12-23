import { DomainError } from '@kingturf/domain';

export type FieldQuoteApprovalActors = Readonly<{
  createdBy: string;
  approverId?: string;
}>;

/**
 * Field quotes always require a separate approval, independent of the published
 * sales policy. Standard quotes continue to use the policy result unchanged.
 */
export function fieldQuoteApprovalRequired(
  fieldProject: boolean,
  policyRequired: boolean,
): boolean {
  return fieldProject || policyRequired;
}

/** SQL expression shared with approval-task reads. It recognizes the frozen
 * source decision so older revisions with a false policy flag remain visible. */
export function quoteApprovalRequiredSql(): string {
  return "(spe.approval_required OR EXISTS (SELECT 1 FROM cost_sheet_decisions field_decision WHERE field_decision.id=r.cost_decision_id AND field_decision.tenant_id=r.tenant_id AND field_decision.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL))";
}

/**
 * Check the immutable revision author, the approved decision author and the
 * command actor. Call under the revision row lock in approval and issue writes.
 */
export function requireFieldQuoteActorSeparation(
  fieldProject: boolean,
  actors: FieldQuoteApprovalActors,
  actorId: string,
  action: 'approve' | 'issue',
): void {
  if (!fieldProject) return;
  if (action === 'approve') {
    if (actors.createdBy === actorId)
      throw new DomainError('forbidden', '场地报价编制人不能审批自己的报价');
    return;
  }
  if (!actors.approverId) throw new DomainError('conflict', '场地报价须经独立报价审批后才能签发');
  if (actors.createdBy === actors.approverId)
    throw new DomainError('conflict', '场地报价编制人与审批人必须为不同员工');
  if (actors.createdBy === actorId || actors.approverId === actorId)
    throw new DomainError('forbidden', '场地报价签发人须独立于编制人与审批人');
}
