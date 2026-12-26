// What a part weighs, in the material its process usually prints.
import { massGrams } from '../geometry/mesh-stats';
import type { LatticeParams, ProcessPreset } from '../types/project';

export interface ProcessInfo {
  /** Short enough for a third of the panel. */
  name: string;
  label: string;
  /** The material the typical density belongs to. */
  material: string;
  gPerCm3: number;
}

/** Typical densities of printed parts; a density set by hand takes their place. */
export const PROCESSES: Record<ProcessPreset, ProcessInfo> = {
  SLS_MJF: { name: 'SLS / MJF', label: 'SLS or MJF nylon', material: 'nylon', gPerCm3: 1.01 },
  SLA_DLP: { name: 'SLA / DLP', label: 'SLA or DLP resin', material: 'resin', gPerCm3: 1.15 },
  FDM: { name: 'FDM', label: 'FDM filament', material: 'PLA', gPerCm3: 1.24 },
};

export interface PartMaterial {
  gPerCm3: number;
  /** Named only while the density is the typical one for the process. */
  material: string | null;
}

export function partMaterial(params: Pick<LatticeParams, 'processPreset' | 'materialDensityGPerCm3'>): PartMaterial {
  if (params.materialDensityGPerCm3 > 0) return { gPerCm3: params.materialDensityGPerCm3, material: null };
  const { material, gPerCm3 } = PROCESSES[params.processPreset];
  return { gPerCm3, material };
}

export interface Quantity {
  value: string;
  unit: string;
}

/** Three figures at every size: 0.42 g, 47.2 g, 318 g, 1.24 kg. */
export function massQuantity(grams: number): Quantity {
  const [amount, unit] = grams >= 999.5 ? [grams / 1000, 'kg'] : [grams, 'g'];
  const digits = amount >= 99.95 ? 0 : amount >= 9.995 ? 1 : 2;
  return { value: amount.toFixed(digits), unit };
}

export function partMass(
  volumeMm3: number,
  params: Pick<LatticeParams, 'processPreset' | 'materialDensityGPerCm3'>,
): Quantity {
  return massQuantity(massGrams(volumeMm3, partMaterial(params).gPerCm3));
}

export function quantityText({ value, unit }: Quantity): string {
  return `${value} ${unit}`;
}
