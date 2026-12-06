import { RequestError } from '../../http';
import { recordOf, textOf } from './ports';

type Row = Readonly<Record<string, unknown>>;
const displayField = (value: unknown): string =>
  value == null ? '—' : typeof value === 'string' ? value : JSON.stringify(value);

export const workflowTaskHistoryFailure = (error: unknown): string => {
  if (error instanceof RequestError) {
    if (error.status === 403) return '当前账号没有查看此流程回执的权限（403）。';
    if (error.status === 404) return '该流程回执不存在或不在当前可见范围内（404）。';
    if (error.status >= 400 && error.status < 500)
      return `流程回执请求被拒绝（HTTP ${String(error.status)}），请联系管理员核对权限。`;
    if (error.status >= 500)
      return `流程回执服务暂不可用（HTTP ${String(error.status)}），请重试。`;
  }
  return '网络连接失败，暂时无法读取流程回执，请检查网络后重试。';
};

export const WorkflowTaskHistory = ({ detail }: Readonly<{ detail: Row }>) => {
  const decisions = Array.isArray(detail.decisions) ? detail.decisions : [];
  const transitions = Array.isArray(detail.transitions) ? detail.transitions : [];
  const summary = Array.isArray(detail.summary) ? detail.summary : [];
  const task = recordOf(detail.task);
  return (
    <section aria-label="工作流决定历史" data-testid="kt-workflow-task-history">
      <h3>决定与状态回执</h3>
      {detail.sourceResolved === false ? (
        <>
          <p role="status">来源员工已停用或删除；当前账号仅可查看最小审计摘要。</p>
          {summary.length > 0 ? (
            <ol aria-label="最小审计摘要">
              {summary.map((entry) => {
                const item = recordOf(entry);
                return (
                  <li>
                    {textOf(item.action, '操作')} · {textOf(item.outcome, '结果')} ·{' '}
                    {textOf(item.occurredAt, '时间')}
                    {item.decision ? ` · ${textOf(item.decision)}` : ''}
                  </li>
                );
              })}
            </ol>
          ) : (
            <p>当前没有可显示的最小审计摘要。</p>
          )}
        </>
      ) : (
        <>
          <p>
            来源版本：
            {detail.sourceVersion === null
              ? '旧记录未绑定版本'
              : displayField(detail.sourceVersion)}
            {detail.sourceReboundAt ? ` · 最近重绑 ${textOf(detail.sourceReboundAt)}` : ''}
          </p>
          {task.sourceReboundAt ? (
            <p>
              重新绑定审计：{textOf(task.sourceReboundBy, '操作者')} ·{' '}
              {textOf(task.sourceReboundAt)}
            </p>
          ) : null}
          {decisions.length > 0 ? (
            decisions.map((entry) => {
              const decision = recordOf(entry);
              return (
                <p>
                  {textOf(decision.decision, '决定')} · {textOf(decision.actorId, '操作者')} ·{' '}
                  {textOf(decision.decidedAt, '时间')}
                  {decision.comment ? ` · ${textOf(decision.comment)}` : ''}
                </p>
              );
            })
          ) : (
            <p>该任务还没有决定记录。</p>
          )}
          {transitions.length > 0 ? (
            <ol>
              {transitions.map((entry) => {
                const transition = recordOf(entry);
                return (
                  <li>
                    {textOf(transition.fromState, '开始')} → {textOf(transition.toState)} ·{' '}
                    {textOf(transition.reason)}
                  </li>
                );
              })}
            </ol>
          ) : null}
        </>
      )}
    </section>
  );
};
