import { describe, expect, it } from 'vitest';
import { classifyGpu, classifyTier, defaultsFor, deviceLabel, type DeviceInfo } from './device';

describe('classifyGpu', () => {
  const cases: [string, string][] = [
    ['Mali-G78 MP14', 'mobile'],
    ['Adreno (TM) 650', 'mobile'],
    ['ANGLE (ARM, Mali-G710 MC10, OpenGL ES 3.2)', 'mobile'],
    ['PowerVR Rogue GE8320', 'mobile'],
    ['Apple GPU', 'apple'],
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)', 'apple'],
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Max, Unspecified Version)', 'apple-pro'],
    ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'discrete'],
    ['ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)', 'discrete'],
    ['ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated'],
    ['ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated'],
    ['ANGLE (Intel, Intel(R) HD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated'],
    ['ANGLE (Intel, Intel(R) HD Graphics 4000 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated-old'],
    ['ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated'],
    ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', 'software'],
    ['llvmpipe (LLVM 15.0.7, 256 bits)', 'software'],
    ['', 'unknown'],
  ];
  for (const [s, c] of cases) it(s || '(empty)', () => expect(classifyGpu(s)).toBe(c));
});

function dev(p: Partial<DeviceInfo>): DeviceInfo {
  const b = { gpuClass: 'unknown' as const, gpu: '', cores: 8, memoryGB: 8, dpr: 1, coarsePointer: false, mobileUA: false, screenShort: 1080, ...p };
  return { ...b, tier: classifyTier(b) };
}

describe('tiers and defaults', () => {
  it('android phone → low, no mirrors, light traffic', () => {
    const d = dev({ gpuClass: 'mobile', gpu: 'Mali-G78', mobileUA: true, coarsePointer: true, screenShort: 412, dpr: 2.625 });
    expect(d.tier).toBe('phone');
    expect(defaultsFor(d)).toEqual({ quality: 'low', mirrors: false, traffic: 'light', pedestrians: 'light' });
    expect(deviceLabel(d)).toContain('phone · Mali-G78');
  });
  it('phone with masked GPU string still a phone', () => {
    expect(dev({ mobileUA: true, coarsePointer: true, screenShort: 390 }).tier).toBe('phone');
  });
  it('big tablet → medium', () => {
    const d = dev({ gpuClass: 'apple', mobileUA: true, coarsePointer: true, screenShort: 820 });
    expect(d.tier).toBe('tablet');
    expect(defaultsFor(d).quality).toBe('medium');
  });
  it('laptop iGPU → medium without mirrors; discrete → high; touch laptop with discrete GPU stays a pc', () => {
    expect(defaultsFor(dev({ gpuClass: 'integrated' }))).toEqual({ quality: 'medium', mirrors: false });
    expect(defaultsFor(dev({ gpuClass: 'discrete' }))).toEqual({ quality: 'high' });
    expect(dev({ gpuClass: 'discrete', coarsePointer: true, screenShort: 900 }).tier).toBe('pc-strong');
    expect(dev({ gpuClass: 'integrated-old' }).tier).toBe('pc-weak');
  });
  it('unknown desktop keeps the defaults', () => {
    expect(defaultsFor(dev({}))).toEqual({});
  });
});

import { shortGpu } from './device';
describe('shortGpu', () => {
  it('extracts model names', () => {
    expect(shortGpu('ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)')).toBe('GeForce RTX 3070');
    expect(shortGpu('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)')).toBe('SwiftShader');
    expect(shortGpu('ANGLE (ARM, Mali-G78 MP14, OpenGL ES 3.2)')).toBe('Mali-G78 MP14');
    expect(shortGpu('Adreno (TM) 650')).toBe('Adreno 650');
    expect(shortGpu('ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)')).toBe('UHD Graphics 620');
    expect(shortGpu('')).toBe('?gpu');
  });
});
