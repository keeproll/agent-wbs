import { DEFAULT_SWAP_POLICY, SWAP_SAMPLE_GAP_MS, memoryPressure, swapPressure, type ResourcePressure, type SwapSample, type SwapPolicy } from '@awbs/shared';
import type { RunnerRepository } from './repository.ts';
import { PlatformError } from '../platform/errors.ts';

export function swapPolicy(env: NodeJS.ProcessEnv = process.env): SwapPolicy {
  const seconds = Number(env.AWBS_SWAP_WINDOW_SECONDS ?? DEFAULT_SWAP_POLICY.windowMs / 1000);
  const mib = Number(env.AWBS_SWAP_GROWTH_MIB ?? DEFAULT_SWAP_POLICY.growthGB * 1024);
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 3600 || !Number.isFinite(mib) || mib <= 0 || mib > 1024) {
    throw new Error('AWBS_SWAP_WINDOW_SECONDS는 60~3600 정수, AWBS_SWAP_GROWTH_MIB는 0 초과~1024여야 합니다.');
  }
  return { windowMs: seconds * 1000, growthGB: mib / 1024 };
}

export interface ResourceObservation { bootId: string; streamId: string; sequence: number; elapsedMs: number }
export interface PressureResources { memFreeGB: number; swapGB: number; observation?: ResourceObservation; pressure?: ResourcePressure }

export function resourcePressure(resources: PressureResources, reserve: number): boolean {
  return memoryPressure(resources.memFreeGB, resources.swapGB, reserve, resources.pressure ? resources.pressure.swap !== 'stable' : undefined);
}

export async function assessResources(repo: RunnerRepository, resources: PressureResources, reserve: number, bootId: string | null): Promise<ResourcePressure> {
  const sample = resources.observation, policy = swapPolicy();
  let swap: ResourcePressure['swap'] = resources.swapGB === 0 ? 'stable' : 'unknown';
  if (sample) {
    if (sample.bootId !== bootId) throw new PlatformError('CLAIM_REJECTED', { reasons: ['자원 관측의 부팅 ID가 현재 PC와 다릅니다.'] });
    const last = (await repo.concurrency())?.resources as PressureResources | undefined;
    const previous = last?.observation;
    const history = await repo.swapSamples(sample.streamId, sample.elapsedMs - policy.windowMs - SWAP_SAMPLE_GAP_MS);
    if (previous?.streamId === sample.streamId && previous.bootId === sample.bootId) {
      if (sample.sequence === previous.sequence) {
        if (sample.elapsedMs !== previous.elapsedMs || resources.swapGB !== last?.swapGB || resources.memFreeGB !== last?.memFreeGB) throw new PlatformError('INVALID_TRANSITION');
      } else if (sample.sequence < previous.sequence || sample.elapsedMs <= previous.elapsedMs) throw new PlatformError('INVALID_TRANSITION');
    } else if (await repo.knownSwapStream(sample.streamId) || previous?.bootId === sample.bootId && sample.elapsedMs <= previous.elapsedMs) throw new PlatformError('INVALID_TRANSITION');
    const samples: SwapSample[] = history.filter(s => s.sequence < sample.sequence);
    samples.push({ ...sample, swapGB: resources.swapGB });
    swap = swapPressure(samples, policy);
  }
  return { swap, hold: memoryPressure(resources.memFreeGB, resources.swapGB, reserve, swap !== 'stable') };
}
