import test from 'node:test';
import assert from 'node:assert/strict';
import { GPU_CORE_COLORS, gpuAmbient, modelCoreColor } from '../build/gpu-ambient.js';

const gpu = { name: 'GPU', percent: 50, vramUsedMiB: 4096, vramTotalMiB: 8192, temperatureC: 60 };

test('GPU core mappings are bounded and shared', () => {
  const ambient = gpuAmbient(gpu, 'unknown', true);
  assert.equal(ambient.rotationDegrees, 49);
  assert.ok(Math.abs(ambient.pulseAmplitude - 0.0225) < 1e-9);
  assert.equal(ambient.pulseHz, 0.75);
  assert.equal(gpuAmbient({ ...gpu, percent: 1000, vramUsedMiB: 99999, vramTotalMiB: 8192 }, 'unknown', true).rotationDegrees, 90);
  assert.equal(gpuAmbient({ ...gpu, percent: -10, vramUsedMiB: -10 }, 'unknown', true).rotationDegrees, 8);
});

test('known model colors are identical and offline is dimmed grey', () => {
  assert.equal(modelCoreColor('inkling-unbound-v3-polystrata', true), GPU_CORE_COLORS.unbound);
  assert.equal(modelCoreColor('heretic-4b-vision', true), GPU_CORE_COLORS.heretic4b);
  assert.equal(modelCoreColor('heretic-9b-vision', true), GPU_CORE_COLORS.heretic9b);
  assert.equal(modelCoreColor('qwen36-tune', true), GPU_CORE_COLORS.qwen36);
  assert.equal(modelCoreColor('qwen36-tune', false), GPU_CORE_COLORS.offline);
  assert.deepEqual(gpuAmbient(gpu, 'qwen36-tune', false), { rotationDegrees: 8, pulseAmplitude: 0.005, pulseHz: 0.25, color: GPU_CORE_COLORS.offline });
});
