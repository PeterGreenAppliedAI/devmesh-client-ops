/**
 * The transcript output pages: the readable meeting metadata on the attachment
 * introduction and the transient result, and the readable format names on a
 * meeting's source rows and on the passage reader's header.
 *
 * Every page is reached through the registered routes over a real on-disk
 * store and read back over loopback HTTP with the shared transcript HTTP
 * fixture, so the markup a person sees is what the test inspects: the anchor's
 * inner HTML, the machine `datetime` values, the project hrefs and the escaped
 * text are all read before any entity is decoded.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml } from "../src/html.ts";
import { startApplication, registerRoutes, type Application } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { transcriptImportRoutes } from "../src/transcript-import-pages.ts";
import {
  get,
  meetingSourceRows,
  parseForm,
  renderedPassages,
  resolvePassageLink,
  sectionOf,
  splitLink,
  submit,
  unescapeHtml,
} from "./fixtures/transcript-http.ts";
import { docxBytes } from "./fixtures/transcript-docx.ts";
import { readSearch } from "./collection-page.ts";
import { pdfBytes } from "./fixtures/transcript-pdf.ts";
import { readRecord } from "./record-page.ts";
import { readTranscript } from "./transcript-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "transcript-output-ui-"));
  roots.push(dir);
  return dir;
}

const encoder = new TextEncoder();

/** The pasted original; the same words are also imported as files below. */
const PASTED = 'Alice: "The budget is fixed," she said.\n\nBob: We can work within it — café.';
const TEXT_FILE = "Plain text notes with a quote.\n";
const MARKDOWN = "# Notes\n\nA markdown paragraph.\n";
const DOCX_PARAGRAPHS = ["Alice: A DOCX paragraph."];
const PDF_PAGES = [["Alice: A PDF paragraph."]] as const;

/** Start the real application over a temporary workspace. */
async function running(): Promise<{ readonly base: string; readonly app: Application }> {
  const app = await startApplication({ dataDirectory: tempDir(), port: 0 });
  return { base: app.url, app };
}

/** Read one creation form, submit it and return the new record's id. */
async function createChild(
  base: string,
  path: string,
  values: Readonly<Record<string, string>>,
): Promise<string> {
  const page = await get(base, path);
  assert.equal(page.status, 200, `${path} is rendered`);
  const reply = await submit(base, path, parseForm(page.body), values);
  assert.equal(reply.status, 303, `${path} creates the record: ${reply.body.slice(0, 300)}`);
  const location = String(reply.headers.location);
  return decodeURIComponent(location.split("/").pop() as string);
}

/** The client, engagement and project creation values the pages require. */
const CLIENT_VALUES = {
  name: "Acme <Ltd>",
  background: "",
  contacts: "",
  stakeholders: "",
  requirements: "",
  objectives: "",
};

/** Submit a rendered multipart import form, exactly as a browser would. */
async function importThrough(
  base: string,
  pagePath: string,
  values: Readonly<Record<string, string | { readonly filename: string; readonly body: string | Uint8Array }>>,
): Promise<string> {
  const page = await get(base, pagePath);
  assert.equal(page.status, 200, `${pagePath} is rendered`);
  const form = parseForm(page.body);
  assert.equal(form.method, "post", "the import form posts");
  const reply = await submit(base, pagePath, form, values);
  assert.equal(reply.status, 200, `the import from ${pagePath} succeeds: ${reply.body.slice(0, 600)}`);
  return reply.body;
}

/** The Result section of a result page. */
function resultSection(resultPage: string): string {
  return sectionOf(resultPage, "Result");
}

/** The anchor of the committed meeting a result page shows. */
function resultMeetingAnchor(resultPage: string): string {
  const meeting = readTranscript(resultPage).meeting();
  assert.notEqual(meeting.href, "", "the result page links the meeting it committed to");
  return meeting.text;
}

/** The meeting path a result page links, unescaped. */
function resultMeetingHref(resultPage: string): string {
  return readTranscript(resultPage).meeting().href;
}

/** The visible text of a fragment of markup: tags removed, entities decoded. */
function visibleText(markup: string): string {
  return unescapeHtml(markup.replace(/<[^>]*>/g, ""));
}

/** The conflict list items of a result page, exactly as rendered. */
async function conflictItems(resultPage: string): Promise<string[]> {
  const conflicts = await readTranscript(resultPage).conflicts();
  return conflicts.map((entry) => entry.text);
}

/** The `Source:` line of a passage reader page, as a person reads it, with its format code. */
function readerSourceLine(document: string): string {
  const source = readTranscript(document).source();
  assert.notEqual(source.filename, "", "the passage reader names its source");
  return `${source.filename} ${source.formatLabel} (${source.format})`;
}

describe("transcript output: readable meeting metadata", () => {
  it("names the meeting in the attachment introduction with a readable, linked date", async () => {
    const { base, app } = await running();
    try {
      const clientId = await createChild(base, "/clients/new", CLIENT_VALUES);
      const engagementId = await createChild(base, `/clients/${clientId}/engagements/new`, {
        name: "Eng & Co",
        objectives: "Test",
        status: "active",
      });
      const meetingId = await createChild(base, `/engagements/${engagementId}/meetings/new`, {
        title: "Kickoff <notes>",
        date: "2026-02-02",
        notes: "Agenda",
      });
      const page = await get(base, `/meetings/${encodeURIComponent(meetingId)}/transcripts/import`);
      assert.equal(page.status, 200);
      const expected =
        `<a href="/meetings/${escapeHtml(encodeURIComponent(meetingId))}">` +
        `<time datetime="2026-02-02">Mon 2 Feb 2026</time> — Kickoff &lt;notes&gt;</a>`;
      assert.ok(
        page.body.includes(
          `This attaches one transcript to the meeting ${expected}. Its title, date, notes and project are kept.`,
        ),
        "the introduction names the meeting with the readable date and the escaped title",
      );
      assert.ok(!page.body.includes("<notes>"), "the stored title is escaped");

      // Following the rendered href opens that meeting.
      const href = /This attaches one transcript to the meeting <a href="([^"]+)"[^>]*>/.exec(page.body)![1];
      const followed = await get(base, unescapeHtml(href));
      assert.equal(followed.status, 200, "the introduction link opens the meeting");
      assert.match(followed.body, /<h1>Kickoff &lt;notes&gt;<\/h1>/);
    } finally {
      await app.close();
    }
  });

  it("reports a repeat's conflicts as labelled supplied and kept values with exact machine dates", async () => {
    const { base, app } = await running();
    try {
      const clientId = await createChild(base, "/clients/new", CLIENT_VALUES);
      const engagementId = await createChild(base, `/clients/${clientId}/engagements/new`, {
        name: "Alpha",
        objectives: "Test",
        status: "active",
      });
      const engagementImport = `/engagements/${engagementId}/transcripts/import`;
      const original = await importThrough(base, engagementImport, {
        title: "Paste meeting",
        date: "2026-01-10",
        notes: "Imported notes",
        projectId: "",
        paste: PASTED,
        file: { filename: "", body: "" },
      });
      const canonicalHref = resultMeetingHref(original);
      assert.equal((await conflictItems(original)).length, 0, "a first import reports no conflict list");
      assert.deepEqual(readTranscript(original).meeting(), {
        href: canonicalHref,
        datetime: "2026-01-10",
        text: "Sat 10 Jan 2026 — Paste meeting",
        title: "Paste meeting",
      });

      // The canonical meeting keeps one transcript, so a distinct original is
      // refused; an exact repeat is accepted and explains itself.
      const repeat = await importThrough(base, engagementImport, {
        title: "A different title",
        date: "2026-02-01",
        notes: "A different note",
        projectId: "",
        paste: PASTED,
        file: { filename: "", body: "" },
      });
      assert.equal(
        resultMeetingAnchor(repeat),
        "Sat 10 Jan 2026 — Paste meeting",
        "the canonical meeting is named readably and links its own record",
      );
      assert.match(readTranscript(repeat).explanation(), /exact original is already stored/);
      assert.equal(resultMeetingHref(repeat), canonicalHref, "the canonical meeting is still linked");

      const items = await conflictItems(repeat);
      assert.equal(items.length, 3, "exactly three conflict entries are shown");
      assert.deepEqual(items.map(visibleText), [
        "Title submitted A different title kept Paste meeting",
        "Date submitted Sun 1 Feb 2026 kept Sat 10 Jan 2026",
        "Notes submitted A different note kept Imported notes",
      ]);
      // Both dates keep their exact machine value beside the readable text.
      const dateEntry = await readTranscript(repeat).conflict("Date");
      assert.notEqual(dateEntry, undefined, "the repeat reports the date conflict");
      assert.deepEqual(dateEntry!.datetimes, ["2026-02-01", "2026-01-10"]);
      assert.equal(dateEntry!.submitted, "Sun 1 Feb 2026", "the submitted date reads readably");
      assert.equal(dateEntry!.kept, "Sat 10 Jan 2026", "the kept date reads readably");

      // An identical repeat of the same original reports no conflicts at all.
      const exact = await importThrough(base, engagementImport, {
        title: "Paste meeting",
        date: "2026-01-10",
        notes: "Imported notes",
        projectId: "",
        paste: PASTED,
        file: { filename: "", body: "" },
      });
      assert.equal((await readTranscript(exact).conflicts()).length, 0, "an exact repeat shows no conflict list");

      // The canonical meeting still reads with its own stored metadata.
      const preserved = await get(base, canonicalHref);
      assert.equal(preserved.status, 200);
      assert.match(preserved.body, /<h1>Paste meeting<\/h1>/);
      assert.match(preserved.body, /<time datetime="2026-01-10">Sat 10 Jan 2026<\/time>/);
      assert.match(preserved.body, /Imported notes/);
    } finally {
      await app.close();
    }
  });

  it("shows a repeat's Notes conflict with its own line breaks and repeated spaces", async () => {
    const { base, app } = await running();
    try {
      const clientId = await createChild(base, "/clients/new", CLIENT_VALUES);
      const engagementId = await createChild(base, `/clients/${clientId}/engagements/new`, {
        name: "Alpha",
        objectives: "Test",
        status: "active",
      });
      const engagementImport = `/engagements/${engagementId}/transcripts/import`;
      // Two notes that differ only in where one line break and one double
      // space fall; collapsing whitespace would make them the same sentence.
      const firstNotes = "Call  Ada\nSend email";
      const repeatNotes = "Call\nAda  Send email";
      await importThrough(base, engagementImport, {
        title: "Review",
        date: "2026-12-08",
        notes: firstNotes,
        projectId: "",
        paste: "Agenda",
        file: { filename: "", body: "" },
      });
      const repeat = await importThrough(base, engagementImport, {
        title: "Review",
        date: "2026-12-08",
        notes: repeatNotes,
        projectId: "",
        paste: "Agenda",
        file: { filename: "", body: "" },
      });
      const entries = (await readTranscript(repeat).conflicts()).map((entry) => ({
        field: entry.field,
        submitted: entry.submitted,
        kept: entry.kept,
      }));
      assert.deepEqual(entries, [{ field: "Notes", submitted: repeatNotes, kept: firstNotes }]);
    } finally {
      await app.close();
    }
  });

  /**
   * Import `Agenda` into a fresh engagement once, then repeat it with only the
   * Notes changed, and read the repeat result's conflict entries through the
   * direct route renderer. Both imports go through the real route over an
   * on-disk store, so the page read here is the page the route serves.
   */
  async function repeatedNotesConflict(
    firstNotes: string,
    repeatNotes: string,
  ): Promise<{ field: string; submitted: string; kept: string }[]> {
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient(CLIENT_VALUES);
      const engagement = await store.createEngagement({ clientId: client.id, name: "Alpha" });
      assert.equal(engagement.id, "engagement-1", "a fresh store names its first engagement engagement-1");
      const path = `/engagements/${engagement.id}/transcripts/import`;
      const post = transcriptImportRoutes(store).engagementImport.post!;
      const importWith = async (notes: string) =>
        await post.render({
          method: "POST",
          path,
          form: { title: "Review", date: "2026-12-08", notes, projectId: "", paste: "Agenda" },
          file: null,
        });
      await importWith(firstNotes);
      const repeat = await importWith(repeatNotes);
      const conflicts = await readTranscript(repeat.html).conflicts();
      return conflicts.map((entry) => ({
        field: entry.field,
        submitted: entry.submitted,
        kept: entry.kept,
      }));
    } finally {
      await store.close();
    }
  }

  it("counts the trailing spaces of the submitted Notes value", async () => {
    const entries = await repeatedNotesConflict("Call\nOK", "Call\nOK  ");
    assert.deepEqual(entries, [
      { field: "Notes", submitted: "Call\nOK  [2 trailing spaces]", kept: "Call\nOK" },
    ]);
  });

  it("counts the trailing spaces of the kept Notes value", async () => {
    const entries = await repeatedNotesConflict("Call\nOK  ", "Call\nOK");
    assert.deepEqual(entries, [
      { field: "Notes", submitted: "Call\nOK", kept: "Call\nOK  [2 trailing spaces]" },
    ]);
  });

  it("links both sides of a project conflict by name and marks an empty side", async () => {
    const { base, app } = await running();
    try {
      const clientId = await createChild(base, "/clients/new", CLIENT_VALUES);
      const engagementId = await createChild(base, `/clients/${clientId}/engagements/new`, {
        name: "Alpha",
        objectives: "Test",
        status: "active",
      });
      const firstProjectId = await createChild(base, `/engagements/${engagementId}/projects/new`, {
        name: "Phase <1>",
        objectives: "Test",
        status: "active",
      });
      const secondProjectId = await createChild(base, `/engagements/${engagementId}/projects/new`, {
        name: "Sibling <project>",
        objectives: "Test",
        status: "active",
      });
      const engagementImport = `/engagements/${engagementId}/transcripts/import`;
      const first = await importThrough(base, engagementImport, {
        title: "Project meeting",
        date: "2026-01-05",
        notes: "",
        projectId: secondProjectId,
        paste: PASTED,
        file: { filename: "", body: "" },
      });
      assert.equal((await conflictItems(first)).length, 0, "the first import reports no conflict");

      // Two different resolvable ids: each side links its own project by name.
      const repeat = await importThrough(base, engagementImport, {
        title: "Project meeting",
        date: "2026-01-05",
        notes: "",
        projectId: firstProjectId,
        paste: PASTED,
        file: { filename: "", body: "" },
      });
      const projectEntry = await readTranscript(repeat).conflict("Project");
      assert.notEqual(projectEntry, undefined, "the repeat reports the project conflict");
      assert.equal(projectEntry!.submitted, "Phase <1>", "the submitted project reads by its own name");
      assert.equal(projectEntry!.kept, "Sibling <project>", "the kept project reads by its own name");
      assert.deepEqual(
        projectEntry!.links,
        [
          { label: "Phase <1>", href: `/projects/${encodeURIComponent(firstProjectId)}` },
          { label: "Sibling <project>", href: `/projects/${encodeURIComponent(secondProjectId)}` },
        ],
        "both sides of the project conflict link their own project",
      );
      assert.ok(!projectEntry!.text.includes(firstProjectId), "the stored project id is never shown");

      // An empty submitted project against a kept project reads `(no project)`.
      const empty = await importThrough(base, engagementImport, {
        title: "Project meeting",
        date: "2026-01-05",
        notes: "",
        projectId: "",
        paste: PASTED,
        file: { filename: "", body: "" },
      });
      const emptyEntry = await readTranscript(empty).conflict("Project");
      assert.notEqual(emptyEntry, undefined, "the empty project conflict is reported");
      assert.equal(emptyEntry!.submitted, "(no project)", "an empty submitted project says so");
      assert.equal(emptyEntry!.kept, "Sibling <project>");
      assert.deepEqual(
        emptyEntry!.links,
        [{ label: "Sibling <project>", href: `/projects/${encodeURIComponent(secondProjectId)}` }],
        "only the kept project is linked",
      );
    } finally {
      await app.close();
    }
  });

  it("shows a conflict project the presentation snapshot cannot name as escaped, unlinked text", async () => {
    // The kept project is omitted from the presentation snapshot only: the
    // import itself still validates and commits through the real store, then
    // the result cannot resolve that project's name, so it shows the stored id
    // as escaped, unlinked text.
    const store = await openStore(tempDir());
    try {
      const client = await store.createClient(CLIENT_VALUES);
      const engagement = await store.createEngagement({ clientId: client.id, name: "Alpha" });
      const omitted = await store.createProject({ engagementId: engagement.id, name: "Omitted <project>" });
      const path = `/engagements/${encodeURIComponent(engagement.id)}/transcripts/import`;
      const realServer = await startServer({ store, port: 0, routes: registerRoutes(store) });
      try {
        const page = await get(realServer.origin, path);
        const reply = await submit(realServer.origin, path, parseForm(page.body), {
          title: "Omitted",
          date: "2026-01-05",
          notes: "",
          projectId: omitted.id,
          paste: PASTED,
          file: { filename: "", body: "" },
        });
        assert.equal(reply.status, 200, "the meeting is created in the project");
        assert.equal((await conflictItems(reply.body)).length, 0, "the first import reports no conflict");
      } finally {
        await realServer.close();
      }

      const view = new Proxy(store, {
        get(target, property, receiver) {
          if (property === "snapshot") {
            return () => {
              const snapshot = target.snapshot();
              return {
                ...snapshot,
                projects: snapshot.projects.filter((project) => project.id !== omitted.id),
              };
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as Store;
      const filteredServer = await startServer({ store, port: 0, routes: registerRoutes(view) });
      try {
        const page = await get(filteredServer.origin, path);
        const reply = await submit(filteredServer.origin, path, parseForm(page.body), {
          title: "Omitted",
          date: "2026-01-05",
          notes: "",
          projectId: "",
          paste: PASTED,
          file: { filename: "", body: "" },
        });
        assert.equal(reply.status, 200, `the repeat succeeds: ${reply.body.slice(0, 300)}`);
        const unresolvedEntry = await readTranscript(reply.body).conflict("Project");
        assert.notEqual(unresolvedEntry, undefined, "the unresolvable project conflict is reported");
        assert.equal(unresolvedEntry!.text, `Project submitted (no project) kept ${omitted.id}`);
        assert.equal(unresolvedEntry!.kept, omitted.id, "the unresolvable kept id is shown escaped, never under a name it does not have");
        assert.deepEqual(unresolvedEntry!.links, [], "the unresolvable id is never turned into a link");
        assert.equal(unresolvedEntry!.text.includes("Omitted <project>"), false, "no name is invented for an id that cannot be resolved");
      } finally {
        await filteredServer.close();
      }
    } finally {
      await store.close();
    }
  });
});

describe("transcript output: readable source formats", () => {
  it("names each stored format on the meeting row and the reader header, and follows every link", async () => {
    const { base, app } = await running();
    try {
      const clientId = await createChild(base, "/clients/new", CLIENT_VALUES);
      const engagementId = await createChild(base, `/clients/${clientId}/engagements/new`, {
        name: "Alpha",
        objectives: "Test",
        status: "active",
      });
      const inputs: readonly {
        readonly label: string;
        readonly description: string;
        readonly format: string;
        readonly values: Readonly<Record<string, string | { readonly filename: string; readonly body: string | Uint8Array }>>;
        readonly text: string;
        readonly filename: string;
      }[] = [
        {
          label: "paste",
          description: "Pasted text",
          format: "paste",
          values: { paste: PASTED, file: { filename: "", body: "" } },
          text: PASTED,
          filename: "Pasted text",
        },
        {
          label: "txt",
          description: "Plain text",
          format: "txt",
          values: { paste: "", file: { filename: "notes <1>.txt", body: encoder.encode(TEXT_FILE) } },
          text: TEXT_FILE.trimEnd(),
          filename: "notes <1>.txt",
        },
        {
          label: "markdown",
          description: "Markdown document",
          format: "markdown",
          values: { paste: "", file: { filename: "notes.md", body: encoder.encode(MARKDOWN) } },
          text: "# Notes",
          filename: "notes.md",
        },
        {
          label: "docx",
          description: "Word document",
          format: "docx",
          values: { paste: "", file: { filename: "blocks.docx", body: docxBytes(DOCX_PARAGRAPHS) } },
          text: "Alice: A DOCX paragraph.",
          filename: "blocks.docx",
        },
        {
          label: "pdf",
          description: "PDF document",
          format: "pdf",
          values: { paste: "", file: { filename: "report.pdf", body: pdfBytes(PDF_PAGES) } },
          text: "Alice: A PDF paragraph.",
          filename: "report.pdf",
        },
      ];

      const engagementImport = `/engagements/${engagementId}/transcripts/import`;
      for (const input of inputs) {
        // Each format gets its own meeting, because a manual meeting keeps one
        // transcript; the created meeting's own page lists its source row.
        const result = await importThrough(base, engagementImport, {
          title: `${input.label} meeting`,
          date: "2026-02-02",
          notes: "",
          projectId: "",
          ...input.values,
        });
        const meetingHref = resultMeetingHref(result);
        const meetingPage = await get(base, meetingHref);
        assert.equal(meetingPage.status, 200, `${input.label} meeting page is readable`);
        const rows = meetingSourceRows(base, meetingHref, meetingPage.body);
        assert.equal(rows.length, 1, `${input.label} meeting lists its one source`);
        const row = rows[0]!;
        assert.equal(row.filename, input.filename, `${input.label} shows its stored filename, escaped`);
        assert.equal(row.format, input.format, `${input.label} keeps its short format span`);

        // The row shows the description before the short code in parentheses.
        const sourceRow = readRecord(meetingPage.body).sourceNamed(input.filename);
        assert.equal(sourceRow.formatLabel, input.description, `${input.label} row reads its format description`);
        assert.equal(sourceRow.format, input.format);

        // The reader header names the same file and format, escaped.
        const passages = await get(base, row.passages);
        assert.equal(passages.status, 200, `${input.label} passages are served`);
        assert.deepEqual(readTranscript(passages.body).source(), {
          filename: input.filename,
          formatLabel: input.description,
          format: input.format,
        }, `${input.label} reader header names the file and its own format in words`);

        // The original returns the exact bytes, the text the exact extraction.
        const original = await get(base, row.original);
        assert.equal(original.status, 200);
        const supplied = input.values.file;
        if (input.label === "paste") {
          assert.equal(original.body, PASTED, "the pasted original is its own exact text");
        } else {
          assert.deepEqual(original.bytes, Buffer.from((supplied as { readonly body: Uint8Array }).body), `${input.label} original is exact`);
        }
        const text = await get(base, row.text);
        assert.equal(text.status, 200);
        assert.ok(text.body.includes(input.text), `${input.label} text is the exact extraction`);
        if (input.label === "txt") assert.equal(text.body, TEXT_FILE, "the TXT text is the file's exact text");

        // Every rendered passage bookmark lands on its own passage in that
        // source's reader.
        const rendered = renderedPassages(passages.body);
        assert.ok(rendered.length > 0, `${input.label} renders a passage`);
        for (const passage of rendered) {
          await resolvePassageLink(base, row.passages, passage, passage.text);
        }
      }
    } finally {
      await app.close();
    }
  });

  it("opens a rendered search-result bookmark on its own passage page and fragment", async () => {
    const { base, app } = await running();
    try {
      const clientId = await createChild(base, "/clients/new", CLIENT_VALUES);
      const engagementId = await createChild(base, `/clients/${clientId}/engagements/new`, {
        name: "Alpha",
        objectives: "Test",
        status: "active",
      });
      const result = await importThrough(base, `/engagements/${engagementId}/transcripts/import`, {
        title: "Search meeting",
        date: "2026-02-02",
        notes: "",
        projectId: "",
        paste: PASTED,
        file: { filename: "", body: "" },
      });
      const meetingHref = resultMeetingHref(result);
      const rows = meetingSourceRows(base, meetingHref, (await get(base, meetingHref)).body);
      assert.equal(rows.length, 1);
      const search = await get(base, `/search?q=${encodeURIComponent("budget")}`);
      assert.equal(search.status, 200);
      const hit = readSearch(search.body).group("Passages")?.rows[0];
      assert.notEqual(hit, undefined, "the search page shows the passage hit");
      const href = hit!.field("Source")?.links[0]?.href ?? "";
      assert.ok(href.includes("#"), "the search link carries a passage bookmark");
      const resolved = splitLink(base, "/search", href);
      assert.equal(
        resolved.path,
        splitLink(base, "/", rows[0]!.passages).path,
        "the bookmark names that source's own reader page",
      );
      const destination = await get(base, href);
      assert.equal(destination.status, 200, "the bookmark destination is readable");
      const anchor = decodeURIComponent(resolved.fragment);
      const targets = renderedPassages(destination.body).filter((row) => row.anchor === anchor);
      assert.equal(targets.length, 1, "the fragment targets exactly one passage row");
      assert.match(targets[0]!.text, /budget/i, "the target row shows the quoted passage");
      assert.equal(readerSourceLine(destination.body), "Pasted text Pasted text (paste)", "the bookmark's page is that source's reader");    } finally {
      await app.close();
    }
  });
});
