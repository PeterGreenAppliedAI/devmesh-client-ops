/**
 * The frame's small, fixed vocabulary of drawn icons: the product mark and the
 * navigation glyphs the reference (`design/mockup-2026-12-05`) uses. The
 * geometry is trusted, authored once here, and inline: no file is fetched (the
 * content security policy carries `default-src 'none'`), and no name is carried
 * by a glyph. Every icon is decorative - it is hidden from assistive technology
 * and skipped by the keyboard - because each control that shows one names
 * itself with visible text beside it. Only rendering helpers are exported, so
 * nothing outside `src` builds markup from this module.
 */

/** The navigation glyphs the frame and its pages use. */
export type UiIconName =
  | "home"
  | "search"
  | "due"
  | "clients"
  | "tasks"
  | "items"
  | "meetings"
  | "kanban"
  | "archive"
  | "plus"
  | "down"
  | "right"
  | "grid"
  | "menu"
  | "edit"
  | "folder";

/** The drawn geometry of each glyph: stroked paths on a 24 px grid. */
const GEOMETRY: Readonly<Record<UiIconName, string>> = {
  home: '<path d="m3 10 9-7 9 7v10H15v-7H9v7H3z"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  due: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-14 4h3"/>',
  clients: '<path d="M3 21h18M5 21V5l10-2v18m0-14h4v14M8 8h2m-2 4h2m-2 4h2"/>',
  tasks: '<rect x="3" y="3" width="18" height="18" rx="4"/><path d="m7.5 12 3 3 6-7"/>',
  items: '<path d="m12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5"/>',
  meetings: '<rect x="3" y="6" width="13" height="12" rx="3"/><path d="m16 10 5-3v10l-5-3"/>',
  kanban: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16m6-16v16"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v11h14V9m-10 4h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  down: '<path d="m7 10 5 5 5-5"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  edit: '<path d="m4 16 11-11 4 4L8 20l-5 1zM13 7l4 4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
};

/**
 * One decorative glyph: an inline SVG that carries no name, is never a tab
 * stop, and inherits the current text colour from the shared stylesheet.
 */
export function icon(name: UiIconName): string {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${GEOMETRY[name]}</svg>`;
}

/**
 * The two-colour DevMesh mark from the reference: a rounded indigo tile with
 * two chevrons, drawn once and reused by the laptop rail and the phone bar.
 * It is decorative; the wordmark beside it carries the product name.
 */
export function brandMark(): string {
  return '<svg class="mark" viewBox="0 0 40 40" aria-hidden="true" focusable="false"><rect width="40" height="40" rx="11" fill="#526cf0"/><path d="m7 25 9-16 5 8-9 16z" fill="#fff"/><path d="m18 25 9-16 5 8-9 16z" fill="#b9d5ff"/></svg>';
}
