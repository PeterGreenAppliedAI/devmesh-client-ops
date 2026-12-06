/**
 * The frame's inline icon vocabulary: the drawn DevMesh mark and one fixed set
 * of named geometries taken from the approved reference. Every glyph is trusted
 * markup authored here, never a value read from a record, so a stored name can
 * only ever appear as escaped text beside it.
 *
 * Each icon is decorative: it carries `aria-hidden="true"` and
 * `focusable="false"` so assistive technology skips it and the keyboard never
 * lands on it, and it inherits `currentColor`, so one geometry takes the ink of
 * whichever surface paints it. Every link and disclosure that carries an icon
 * also carries visible text, which is what names the control.
 */

/** The named geometries the frame draws. */
export type IconName =
  | "home"
  | "search"
  | "calendar"
  | "clients"
  | "tasks"
  | "items"
  | "meeting"
  | "board"
  | "archive"
  | "plus"
  | "down"
  | "menu"
  | "right"
  | "grid"
  | "alert"
  | "pause"
  | "activity";

/** The fixed geometry table: one trusted path set per icon name. */
const GEOMETRY: Readonly<Record<IconName, string>> = {
  home: '<path d="m3 10 9-7 9 7v10H15v-7H9v7H3z"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  calendar:
    '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-14 4h3"/>',
  clients: '<path d="M3 21h18M5 21V5l10-2v18m0-14h4v14M8 8h2m-2 4h2m-2 4h2"/>',
  tasks: '<rect x="3" y="3" width="18" height="18" rx="4"/><path d="m7.5 12 3 3 6-7"/>',
  items: '<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
  meeting: '<rect x="3" y="6" width="13" height="12" rx="3"/><path d="m16 10 5-3v10l-5-3"/>',
  board: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16m6-16v16"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v11h14V9m-10 4h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  down: '<path d="m7 10 5 5 5-5"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  alert: '<path d="M10.3 4.8a2 2 0 0 1 3.4 0L21 17.3a2 2 0 0 1-1.7 3H4.7a2 2 0 0 1-1.7-3Z"/><path d="M12 9v4m0 3h.01"/>',
  pause: '<circle cx="12" cy="12" r="9"/><path d="M9.5 8.5v7m5-7v7"/>',
  activity: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
};

/**
 * One decorative icon: a 24-unit view box drawn in the current ink, hidden
 * from assistive technology and from the tab order. The `ico` class carries the
 * shared stroke treatment from the stylesheet.
 */
export function icon(name: IconName): string {
  return `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${GEOMETRY[name]}</svg>`;
}

/**
 * The drawn DevMesh mark: the reference's indigo tile carrying one white and
 * one pale-blue chevron. Its two fills are the reference's own artwork, not
 * themed ink, so the mark reads the same on the navy rail and the white bar.
 * It is decorative: the wordmark beside it is the link's name.
 */
export function devMeshMark(): string {
  return [
    '<svg class="mark" viewBox="0 0 40 40" aria-hidden="true" focusable="false">',
    '<rect width="40" height="40" rx="11" fill="#526cf0"/>',
    '<path d="m7 25 9-16 5 8-9 16z" fill="#fff"/>',
    '<path d="m18 25 9-16 5 8-9 16z" fill="#b9d5ff"/>',
    "</svg>",
  ].join("");
}
