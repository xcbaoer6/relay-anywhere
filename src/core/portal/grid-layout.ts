// Multi-host grid layout: up to four sessions on one screen. Pure
// geometry — given how many cells are live and whether one is
// focused, produce the CSS grid template the portal renders. A
// focused cell takes the large area; the rest stay live in a strip
// beside it (their streams keep running, nothing reconnects).

export const MAX_GRID_CELLS = 4;

export interface GridLayout {
  columns: string;
  rows: string;
  templateAreas: string;
  /** Grid area name per cell index, in cell order. */
  areas: string[];
}

const NAMES = ['a', 'b', 'c', 'd'];

export function gridLayout(count: number, focusIndex: number | null): GridLayout {
  const cells = Math.max(0, Math.min(count, MAX_GRID_CELLS));
  const areas = NAMES.slice(0, Math.max(cells, 1));
  if (cells <= 1) {
    return { columns: '1fr', rows: '1fr', templateAreas: '"a"', areas };
  }
  if (focusIndex !== null && focusIndex >= 0 && focusIndex < cells) {
    const focus = NAMES[focusIndex]!;
    const rest = NAMES.slice(0, cells).filter((_, i) => i !== focusIndex);
    return {
      columns: '2fr 1fr',
      rows: `repeat(${rest.length}, 1fr)`,
      templateAreas: rest.map((name) => `"${focus} ${name}"`).join(' '),
      areas,
    };
  }
  if (cells === 2) {
    return { columns: '1fr 1fr', rows: '1fr', templateAreas: '"a b"', areas };
  }
  if (cells === 3) {
    return { columns: '1fr 1fr', rows: '1fr 1fr', templateAreas: '"a b" "a c"', areas };
  }
  return { columns: '1fr 1fr', rows: '1fr 1fr', templateAreas: '"a b" "c d"', areas };
}
