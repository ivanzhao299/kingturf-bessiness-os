import { describe, expect, it } from 'vitest';
import { dashboardMetrics, dashboardModel } from './dashboard-model';
import { visibleGovernanceSurfaces } from './surfaces';

describe('governance dashboard task source separation', () => {
  it('keeps a quote-only read failure visible without inventing workflow unavailability', () => {
    const model = dashboardModel(
      [{ path: '/api/v1/quote-approval-tasks', value: null, error: 'read denied' }],
      visibleGovernanceSurfaces(new Set(['quote:approve'])),
    );

    expect(model.quotePendingUnavailable).toBe(true);
    expect(model.pendingVisible).toBe(false);
    expect(model.alerts.map((alert) => alert.id)).toEqual([
      'failed',
      'quote-pending-unavailable',
    ]);
    expect(model.alerts).not.toContainEqual(expect.objectContaining({ id: 'pending-unavailable' }));
    expect(dashboardMetrics(model).map((metric) => metric.label)).toContain('报价审批待办');
    expect(dashboardMetrics(model).map((metric) => metric.label)).not.toContain('工作流待办');
  });

  it('preserves the workflow pending alert when the quote source fails', () => {
    const model = dashboardModel(
      [
        {
          path: '/api/v1/workflow-tasks',
          value: { items: [{ state: 'PENDING' }], nextCursor: null },
        },
        { path: '/api/v1/quote-approval-tasks', value: null, error: 'read denied' },
      ],
      visibleGovernanceSurfaces(new Set(['workflow:decide', 'quote:approve'])),
    );

    expect(model.alerts.map((alert) => alert.id)).toEqual([
      'failed',
      'pending',
      'quote-pending-unavailable',
    ]);
    expect(model.alerts.find((alert) => alert.id === 'pending')?.text).toBe('1 个待审批任务');
  });
});
