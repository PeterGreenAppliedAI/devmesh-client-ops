/**
 * Native Node HTTP shell: loopback-only, origin-checked, server-rendered HTML
 * with plain form POSTs. The shell owns every request check; a route runs only
 * after Host, Origin, method, content type and body size have been accepted.
 *
 * Access boundary: the server binds 127.0.0.1 only. The OS account is the
 * access boundary (R18); there is no authentication service here, and no proxy
 * is trusted, so forwarded host and protocol headers are ignored.
 */
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  escapeHtml,
  FormError,
  layoutScripts,
  PAGE_HEADERS,
  pageHeadersFor,
  redirect,
  renderForm,
  renderFormError,
  renderPage,
  type FieldError,
  type FieldSpec,
  type Page,
  type Redirect,
} from "./html.ts";
import { localCalendarToday, renderDashboard } from "./dashboard.ts";
import { renderWorkspaceTaskPage } from "./kanban-pages.ts";
import { renderDuePage } from "./due-pages.ts";
import { renderCreateStartPage, type CreateStartFamily } from "./create-start-pages.ts";
import { renderWorkspaceListPage, type WorkspaceListFamily } from "./workspace-list-pages.ts";
import { renderSearchPage } from "./search-pages.ts";
import { health } from "./index.ts";
import { timeFormErrorPage } from "./time-pages.ts";
import { matchTimePath } from "./time-routes.ts";
import { UI_STYLE } from "./ui-style.ts";
import { UI_STYLESHEET_PATH } from "./ui-stylesheet.ts";
import {
  currentInstant,
  layoutContextFor,
  layoutContextForFormError,
  runWithTimerScope,
  type LayoutContext,
} from "./layout.ts";
import { MissingRecordError, ValidationError, type Store } from "./store.ts";
import { prepareOperationBody, runOperation, runPreparedOperation, type OpsOperationResult } from "./ops-api.ts";
import { acceptsOpsContentType } from "./ops-media-type.ts";
import { PassagePageMissingError } from "./transcript-source-pages.ts";
import {
  decodeMultipart,
  FILE_CONTROL,
  MAX_MULTIPART_BYTES,
  PASTE_CONTROL,
  type MultipartFile,
  type MultipartOutcome,
} from "./transcript-multipart.ts";
import { MAX_CONTENT_BYTES } from "./transcript.ts";
import {
  HISTORY_PREFERENCE_FAILURE,
  historyPreference,
  isHistoryDestination,
  readHistoryPreferences,
  type HistoryPreferences,
} from "./history-preferences.ts";

export { escapeHtml, FormError, redirect, renderForm, renderFormError, renderPage } from "./html.ts";
export type { FieldError, FieldSpec, Page, Redirect } from "./html.ts";

/** The request body limit: a form body is small. */
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024;

/**
 * The inclusive JSON wire ceiling for a candidate `attach_transcript` body: six
 * bytes per content byte cover a JSON Unicode escape of one ASCII content byte,
 * plus the ordinary 16 KiB allowance for the surrounding envelope. No other
 * operation gains it; the shell checks the completed body establishes that one
 * operation before dispatch.
 */
const ATTACH_TRANSCRIPT_MAX_BODY_BYTES = 6 * MAX_CONTENT_BYTES + DEFAULT_MAX_BODY_BYTES;

/** The bounded prefix inspected when a JSON body first crosses the ordinary limit. */
const JSON_PREFIX_BYTES = DEFAULT_MAX_BODY_BYTES;

/** The one operation a body above the ordinary limit may establish. */
const ATTACH_TRANSCRIPT_OPERATION = "attach_transcript";

/**
 * An optional JSON collection policy for the captured operation slot: the hard
 * ceiling the body may reach, and the bounded prefix test that decides whether
 * a body first crossing the ordinary limit is a candidate attachment envelope.
 */
interface JsonCollectionPolicy {
  readonly hardLimit: number;
  readonly acceptsPrefix: (prefix: string) => boolean;
}

/** True for the four JSON whitespace characters. */
function isJsonWhitespace(text: string, at: number): boolean {
  const ch = text[at];
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/** The first index at or after `from` that is not JSON whitespace. */
function skipJsonWhitespace(text: string, from: number): number {
  let at = from;
  while (at < text.length && isJsonWhitespace(text, at)) at += 1;
  return at;
}

/** True when the character at `at` ends a JSON token or the prefix ends there. */
function endsToken(text: string, at: number): boolean {
  if (at >= text.length) return true;
  const ch = text[at];
  return ch === "," || ch === "}" || isJsonWhitespace(text, at);
}

/**
 * Recognize, inside the bounded prefix, an anchored opening object whose first
 * member either names the attach_transcript operation or opens the arguments
 * object, so both ordinary JSON member orders stay usable. Any other prefix —
 * whitespace only, another operation, or a non-object — is refused.
 */
/**
 * Inside the bounded prefix, decide whether the `operation` member whose key
 * ends at `at` rules the body out. Only a value the prefix already identifies
 * as something other than the attach_transcript operation refuses; a key, colon
 * or value the prefix has not reached yet leaves collection open.
 */
function refusesOperation(prefix: string, at: number): boolean {
  const colon = skipJsonWhitespace(prefix, at);
  if (colon >= prefix.length) return false;
  if (prefix[colon] !== ":") return true;
  const value = skipJsonWhitespace(prefix, colon + 1);
  if (value >= prefix.length) return false;
  const token = `"${ATTACH_TRANSCRIPT_OPERATION}"`;
  const rest = prefix.length - value;
  if (rest < token.length) return !token.startsWith(prefix.slice(value));
  return !(prefix.startsWith(token, value) && endsToken(prefix, value + token.length));
}

/**
 * Walk the rest of the bounded prefix from inside the arguments object, tracking
 * nesting, and refuse as soon as a later top-level `operation` member has a
 * value the prefix already identifies as a different operation. An operation
 * that is still unknown, or that is the attach_transcript operation, keeps the
 * body collecting.
 */
function rejectsLaterOperation(prefix: string, from: number): boolean {
  let at = from;
  let depth = 1;
  while (at < prefix.length) {
    const ch = prefix[at];
    if (ch === '"') {
      at += 1;
      while (at < prefix.length && prefix[at] !== '"') {
        if (prefix[at] === "\\") at += 1;
        at += 1;
      }
      at += 1;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
    } else if (depth === 0 && ch === ",") {
      const key = skipJsonWhitespace(prefix, at + 1);
      if (prefix.startsWith('"operation"', key)) {
        return refusesOperation(prefix, key + '"operation"'.length);
      }
      return false;
    }
    at += 1;
  }
  return false;
}

function acceptsAttachTranscriptPrefix(prefix: string): boolean {
  const open = skipJsonWhitespace(prefix, 0);
  if (prefix[open] !== "{") return false;
  const member = skipJsonWhitespace(prefix, open + 1);
  if (prefix.startsWith('"operation"', member)) {
    const colon = skipJsonWhitespace(prefix, member + '"operation"'.length);
    if (prefix[colon] !== ":") return false;
    const value = skipJsonWhitespace(prefix, colon + 1);
    const token = `"${ATTACH_TRANSCRIPT_OPERATION}"`;
    return prefix.startsWith(token, value) && endsToken(prefix, value + token.length);
  }
  if (prefix.startsWith('"arguments"', member)) {
    const colon = skipJsonWhitespace(prefix, member + '"arguments"'.length);
    if (prefix[colon] !== ":") return false;
    const argsOpen = skipJsonWhitespace(prefix, colon + 1);
    if (prefix[argsOpen] !== "{") return false;
    return !rejectsLaterOperation(prefix, argsOpen + 1);
  }
  return false;
}

/**
 * Confirm a completed oversized body establishes the attach_transcript
 * operation from its one prepared value: a non-null, non-array object with an
 * own top-level `operation` equal to that name. The complete envelope and schema
 * validation still run afterwards in the operation entry point. A body that
 * cannot be prepared or does not establish that operation is refused through
 * the shell's 413 path.
 */
function establishesAttachTranscript(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (!Object.prototype.hasOwnProperty.call(value, "operation")) return false;
  return (value as { readonly operation?: unknown }).operation === ATTACH_TRANSCRIPT_OPERATION;
}

/**
 * A route's result: a page, a redirect, a plain-text error, or a binary body.
 * A route reports missing records by throwing `MissingRecordError` and invalid
 * input by throwing `ValidationError`; a form problem is reported with
 * `FormError`.
 *
 * A text result's Content-Type and no-store policy are the shell's own, so a
 * result can neither omit nor override them. A binary result (`body` is bytes)
 * is a download: the shell sends it as `application/octet-stream` with no-store,
 * an exact Content-Length taken from the bytes themselves, and the route's other
 * headers, so the bytes a route returns are exactly the bytes sent.
 */
export type RouteResult =
  | Page
  | Redirect
  | {
      readonly status: number;
      readonly body: string;
      readonly headers?: Readonly<Record<string, string>>;
      /** Never set for a text body; distinguishes a binary result from a text one. */
      readonly binary?: undefined;
    }
  | {
      readonly status: number;
      readonly body: Uint8Array;
      readonly headers?: Readonly<Record<string, string>>;
      readonly binary: true;
    };

/**
 * What a route may read from an accepted request.
 *
 * `path` is the request path with the query string removed (the query is never
 * a route input); for a hierarchy route it also names the record whose detail,
 * edit or child-new page is requested.
 */
export interface RouteRequest {
  readonly method: "GET" | "POST";
  readonly path: string;
  /** The canonical origin this server was bound to. */
  readonly origin: string;
  /** Form fields of an accepted POST; empty for a GET. */
  readonly form: Readonly<Record<string, string>>;
  /**
   * The decoded file for a multipart POST route, or null when none was
   * selected. It is always null for a UrlEncoded route and for a GET.
   */
  readonly file: MultipartFile | null;
  /**
   * The decoded query of the accepted request target, supplied only to the
   * fixed Due GET route and to a registered fixed workspace GET route. The path
   * is always query-free, and a repeated key reads its first value through
   * `get`, exactly as a browser form does.
   */
  readonly query?: URLSearchParams;
  /**
   * The browser's remembered visibility choices, supplied only to an eligible
   * GET: the collection routes `/tasks` and `/items`, the `/kanban` board, the
   * three hierarchy detail families and their three scoped board paths. Both
   * choices default to off when the request carries no cookie, and every other
   * route keeps its request shape without this property.
   */
  readonly history?: HistoryPreferences;
}

/**
 * A guarded route. Its `render` runs only after the request checks pass. A
 * rejected or unregistered request never reaches it, so a rejected request
 * never invokes a handler.
 */
export interface Route {
  readonly method: "GET" | "POST";
  /**
   * The opt-in multipart POST policy. When a matched POST route declares it as
   * `"Multipart"`, the shell accepts a complete `multipart/form-data` body
   * instead of a url-encoded form: it bounds the body, decodes it with
   * `decodeMultipart` and passes the decoded controls as `form` and the file
   * separately as `file`, only on success. Absent, the route keeps the
   * existing url-encoded form behaviour.
   */
  readonly bodyPolicy?: "Multipart";
  render(request: RouteRequest): Promise<RouteResult> | RouteResult;
}

/**
 * An extension route table: a path matcher and its route lookup. The shell
 * keeps the matched value opaque (`P`); the extension decides what a match is
 * and how it maps to a guarded route, so no route name ever comes from a
 * request. A path the matcher does not match is refused like any other
 * unregistered path.
 */
export interface PathRouteTable<P> {
  match(path: string): P | null;
  route(matched: P, method: "GET" | "POST"): Route | undefined;
}

/**
 * The fixed route table: route names are server constants, never request data.
 * `home` serves `/` and `health` serves `/health`; each may carry a GET and a
 * POST route. The optional `due` slot serves the fixed, GET-only `/due` page,
 * whose handler alone receives the request's decoded query. The optional,
 * closed `workspaceGets` table serves the fixed, GET-only workspace pages that
 * are also searchable destinations and creation starting points: each slot's
 * key is a literal path, resolved by exact match before the hierarchy
 * extension, and its handler alone receives the request's decoded query. The
 * Add destinations (`/new/task`, `/new/work-item`, `/new/meeting`) are the
 * workspace's first creation step: each offers direct links to the existing
 * scoped creation forms and writes nothing itself. The optional `hierarchy` extension serves the
 * canonical list/detail hierarchy routes and their explicit new/edit forms. An
 * unregistered path is refused before any handler runs.
 */
export interface Routes {
  readonly home: { readonly get: Route; readonly post?: Route };
  readonly health: { readonly get: Route; readonly post?: Route };
  /**
   * The optional fixed Due GET route for `/due`. Its type is a GET route: the
   * slot has no POST entry, so a request with another method is refused in
   * dispatch with `Allow: GET`. Its absence keeps a custom route table working:
   * `/due` then falls through to the extension lookup like any other path.
   */
  readonly due?: { readonly get: Route & { readonly method: "GET" } };
  /**
   * The optional fixed workspace GET routes, one literal key per page. Each
   * entry has the same GET-only slot shape as `due`, so a request with another
   * method is refused in dispatch with `Allow: GET`, and only a matched slot's
   * handler receives the request's decoded query. An absent table or entry
   * lets the path continue through the ordinary dispatch instead.
   */
  readonly workspaceGets?: {
    readonly "/search"?: { readonly get: Route & { readonly method: "GET" } };
    readonly "/tasks"?: { readonly get: Route & { readonly method: "GET" } };
    readonly "/items"?: { readonly get: Route & { readonly method: "GET" } };
    readonly "/kanban"?: { readonly get: Route & { readonly method: "GET" } };
    readonly "/meetings"?: { readonly get: Route & { readonly method: "GET" } };
    readonly "/new/task"?: { readonly get: Route & { readonly method: "GET" } };
    readonly "/new/work-item"?: { readonly get: Route & { readonly method: "GET" } };
    readonly "/new/meeting"?: { readonly get: Route & { readonly method: "GET" } };
  };
  /**
   * The optional fixed JSON operation slot for `/api/ops`. Its one entry is a
   * POST route that receives the bounded request bytes and returns a JSON
   * reply envelope: the shell keeps the Host, Origin, method, media type and
   * body guards, and only this slot's handler ever sees JSON. Its absence lets
   * `/api/ops` fall through to the ordinary dispatch like any other path.
   */
  readonly ops?: { readonly post: OpsOperationRoute };
  /**
   * The optional fixed preference slot for `/preferences/history`. Its one
   * entry is an ordinary POST route with no store access, resolved by exact
   * path before the hierarchy extension; a request with another method is
   * refused in dispatch with `Allow: POST`, and an absent slot lets the path
   * fall through to the ordinary dispatch unchanged.
   */
  readonly historyPreferences?: { readonly post: Route & { readonly method: "POST" } };
  readonly hierarchy?: PathRouteTable<unknown>;
}

/**
 * The private symbol a route table carries its raw rendering clock under. The
 * exported `Routes` signature stays unchanged: only this module reads the
 * property, through the internal subtype below, so a custom route table keeps
 * working without knowing the key exists.
 */
const ROUTE_CLOCK = Symbol("routeClock");

/**
 * The internal table subtype carrying the raw rendering clock provider the
 * table was registered with. `appRoutes` writes it as an enumerable computed
 * property when a provider was supplied, so the ordinary object spread in
 * `registerRoutes` copies it through with no new public API.
 */
interface ClockedRoutes extends Routes {
  readonly [ROUTE_CLOCK]?: () => Date;
}

/**
 * One registered JSON operation endpoint: a POST-only route that validates and
 * runs the operation named by its bytes and answers with a JSON reply. It gets
 * no form, no file and no query, so no other destination can reach it and it
 * can reach no other destination.
 */
export interface OpsOperationRoute {
  readonly method: "POST";
  /**
   * Run the operation named by these bytes. A read or a pre-dispatch refusal
   * answers a plain `OpsReply`; a write answers an awaitable one, so the
   * shell awaits the result before it writes status and body.
   */
  run(bytes: Uint8Array): OpsOperationResult;
}

/**
 * The private symbol that carries the built-in operations slot's prepared-body
 * handler: a handler that runs one operation from an already-decoded, already-
 * parsed body value, so a qualified oversized request is prepared exactly once.
 * It follows the same private-property pattern as `ROUTE_CLOCK`, so the public
 * byte-based `OpsOperationRoute` contract and custom byte-only slots are
 * unchanged.
 */
const ROUTE_PREPARED_OPERATION = Symbol("routePreparedOperation");

/**
 * The private symbol that pairs the built-in operations slot's prepared-body
 * handler with the built-in `run` function itself. The shell hands the parsed
 * value to the prepared handler only while the route's `run` is still this
 * exact function, so any replacement of `run` — a spread override included,
 * which copies this enumerable property — removes eligibility for prepared
 * dispatch and keeps the public byte-only contract.
 */
const ROUTE_OPS_RUN_FUNCTION = Symbol("routeOpsRunFunction");

/**
 * The internal operations-slot subtype carrying the optional prepared-value
 * handler on the private symbol, paired with the built-in `run` function the
 * handler was built beside. Only the built-in slot `appRoutes` registers
 * supplies them; a custom slot with no such property, or one whose `run` has
 * been replaced, keeps the ordinary byte path. The handler is bound to the same
 * store and clock as `run`.
 */
interface PreparedOpsOperationRoute extends OpsOperationRoute {
  readonly [ROUTE_PREPARED_OPERATION]?: (value: unknown) => OpsOperationResult;
  readonly [ROUTE_OPS_RUN_FUNCTION]?: OpsOperationRoute["run"];
}

export interface ServerOptions {
  /** The workspace store that routes read; the shell never mutates it. */
  readonly store: Store;
  readonly port: number;
  readonly routes: Routes;
  /**
   * The injected reference clock for the request-scoped timer projection, so
   * the header's running timer, an explicit page layout and every transcript
   * measurement in one response agree on the same instant. The clock is
   * resolved in this order: this explicit server clock, then the raw provider
   * the registered route table carries, then a fresh wall-clock reading. It is
   * read lazily once per response.
   */
  readonly now?: () => Date;
}

export interface StartedServer {
  /** The canonical origin derived from the actual listening port. */
  readonly origin: string;
  /** The bound port, useful when `port` was 0. */
  readonly port: number;
  close(): Promise<void>;
}

/** Response headers the shell sets itself; routes cannot supply them. */
const TEXT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Type": "text/plain; charset=utf-8",
});

const FORM_MEDIA_TYPE = "application/x-www-form-urlencoded";

function response(status: number, body: string): RouteResult {
  return { status, body: `${body}\n` };
}

/** A rejection before any route ran: explicit status and a fixed message. */
class Rejection {
  readonly status: number;

  constructor(status: number) {
    this.status = status;
  }
}

/**
 * The generic failure page. It carries no error text, no path and no stack:
 * details belong in the server's log, not in a response.
 */
const GENERIC_FAILURE = "An unexpected error occurred.";

/**
 * The response headers the shell owns. A route cannot set, omit or override
 * them: any route-supplied header whose name matches one of these (HTTP header
 * names are case-insensitive) is dropped before the response is written.
 */
const SHELL_HEADERS: ReadonlySet<string> = new Set(["content-type", "cache-control", "content-length"]);

/**
 * The exact UTF-8 bytes of the shared stylesheet, prepared once from the one
 * `UI_STYLE` string. The buffer stays private to this module: a route never
 * supplies stylesheet bytes, so nothing can be served under the hashed URL
 * that is not the current sheet.
 */
const STYLESHEET_BYTES = Buffer.from(UI_STYLE, "utf8");

/**
 * Send one response. `Cache-Control: no-store` is set here for every response
 * this writer answers — pages, redirects, plain-text errors and downloads — so
 * no route result can omit it or replace it with a cacheable value; the
 * Content-Type is the shell's own too. The one cacheable response is the
 * built-in stylesheet, written by its own private `sendStylesheet`.
 */
function send(
  res: ServerResponse,
  status: number,
  body: string | Uint8Array,
  contentType: string,
  extra: Readonly<Record<string, string>> = {},
): void {
  const payload = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(extra)) {
    if (!SHELL_HEADERS.has(name.toLowerCase())) headers[name] = value;
  }
  headers["Content-Type"] = contentType;
  headers["Cache-Control"] = "no-store";
  headers["Content-Length"] = String(payload.byteLength);
  res.writeHead(status, headers);
  res.end(payload);
}

/**
 * Send the built-in shared stylesheet from memory.
 *
 * This is the shell's one private cache exception: the path names the exact
 * bytes by digest, so the response is immutable and is never revalidated. Every
 * header here is the shell's own fixed header and no route-supplied header is
 * merged in, so the exception cannot leak into a route result and a route can
 * never acquire a cacheable policy.
 */
function sendStylesheet(res: ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/css; charset=utf-8",
    "Cache-Control": "public, max-age=31536000, immutable",
    "Content-Length": String(STYLESHEET_BYTES.byteLength),
  });
  res.end(STYLESHEET_BYTES);
}

function sendPage(res: ServerResponse, status: number, page: Page): void {
  send(res, status, page.html, "text/html; charset=utf-8", page.headers);
}

/**
 * Merge a wrapped page's own response headers with the headers of the document
 * the shell actually rendered, case-insensitively. Unrelated route headers are
 * kept, and the content-security policy keeps its original restrictions while
 * authorizing exactly the trusted script hashes the rendered document selects:
 * an existing `script-src` directive is folded into the one directive rather
 * than duplicated, and no broad script permission is ever added.
 */
function mergeWrappedHeaders(
  routeHeaders: Readonly<Record<string, string>>,
  rendered: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged = new Map<string, { name: string; value: string }>();
  for (const [name, value] of Object.entries(rendered)) {
    merged.set(name.toLowerCase(), { name, value });
  }
  const scriptSources = scriptSourcesOf(rendered["Content-Security-Policy"] ?? PAGE_HEADERS["Content-Security-Policy"]);
  for (const [name, value] of Object.entries(routeHeaders)) {
    const key = name.toLowerCase();
    if (key === "content-security-policy") {
      merged.set(key, { name, value: withScriptSources(value, scriptSources) });
    } else {
      const existing = merged.get(key);
      merged.set(key, { name: existing === undefined ? name : existing.name, value });
    }
  }
  if (!merged.has("content-security-policy") && scriptSources.length > 0) {
    merged.set("content-security-policy", {
      name: "Content-Security-Policy",
      value: withScriptSources(PAGE_HEADERS["Content-Security-Policy"], scriptSources),
    });
  }
  const headers: Record<string, string> = {};
  for (const entry of merged.values()) headers[entry.name] = entry.value;
  return headers;
}

/** The source expressions of a policy's `script-src` directive, in order. */
function scriptSourcesOf(policy: string): readonly string[] {
  for (const directive of policy.split(";")) {
    const tokens = directive.trim().split(/\s+/).filter((token) => token !== "");
    if (tokens.length > 0 && tokens[0].toLowerCase() === "script-src") return tokens.slice(1);
  }
  return [];
}

/**
 * One policy with a single `script-src` directive carrying the existing
 * directive's own sources plus the rendered document's authorized hashes, in
 * order and without duplicates. A policy that already authorizes every
 * supplied source is returned unchanged.
 */
function withScriptSources(policy: string, additions: readonly string[]): string {
  const existing = scriptSourcesOf(policy);
  if (additions.every((source) => existing.includes(source))) return policy;
  const sources = [...existing];
  for (const source of additions) {
    if (!sources.includes(source)) sources.push(source);
  }
  const kept = policy
    .split(";")
    .map((directive) => directive.trim())
    .filter((directive) => directive !== "")
    .filter((directive) => (directive.split(/\s+/)[0] ?? "").toLowerCase() !== "script-src");
  kept.push(`script-src ${sources.join(" ")}`);
  return kept.join("; ");
}



function sendRedirect(res: ServerResponse, target: Redirect): void {
  // A POST/redirect/GET: 303 keeps the follow-up a GET, so GET never mutates
  // when the browser follows it.
  send(res, 303, "", "text/plain; charset=utf-8", target.headers);
}

function sendRouteResult(
  res: ServerResponse,
  result: RouteResult,
  requestPath: string,
  store: Store,
): void {
  if ("location" in result) {
    sendRedirect(res, result);
    return;
  }
  if ("html" in result) {
    sendLayoutPage(res, 200, result, requestPath, store);
    return;
  }
  if (result.binary === true) {
    // The binary body is sent exactly as returned; a download's Content-Type is
    // its own (the shell still owns no-store, Content-Length and the other
    // response headers it sets for every result).
    send(res, result.status, result.body, "application/octet-stream", result.headers);
    return;
  }
  send(res, result.status, result.body, "text/plain; charset=utf-8", result.headers);
}

/**
 * Send an HTML page from a route inside the shared application shell.
 *
 * A page rendered with explicit layout context is sent as rendered. A page
 * rendered by `renderPage` without context carries its title and body, so the
 * boundary builds the layout from the accepted route path and the full
 * authoritative snapshot (read-only) and renders the shell around the same
 * body. A bare `html` result from a caller that supplied no title or body is
 * sent unchanged, preserving the existing behaviour of raw route results.
 *
 * A snapshot or layout failure is not caught here: it propagates as an
 * unexpected failure, so the shell answers it with the generic 500 rather than
 * a page that claims a layout it could not read.
 */
function sendLayoutPage(
  res: ServerResponse,
  status: number,
  page: Page,
  requestPath: string,
  store: Store,
): void {
  if (page.layout !== undefined || page.title === undefined || page.body === undefined) {
    sendPage(res, status, page);
    return;
  }
  const layout = layoutContextFor(requestPath, store.snapshot());
  // Replace the document with the shell but keep the page's own response
  // headers: only the markup is rebuilt here, so a route that returned its own
  // headers through `Page` keeps them at the response boundary, with the
  // trusted script hashes the rendered shell actually authorizes merged into
  // the policy rather than replaced.
  const rendered = renderPage(page.title, page.body, layout);
  sendPage(res, status, {
    ...rendered,
    headers: mergeWrappedHeaders(page.headers, rendered.headers),
  });
}

/**
 * Render a correctable form error inside the shared shell. The layout uses the
 * record's authoritative context from the URL, or, for a collection-create
 * refusal whose path names no parent, the validated parent id the corrected
 * form carries as a hidden control.
 */
function renderFormErrorWithLayout(
  error: FormError,
  requestPath: string,
  store: Store,
): Page {
  // A matched Time submission is corrected in place with the Time editors,
  // placement controls and settings controls. A missing record or an
  // unrelated request stays on the generic corrected-form path.
  const timePage = timeFormErrorPage(error, requestPath, store);
  if (timePage !== null) return timePage;
  const layout: LayoutContext = layoutContextForFormError(
    error.fields,
    requestPath,
    store.snapshot(),
  );
  return renderFormError(error, "Check the form", layout);
}

/**
 * Parse the authority of a Host header into a lowercase `host:port` form.
 * Bracketed IPv6 literals are accepted; anything malformed is refused.
 */
function parseAuthority(header: string): string | null {
  const text = header.trim();
  if (text === "") return null;
  let host: string;
  let port: string;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close < 0) return null;
    host = text.slice(0, close + 1);
    const rest = text.slice(close + 1);
    if (rest === "") return `${host.toLowerCase()}`;
    if (!rest.startsWith(":") || !/^\d{1,5}$/.test(rest.slice(1))) return null;
    port = rest.slice(1);
  } else {
    const parts = text.split(":");
    if (parts.length > 2) return null;
    if (parts.length === 1) {
      host = parts[0];
      port = "";
    } else {
      host = parts[0];
      port = parts[1];
      if (!/^\d{1,5}$/.test(port)) return null;
    }
    if (!/^[a-z0-9.-]+$/i.test(host)) return null;
    host = host.toLowerCase();
  }
  return port === "" ? host : `${host}:${port}`;
}

/**
 * The canonical origin and its authority, built through one URL so both are
 * serialized the same way (a default port is dropped by both). A browser
 * serializes Origin and Host the same way, so they compare equal.
 */
export function canonicalOrigin(port: number): { origin: string; authority: string } {
  const url = new URL(`http://127.0.0.1:${port}`);
  return { origin: url.origin, authority: url.host.toLowerCase() };
}

/**
 * The two accepted aliases for the loopback listener: the IPv4 literal a
 * browser is given by the printed canonical URL, and the `localhost` name.
 */
const LOOPBACK_ALIASES = ["127.0.0.1", "localhost"] as const;

/**
 * The accepted authorities and origins, one per loopback alias, derived from
 * the bound port alone through one URL serialization each (a default port is
 * dropped by both origin and authority). No forwarded header or request suffix
 * contributes to this list: it is the fixed loopback aliases at the bound port.
 * A Host is accepted only when it equals one alias's authority, and a supplied
 * Origin only when it equals that same alias's origin, so a mixed pair is
 * refused.
 */
export function allowedOrigins(port: number): ReadonlyArray<{ origin: string; authority: string }> {
  return LOOPBACK_ALIASES.map((host) => {
    const url = new URL(`http://${host}:${port}`);
    return { origin: url.origin, authority: url.host.toLowerCase() };
  });
}

/**
 * True when an Accept header explicitly names the HTML media type with a
 * positive quality. A wildcard-only request, a zero-quality HTML range or an
 * absent header does not explicitly accept HTML, so the recoverable reader 404
 * is only selected when the browser asked for it.
 */
function acceptsExplicitHtml(accept: string | undefined): boolean {
  if (accept === undefined) return false;
  for (const raw of accept.split(",")) {
    const parts = raw.split(";").map((part) => part.trim());
    if (parts[0]?.toLowerCase() !== "text/html") continue;
    let acceptable = true;
    for (const parameter of parts.slice(1)) {
      const [key, value] = parameter.split("=").map((piece) => piece.trim());
      if (key !== undefined && key.toLowerCase() === "q") {
        acceptable = value !== undefined && /^(?:0*(?:\.\d+)?|1(?:\.0*)?)$/.test(value) && Number(value) > 0;
      }
    }
    if (acceptable) return true;
  }
  return false;
}

/** True when a header was supplied once; Node folds duplicates into a joined string. */
function singleHeader(message: IncomingMessage, name: string): string | undefined {
  const value = message.headers[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? undefined : value;
}

/**
 * True when a Content-Type header names the form media type with only
 * parameters this server understands. A charset of utf-8 (or none) is
 * accepted; any other charset, or a type parameter, is a different type.
 */
function isFormContentType(header: string | undefined): boolean {
  return isMediaType(header, FORM_MEDIA_TYPE);
}

/**
 * The form media type policy: one form type, optionally one UTF-8 charset.
 * Only the url-encoded form branch uses this shared predicate; the operations
 * endpoint has its own stricter validator in `src/ops-media-type.ts`.
 */
function isMediaType(header: string | undefined, expected: string): boolean {
  if (header === undefined) return false;
  const [type, ...params] = header.split(";");
  if (type.trim().toLowerCase() !== expected) return false;
  const seen = new Set<string>();
  for (const param of params) {
    const at = param.indexOf("=");
    if (at < 0) return false;
    const name = param.slice(0, at).trim().toLowerCase();
    const value = param.slice(at + 1).trim().replace(/^"|"$/g, "").toLowerCase();
    if (name !== "charset" || value !== "utf-8" || seen.has("charset")) return false;
    seen.add("charset");
  }
  return true;
}

/**
 * Read a size-bounded form body. A declared length over the limit is refused
 * before any bytes are read; chunks that add up past it are refused as soon as
 * the limit is crossed, before the request has finished.
 *
 * The reader never tears the request stream down. `for await` (or removing the
 * listeners) would abort the request and destroy its socket before the caller
 * can answer, so the listeners stay in place and keep draining any remaining
 * bytes; the promise settles at the moment the limit is crossed, and the
 * caller writes the 413. The connection is then answered in full instead of
 * being dropped under the client.
 */
/**
 * Collect the size-bounded bytes of one request body, shared by the url-encoded
 * form reader and the JSON operation endpoint. A declared length over the limit
 * is refused before any byte is read; chunks that add up past it are refused as
 * soon as the limit is crossed, before the request has finished.
 *
 * The reader never tears the request stream down. `for await` (or removing the
 * listeners) would abort the request and destroy its socket before the caller
 * can answer, so the listeners stay in place and keep draining any remaining
 * bytes; the promise settles at the moment the limit is crossed, and the
 * caller writes the 413. Incomplete framing answers 400. The connection is then
 * answered in full instead of being dropped under the client.
 */
function readBody(message: IncomingMessage, limit: number, policy?: JsonCollectionPolicy): Promise<Buffer> {
  const declaredHeader = message.headers["content-length"];
  const declared = typeof declaredHeader === "string" && /^\d+$/.test(declaredHeader) ? Number(declaredHeader) : null;
  // The declared length is checked against the applicable hard ceiling before
  // any byte is read: the ordinary limit, or a policy's own ceiling.
  const ceiling = policy === undefined ? limit : policy.hardLimit;
  if (declared !== null && declared > ceiling) return Promise.reject(new Rejection(413));
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    // A policy-backed body above the ordinary limit stays collected only once
    // the bounded prefix authorized it. The decision is made once.
    let authorized = policy === undefined;
    /** The first bounded bytes collected so far, for the one prefix inspection. */
    function prefixText(): string {
      const parts: Buffer[] = [];
      let remaining = JSON_PREFIX_BYTES;
      for (const chunk of chunks) {
        if (remaining <= 0) break;
        parts.push(chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk);
        remaining -= parts[parts.length - 1].byteLength;
      }
      return Buffer.concat(parts).toString("utf8");
    }
    function onData(chunk: string | Buffer): void {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.byteLength;
      if (size > ceiling) {
        settled = true;
        reject(new Rejection(413));
        return;
      }
      chunks.push(buffer);
      if (authorized || size <= limit) return;
      // The body first crossed the ordinary limit: inspect the bounded prefix
      // once. A policy that refuses it settles the promise now, before the
      // stream finishes, and the listeners keep draining the remainder.
      if (policy !== undefined && policy.acceptsPrefix(prefixText())) {
        authorized = true;
        return;
      }
      settled = true;
      reject(new Rejection(413));
    }
    function onEnd(): void {
      cleanup();
      if (settled) return;
      settled = true;
      if (declared !== null && declared !== size) {
        reject(new Rejection(400));
        return;
      }
      resolve(Buffer.concat(chunks));
    }
    function onError(): void {
      cleanup();
      if (settled) return;
      settled = true;
      reject(new Rejection(400));
    }
    function cleanup(): void {
      message.off("end", onEnd);
      message.off("error", onError);
    }
    message.on("data", onData);
    message.on("end", onEnd);
    message.on("error", onError);
  });
}

/**
 * Read a size-bounded url-encoded form body: the shared byte collection,
 * decoded as UTF-8 and parsed into fields. The limit, declared-length check,
 * draining listeners and framing errors are the collector's own.
 */
function readForm(
  message: IncomingMessage,
  limit: number,
  clearInvoice = false,
): Promise<Record<string, string>> {
  return readBody(message, limit).then((body) => parseForm(body.toString("utf8"), clearInvoice));
}

/**
 * Read a size-bounded complete multipart body. The declared length is checked
 * before any byte is buffered, and arriving bytes are counted so a chunked body
 * that crosses the limit is refused as soon as it does, before it finishes.
 *
 * `onExcess` runs synchronously at the first byte that takes the body past the
 * inclusive limit, before the promise rejection is delivered. The caller uses
 * it to reserve the connection for the refusal immediately, so bytes already
 * queued behind that byte can never be dispatched to another handler.
 *
 * The reader never tears the request stream down: like `readForm`, the
 * listeners stay in place and keep draining, the promise settles at the moment
 * the limit is crossed, and the caller answers 413 and closes the connection.
 * The excess byte and every byte after it are discarded rather than buffered.
 */
function readMultipartBody(
  message: IncomingMessage,
  limit: number,
  onExcess: () => void,
): Promise<Buffer> {
  const declaredHeader = message.headers["content-length"];
  const declared = typeof declaredHeader === "string" && /^\d+$/.test(declaredHeader) ? Number(declaredHeader) : null;
  if (declared !== null && declared > limit) return Promise.reject(new Rejection(413));
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    function onData(chunk: Buffer | string): void {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.byteLength;
      if (size > limit) {
        settled = true;
        onExcess();
        reject(new Rejection(413));
        return;
      }
      chunks.push(buffer);
    }
    function onEnd(): void {
      cleanup();
      if (settled) return;
      settled = true;
      if (declared !== null && declared !== size) {
        reject(new Rejection(400));
        return;
      }
      resolve(Buffer.concat(chunks));
    }
    function onError(): void {
      cleanup();
      if (settled) return;
      settled = true;
      reject(new Rejection(400));
    }
    function cleanup(): void {
      message.off("end", onEnd);
      message.off("error", onError);
    }
    message.on("data", onData);
    message.on("end", onEnd);
    message.on("error", onError);
  });
}

/**
 * The plain-text answer to a multipart refusal: the decoder's own message and
 * guidance, under the decoder's status (415 wrong media, 400 malformed or
 * duplicate, 413 excess).
 */
function multipartRefusalResult(outcome: MultipartOutcome & { readonly ok: false }): RouteResult {
  const refusal = outcome.refusal;
  return response(refusal.status, `${refusal.message}\n\n${refusal.guidance}`);
}

/** Decode a parsed urlencoded body into fields; the last of a repeated key wins. */
function parseForm(text: string, clearInvoice = false): Record<string, string> {
  if (clearInvoice) {
    const params = new URLSearchParams(text);
    // Keep every decoded field name as an own property, including `__proto__`,
    // so the action reader sees exactly the controls that were submitted.
    const fields: Record<string, string> = Object.fromEntries(params);
    // A repeated identity that disagrees with itself is a supplied blank id:
    // the action reader validates the complete field set before any identity
    // refusal, and no canonical path id can be blank.
    const ids = params.getAll("id");
    if (ids.length > 1 && ids.some((value) => value !== ids[0])) {
      fields["id"] = "";
    }
    return fields;
  }
  const fields: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    fields[key] = value;
  }
  return fields;
}

/** The status a thrown error maps to; unexpected errors map to 500. */
function errorStatus(error: unknown): number {
  if (error instanceof Rejection) return error.status;
  if (error instanceof MissingRecordError) return 404;
  if (error instanceof ValidationError || error instanceof FormError) return 400;
  return 500;
}

function rejectionMessage(status: number): string {
  if (status === 413) return "The request body is too large.";
  if (status === 415) return "Unsupported content type.";
  if (status === 405) return "Method not allowed.";
  if (status === 404) return "Not found.";
  return "Invalid request.";
}

export async function startServer(options: ServerOptions): Promise<StartedServer> {
  const { routes } = options;
  // The request clock: an explicit server clock wins, then the raw provider the
  // registered table carries, then a fresh wall-clock reading. The provider is
  // passed to the response scope unchanged.
  const tableClock = (routes as ClockedRoutes)[ROUTE_CLOCK];
  const clock = options.now ?? tableClock ?? ((): Date => new Date());
  let canonical = "";
  let allowed: ReadonlyArray<{ origin: string; authority: string }> = [];

  // The canonical origin printed to the user is derived from the listening
  // port through `canonicalOrigin`. The accepted authorities and origins are
  // derived from the same bound port through `allowedOrigins`, one entry per
  // loopback alias, so each Origin is compared only with the Origin of the
  // Host alias the request actually carried.
  const originFor = (port: number): string => canonicalOrigin(port).origin;

  // Sockets already reserved for a refusal answer are never dispatched again.
  // A follow-up request may arrive on such a socket before its 413 is flushed;
  // it is drained and excluded instead of reaching a handler.
  const retiring = new WeakSet<Socket>();

  // Sockets whose one closing reply is already being written. The owner is
  // recorded before the write, so a later parser error or request notification
  // cannot destroy the socket while the owner's bytes are still flushing. This
  // includes a raw parser-error fallback that runs before any request object
  // exists.
  const closingReplies = new WeakSet<Socket>();

  // The responses still active on each ordinary socket, in request order, so a
  // parser failure can tell whether Node has already started writing the
  // response currently attached to the socket. A response leaves this set only
  // once both its reply has finished or closed and its request input has
  // completed, so a guard's finished reply does not erase the fact that the
  // same request's body is still outstanding.
  const activeResponses = new WeakMap<Socket, Set<ServerResponse>>();

  interface RequestState {
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly inputDone: () => void;
    readonly replyDone: () => void;
    settled: boolean;
  }

  // The request last dispatched on each socket, with whether its own final
  // reply has started. A parser failure for that request's unfinished input
  // must not append a fallback reply after its final reply, even if that reply
  // has already finished and left the active set.
  const currentRequests = new WeakMap<Socket, RequestState>();

  const server = createServer((req, res) => {
    const socket = req.socket;
    let responses = activeResponses.get(socket);
    if (responses === undefined) {
      responses = new Set<ServerResponse>();
      activeResponses.set(socket, responses);
    }
    const current = responses;
    current.add(res);
    let inputEnded = false;
    let replyEnded = false;
    const forget = (): void => {
      if (!inputEnded || !replyEnded) return;
      current.delete(res);
      if (current.size === 0 && activeResponses.get(socket) === current) {
        activeResponses.delete(socket);
      }
    };
    const state: RequestState = {
      req,
      res,
      inputDone: () => {
        inputEnded = true;
        forget();
      },
      replyDone: () => {
        replyEnded = true;
        forget();
      },
      settled: false,
    };
    // A request error or abort whose socket can no longer write has already
    // lost its peer: the request is settled without a reply attempt.
    const inputLost = (): void => {
      state.inputDone();
      if (req.socket.destroyed || !req.socket.writable) state.settled = true;
    };
    currentRequests.set(socket, state);
    req.once("end", state.inputDone);
    req.once("close", state.inputDone);
    req.once("aborted", inputLost);
    req.once("error", inputLost);
    res.once("finish", state.replyDone);
    res.once("close", state.replyDone);
    // One request runs inside the response-scoped clock: its first clock read
    // fixes one reference instant shared by the header timer, the page body and
    // every transcript measurement, and a request refused before any render
    // reads no clock at all.
    void runWithTimerScope(clock, () => handle(req, res, state)).catch(() => {
      // A path that already settled this request owns its reply or closure.
      if (state.settled) return;
      if (res.headersSent || res.writableEnded || res.destroyed || !req.socket.writable) {
        res.destroy();
        return;
      }
      send(res, 500, `${GENERIC_FAILURE}\n`, "text/plain; charset=utf-8");
    });
  });

  // Node dispatches CONNECT through its own event and destroys the socket when
  // no listener answers it. A CONNECT parsed after the excess byte on a reserved
  // socket must not close the connection before the pending 413 is written, so
  // the refusal owns that dispatch; every other CONNECT still closes exactly as
  // Node's default handler would.
  server.on("connect", (req, socket, head) => {
    const netSocket = socket as Socket;
    if (retiring.has(netSocket)) {
      // Node has detached its parser for the CONNECT. Read and discard any
      // further bytes until the one 413 has been written and closes the socket.
      netSocket.resume();
      return;
    }
    netSocket.destroy();
  });

  // A parser failure on a connection already reserved for a 413 must not
  // replace or truncate that reply. Other malformed requests keep the answer
  // Node would give without this listener, reproduced here because adding a
  // clientError listener disables Node's own default handler.
  server.on("clientError", (error: Error, socket: Socket) => {
    if (retiring.has(socket) || closingReplies.has(socket)) return;
    const state = currentRequests.get(socket);
    if (!socket.writable || socket.destroyed) {
      // A request path that already owns a closing reply keeps ownership even
      // after the socket stops accepting new writes; let that reply finish.
      if (state !== undefined && state.settled) return;
      if (state !== undefined) state.settled = true;
      socket.destroy(error);
      return;
    }
    // A parser failure while the last dispatched request's input is still
    // outstanding belongs to that request. Once its final reply has started,
    // close without appending another one, even if the reply has finished.
    if (state !== undefined && !state.req.complete) {
      // Another path (a body-reader refusal) may already own this request's
      // one reply and closure; do not append or interrupt it.
      if (state.settled) return;
      state.settled = true;
      if (state.res.headersSent || state.res.writableEnded || state.res.destroyed) {
        socket.destroy(error);
        return;
      }
    } else {
      // A parser failure after a previous request's input completed is a new
      // request's failure. Close as Node does when the earliest active response
      // has already started writing, instead of corrupting or replacing it.
      // A previous reply that has fully finished is no longer in the way: this
      // request remains entitled to its own answer.
      const responses = activeResponses.get(socket);
      if (responses !== undefined) {
        const current = responses.values().next().value;
        if (current !== undefined && current.headersSent && !current.writableFinished) {
          socket.destroy(error);
          return;
        }
      }
    }
    const code = (error as { readonly code?: string }).code;
    const status =
      code === "ERR_HTTP_REQUEST_TIMEOUT" ? 408
      : code === "HPE_HEADER_OVERFLOW" ? 431
      : code === "HPE_CHUNK_EXTENSIONS_OVERFLOW" ? 413
      : 400;
    // Record ownership before writing, even with no request object attached to
    // this socket yet, so a later notification cannot interrupt this fallback.
    closingReplies.add(socket);
    socket.end(
      `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n` +
        "Cache-Control: no-store\r\n" +
        "Content-Length: 0\r\n" +
        "Connection: close\r\n\r\n",
    );
  });

  /** Mark a connection as retiring and ignore its late request/response failures. */
  function reserveRetiring(req: IncomingMessage, res: ServerResponse): void {
    const socket = req.socket;
    const ignore = (): void => {};
    req.on("error", ignore);
    req.on("aborted", ignore);
    res.on("error", ignore);
    if (!retiring.has(socket)) {
      retiring.add(socket);
      socket.on("error", ignore);
    }
  }

  /** Drain a reserved request's bytes without buffering them or replying. */
  function drainRetiringRequest(req: IncomingMessage, res: ServerResponse): void {
    reserveRetiring(req, res);
    req.on("data", () => undefined);
    req.resume();
  }

  /**
   * Write the one multipart 413. A failed write is not retried through the
   * generic error path: the refusal owns this connection, so a throw retires
   * the socket without attempting a second reply.
   */
  function sendMultipartTooLarge(res: ServerResponse): void {
    try {
      res.setHeader("Connection", "close");
      send(
        res,
        413,
        `The request body is too large.\n\nKeep the whole submission at most ${MAX_MULTIPART_BYTES} bytes; nothing was truncated.\n`,
        "text/plain; charset=utf-8",
      );
    } catch {
      res.destroy();
    }
  }

  /**
   * Take the final-reply ownership check that every successful response path
   * shares: another path may already own this request's settlement or the
   * socket's one closing reply, and it owns the closure too, so this path
   * returns without touching the socket; a reply that has started, ended or
   * whose peer has gone is closed instead of written again. True when this path
   * still owns the reply and may write it.
   */
  function claimReply(req: IncomingMessage, res: ServerResponse, state: RequestState): boolean {
    if (state.settled || closingReplies.has(req.socket)) return false;
    if (res.headersSent || res.writableEnded || res.destroyed || !req.socket.writable) {
      res.destroy();
      return false;
    }
    return true;
  }

  /**
   * Refuse a multipart excess without buffering any further body byte. The
   * connection is reserved synchronously, arriving bytes are drained and
   * discarded, and the one 413 is written with the connection set to close.
   * The reply owns the socket from here: late requests, aborts and parser
   * failures are ignored until the socket is retired.
   */
  function refuseMultipartTooLarge(req: IncomingMessage, res: ServerResponse): void {
    drainRetiringRequest(req, res);
    sendMultipartTooLarge(res);
  }

  async function handle(req: IncomingMessage, res: ServerResponse, state: RequestState): Promise<void> {
    // A request that follows on a retiring socket is only drained: it never
    // reaches the guards or any route handler, and it gets no second reply.
    if (retiring.has(req.socket)) {
      drainRetiringRequest(req, res);
      return;
    }

    // Every check runs before a route is looked up or invoked.
    const host = singleHeader(req, "host");
    const origin = singleHeader(req, "origin");
    // Forwarded host/protocol headers are ignored outright: no proxy is trusted.
    // The Host must be one of the accepted loopback authorities at the bound
    // port; its matching Origin (if supplied) must be that same alias's HTTP
    // origin, so a mixed localhost/127.0.0.1 pair is refused.
    const authority = host === undefined ? null : parseAuthority(host);
    const accepted = authority === null
      ? undefined
      : allowed.find((entry) => entry.authority === authority);
    if (accepted === undefined) {
      send(res, 403, "Forbidden.\n", "text/plain; charset=utf-8");
      return;
    }
    if (origin !== undefined && origin !== accepted.origin) {
      send(res, 403, "Forbidden.\n", "text/plain; charset=utf-8");
      return;
    }

    const method = req.method ?? "";
    // The raw request target is split at its first question mark. The path is
    // matched exactly as it was written, never normalised, and the substring
    // from that mark stays here: it is decoded once, and only for the fixed
    // Due GET.
    const target = req.url ?? "";
    const queryAt = target.indexOf("?");
    const path = queryAt < 0 ? target : target.slice(0, queryAt);
    // The substring from the first question mark is kept whole, delimiter
    // included: `URLSearchParams` strips that one mark, so a second one stays
    // in the next key rather than truncating the value before it.
    const queryText = queryAt < 0 ? "" : target.slice(queryAt);
    const isGet = method === "GET";
    const isPost = method === "POST";
    if (!isGet && !isPost) {
      send(res, 405, "Method not allowed.\n", "text/plain; charset=utf-8", { Allow: "GET, POST" });
      return;
    }
    if (isPost && origin === undefined) {
      send(res, 403, "Forbidden.\n", "text/plain; charset=utf-8");
      return;
    }

    let multipart = false;
    try {
      // Match the route once, before reading the body. The matched POST route's
      // opt-in multipart policy selects the multipart body checks; any other
      // request keeps the existing url-encoded form checks. An unregistered
      // path or a wrong method is remembered and answered after those ordinary
      // guards, so their precedence is unchanged.
      const matched = dispatch(routes, path, method);
      // A fixed GET-only slot (Due or a registered workspace GET) is not a
      // route by itself: a method refusal there is remembered so it can answer
      // `Allow: GET`, and a matched fixed slot carries the route dispatch
      // selected for it, so nothing below re-resolves the path.
      // The built-in stylesheet destination is named by its own sentinel and
      // is not a route at all, so it is excluded here and answered directly
      // after the body guards below, before any ordinary route is invoked.
      const stylesheet = matched === STYLESHEET;
      // The captured JSON operation slot is not an ordinary route either: it
      // receives the bounded request bytes directly, never a decoded form.
      const opsRoute = matched instanceof OpsSlot ? matched.route : undefined;
      let route: Route | undefined | typeof UNREGISTERED;
      if (stylesheet) route = undefined;
      else if (matched instanceof MethodRefusal) route = undefined;
      else if (matched instanceof FixedWorkspaceSlot) route = matched.route;
      else if (matched instanceof OpsSlot) route = undefined;
      else route = matched;
      multipart =
        opsRoute === undefined &&
        !stylesheet &&
        route !== UNREGISTERED &&
        route !== undefined &&
        route.method === method &&
        isPost &&
        route.bodyPolicy === "Multipart";

      // The form checks run before invocation so an unsupported type or an
      // oversized body is answered as such, and a refusal never reaches the
      // handler.
      let form: Readonly<Record<string, string>> = {};
      let file: MultipartFile | null = null;
      if (multipart) {
        // A declared length over the inclusive whole-body limit is refused from
        // the headers alone, synchronously reserving this connection before any
        // body byte arrives.
        const declaredHeader = req.headers["content-length"];
        const declared = typeof declaredHeader === "string" && /^\d+$/.test(declaredHeader) ? Number(declaredHeader) : null;
        if (declared !== null && declared > MAX_MULTIPART_BYTES) {
          refuseMultipartTooLarge(req, res);
          return;
        }
        // The complete multipart body is bounded inclusively before buffering
        // and while arriving; the decoder gets the complete bytes and header.
        const body = await readMultipartBody(req, MAX_MULTIPART_BYTES, () => reserveRetiring(req, res));
        const outcome = decodeMultipart(body, singleHeader(req, "content-type"));
        if (!outcome.ok) {
          sendRouteResult(res, multipartRefusalResult(outcome), path, options.store);
          return;
        }
        // Pass the decoder's own prototype-less fields through unchanged; the
        // file is delivered separately, only now that decoding succeeded.
        form = outcome.fields;
        file = outcome.file;
      } else if (isPost && opsRoute === undefined) {
        if (!isFormContentType(singleHeader(req, "content-type"))) {
          throw new Rejection(415);
        }
        // Only the registered clear-invoice submission needs its decoded field
        // names preserved and its repeated identity conflicts exposed; every
        // other action keeps the ordinary last-value decoder.
        const clearInvoiceForm =
          route !== UNREGISTERED &&
          route !== undefined &&
          route.method === method &&
          matchTimePath(path)?.pattern === "/time/time-N/clear-invoice";
        form = await readForm(req, DEFAULT_MAX_BODY_BYTES, clearInvoiceForm);
      }

      // The body guards above ran whatever the destination, so a refused Host,
      // Origin, content type or body keeps its own answer for the stylesheet
      // too. Only now is the built-in asset sent — directly from memory, with
      // no route render, layout, snapshot or file read, and none of the
      // ordinary route result writers' no-store policy.
      if (stylesheet) {
        if (!claimReply(req, res, state)) return;
        sendStylesheet(res);
        return;
      }

      // The captured JSON operation slot runs only after the same Host, Origin
      // and method guards as every other destination: its declared type must
      // be JSON (415 otherwise), its body is collected under the shared
      // inclusive form limit, and the operation's JSON reply is written through
      // the same ownership check and `send` as any other response, so the shell
      // computes the length and keeps no-store.
      if (opsRoute !== undefined) {
        // The individual field occurrences come from `headersDistinct`, so a
        // duplicate declaration is visible here instead of folded into the
        // normalized header; the validator refuses anything but one complete
        // JSON media type with an optional quoted-or-bare UTF-8 charset.
        if (!acceptsOpsContentType(req.headersDistinct["content-type"] ?? [])) {
          throw new Rejection(415);
        }
        // Only this captured JSON slot may collect above the ordinary limit,
        // and only for a candidate attach_transcript envelope: the bounded
        // prefix authorizes continued collection and the completed oversized
        // body must establish that one own top-level operation before dispatch.
        const bytes = await readBody(req, DEFAULT_MAX_BODY_BYTES, {
          hardLimit: ATTACH_TRANSCRIPT_MAX_BODY_BYTES,
          acceptsPrefix: acceptsAttachTranscriptPrefix,
        });
        // A qualified oversized body is prepared exactly once here: the parsed
        // value qualifies the operation, and the built-in slot's prepared-body
        // handler runs from that same request-local value. A preparation
        // failure or any other operation is refused through the shell's 413
        // path. An ordinary body, and every custom byte-only slot, keeps
        // `run(bytes)` unchanged.
        let prepared: { readonly value: unknown } | undefined = undefined;
        if (bytes.byteLength > DEFAULT_MAX_BODY_BYTES) {
          const qualified = prepareOperationBody(bytes);
          if (!qualified.ok || !establishesAttachTranscript(qualified.value)) {
            throw new Rejection(413);
          }
          prepared = { value: qualified.value };
        }
        // Prepared dispatch is associated with the built-in run function
        // itself: the slot supplies that function on its private symbol beside
        // the prepared handler, so a route whose `run` has been replaced keeps
        // the byte-based contract and receives the original bytes.
        const internalOps = opsRoute as PreparedOpsOperationRoute;
        const builtInRun = internalOps[ROUTE_OPS_RUN_FUNCTION];
        const preparedHandler =
          builtInRun !== undefined && opsRoute.run === builtInRun ? internalOps[ROUTE_PREPARED_OPERATION] : undefined;
        const reply = await (
          prepared !== undefined && preparedHandler !== undefined
            ? preparedHandler(prepared.value)
            : opsRoute.run(bytes)
        );
        if (!claimReply(req, res, state)) return;
        send(res, reply.status, reply.body, "application/json; charset=utf-8");
        return;
      }

      // Only now is an unregistered path or a wrong method answered.
      if (route === UNREGISTERED) {
        send(res, 404, "Not found.\n", "text/plain; charset=utf-8");
        return;
      }
      if (route === undefined || route.method !== method) {
        const allow = matched instanceof MethodRefusal ? matched.allow : "GET, POST";
        send(res, 405, "Method not allowed.\n", "text/plain; charset=utf-8", { Allow: allow });
        return;
      }

      // The decoded query belongs to the fixed Due GET and to the fixed
      // workspace GET that dispatch actually matched, and to no other route:
      // every other route keeps its own request shape, with its path
      // query-free and its form empty. It is attached from that captured match
      // — the path dispatch named together with the route it selected — and
      // never looked up again from the path, so another path that happens to
      // share the same handler object never receives it.
      const decodedQuery =
        isGet && matched instanceof FixedWorkspaceSlot
          ? { query: new URLSearchParams(queryText) }
          : isGet && routes.due !== undefined && path === "/due" && route === routes.due.get
            ? { query: new URLSearchParams(queryText) }
            : {};
      // The remembered visibility choices are read from the `Cookie` header
      // once, only for an eligible GET: the fixed `/tasks` and `/items` slots
      // dispatch captured, the `/kanban` board, the three hierarchy detail
      // families and their scoped boards. Every other request — including a
      // POST and an unrelated GET — keeps its request shape without `history`.
      const historyEligible =
        isGet &&
        (matched instanceof FixedWorkspaceSlot
          ? matched.path === "/tasks" || matched.path === "/items" || matched.path === "/kanban"
          : isHistoryDestination(path) &&
            path !== "/tasks" &&
            path !== "/items" &&
            path !== "/kanban");
      const history = historyEligible
        ? { history: readHistoryPreferences(singleHeader(req, "cookie")) }
        : {};
      const result = await route.render({
        method,
        path,
        origin: canonical,
        form,
        file,
        ...decodedQuery,
        ...history,
      });
      // The shared ownership check: another path may already own this
      // request's settlement or the socket's one closing reply, and this path
      // must then let its reply finish instead of destroying the socket
      // underneath it or appending another.
      if (!claimReply(req, res, state)) return;
      sendRouteResult(res, result, path, options.store);
    } catch (error) {
      // A parser-error fallback or an abort may already have settled this
      // request on the socket directly. Its owning path handles the closure;
      // this path must not write or destroy the connection under it.
      if (state.settled || closingReplies.has(req.socket)) return;
      if (res.headersSent || res.writableEnded || res.destroyed || !req.socket.writable) {
        res.destroy();
        return;
      }
      // A body-reader refusal or a request that ended before its declared body
      // owns this request's final reply and closure. Mark it settled before the
      // write so a later parser failure cannot append a second reply.
      const requestRefusal = error instanceof Rejection && (error.status === 413 || error.status === 400);
      if (requestRefusal) {
        state.settled = true;
        // This refusal owns the connection's closing reply from before its
        // first byte, so no later parser error can interrupt or duplicate it.
        closingReplies.add(req.socket);
      }
      if (error instanceof Rejection && error.status === 413) {
        if (multipart) {
          // The multipart refusal names the limit that applied to this body and
          // owns the failure so a late event or failed write cannot become a
          // second reply.
          refuseMultipartTooLarge(req, res);
          return;
        }
        // The body was refused before it was fully read; answer, then close the
        // connection instead of trying to reuse it for another request.
        res.setHeader("Connection", "close");
        // An ordinary form keeps the existing 413 body and close behaviour.
      } else if (error instanceof Rejection && error.status === 400) {
        // Incomplete or invalid request framing is answered once, then the
        // connection closes instead of being reused for another request.
        res.setHeader("Connection", "close");
      }
      const status = errorStatus(error);
      if (error instanceof FormError) {
        // A correctable form problem is still an application HTML page, so it
        // is wrapped in the shell like any other page. The layout is built from
        // the accepted request path and the current snapshot; a snapshot or
        // layout failure propagates and becomes the generic 500.
        const page = renderFormErrorWithLayout(error, path, options.store);
        sendPage(res, status, page);
        return;
      }
      if (
        error instanceof PassagePageMissingError &&
        isGet &&
        acceptsExplicitHtml(singleHeader(req, "accept"))
      ) {
        // A reader page that has vanished because the live layout moved its
        // rows is answered as a small recovery document when the browser
        // explicitly asked for HTML, so a saved fragment still reaches its
        // quotation through the trusted bookmark script; every other request
        // keeps the plain-text 404 below.
        const page = renderPage("Not found.", "", {
          clients: [],
          ancestry: [],
          passageBookmark: true,
        });
        sendPage(res, 404, { ...page, headers: { ...page.headers, "X-Content-Type-Options": "nosniff" } });
        return;
      }
      const result = errorResponse(error);
      if ("location" in result) {
        throw new Error("An error response cannot be a redirect");
      }
      if ("html" in result) sendPage(res, status, result);
      else send(res, status, result.body, "text/plain; charset=utf-8", result.headers);
    }
  }

  // 127.0.0.1 is the only interface bound: no wildcard, no LAN address.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("The server did not report a TCP listening address");
  }
  const boundPort = (address as AddressInfo).port;
  canonical = originFor(boundPort);
  allowed = allowedOrigins(boundPort);

  return {
    origin: canonical,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => (error ? reject(error) : resolve()));
        // A request that is still streaming (or whose client never read the
        // reply) must not hold close open forever; close ends every remaining
        // connection instead of waiting for them.
        server.closeAllConnections();
      }),
  };
}

/** The sentinel for a path that names none of the route table's routes. */
const UNREGISTERED = Symbol("unregistered");

/**
 * The sentinel for the built-in shared stylesheet: the content-hashed path that
 * serves `UI_STYLE`'s bytes. Like `UNREGISTERED` it is private to the shell, so
 * the asset needs no public route, no route table entry and no route-result
 * variant; `dispatch` names it only for the exact current path and only for a
 * `GET`.
 */
const STYLESHEET = Symbol("stylesheet");

/**
 * A refusal decided by dispatch: the path named a fixed GET-only slot and the
 * request used another method. The `Allow` header names the one method that
 * slot accepts, so the answer is `405` with `Allow: GET` rather than the
 * generic pair.
 */
class MethodRefusal {
  readonly allow: string;

  constructor(allow: string) {
    this.allow = allow;
  }
}

/** The literal key of one fixed workspace GET slot. */
type WorkspaceGetPath = keyof NonNullable<Routes["workspaceGets"]>;

/**
 * A match on one of the fixed workspace GET slots: the literal path that named
 * it and the route dispatch selected for it. Capture is what the shell uses:
 * the query is attached from this match, so it never re-resolves the path or
 * compares handler identity against another slot.
 */
class FixedWorkspaceSlot {
  readonly path: WorkspaceGetPath;
  readonly route: Route & { readonly method: "GET" };

  constructor(path: WorkspaceGetPath, route: Route & { readonly method: "GET" }) {
    this.path = path;
    this.route = route;
  }
}

/**
 * A match on the fixed JSON operation slot: the route dispatch selected for
 * `/api/ops`. Capture is what the shell uses, so the operation path runs only
 * on that exact literal target and the ordinary route path never reads the
 * JSON endpoint or attaches a form to it.
 */
class OpsSlot {
  readonly route: OpsOperationRoute;

  constructor(route: OpsOperationRoute) {
    this.route = route;
  }
}

/**
 * Find the guarded route for a path: the built-in stylesheet, the fixed `/`,
 * `/health` and (when the table declares it) `/due` routes, then a registered
 * fixed workspace GET slot by exact path, else the extension's route for a
 * matched hierarchy path. An unmatched path is reported separately so the
 * caller answers it as unregistered. The path is matched at most once, and the
 * matched value names the route.
 */
function dispatch(
  routes: Routes,
  path: string,
  method: "GET" | "POST",
): Route | undefined | typeof UNREGISTERED | typeof STYLESHEET | MethodRefusal | FixedWorkspaceSlot | OpsSlot {
  // The server's own asset is matched on the exact query-free path, before any
  // route table is read and before the hierarchy extension: it is GET-only, so
  // another method is refused here with `Allow: GET`, and a different digest or
  // an extra path segment is a different path that stays unregistered.
  if (path === UI_STYLESHEET_PATH) {
    return method === "GET" ? STYLESHEET : new MethodRefusal("GET");
  }
  // The JSON operation endpoint is a POST-only fixed slot on its exact literal
  // path, named here before any slot is read and before the hierarchy
  // extension: another method is refused with `Allow: POST`, and an absent
  // slot lets the path fall through to the ordinary dispatch unchanged.
  if (path === "/api/ops" && routes.ops !== undefined) {
    return method === "POST" ? new OpsSlot(routes.ops.post) : new MethodRefusal("POST");
  }
  // The history preference endpoint is a POST-only fixed slot on its exact
  // literal path, named here before any other slot is read and before the
  // hierarchy extension: another method is refused with `Allow: POST`, and an
  // absent slot lets the path fall through to the ordinary dispatch unchanged.
  if (path === "/preferences/history" && routes.historyPreferences !== undefined) {
    return method === "POST" ? routes.historyPreferences.post : new MethodRefusal("POST");
  }
  if (path === "/due" && routes.due !== undefined) {
    return method === "GET" ? routes.due.get : new MethodRefusal("GET");
  }
  // The fixed workspace GET slots are matched on their literal paths, named
  // explicitly here in one guard before any slot is read, so no other target
  // can reach a slot and every slot is resolved before the hierarchy extension.
  // Each slot is GET-only: another method is refused here with `Allow: GET`.
  // An absent table or entry falls through to the ordinary dispatch unchanged.
  const workspaceGets = routes.workspaceGets;
  if (
    workspaceGets !== undefined &&
    (path === "/search" ||
      path === "/tasks" ||
      path === "/items" ||
      path === "/kanban" ||
      path === "/meetings" ||
      path === "/new/task" ||
      path === "/new/work-item" ||
      path === "/new/meeting")
  ) {
    const slot = (workspaceGets as Readonly<Record<string, { readonly get: Route & { readonly method: "GET" } } | undefined>>)[
      path
    ];
    if (slot !== undefined) {
      return method === "GET" ? new FixedWorkspaceSlot(path, slot.get) : new MethodRefusal("GET");
    }
  }
  const page = path === "/" ? routes.home : path === "/health" ? routes.health : undefined;
  if (page !== undefined) return method === "POST" ? page.post : page.get;
  const table = routes.hierarchy;
  if (table !== undefined) {
    const matched = table.match(path);
    if (matched !== null) return table.route(matched, method);
  }
  return UNREGISTERED;
}

function errorResponse(error: unknown): RouteResult {
  const status = errorStatus(error);
  if (status === 500) return response(500, GENERIC_FAILURE);
  if (error instanceof Rejection) return response(status, rejectionMessage(status));
  const message = error instanceof Error ? error.message : GENERIC_FAILURE;
  if (status === 400) return response(400, `Invalid input: ${message}`);
  if (status === 404) return response(404, "Not found.");
  return response(status, message);
}

/**
 * The home and health shell. Home is a read-only dashboard: it renders the six
 * attention sections (overdue tasks, tasks due soon, open blockers, open
 * questions, open commitments and open waiting items) from one snapshot, with
 * the reference day taken from the server's local calendar. It offers no form
 * and no route that creates, changes or deletes a workspace record, and the
 * dashboard render never writes. Health answers a fixed page from `health()`.
 * Both are GET routes; POST to either is refused by the shell before any
 * handler runs.
 *
 * The clock is injectable so a test can fix the reference day; the real routes
 * read the server's local calendar at render time and never store it.
 */
export function appRoutes(
  store: Store,
  options: { readonly now?: () => Date } = {},
): Routes {
  const clock = options.now ?? (() => new Date());
  // The raw injected provider travels with the table on the private symbol, so
  // `startServer` can adopt it as the request clock; without a supplied
  // provider the property stays absent and the server falls back to wall time.
  const clockProperty = options.now === undefined ? {} : { [ROUTE_CLOCK]: options.now };
  const home: Route = {
    method: "GET",
    render() {
      return renderDashboard(store.snapshot(), clock());
    },
  };

  const healthRoute: Route = {
    method: "GET",
    render() {
      return renderPage("Health", `<p>${escapeHtml(health().status)}</p>`);
    },
  };

  // The Due page reads the same clock closure as Home, so both pages agree on
  // the reference day within one request and across midnight; the request's
  // decoded query is its only filter input.
  const due: Route & { readonly method: "GET" } = {
    method: "GET",
    render(request) {
      return renderDuePage(store.snapshot(), clock(), request.query);
    },
  };

  // The Search page is a fixed, GET-only workspace destination: it reads one
  // snapshot and hands it, with the request's decoded query, to the renderer.
  // The three Add destinations are the same shape: one snapshot, the request's
  // decoded client filter, and a read-only chooser that links the existing
  // scoped creation forms. `registerRoutes` spreads this table into the
  // production one, so every page is served through the same guarded dispatcher
  // as Home, Health and Due.
  const search: Route & { readonly method: "GET" } = {
    method: "GET",
    render(request) {
      return renderSearchPage(store.snapshot(), request.query);
    },
  };

  const createStart = (family: CreateStartFamily): Route & { readonly method: "GET" } => ({
    method: "GET",
    render(request) {
      return renderCreateStartPage(family, store.snapshot(), request.query);
    },
  });

  // The three workspace collection lists are the same shape again, with the
  // shared clock the Home and Due pages read, so one request derives one
  // reference day and one snapshot for selection, client lookup and layout.
  const list = (family: WorkspaceListFamily): Route & { readonly method: "GET" } => ({
    method: "GET",
    render(request) {
      return renderWorkspaceListPage(family, store.snapshot(), clock(), request.query, request.history);
    },
  });

  // The whole-workspace board is the same composed Tasks document served at
  // `/tasks`, entered with Board selected. It is a fixed workspace GET beside
  // the three collection lists so it shares the one injected clock: the board's
  // dates, urgency badges and grouped history derive the same reference day as
  // Home, Due and the List entry rather than reading the system clock directly.
  const kanban: Route & { readonly method: "GET" } = {
    method: "GET",
    render(request) {
      return renderWorkspaceTaskPage(
        "board",
        store.snapshot(),
        localCalendarToday(clock()),
        undefined,
        request.history?.showDone ?? false,
      );
    },
  };

  // The fixed JSON operation slot: every request through it reaches the one
  // owned store and the same injected clock as the pages, and no operation
  // reaches a route, a form or a query.
  // The guarded preference form: the shell keeps the Host, Origin, media type
  // and body guards, so the handler sees only the decoded form. A valid
  // submission answers with the internal redirect the shared builder allows
  // and exactly one preference cookie; an invalid one answers `400` without
  // echoing the supplied destination and without writing a cookie.
  const historyPreferences: Route & { readonly method: "POST" } = {
    method: "POST",
    render(request) {
      const outcome = historyPreference(request.form);
      if (outcome === HISTORY_PREFERENCE_FAILURE) {
        return response(400, "Choose a valid history preference.");
      }
      const target = redirect(outcome.location);
      return {
        location: target.location,
        headers: { ...target.headers, "Set-Cookie": outcome.cookie },
      };
    },
  };

  const opsRun: OpsOperationRoute["run"] = (bytes) => runOperation(store, clock, bytes);
  const ops: PreparedOpsOperationRoute = {
    method: "POST",
    run: opsRun,
    [ROUTE_PREPARED_OPERATION](value) {
      return runPreparedOperation(store, clock, value);
    },
    [ROUTE_OPS_RUN_FUNCTION]: opsRun,
  };

  const table: ClockedRoutes = {
    home: { get: home },
    health: { get: healthRoute },
    due: { get: due },
    ops: { post: ops },
    historyPreferences: { post: historyPreferences },
    workspaceGets: {
      "/search": { get: search },
      "/tasks": { get: list("tasks") },
      "/items": { get: list("items") },
      "/kanban": { get: kanban },
      "/meetings": { get: list("meetings") },
      "/new/task": { get: createStart("task") },
      "/new/work-item": { get: createStart("work-item") },
      "/new/meeting": { get: createStart("meeting") },
    },
    ...clockProperty,
  };
  return table;
}
