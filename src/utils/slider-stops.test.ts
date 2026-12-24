import { describe, expect, it } from 'vitest';
import { nearestStop, sliderStops } from './slider-stops';

describe('slider stops', () => {
  it.each([[2, 60, 0.5], [0.4, 10, 0.1], [0.2, 8, 0.05], [0, 5, 0.1], [1, 13, 1]])('run from %d to %d in steps that only widen', (min, max, step) => {
    const stops = sliderStops(min, max, step);
    expect(stops[0]).toBe(min);
    expect(stops.at(-1)).toBe(max);
    const gaps = stops.slice(1).map((stop, i) => stop - stops[i]);
    expect(Math.min(...gaps)).toBeGreaterThan(0);
    // No gap is much wider than 7% of the value, except the smallest step.
    gaps.forEach((gap, i) => expect(gap).toBeLessThanOrEqual(Math.max(step, stops[i + 1] * 0.08) + 1e-6));
    for (const stop of stops.slice(1, -1)) expect(Math.abs(stop / step - Math.round(stop / step))).toBeLessThan(1e-6);
  });

  it('steps a small size finely and a large one coarsely', () => {
    const stops = sliderStops(2, 60, 0.5);
    expect(stops).toEqual(expect.arrayContaining([7.5, 8, 8.5]));
    expect(stops).toEqual(expect.arrayContaining([40, 42.5, 45]));
    expect(stops).not.toContain(41);
  });

  it('finds the stop nearest to a typed value', () => {
    const stops = [1, 2, 4, 8];
    expect([0, 1.4, 3.1, 100].map((value) => stops[nearestStop(stops, value)])).toEqual([1, 1, 4, 8]);
  });
});
