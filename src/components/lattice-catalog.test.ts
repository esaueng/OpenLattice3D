import { describe, expect, it } from 'vitest';
import { LATTICES, latticePicture } from './lattice-catalog';

describe('lattice catalogue', () => {
  it('has twelve lattices, each with a picture at rest and one when chosen', () => {
    expect(new Set(LATTICES.map((entry) => entry.id)).size).toBe(12);
    for (const { id } of LATTICES) {
      expect(latticePicture(id)).toContain(`${id}.webp`);
      expect(latticePicture(id, true)).toContain(`${id}-active.webp`);
    }
  });
});
