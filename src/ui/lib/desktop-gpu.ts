import { useEffect, useState } from 'react';
import type { WelcomeGpuReading } from './gpu-ambient';

export interface DesktopGpuSnapshot {
  timestamp: number;
  gpus: WelcomeGpuReading[];
}

/** Read the same Settings telemetry bridge, only while the empty home is visible. */
export function useDesktopGpu(enabled: boolean, modelId: string) {
  const [snapshot, setSnapshot] = useState<DesktopGpuSnapshot | null>(null);
  const [online, setOnline] = useState(false);
  useEffect(() => {
    if (!enabled) return undefined;
    let mounted = true;
    const load = async () => {
      try {
        const bridge = window.ramoDesktop;
        // A model-status failure must not erase a successful GPU snapshot.
        const [snapResult, modelsResult] = await Promise.allSettled([
          bridge.computer.snapshot() as Promise<DesktopGpuSnapshot>,
          bridge.modelSummary() as Promise<Array<{ id?: string; model?: string; ready?: boolean }>>,
        ]);
        if (!mounted) return;
        if (snapResult.status === 'fulfilled') setSnapshot(snapResult.value ?? null);
        else setSnapshot(null);
        const models = modelsResult.status === 'fulfilled' ? (modelsResult.value || []) : [];
        const selected = models.find((model) => model.id === modelId || model.model === modelId);
        setOnline(selected?.ready === true);
      } catch {
        if (mounted) { setSnapshot(null); setOnline(false); }
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, [enabled, modelId]);
  const gpu = snapshot?.gpus?.find((row) => row.source === 'NVIDIA driver') ?? snapshot?.gpus?.[0] ?? null;
  return { gpu, online };
}
