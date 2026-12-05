import type { SessionOwner } from './session';

export const resolvedProfileLabel = (
  preferredName: string | null,
  fallbackName: string,
): string => {
  const value = preferredName?.trim();
  return value === undefined || value === '' ? fallbackName : value;
};

export function bindProfileLabel(
  owner: SessionOwner,
  fallbackName: string,
  update: (value: string) => void,
): () => void {
  return owner.onPreferredNameChange((preferredName) => {
    update(resolvedProfileLabel(preferredName, fallbackName));
  });
}
