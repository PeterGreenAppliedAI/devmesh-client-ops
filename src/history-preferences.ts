/**
 * The remembered visibility choices a browser carries between requests.
 *
 * Preferences are transport only: this module reads two independent host-only
 * cookies, validates one preference submission against a narrow destination
 * allowlist and builds the cookie string for the answer. It stores nothing,
 * reads no workspace record and keeps no state between calls: every parse is
 * local to the call that asked for it.
 */
import { redirect, type Redirect } from "./html.ts";

/** The two remembered choices, each off unless its cookie carries the value `1`. */
export interface HistoryPreferences {
  readonly showDone: boolean;
  readonly showClosed: boolean;
}

/** The exact host-only cookie names, one per independent choice. */
export const SHOW_DONE_COOKIE = "devmesh_show_done";
export const SHOW_CLOSED_COOKIE = "devmesh_show_closed";

/** The age a preference cookie lives: one year, in seconds. */
const PREFERENCE_MAX_AGE = 31536000;

/** The submitted choice names and the cookie each one writes. */
export type HistoryPreferenceKind = "done" | "closed";

const KIND_COOKIES: Readonly<Record<HistoryPreferenceKind, string>> = Object.freeze({
  done: SHOW_DONE_COOKIE,
  closed: SHOW_CLOSED_COOKIE,
});

/** The client-facing fields of the one submission form. */
export interface HistoryPreferenceForm {
  readonly kind?: string;
  readonly value?: string;
  readonly returnTo?: string;
  readonly sort?: string;
}

/** What a valid submission earns: the internal destination and the one cookie. */
export interface HistoryPreferenceResult {
  readonly location: string;
  readonly cookie: string;
}

/** The value `redirect` accepts, probed without shipping the caller's input. */
export const HISTORY_PREFERENCE_FAILURE = Symbol("invalid history preference");

/** The fixed collections a preference may return to, and the sorts each one allows. */
type CollectionPath = "/tasks" | "/items";

const COLLECTION_SORTS: Readonly<Record<CollectionPath, readonly string[]>> = Object.freeze({
  "/tasks": Object.freeze(["title", "client", "date"]),
  "/items": Object.freeze(["title", "client"]),
});

/** The descending Tasks sorts a `Show done` submission may return to `/tasks` with. */
const DONE_DESCENDING_SORTS: readonly string[] = Object.freeze(["title-desc", "client-desc", "date-desc"]);

/** The id grammar the existing internal redirect patterns already accept. */
const ID_GRAMMAR = /^[A-Za-z0-9_-]+$/;

/** The plain fixed destinations a preference may return to, with no query allowed. */
const FIXED_DESTINATIONS: readonly string[] = Object.freeze(["/tasks", "/items", "/kanban"]);

/** The three hierarchy families a preference may return to a detail page or board of. */
const HIERARCHY_FAMILIES: readonly string[] = Object.freeze(["clients", "engagements", "projects"]);

/** The JavaScript whitespace a URL parser strips from either end of its input. */
const URL_TRIMS = "\t\n\f\r ";

/** One segment's leading separator padding: spaces and tabs only, before the name. */
const SEGMENT_PADDING = /^[ \t]+/;

/**
 * The Show closed policy: the cookie is written only as a plain `1` or `0`, so
 * every occurrence of the exact name must agree and an identical duplicate is
 * harmless. Pairs are split on semicolons; each pair is cut at its first `=` and
 * the name is compared trimmed but case-sensitively, while a bare name names no
 * value and is skipped. Missing, malformed and conflicting duplicates all leave
 * the choice unclear, so the same value `1` must appear in every occurrence the
 * header holds for that name — an absent name leaves the choice off rather than
 * unclear.
 */
function cookieChoice(header: string, name: string): "1" | "0" | null {
  let seen = false;
  let consistent = true;
  for (const pair of header.split(";")) {
    const at = pair.indexOf("=");
    if (at < 0) continue;
    const key = pair.slice(0, at).trim();
    if (key !== name) continue;
    const value = pair.slice(at + 1).trim();
    seen = true;
    if (value !== "1" && value !== "0") {
      consistent = false;
      continue;
    }
    if (value === "0") consistent = false;
  }
  if (!seen) return "0";
  if (!consistent) return null;
  return "1";
}

/**
 * The Show done policy, deliberately stricter than the Show closed one: `Show
 * done` reveals finished records, so only one unambiguous literal cookie may
 * enable it. The header is split on semicolons and each candidate is named by
 * the text before its first `=`, or by the whole segment for a bare name, then
 * trimmed for the case-sensitive comparison with `SHOW_DONE_COOKIE`; a bare name
 * or a near name therefore counts as an occurrence but never enables the choice.
 * The enabling segment must be exactly `${SHOW_DONE_COOKIE}=1` once its leading
 * spaces or tabs are removed, with the value preserved verbatim, so padding on
 * either side of the value, whitespace before `=`, quotes, encoded values, extra
 * equals signs, empty values, `0` and an absent cookie all leave it false. A
 * second occurrence — two literal `1`s, conflicting values or a bare duplicate
 * before or after a valid pair — leaves it false as well.
 */
function showDoneChoice(header: string): boolean {
  let matches = 0;
  let enabled = false;
  for (const segment of header.split(";")) {
    const at = segment.indexOf("=");
    const name = (at < 0 ? segment : segment.slice(0, at)).trim();
    if (name !== SHOW_DONE_COOKIE) continue;
    matches += 1;
    enabled = segment.replace(SEGMENT_PADDING, "") === `${SHOW_DONE_COOKIE}=1`;
  }
  return matches === 1 && enabled;
}

/**
 * Read both remembered choices from an optional `Cookie` header. The two names
 * are matched independently by two distinct policies — the single-literal Show
 * done helper above and the consistent-duplicate Show closed reader — so a
 * malformed or conflicting value for one choice leaves the other one readable.
 * Every call keeps its parsing state local.
 */
export function readHistoryPreferences(cookie: string | undefined): HistoryPreferences {
  const header = cookie ?? "";
  return {
    showDone: showDoneChoice(header),
    showClosed: cookieChoice(header, SHOW_CLOSED_COOKIE) === "1",
  };
}

/**
 * True when the supplied path is exactly one of the destinations a preference
 * may return to: a fixed collection or board path, a hierarchy detail path, or
 * one of the three scoped board paths. The whole decoded path is matched by its
 * segments: the ID grammar is the existing internal redirect grammar, the
 * reserved `new` segment names no record, and an empty, over-long or
 * differently-cased path is refused before any URL normalisation runs.
 */
export function isHistoryDestination(path: string): boolean {
  if (!path.startsWith("/") || path.length < 2) return false;
  if (path.startsWith("//") || path.includes("\\") || path.includes("?") || path.includes("#")) return false;
  if (/[\s\u0000-\u001f\u007f%]/.test(path)) return false;
  if (FIXED_DESTINATIONS.includes(path)) return true;
  const segments = path.slice(1).split("/");
  if (segments.some((segment) => segment === "")) return false;
  const family = segments[0];
  if (family === undefined || !HIERARCHY_FAMILIES.includes(family)) return false;
  if (segments.length === 2) return segments[1] !== "new" && ID_GRAMMAR.test(segments[1] ?? "");
  if (segments.length === 3) {
    return segments[2] === "kanban" && segments[1] !== "new" && ID_GRAMMAR.test(segments[1] ?? "");
  }
  return false;
}

/**
 * Validate one preference submission and build its answer.
 *
 * The kind names which fixed cookie to write, and the value must be the literal
 * `1` or `0`. The destination is validated before anything is built: only the
 * allowlisted paths reach the redirect builder. A collection destination takes
 * its optional sort from its own closed list and nothing else, with one
 * kind-specific exception: a `done` submission returning to `/tasks` may also
 * use the literal descending Tasks sorts in `DONE_DESCENDING_SORTS`; a
 * hierarchy or board destination keeps its canonical path and ignores a supplied sort.
 * Anything else yields the failure sentinel, so the caller answers `400`
 * without echoing the submitted destination and without writing a cookie.
 */
export function historyPreference(
  form: HistoryPreferenceForm,
): HistoryPreferenceResult | typeof HISTORY_PREFERENCE_FAILURE {
  const kind = form.kind;
  if (kind !== "done" && kind !== "closed") return HISTORY_PREFERENCE_FAILURE;
  const value = form.value;
  if (value !== "1" && value !== "0") return HISTORY_PREFERENCE_FAILURE;
  const path = form.returnTo;
  if (path === undefined || !isHistoryDestination(path)) return HISTORY_PREFERENCE_FAILURE;

  let location = path;
  if (path === "/tasks" || path === "/items") {
    const sort = form.sort;
    if (sort !== undefined) {
      const allowed =
        COLLECTION_SORTS[path].includes(sort) ||
        (kind === "done" && path === "/tasks" && DONE_DESCENDING_SORTS.includes(sort));
      if (!allowed) return HISTORY_PREFERENCE_FAILURE;
      location = `${path}?sort=${sort}`;
    }
  }

  let target: Redirect;
  try {
    // The redirect builder rechecks the destination as a browser navigates to
    // it: no whitespace, no authority and no route outside its fixed paths.
    target = redirect(location);
  } catch {
    return HISTORY_PREFERENCE_FAILURE;
  }
  return {
    location: target.location,
    cookie: `${KIND_COOKIES[kind]}=${value}; Path=/; Max-Age=${PREFERENCE_MAX_AGE}; HttpOnly; SameSite=Lax`,
  };
}
