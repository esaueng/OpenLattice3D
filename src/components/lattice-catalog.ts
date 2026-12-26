// The twelve lattices as the interface names them, in the order it shows them.
import type { LatticeType } from '../types/project';

const pictures = import.meta.glob<string>('../assets/lattices/*.webp', { eager: true, query: '?url', import: 'default' });

export interface LatticeEntry {
  id: LatticeType;
  name: string;
  /** A few words under the pictures: what it is good for. Must fit one line of the panel. */
  description: string;
}

export const LATTICES: readonly LatticeEntry[] = [
  { id: 'gyroid', name: 'Gyroid', description: 'Even strength, self-supporting' },
  { id: 'schwarzP', name: 'Schwarz P', description: 'Large round pores, drains easily' },
  { id: 'schwarzD', name: 'Schwarz D', description: 'Dense and stiff, large surface area' },
  { id: 'neovius', name: 'Neovius', description: 'Stiff, small pores, slow to drain' },
  { id: 'iwp', name: 'IWP', description: 'Absorbs energy well' },
  { id: 'bcc', name: 'BCC', description: 'Light and springy, for cushioning' },
  { id: 'octet', name: 'Octet', description: 'Stiffest struts for their weight' },
  { id: 'diamond', name: 'Diamond', description: 'Open struts, self-supporting' },
  { id: 'voronoi', name: 'Voronoi', description: 'Random foam; closed cells trap powder' },
  { id: 'spinodal', name: 'Spinodal', description: 'Smooth random sheet, open' },
  { id: 'hexagon', name: 'Hexagon', description: 'Honeycomb holes, hollow inside' },
  { id: 'triangle', name: 'Triangle', description: 'Triangular holes, hollow inside' },
];

export function latticeName(type: LatticeType): string {
  return LATTICES.find((entry) => entry.id === type)?.name ?? type;
}

export function latticePicture(type: LatticeType, active = false): string {
  return pictures[`../assets/lattices/${type}${active ? '-active' : ''}.webp`];
}
