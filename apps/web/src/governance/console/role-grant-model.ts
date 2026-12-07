import { capabilityCatalog } from './capability-catalog';
import { readDirectory } from './object-commands';
import { textOf, type ConsolePorts, type ConsoleRow } from './ports';

export type Capability = Readonly<{
  id: string;
  code: string;
  group: string;
  name: string;
  description: string;
}>;
export type GrantSettings = { scopes: string[]; fields: string[] | null };
export type Grant = GrantSettings & { permissionId: string };
export type RoleDirectoryData = { capabilities: Capability[]; grants: Grant[] };
export const scopeNames: Readonly<Record<string, string>> = {
  SELF: '本人',
  TEAM: '团队',
  DEPARTMENT: '部门',
  REGION: '区域',
  COMPANY: '公司',
  GROUP: '集团',
};
export function describeCapability(row: ConsoleRow): Capability {
  const code = textOf(row.capability);
  const id = textOf(row.id);
  const original = textOf(row.description);
  const known = capabilityCatalog[code];
  if (known) return { id, code, group: known[0], name: known[1], description: known[2] };
  return {
    id,
    code,
    group: '自定义能力',
    name: /[\u3400-\u9fff]/u.test(original) ? original : code,
    description: /[\u3400-\u9fff]/u.test(original)
      ? '自定义能力'
      : [original, '暂无中文说明'].filter(Boolean).join(' · '),
  };
}
export async function loadRoleDirectory(
  ports: Pick<ConsolePorts, 'loaded' | 'fetchPage'>,
  roleId: string,
): Promise<RoleDirectoryData> {
  const [permissions, rows] = await Promise.all([
    ports.loaded('/api/v1/permissions') ? readDirectory(ports, '/api/v1/permissions') : [],
    readDirectory(ports, '/api/v1/grants', { roleId }),
  ]);
  const grants = rows
    .filter((r) => r.roleId === roleId)
    .map((row) => {
      if (
        typeof row.permissionId !== 'string' ||
        !Array.isArray(row.scopes) ||
        !row.scopes.every((s) => typeof s === 'string') ||
        !(
          row.fields === null ||
          (Array.isArray(row.fields) && row.fields.every((f) => typeof f === 'string'))
        )
      )
        throw new Error('授权数据不完整，请重新读取');
      return {
        permissionId: row.permissionId,
        scopes: row.scopes,
        fields: row.fields,
      };
    });
  return { capabilities: permissions.map(describeCapability), grants };
}
export const scopeText = (scopes: readonly string[]) =>
  scopes.map((s) => scopeNames[s] ?? s).join('、');
export const fieldsText = (fields: readonly string[] | null) =>
  fields === null ? '全部字段' : fields.join('、') || '无可用字段';
export function parseFields(value: string) {
  const fields = [
    ...new Set(
      value
        .split(/[,，]/u)
        .map((f) => f.trim())
        .filter(Boolean),
    ),
  ];
  if (!fields.length || fields.some((f) => !/^[A-Za-z][A-Za-z0-9]*$/u.test(f)))
    throw new Error('请输入字段名，以逗号分隔；字段名只能包含英文字母和数字，且以字母开头');
  return fields.sort();
}

// Read back the resulting state without attributing a concurrent administrator's write to this request.
export function compareBatch(requested: Grant[], current: Grant[]): string {
  const byId = new Map(current.map((item) => [item.permissionId, item]));
  const canonical = (values: string[] | null) =>
    JSON.stringify(values && [...new Set(values)].sort());
  let matched = 0;
  let different = 0;
  for (const item of requested) {
    const actual = byId.get(item.permissionId);
    if (!actual) continue;
    if (
      canonical(actual.scopes) === canonical(item.scopes) &&
      canonical(actual.fields) === canonical(item.fields)
    )
      matched++;
    else different++;
  }
  return `保存结果待核对。重新读取后，与预览一致 ${String(matched)} 项，设置不同 ${String(different)} 项，尚未授权 ${String(requested.length - matched - different)} 项。请按当前明细核对。`;
}
