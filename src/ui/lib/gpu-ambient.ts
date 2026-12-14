/** Shared new-chat GPU ambience for the desktop and Ramo Web cores. */

export interface WelcomeGpuReading {
  name: string;
  percent: number | null;
  vramUsedMiB: number | null;
  vramTotalMiB: number | null;
  temperatureC: number | null;
  source?: string;
}

export interface GpuAmbient {
  /** Outer-ring angular velocity, degrees per second. */
  rotationDegrees: number;
  /** Core scale oscillation amplitude (0.005 = ±0.5%). */
  pulseAmplitude: number;
  /** Core scale oscillation frequency, cycles per second. */
  pulseHz: number;
  color: string;
}

export const GPU_CORE_COLORS = {
  unbound: '#8b7cf6',
  heretic4b: '#5cecac',
  heretic9b: '#51dad1',
  qwen36: '#ffcf54',
  offline: '#68736f',
} as const;

export function modelCoreColor(modelId: string, online: boolean): string {
  if (!online) return GPU_CORE_COLORS.offline;
  const id = String(modelId || '').toLowerCase();
  if (id.includes('unbound') || id.includes('inkling')) return GPU_CORE_COLORS.unbound;
  if (id.includes('basalt') || id.includes('qwen36') || id.includes('qwen3.6') || id.includes('35b')) return GPU_CORE_COLORS.qwen36;
  if (id.includes('9b')) return GPU_CORE_COLORS.heretic9b;
  if (id.includes('4b') || id === 'fast') return GPU_CORE_COLORS.heretic4b;
  return GPU_CORE_COLORS.offline;
}

/**
 * GPU load maps to 8–90°/s (45–4s per revolution). VRAM maps to ±0.5–4%
 * scale at 0.25–1.25Hz (4–0.8s per breath). An offline model is always grey
 * and uses the slow idle values even when another process is loading the GPU.
 */
export function gpuAmbient(gpu: WelcomeGpuReading | null | undefined, modelId: string, online: boolean): GpuAmbient {
  const color = modelCoreColor(modelId, online);
  if (!online) return { rotationDegrees: 8, pulseAmplitude: 0.005, pulseHz: 0.25, color };
  const load = Math.max(0, Math.min(100, Number(gpu?.percent) || 0)) / 100;
  const total = Number(gpu?.vramTotalMiB) || 0;
  const vram = total > 0 ? Math.max(0, Math.min(1, (Number(gpu?.vramUsedMiB) || 0) / total)) : 0;
  return {
    rotationDegrees: 8 + 82 * load,
    pulseAmplitude: 0.005 + 0.035 * vram,
    pulseHz: 0.25 + vram,
    color,
  };
}
