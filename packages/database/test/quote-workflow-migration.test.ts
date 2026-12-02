import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('0087 quote workflow admission guard', () => {
  it('keeps same-opportunity draft pinning and requires approved CTR for FINAL revisions', async () => {
    const sql = await readFile(
      fileURLToPath(new URL('../migrations/0087_quote_workflow_guard.sql', import.meta.url)),
      'utf8',
    );
    expect(sql).toContain("v.status IN('SUBMITTED','APPROVED')");
    expect(sql).toContain("NEW.status='FINAL'");
    expect(sql).toContain("ctr_status IS DISTINCT FROM 'APPROVED'");
    expect(sql).toContain('technical solution CTR must belong to the same opportunity');
    expect(sql).not.toMatch(/ALTER\s+TABLE|CREATE\s+TABLE|DROP\s/iu);
  });
});
