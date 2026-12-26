// Light or dark. Follows the system until someone picks the other one here.
// Kept out of the project state: it belongs to the browser, and has to be known before the first paint.
import { create } from 'zustand';

export type Theme = 'light' | 'dark';

const THEME_KEY = 'openlattice3d.theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

function systemTheme(): Theme {
  return typeof window !== 'undefined' && window.matchMedia?.(DARK_QUERY).matches ? 'dark' : 'light';
}

function savedTheme(): Theme | null {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    return saved === 'light' || saved === 'dark' ? saved : null;
  } catch {
    return null;
  }
}

function saveTheme(theme: Theme | null): void {
  try {
    if (theme) window.localStorage.setItem(THEME_KEY, theme);
    else window.localStorage.removeItem(THEME_KEY);
  } catch {
    // Without storage the choice lasts as long as the page.
  }
}

export const useTheme = create<{ theme: Theme }>(() => ({ theme: savedTheme() ?? systemTheme() }));

/** Picking what the system shows anyway goes back to following it. */
export function toggleTheme(): void {
  const theme: Theme = useTheme.getState().theme === 'dark' ? 'light' : 'dark';
  saveTheme(theme === systemTheme() ? null : theme);
  useTheme.setState({ theme });
}

/** Put the theme on the page and keep it there. Call once, before rendering. */
export function startTheme(): void {
  const apply = ({ theme }: { theme: Theme }) => { document.documentElement.dataset.theme = theme; };
  apply(useTheme.getState());
  useTheme.subscribe(apply);
  window.matchMedia?.(DARK_QUERY).addEventListener('change', () => {
    if (!savedTheme()) useTheme.setState({ theme: systemTheme() });
  });
}
