/**
 * The passages reader's page boundaries must not depend on the stylesheet's
 * size.
 *
 * The shared sheet is now a linked, content-addressed asset, so its bytes no
 * longer appear in any page document and the planner measures only the HTML it
 * emits. This regression proves that end to end over the real application,
 * twice: once with the checkout's own module graph and once with a temporary
 * copy of `src` beneath the checkout whose transcript rules carry a 65,536
 * character probe rule, so the two runs serve genuinely different stylesheets
 * at genuinely different addresses.
 *
 * One workspace is seeded once through the real store and transcript service and
 * reopened, in turn, by each run, so both runs read the same stored source,
 * the same passage ids and the same layout inputs. For every page of both runs
 * this records the linked stylesheet's path and bytes (independently hashed),
 * the complete response byte count, the ordered passages with their displayed
 * UTF-16 offsets, quotations and bookmarks, the alias ids each row carries and
 * the pager's Previous/Next destinations — and requires them to agree.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerRoutes } from "../src/index.ts";
import { layoutContextFor } from "../src/layout.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { sourcePageHref } from "../src/transcript-source-pages.ts";
import { transcriptService, type TranscriptSourceRead } from "../src/transcript-store.ts";
import { Page, attrOf } from "./page-reader.ts";
import { servedStyles } from "./stylesheet.ts";
import { get } from "./fixtures/transcript-http.ts";
import { readTranscript } from "./transcript-page.ts";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE_BYTE_LIMIT = 256 * 1024;
const PROBE_RULE = `.probe{--pad:${"x".repeat(65536)}}`;

/** The three specified paragraphs, joined by the blank line the reader splits on. */
const SOURCE_TEXT = `${"A".repeat(100000)}\n\n${"B".repeat(100000)}\n\n${"C".repeat(300000)}`;

const scratch: string[] = [];
after(() => {
  for (const one of scratch) rmSync(one, { recursive: true, force: true });
});

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/** One run's application module graph, however it was loaded. */
interface AppModules {
  readonly openStore: (dir: string) => Promise<Store>;
  readonly transcriptService: (store: Store) => ReturnType<typeof transcriptService>;
  readonly registerRoutes: (store: Store) => ReturnType<typeof registerRoutes>;
  readonly startServer: (options: Parameters<typeof startServer>[0]) => Promise<StartedServer>;
  readonly layoutContextFor: typeof layoutContextFor;
  readonly sourcePageHref: typeof sourcePageHref;
  readonly uiStyle: string;
  readonly stylesheetPath: string;
}

/** The baseline graph: the checkout's own modules, as every page serves them. */
const BASELINE: AppModules = {
  openStore: (dir) => openStore(dir),
  transcriptService: (store) => transcriptService(store),
  registerRoutes: (store) => registerRoutes(store),
  startServer: (options) => startServer(options),
  layoutContextFor,
  sourcePageHref,
  uiStyle: UI_STYLE,
  stylesheetPath: UI_STYLESHEET_PATH,
};

/**
 * Copy `src` beneath the checkout, insert the oversized rule into the copy's
 * transcript styles and load the copy's own modules. The copy is a distinct
 * module graph, so its digest is recomputed from the enlarged CSS and its
 * planner dependencies are its own; the tracked source and the live globals are
 * untouched.
 */
async function enlargedModules(): Promise<AppModules> {
  // The copy lives beneath the checkout, so its modules resolve the installed
  // dependencies exactly as the tracked source does.
  const copy = mkdtempSync(join(CHECKOUT, ".stylesheet-paging-"));
  scratch.push(copy);
  cpSync(join(CHECKOUT, "src"), join(copy, "src"), { recursive: true });
  const stylePath = join(copy, "src", "ui-style.ts");
  const styleSource = readFileSync(stylePath, "utf8");
  const marker = "const TRANSCRIPT_STYLES = [";
  assert.ok(styleSource.includes(marker), "the copied sheet declares its transcript rules");
  writeFileSync(stylePath, styleSource.replace(marker, `${marker}\n  ${JSON.stringify(PROBE_RULE)},`), "utf8");

  const load = async (name: string) => import(pathToFileURL(join(copy, "src", name)).href);
  const style = await load("ui-style.ts");
  const stylesheet = await load("ui-stylesheet.ts");
  const sourcePages = await load("transcript-source-pages.ts");
  const transcriptStore = await load("transcript-store.ts");
  const layout = await load("layout.ts");
  const store = await load("store.ts");
  const index = await load("index.ts");
  const server = await load("server.ts");
  assert.ok(style.UI_STYLE.includes(PROBE_RULE), "the copied sheet carries the probe rule");
  assert.notEqual(style.UI_STYLE, UI_STYLE, "the copied sheet differs from the checkout's");
  return {
    openStore: store.openStore,
    transcriptService: transcriptStore.transcriptService,
    registerRoutes: index.registerRoutes,
    startServer: server.startServer,
    layoutContextFor: layout.layoutContextFor,
    sourcePageHref: sourcePages.sourcePageHref,
    uiStyle: style.UI_STYLE,
    stylesheetPath: stylesheet.UI_STYLESHEET_PATH,
  };
}

/** The stored identifiers of the one seeded source, so either graph can read it. */
interface Seeded {
  readonly engagementId: string;
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceId: string;
}

/** One page of one run, as a person meets it and as the response delivered it. */
interface PageRead {
  /** The response's complete UTF-8 byte count. */
  readonly bytes: number;
  /** The linked stylesheet's path. */
  readonly stylePath: string;
  /** The linked stylesheet's bytes, hashed independently below. */
  readonly styleDigest: string;
  /** Every displayed row, in order. */
  readonly rows: readonly {
    readonly passageId: string;
    readonly offsets: string;
    readonly displayedRange: string;
    readonly quote: string;
    readonly bookmark: string;
    readonly continuation: string;
  }[];
  /** The alias ids each row carries, in row order. */
  readonly aliases: readonly (readonly string[])[];
  /** The pager's page count, row range and Previous/Next destinations. */
  readonly pager:
    | {
        readonly page: string;
        readonly range: string;
        readonly previous: string;
        readonly next: string;
      }
    | undefined;
}

/** Every page of one run, in navigation order, plus the largest response size. */
interface RunRead {
  readonly pages: readonly PageRead[];
  readonly largestBytes: number;
  readonly styleBytes: number;
}

/**
 * Walk one run's passages pages the way a reader does: fetch the canonical
 * page-one URL from the application, follow the pager's own Next link, and read
 * each response through the ordinary readers.
 */
async function walk(modules: AppModules, store: Store, seeded: Seeded): Promise<RunRead> {
  const service = modules.transcriptService(store);
  const read: TranscriptSourceRead = await service.readSource(
    seeded.transcriptId,
    seeded.sourceId,
    seeded.engagementId,
  );
  assert.equal(read.passages.length, 3, "the stored source holds three paragraphs");
  const firstHref = modules.sourcePageHref(seeded.meetingId, seeded.transcriptId, seeded.sourceId, 1);
  const routes = modules.registerRoutes(store);
  const server = await modules.startServer({ store, port: 0, routes });
  try {
    const pages: PageRead[] = [];
    let path: string = firstHref;
    let largest = 0;
    let styleBytes = 0;
    for (let step = 0; step < 10 && path !== ""; step += 1) {
      const reply = await get(server.origin, path);
      assert.equal(reply.status, 200, `${path} is served`);
      const html = reply.body;
      largest = Math.max(largest, reply.bytes.byteLength);
      // The document's one stylesheet link is resolved against this run's own
      // sheet, and its address is checked against the digest of the bytes
      // fetched from that exact address, so a run cannot borrow the other
      // run's sheet.
      const styles = servedStyles(html, modules.stylesheetPath, modules.uiStyle);
      const sheet = await get(server.origin, styles.href);
      assert.equal(sheet.status, 200, `${styles.href} is served`);
      const digest = createHash("sha256").update(sheet.bytes).digest("hex");
      assert.equal(styles.href, `/assets/ui-${digest}.css`, "the linked path is the digest of its own bytes");
      assert.ok(sheet.bytes.equals(Buffer.from(modules.uiStyle, "utf8")), "the sheet is this run's own bytes");
      assert.ok(!html.includes(modules.uiStyle), `${path} carries no inline copy of the shared sheet`);
      styleBytes = sheet.bytes.byteLength;

      const transcript = readTranscript(html);
      const page = new Page(html);
      const rowElements = page.withAttr("data-passage-row");
      const rows = transcript.rows();
      assert.equal(rows.length, rowElements.length, "each displayed row is read once");
      const aliases = rowElements.map((row) =>
        page.within(row, "data-passage-alias").map((alias) => attrOf(alias, "id")),
      );
      const pager = transcript.pager();
      pages.push({
        bytes: reply.bytes.byteLength,
        stylePath: styles.href,
        styleDigest: digest,
        rows: rows.map((row) => ({
          passageId: row.passageId,
          offsets: row.offsets,
          displayedRange: row.displayedRange,
          quote: row.quote,
          bookmark: row.bookmark,
          continuation: row.continuation,
        })),
        aliases,
        pager:
          pager === undefined
            ? undefined
            : {
                page: pager.page,
                range: pager.range,
                previous: pager.previous?.href ?? "",
                next: pager.next?.href ?? "",
              },
      });
      path = pager?.next?.href ?? "";
    }
    assert.ok(pages.length > 0, "the source serves at least one page");
    return { pages, largestBytes: largest, styleBytes };
  } finally {
    await server.close();
  }
}

/** One page's behaviour, without the delivery facts that differ by design. */
function behaviourOf(page: PageRead): Omit<PageRead, "bytes" | "stylePath" | "styleDigest"> {
  const { bytes, stylePath, styleDigest, ...behaviour } = page;
  assert.ok(bytes > 0 && stylePath !== "" && styleDigest !== "", "the page was delivered");
  return behaviour;
}

describe("passages pagination is independent of the stylesheet's size", () => {
  it("keeps the same three pages, rows and destinations after enlarging the sheet", async () => {
    // One workspace, seeded once through the real store and transcript service
    // and closed before either run reopens it, so both runs read the same
    // stored identifiers, bytes and layout inputs.
    const workspace = scratchDir("stylesheet-paging-workspace");
    const seededStore = await openStore(workspace);
    const seeded: Seeded = await (async () => {
      try {
        const client = await seededStore.createClient({ name: "C" });
        const engagement = await seededStore.createEngagement({ clientId: client.id, name: "E" });
        const meeting = await seededStore.createMeeting({
          clientId: client.id,
          engagementId: engagement.id,
          title: "M",
          date: "2026-01-02",
        });
        const service = transcriptService(seededStore);
        const imported = await service.importTranscript(
          { kind: "paste", text: SOURCE_TEXT },
          { meetingId: meeting.id },
        );
        const read = await service.readSource(
          imported.transcript.id,
          imported.sourceIds[0],
          engagement.id,
        );
        assert.equal(read.passages.length, 3, "the pasted source holds three paragraphs");
        return {
          engagementId: engagement.id,
          meetingId: meeting.id,
          transcriptId: imported.transcript.id,
          sourceId: imported.sourceIds[0],
        };
      } finally {
        await seededStore.close();
      }
    })();

    const baseline = await (async () => {
      const store = await openStore(workspace);
      try {
        return await walk(BASELINE, store, seeded);
      } finally {
        await store.close();
      }
    })();

    const enlarged = await (async () => {
      const modules = await enlargedModules();
      const store = await modules.openStore(workspace);
      try {
        return await walk(modules, store, seeded);
      } finally {
        await store.close();
      }
    })();

    // The two runs really served different sheets: a different address, a
    // larger body, and each address the digest of its own bytes.
    assert.notEqual(baseline.pages[0].stylePath, enlarged.pages[0].stylePath, "the stylesheet address changed");
    assert.ok(enlarged.styleBytes > baseline.styleBytes, "the enlarged sheet is larger");
    for (const run of [baseline, enlarged]) {
      for (const page of run.pages) {
        assert.equal(page.stylePath, run.pages[0].stylePath, "every page links the one sheet");
        assert.equal(
          page.stylePath,
          `/assets/ui-${page.styleDigest}.css`,
          "every page's link names its own sheet's digest",
        );
      }
    }

    // Three pages, with the row ranges the reader states: rows 1–2, 3–3 and
    // 4–4 of four displayed rows.
    assert.equal(baseline.pages.length, 3, "the source serves exactly three pages");
    assert.deepEqual(
      baseline.pages.map((page) => page.pager?.range),
      ["Rows 1–2 of 4", "Rows 3–3 of 4", "Rows 4–4 of 4"],
      "the three pages state their own row ranges",
    );
    assert.deepEqual(
      baseline.pages.map((page) => page.rows.length),
      [2, 1, 1],
      "the first page holds both short paragraphs and each later page one row",
    );

    // The ordered results agree between runs: displayed offsets, quotations,
    // bookmarks, aliases and Previous/Next destinations. Raw row markup is
    // deliberately not compared: the two documents link different sheets.
    assert.deepEqual(enlarged.pages.map(behaviourOf), baseline.pages.map(behaviourOf),
      "the enlarged sheet leaves every page's content, order and destinations unchanged");

    // The first page holds both complete short paragraphs...
    const first = baseline.pages[0];
    assert.equal(first.rows[0].quote, "A".repeat(100000), "the first row is the complete A paragraph");
    assert.equal(first.rows[1].quote, "B".repeat(100000), "the second row is the complete B paragraph");
    // ...and the final two rows reconstruct the 300,000 C characters exactly,
    // split at code point boundaries and quoted by UTF-16 offsets.
    const tail = baseline.pages.slice(1).flatMap((page) => page.rows.map((row) => row.quote));
    assert.equal(tail.join(""), "C".repeat(300000), "the final two rows reconstruct the C paragraph");
    // Every displayed range is the row's own UTF-16 span of the whole source:
    // the ranges start at 0, each begins where the previous one ended and the
    // last ends at the source's own length, so no character is skipped or
    // repeated across the pages.
    const spans = baseline.pages.flatMap((page) =>
      page.rows.map((row) => {
        const match = /^(\d+)–(\d+) \(UTF-16, start inclusive, end exclusive\)$/.exec(row.displayedRange);
        assert.ok(match !== null, `the row displays its UTF-16 range: ${row.displayedRange}`);
        return [Number(match[1]), Number(match[2])] as const;
      }),
    );
    assert.equal(spans[0][0], 0, "the first displayed range starts at the source's first character");
    for (let index = 1; index < spans.length; index += 1) {
      // A row either continues the previous row exactly where it ended, or it
      // opens the next paragraph exactly two characters later: the source's own
      // blank-line separator. Nothing else is skipped or repeated.
      const gap = spans[index][0] - spans[index - 1][1];
      assert.ok(gap === 0 || gap === 2, `the row begins at a paragraph or continuation boundary, not ${gap} bytes on`);
    }
    assert.equal(spans[spans.length - 1][1], SOURCE_TEXT.length, "the last range ends at the source's length");

    // No response, in either run, exceeds the page cap.
    for (const run of [baseline, enlarged]) {
      for (const page of run.pages) assert.ok(page.bytes <= PAGE_BYTE_LIMIT, "each page fits the 256 KiB cap");
      assert.ok(run.largestBytes <= PAGE_BYTE_LIMIT, "the largest response fits the 256 KiB cap");
    }
  });
});
