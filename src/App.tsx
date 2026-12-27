import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { countWorkspaceSession, trackUsage } from './analytics';
import { ModelIntakeLayer } from './components/ModelIntakeLayer';
import { Panel } from './components/panel/Panel';
import { AppMenu } from './components/stage/AppMenu';
import { RunLog } from './components/stage/RunLog';
import { StageNumbers } from './components/stage/StageNumbers';
import { StageStatus } from './components/stage/StageStatus';
import { StageTools } from './components/stage/StageTools';
import { StartScreen } from './components/stage/StartScreen';
import { ViewList } from './components/stage/ViewList';
import { CompareGrid } from './components/viewer/CompareGrid';
import { Stage3D } from './components/viewer/Stage3D';
import { ViewportErrorBoundary } from './components/ViewportErrorBoundary';
import { GenerationEngine } from './hooks/generation-engine';
import { createGenerationWorker, useLatticeGeneration } from './hooks/useLatticeGeneration';
import { useLiveDraft } from './hooks/useLiveDraft';
import { useStageBackground } from './hooks/useStageBackground';
import { useWorkspaceHotkeys } from './hooks/useWorkspaceHotkeys';
import { useStore } from './store/useStore';
import { useTheme } from './store/useTheme';
import { formatDimensions, modelExtents } from './utils/model-summary';
import { registerNotificationServiceWorker } from './utils/notifications';
import { DEFAULT_VIEWER_BACKGROUND, isDarkColor, stageBackground } from './utils/viewer-color';
import './App.css';

function App() {
  const hydrated = useStore((state) => state.persistenceHydrated);
  // Saved preferences decide what the first screen shows, so wait for them.
  return hydrated ? <Workspace /> : <main className="workspace" aria-busy="true" data-boot-state="restoring" />;
}

function Workspace() {
  // Full runs, live drafts and the comparison share one worker.
  const [engine] = useState(() => new GenerationEngine(createGenerationWorker));
  const controls = useLatticeGeneration(engine);
  useLiveDraft(engine);
  useWorkspaceHotkeys(controls);

  const hasPart = useStore((s) => s.originalMesh !== null || s.sphereMode);
  const comparing = useStore((s) => s.comparing);
  const generating = useStore((s) => s.generating);
  // A backdrop chosen for a part is not for the start screen.
  const theme = useTheme((s) => s.theme);
  const behindPart = useStageBackground();
  const background = hasPart ? behindPart : stageBackground(DEFAULT_VIEWER_BACKGROUND, theme);
  const [showLog, setShowLog] = useState(false);

  const counted = useRef(false);
  useEffect(() => {
    if (counted.current) return;
    counted.current = true;
    countWorkspaceSession();
    trackUsage('workspace_opened');
    void registerNotificationServiceWorker();
  }, []);

  const stage = `stage${isDarkColor(background) ? ' is-dark' : ''}${comparing ? ' is-comparing' : ''}`;
  return (
    <>
      {hasPart && <a className="skip-link" href="#panel">Skip to settings</a>}
      <ModelIntakeLayer />
      <main className={`workspace${hasPart ? '' : ' is-empty'}`}>
        <section
          className={stage}
          aria-label="Stage"
          aria-busy={generating || undefined}
          style={{ '--backdrop': background } as CSSProperties}
        >
          <header className="stage-head">
            <AppMenu onShowLog={() => setShowLog(true)} />
            {hasPart && <PartTitle />}
            <StageTools hasPart={hasPart} />
          </header>
          {hasPart ? (
            <>
              <ViewportErrorBoundary>
                {comparing ? <CompareGrid engine={engine} /> : <Stage3D />}
              </ViewportErrorBoundary>
              <div className="stage-side">
                <ViewList />
                {!comparing && <StageStatus />}
              </div>
              {!comparing && <StageNumbers />}
            </>
          ) : <StartScreen />}
          {showLog && <RunLog onClose={() => setShowLog(false)} />}
        </section>
        {hasPart && <div id="panel" className="panel-slot" tabIndex={-1}><Panel controls={controls} /></div>}
      </main>
    </>
  );
}

function PartTitle() {
  const name = useStore((s) => s.meshFileName);
  const meshInfo = useStore((s) => s.meshInfo);
  const sampleShape = useStore((s) => s.sampleShape);
  const sphereRadius = useStore((s) => s.sphereRadius);
  const extents = modelExtents(meshInfo, sampleShape, sphereRadius);
  return (
    <div className="part-title">
      <h1 title={name}>{name || 'Untitled part'}</h1>
      {extents && <p>{formatDimensions(extents.size)}</p>}
    </div>
  );
}

export default App;
