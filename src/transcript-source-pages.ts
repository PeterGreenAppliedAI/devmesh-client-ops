/**
 * Committed transcript sources on a meeting's detail page, and the three
 * read-only GETs that serve one source.
 *
 * The meeting detail lists every source of every transcript that belongs to
 * the meeting, by its stored filename and format. The list is built from the
 * snapshot's transcript metadata (read-only, never from the original files),
 * so a missing or corrupt original cannot break the page: the source still
 * appears with its three links, and a read of it fails on its own request. An
 * absent transcript collection is an empty list, exactly like a meeting that
 * has no transcript yet.
 *
 * Each source is read at `/meetings/:id/transcripts/:transcriptId/sources/:sourceId/{original,text,passages}`,
 * a fixed, exact route shape whose three ids are single path segments. A read
 * first resolves the decoded meeting, the transcript and the source together:
 * a segment that is not the exact encoding, a missing record or a reference
 * that does not belong to the resolved meeting is a 404 and no read is
 * attempted. The original bytes
 * are read only then, through the borrowed transcript service's `readSource`,
 * scoped to the meeting's engagement. A referenced original that cannot be
 * read or verified is a `PersistenceError`, which the shell answers with its
 * generic 500; that holds for the original, the text and the passages alike,
 * so no response ever shows text or passages whose original could not be
 * verified.
 *
 * The three answers are read-only: they write no record, file, counter or
 * activity event. The original is a binary `RouteResult` with an exact
 * Content-Length and a header-safe attachment name; the text is the exact
 * extracted text as UTF-8 with no added newline; the passages are rendered in
 * stored order with escaped quotes, source-scoped fragment links keyed by the
 * stored passage id, half-open UTF-16 offsets and the stored 1-based line and
 * column. A recorded PDF page is shown as such; a DOCX passage names an
 * extracted block, because a DOCX has no recorded page.
 *
 * Every displayed value is escaped. Every id in a link is encoded as one path
 * segment through `encodeSegment`: a fixed prefix plus the base64url of the
 * id's code-unit hex spelling. The encoding is lossless and collision-free for
 * every stored string (lone surrogates and an initial U+FEFF included),
 * contains only URL, path and HTML-safe characters, and never reads as `.` or
 * `..`, so no browser URL resolution can drop or re-split a segment. The
 * handler decodes it exactly once, and a segment that is not exactly that
 * encoding is refused as a missing record.
 */
import { escapeHtml, link, redirect, renderPage, uiLink, type Page, type Redirect } from "./html.ts";
import { layoutContextFor, type LayoutContext } from "./layout.ts";
import { MissingRecordError } from "./model.ts";
import type { Snapshot, Store, Transcript, TranscriptSource } from "./store.ts";
import { transcriptService, type TranscriptSourceRead, type TranscriptStore } from "./transcript-store.ts";
import type { Passage } from "./transcript.ts";

/** The three read-only actions a source route serves. */
export type SourceView = "original" | "text" | "passages";

/** The fixed source path shapes, used for matching. */
export type TranscriptSourcePath =
  | "/meetings/:id/transcripts/:transcriptId/sources/:sourceId/original"
  | "/meetings/:id/transcripts/:transcriptId/sources/:sourceId/text"
  | "/meetings/:id/transcripts/:transcriptId/sources/:sourceId/passages";

/** The three exact view literals a source path may end with. */
const SOURCE_VIEWS: readonly SourceView[] = Object.freeze(["original", "text", "passages"]);

/** The most quotation rows one passages page shows. */
export const PASSAGES_PAGE_MAX_ROWS = 20;

/** The largest complete passages response, in UTF-8 bytes. */
export const PASSAGES_PAGE_MAX_BYTES = 256 * 1024;

/**
 * A deliberately long page number, used only while measuring a page's fixed
 * chrome. A real page number is never longer than the largest safe integer, so
 * measuring the nav and indicator with this spelling is a safe upper bound.
 */
const PAGE_NUMBER_PLACEHOLDER = "9007199254740991";

/**
 * Match a request path against the fixed source patterns and return the
 * matched shape, the view and the still-encoded segment ids, or null for any
 * other path so an unregistered path is refused before any handler runs. Only
 * the three exact view literals match (an ordinary object's inherited
 * property names such as `constructor` name no view), and the path must be
 * root-relative with no empty segment. The ids are not decoded here: a segment
 * that is not the exact encoding names no record, which the handler answers as
 * a 404.
 */
export function matchTranscriptSourcePath(
  path: string,
): {
  readonly pattern: TranscriptSourcePath;
  readonly view: SourceView;
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceId: string;
  /** The requested passages page; absent for the original and text views. */
  readonly page?: number;
  /**
   * The saved passage identity of a resolver path (`passages/resolve/:anchor`),
   * still undecoded and matched by its complete canonical spelling. Absent for
   * every other source path, including the passages pages of the reader.
   */
  readonly resolveAnchor?: string;
} | null {
  const pathname = path.split("?")[0];
  // A path must start with the separator; `split` then yields an empty first
  // element, so every segment after it is checked and no leading component is
  // silently discarded.
  if (!pathname.startsWith("/")) return null;
  const parts = pathname.split("/");
  if (parts[0] !== "" || (parts.length !== 8 && parts.length !== 10)) return null;
  if (parts.slice(1).some((part) => part === "")) return null;
  // `/meetings/:id/transcripts/:transcriptId/sources/:sourceId/:view`
  if (parts[1] !== "meetings" || parts[3] !== "transcripts" || parts[5] !== "sources") return null;
  const last = parts[7];
  if (!(SOURCE_VIEWS as readonly string[]).includes(last)) return null;
  const view = last as SourceView;
  let page: number | undefined;
  let resolveAnchor: string | undefined;
  if (parts.length === 10) {
    // Only the passages view has a tenth segment: `/.../passages/page/N` for a
    // reader page, or `/.../passages/resolve/:anchor` for a saved passage
    // identity. The page number is a plain, canonical ASCII decimal with no
    // sign, leading zero or percent-encoding, and it must fit JavaScript's safe
    // integer range; the anchor is matched by its complete canonical spelling
    // and never percent-decoded, so any other spelling names no record.
    if (view !== "passages") return null;
    if (parts[8] === "page") {
      const rawPage = parts[9];
      if (!/^[1-9][0-9]*$/.test(rawPage)) return null;
      const parsed = Number(rawPage);
      if (!Number.isSafeInteger(parsed)) return null;
      page = parsed;
    } else if (parts[8] === "resolve") {
      if (parsePassageAnchor(parts[9]) === null) return null;
      resolveAnchor = parts[9];
    } else {
      return null;
    }
  } else if (view === "passages") {
    page = 1;
  }
  return {
    pattern: `/meetings/:id/transcripts/:transcriptId/sources/:sourceId/${view}`,
    view,
    meetingId: parts[2],
    transcriptId: parts[4],
    sourceId: parts[6],
    ...(page === undefined ? {} : { page }),
    ...(resolveAnchor === undefined ? {} : { resolveAnchor }),
  };
}

/** The fixed prefix of every encoded segment: never part of base64url. */
const SEGMENT_PREFIX = "~";

/**
 * The code-unit hex spelling of a JavaScript string: every UTF-16 code unit of
 * the string as exactly four lowercase hex digits. It is lossless for every
 * string JavaScript can hold, including lone surrogate halves (which UTF-8
 * cannot round-trip) and an initial U+FEFF (which a UTF-8 decoder otherwise
 * strips), and it is collision-free because each string has exactly one
 * spelling.
 */
function unitHex(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    out += value.charCodeAt(index).toString(16).padStart(4, "0");
  }
  return out;
}

/** Decode a code-unit hex spelling exactly; anything else names no record. */
function fromUnitHex(hex: string): string {
  if (hex.length % 4 !== 0 || !/^[0-9a-f]*$/.test(hex)) throw new MissingRecordError("No record for that path");
  let out = "";
  for (let index = 0; index < hex.length; index += 4) {
    out += String.fromCharCode(parseInt(hex.slice(index, index + 4), 16));
  }
  return out;
}

/**
 * The single-segment encoding of one record id: the fixed prefix `~` and the
 * base64url of the code-unit hex spelling above. It is reversible and
 * collision-free for every stored string, its alphabet (letters, digits, `-`,
 * `_`) is safe in a path segment, a query and an HTML attribute, and no value
 * starts with a dot, so a browser's URL resolution never drops or re-reads it.
 */
function encodeSegment(value: string): string {
  const hex = unitHex(value);
  return `${SEGMENT_PREFIX}${hex === "" ? "" : Buffer.from(hex, "utf8").toString("base64url")}`;
}

/**
 * The single-segment encoding of a stored record id for a link. A record id is
 * never empty (the store refuses a blank one), so a blank value names no record
 * and is refused here rather than encoded into a link; every other value is the
 * reversible encoding above.
 */
function recordSegment(value: string): string {
  if (value === "") {
    throw new MissingRecordError("No record for that path");
  }
  return encodeSegment(value);
}

/**
 * Decode exactly one segment id, once. Only the exact spelling `encodeSegment`
 * produces is accepted; anything else (a bare id, a percent-escaped spelling, a
 * padded base64, a non-canonical tail, an invalid code-unit spelling or the
 * blank encoding) names no record and is a `MissingRecordError`. The result is
 * the exact stored string, so two ids differing in one code unit never decode
 * alike.
 */
function decodeSegment(raw: string): string {
  if (!raw.startsWith(SEGMENT_PREFIX)) throw new MissingRecordError("No record for that path");
  const body = raw.slice(SEGMENT_PREFIX.length);
  if (body === "" || !/^[A-Za-z0-9_-]+$/.test(body)) throw new MissingRecordError("No record for that path");
  let hex: string;
  try {
    hex = Buffer.from(body, "base64url").toString("utf8");
  } catch {
    throw new MissingRecordError("No record for that path");
  }
  const decoded = fromUnitHex(hex);
  // Re-encoding is the canonical-form check: it rejects padding, unused tail
  // bits (whose bits spill into the decoded bytes) and any other spelling.
  if (encodeSegment(decoded) !== raw) throw new MissingRecordError("No record for that path");
  return decoded;
}

/** The path of one source's view, from the stored ids of its records. */
export function sourceHref(
  meetingId: string,
  transcriptId: string,
  sourceId: string,
  view: SourceView,
): string {
  return (
    `/meetings/${recordSegment(meetingId)}` +
    `/transcripts/${recordSegment(transcriptId)}` +
    `/sources/${recordSegment(sourceId)}/${view}`
  );
}

/**
 * The path of one passages page. Page one is the existing passages URL, so a
 * generated link back to it never grows a `/page/1` suffix; later pages carry
 * the canonical `/page/N` shape matched above.
 */
export function sourcePageHref(
  meetingId: string,
  transcriptId: string,
  sourceId: string,
  page: number,
): string {
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new MissingRecordError("No page for that path");
  }
  const base = sourceHref(meetingId, transcriptId, sourceId, "passages");
  return page === 1 ? base : `${base}/page/${page}`;
}

/**
 * The transcripts that belong to one meeting, in stored order. The snapshot's
 * transcript collection is optional: an absent collection is empty, so a
 * meeting with no transcripts (or a snapshot from before transcripts existed)
 * has an empty list rather than a failure.
 */
export function meetingTranscripts(snapshot: Snapshot, meetingId: string): readonly Transcript[] {
  const transcripts = snapshot.transcripts ?? [];
  return transcripts.filter((transcript) => transcript.meetingId === meetingId);
}

/**
 * The source list of a meeting's detail page: one entry for each committed
 * source of each of the meeting's transcripts, in stored order, with its stored
 * filename and format and the three read-only links. An empty list says so; the
 * meeting's own import action is already offered on the page, so the section
 * adds no second one. It never claims a source that is missing.
 */
export function meetingSourceSection(snapshot: Snapshot, meetingId: string): string {
  const transcripts = meetingTranscripts(snapshot, meetingId);
  const items: string[] = [];
  for (const transcript of transcripts) {
    for (const source of transcript.sources) {
      items.push(sourceListItem(meetingId, transcript.id, source));
    }
  }
  if (items.length === 0) {
    // An empty list says so; the meeting detail already offers the import form
    // in its header, so the section repeats no second import action.
    return [
      `<p>No transcript sources recorded yet.</p>`,
      `<p>${escapeHtml("A source appears here once a transcript is imported for this meeting.")}</p>`,
    ].join("\n");
  }
  return `<ul class="source-list rows">${items.join("")}</ul>`;
}

/** The human-readable name of each stored source format. */
const FORMAT_DESCRIPTIONS: Readonly<Record<TranscriptSource["format"], string>> = {
  paste: "Pasted text",
  txt: "Plain text",
  markdown: "Markdown document",
  docx: "Word document",
  pdf: "PDF document",
};

/**
 * The readable name of one stored source format, shown before the original
 * short code so sighted and assistive-technology users both read what the file
 * is. The lookup covers every stored format.
 */
function formatDescription(format: TranscriptSource["format"]): string {
  return FORMAT_DESCRIPTIONS[format];
}

/** One listed source: its stored filename, its format and its three views. */
function sourceListItem(meetingId: string, transcriptId: string, source: TranscriptSource): string {
  const views = (["original", "text", "passages"] as const)
    .map((view) => {
      const href = sourceHref(meetingId, transcriptId, source.id, view);
      const label = view === "original" ? "Download original" : view === "text" ? "Extracted text" : "Passages";
      return uiLink(href, label);
    })
    .join(" ");
  // One labelled row inside the source list-item hook the shared transcript
  // HTTP fixture reads, so the stored filename, its readable format and the
  // three read-only destinations stay reachable exactly as before. The row
  // carries its stored source id, so a reader can find one source by id and
  // read its filename, format and three destinations inside that row only; a
  // neighbouring source can never satisfy the check. The filename and the
  // format are their own labelled entries, and the three destinations follow
  // on a line of their own, so a row reads as labelled facts rather than one
  // run of text.
  return (
    `<li class="source-row row" data-source-id="${escapeHtml(source.id)}">` +
    `<dl class="source-facts">` +
    `<dt>Filename</dt><dd><span class="source-filename" data-source-filename>${escapeHtml(source.filename)}</span></dd>` +
    `<dt>Format</dt><dd><span class="source-format-label" data-source-format-label>${escapeHtml(formatDescription(source.format))}</span> ` +
    `(<span class="source-format" data-source-format>${escapeHtml(source.format)}</span>)</dd>` +
    `</dl><p class="source-views" data-source-views>${views}</p></li>`
  );
}

/** The decoded ids a source read resolves. */
interface SourceTarget {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceId: string;
  /** The meeting's engagement, which scopes the source read. */
  readonly engagementId: string;
}

function findRecord<T extends { readonly id: string }>(
  items: readonly T[],
  id: string,
  kind: string,
): T {
  const found = items.find((item) => item.id === id);
  if (found === undefined) throw new MissingRecordError(`No ${kind} with id ${JSON.stringify(id)}`);
  return found;
}

/**
 * Resolve the decoded meeting, transcript and source together before any
 * original is read. The meeting must exist; the transcript must belong to that
 * meeting; the source must belong to that transcript. A reference that names a
 * source of another meeting or transcript is a missing record (a 404), never a
 * read of the wrong source.
 */
export function resolveSourceTarget(
  snapshot: Snapshot,
  rawMeetingId: string,
  rawTranscriptId: string,
  rawSourceId: string,
): SourceTarget {
  const meetingId = decodeSegment(rawMeetingId);
  const transcriptId = decodeSegment(rawTranscriptId);
  const sourceId = decodeSegment(rawSourceId);
  const meeting = findRecord(snapshot.meetings, meetingId, "meeting");
  const transcript = findRecord(meetingTranscripts(snapshot, meeting.id), transcriptId, "transcript");
  const source = findRecord(transcript.sources, sourceId, "source");
  return { meetingId: meeting.id, transcriptId: transcript.id, sourceId: source.id, engagementId: meeting.engagementId };
}

/** The header-safe basename of a stored filename. */
export function headerSafeBasename(filename: string): string {
  // A header parameter value cannot carry controls, quotes, backslashes or the
  // separator characters a browser might interpret. Take the last path segment
  // a client may have supplied, turn any other character into a space, collapse
  // runs and drop leading and trailing dots and spaces, so the name cannot read
  // as a hidden or parent entry and never splits the quoted parameter.
  const segments = filename.split(/[\\/]/);
  let name = segments[segments.length - 1] ?? "";
  name = name.replace(/[^\x21-\x7e]/g, " ").replace(/["\\;=]/g, " ").replace(/\s+/g, " ");
  name = name.replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  return name === "" ? "download" : name;
}

/**
 * Build the binary answer for a source's original. Content-Length is the exact
 * byte length, and the attachment name is the header-safe basename so a stored
 * filename can never split or extend a response header. The result is the
 * shell's binary `RouteResult` shape (`binary: true`, a byte body).
 */
export function originalBytesResult(read: TranscriptSourceRead): OriginalBytesResponse {
  const bytes = new Uint8Array(read.originalBytes);
  const basename = headerSafeBasename(read.filename);
  return {
    status: 200,
    body: bytes,
    binary: true,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${basename}"`,
      "Content-Length": String(bytes.byteLength),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  };
}

/**
 * The location label a passage row shows, chosen by the source format, never by
 * the presence of a recorded page alone: a PDF names the page it recorded, and
 * a DOCX names the extracted block it came from (it has no page). A pasted or
 * plain-text source records no page, so it names none.
 */
function passageLocationText(passage: Passage, format: TranscriptSource["format"]): string {
  if (format === "pdf") return passage.page === undefined ? "" : `PDF page ${passage.page}`;
  if (format === "docx") return "Extracted block";
  return "";
}

/**
 * The stored metadata a passages page is measured, planned and rendered from:
 * the source's own identity, its header fields and its stored passages. A
 * verified `TranscriptSourceRead` satisfies it directly, and a snapshot caller
 * supplies only these fields, so planning a page needs neither the original
 * bytes nor a source read.
 */
interface PassageSourceMetadata {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceId: string;
  readonly filename: string;
  readonly format: TranscriptSource["format"];
  readonly passages: readonly Passage[];
}

/** One displayed quotation row: a whole passage or one of its continuations. */
interface PassageRow {
  readonly passage: Passage;
  /** The displayed half-open range, as absolute UTF-16 offsets in the source. */
  readonly start: number;
  readonly end: number;
  /** 1 for a whole passage or its first part; later parts are continuations. */
  readonly partIndex: number;
  readonly anchor: string;
  /**
   * The fragment ids of the continuation boundaries this row replaced: every
   * offset an earlier plan emitted as its own continuation anchor that now
   * falls inside this row. They are rendered as empty alias anchors, so a
   * bookmark saved against an older page still reaches the quotation text it
   * named.
   */
  readonly aliases: readonly string[];
  /** The row's exact UTF-8 size with the link used to measure it. */
  readonly bytes: number;
}

/**
 * The UTF-8 size one code point takes after `escapeHtml`: the exact length of
 * the entity it is replaced with, or its own UTF-8 length. The entity lengths
 * differ (`<` becomes four bytes, `"` six), so measuring them exactly avoids
 * over- or under-filling a page.
 */
function escapedByteLength(code: number): number {
  switch (code) {
    case 34: // "
      return 6; // &quot;
    case 38: // &
      return 5; // &amp;
    case 39: // '
      return 5; // &#39;
    case 60: // <
      return 4; // &lt;
    case 62: // >
      return 4; // &gt;
    default:
      break;
  }
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  if (code <= 0xffff) return 3;
  return 4;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Render one quotation row. The stored citation range and position are always
 * shown; a split passage also shows its own displayed range and names each part
 * after the first as a continuation. The fragment anchor is scoped to the
 * source and passage, so a bookmark reaches exactly this displayed row.
 */
function passageRowHtml(
  passage: Passage,
  format: TranscriptSource["format"],
  text: string,
  start: number,
  end: number,
  partIndex: number,
  anchor: string,
  linkHref: string,
  aliases: readonly string[] = [],
): string {
  const location = passageLocationText(passage, format);
  // Every fact of the row is one labelled entry in the same order it has
  // always been read in: the stored passage id, its citation range and source
  // offsets, the displayed range, the stored line and column, the
  // format-specific location and — for a split passage — which continuation
  // this row is. A reader therefore finds each fact under its own label
  // instead of inside one run of text, and each still carries its own marker.
  // Each value's own marker is an attribute of the element that holds it, and
  // the label is the row's `dt`, so the fixed markup stays no larger than the
  // row markup this reader measured before it was restyled (see
  // `legacyPassageRowHtml`).
  const facts = [
    `<dt>Id</dt><dd data-passage-id>${escapeHtml(passage.id)}</dd>`,
    `<dt>Range</dt><dd data-passage-offsets>${passage.range.start}–${passage.range.end} (UTF-16, start inclusive, end exclusive)</dd>`,
    `<dt>Cite</dt><dd data-passage-citation>${passage.range.start}–${passage.range.end}</dd>`,
    `<dt>Shown</dt><dd data-passage-displayed-range>${start}–${end} (UTF-16, start inclusive, end exclusive)</dd>`,
    `<dt>Line</dt><dd data-passage-position>line ${passage.location.line}, column ${passage.location.column}</dd>`,
    ...(location === "" ? [] : [`<dt>Where</dt><dd data-passage-location>${escapeHtml(location)}</dd>`]),
    ...(partIndex === 1 ? [] : [`<dt>Part</dt><dd data-passage-continuation>continuation ${partIndex}</dd>`]),
  ].join("");
  // The row's own markup is smaller than the row this reader measured before it
  // was restyled (`legacyPassageRowHtml`), which is what keeps every page and
  // continuation boundary where it was: see `planPassagePages`.
  return (
    `<li data-passage-row id="${escapeHtml(anchor)}">` +
    `<p data-passage-text>${escapeHtml(text)}</p>` +
    `<dl data-passage-facts>${facts}</dl>` +
    aliases.map((alias) => `<span class="passage-alias" data-passage-alias id="${escapeHtml(alias)}"></span>`).join("") +
    link(`${linkHref}#${encodeURIComponent(anchor)}`, "link to this passage", "passage-link ui-link") +
    `</li>`
  );
}

/**
 * The quotation row exactly as this reader measured it before it was restyled:
 * one unlabelled run of facts in a `p`. It is never served; it is the byte
 * accounting `planPassagePages` packs pages with, so every page and
 * continuation boundary that was emitted before the restyle is emitted again,
 * and the restyled row that is served is checked to fit inside its allowance.
 */
function legacyPassageRowHtml(
  passage: Passage,
  format: TranscriptSource["format"],
  text: string,
  start: number,
  end: number,
  partIndex: number,
  anchor: string,
  linkHref: string,
): string {
  const location = passageLocationText(passage, format);
  const meta = [
    `<span class="passage-id" data-passage-id>passage ${escapeHtml(passage.id)}</span>`,
    `<span class="offsets" data-passage-offsets>offsets ${passage.range.start}–${passage.range.end} (UTF-16, start inclusive, end exclusive)</span>`,
    `<span class="citation" data-passage-citation>citation range ${passage.range.start}–${passage.range.end}</span>`,
    `<span class="displayed-range" data-passage-displayed-range>displayed range ${start}–${end} (UTF-16, start inclusive, end exclusive)</span>`,
    `<span class="position" data-passage-position>line ${passage.location.line}, column ${passage.location.column}</span>`,
    ...(location === "" ? [] : [`<span class="location" data-passage-location>${escapeHtml(location)}</span>`]),
    ...(partIndex === 1 ? [] : [`<span class="continuation" data-passage-continuation>continuation ${partIndex}</span>`]),
    link(`${linkHref}#${encodeURIComponent(anchor)}`, "link to this passage", "passage-link ui-link"),
  ].join(" ");
  // This markup is byte-for-byte the row the reader emitted before the restyle,
  // class attributes included: it is the accounting every earlier continuation
  // boundary was measured with, so omitting one attribute would move a
  // published fragment to a different offset.
  return (
    `<li class="passage" data-passage-row id="${escapeHtml(anchor)}">` +
    `<p class="passage-text" data-passage-text>${escapeHtml(text)}</p>` +
    `<p class="passage-meta">${meta}</p></li>`
  );
}

/**
 * One legacy boundary of a stored passage: the source offset an earlier plan
 * emitted as its own continuation start. `planPassagePages` measures those
 * boundaries with the pre-restyle byte model once per source, and each served
 * row carries every legacy boundary that falls inside it as an alias fragment,
 * so a bookmark saved against an older page still reaches the quotation text it
 * named.
 */
interface LegacyBoundary {
  readonly start: number;
  readonly anchor: string;
}

/**
 * The continuation boundaries this reader emitted before it was restyled. They
 * are measured with one frozen byte model — the pre-restyle row
 * (`legacyPassageRowHtml`), header (`legacyPassagesHeader`) and pager against
 * the base document as rendered today, which is exactly the document the
 * restyle's own rules can be subtracted from. No page is served from this
 * model: it only names the offsets and fragments an earlier reader published, so
 * those destinations keep resolving whatever the restyled reader holds on its
 * pages. Neither allowance reads CSS: both are the page cap less the rendered
 * bytes of the base document they measure against.
 */
function legacyBoundaries(source: PassageSourceMetadata, meetingId: string, title: string, layout?: LayoutContext): readonly LegacyBoundary[] {
  const onePageLink = sourcePageHref(source.meetingId, source.transcriptId, source.sourceId, 1);
  const onePageBody = [legacyPassagesHeader(source, meetingId), `<ol class="passage-list" data-passage-list></ol>`].join("\n");
  const onePageBudget = PASSAGES_PAGE_MAX_BYTES - pageByteLength(title, onePageBody, layout);
  const boundaries: LegacyBoundary[] = [];
  if (onePageBudget > 0) {
    const rows = buildPassageRows(source, onePageLink, onePageBudget, [], legacyPassageRowHtml);
    const used = rows.reduce((total, row) => total + row.bytes, 0);
    if (rows.length <= PASSAGES_PAGE_MAX_ROWS && used <= onePageBudget) return [];
  }
  const placeholderLink = sourcePageHref(meetingId, source.transcriptId, source.sourceId, Number(PAGE_NUMBER_PLACEHOLDER));
  const pagedBaseBody = [
    legacyPassagesHeader(source, meetingId),
    `<ol class="passage-list" data-passage-list start="${PAGE_NUMBER_PLACEHOLDER}"></ol>`,
    placeholderPager(source, meetingId),
  ].join("\n");
  const rowBudget = PASSAGES_PAGE_MAX_BYTES - pageByteLength(title, pagedBaseBody, layout);
  if (rowBudget <= 0) return [];
  const rows = buildPassageRows(source, placeholderLink, rowBudget, [], legacyPassageRowHtml);
  for (const row of rows) {
    if (row.partIndex > 1) boundaries.push({ start: row.start, anchor: row.anchor });
  }
  return boundaries;
}

/**
 * Split the verified passages into measured rows that each fit `rowBudget`
 * UTF-8 bytes, at Unicode code point boundaries. A short passage is one row; a
 * long one is cut into continuations, each keeping the same stored passage id,
 * citation range and original location while carrying its own displayed range
 * and anchor.
 *
 * The accounting is the markup the page actually serves (`rowMarkup`): the same
 * function renders the measured row and the served row, so the plan and the
 * document cannot drift apart, and a page can never be planned larger than the
 * response it produces. The fixed markup and the escaped code-point costs are
 * measured without rendering the quotation text; only a selected page later
 * renders its text. `linkHref` is the link the rows will carry on the page
 * being measured, so the actual base-URL bookmark size decides a one-page fit.
 *
 * Every earlier continuation boundary of the same passage that falls inside a
 * row is carried on that row as an alias fragment (`boundaries`), marked where
 * the row is rendered.
 */
/**
 * The earlier continuation anchors a row covers: every legacy boundary offset
 * strictly inside the row's displayed range, so a bookmark saved against an
 * older page lands in the row that now holds that text. A boundary at the row's
 * own start is already the row's own fragment.
 */
function legacyAliases(
  boundaries: readonly LegacyBoundary[],
  start: number,
  end: number,
): readonly string[] {
  return boundaries
    .filter((boundary) => boundary.start > start && boundary.start < end)
    .map((boundary) => boundary.anchor);
}

/**
 * The compatibility accounting for the previously published continuation
 * boundaries a row reaches: every legacy boundary offset after the row's own
 * start and up to and including its end. This is the set the earlier reader
 * measured its rows with, so under an unchanged layout the split positions stay
 * exactly where they were published; it is never emitted, because a boundary at
 * the row's end is already the next row's own fragment (`legacyAliases` owns
 * what is emitted, and is always a subset of this accounting).
 */
function legacyAccountedAliases(
  boundaries: readonly LegacyBoundary[],
  start: number,
  end: number,
): readonly string[] {
  return boundaries
    .filter((boundary) => boundary.start > start && boundary.start <= end)
    .map((boundary) => boundary.anchor);
}

function buildPassageRows(
  source: PassageSourceMetadata,
  linkHref: string,
  rowBudget: number,
  boundaries: readonly LegacyBoundary[] = [],
  rowMarkup: typeof passageRowHtml = passageRowHtml,
): readonly PassageRow[] {
  const rows: PassageRow[] = [];
  for (const passage of source.passages) {
    const baseAnchor = passageAnchorId(source.sourceId, passage.id);
    const sourceStart = passage.range.start;
    let relativeStart = 0;
    let partIndex = 1;
    while (relativeStart < passage.text.length) {
      const start = sourceStart + relativeStart;
      const anchor = partIndex === 1 ? baseAnchor : `${baseAnchor}--${start.toString(16)}`;
      // Measure the fixed part of this row against the passage's largest end
      // offset, so the actual (never longer) displayed range cannot grow it.
      const fixed = rowMarkup(
        passage,
        source.format,
        "",
        start,
        passage.range.end,
        partIndex,
        anchor,
        linkHref,
      );
      const textAllowance = rowBudget - Buffer.byteLength(fixed, "utf8");
      let relativeEnd = relativeStart;
      let escapedBytes = 0;
      while (relativeEnd < passage.text.length) {
        const code = passage.text.codePointAt(relativeEnd) ?? 0;
        const width = code > 0xffff ? 2 : 1;
        const cost = escapedByteLength(code);
        if (relativeEnd > relativeStart && escapedBytes + cost > textAllowance) break;
        escapedBytes += cost;
        relativeEnd += width;
      }
      // Every earlier continuation boundary this row covers stays a reachable
      // fragment, marked on the row that holds its text.
      let end = sourceStart + relativeEnd;
      let aliases = legacyAliases(boundaries, start, end);
      // Measured with the previously published boundary accounting, so the row
      // sizes — and therefore every split position — stay where the earlier
      // reader put them; the emitted alias set is never wider than this.
      let accounted = legacyAccountedAliases(boundaries, start, end);
      // The exact row size is the fixed markup with its actual displayed range,
      // its alias fragments and the escaped text cost, so no quotation text is
      // rendered here and nothing rendered can grow the row past its allowance.
      let bytes =
        Buffer.byteLength(
          rowMarkup(passage, source.format, "", start, end, partIndex, anchor, linkHref, accounted),
          "utf8",
        ) + escapedBytes;
      // The fixed measurement above should already bound the row. If a stored
      // passage id or source id makes the metadata unusually large, shorten the
      // text further without ever splitting a surrogate pair.
      while (bytes > rowBudget && relativeEnd - relativeStart > 1) {
        const lastStart =
          isLowSurrogate(passage.text.charCodeAt(relativeEnd - 1)) &&
          isHighSurrogate(passage.text.charCodeAt(relativeEnd - 2))
            ? relativeEnd - 2
            : relativeEnd - 1;
        if (lastStart <= relativeStart) break;
        escapedBytes -= escapedByteLength(passage.text.codePointAt(lastStart) ?? 0);
        relativeEnd = lastStart;
        end = sourceStart + relativeEnd;
        aliases = legacyAliases(boundaries, start, end);
        accounted = legacyAccountedAliases(boundaries, start, end);
        bytes =
          Buffer.byteLength(
            rowMarkup(passage, source.format, "", start, end, partIndex, anchor, linkHref, accounted),
            "utf8",
          ) + escapedBytes;
      }
      rows.push({
        passage,
        start,
        end,
        partIndex,
        anchor,
        aliases,
        bytes,
      });
      relativeStart = relativeEnd;
      partIndex += 1;
    }
  }
  return rows;
}

/** Greedily pack rows into pages of at most the row and byte allowances. */
function paginateRows(
  rows: readonly PassageRow[],
  rowBudget: number,
): readonly (readonly PassageRow[])[] {
  const pages: PassageRow[][] = [];
  let pageRows: PassageRow[] = [];
  let pageBytes = 0;
  for (const row of rows) {
    if (
      pageRows.length > 0 &&
      (pageRows.length >= PASSAGES_PAGE_MAX_ROWS || pageBytes + row.bytes > rowBudget)
    ) {
      pages.push(pageRows);
      pageRows = [];
      pageBytes = 0;
    }
    pageRows.push(row);
    pageBytes += row.bytes;
  }
  if (pageRows.length > 0) pages.push(pageRows);
  if (pages.length === 0) pages.push([]);
  return pages;
}

function passagesHeader(source: PassageSourceMetadata, meetingId: string): string {
  const textHref = sourceHref(meetingId, source.transcriptId, source.sourceId, "text");
  const originalHref = sourceHref(meetingId, source.transcriptId, source.sourceId, "original");
  // Every fact of the header is one labelled entry, so the stored filename and
  // its readable format are never read as one repeated run of text. The
  // labelled header is a little smaller than the header this reader measured
  // before it was restyled (`legacyPassagesHeader`), so a source whose page fit
  // the cap then still fits it now.
  return [
    `<dl data-passages-source>` +
      `<dt>Source</dt><dd data-source-filename>${escapeHtml(source.filename)}</dd>` +
      `<dt>Format</dt><dd data-source-format-label>${escapeHtml(formatDescription(source.format))}</dd>` +
      `<dd data-source-format>${escapeHtml(source.format)}</dd></dl>`,
    `<p data-passages-views>${uiLink(textHref, "Extracted text")} · ${uiLink(originalHref, "Download original")}</p>`,
  ].join("\n");
}

/**
 * The source header exactly as this reader measured it before it was restyled.
 * It is never served; `planPassagePages` measures with it, so a source whose
 * page fit the byte cap before the restyle fits it afterwards too and keeps the
 * page and continuation boundaries it already had.
 */
function legacyPassagesHeader(source: PassageSourceMetadata, meetingId: string): string {
  const textHref = sourceHref(meetingId, source.transcriptId, source.sourceId, "text");
  const originalHref = sourceHref(meetingId, source.transcriptId, source.sourceId, "original");
  return [
    `<p data-passages-source>Source: <span data-source-filename>${escapeHtml(source.filename)}</span> ` +
      `<span data-source-format-label>${escapeHtml(formatDescription(source.format))}</span> (` +
      `<span data-source-format>${escapeHtml(source.format)}</span>)</p>`,
    `<p data-passages-views>${uiLink(textHref, "Extracted text")} · ${uiLink(originalHref, "Download original")}</p>`,
  ].join("\n");
}

function passagesPager(
  source: PassageSourceMetadata,
  meetingId: string,
  page: number,
  finalPage: number,
  firstRow: number,
  lastRow: number,
  totalRows: number,
): string {
  if (finalPage <= 1) return "";
  const previous =
    page > 1
      ? `<a rel="prev" href="${escapeHtml(sourcePageHref(meetingId, source.transcriptId, source.sourceId, page - 1))}" class="ui-link">Previous</a>`
      : "";
  const next =
    page < finalPage
      ? `<a rel="next" href="${escapeHtml(sourcePageHref(meetingId, source.transcriptId, source.sourceId, page + 1))}" class="ui-link">Next</a>`
      : "";
  return (
    `<nav class="pager" data-passages-pager aria-label="Passages pages">${previous}` +
    `<span class="page-number" data-page-number>Page ${page} of ${finalPage}</span>` +
    `<span class="page-range" data-page-range>Rows ${firstRow}–${lastRow} of ${totalRows}</span>${next}</nav>`
  );
}

/** A deliberately maximal pager, used only while measuring a page's chrome. */
function placeholderPager(source: PassageSourceMetadata, meetingId: string): string {
  const href = sourcePageHref(
    meetingId,
    source.transcriptId,
    source.sourceId,
    Number(PAGE_NUMBER_PLACEHOLDER),
  );
  const longest = PAGE_NUMBER_PLACEHOLDER;
  return (
    `<nav class="pager" data-passages-pager aria-label="Passages pages">` +
    `<a rel="prev" href="${escapeHtml(href)}" class="ui-link">Previous</a>` +
    `<span class="page-number" data-page-number>Page ${longest} of ${longest}</span>` +
    `<span class="page-range" data-page-range>Rows ${longest}–${longest} of ${longest}</span>` +
    `<a rel="next" href="${escapeHtml(href)}" class="ui-link">Next</a></nav>`
  );
}

function passagesBody(
  source: PassageSourceMetadata,
  meetingId: string,
  rows: readonly PassageRow[],
  page: number,
  finalPage: number,
  firstRow: number,
  totalRows: number,
): string {
  const linkHref = sourcePageHref(meetingId, source.transcriptId, source.sourceId, page);
  const listStart = firstRow === 1 ? "" : ` start="${firstRow}"`;
  const listMark = `<ol class="passage-list" data-passage-list${listStart}>`;
  const items = rows
    .map((row) => {
      const text = row.passage.text.slice(
        row.start - row.passage.range.start,
        row.end - row.passage.range.start,
      );
      return passageRowHtml(
        row.passage,
        source.format,
        text,
        row.start,
        row.end,
        row.partIndex,
        row.anchor,
        linkHref,
        row.aliases,
      );
    })
    .join("");
  return [
    passagesHeader(source, meetingId),
    `${listMark}${items}</ol>`,
    passagesPager(source, meetingId, page, finalPage, firstRow, firstRow + rows.length - 1, totalRows),
  ]
    .filter((part) => part !== "")
    .join("\n");
}

function pageByteLength(title: string, body: string, layout?: LayoutContext): number {
  const page = layout === undefined ? renderPage(title, body) : renderPage(title, body, layout);
  return Buffer.byteLength(page.html, "utf8");
}

/**
 * Render one bounded page of a source's passages. Page one is served at the
 * existing passages URL; later pages are `/page/N`. The rows are measured and
 * selected before any quotation text is rendered: one page holds at most 20
 * rows and the complete document, including the shared layout, pager, visible
 * row range and source header, stays within 256 KiB of UTF-8. A passage longer
 * than the allowance is split at code point boundaries into continuations that
 * preserve every quoted character. A page outside the final page, or an invalid
 * page number, names no record.
 */
/**
 * One planned passages document: the pages the reader actually serves, in
 * order, and the total number of displayed rows across them.
 */
export interface PassagesPlan {
  readonly pages: readonly (readonly PassageRow[])[];
  readonly totalRows: number;
  /** True when the whole source fit the single, unlinked page. */
  readonly singlePage: boolean;
}

/**
 * Plan the pages the reader serves for one source: the single page a source
 * that fits exactly keeps, or the paged document measured against the maximal
 * pager. Both branches measure the source header, the rendered layout, the
 * escaped UTF-8 costs, the code-point splits and the greedy packing exactly as
 * the served pages do, so a caller that plans once sees the reader's own
 * pagination. The canonical page-one path is used while measuring, because the
 * shared layout derives the same navigation and ancestry for every page of
 * that source.
 */
function planPassagePages(
  source: PassageSourceMetadata,
  meetingId: string,
  title: string,
  layout?: LayoutContext,
): PassagesPlan {
  // The earlier reader's continuation boundaries, so every fragment it
  // published is still a destination on the page that now holds its text.
  const boundaries = legacyBoundaries(source, meetingId, title, layout);
  // First test the whole source against a one-page document with no pager, using
  // the actual page-one base URL for every bookmark. An exactly fitting source
  // therefore keeps its single, unlinked page. Every measurement here is the
  // markup the page actually serves — the same header, row and shell — so the
  // plan and the served response cannot disagree.
  const onePageLink = sourcePageHref(source.meetingId, source.transcriptId, source.sourceId, 1);
  const onePageBody = [passagesHeader(source, meetingId), `<ol class="passage-list" data-passage-list></ol>`].join("\n");
  const onePageBudget = PASSAGES_PAGE_MAX_BYTES - pageByteLength(title, onePageBody, layout);
  if (onePageBudget > 0) {
    const rows = buildPassageRows(source, onePageLink, onePageBudget, boundaries);
    const used = rows.reduce((total, row) => total + row.bytes, 0);
    if (rows.length <= PASSAGES_PAGE_MAX_ROWS && used <= onePageBudget) {
      return { pages: [rows], totalRows: rows.length, singlePage: true };
    }
  }

  // A paged source is measured against a pager carrying both links, the longest
  // page-number spelling and the longest visible row range, so every real page's
  // fixed chrome is bounded. Rows use the longest bookmark link while they are
  // selected, so a real page link can only make the document smaller.
  const placeholderLink = sourcePageHref(
    meetingId,
    source.transcriptId,
    source.sourceId,
    Number(PAGE_NUMBER_PLACEHOLDER),
  );
  const pagedBaseBody = [
    passagesHeader(source, meetingId),
    `<ol class="passage-list" data-passage-list start="${PAGE_NUMBER_PLACEHOLDER}"></ol>`,
    placeholderPager(source, meetingId),
  ].join("\n");
  const rowBudget = PASSAGES_PAGE_MAX_BYTES - pageByteLength(title, pagedBaseBody, layout);
  if (rowBudget <= 0) {
    throw new Error("The passages page cannot fit its shared layout within the page limit");
  }
  const rows = buildPassageRows(source, placeholderLink, rowBudget, boundaries);
  return { pages: paginateRows(rows, rowBudget), totalRows: rows.length, singlePage: false };
}

/**
 * The plan cache for one route table's passages reads, keyed by the source and
 * the rendered layout that set its byte budget. Planning measures the whole
 * source text, so a page request reuses the plan the same request would have
 * built instead of measuring the passages again; a source's stored id carries
 * its canonical and original hashes, so an edited source always misses.
 */
const PLAN_CACHE_LIMIT = 8;

function planCacheKey(
  source: PassageSourceMetadata,
  meetingId: string,
  title: string,
  layout?: LayoutContext,
): string {
  return [
    meetingId,
    source.meetingId,
    source.transcriptId,
    source.sourceId,
    source.format,
    source.passages.length,
    title,
    layout === undefined ? "" : JSON.stringify(layout),
  ].join("\u0000");
}

/**
 * Plan a source's pages once per route table, reusing the plan for the page
 * requests that measure against the same source and layout. The returned plan
 * is immutable, so a later request never mutates what an earlier one measured.
 */
export function cachedPassagePlan(
  cache: Map<string, PassagesPlan>,
  read: PassageSourceMetadata,
  meetingId: string,
  title: string,
  layout?: LayoutContext,
): PassagesPlan {
  const key = planCacheKey(read, meetingId, title, layout);
  const held = cache.get(key);
  if (held !== undefined) return held;
  const plan = planPassagePages(read, meetingId, title, layout);
  if (cache.size >= PLAN_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, plan);
  return plan;
}

/**
 * A verified source's requested passages page lying beyond the last page its
 * current layout produces, whether the source fits a single page or spans
 * several. It stays a `MissingRecordError`, so the shell's ordinary 404
 * handling is unchanged; an invalid page number, an unresolved reference and a
 * failed verification keep their own errors.
 */
export class PassagePageMissingError extends MissingRecordError {
  constructor(message: string) {
    super(message);
    this.name = "PassagePageMissingError";
  }
}

export function passagesSection(
  read: TranscriptSourceRead,
  meetingId: string,
  options: { readonly page?: number; readonly layout?: LayoutContext; readonly planCache?: Map<string, PassagesPlan> } = {},
): {
  readonly title: string;
  readonly body: string;
  readonly page: number;
  readonly finalPage: number;
} {
  const page = options.page ?? 1;
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new MissingRecordError("No page for that path");
  }
  const title = "Passages";
  const plan =
    options.planCache === undefined
      ? planPassagePages(read, meetingId, title, options.layout)
      : cachedPassagePlan(options.planCache, read, meetingId, title, options.layout);
  const finalPage = plan.pages.length;
  if (plan.singlePage && page > 1) {
    throw new PassagePageMissingError("No page for that path");
  }
  if (page > finalPage) {
    throw new PassagePageMissingError(`No page ${page} of ${finalPage} for that source`);
  }
  let firstRow = 1;
  for (let index = 0; index < page - 1; index += 1) firstRow += plan.pages[index]?.length ?? 0;
  return {
    title,
    body: passagesBody(read, meetingId, plan.pages[page - 1] ?? [], page, finalPage, firstRow, plan.totalRows),
    page,
    finalPage,
  };
}

/**
 * The reader's own URLs for a batch of stored passages of one source.
 *
 * A caller that already has stored passage ids asks where the reader will show
 * each one. The answer is planned once, from snapshot metadata alone: the
 * meeting, the transcript that belongs to it and the source within that
 * transcript are resolved, the canonical page-one path supplies the shared
 * layout, and the same planner that renders the reader's pages measures and
 * packs the rows, so a link always names the page holding the passage's first
 * displayed row and that row's own bookmark. Neither the original bytes nor a
 * rendered page body is read or parsed here; the reader still verifies the
 * original before it serves any view.
 *
 * The requested ids are deduplicated, and an empty request returns an empty map
 * immediately. An unresolved meeting, transcript or source chain, or a batch
 * naming no stored passage of that source, also yields an empty map: a target
 * that cannot be reached gets no link. Entries are in reader order, and each is
 * `sourcePageHref(..., actualPage) + '#' + encodeURIComponent(passageAnchorId(...))`,
 * using the existing segment codec, so page one uses the base `/passages` URL.
 */
export function passageSearchLinks(
  snapshot: Snapshot,
  meetingId: string,
  transcriptId: string,
  sourceId: string,
  passageIds: readonly string[],
): ReadonlyMap<string, string> {
  const links = new Map<string, string>();
  const wanted = new Set(passageIds);
  if (wanted.size === 0) return links;
  const meeting = snapshot.meetings.find((candidate) => candidate.id === meetingId);
  if (meeting === undefined) return links;
  const transcript = (snapshot.transcripts ?? []).find(
    (candidate) => candidate.meetingId === meeting.id && candidate.id === transcriptId,
  );
  if (transcript === undefined) return links;
  const source = transcript.sources.find((candidate) => candidate.id === sourceId);
  if (source === undefined) return links;
  if (!source.passages.some((passage) => wanted.has(passage.id))) return links;
  const layout = layoutContextFor(sourcePageHref(meeting.id, transcript.id, source.id, 1), snapshot);
  const metadata: PassageSourceMetadata = {
    meetingId: meeting.id,
    transcriptId: transcript.id,
    sourceId: source.id,
    filename: source.filename,
    format: source.format,
    passages: source.passages,
  };
  const plan = planPassagePages(metadata, meeting.id, "Passages", layout);
  for (const bookmark of plannedBookmarks(metadata, plan, meeting.id)) {
    // Only a passage's first displayed row carries its bookmark; a continuation
    // row is not where the passage starts.
    if (bookmark.row.partIndex !== 1 || !wanted.has(bookmark.row.passage.id)) continue;
    links.set(bookmark.row.passage.id, bookmark.destination);
  }
  return links;
}

/** One planned row with the reader page it falls on and its own bookmark. */
interface PlannedBookmark {
  /** The 1-based reader page holding that row. */
  readonly page: number;
  readonly row: PassageRow;
  /** The canonical destination `sourcePageHref(..., page) + '#' + anchor`. */
  readonly destination: string;
}

/**
 * Every planned row of one source in reader order, each with the canonical
 * bookmark its own page and anchor produce. Page one keeps the base `/passages`
 * URL, so a bookmark never grows a `/page/1` suffix.
 */
function plannedBookmarks(
  source: PassageSourceMetadata,
  plan: PassagesPlan,
  meetingId: string,
): readonly PlannedBookmark[] {
  const bookmarks: PlannedBookmark[] = [];
  for (const [index, rows] of plan.pages.entries()) {
    const href = sourcePageHref(meetingId, source.transcriptId, source.sourceId, index + 1);
    for (const row of rows) {
      bookmarks.push({
        page: index + 1,
        row,
        destination: `${href}#${encodeURIComponent(row.anchor)}`,
      });
    }
  }
  return bookmarks;
}

/**
 * The row a saved passage identity selects: a base identity names the stored
 * passage's first displayed row, and a continuation offset names the one row
 * whose half-open displayed range holds that absolute UTF-16 offset. A row that
 * ends at the offset does not own it, and the row's current anchor is returned
 * even when it differs from the saved one.
 */
function selectPassageBookmark(
  bookmarks: readonly PlannedBookmark[],
  passageId: string,
  offset?: number,
): PlannedBookmark | undefined {
  for (const bookmark of bookmarks) {
    if (bookmark.row.passage.id !== passageId) continue;
    if (offset === undefined) {
      if (bookmark.row.partIndex === 1) return bookmark;
      continue;
    }
    if (bookmark.row.start <= offset && offset < bookmark.row.end) return bookmark;
  }
  return undefined;
}

/**
 * The fragment anchor of one passage. It is built from the source and passage
 * ids only, so an anchor is scoped to its source and two sources of one
 * transcript cannot collide. Each id's exact code units are written as four
 * lowercase hex digits each (`unitHex`), which is lossless and collision-free:
 * no two distinct stored passage ids, including `p.1`/`p_1` and supplementary
 * characters, share an anchor, and every character round-trips. The result is
 * a safe HTML `id` value.
 */
export function passageAnchorId(sourceId: string, passageId: string): string {
  return `passage-${unitHex(sourceId)}-${unitHex(passageId)}`;
}

/**
 * A saved passage identity as a resolver path segment carries it: the base
 * anchor and an optional continuation offset. Each identity is a nonempty run
 * of four-digit lowercase hexadecimal code units; the offset is a positive safe
 * integer in canonical lowercase hexadecimal without leading zeroes. The
 * complete spelling is matched, never percent-decoded, so every other form
 * names no passage.
 */
interface ParsedPassageAnchor {
  readonly base: string;
  readonly offset?: number;
}

function parsePassageAnchor(raw: string): ParsedPassageAnchor | null {
  const match = /^(passage-(?:[0-9a-f]{4})+-(?:[0-9a-f]{4})+)(?:--([1-9a-f][0-9a-f]*))?$/.exec(raw);
  if (match === null) return null;
  const base = match[1];
  const offsetHex = match[2];
  if (offsetHex === undefined) return { base };
  const offset = Number.parseInt(offsetHex, 16);
  // The canonical-form check refuses an unsafe integer and any spelling the
  // number cannot reproduce exactly, so an offset is always positive and exact.
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset.toString(16) !== offsetHex) return null;
  return { base, offset };
}

/**
 * The source route table: the original, text and passages GETs of the fixed
 * source paths. Every slot is GET-only; the shell refuses a POST before any
 * handler runs. The routes read no request path themselves: the shell matched
 * the exact source shape and passes the raw segment ids, so a path outside the
 * shape never reaches a handler.
 */
export interface TranscriptSourceRoutes {
  readonly original: { readonly get: TranscriptSourceRoute };
  readonly text: { readonly get: TranscriptSourceRoute };
  readonly passages: { readonly get: TranscriptSourceRoute };
}

/** What a source route may read from an accepted request: the matched raw ids. */
export interface TranscriptSourceRequest {
  readonly method: "GET";
  /** The still-encoded meeting id of the matched path. */
  readonly meetingId: string;
  /** The still-encoded transcript id of the matched path. */
  readonly transcriptId: string;
  /** The still-encoded source id of the matched path. */
  readonly sourceId: string;
  /** The requested passages page; page one when absent. */
  readonly page?: number;
  /** The saved passage identity of a resolver path, still undecoded. */
  readonly resolveAnchor?: string;
}

/** The binary original answer: exact bytes and a header-safe attachment name. */
export interface OriginalBytesResponse {
  readonly status: number;
  readonly body: Uint8Array;
  readonly headers: Readonly<Record<string, string>>;
  /** Marks the result as the shell's binary body, sent exactly as returned. */
  readonly binary: true;
}

/** A guarded source route; `render` runs only after the request checks pass. */
export interface TranscriptSourceRoute {
  readonly method: "GET";
  render(
    request: TranscriptSourceRequest,
  ): Promise<
    | OriginalBytesResponse
    | { readonly status: number; readonly body: string; readonly headers?: Readonly<Record<string, string>> }
    | Page
    | Redirect
  >;
}

/**
 * Build the source routes over the application's single owned store. The
 * transcript service is borrowed on demand from the same open store
 * (`transcriptService(store)`) and is built only when a source read first needs
 * it, so registering the routes and showing a meeting needs nothing beyond the
 * snapshot every page already reads. A read resolves all three records from the
 * snapshot first, then reads the original scoped to the meeting's engagement;
 * a referenced original that cannot be read or verified leaves the handler as
 * the service's `PersistenceError`, which the shell answers with its generic
 * 500 for the original, the text and the passages alike.
 *
 * The text answer and the passages page are the shell's own shapes: a plain
 * text result keeps the shell's text Content-Type and no-store policy, and the
 * passages page is the existing `renderPage` helper's result, wrapped in the
 * same shared layout the shell would have built. The page is selected with that
 * layout's exact size accounted for before any row is rendered.
 */
export function transcriptSourceRoutes(store: Store): TranscriptSourceRoutes {
  const snapshot = (): Snapshot => store.snapshot();
  let service: TranscriptStore | null = null;
  const borrow = (): TranscriptStore => (service ??= transcriptService(store));
  // One plan cache per route table, so repeated page reads of the same source
  // measure its passages once instead of once per request.
  const planCache = new Map<string, PassagesPlan>();

  /**
   * The resolved reference and its verified read, or a 404 before any read. The
   * three records are resolved together from one snapshot; a reference that
   * matches none of them is a `MissingRecordError` and no original is touched.
   */
  async function readFor(request: TranscriptSourceRequest): Promise<TranscriptSourceRead> {
    // A malformed escape or a mismatched reference names no source; the thrown
    // `MissingRecordError` is the shell's 404 and no read is attempted.
    const target = resolveSourceTarget(snapshot(), request.meetingId, request.transcriptId, request.sourceId);
    return await borrow().readSource(target.transcriptId, target.sourceId, target.engagementId);
  }

  /**
   * Resolve one saved passage identity: the verified source read supplies the
   * stored passages and the current plan, the complete base anchor selects the
   * stored passage, the optional offset selects the row holding that text, and
   * the redirect names that row's own bookmark. Every miss is a
   * `MissingRecordError` (a 404), while a referenced original that fails
   * verification keeps the read's own `PersistenceError` (a generic 500).
   */
  async function resolvePassage(request: TranscriptSourceRequest): Promise<Redirect> {
    const anchor = parsePassageAnchor(request.resolveAnchor ?? "");
    if (anchor === null) throw new MissingRecordError("No record for that path");
    const read = await readFor(request);
    const passage = read.passages.find(
      (candidate) => passageAnchorId(read.sourceId, candidate.id) === anchor.base,
    );
    if (passage === undefined) throw new MissingRecordError("No passage for that anchor");
    const offset = anchor.offset;
    if (offset !== undefined) {
      // A continuation offset names text strictly inside the stored passage at
      // a Unicode code point boundary: the stored endpoints are the passage's
      // own base bookmark and a split surrogate pair names no text.
      if (!(passage.range.start < offset && offset < passage.range.end)) {
        throw new MissingRecordError("No passage text at that offset");
      }
      const relative = offset - passage.range.start;
      if (
        isLowSurrogate(passage.text.charCodeAt(relative)) &&
        isHighSurrogate(passage.text.charCodeAt(relative - 1))
      ) {
        throw new MissingRecordError("No passage text at that offset");
      }
    }
    // The layout is the canonical page-one source path's, shared by every page
    // of the source, and the bounded plan cache keeps repeated lookups from
    // measuring the passages again.
    const layout = layoutContextFor(
      sourcePageHref(read.meetingId, read.transcriptId, read.sourceId, 1),
      snapshot(),
    );
    const plan = cachedPassagePlan(planCache, read, read.meetingId, "Passages", layout);
    const selected = selectPassageBookmark(plannedBookmarks(read, plan, read.meetingId), passage.id, offset);
    if (selected === undefined) throw new MissingRecordError("No page for that passage");
    return redirect(selected.destination);
  }

  const get = (view: SourceView): TranscriptSourceRoute => ({
    method: "GET",
    async render(request) {
      if (view === "passages" && request.resolveAnchor !== undefined) {
        return await resolvePassage(request);
      }
      const read = await readFor(request);
      if (view === "original") return originalBytesResult(read);
      if (view === "text") {
        // The exact extracted text as UTF-8, with no added newline; the shell
        // sends it as plain text with its own Content-Type and no-store policy.
        return { status: 200, body: read.extractedText };
      }
      const pageNumber = request.page ?? 1;
      // The layout is the same one the shell builds for this canonical page, so
      // its exact UTF-8 size is available before the rows are selected. Page one
      // keeps the existing passages URL; later pages use the canonical /page/N.
      const layout = layoutContextFor(
        sourcePageHref(read.meetingId, read.transcriptId, read.sourceId, pageNumber),
        snapshot(),
      );
      const section = passagesSection(read, read.meetingId, { page: pageNumber, layout, planCache });
      // The existing `renderPage` helper's page and its own headers, with
      // `nosniff` added on this page only; the shell forwards page headers and
      // sets Content-Type and no-store itself.
      const page = renderPage(section.title, section.body, layout);
      return { ...page, headers: { ...page.headers, "X-Content-Type-Options": "nosniff" } };
    },
  });

  return {
    original: { get: get("original") },
    text: { get: get("text") },
    passages: { get: get("passages") },
  };
}

