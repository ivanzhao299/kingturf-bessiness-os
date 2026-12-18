import type { CustomerPageState } from './customer-console-state';

const percentOf = (part: number, total: number): string =>
  total === 0 ? '—' : `${String(Math.round((part / total) * 100))}%`;

const StatCard = ({
  testId,
  label,
  value,
  hint,
}: Readonly<{ testId: string; label: string; value: string; hint: string }>) => (
  <div class="crm-stat" data-testid={testId}>
    <span class="crm-stat-label">{label}</span>
    <strong class="crm-stat-value">{value}</strong>
    <span class="crm-stat-hint">{hint}</span>
  </div>
);

/** 服务端分页时使用授权范围内的聚合；兼容旧测试端口时才由本地样本估算。 */
export const CustomerStatsBar = ({ state }: Readonly<{ state: CustomerPageState }>) => {
  const { stats } = state;
  const clientLoadedCapped = state.ports.loadPage === undefined && stats.capped;
  return (
    <div class="crm-stats" data-testid="kt-customer-stats">
      <StatCard
        testId="kt-customer-stat-total"
        label="客户总数"
        value={clientLoadedCapped ? `${String(stats.total)}+` : String(stats.total)}
        hint={clientLoadedCapped ? '已达单次加载上限' : '当前筛选的可见范围'}
      />
      <StatCard
        testId="kt-customer-stat-active"
        label="活跃客户"
        value={String(stats.active)}
        hint={`占可见客户 ${percentOf(stats.active, stats.total)}`}
      />
      <StatCard
        testId="kt-customer-stat-new"
        label="新增本月"
        value={String(stats.newThisMonth)}
        hint="按创建时间统计"
      />
      {state.highValue === null ? null : (
        <StatCard
          testId="kt-customer-stat-high-value"
          label={state.highValue.label}
          value={String(state.highValue.count)}
          hint={state.highValue.hint}
        />
      )}
    </div>
  );
};
