import type { TaskStatus } from "./model.ts";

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
  | "list"
  | "alert"
  | "pause"
  | "activity"
  | "arrow"
  | "back"
  | "clock"
  | "folder"
  | "flag"
  | "edit"
  | "more"
  | "scope"
  | "check"
  | "file"
  | "low"
  | "high"
  | "decision"
  | "open-folder"
  | "upload"
  | "close"
  | "memo"
  | "stopwatch"
  | "draft"
  | "paper"
  | "lock"
  | "play";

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
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h1m-1 6h1m-1 6h1"/>',
  alert: '<path d="M10.3 4.8a2 2 0 0 1 3.4 0L21 17.3a2 2 0 0 1-1.7 3H4.7a2 2 0 0 1-1.7-3Z"/><path d="M12 9v4m0 3h.01"/>',
  pause: '<circle cx="12" cy="12" r="9"/><path d="M9.5 8.5v7m5-7v7"/>',
  activity: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  back: '<path d="M20 12H4m6-6-6 6 6 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  folder:
    '<path d="M3 7a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  flag: '<path d="M5 21V4m0 1c5-4 9 4 15 0v10c-6 4-10-4-15 0"/>',
  edit: '<path d="m4 16 11-11 4 4L8 20l-5 1zM13 7l4 4"/>',
  more: '<circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="12" cy="12" r="1" fill="currentColor"/><circle cx="20" cy="12" r="1" fill="currentColor"/>',
  scope:
    '<path d="M3 7h8m4 0h6M3 17h3m4 0h11"/><circle cx="13" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  file: '<path d="M5 3h9l5 5v13H5zm9 0v6h5M8 13h8m-8 4h5"/>',
  low: '<path d="M5 17v-3m6 3v-6m6 6V6" opacity=".3"/><path d="M5 17v-3"/>',
  high: '<path d="m6 13 6-6 6 6m-12 5 6-6 6 6"/>',
  decision: '<path d="m12 3 9 9-9 9-9-9z"/><path d="M12 8v5m0 3h.01"/>',
  "open-folder":
    '<path d="M3 18V6a2 2 0 0 1 2-2h5l2 3h6a2 2 0 0 1 2 2v2M3 18l3-7h16l-3.3 8H4z"/>',
  upload: '<path d="M12 15V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  memo: '<path d="M5 21V3l3 2 4-2 4 2 3-2v18l-3-2-4 2-4-2zM9 9h6m-6 4h6"/>',
  stopwatch: '<path d="M9 2h6m-3 0v3m7 2 2-2m-9 4v5l3 1M12 5a8.5 8.5 0 1 0 .01 0"/>',
  draft: '<path d="M13 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M17 3l4 4-10 10-5 1 1-5z"/>',
  paper:
    '<path d="M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM9 8h6m-6 4h6m-6 4h4"/>',
  lock: '<path d="M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3m-4 4v3"/>',
  play: '<path d="M7 4 20 12 7 20Z"/>',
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
 * The decorative glyph a stored priority earns in a compact task row: the
 * double chevron for high, the flag for normal and the descending bars for low.
 * The stored token is looked up once and the same selected name supplies both
 * the geometry and the `data-icon` mark beside it, so a reader can name the
 * glyph actually drawn. An unrecognized token draws nothing and marks nothing.
 */
export function priorityGlyph(priority: string): string {
  const name: IconName | undefined =
    priority === "high" ? "high" : priority === "normal" ? "flag" : priority === "low" ? "low" : undefined;
  if (name === undefined) return "";
  return `<span class="glyph" data-icon="${name}">${icon(name)}</span>`;
}

/**
 * One stored task status's title symbol: the `data-icon` name the page reader
 * reports and the trusted SVG geometry drawn inside the decorative wrapper.
 * The mapping is exhaustive over the stored status type, so the name and the
 * drawn shape are always selected together and neither can drift from the
 * other. The names follow the approved reference: a hollow circle for open,
 * a right-half-filled circle for in progress, two pause bars inside a circle
 * for waiting and a filled circle carrying a checkmark for done.
 */
const TASK_STATUS_GLYPHS: Readonly<
  Record<TaskStatus, { readonly name: string; readonly geometry: string }>
> = Object.freeze({
  open: {
    name: "circle",
    geometry: '<circle cx="12" cy="12" r="8.75"/>',
  },
  in_progress: {
    name: "circle-half",
    geometry:
      '<circle cx="12" cy="12" r="8.75"/><path d="M12 5.8a6.2 6.2 0 0 1 0 12.4Z" fill="currentColor" stroke="none"/>',
  },
  waiting: {
    name: "pause",
    geometry: '<circle cx="12" cy="12" r="8.75"/><path d="M9.5 9v6m5-6v6" stroke-width="2.5"/>',
  },
  done: {
    name: "circle-check",
    geometry:
      '<circle cx="12" cy="12" r="10" fill="currentColor" stroke="none"/><path class="tick" d="m7.5 12 3 3 6-6.4" stroke-width="2.4"/>',
  },
});

/**
 * The hidden, unfocusable decorative status symbol of a task title. The stored
 * status selects the name and the geometry together, and the wrapper carries
 * the name the page reader reports, so a reading names the symbol actually
 * drawn. The SVG is decorative too: it is hidden from assistive technology and
 * never takes focus.
 */
export function taskGlyph(status: TaskStatus): string {
  const selected = TASK_STATUS_GLYPHS[status];
  return `<span class="task-glyph" data-icon="${selected.name}" aria-hidden="true"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${selected.geometry}</svg></span>`;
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
