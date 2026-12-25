import startPart from '../../assets/start-part.webp';
import { useModelImport } from '../../hooks/useModelImport';
import { ImportNotice } from '../panel/PartSection';
import { SampleParts } from './SampleParts';

/** Before there is a part: bring one, or take a sample. */
export function StartScreen() {
  const intake = useModelImport();
  return (
    <div className="start">
      {intake.fileInputs}
      <div className="start-text">
        <h1>Fill a part with a printable lattice</h1>
        <p>Cut it open, try twelve lattices on it and see what it weighs. Your model stays on this device.</p>
        <ImportNotice />
        <div className="start-actions">
          <button type="button" className="primary" onClick={intake.pickModel}>Open a part</button>
          <button type="button" className="button" onClick={() => intake.loadSample('sphere')}>Try a sample</button>
          <button type="button" className="button" onClick={intake.pickProject}>Open a project</button>
        </div>
        <p className="start-formats">STEP, STL, 3MF or OBJ. You can also drop a file here.</p>
        <SampleParts />
      </div>
      <img className="start-picture" src={startPart} width={1200} height={1107} alt="" />
    </div>
  );
}
