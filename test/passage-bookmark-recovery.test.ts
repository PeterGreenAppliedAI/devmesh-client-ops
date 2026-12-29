/**
 * Browser recovery of saved passage bookmarks when the live reader changes its
 * pagination, and the recoverable vanished-page answer.
 *
 * Every HTTP example starts a real loopback server over an on-disk synthetic
 * workspace with an injected clock, and each browser case drives the provided
 * Chromium through the shared `browserStyles()` live-page fixture. The saved
 * href is captured before the state changes and is kept unchanged during the
 * exercise: a person who copied the link from Search or `link to this passage`
 * never edits it. The final document is read through the `data-passage-*`
 * markers and `test/transcript-page.ts`, the Search source link through
 * `readSearch` from `test/collection-page.ts`, and the active timer through the
 * bar's own `data-timer` markers.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { request as rawRequestModule } from "node:http";
import type { BrowserPage } from "./browser-styles.ts";
import { browserStyles, closeBrowser } from "./browser-styles.ts";
import { readSearch } from "./collection-page.ts";
import {
  exactText,
  readTranscript,
} from "./transcript-page.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";
import { PAGE_HEADERS, layoutScripts, pageHeadersFor, renderPage, trustedScriptHash, trustedScriptTags, type TrustedScriptName } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { layoutContextFor } from "../src/layout.ts";
import { PASSAGE_BOOKMARK_SCRIPT } from "../src/passage-bookmark-script.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Snapshot, type Store } from "../src/store.ts";
import { timerContextFor, type TimerContext } from "../src/timer-bar.ts";
import { ORIGINALS_DIRECTORY } from "../src/transcript-files.ts";
import { transcriptService, type TranscriptSourceRead } from "../src/transcript-store.ts";
import { sourcePageHref, passageAnchorId, passagesSection } from "../src/transcript-source-pages.ts";
import {
  get,
  meetingSourceRows,
  send,
  unescapeHtml,
} from "./fixtures/transcript-http.ts";

// ---------------------------------------------------------------------------
// Workspace and browser fixtures
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(async () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  await closeBrowser();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "passage-bookmark-recovery-"));
  roots.push(dir);
  return dir;
}

const browserFixture = browserStyles();
const VIEWPORT = { width: 1366, theme: "light" } as const;

/** One controllable clock, advanced only by the test. */
interface Clock {
  now: Date;
  readonly at: () => Date;
}

function clockAt(iso: string): Clock {
  const clock: Clock = {
    now: new Date(iso),
    at: () => new Date(clock.now.getTime()),
  };
  return clock;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  readonly directory: string;
  readonly clock: Clock;
  close(): Promise<void>;
}

/** Start the real application over a real on-disk store on an ephemeral port. */
async function running(clock: Clock, dir?: string): Promise<Running> {
  const directory = dir ?? tempDir();
  const store = await openStore(directory, { now: clock.at });
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now: clock.at }) });
  return {
    origin: server.origin,
    store,
    directory,
    clock,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

/** Client `Acme`, engagement `Eng` and meeting `Links` dated 2026-09-09. */
async function exampleMeeting(store: Store): Promise<{ meetingId: string; engagementId: string; clientId: string }> {
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Eng" });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Links",
    date: "2026-09-09",
    notes: "Notes.",
  });
  return { meetingId: meeting.id, engagementId: engagement.id, clientId: client.id };
}

const EXAMPLE_TEXT = "A".repeat(234_000) + "\n\nCobaltfinch approved.";

/** Import one source and return its stored identity and the reader's path. */
async function importExample(
  server: Running,
  meetingId: string,
  text = EXAMPLE_TEXT,
): Promise<{ transcriptId: string; sourceId: string; passagesPath: string }> {
  const imported = await transcriptService(server.store).importTranscript(
    { kind: "paste", text },
    { meetingId },
  );
  const sourceId = imported.sourceIds[imported.sourceIds.length - 1];
  return {
    transcriptId: imported.transcript.id,
    sourceId,
    passagesPath: sourcePageHref(meetingId, imported.transcript.id, sourceId, 1),
  };
}

/** The raw fragment spelling rebuilt from the stored ids alone. */
function baseAnchor(sourceId: string, passageId: string): string {
  const unitHex = (value: string): string => {
    let hex = "";
    for (let index = 0; index < value.length; index += 1) {
      hex += value.charCodeAt(index).toString(16).padStart(4, "0");
    }
    return hex;
  };
  return `passage-${unitHex(sourceId)}-${unitHex(passageId)}`;
}

/** The stored source of one transcript. */
function storedSource(snapshot: Snapshot, transcriptId: string, sourceId: string) {
  const transcript = (snapshot.transcripts ?? []).find((candidate) => candidate.id === transcriptId);
  const source = transcript?.sources.find((candidate) => candidate.id === sourceId);
  assert.ok(transcript !== undefined && source !== undefined, `stored source ${sourceId}`);
  return source!;
}

/** The stored second passage's base bookmark, with the timer stopped. */
function savedSecondPassage(server: Running, source: { readonly sourceId: string }, transcriptId: string, P: string): string {
  const snapshot = server.store.snapshot();
  const stored = storedSource(snapshot, transcriptId, source.sourceId);
  assert.ok(stored.passages.length >= 2, "the example source stores a quotation after the long passage");
  return `${P}#${baseAnchor(source.sourceId, stored.passages[1].id)}`;
}

/** The reader pages of one source, walked through the rendered pager links. */
async function walkPages(origin: string, P: string): Promise<string[]> {
  const pages: string[] = [];
  let next: string | undefined = P;
  while (next !== undefined) {
    const reply = await get(origin, next);
    assert.equal(reply.status, 200, `reader page ${next}`);
    pages.push(next);
    const target = readTranscript(reply.body).pager()?.next?.href;
    next = target === undefined ? undefined : unescapeHtml(target);
  }
  return pages;
}

/** The page in `pages` holding the row with the given anchor, or -1. */
async function pageHolding(origin: string, pages: readonly string[], anchor: string): Promise<number> {
  for (const [index, href] of pages.entries()) {
    const reply = await get(origin, href);
    if (readTranscript(reply.body).rows().some((row) => row.anchor === anchor)) return index + 1;
  }
  return -1;
}

/** The Search result page for one query, read as a person reads it. */
async function search(origin: string, query: string) {
  const reply = await get(origin, `/search?q=${encodeURIComponent(query)}`);
  assert.equal(reply.status, 200, "the Search page answers");
  return readSearch(reply.body);
}

/** The current Search source href of one stored passage, as offered to people. */
async function searchSourceHref(origin: string, transcriptId: string, sourceId: string, passageId: string, meetingId: string): Promise<string> {
  const page = await search(origin, "Cobaltfinch");
  const passages = page.group("Passages");
  assert.ok(passages !== undefined, "the passages result group is offered");
  const hit = passages.passage({ meetingId, transcriptId, sourceId, passageId });
  assert.ok(hit !== undefined, `the passages group offers the stored passage ${passageId}`);
  const links = hit.field("Source")?.links ?? [];
  assert.equal(links.length, 1, "the passage hit's Source field links the reader");
  return links[0].href;
}

/** Wait until the live page's own location and fragment settle. */
async function settle(page: BrowserPage, predicate: (url: URL) => boolean, what: string): Promise<URL> {
  const deadline = Date.now() + 8000;
  let current = new URL(page.url());
  while (Date.now() < deadline) {
    current = new URL(page.url());
    if (predicate(current)) return current;
    try {
      await page.waitForLoadState("load", { timeout: 500 });
    } catch {
      // The navigation in flight is the observation: keep polling the URL.
    }
    await page.waitForTimeout(75);
  }
  assert.fail(`${what}: never settled, last URL ${current.href}`);
}

/** Every passage row in the live document, read through its own markers. */
async function liveRows(page: BrowserPage): Promise<
  readonly {
    readonly anchor: string;
    readonly quote: string;
    readonly citation: string;
    readonly displayedRange: string;
    readonly targeted: boolean;
  }[]
> {
  return await page.evaluate(() =>
    [...document.querySelectorAll("[data-passage-row]")].map((row) => {
      const text = (name: string): string =>
        row.querySelector(`[${name}]`)?.textContent?.trim() ?? "";
      return {
        anchor: row.id,
        quote: text("data-passage-text"),
        citation: text("data-passage-citation"),
        displayedRange: text("data-passage-displayed-range"),
        targeted: row.matches(":target"),
      };
    }),
  );
}

/** The live page's targeted rows, exactly as the browser marks them. */
async function targetedRows(page: BrowserPage) {
  const rows = await liveRows(page);
  return rows.filter((row) => row.targeted);
}

/** Whether the live document shows the running timer bar and its active clock. */
async function activeTimer(page: BrowserPage): Promise<{ readonly visible: boolean; readonly clock: string }> {
  const section = page.locator("[data-timer]");
  const count = await section.count();
  if (count === 0) return { visible: false, clock: "" };
  return {
    visible: await section.first().isVisible(),
    clock: await section.first().locator("[data-timer-clock]").innerText().catch(() => ""),
  };
}

/** One raw GET with an explicit Accept header, for header and security checks. */
function rawRequest(
  origin: string,
  path: string,
  accept?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { host: url.host, "content-length": 0 };
    if (accept !== undefined) headers.accept = accept;
    const req = rawRequestModule(
      { host: url.hostname, port: Number(url.port), method: "GET", path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Start the example timer at 09:00 and move the injected clock to 09:01. */
async function startExampleTimer(
  server: Running,
  example: { clientId: string; engagementId: string },
): Promise<void> {
  server.clock.now = new Date("2026-12-29T09:00:00.000Z");
  await server.store.startTimer({
    clientId: example.clientId,
    engagementId: example.engagementId,
    kind: "prep",
    note: "Planning",
  });
  server.clock.now = new Date("2026-12-29T09:01:00.000Z");
}

/** Stop the example timer at 09:02 and move the injected clock there. */
async function stopExampleTimer(server: Running): Promise<void> {
  server.clock.now = new Date("2026-12-29T09:02:00.000Z");
  await server.store.stopTimer();
}

/** Record every main-frame navigation request a browser page makes. */
function watchRequests(page: BrowserPage): { readonly urls: string[] } {
  const urls: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest()) urls.push(request.url());
  });
  return { urls };
}

/** Record every main-frame document response status a browser page receives. */
function watchResponses(page: BrowserPage): { readonly statuses: { url: string; status: number }[] } {
  const statuses: { url: string; status: number }[] = [];
  page.on("response", (response) => {
    if (response.request().isNavigationRequest()) statuses.push({ url: response.url(), status: response.status() });
  });
  return { statuses };
}

/** Assert every recorded URL stayed on the application's own origin. */
function assertSameOrigin(urls: readonly string[], origin: string, where: string): void {
  for (const url of urls) {
    assert.equal(new URL(url).origin, origin, `${where}: ${url} stays on the same origin`);
  }
}

/** Assert the document's trusted script bytes appear once each, in selection order. */
function assertScriptOrder(html: string, names: readonly TrustedScriptName[], where: string): void {
  const expected = trustedScriptTags(names);
  assert.ok(html.includes(expected), `${where}: emits the combined trusted script bytes in selection order`);
  assert.equal([...html.matchAll(/<script>/g)].length, names.length, `${where}: emits each selected script once`);
}

/** The quoted source expression of one trusted script's exact inline bytes. */
function trustedExpression(name: TrustedScriptName): string {
  return `'${trustedScriptHash(name)}'`;
}

/** The independently computed policy for the bookmark selection alone. */
function bookmarkPolicy(): string {
  const base = PAGE_HEADERS["Content-Security-Policy"];
  const expression = `'sha256-${createHash("sha256").update(Buffer.from(PASSAGE_BOOKMARK_SCRIPT, "utf8")).digest("base64")}'`;
  return `${base}; script-src ${expression}`;
}

/** One live browser page's settled target, read through the shared markers. */
async function settledTarget(page: BrowserPage, expectedPath: string, expectedAnchor: string, where: string) {
  const settled = await settle(
    page,
    (url) => url.pathname === expectedPath && url.hash === `#${expectedAnchor}`,
    where,
  );
  assert.equal(settled.origin, new URL(page.url()).origin, `${where}: stays on the page origin`);
  const targeted = await targetedRows(page);
  assert.equal(targeted.length, 1, `${where}: exactly one quotation row is targeted`);
  assert.equal(targeted[0].anchor, expectedAnchor, `${where}: the targeted row is the saved passage`);
  assert.equal(targeted[0].quote, "Cobaltfinch approved.", `${where}: the targeted quote is exact`);
  assert.equal(targeted[0].citation, "234002–234023", `${where}: the citation is exact`);
  return { url: settled, targeted };
}

// ---------------------------------------------------------------------------
// Movement and Search agreement over HTTP
// ---------------------------------------------------------------------------

describe("passage bookmark recovery: reader movement and Search agreement", () => {
  it("moves the saved quotation from page one to page two and back, agreeing with Search", async () => {
    const clock = clockAt("2026-12-29T09:00:00.000Z");
    const server = await running(clock);
    try {
      const example = await exampleMeeting(server.store);
      const imported = await importExample(server, example.meetingId);
      const stored = storedSource(server.store.snapshot(), imported.transcriptId, imported.sourceId);
      const P = imported.passagesPath;
      const B = baseAnchor(imported.sourceId, stored.passages[1].id);
      const saved = `${P}#${B}`;

      // Stopped: the quotation is on page one, and both offers name `P#B`.
      const stoppedPages = await walkPages(server.origin, P);
      assert.equal(await pageHolding(server.origin, stoppedPages, B), 1, "the quotation starts on page one");
      assert.equal(
        await searchSourceHref(server.origin, imported.transcriptId, imported.sourceId, stored.passages[1].id, example.meetingId),
        saved,
        "Search offers the stopped bookmark",
      );
      const stoppedRow = await get(server.origin, stoppedPages[0]);
      assert.equal(readTranscript(stoppedRow.body).rowByAnchor(B).bookmark, saved, "the reader row offers the same bookmark");

      // Running: the same quotation moves to page two; both offers name page two.
      await startExampleTimer(server, example);
      const runningPages = await walkPages(server.origin, P);
      assert.ok(runningPages.length >= 2, "the running timer bar pushes rows onto later pages");
      assert.equal(await pageHolding(server.origin, runningPages, B), 2, "the quotation moved from page one to page two");
      const runningPage = runningPages[1];
      assert.equal(runningPage, `${P}/page/2`, "page two is the canonical numbered page");
      assert.equal(
        await searchSourceHref(server.origin, imported.transcriptId, imported.sourceId, stored.passages[1].id, example.meetingId),
        `${runningPage}#${B}`,
        "Search offers the page-two bookmark while the timer runs",
      );
      const runningRow = await get(server.origin, runningPage);
      assert.equal(
        readTranscript(runningRow.body).rowByAnchor(B).bookmark,
        `${runningPage}#${B}`,
        "the page-two row offers its own bookmark",
      );
      assert.equal((await get(server.origin, P)).status, 200, "page one still serves while the quotation is displaced");

      // Back to stopped: the quotation returns to page one and `P#B` is current again.
      await stopExampleTimer(server);
      const againPages = await walkPages(server.origin, P);
      assert.equal(await pageHolding(server.origin, againPages, B), 1, "the quotation returned to page one");
      assert.equal(
        await searchSourceHref(server.origin, imported.transcriptId, imported.sourceId, stored.passages[1].id, example.meetingId),
        saved,
        "Search offers the base bookmark again",
      );
      const backRow = await get(server.origin, againPages[0]);
      assert.equal(readTranscript(backRow.body).rowByAnchor(B).bookmark, saved, "the reader row offers the base bookmark again");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D1: the saved stopped-timer bookmark recovers while the timer runs
// ---------------------------------------------------------------------------

describe("passage bookmark recovery: D1", () => {
  it("lands on the page-two quotation with the running timer and returns after stopping", async () => {
    const clock = clockAt("2026-12-29T09:00:00.000Z");
    const server = await running(clock);
    try {
      const example = await exampleMeeting(server.store);
      const imported = await importExample(server, example.meetingId);
      const stored = storedSource(server.store.snapshot(), imported.transcriptId, imported.sourceId);
      const P = imported.passagesPath;
      const B = baseAnchor(imported.sourceId, stored.passages[1].id);
      const saved = `${P}#${B}`;
      assert.equal(
        await searchSourceHref(server.origin, imported.transcriptId, imported.sourceId, stored.passages[1].id, example.meetingId),
        saved,
        "both offers name the base bookmark while the timer is stopped",
      );
      assert.equal(readTranscript((await get(server.origin, P)).body).rowByAnchor(B).bookmark, saved);

      await startExampleTimer(server, example);

      // Fresh browser page starting on a normal 200 document, then opened on the
      // captured saved URL; the trusted script recovers it automatically. The
      // browser's own clock is pinned to the test's injected reference instant,
      // so the bar's live elapsed reading is measured from that same instant
      // rather than from real wall time.
      await browserFixture.withPage({ origin: server.origin, path: "/" }, VIEWPORT, async (page) => {
        await page.clock.setFixedTime(server.clock.at());
        const requests = watchRequests(page);
        await page.goto(`${server.origin}${saved}`);
        await settledTarget(page, `${P}/page/2`, B, "D1 running recovery");
        assertSameOrigin(requests.urls, server.origin, "D1 running");
        const timer = await activeTimer(page);
        assert.equal(timer.visible, true, "the running timer bar is visible after recovery");
        assert.match(timer.clock, /^00:0[01]:[0-9]{2}$/, "the active clock shows the running elapsed time");
      });

      // Combined script bytes, order, hashes, CSP and protections.
      const recovered = await rawRequest(server.origin, `${P}/page/2`, "text/html,application/xhtml+xml");
      assert.equal(recovered.status, 200);
      assert.equal(recovered.headers["cache-control"], "no-store");
      assert.equal(recovered.headers["x-content-type-options"], "nosniff");
      assertScriptOrder(recovered.body, ["timerBar", "passageBookmark"], "D1 recovered page");
      assert.equal(
        recovered.headers["content-security-policy"],
        `${PAGE_HEADERS["Content-Security-Policy"]}; script-src ${trustedExpression("timerBar")} ${trustedExpression("passageBookmark")}`,
        "the recovered page authorizes exactly the timer and bookmark hashes",
      );

      // After stopping, the same saved URL lands back on the base page.
      await stopExampleTimer(server);
      assert.equal(
        await searchSourceHref(server.origin, imported.transcriptId, imported.sourceId, stored.passages[1].id, example.meetingId),
        saved,
      );
      await browserFixture.withPage({ origin: server.origin, path: "/" }, VIEWPORT, async (page) => {
        const requests = watchRequests(page);
        await page.goto(`${server.origin}${saved}`);
        await settledTarget(page, P, B, "D1 stopped recovery");
        assertSameOrigin(requests.urls, server.origin, "D1 stopped");
        const timer = await activeTimer(page);
        assert.equal(timer.visible, false, "the timer bar is gone once stopped");
      });
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D2: the vanished page recovers through the HTML 404 and the stopped link
// ---------------------------------------------------------------------------

describe("passage bookmark recovery: D2", () => {
  it("serves a recoverable HTML 404 for a vanished page and keeps plain 404s otherwise", async () => {
    const clock = clockAt("2026-12-29T09:00:00.000Z");
    const server = await running(clock);
    try {
      const example = await exampleMeeting(server.store);
      const imported = await importExample(server, example.meetingId);
      const stored = storedSource(server.store.snapshot(), imported.transcriptId, imported.sourceId);
      const P = imported.passagesPath;
      const B = baseAnchor(imported.sourceId, stored.passages[1].id);
      const running = `${P}/page/2#${B}`;

      await startExampleTimer(server, example);
      assert.equal(
        await searchSourceHref(server.origin, imported.transcriptId, imported.sourceId, stored.passages[1].id, example.meetingId),
        running,
        "Search offers the page-two bookmark while the timer runs",
      );
      assert.equal(readTranscript((await get(server.origin, `${P}/page/2`)).body).rowByAnchor(B).bookmark, running);

      // The browser holds the page-two link; the timer then stops, so that
      // page no longer exists in the live layout.
      await stopExampleTimer(server);

      // The bare vanished page as a browser asks for it: explicit HTML acceptance.
      const vanishedHtml = await rawRequest(server.origin, `${P}/page/2`, "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
      assert.equal(vanishedHtml.status, 404);
      assert.ok(vanishedHtml.body.includes("Not found."), "the recoverable 404 shows Not found.");
      assert.equal(vanishedHtml.headers["cache-control"], "no-store");
      assert.equal(vanishedHtml.headers["x-content-type-options"], "nosniff");
      assert.equal(
        vanishedHtml.headers["content-security-policy"],
        bookmarkPolicy(),
        "the recoverable 404 authorizes exactly the bookmark script hash",
      );
      assertScriptOrder(vanishedHtml.body, ["passageBookmark"], "vanished HTML 404");
      assert.equal(vanishedHtml.body, renderPage("Not found.", "", { clients: [], ancestry: [], passageBookmark: true }).html);
      assert.equal(vanishedHtml.headers["content-type"], PAGE_HEADERS["Content-Type"]);

      // A plain GET without explicit HTML acceptance keeps the plain-text 404.
      for (const accept of ["*/*", undefined, "text/html;q=0, */*", "application/json", "text/plain"]) {
        const plain = await rawRequest(server.origin, `${P}/page/2`, accept);
        assert.equal(plain.status, 404, `plain 404 for Accept ${String(accept)}`);
        assert.equal(plain.body, "Not found.\n");
        assert.equal(String(plain.headers["content-type"]), "text/plain; charset=utf-8");
        assert.equal(plain.headers["content-security-policy"], undefined, "a plain 404 carries no script policy");
      }
      const wildcardHtml = await rawRequest(server.origin, `${P}/page/2`, "text/html;q=0.5");
      assert.ok(wildcardHtml.body.includes("Not found."), "an explicit positive HTML range accepts HTML");
      assert.equal(wildcardHtml.status, 404);

      // Generic responses keep the other paths unchanged.
      const malformed = await rawRequest(server.origin, `${P}/page/0`, "text/html");
      assert.equal(malformed.status, 404);
      assert.equal(malformed.body, "Not found.\n", "a malformed page number stays the plain 404");
      const overflow = await rawRequest(server.origin, `${P}/page/99`, "text/html");
      assert.equal(overflow.status, 404);
      assert.ok(overflow.body.includes("Not found."), "an out-of-range page on an existing source is also the recoverable 404");
      assert.equal(overflow.headers["content-security-policy"], bookmarkPolicy());
      const overflowPlain = await rawRequest(server.origin, `${P}/page/99`, "*/*");
      assert.equal(overflowPlain.status, 404);
      assert.equal(overflowPlain.body, "Not found.\n", "without HTML acceptance an out-of-range page stays the plain 404");
      const badAnchor = await rawRequest(server.origin, `${P}/resolve/passage-not-hex`, "text/html");
      assert.equal(badAnchor.status, 404);
      assert.equal(badAnchor.body, "Not found.\n", "a malformed resolver anchor stays the plain 404");

      // The browser opens a fresh 200 document and then navigates to the saved
      // page-two link: the recoverable 404's script finds the target missing and
      // heads for the resolver, whose 303 selects the base page's quotation.
      await browserFixture.withPage({ origin: server.origin, path: "/" }, VIEWPORT, async (page) => {
        const requests = watchRequests(page);
        const statuses = watchResponses(page);
        await page.goto(`${server.origin}${running}`);
        await settledTarget(page, P, B, "D2 vanished recovery");
        assertSameOrigin(requests.urls, server.origin, "D2");
        assert.ok(statuses.statuses.some((entry) => entry.status === 404), "the browser saw the vanished-page 404 before recovery");
        assert.ok(
          requests.urls.some((url) => new URL(url).pathname.endsWith(`/resolve/${B}`)),
          "the browser asked the verified resolver for the saved identity",
        );
      });
    } finally {
      await server.close();
    }
  });
});

/** The displayed start offset of a `start–end (UTF-16, ...)` range label. */
function displayedRangeOf(label: string): { readonly start: number; readonly end: number } {
  const match = /^(\d+)–(\d+)/.exec(label);
  assert.ok(match !== null, `the displayed range ${JSON.stringify(label)} states both offsets`);
  return { start: Number(match![1]), end: Number(match![2]) };
}

/** The trusted selection a layout context opts into. */
function layoutScriptsOf(context: Parameters<typeof layoutScripts>[0]): readonly TrustedScriptName[] {
  return [...layoutScripts(context)];
}

/** The timer context one running store snapshot yields at a reference instant. */
function timerOf(server: Running, example: { clientId: string; engagementId: string }): TimerContext {
  const snapshot = server.store.snapshot();
  assert.ok(snapshot.runningTimer !== undefined && snapshot.runningTimer !== null, "the timer is running");
  const context = timerContextFor(snapshot, server.clock.at());
  assert.ok(context !== undefined, "the running timer yields a timer context");
  return context!;
}

// ---------------------------------------------------------------------------
// D3: a saved bookmark survives navigation growth and a reopened workspace
// ---------------------------------------------------------------------------

describe("passage bookmark recovery: D3", () => {
  it("recovers the saved bookmark after 100 active clients and a workspace reopen", async () => {
    const clock = clockAt("2026-12-29T09:00:00.000Z");
    const first = await running(clock);
    const directory = first.directory;
    let saved = "";
    let transcriptId = "";
    let sourceId = "";
    let passageId = "";
    let meetingId = "";
    let P = "";
    try {
      const example = await exampleMeeting(first.store);
      meetingId = example.meetingId;
      const imported = await importExample(first, example.meetingId);
      transcriptId = imported.transcriptId;
      sourceId = imported.sourceId;
      P = imported.passagesPath;
      const stored = storedSource(first.store.snapshot(), transcriptId, sourceId);
      passageId = stored.passages[1].id;
      const B = baseAnchor(sourceId, passageId);
      saved = `${P}#${B}`;
      // The stopped reader's own bookmark is the saved href, unchanged.
      assert.equal(readTranscript((await get(first.origin, P)).body).rowByAnchor(B).bookmark, saved);
    } finally {
      await first.close();
    }

    // Reopen the same workspace and add 100 active clients. The navigation now
    // holds 101 client shortcuts, so the layout is taller and the quotation
    // moves to page two.
    const reopened = await running(clock, directory);
    try {
      for (let index = 1; index <= 100; index += 1) {
        await reopened.store.createClient({ name: `Extra ${index}` });
      }
      const names = reopened.store.snapshot().clients.map((client) => client.name);
      assert.equal(names.length, 101, "the reopened workspace holds Acme and 100 Extra clients");
      assert.equal(names.includes("Extra 1") && names.includes("Extra 100"), true);

      const B = saved.slice(saved.indexOf("#") + 1);
      const pages = await walkPages(reopened.origin, P);
      assert.ok(pages.length >= 2, "the taller navigation pushes rows onto later pages");
      assert.equal(await pageHolding(reopened.origin, pages, B), 2, "the saved quotation now sits on page two");
      const current = `${pages[1]}#${B}`;
      assert.equal(
        await searchSourceHref(reopened.origin, transcriptId, sourceId, passageId, meetingId),
        current,
        "Search offers the current page-two bookmark for the same four identities",
      );

      // The unchanged saved href opens from a fresh browser context.
      await browserFixture.withPage({ origin: reopened.origin, path: "/" }, VIEWPORT, async (page) => {
        const requests = watchRequests(page);
        await page.goto(`${reopened.origin}${saved}`);
        await settledTarget(page, `${P}/page/2`, B, "D3 reopened recovery");
        assertSameOrigin(requests.urls, reopened.origin, "D3");
      });
    } finally {
      await reopened.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D4: a continuation bookmark lands on the row holding its offset
// ---------------------------------------------------------------------------

describe("passage bookmark recovery: D4", () => {
  it("targets the row on the base page whose displayed range holds the saved continuation start", async () => {
    const clock = clockAt("2026-12-29T09:00:00.000Z");
    const server = await running(clock);
    try {
      const example = await exampleMeeting(server.store);
      const imported = await importExample(server, example.meetingId, "A".repeat(300_000));
      const P = imported.passagesPath;
      const sourceRead: TranscriptSourceRead = await transcriptService(server.store).readSource(
        imported.transcriptId,
        imported.sourceId,
        example.engagementId,
      );
      const passage = sourceRead.passages[0];
      assert.equal(passage.text.length, 300_000);
      assert.deepEqual(passage.range, { start: 0, end: 300_000 });

      // While the example timer runs, capture the second page's continuation row.
      await startExampleTimer(server, example);
      const runningPages = await walkPages(server.origin, P);
      assert.ok(runningPages.length >= 2, "the running timer pushes rows onto a second page");
      const second = await get(server.origin, runningPages[1]);
      const rows = readTranscript(second.body).rows();
      const continuation = rows[0];
      assert.notEqual(continuation.anchor, passageAnchorId(imported.sourceId, passage.id), "the second page opens on a continuation row");
      const savedStart = displayedRangeOf(continuation.displayedRange).start;
      assert.ok(savedStart > 0, "the continuation row starts after the passage start");
      const savedBookmark = continuation.bookmark;
      assert.equal(savedBookmark, `${runningPages[1]}#${encodeURIComponent(continuation.anchor)}`, "the continuation row offers its own bookmark");

      // Stop the timer, walk the new pages and open the unchanged bookmark from
      // another document in a fresh browser context.
      await stopExampleTimer(server);
      const stoppedPages = await walkPages(server.origin, P);
      assert.ok(stoppedPages.length >= 1, "the stopped reader pages are walked");
      const resolved = await get(server.origin, `${P}/resolve/${encodeURIComponent(continuation.anchor)}`);
      assert.equal(resolved.status, 303, "the continuation identity resolves while the timer is stopped");
      assert.ok(String(resolved.headers.location).startsWith(`${P}#`), "the resolved bookmark names the base page's row");

      await browserFixture.withPage({ origin: server.origin, path: "/" }, VIEWPORT, async (page) => {
        const requests = watchRequests(page);
        await page.goto(`${server.origin}${savedBookmark}`);
        const settled = await settle(page, (url) => url.pathname === P && url.hash !== "", "D4 continuation recovery");
        assert.equal(new URL(settled.href).origin, server.origin);
        assertSameOrigin(requests.urls, server.origin, "D4");
        const targeted = await targetedRows(page);
        assert.equal(targeted.length, 1, "exactly one row is targeted");
        const firstRow = (await liveRows(page))[0];
        assert.equal(targeted[0].anchor, firstRow.anchor, "the base page's first row is the target");
        const range = displayedRangeOf(targeted[0].displayedRange);
        assert.ok(range.start <= savedStart && savedStart < range.end, "the half-open displayed range contains the saved start");
        assert.equal(targeted[0].quote, passage.text.slice(range.start, range.end), "the quotation equals the corresponding original slice");
        assert.equal(targeted[0].citation, "0–300000", "the citation names the stored passage's whole range");
      });

      // An emitted legacy alias element, when the reader emits one, does not
      // terminate recovery: it is not a row, so the resolver still runs.
      const base = await get(server.origin, P);
      const aliasAudit = /data-passage-alias id="([^"]+)"/.exec(base.body);
      if (aliasAudit !== null) {
        const aliasAnchor = aliasAudit[1];
        assert.match(aliasAnchor, /^passage-(?:[0-9a-f]{4})+-(?:[0-9a-f]{4})+(?:--[1-9a-f][0-9a-f]*)?$/, "the alias is a canonical passage anchor");
        await browserFixture.withPage({ origin: server.origin, path: "/" }, VIEWPORT, async (page) => {
          const requests = watchRequests(page);
          await page.goto(`${server.origin}${P}#${aliasAnchor}`);
          await settle(page, (url) => url.pathname === P && url.hash !== "", "D4 alias recovery");
          assertSameOrigin(requests.urls, server.origin, "D4 alias");
          assert.ok(
            requests.urls.some((url) => new URL(url).pathname.endsWith(`/resolve/${aliasAnchor}`)),
            "an alias element does not terminate recovery; the resolver is asked",
          );
          const targeted = await targetedRows(page);
          assert.equal(targeted.length, 1, "the alias recovers to one targeted row");
          assert.equal(targeted[0].anchor, continuation.anchor, "the alias lands on the row that owns its offset");
        });
      }
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Fragments that must be left alone, native targets, hashchange and Back
// ---------------------------------------------------------------------------

describe("passage bookmark recovery: ignored fragments, native targets and hashchange", () => {
  it("leaves empty, unrelated, malformed and unknown fragments alone and keeps native rows", async () => {
    const clock = clockAt("2026-12-29T09:00:00.000Z");
    const server = await running(clock);
    try {
      const example = await exampleMeeting(server.store);
      const imported = await importExample(server, example.meetingId);
      const stored = storedSource(server.store.snapshot(), imported.transcriptId, imported.sourceId);
      const P = imported.passagesPath;
      const B = baseAnchor(imported.sourceId, stored.passages[1].id);
      const nativeAnchor = baseAnchor(imported.sourceId, stored.passages[0].id);

      const ignored = [
        "",
        "#main",
        "#unrelated",
        "#%70assage-0000-0000",
        "#passage-0000",
        "#passage-zzzz-0000",
        "#passage-0000-0000--0",
        "#passage-0000-0000--zz",
        "#passage-0000-0000--10000000000000000",
      ];
      const unknown = `${P}#passage-0000-0000`;

      await browserFixture.withPage({ origin: server.origin, path: "/" }, VIEWPORT, async (page) => {
        const requests = watchRequests(page);
        // A present native row is the browser's own fragment destination and
        // never asks the resolver.
        await page.goto(`${server.origin}${P}#${nativeAnchor}`);
        await settle(page, (url) => url.pathname === P && url.hash === `#${nativeAnchor}`, "native row");
        const nativeTargets = await targetedRows(page);
        assert.equal(nativeTargets.length, 1, "the native row is targeted without recovery");
        assert.equal(nativeTargets[0].anchor, nativeAnchor);
        assert.equal(
          requests.urls.some((url) => new URL(url).pathname.includes("/resolve/")),
          false,
          "a present native row never asks the resolver",
        );

        // Each ignored fragment keeps its own reader page and asks no resolver.
        for (const fragment of ignored) {
          const countBefore = requests.urls.length;
          await page.goto(`${server.origin}${P}${fragment}`);
          await page.waitForTimeout(120);
          const current = new URL(page.url());
          assert.equal(current.pathname, P, `the ignored fragment ${JSON.stringify(fragment)} keeps the reader page`);
          assert.equal(current.hash, fragment, `the ignored fragment ${JSON.stringify(fragment)} is applied by the browser`);
          assert.equal(
            requests.urls.slice(countBefore).some((url) => new URL(url).pathname.includes("/resolve/")),
            false,
            `the ignored fragment ${JSON.stringify(fragment)} asks no resolver`,
          );
        }

        // A canonical but unknown passage identity is a generic refusal, and the
        // browser terminates there instead of looping.
        const countBefore = requests.urls.length;
        await page.goto(`${server.origin}${unknown}`);
        await page.waitForTimeout(400);
        assert.equal(
          new URL(page.url()).pathname,
          `${P}/resolve/passage-0000-0000`,
          "the unknown canonical identity was sent to the resolver and refused there",
        );
        assert.equal(
          requests.urls.slice(countBefore).filter((url) => new URL(url).pathname.endsWith("/resolve/passage-0000-0000")).length,
          1,
          "the generic refusal terminates recovery instead of looping",
        );
        assertSameOrigin(requests.urls, server.origin, "unknown identity");

        // Back returns to the preceding document.
        await page.goBack({ waitUntil: "load" });
        const back = new URL(page.url());
        assert.equal(back.pathname, P, "Back returns to the preceding reader document");
        assert.equal(back.hash, ignored[ignored.length - 1], "Back restores the preceding fragment");
      });

      // Same-document hashchange to a displaced bookmark recovers, and Back
      // returns to the document that carried the earlier fragment.
      await startExampleTimer(server, example);
      await browserFixture.withPage({ origin: server.origin, path: "/" }, VIEWPORT, async (page) => {
        await page.goto(`${server.origin}${P}`);
        await settle(page, (url) => url.pathname === P, "hashchange start");
        await page.evaluate((anchor) => {
          location.hash = anchor;
        }, B);
        await settledTarget(page, `${P}/page/2`, B, "hashchange recovery");
        assert.equal((await activeTimer(page)).visible, true, "the recovered page carries the running timer");
      });
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Layout selection: the selected script and unchanged unselected layouts
// ---------------------------------------------------------------------------

describe("passage bookmark recovery: layout script selection", () => {
  it("selects the bookmark script only for the reader's passages views", async () => {
    const clock = clockAt("2026-12-29T09:00:00.000Z");
    const server = await running(clock);
    try {
      const example = await exampleMeeting(server.store);
      const imported = await importExample(server, example.meetingId);
      const P = imported.passagesPath;
      const snapshot = server.store.snapshot();
      const passageContext = layoutContextFor(P, snapshot);
      const baseText = P.slice(0, -"/passages".length);
      assert.equal(passageContext.passageBookmark, true, "the base passages layout selects the bookmark script");
      assert.deepEqual(layoutScriptsOf(passageContext), ["passageBookmark"]);
      assert.deepEqual(layoutScriptsOf(layoutContextFor(`${P}/page/2`, snapshot)), ["passageBookmark"]);
      // The resolver, text and original paths are not reader pages and select no script.
      assert.equal(layoutContextFor(`${P}/resolve/passage-0000-0000`, snapshot).passageBookmark, undefined);
      for (const view of ["text", "original"]) {
        assert.equal(layoutContextFor(`${baseText}/${view}`, snapshot).passageBookmark, undefined, view);
      }
      // An ordinary page keeps its existing selection.
      const ordinary = layoutContextFor("/", snapshot);
      assert.deepEqual(layoutScriptsOf(ordinary), []);

      // Timer plus bookmark: the bookmark script is appended after the existing selection.
      await startExampleTimer(server, example);
      const combined = { ...passageContext, timer: timerOf(server, example) };
      assert.deepEqual(layoutScriptsOf(combined), ["timerBar", "passageBookmark"]);
      const renderedCombined = renderPage("Passages", "", combined);
      assert.equal(renderedCombined.html.includes(trustedScriptTags(["timerBar", "passageBookmark"])), true, "timer script first, bookmark script after it");
      assert.equal(renderedCombined.headers["Content-Security-Policy"], pageHeadersFor(["timerBar", "passageBookmark"])["Content-Security-Policy"]);

      // An explicit bookmark-only layout authorizes only the bookmark hash.
      const bookmarkOnly = renderPage("Not found.", "", { clients: [], ancestry: [], passageBookmark: true });
      assert.equal(bookmarkOnly.html.includes(trustedScriptTags(["passageBookmark"])), true);
      assert.equal(bookmarkOnly.html.includes(trustedScriptTags(["timerBar"])), false);
      assert.equal(bookmarkOnly.headers["Content-Security-Policy"], bookmarkPolicy());
      assert.equal(bookmarkOnly.headers["Content-Security-Policy"], pageHeadersFor(["passageBookmark"])["Content-Security-Policy"]);
    } finally {
      await server.close();
    }
  });
});
