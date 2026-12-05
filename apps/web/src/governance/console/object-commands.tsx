import { MINIMUM_PASSWORD_LENGTH } from '@kingturf/types';
import { FormSection, type FormSectionField } from '@kingturf/ui';
import { useEffect, useRef, useState } from 'preact/hooks';
import { failureMessage } from '../../shared/api-error-message';
import { FocusAnchor } from '../../shared/focus-anchor';
import { loadCompleteDirectory } from './paged-source';
import { textOf, type ConsolePorts, type ConsoleRow } from './ports';

type Values = Readonly<Record<string, string>>;
type Method = 'DELETE' | 'POST' | 'PATCH' | 'PUT';
type Command = Readonly<{
  label: string;
  description: string;
  fields: readonly FormSectionField[];
  resolve: (values: Values) => readonly [string, Record<string, unknown>, Method];
}>;
type Context = Readonly<{
  ports: ConsolePorts;
  kind: 'organization' | 'role' | 'employee';
  target?: ConsoleRow;
  refresh: () => Promise<void>;
}>;
type Choice = { value: string; label: string };
export async function readDirectory(ports: ConsolePorts, path: string) {
  const page = await ports.fetchPage(path, { limit: '100' });
  const result = await loadCompleteDirectory(ports.fetchPage, path, page);
  if (!result.complete) throw new Error(result.error || '目录读取不完整');
  return result.rows;
}
const field = (name: string, label: string): FormSectionField => ({ name, label, required: true });
const select = (
  name: string,
  label: string,
  rows: readonly Choice[],
  required = true,
): FormSectionField => ({
  name,
  label,
  type: 'select',
  required,
  options: [{ value: '', label: '请选择' }, ...rows],
});
const options = (rows: readonly ConsoleRow[], label: string) =>
  rows
    .filter((r) => typeof r.id === 'string')
    .map((r) => ({ value: textOf(r.id), label: textOf(r[label], textOf(r.id)) }));
const scopes = ['SELF', 'TEAM', 'DEPARTMENT', 'REGION', 'COMPANY'].map((value, i) => ({
  value,
  label: ['本人', '团队', '部门', '区域', '公司'][i] ?? value,
}));
const may = (ports: ConsolePorts, key: string) =>
  ports.permissions.has(key) || ports.permissions.has('authorization:manage');

function available({ ports, kind, target }: Context) {
  const actions: string[] = [];
  if (kind === 'organization') {
    if (ports.permissions.has('organization:create')) actions.push('新建组织');
    if (
      target?.id &&
      typeof target.version === 'number' &&
      ports.permissions.has('organization:update')
    )
      actions.push('更新组织');
  }
  if (kind === 'role' && may(ports, 'role:manage')) {
    if (!target) actions.push('新建角色');
    if (target?.id && ports.loaded('/api/v1/permissions')) actions.push('授予角色能力');
    if (target?.id && ports.loaded('/api/v1/grants')) actions.push('撤销角色能力');
  }
  if (kind === 'employee' && target?.employeeId) {
    if (
      may(ports, 'identity:manage') &&
      typeof target.identityId === 'string' &&
      typeof target.identityVersion === 'number' &&
      typeof target.loginName === 'string' &&
      target.employeeActive === true
    )
      actions.push('重置登录凭据');
    if (may(ports, 'data-scope:manage') && Array.isArray(target.directScopes)) {
      if (ports.loaded('/api/v1/permissions')) actions.push('配置用户数据范围');
      if (ports.loaded('/api/v1/scope-grants')) actions.push('撤销用户数据范围');
    }
  }
  return actions;
}

async function prepare(label: string, { ports, target }: Context): Promise<Command> {
  const id = textOf(target?.id);
  const employee = textOf(target?.employeeId);
  const title = textOf(target?.name, textOf(target?.loginName, textOf(target?.employeeNumber, '')));
  if (label === '新建组织')
    return {
      label,
      description: target ? '父组织 ' + title : '在当前公司创建组织',
      fields: [field('code', '组织编码'), field('name', '组织名称')],
      resolve: (v) => [
        '/api/v1/organizations',
        { parentId: id || null, code: v.code, name: v.name, locale: 'zh-CN', currency: 'CNY' },
        'POST',
      ],
    };
  if (label === '更新组织')
    return {
      label,
      description: '更名 ' + title,
      fields: [{ ...field('name', '组织名称'), value: title }],
      resolve: (v) => [
        '/api/v1/organizations/' + id,
        { name: v.name, version: target?.version },
        'PATCH',
      ],
    };
  if (label === '新建角色')
    return {
      label,
      description: '新角色初始为空权限',
      fields: [field('code', '角色编码'), field('name', '角色名称')],
      resolve: (v) => ['/api/v1/roles', { code: v.code, name: v.name }, 'POST'],
    };
  if (label === '重置登录凭据')
    return {
      label,
      description: '账号 ' + title + ' 将启用，所有会话将被撤销，首次登录必须修改临时密码。',
      fields: [
        {
          ...field('password', '临时密码'),
          type: 'password',
          minLength: MINIMUM_PASSWORD_LENGTH,
          hint: `至少 ${String(MINIMUM_PASSWORD_LENGTH)} 个字符（按 Unicode 码点计数）。`,
        },
      ],
      resolve: (v) => [
        '/api/v1/employees/' + employee + '/identity',
        {
          login: target?.loginName,
          password: v.password,
          expectedIdentityVersion: target?.identityVersion,
        },
        'PUT',
      ],
    };
  if (label === '撤销用户数据范围') {
    const grants = (await readDirectory(ports, '/api/v1/scope-grants')).filter(
      (g) => g.employeeId === employee,
    );
    const permissions = ports.loaded('/api/v1/permissions')
      ? await readDirectory(ports, '/api/v1/permissions')
      : [];
    const opts = grants.map((g) => ({
      value: textOf(g.id),
      label: [
        permissions.find((p) => p.id === g.permissionId)?.capability ?? g.permissionId,
        g.scope,
        g.organizationId,
      ]
        .filter(Boolean)
        .join(' · '),
    }));
    return {
      label,
      description: '撤销 ' + title + ' 的直接范围',
      fields: [select('grant', '直接范围', opts)],
      resolve: (v) => ['/api/v1/scope-grants/' + (v.grant ?? ''), {}, 'DELETE'],
    };
  }
  const permissions = ports.loaded('/api/v1/permissions')
    ? await readDirectory(ports, '/api/v1/permissions')
    : [];
  if (label === '撤销角色能力') {
    const grants = (await readDirectory(ports, '/api/v1/grants')).filter((g) => g.roleId === id);
    const opts = grants.map((g) => ({
      value: textOf(g.permissionId),
      label: textOf(
        permissions.find((p) => p.id === g.permissionId)?.capability,
        textOf(g.permissionId),
      ),
    }));
    return {
      label,
      description: '持有角色 ' + title + ' 的账号将失去对应授权。',
      fields: [select('permissionId', '现有能力', opts)],
      resolve: (v) => ['/api/v1/grants', { roleId: id, permissionId: v.permissionId }, 'DELETE'],
    };
  }
  const fields = [
    select('permissionId', '能力', options(permissions, 'capability')),
    select('scope', '数据范围', scopes),
  ];
  if (label === '授予角色能力')
    return {
      label,
      description: '为角色 ' + title + ' 配置读取范围与可见字段',
      fields: [...fields, { name: 'fields', label: '可读字段（逗号分隔，留空表示全部）' }],
      resolve: (v) => [
        '/api/v1/grants',
        {
          roleId: id,
          permissionId: v.permissionId,
          scopes: [v.scope],
          fields: v.fields?.trim()
            ? v.fields
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean)
            : null,
        },
        'POST',
      ],
    };
  const organizations = ports.permissions.has('organization:read')
    ? await readDirectory(ports, '/api/v1/organizations')
    : [];
  return {
    label,
    description: '为 ' + title + ' 添加岗位角色之外的范围。团队、部门、区域需选择对应组织。',
    fields: [...fields, select('org', '范围组织', options(organizations, 'name'), false)],
    resolve: (v) => {
      const anchored = ['TEAM', 'DEPARTMENT', 'REGION'].includes(v.scope ?? '');
      if (anchored && !v.org) throw new Error('请选择可见范围内的组织');
      return [
        '/api/v1/scope-grants',
        {
          employeeId: employee,
          permissionId: v.permissionId,
          scope: v.scope,
          organizationId: anchored ? v.org : null,
        },
        'POST',
      ];
    },
  };
}

export function ObjectCommands(props: Context) {
  const [command, setCommand] = useState<Command | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const actions = available(props);
  if (!actions.length) return null;
  const open = async (label: string) => {
    const current = ++generation.current;
    setCommand(null);
    setMessage('');
    setError('');
    try {
      const next = await prepare(label, props);
      if (current === generation.current) setCommand(next);
    } catch (reason) {
      if (current === generation.current) setError(failureMessage(reason, '操作选项读取失败'));
    }
  };
  const submit = async (v: Values) => {
    if (!command) return;
    const current = generation.current;
    try {
      const [path, payload, method] = command.resolve(v);
      if (
        ['重置登录凭据', '撤销角色能力', '撤销用户数据范围', '授予角色能力'].includes(
          command.label,
        ) &&
        !globalThis.confirm(command.description + ' 确认执行？')
      )
        return;
      await props.ports.submit(path, payload, method);
      if (current === generation.current) {
        setCommand(null);
        setMessage(command.label + '成功');
        setError('');
      }
    } catch (reason) {
      if (current === generation.current) setError(failureMessage(reason, '操作失败'));
      return;
    }
    try {
      await props.refresh();
    } catch (reason) {
      if (current === generation.current) setError(failureMessage(reason, '已提交，刷新失败'));
    }
  };
  return (
    <section class="governance-object-actions">
      <div class="action-bar">
        {actions.map((label) => (
          <button
            type="button"
            class="secondary compact"
            onClick={() => {
              void open(label);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {message && <p role="status">{message}</p>}
      {error && !command && <p role="alert">{error}</p>}
      {command && (
        <FormSection
          key={command.label}
          title={command.label}
          description={command.description}
          fields={command.fields}
          submitLabel={command.label}
          onSubmit={submit}
          error={error}
        />
      )}
      <FocusAnchor token={command?.label ?? ''} />
    </section>
  );
}
