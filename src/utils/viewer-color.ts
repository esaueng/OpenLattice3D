export const DEFAULT_VIEWER_BACKGROUND = '#dfe4e8';
/** Stands in for the default in the dark theme; never saved, so projects look right in either. */
export const DARK_VIEWER_BACKGROUND = '#20262e';
/** The default until the light stage; saved state and projects from then carry it without anyone having chosen it. */
export const FORMER_DEFAULT_BACKGROUND = '#000000';

const VIEWER_BACKGROUND_PATTERN = /^#[0-9a-fA-F]{6}$/;

export function parseViewerBackground(value: unknown): string | undefined {
  return typeof value === 'string' && VIEWER_BACKGROUND_PATTERN.test(value)
    ? value.toLowerCase()
    : undefined;
}

export function normalizeViewerBackground(value: unknown): string {
  return parseViewerBackground(value) ?? DEFAULT_VIEWER_BACKGROUND;
}

/** A chosen backdrop holds in both themes; the default follows the theme. */
export function stageBackground(chosen: string, theme: 'light' | 'dark'): string {
  return theme === 'dark' && chosen === DEFAULT_VIEWER_BACKGROUND ? DARK_VIEWER_BACKGROUND : chosen;
}

/** Whether text on this colour should be light (WCAG relative luminance, equal contrast with black and white). */
export function isDarkColor(color: string): boolean {
  const channel = (offset: number) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) < 0.179;
}
