import { useState } from 'preact/hooks';
import {
  parseFields,
  scopeNames,
  type Capability,
  type Grant,
  type RoleDirectoryData,
} from './role-grant-model';

type Props = { data: RoleDirectoryData; disabled: boolean; onReview: (items: Grant[]) => void };
export function RoleGrantPicker({ data, disabled, onReview }: Props) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [onlySelected, setOnlySelected] = useState(false);
  const [scope, setScope] = useState('');
  const [policy, setPolicy] = useState('');
  const [limits, setLimits] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const held = new Set(data.grants.map((g) => g.permissionId));
  const chosen = data.capabilities.filter((c) => selected.includes(c.id) && !held.has(c.id));
  const groups = new Map<string, Capability[]>();
  const needle = query.trim().toLowerCase();
  for (const c of data.capabilities) {
    if (onlySelected && !chosen.some((row) => row.id === c.id)) continue;
    if (![c.code, c.name, c.description, c.group].some((v) => v.toLowerCase().includes(needle)))
      continue;
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group)?.push(c);
  }
  function toggle(id: string, checked: boolean) {
    setSelected((current) =>
      checked ? [...current, id] : current.filter((value) => value !== id),
    );
  }
  const review = () => {
    try {
      if (!chosen.length || chosen.length > 200)
        throw new Error('请选择 1 至 200 项尚未授权的能力');
      if (!scope || !policy) throw new Error('请选择数据范围及字段限制');
      const items = chosen.map((c) => ({
        permissionId: c.id,
        scopes: [scope],
        fields: policy === 'all' ? null : parseFields(limits[c.id] ?? ''),
      }));
      setError('');
      onReview(items);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '请检查所选能力');
    }
  };
  return (
    <form
      class="role-grant-editor"
      onSubmit={(e) => {
        e.preventDefault();
        review();
      }}
    >
      <h3 tabIndex={-1}>授予角色能力</h3>
      <fieldset disabled={disabled}>
        <legend>选择要新增的能力</legend>
        <label>
          搜索能力
          <input
            type="search"
            value={query}
            placeholder="中文名称、说明或编码"
            onInput={(e) => {
              setQuery(e.currentTarget.value);
            }}
          />
        </label>
        <div class="action-bar">
          <button
            type="button"
            aria-pressed={onlySelected}
            onClick={() => {
              setOnlySelected(!onlySelected);
              setQuery('');
            }}
          >
            {onlySelected ? '查看全部' : '查看已选'}
          </button>
          <button
            type="button"
            disabled={!selected.length}
            onClick={() => {
              setSelected([]);
            }}
          >
            清空已选
          </button>
          <span role="status">已选 {chosen.length} 项</span>
        </div>
        <div class="role-grant-options">
          {[...groups].map(([group, rows]) => (
            <fieldset key={group}>
              <legend>{group}</legend>
              {rows.map((c) => (
                <label class="role-capability" key={c.id}>
                  <input
                    type="checkbox"
                    aria-label={c.name + ' ' + c.code}
                    aria-describedby={'cap-desc-' + c.id}
                    disabled={held.has(c.id)}
                    checked={held.has(c.id) || selected.includes(c.id)}
                    onChange={(e) => {
                      toggle(c.id, e.currentTarget.checked);
                    }}
                  />
                  <span>
                    <strong>{c.name}</strong> <code>{c.code}</code>
                    {held.has(c.id) && ' · 已授权'}
                    <br />
                    <small id={'cap-desc-' + c.id}>{c.description}</small>
                  </span>
                </label>
              ))}
            </fieldset>
          ))}
          {!groups.size && <p>没有匹配的能力</p>}
        </div>
        <label>
          数据范围
          <select
            aria-label="数据范围"
            value={scope}
            onInput={(e) => {
              setScope(e.currentTarget.value);
            }}
          >
            <option value="">请选择范围</option>
            {Object.entries(scopeNames)
              .filter(([key]) => key !== 'GROUP')
              .map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
          </select>
        </label>
        <label>
          字段限制
          <select
            aria-label="字段限制"
            value={policy}
            onInput={(e) => {
              setPolicy(e.currentTarget.value);
            }}
          >
            <option value="">请选择字段限制</option>
            <option value="all">全部字段</option>
            <option value="limited">指定字段</option>
          </select>
        </label>
        {policy === 'limited' &&
          chosen.map((c) => (
            <label key={c.id}>
              {c.name}的字段
              <input
                value={limits[c.id] ?? ''}
                placeholder="字段名，以逗号分隔"
                onInput={(e) => {
                  setLimits({ ...limits, [c.id]: e.currentTarget.value });
                }}
              />
            </label>
          ))}
        {error && <p role="alert">{error}</p>}
        <button type="submit" class="primary">
          核对授权
        </button>
      </fieldset>
    </form>
  );
}
