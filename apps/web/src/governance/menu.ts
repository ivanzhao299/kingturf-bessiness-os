import type { AppRoute } from '../shared/navigation';

export const managementGroups: readonly Readonly<{ title: string; routes: readonly AppRoute[] }>[] =
  [
    { title: '人员与访问', routes: ['governance/organization', 'governance/identity'] },
    {
      title: '业务配置',
      routes: [
        'governance/master-data',
        'governance/numbering',
        'governance/rules',
        'governance/workflow',
      ],
    },
    { title: '平台设置', routes: ['governance/system', 'governance/settings'] },
    { title: '审计与运行', routes: ['governance/audit', 'governance/events'] },
  ];
