import type { LatticeGenerationControls } from '../../hooks/useLatticeGeneration';
import { useResultExport } from '../../hooks/useResultExport';
import { useStore } from '../../store/useStore';
import { ChecksSection } from './ChecksSection';
import { ExportSection } from './ExportSection';
import { LatticeSection } from './LatticeSection';
import { PanelFooter } from './PanelFooter';
import { ImportNotice, MeshCondition, PartSection } from './PartSection';
import { PinnedRunSection } from './PinnedRunSection';
import { PrintSection } from './PrintSection';
import { SkinSection } from './SkinSection';

/** Everything that shapes the lattice, in one scroll, over the one next action. */
export function Panel({ controls }: { controls: LatticeGenerationControls }) {
  const exporter = useResultExport();
  const comparing = useStore((s) => s.comparing);
  return (
    <section className="panel" aria-label="Lattice settings">
      <div className="panel-scroll">
        <ImportNotice />
        <MeshCondition />
        <LatticeSection />
        <SkinSection />
        <PrintSection />
        {!comparing && (
          <>
            <ChecksSection />
            <PinnedRunSection />
            <ExportSection exporter={exporter} inFooter={!exporter.staleness.stale && !exporter.generating} />
          </>
        )}
        <PartSection />
      </div>
      <PanelFooter controls={controls} exporter={exporter} />
    </section>
  );
}
