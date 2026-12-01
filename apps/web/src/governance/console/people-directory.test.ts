import { describe, expect, it, vi } from 'vitest';
import { peopleDirectory } from './people-directory';
import type { ConsolePageData, ConsolePorts } from './ports';

describe('directory request ordering', () => {
  it('combines pending criteria, ignores a late page and retries the failed query', async () => {
    const initial = { items: [{ id: 'initial' }], nextCursor: null };
    let finish: ((page: ConsolePageData) => void) | undefined;
    const fetchPage = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ConsolePageData>((resolve) => {
            finish = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [{ id: 'match' }], nextCursor: null });
    const directory = peopleDirectory(
      {
        initialView: () => initial,
        viewError: () => undefined,
        fetchPage,
      } as unknown as ConsolePorts,
      '/employees',
    );
    const first = directory.apply({ status: 'active' });
    await directory.apply({ q: 'Lee' });
    expect(directory.page.value).toEqual(initial);
    await directory.retry();
    finish?.({ items: [{ id: 'stale' }], nextCursor: null });
    await first;
    expect(fetchPage.mock.calls[2]).toEqual([
      '/employees',
      { status: 'active', q: 'Lee', limit: '25' },
    ]);
    expect(directory.page.value.items).toEqual([{ id: 'match' }]);
  });
});
