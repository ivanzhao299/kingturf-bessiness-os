import { describe, expect, it } from 'vitest';
import { governanceRoutes, visibleGovernanceSurfaces } from './surfaces';

describe('unified My Work route visibility', () => {
  it.each([
    ['quote only', ['quote:approve'], true],
    ['workflow only', ['workflow:decide'], true],
    ['both sources', ['quote:approve', 'workflow:decide'], true],
    ['neither source', [], false],
  ])('%s exposes only its authorized task sources', (_label, grants, visible) => {
    const permissions = new Set<string>(grants);
    const sources = visibleGovernanceSurfaces(permissions).filter((item) =>
      ['tasks', 'quote-approval-tasks'].includes(item.id),
    );
    expect(sources.map((item) => item.id).sort()).toEqual(
      [
        ...(permissions.has('workflow:decide') ? ['tasks'] : []),
        ...(permissions.has('quote:approve') ? ['quote-approval-tasks'] : []),
      ].sort(),
    );
    expect(sources.length > 0).toBe(visible);
    if (permissions.has('workflow:decide')) {
      expect(sources.find((item) => item.id === 'tasks')?.paths).toEqual([
        '/api/v1/workflow-tasks',
      ]);
    }
    if (permissions.has('quote:approve')) {
      expect(sources.find((item) => item.id === 'quote-approval-tasks')?.paths).toEqual([
        '/api/v1/quote-approval-tasks',
      ]);
    }
    if (visible) {
      expect(governanceRoutes(permissions)).toContain('governance/tasks');
    } else {
      expect(governanceRoutes(permissions)).not.toContain('governance/tasks');
    }
  });
});
