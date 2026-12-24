// The twelve lattices as the interface names them, in the order it shows them.
import type { LatticeType } from '../types/project';

const pictures = import.meta.glob<string>('../assets/lattices/*.webp', { eager: true, query: '?url', import: 'default' });

export interface LatticeEntry {
  id: LatticeType;
  name: string;
  /** One line under the pictures: what it is good for. */
  description: string;
}

export const LATTICES: readonly LatticeEntry[] = [
  { id: 'gyroid', name: 'Gyroid', description: 'Nearly even strength in every direction, and self-supporting.' },
  { id: 'schwarzP', name: 'Schwarz P', description: 'Round pores on a cubic grid. The large openings drain easily.' },
  { id: 'schwarzD', name: 'Schwarz D', description: 'Dense, interwoven walls. Stiff, with a lot of surface area.' },
  { id: 'neovius', name: 'Neovius', description: 'Thick nodes and small pores. Stiff, but slow to drain.' },
  { id: 'iwp', name: 'IWP', description: 'Large and small cavities side by side. Good at absorbing energy.' },
  { id: 'bcc', name: 'BCC', description: 'Diagonal struts. Light and springy, for cushioning.' },
  { id: 'octet', name: 'Octet', description: 'A truss, and the stiffest strut lattice for its weight.' },
  { id: 'diamond', name: 'Diamond', description: 'Struts joined like a diamond crystal. Open and self-supporting.' },
  { id: 'voronoi', name: 'Voronoi', description: 'Random foam. The cells are closed, so each can trap powder or resin.' },
  { id: 'spinodal', name: 'Spinodal', description: 'A smooth random sheet. Open, with no repeating cell.' },
  { id: 'hexagon', name: 'Hexagon', description: 'Honeycomb holes through a band under the surface, hollow inside.' },
  { id: 'triangle', name: 'Triangle', description: 'Triangular holes through a band under the surface, hollow inside.' },
];

export function latticeName(type: LatticeType): string {
  return LATTICES.find((entry) => entry.id === type)?.name ?? type;
}

export function latticePicture(type: LatticeType, active = false): string {
  return pictures[`../assets/lattices/${type}${active ? '-active' : ''}.webp`];
}
