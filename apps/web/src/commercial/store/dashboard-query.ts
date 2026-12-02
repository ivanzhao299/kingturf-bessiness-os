export type DashboardSelection = Readonly<{
  currency: string;
  from: string;
  through: string;
}>;

const currentYear = new Date().getUTCFullYear();
let selection: DashboardSelection = {
  currency: 'CNY',
  from: `${String(currentYear)}-01-01`,
  through: `${String(currentYear)}-12-31`,
};

export function currentDashboardSelection(): DashboardSelection {
  return selection;
}

export function dashboardQuery(value: DashboardSelection): URLSearchParams {
  const start = new Date(`${value.from}T00:00:00.000Z`);
  const end = new Date(`${value.through}T00:00:00.000Z`);
  if (
    !/^[A-Z]{3}$/u.test(value.currency) ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(value.from) ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(value.through) ||
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    start.toISOString().slice(0, 10) !== value.from ||
    end.toISOString().slice(0, 10) !== value.through ||
    start > end
  )
    throw new Error('请选择有效的币种和起止日期');
  end.setUTCDate(end.getUTCDate() + 1);
  return new URLSearchParams({
    from: start.toISOString(),
    to: end.toISOString(),
    currency: value.currency,
  });
}

export function setDashboardSelection(value: DashboardSelection): void {
  dashboardQuery(value);
  selection = value;
}

export function commercialDashboardQuery(): URLSearchParams {
  return dashboardQuery(selection);
}
