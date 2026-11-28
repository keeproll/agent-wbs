import { describe, expect, it } from 'vitest';
import { safeReturnPath } from '../src/shared/auth/return-path.ts';

describe('로그인 뒤 돌아갈 주소', () => {
  it('같은 앱 안의 경로만 허용한다', () => {
    expect(safeReturnPath('/wbs/TASK-0007?tab=spec')).toBe('/wbs/TASK-0007?tab=spec');
    expect(safeReturnPath('//evil.example/x')).toBe('/dashboard');
    expect(safeReturnPath('https://evil.example')).toBe('/dashboard');
    expect(safeReturnPath('/login')).toBe('/dashboard');
    expect(safeReturnPath(null)).toBe('/dashboard');
  });
});
