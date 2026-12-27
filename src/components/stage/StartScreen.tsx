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
        <p>Runs on this device. Your model is never uploaded.</p>
        <ImportNotice />
        <div className="start-actions">
          <button type="button" className="primary" onClick={intake.pickModel}>Open a part</button>
          <button type="button" className="button" onClick={intake.pickProject}>Open a project</button>
        </div>
        <p className="start-formats">STEP, STL, 3MF or OBJ. Or drop a file here.</p>
        <div className="start-samples">
          <h2>Or try a sample</h2>
          <SampleParts />
        </div>
        <p className="start-formats">
          App opens are counted, not people.{' '}
          <a href="https://github.com/esaueng/OpenLattice3D/blob/main/docs/glimpse.md#app-opens" target="_blank" rel="noreferrer">What is counted</a>
        </p>
      </div>
      <img className="start-picture" src={startPart} width={1200} height={1107} alt="" />
    </div>
  );
}
