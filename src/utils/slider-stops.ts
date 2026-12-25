// Sliders move over stops that widen with the value: 0.5 mm apart at 10 mm,
// 2.5 mm apart at 40 mm. Small sizes are where a step matters.
const MULTIPLES = [100, 50, 20, 10, 5, 2, 1];
const LARGEST_STEP = 0.07;

export function sliderStops(min: number, max: number, step: number): number[] {
  const stops = [min];
  for (let value = min; value < max - step * 1e-6;) {
    const jump = step * (MULTIPLES.find((multiple) => multiple * step <= Math.abs(value) * LARGEST_STEP) ?? 1);
    // Land on whole multiples of the wider step as soon as it applies.
    value = Math.min(max, Number(((Math.floor(value / jump + 1e-6) + 1) * jump).toFixed(6)));
    stops.push(value);
  }
  return stops;
}

/** Position of the stop nearest to a value typed by hand. */
export function nearestStop(stops: readonly number[], value: number): number {
  let best = 0;
  for (let index = 1; index < stops.length; index++) {
    if (Math.abs(stops[index] - value) < Math.abs(stops[best] - value)) best = index;
  }
  return best;
}
