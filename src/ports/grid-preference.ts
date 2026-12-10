// The portal's multi-host grid (several sessions watched side by
// side) remembers which sessions were in the grid so the layout is
// restored on the next visit.
export interface GridPreference {
  /** Session ids last placed in the grid, in cell order. */
  read(): string[];
  write(sessionIds: string[]): void;
}
