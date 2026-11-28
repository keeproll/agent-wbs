import { buildApp as app } from '../src/app.ts';
import { deviceTokenHash, hashLoginPin, pinSessionTag } from '../src/platform/login-pin.ts';

export const TEST_PIN = '739284';
export const TEST_PIN_HASH = hashLoginPin(TEST_PIN);
export const TEST_SECRET_KEY = 'a'.repeat(64);
export const TEST_DEVICE_KEY = deviceTokenHash('key-derivation', TEST_SECRET_KEY);
export const TEST_PIN_TAG = pinSessionTag(TEST_PIN_HASH, TEST_SECRET_KEY);
export function buildApp(...[pool, logger = false, security = { origin: 'http://127.0.0.1:3100', lan: false }, ...rest]: Parameters<typeof app>): ReturnType<typeof app> {
  const loginPinHash = security.loginPinHash ?? TEST_PIN_HASH;
  return app(pool, logger, { loginDeviceKey: TEST_DEVICE_KEY, ...security, loginPinHash, loginPinTag: security.loginPinTag ?? pinSessionTag(loginPinHash, TEST_SECRET_KEY) }, ...rest);
}
