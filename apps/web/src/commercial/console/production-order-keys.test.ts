import { describe, expect, it, vi } from 'vitest';
import {
  executionIdempotencyKey,
  executionKeyStamp,
  transitionIdempotencyKey,
} from './production-order-keys';

// U3-MFG-5：车间执行幂等键由前端生成（不再让用户手填）。形状须被服务端 assertStableCode
// 接受——下面的正则与服务端同一条（apps/api 经 @kingturf/domain 的 assertStableCode；
// web 包不依赖 domain，这里按同一规则断言，API 契约测试用同形键走真实解析链）。
const STABLE_CODE = /^[A-Z][A-Z0-9_-]{0,63}$/u;
const at = new Date(2026, 10, 24, 9, 5, 7);
const token = (): string => 'A1B2';

describe('execution idempotency key', () => {
  it('使用注入的后缀和本地时间区分报工 RPT 与领退料 MAT', () => {
    expect(executionKeyStamp(at)).toBe('20261124090507');
    expect(executionIdempotencyKey('WO-KT-2026-RETURN-DEMO', 'RPT', at, token)).toBe(
      'WO-KT-2026-RETURN-DEMO-RPT-20261124090507-A1B2',
    );
    expect(executionIdempotencyKey('WO-KT-2026-RETURN-DEMO', 'MAT', at, token)).toBe(
      'WO-KT-2026-RETURN-DEMO-MAT-20261124090507-A1B2',
    );
  });

  it.each([
    ['WO-KT-2026-001', 'WO-KT-2026-001'],
    ['', 'WO'],
    ['123', 'WO123'],
    ['wo-kt-001', 'WO-KT-001'],
    ['工单 001', 'WO001'],
    // 只去结尾的连字符：开头补 WO 后读起来是 WO-ABC-DEF。
    ['-abc-def', 'WO-ABC-DEF'],
    ['WO-KT---', 'WO-KT'],
  ])('工单编号 %j 清洗成合法前缀 %j', (orderNumber, head) => {
    expect(executionIdempotencyKey(orderNumber, 'RPT', at, token)).toBe(
      `${head}-RPT-20261124090507-A1B2`,
    );
  });

  it('超长工单编号截断后总长仍为 64，且每个字符都合法', () => {
    const key = executionIdempotencyKey(`W${'X'.repeat(80)}`, 'MAT', at, token);
    expect(key).toHaveLength(64);
    expect(key).toMatch(STABLE_CODE);
    expect(key.endsWith('-MAT-20261124090507-A1B2')).toBe(true);
    // 以非字母开头的超长编号：补 WO 前缀后同样截到 64。
    const numeric = executionIdempotencyKey('9'.repeat(80), 'MAT', at, token);
    expect(numeric).toHaveLength(64);
    expect(numeric).toMatch(STABLE_CODE);
  });

  it.each(['RPT', 'MAT'] as const)('%s 同秒保留旧版取模时会碰撞的全部随机位', (kind) => {
    const words = [0, 0xabcdef01, 0xffffffff, 1];
    const source = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((array) => {
      if (!(array instanceof Uint32Array)) throw new Error('Expected Uint32Array');
      expect(array).toHaveLength(4);
      array.set(words);
      return array;
    });
    try {
      const order = 'ABCDEFGHIJKL-1234';
      const first = executionIdempotencyKey(order, kind, at);
      // 旧版每个随机字对 36 取模，1 和 37 会生成相同字符。
      words[3] = 37;
      const second = executionIdempotencyKey(order, kind, at);
      expect(second).not.toBe(first);
      expect(first).toBe(`ABCDEFGHIJKL-${kind}-20261124090507-00000000ABCDEF01FFFFFFFF00000001`);
      expect(second).toBe(`ABCDEFGHIJKL-${kind}-20261124090507-00000000ABCDEF01FFFFFFFF00000025`);
      expect(first).toHaveLength(64);
      expect(first).toMatch(STABLE_CODE);
    } finally {
      source.mockRestore();
    }
  });

  it('真实 Web Crypto 后缀为 32 位大写十六进制', () => {
    expect(executionIdempotencyKey('WO-1', 'RPT', at)).toMatch(
      /^WO-1-RPT-20261124090507-[0-9A-F]{32}$/u,
    );
  });

  it('不同时刻生成不同的键', () => {
    const first = executionIdempotencyKey('WO-1', 'RPT', at, token);
    const next = executionIdempotencyKey('WO-1', 'RPT', new Date(at.getTime() + 1000), token);
    expect(first).not.toBe(next);
    expect(next).toBe('WO-1-RPT-20261124090508-A1B2');
  });

  it('保留合法短状态流转键，长码或自由文字改用稳定且有区分度的合法指纹', () => {
    const short = transitionIdempotencyKey('wo-1', 'WO-KT-2026-001', 'release', 'EV-1');
    expect(short).toBe('WO-KT-2026-001-RELEASE-EV-1');

    const longEvidence = `T2-RELEASE-${'A'.repeat(80)}`;
    const longKey = transitionIdempotencyKey(
      'work-order-uuid-1',
      'WO-T2-VERY-LONG-WORK-ORDER-NUMBER-DESKTOP',
      'release',
      longEvidence,
    );
    const retryKey = transitionIdempotencyKey(
      'work-order-uuid-1',
      'WO-T2-VERY-LONG-WORK-ORDER-NUMBER-DESKTOP',
      'release',
      longEvidence,
    );
    expect(longKey).toBe(retryKey);
    expect(longKey).toHaveLength(43);
    expect(longKey).toMatch(STABLE_CODE);
    expect(longKey).not.toContain(longEvidence);

    expect(
      transitionIdempotencyKey(
        'work-order-uuid-1',
        'WO-T2-VERY-LONG-WORK-ORDER-NUMBER-DESKTOP',
        'release',
        `${longEvidence}B`,
      ),
    ).not.toBe(longKey);
    expect(
      transitionIdempotencyKey(
        'work-order-uuid-1',
        'WO-T2-VERY-LONG-WORK-ORDER-NUMBER-DESKTOP',
        'start',
        longEvidence,
      ),
    ).not.toBe(longKey);
    expect(
      transitionIdempotencyKey(
        'work-order-uuid-2',
        'WO-T2-VERY-LONG-WORK-ORDER-NUMBER-DESKTOP',
        'release',
        longEvidence,
      ),
    ).not.toBe(longKey);

    const freeTextKey = transitionIdempotencyKey(
      'work-order-uuid-1',
      'WO-KT-2026-001',
      'release',
      '复核 by operator',
    );
    expect(freeTextKey).toMatch(STABLE_CODE);
    expect(freeTextKey).not.toContain('复核');
    expect(freeTextKey).toBe(
      transitionIdempotencyKey(
        'work-order-uuid-1',
        'WO-KT-2026-001',
        'release',
        '复核 by operator',
      ),
    );
  });
});
