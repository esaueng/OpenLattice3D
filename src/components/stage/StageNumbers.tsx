// What the lattice on the stage comes to: weight, fill, thinnest wall, sealed voids.
import { useMemo, type ReactNode } from 'react';
import { meshVolumeMm3 } from '../../geometry/mesh-stats';
import { thinnestSetFeatureMm } from '../../hooks/draft-plan';
import { useSolidVolume } from '../../hooks/useSolidVolume';
import { useStageMesh, type StageMesh } from '../../hooks/useStageMesh';
import { useStore } from '../../store/useStore';
import type { LatticeParams } from '../../types/project';
import { partMass, partMaterial, quantityText, type Quantity } from '../../utils/material';
import { relativeDensity } from '../../utils/part-statistics';
import { escapeHolesAction } from '../../utils/result-guidance';
import { ActionButton } from '../panel/ChecksSection';

interface Measured {
  volumeMm3: number | null;
  /** Rounded from a coarse mesh. */
  approximate: boolean;
  thinnest: { mm: number; measured: boolean } | null;
  /** Null until counted. */
  voids: number | null;
}

function measure(shown: StageMesh, params: LatticeParams): Measured | null {
  if (shown.kind === 'solid') return null;
  if (shown.kind === 'draft') {
    const { volumeMm3, topology } = shown.draft;
    return { volumeMm3, approximate: true, thinnest: { mm: thinnestSetFeatureMm(params), measured: false }, voids: topology?.voids ?? null };
  }
  const { mesh, validation } = shown;
  const thickness = validation?.minThickness;
  return {
    // The volume of an open mesh means nothing.
    volumeMm3: validation && !validation.manifold.passed ? null : meshVolumeMm3(mesh),
    approximate: false,
    thinnest: thickness && thickness.sampled > 0 ? { mm: thickness.absoluteMin ?? thickness.minMeasured, measured: true } : null,
    voids: validation ? validation.disconnected.voidCount ?? 0 : null,
  };
}

export function StageNumbers() {
  const { shown } = useStageMesh();
  const formParams = useStore((s) => s.params);
  const resultParams = useStore((s) => s.resultSnapshot?.params);
  const pinnedParams = useStore((s) => s.pinnedRun?.snapshot?.params);
  const solidVolume = useSolidVolume();
  const run = shown?.kind === 'result' ? (shown.pinned ? pinnedParams : resultParams) : undefined;
  // The weight follows the material chosen now; everything else belongs to the mesh.
  const params = run ?? formParams;
  const measured = useMemo(() => (shown ? measure(shown, params) : null), [params, shown]);
  if (!shown) return null;

  const solid = solidVolume === null ? null : partMass(solidVolume, formParams);
  const { material } = partMaterial(formParams);
  const inMaterial = material ? ` in ${material}` : '';
  if (!measured) {
    return solid && (
      <div className="numbers" role="group" aria-label="Part in numbers">
        <Number big quantity={solid}>solid{inMaterial}</Number>
      </div>
    );
  }

  const { volumeMm3, approximate, thinnest, voids } = measured;
  const fraction = volumeMm3 === null ? null : relativeDensity(volumeMm3, solidVolume);
  const needs = params.minFeatureSize;
  const holes = voids ? escapeHolesAction(params) : undefined;
  return (
    <div className="numbers" role="group" aria-label="Lattice in numbers">
      <Number big approximate={approximate} quantity={volumeMm3 === null ? null : partMass(volumeMm3, formParams)}>
        {volumeMm3 === null ? 'The surface is open, so it has no weight'
          : solid ? `down from ${quantityText(solid)} solid${inMaterial}` : inMaterial.trim() || 'at the density you set'}
      </Number>
      <Number quantity={fraction === null ? null : { value: String(Math.round(fraction * 100)), unit: '%' }}>filled</Number>
      <Number
        quantity={thinnest && { value: thinnest.mm.toFixed(thinnest.measured ? 2 : 1), unit: 'mm' }}
        warn={thinnest !== null && thinnest.mm < needs}
      >
        {thinnest && !thinnest.measured ? 'thinnest as set' : 'thinnest'}, needs {needs}
      </Number>
      <Number quantity={voids === null ? null : { value: voids.toLocaleString(), unit: '' }} warn={Boolean(voids)}>
        sealed {voids === 1 ? 'void' : 'voids'}{holes && <>. <ActionButton action={holes} /></>}
      </Number>
    </div>
  );
}

function Number({ quantity, big = false, approximate = false, warn = false, children }: {
  /** Null while it is not known. */
  quantity: Quantity | null;
  big?: boolean;
  approximate?: boolean;
  warn?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`number${big ? ' is-big' : ''}${warn ? ' is-warn' : ''}`}>
      <strong>
        {quantity && approximate && <span className="number-about" title="From a draft">≈</span>}
        {quantity ? quantity.value : '–'}
        {quantity?.unit && <span className="number-unit">{quantity.unit}</span>}
      </strong>
      <p>{children}</p>
    </div>
  );
}
