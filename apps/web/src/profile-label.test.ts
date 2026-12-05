import { expect, it, vi } from 'vitest';
import { SessionOwner } from './session';
import { bindProfileLabel } from './profile-label';

it('updates the account label from preferredName and returns to the legal-name fallback when cleared', () => {
  const owner = new SessionOwner('小王');
  const update = vi.fn();
  const unsubscribe = bindProfileLabel(owner, '王小明', update);
  expect(update).toHaveBeenLastCalledWith('小王');
  owner.updatePreferredName(null);
  expect(update).toHaveBeenLastCalledWith('王小明');
  unsubscribe();
  owner.updatePreferredName('新称呼');
  expect(update).toHaveBeenCalledTimes(2);
});
