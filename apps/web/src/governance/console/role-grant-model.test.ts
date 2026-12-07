import { describe, expect, it } from 'vitest';
import {
  compareBatch,
  describeCapability,
  loadRoleDirectory,
  parseFields,
} from './role-grant-model';
import type { ConsolePorts } from './ports';

describe('role capability directory', () => {
  it('preserves tenant codes and descriptions without inventing a built-in permission', () => {
    const custom = { id: 'local', capability: 'custom:run' };
    expect(describeCapability({ ...custom, description: '自定义操作' })).toMatchObject({
      id: 'local',
      code: 'custom:run',
      name: '自定义操作',
      group: '自定义能力',
    });
    expect(describeCapability({ ...custom, description: 'Run custom task' })).toMatchObject({
      name: 'custom:run',
      description: 'Run custom task · 暂无中文说明',
    });
    expect(parseFields('id，code, id')).toEqual(['code', 'id']);
  });
  it('reads both directories through the last cursor and propagates later-page failures', async () => {
    let fail = true;
    const fetchPage: ConsolePorts['fetchPage'] = (path, params) => {
      if (path.endsWith('/grants')) {
        expect(params?.roleId).toBe('role');
        return Promise.resolve({ items: [], nextCursor: params?.cursor ? null : 'next-grant' });
      }
      if (!params?.cursor) return Promise.resolve({ items: [], nextCursor: 'second' });
      if (fail) return Promise.reject(new Error('第二页读取失败'));
      return Promise.resolve({
        items: [{ id: 'visible', capability: 'ar:read' }],
        nextCursor: null,
      });
    };
    const ports = { fetchPage, loaded: () => true };
    await expect(loadRoleDirectory(ports, 'role')).rejects.toThrow('第二页读取失败');
    fail = false;
    expect((await loadRoleDirectory(ports, 'role')).capabilities.map((c) => c.name)).toEqual([
      '查看应收账款',
    ]);
    expect(
      (await loadRoleDirectory({ ...ports, loaded: () => false }, 'role')).capabilities,
    ).toEqual([]);
  });
  it('reports absent, matching and conflicting values separately after a lost response', () => {
    const items = ['1', '2', '3'].map((permissionId) => ({
      permissionId,
      scopes: ['TEAM', 'SELF'],
      fields: null,
    }));
    const actual = [
      { permissionId: '1', scopes: ['SELF', 'TEAM'], fields: null },
      { permissionId: '2', scopes: ['TEAM', 'SELF'], fields: [] },
    ];
    expect(compareBatch(items, actual)).toContain('与预览一致 1 项，设置不同 1 项，尚未授权 1 项');
  });
});
