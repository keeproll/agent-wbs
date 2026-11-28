import { buildApp as app } from '../src/app.ts';
import { hashLoginPin } from '../src/platform/login-pin.ts';

export const TEST_PIN = '739284';
export const TEST_PIN_HASH = hashLoginPin(TEST_PIN);
export function buildApp(...[pool, logger = false, security = { origin: 'http://127.0.0.1:3100', lan: false }, ...rest]: Parameters<typeof app>): ReturnType<typeof app> {
  return app(pool, logger, { loginPinHash: TEST_PIN_HASH, ...security }, ...rest);
}
