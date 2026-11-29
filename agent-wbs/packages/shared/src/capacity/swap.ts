export interface SwapPolicy { windowMs: number; growthGB: number }
export const DEFAULT_SWAP_POLICY: SwapPolicy = { windowMs: 180_000, growthGB: 1 / 1024 };
export const SWAP_SAMPLE_GAP_MS = 120_000;
export interface SwapSample { sequence: number; elapsedMs: number; swapGB: number }
export interface ResourcePressure { hold: boolean; swap: 'stable' | 'growing' | 'unknown' }

/** 순번·단조 시간으로만 비교한다. 창 경계 직전 한 관측을 포함해 관측 사이의 증가도 놓치지 않는다. */
export function swapPressure(samples: readonly SwapSample[], policy: SwapPolicy = DEFAULT_SWAP_POLICY): ResourcePressure['swap'] {
  const latest = samples.at(-1);
  if (!latest) return 'unknown';
  if (latest.swapGB === 0) return 'stable';
  let start = samples.length - 1;
  while (start > 0) {
    const current = samples[start], previous = samples[start - 1];
    if (!current || !previous) return 'unknown';
    if (current.sequence !== previous.sequence + 1 || current.elapsedMs <= previous.elapsedMs || current.elapsedMs - previous.elapsedMs > SWAP_SAMPLE_GAP_MS) break;
    start--;
    if (previous.elapsedMs <= latest.elapsedMs - policy.windowMs) break;
  }
  const window = samples.slice(start);
  if (latest.swapGB - Math.min(...window.map(s => s.swapGB)) >= policy.growthGB) return 'growing';
  return (window[0]?.elapsedMs ?? latest.elapsedMs) <= latest.elapsedMs - policy.windowMs ? 'stable' : 'unknown';
}
