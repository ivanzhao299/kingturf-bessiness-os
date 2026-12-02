import { describe, expect, it, vi } from 'vitest';
import { PostgresProcurementRepository } from '../src/procurement-repositories.ts';

describe('buyer-safe purchase proposal source query', () => {
  it('caps the response at 20 and reports an additional page while using a parameterized company search', async () => {
    const rows = Array.from({ length: 21 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      number: 'MRP-2026-001',
      itemVersionId: '11111111-1111-4111-8111-111111111111',
      sku: `RAW-${String(index + 1)}`,
      itemName: '原料',
      quantity: '1.000000',
      unitCode: 'KG',
      requiredAt: '2026-12-10',
    }));
    const query = vi.fn().mockResolvedValue({ rows });
    const repository = new PostgresProcurementRepository({ query } as never);
    const result = await repository.listPurchaseProposalSources(
      {
        actor: { companyId: '22222222-2222-4222-8222-222222222222' } as never,
        scopes: ['COMPANY'],
        anchors: [],
      },
      '  RAW-  ',
    );

    expect(result.items).toHaveLength(20);
    expect(result.items[0]).toEqual(rows[0]);
    expect(result.hasMore).toBe(true);
    expect(query).toHaveBeenCalledOnce();
    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain(
      "p.tenant_id=$1 AND p.proposal_type='PURCHASE' AND state.state='RELEASED'",
    );
    expect(sql).toContain('LIMIT 21');
    expect(sql).not.toContain('explanation');
    expect(values).toEqual(['22222222-2222-4222-8222-222222222222', 'RAW-']);
  });
});
