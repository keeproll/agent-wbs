import type { Page } from '@playwright/test';

export const testPin = () => process.env.AWBS_E2E_PIN ?? '739284';

export async function fillPin(page: Page, pin: string): Promise<void> {
  for (let index = 0; index < 6; index++) {
    await page.getByRole('textbox', { name: `PIN ${String(index + 1)}번째 숫자`, exact: true }).fill(pin[index] ?? '');
  }
}
