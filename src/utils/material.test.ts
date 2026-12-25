import { describe, expect, it } from 'vitest';
import { massQuantity, partMass, partMaterial, quantityText } from './material';

describe('part weight', () => {
  it('uses the typical material of the process until a density is set', () => {
    expect(partMaterial({ processPreset: 'SLA_DLP', materialDensityGPerCm3: 0 })).toEqual({ gPerCm3: 1.15, material: 'resin' });
    expect(partMaterial({ processPreset: 'SLA_DLP', materialDensityGPerCm3: 2.7 })).toEqual({ gPerCm3: 2.7, material: null });
    // 10 cm³ of nylon.
    expect(quantityText(partMass(10_000, { processPreset: 'SLS_MJF', materialDensityGPerCm3: 0 }))).toBe('10.1 g');
  });

  it('shows three figures at every size', () => {
    expect([0.4183, 9.996, 47.23, 318.4, 999.6, 12_340].map((grams) => quantityText(massQuantity(grams))))
      .toEqual(['0.42 g', '10.0 g', '47.2 g', '318 g', '1.00 kg', '12.3 kg']);
  });
});
