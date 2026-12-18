import { useState } from 'preact/hooks';
import { FormSection } from '@kingturf/ui';
import type { Customer } from '../../crm/types';
import { failureMessage } from '../../shared/api-error-message';
import { recordOf } from '../../crm/crm-ux';
import { FollowUpEditor } from './crm-follow-up-panel';
import type { CustomerConsolePorts, CustomerRow } from './customer-ports';

type Props = Readonly<{
  customer: Customer;
  ownership: NonNullable<CustomerConsolePorts['ownership']>;
  onChanged: () => void;
}>;

export function CustomerOwnershipPanel({ customer, ownership, onChanged }: Props) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const assigned = typeof customer.ownerId === 'string';
  const action = assigned ? '改派客户' : '分配客户';
  const choices = ownership.choices();
  const submit = async (values: Readonly<Record<string, string>>) => {
    setError('');
    setNotice('');
    try {
      await ownership.assign(customer, values.assigneeId ?? '', values.reason ?? '');
      setOpen(false);
      setNotice(assigned ? '已改派客户' : '已分配客户');
      onChanged();
    } catch (cause: unknown) {
      setError(failureMessage(cause, '客户分配失败'));
    }
  };
  return (
    <section aria-label="客户归属操作">
      {notice ? <p role="status">{notice}</p> : null}
      {open ? (
        <>
          <FormSection
            title={action}
            description={assigned ? '改派时一并移交未完成待办。' : '指定客户负责人。'}
            fields={[
              choices.length > 0
                ? {
                    name: 'assigneeId',
                    label: '负责人',
                    type: 'select',
                    options: choices,
                    required: true,
                  }
                : { name: 'assigneeId', label: '负责人编号', required: true },
              { name: 'reason', label: '分配原因', type: 'textarea', required: true },
            ]}
            error={error}
            submitLabel="确认分配"
            onSubmit={submit}
          />
          <button
            type="button"
            class="secondary"
            onClick={() => {
              setOpen(false);
              setError('');
            }}
          >
            取消
          </button>
        </>
      ) : (
        <button
          class="secondary"
          type="button"
          onClick={() => {
            setOpen(true);
          }}
        >
          {action}
        </button>
      )}
    </section>
  );
}

export function CustomerFollowUpActions({
  customer,
  view,
  ports,
  onChanged,
}: Readonly<{
  customer: CustomerRow;
  view: Readonly<Record<string, unknown>>;
  ports: CustomerConsolePorts;
  onChanged: () => void;
}>) {
  const shownCustomer = recordOf(view.customer);
  const { ownerId, version } = shownCustomer;
  const subjectId = customer.id;
  if (typeof subjectId !== 'string') return null;
  const canAssign = ports.permissions.has(
    ownerId === null ? 'customer-ownership:assign' : 'customer-ownership:reassign',
  );
  return (
    <>
      {ports.ownership &&
      canAssign &&
      (typeof ownerId === 'string' || ownerId === null) &&
      typeof version === 'number' ? (
        <CustomerOwnershipPanel
          key={subjectId}
          customer={{ id: subjectId, ownerId, version }}
          ownership={ports.ownership}
          onChanged={onChanged}
        />
      ) : null}
      {ports.followUps ? (
        <FollowUpEditor
          key={`${subjectId}:${typeof ownerId === 'string' ? ownerId : ''}`}
          subjectId={subjectId}
          hasOwner={typeof ownerId === 'string'}
          ports={ports.followUps}
          onChanged={onChanged}
        />
      ) : null}
    </>
  );
}
