import { useStore } from '../store/useStore';
import { useTheme } from '../store/useTheme';
import { stageBackground } from '../utils/viewer-color';

/** The colour behind the part: the one someone chose, or the theme's own. */
export function useStageBackground(): string {
  const chosen = useStore((s) => s.viewerBackground);
  const theme = useTheme((s) => s.theme);
  return stageBackground(chosen, theme);
}
