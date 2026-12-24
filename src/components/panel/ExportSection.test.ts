import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { generateCubeMesh } from '../../geometry/mesh-analysis';
import { buildGenerationSnapshot } from '../../store/generation-snapshot';
import { selectGenerationInputs } from '../../store/useResultStaleness';
import { useStore } from '../../store/useStore';
import { download3MF, downloadOBJ, downloadProjectJSON, downloadSTL } from '../../utils/export';
import { trackExportLatency, trackFailure, trackFeature, trackProjectSize, trackUsage } from '../../analytics';
import { useResultExport } from '../../hooks/useResultExport';
import type { ValidationResult } from '../../types/project';
import { ExportButtons, ExportSection } from './ExportSection';

vi.mock('../../analytics', () => ({
  trackUsage: vi.fn(), trackDiagnostic: vi.fn(), trackFailure: vi.fn(), trackFailureCause: vi.fn(),
  trackFeature: vi.fn(), trackLatticeCells: vi.fn(), trackExportLatency: vi.fn(), trackProjectSize: vi.fn(),
  watchContextLoss: vi.fn(),
}));

const captured = vi.hoisted(() => ({
  buttons: [] as { children?: unknown; 'aria-label'?: string; disabled?: boolean; onClick?: () => void }[],
  busyFormat: null as '3MF' | 'STL' | 'OBJ' | null,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useState: (initial: unknown) => actual.useState(initial === null ? captured.busyFormat : initial) };
});

// Retain real rendering while exposing the buttons' event handlers for the
// same click paths used in Chrome, without adding a DOM test dependency.
vi.mock('react/jsx-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react/jsx-runtime')>();
  const wrap = (original: typeof actual.jsx) => (type: Parameters<typeof actual.jsx>[0], props: Parameters<typeof actual.jsx>[1], key?: string) => {
    if (type === 'button') captured.buttons.push(props as (typeof captured.buttons)[number]);
    return original(type, props, key);
  };
  return { ...actual, jsx: wrap(actual.jsx), jsxs: wrap(actual.jsxs) };
});

vi.mock('react/jsx-dev-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react/jsx-dev-runtime')>();
  return { ...actual, jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
    if (args[0] === 'button') captured.buttons.push(args[1] as (typeof captured.buttons)[number]);
    return actual.jsxDEV(...args);
  } };
});

vi.mock('../../store/useStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/useStore')>();
  return {
    ...actual,
    useStore: Object.assign(
      (selector: (state: ReturnType<typeof actual.useStore.getState>) => unknown) => selector(actual.useStore.getState()),
      actual.useStore,
    ),
  };
});

vi.mock('../../utils/export', () => ({
  download3MF: vi.fn(), downloadSTL: vi.fn(), downloadOBJ: vi.fn(), downloadProjectJSON: vi.fn(),
}));

/** The panel's Files section, with the mesh formats in it, as while a result is out of date. */
function Files() {
  return createElement(ExportSection, { exporter: useResultExport(), inFooter: false });
}

const button = (label: string) => captured.buttons.find((entry) => (entry['aria-label'] ?? entry.children) === label)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  captured.buttons = [];
  captured.busyFormat = null;
  useStore.getState().resetProject();
  useStore.getState().setSampleShape('cube');
  useStore.setState({ generationSeed: 11 });
  const snapshot = buildGenerationSnapshot(selectGenerationInputs(useStore.getState()));
  useStore.getState().setResultMesh(generateCubeMesh(10), snapshot);
});

afterEach(() => vi.useRealTimers());

describe('mesh export provenance', () => {
  it.each(['3MF', 'STL', 'OBJ'] as const)('exports the completed run settings for %s after edits', async (format) => {
    const original = useStore.getState().resultSnapshot!;
    useStore.setState({
      params: { ...useStore.getState().params, cellSize: 12, latticeType: 'bcc', toleranceMm: 0.01 },
      generationSeed: 22,
      generating: true,
    });
    renderToStaticMarkup(createElement(Files));
    button(`Export previous ${format}`).onClick!();
    await vi.runAllTimersAsync();
    const exporter = { '3MF': download3MF, STL: downloadSTL, OBJ: downloadOBJ }[format];
    const call = vi.mocked(exporter).mock.calls[0];
    expect(call[0]).toBe(useStore.getState().resultMesh);
    expect(call.at(-1)).toMatchObject({ generationSeed: original.generationSeed, maxError: original.params.toleranceMm });
    if (format === 'OBJ') expect(call[1]).toMatchObject({ params: original.params });
  });
});

describe('export progress', () => {
  it.each(['3MF', 'STL', 'OBJ'] as const)('shows progress only on the selected %s button', (format) => {
    captured.busyFormat = format;
    renderToStaticMarkup(createElement(Files));
    const formats = ['3MF', 'STL', 'OBJ'];
    expect(captured.buttons.filter((entry) => entry['aria-label']).map((entry) => entry.children))
      .toEqual(formats.map((entry) => entry === format ? 'Saving…' : entry === '3MF' ? 'Export 3MF' : entry));
    expect(captured.buttons.every((entry) => entry.disabled)).toBe(true);
  });
});


describe('export analytics wiring', () => {
  it('counts successful exports and coarse durations without provenance', async () => {
    renderToStaticMarkup(createElement(Files));
    button('Export 3MF').onClick!();
    await vi.runAllTimersAsync();
    expect(trackUsage).toHaveBeenCalledWith('export_completed');
    expect(trackUsage).toHaveBeenCalledWith('operation_latency', expect.any(Number));
    expect(vi.mocked(trackUsage).mock.calls.every((call) => call.length <= 2)).toBe(true);
  });
  it('counts an export failure without sending the error text', async () => {
    vi.mocked(download3MF).mockImplementationOnce(() => { throw new Error('private-filename.3mf'); });
    renderToStaticMarkup(createElement(Files));
    button('Export 3MF').onClick!();
    await vi.runAllTimersAsync();
    expect(trackUsage).toHaveBeenCalledExactlyOnceWith('export_failed');
  });
  it('counts project saves through the same privacy gate', () => {
    renderToStaticMarkup(createElement(Files));
    button('Save').onClick!();
    expect(trackUsage).toHaveBeenCalledWith('export_completed');
  });
  it('records export time and the export category on a mesh export', async () => {
    renderToStaticMarkup(createElement(Files));
    button('Export 3MF').onClick!();
    await vi.runAllTimersAsync();
    expect(trackExportLatency).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
    expect(trackFeature).toHaveBeenCalledExactlyOnceWith('export');
    expect(trackFailure).not.toHaveBeenCalled();
  });
  it('records the saved project size as bytes for local bucketing only', () => {
    vi.mocked(downloadProjectJSON).mockReturnValueOnce(2_000_000);
    renderToStaticMarkup(createElement(Files));
    button('Save').onClick!();
    expect(trackProjectSize).toHaveBeenCalledExactlyOnceWith(2_000_000);
    expect(trackFeature).toHaveBeenCalledExactlyOnceWith('export');
  });
  it('records error_export with the error for local cause classification', async () => {
    const error = new RangeError('Array buffer allocation failed');
    vi.mocked(download3MF).mockImplementationOnce(() => { throw error; });
    renderToStaticMarkup(createElement(Files));
    button('Export 3MF').onClick!();
    await vi.runAllTimersAsync();
    expect(trackFailure).toHaveBeenCalledExactlyOnceWith('error_export', error);
    expect(trackExportLatency).not.toHaveBeenCalled();
  });
  it('records a failed project save as error_export', () => {
    vi.mocked(downloadProjectJSON).mockImplementationOnce(() => { throw new Error('private'); });
    renderToStaticMarkup(createElement(Files));
    button('Save').onClick!();
    expect(trackFailure).toHaveBeenCalledExactlyOnceWith('error_export', expect.any(Error));
    expect(trackProjectSize).not.toHaveBeenCalled();
  });
});

describe('footer export', () => {
  function Footer() {
    return createElement(ExportButtons, { exporter: useResultExport(), accent: true });
  }

  it('leads with 3MF, which carries its unit', async () => {
    const html = renderToStaticMarkup(createElement(Footer));
    expect(html).toContain('Export 3MF');
    expect(html).toContain('class="primary"');
    button('Export 3MF').onClick!();
    await vi.runAllTimersAsync();
    expect(download3MF).toHaveBeenCalledTimes(1);
    expect(vi.mocked(download3MF).mock.calls[0][1]).toMatch(/-lattice\.3mf$/);
    expect(trackFeature).toHaveBeenCalledExactlyOnceWith('export');
  });

  it('carries the word "anyway" on every format when checks failed', () => {
    const failing: ValidationResult = {
      passed: false,
      outerDeviation: { passed: true, maxDeviation: 0.01, tolerance: 0.2, sampled: 100 },
      minThickness: { passed: true, minMeasured: 1, required: 0.8, absoluteMin: 1, sampled: 100 },
      manifold: { passed: true, details: 'ok' },
      disconnected: { passed: false, fragmentCount: 468 },
      warnings: [],
    };
    useStore.setState({ validation: failing });
    const html = renderToStaticMarkup(createElement(Footer));
    expect(html).toContain('Export 3MF anyway');
    expect(html).toContain('primary is-caution');
    expect(captured.buttons.map((entry) => entry['aria-label']))
      .toEqual(['Export 3MF anyway', 'Export STL anyway', 'Export OBJ anyway']);
  });
});
