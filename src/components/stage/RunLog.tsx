// What the workers reported, for when a run surprises.
import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { useStore, type LogEntry } from '../../store/useStore';
import { escapeControlCharacters } from '../../utils/text-safety';
import { ConfirmButton } from '../ConfirmButton';
import { XIcon } from '../icons';

function formatEntry(entry: LogEntry): string {
  const level = entry.level === 'error' ? 'ERR ' : entry.level === 'warn' ? 'WARN' : 'INFO';
  return `${new Date(entry.time).toLocaleTimeString([], { hour12: false })} ${level} ${escapeControlCharacters(entry.message)}`;
}

export function RunLog({ onClose }: { onClose: () => void }) {
  const logs = useStore((s) => s.logs);
  const clearLogs = useStore((s) => s.clearLogs);
  const panel = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLPreElement>(null);
  const followNewest = useRef(true);
  const lines = logs.map(formatEntry).join('\n');

  useEffect(() => {
    const before = document.activeElement;
    panel.current?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);

  // Follow new entries unless the reader scrolled back.
  useLayoutEffect(() => {
    if (view.current && followNewest.current) view.current.scrollTop = view.current.scrollHeight;
  }, [lines]);

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    onClose();
  };

  return (
    <div ref={panel} className="run-log" role="region" aria-label="Run log" tabIndex={-1} onKeyDown={handleKeyDown}>
      <header>
        <h2>Run log</h2>
        <button type="button" className="link-button" onClick={() => void navigator.clipboard?.writeText(lines)}>Copy</button>
        {logs.length > 0 && <ConfirmButton action="Clear" className="link-button" onConfirm={clearLogs} />}
        <button type="button" className="icon-button" aria-label="Close run log" onClick={onClose}><XIcon size={15} /></button>
      </header>
      <pre
        ref={view}
        tabIndex={0}
        aria-label="Entries"
        onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
          // scrollTop never quite reaches the end at fractional pixel ratios.
          followNewest.current = scrollHeight - scrollTop - clientHeight <= 24;
        }}
      >
        {lines || 'Nothing yet.'}
      </pre>
    </div>
  );
}
