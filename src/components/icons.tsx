// Stroke icons drawn on a 24px grid (Lucide geometry), inlined so the app needs no icon dependency.
import type { ReactNode, SVGProps } from 'react';

type IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & { size?: number };

function Icon({ size = 16, strokeWidth = 2, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export const CheckIcon = (p: IconProps) => <Icon {...p}><path d="M20 6 9 17l-5-5" /></Icon>;
export const AlertIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </Icon>
);
export const ChevronDownIcon = (p: IconProps) => <Icon {...p}><path d="m6 9 6 6 6-6" /></Icon>;
export const XIcon = (p: IconProps) => <Icon {...p}><path d="M18 6 6 18" /><path d="m6 6 12 12" /></Icon>;
export const ChevronRightIcon = (p: IconProps) => <Icon {...p}><path d="m9 6 6 6-6 6" /></Icon>;
export const InfoIcon = (p: IconProps) => <Icon {...p}><circle cx="12" cy="12" r="9.5" /><path d="M12 16.5V11" /><path d="M12 7.5h.01" /></Icon>;
export const UndoIcon = (p: IconProps) => <Icon {...p}><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></Icon>;
export const RedoIcon = (p: IconProps) => <Icon {...p}><path d="m15 14 5-5-5-5" /><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" /></Icon>;
export const FrameIcon = (p: IconProps) => (
  <Icon {...p}><path d="M3 8V5a2 2 0 0 1 2-2h3" /><path d="M16 3h3a2 2 0 0 1 2 2v3" /><path d="M21 16v3a2 2 0 0 1-2 2h-3" /><path d="M8 21H5a2 2 0 0 1-2-2v-3" /><circle cx="12" cy="12" r="2.5" /></Icon>
);
export const SunIcon = (p: IconProps) => (
  <Icon {...p}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></Icon>
);
export const MoonIcon = (p: IconProps) => <Icon {...p}><path d="M20.5 14A8.5 8.5 0 1 1 10 3.5a6.6 6.6 0 0 0 10.5 10.5" /></Icon>;

// The views of the part: half gone, whole, see-through, and all lattices at once.
export const CutViewIcon = (p: IconProps) => (
  <Icon {...p}><path d="M12 3 4 7.5v9L12 21z" fill="currentColor" /><path d="m12 3 8 4.5v9L12 21" strokeDasharray="2.5 3" /></Icon>
);
export const WholeViewIcon = (p: IconProps) => <Icon {...p}><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z" /><path d="m4 7.5 8 4.5 8-4.5M12 12v9" /></Icon>;
export const XrayViewIcon = (p: IconProps) => (
  <Icon {...p}><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z" /><path d="m4 16.5 8-4.5 8 4.5M12 12V3" strokeDasharray="2.5 3" /></Icon>
);
export const CompareViewIcon = (p: IconProps) => (
  <Icon {...p}><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.5" /></Icon>
);

// The three skins, as a cut through the part.
const LATTICE_HATCH = 'm7.5 12 4.5-4.5M7.5 16.5l9-9M12 16.5l4.5-4.5';
export const SolidSkinIcon = (p: IconProps) => (
  <Icon {...p}><rect x="3.5" y="3.5" width="17" height="17" rx="3" strokeWidth="2.6" /><path d={LATTICE_HATCH} strokeWidth="1.4" /></Icon>
);
export const OpenSkinIcon = (p: IconProps) => (
  <Icon {...p}><path d="m4 9 5-5M4 14.5 14.5 4M4 20 20 4M9.5 20 20 9.5M15 20l5-5" strokeWidth="1.5" /></Icon>
);
export const BandSkinIcon = (p: IconProps) => (
  <Icon {...p}><rect x="3.5" y="3.5" width="17" height="17" rx="3" strokeWidth="1.5" /><rect x="8.5" y="8.5" width="7" height="7" rx="1.5" strokeWidth="1.5" /><path d="m4 8 4-4M4 13l4.5-4.5M8.5 8.5 13 4M16 4l4 4M20 11l-4.5 4.5M15.5 15.5 11 20M4 16l4 4M20 16l-4 4" strokeWidth="1.2" /></Icon>
);

/** A lattice cell seen corner on: its edges and the struts to its centre. The favicon is the same drawing. */
export function LogoMark({ size = 26 }: { size?: number }) {
  return (
    <svg className="logo-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="8" fill="#2f49d1" />
      <g fill="none" stroke="#fff" strokeLinecap="round" strokeLinejoin="round">
        <path d="M16 16V6.5M16 16l8.2 4.75M16 16l-8.2 4.75" strokeWidth="1.3" strokeOpacity="0.55" />
        <path d="m16 6.5 8.2 4.75v9.5L16 25.5l-8.2-4.75v-9.5z" strokeWidth="1.9" />
        <path d="m7.8 11.25 8.2 4.75 8.2-4.75M16 16v9.5" strokeWidth="1.9" />
      </g>
      <circle cx="16" cy="16" r="2.9" fill="#fff" />
    </svg>
  );
}

export const UploadIcon = (p: IconProps) => (
  <Icon {...p}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5" /><path d="M12 3v12" /></Icon>
);
