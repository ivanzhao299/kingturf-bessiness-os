import { FollowUpEditor } from './crm-follow-up-panel';
import { LeadActivityPanel } from './lead-activity-panel';
import { DetailDrawer, FormSection, StatusBadge } from '@kingturf/ui';
import type { LeadPageState } from './lead-console-state';
import { Avatar } from '../../crm/crm-ux-parts';
import { dateTimeLabelOf, leadStatusLabel, leadStatusTone } from '../../crm/crm-ux';
import { leadOwnerName, leadOwnerText, leadUnassignedLabel } from './lead-console-cards';
import { FocusAnchor } from './focus-anchor';
import {
  LeadActionButtons,
  LeadAssignmentForm,
  LeadConversionForm,
  LeadTransitionForm,
} from './lead-console-drawer-forms';
import { ConsoleNotice } from './console-notice';

const LeadDetail = ({ state }: Readonly<{ state: LeadPageState }>) => {
  const lead = state.selected;
  if (!lead) return null;
  const { ports } = state;
  const ownerName = leadOwnerName(lead, ports.employeeChoices);
  const ownerText = leadOwnerText(lead, ports.employeeChoices);
  const updated = dateTimeLabelOf(lead.updatedAt);
  // TD-CRM-003：有活动时间才多显示一格「最近跟进」；为 null（无活动或无活动读权限）时 DOM 与此前相同。
  const followedAt = dateTimeLabelOf(lead.lastActivityAt);
  const followUp =
    followedAt === '' ? null : (
      <>
        <span class="console-label">最近跟进</span>
        {followedAt}
      </>
    );
  return (
    <div class="console-summary" data-testid="kt-lead-detail">
      <p>
        <span class="console-label">状态</span>
        <StatusBadge tone={leadStatusTone(lead.status)}>
          {leadStatusLabel(ports.textValue(lead.status, 'POOL'))}
        </StatusBadge>
        <span class="console-label">来源</span>
        {ports.textValue(lead.source, '—')}
        <span class="console-label">负责人</span>
        <span class="crm-owner" data-tone={ownerText === '' ? 'empty' : 'named'}>
          <Avatar name={ownerName} />
          {ownerText === '' ? leadUnassignedLabel(lead) : ownerText}
        </span>
      </p>
      <p>
        <span class="console-label">关联客户</span>
        {ports.textValue(lead.customerId, '—').slice(0, 8)}
        <span class="console-label">创建</span>
        {ports.textValue(lead.createdAt, '—').slice(0, 10)}
        <span class="console-label">最近更新</span>
        {updated === '' ? '—' : updated}
        {followUp}
      </p>
      {ports.textValue(lead.source, '') === 'WEBSITE' &&
      state.permissions.has('lead-website-inquiry:read') ? (
        <section class="lead-source-inquiry" data-testid="kt-lead-source-inquiry">
          <h3>官网询盘详情</h3>
          {state.websiteInquiryLoading ? <p role="status">正在加载官网询盘详情…</p> : null}
          {state.websiteInquiry ? (
            <dl>
              <dt>联系人</dt>
              <dd>{state.websiteInquiry.contactName}</dd>
              <dt>公司</dt>
              <dd>{state.websiteInquiry.companyName ?? '未填写'}</dd>
              <dt>联系方式</dt>
              <dd>{state.websiteInquiry.contact}</dd>
              <dt>国家或地区</dt>
              <dd>{state.websiteInquiry.country ?? '未填写'}</dd>
              <dt>应用场景</dt>
              <dd>{state.websiteInquiry.application}</dd>
              <dt>项目说明</dt>
              <dd>{state.websiteInquiry.projectBrief ?? '未填写'}</dd>
              <dt>来源页面</dt>
              <dd>{state.websiteInquiry.sourcePage ?? '未记录'}</dd>
              <dt>收到时间</dt>
              <dd>
                {dateTimeLabelOf(state.websiteInquiry.receivedAt) ||
                  state.websiteInquiry.receivedAt}
              </dd>
              <dt>官网询盘编号</dt>
              <dd>{state.websiteInquiry.externalRef}</dd>
            </dl>
          ) : null}
        </section>
      ) : null}
    </div>
  );
};

export const LeadDrawer = ({ state }: Readonly<{ state: LeadPageState }>) => {
  const lead = state.selected;
  if (!lead) return null;
  const { ports, permissions } = state;
  const status = ports.textValue(lead.status, 'POOL');
  const version = Number(lead.version ?? -1);
  const hasVersion = Number.isInteger(version) && version >= 0;
  const owner = lead.ownerId === undefined ? null : (lead.ownerId ?? null);
  const mayClaim = status === 'POOL' && hasVersion && permissions.has('lead-pool:claim');
  const mayTransition = hasVersion && permissions.has('lead:lifecycle');
  const mayConvert =
    hasVersion &&
    (status === 'CLAIMED' || status === 'QUALIFIED') &&
    permissions.has('lead:convert') &&
    ports.searchConversionCustomers !== undefined &&
    ports.convertLead !== undefined;
  const assignmentPermission = owner === null ? 'lead:assign' : 'lead:reassign';
  const mayAssign = hasVersion && permissions.has(assignmentPermission);
  const mayRelease =
    typeof lead.ownerId === 'string' &&
    status === 'CLAIMED' &&
    hasVersion &&
    permissions.has('lead-pool:release');
  return (
    <DetailDrawer
      title={`线索详情 · ${ports.textValue(lead.title, '线索')}`}
      onClose={() => {
        state.open(null);
      }}
      footer={state.notice === '' ? undefined : <ConsoleNotice message={state.notice} />}
    >
      <LeadDetail state={state} />
      {typeof lead.id === 'string' && ports.activities && state.activeForm === null ? (
        <LeadActivityPanel
          key={lead.id}
          leadId={lead.id}
          refreshVersion={state.followUpRevision}
          activities={ports.activities}
          refreshLead={state.runRefresh}
        />
      ) : null}
      {typeof lead.id === 'string' && ports.followUps && state.activeForm === null ? (
        <FollowUpEditor
          key={`${lead.id}:${ports.textValue(owner)}`}
          subjectId={lead.id}
          ports={ports.followUps}
          hasOwner={typeof owner === 'string'}
          onChanged={state.refreshFollowUps}
        />
      ) : null}
      {state.activeForm === null && state.submitError !== '' ? (
        <p class="console-error" role="alert" data-testid="kt-lead-submit-error">
          {state.submitError}
        </p>
      ) : null}
      <LeadActionButtons
        state={state}
        lead={lead}
        version={version}
        owner={owner}
        mayClaim={mayClaim}
        mayConvert={mayConvert}
        mayTransition={mayTransition}
        mayAssign={mayAssign}
        mayRelease={mayRelease}
      />
      <LeadTransitionForm state={state} lead={lead} version={version} />
      <LeadConversionForm state={state} lead={lead} />
      <LeadAssignmentForm state={state} lead={lead} owner={owner} version={version} />
      <FocusAnchor
        token={`${String(state.activeForm)}|${status}|${ports.textValue(lead.ownerId, '')}`}
      />
    </DetailDrawer>
  );
};

export const CreateDrawer = ({ state }: Readonly<{ state: LeadPageState }>) => (
  <DetailDrawer title="新建线索" onClose={state.closeForm}>
    <FormSection
      title="新建线索"
      description="线索默认进入公海，具备权限的销售人员可以认领。"
      fields={[
        {
          name: 'title',
          label: '线索标题',
          required: true,
          placeholder: '例如：学校运动场改造项目',
          minLength: 2,
          maxLength: 160,
        },
        {
          name: 'source',
          label: '线索来源',
          type: 'select',
          required: true,
          options: [
            { value: '展会', label: '展会' },
            { value: '网站', label: '网站' },
            { value: '转介绍', label: '转介绍' },
            { value: '主动开发', label: '主动开发' },
          ],
        },
      ]}
      submitLabel="创建线索"
      error={state.submitError}
      onSubmit={(values) => state.runCreate(values)}
    />
  </DetailDrawer>
);
