// DB 대기열을 만들지 않고 로그인에 쓸 연결·처리량을 제한한다. PIN 실패 잠금과는 별개다.
export function loginAdmission(maxActive: number, clock = () => performance.now()) {
  let active = 0, tokens = 40, seen = clock();
  return {
    enter(): boolean {
      const now = Math.max(seen, clock());
      tokens = Math.min(40, tokens + (now - seen) * 20 / 1000);
      seen = now;
      if (active >= maxActive || tokens < 1) return false;
      tokens--;
      active++;
      return true;
    },
    leave(): void { active--; },
  };
}
