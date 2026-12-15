import { useEffect, useState } from 'react';
import type { CoreStatus } from '../agent-client';

const MAX_AGE = 15_000;

/** Expire cached readings even during a hung request. Use the PC clock for
 * initial age so a different phone clock cannot invalidate a live sample. */
export function useGpuReading(sample?: CoreStatus['gpu'], observedAt?: number) {
  const [expired, setExpired] = useState<number>();
  const stamp = sample?.checkedAt;
  const age = (observedAt ?? Date.now()) - (stamp ?? NaN);
  const stale = !!sample?.available && (stamp === expired || !Number.isFinite(age)
    || age < -1000 || age >= MAX_AGE || !Number.isFinite(new Date(stamp!).getTime()));
  useEffect(() => {
    if (!sample?.available || stale || stamp == null) return;
    const timer = window.setTimeout(() => setExpired(stamp), MAX_AGE - age);
    return () => window.clearTimeout(timer);
  }, [sample?.available, stamp, stale, age]);
  if (!sample?.available || stale) return { gpu: null, stale };
  const valid = (n?: number, max = Infinity) => n != null && Number.isFinite(n) && n >= 0 && n <= max ? n : undefined;
  const memoryTotal = valid(sample.memoryTotal) || undefined;
  const memoryUsed = valid(sample.memoryUsed, memoryTotal);
  const gpu = { ...sample, memoryUsed, memoryTotal,
    utilization: valid(sample.utilization, 100), temperature: valid(sample.temperature, 150) };
  return { gpu, stale };
}
