import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'openlattice3d.theme';

let stored: Map<string, string>;
let systemDark: boolean;
let systemChanged: () => void;
const dataset: Record<string, string> = {};

beforeEach(() => {
  vi.resetModules();
  stored = new Map();
  systemDark = false;
  systemChanged = () => {};
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  vi.stubGlobal('window', {
    localStorage,
    matchMedia: () => ({
      get matches() { return systemDark; },
      addEventListener: (_: string, listener: () => void) => { systemChanged = listener; },
    }),
  });
  vi.stubGlobal('document', { documentElement: { dataset } });
});

afterEach(() => vi.unstubAllGlobals());

describe('theme', () => {
  it('follows the system until another one is picked, then keeps the choice', async () => {
    const { startTheme, toggleTheme, useTheme } = await import('./useTheme');
    startTheme();
    expect(dataset.theme).toBe('light');
    systemDark = true;
    systemChanged();
    expect(dataset.theme).toBe('dark');

    toggleTheme();
    expect([dataset.theme, stored.get(KEY)]).toEqual(['light', 'light']);
    systemChanged();
    expect(useTheme.getState().theme).toBe('light');

    // Back to what the system shows: follow it again.
    toggleTheme();
    expect([dataset.theme, stored.has(KEY)]).toEqual(['dark', false]);
  });

  it('starts from the saved choice and ignores anything else in its place', async () => {
    stored.set(KEY, 'dark');
    expect((await import('./useTheme')).useTheme.getState().theme).toBe('dark');
    vi.resetModules();
    stored.set(KEY, 'url(x)');
    expect((await import('./useTheme')).useTheme.getState().theme).toBe('light');
  });

  it('works for the page when storage is denied', async () => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('denied'); } });
    const { toggleTheme, useTheme } = await import('./useTheme');
    toggleTheme();
    expect(useTheme.getState().theme).toBe('dark');
  });
});
