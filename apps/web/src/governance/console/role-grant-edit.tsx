import { useState } from 'preact/hooks';
import { parseFields, scopeNames, type Grant } from './role-grant-model';
export function RoleGrantEdit({
  original,
  name,
  onReview,
}: {
  original: Grant;
  name: string;
  onReview: (row: Grant) => void;
}) {
  const [scopes, setScopes] = useState(original.scopes);
  const [restricted, setRestricted] = useState(original.fields !== null);
  const [fields, setFields] = useState(original.fields?.join(', ') ?? '');
  const [error, setError] = useState('');
  return (
    <form
      class="role-grant-editor"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          if (!scopes.length) throw new Error('请至少选择一个数据范围');
          const next = restricted
            ? !fields.trim() && original.fields?.length === 0
              ? []
              : parseFields(fields)
            : null;
          onReview({ permissionId: original.permissionId, scopes, fields: next });
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : '请检查授权设置');
        }
      }}
    >
      <h3 tabIndex={-1}>编辑范围和字段 · {name}</h3>
      <fieldset>
        <legend>数据范围</legend>
        {Object.entries(scopeNames)
          .filter(([s]) => s !== 'GROUP' || original.scopes.includes(s))
          .map(([s, label]) => (
            <label key={s}>
              <input
                type="checkbox"
                checked={scopes.includes(s)}
                onChange={(e) => {
                  setScopes(
                    e.currentTarget.checked ? [...scopes, s] : scopes.filter((v) => v !== s),
                  );
                }}
              />
              {label}
            </label>
          ))}
      </fieldset>
      <label>
        字段限制
        <select
          aria-label="字段限制"
          value={restricted ? 'limited' : 'all'}
          onInput={(e) => {
            setRestricted(e.currentTarget.value === 'limited');
          }}
        >
          <option value="all">全部字段</option>
          <option value="limited">指定字段</option>
        </select>
      </label>
      {restricted && (
        <label>
          指定字段
          <input
            value={fields}
            onInput={(e) => {
              setFields(e.currentTarget.value);
            }}
          />
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      <button type="submit">核对修改</button>
    </form>
  );
}
