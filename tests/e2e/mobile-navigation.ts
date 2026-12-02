import type { Page } from '@playwright/test';

export async function openNavigation(page: Page): Promise<void> {
  const toggle = page.locator('.mobile-nav-toggle');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) !== 'true')
    await toggle.click();
}
