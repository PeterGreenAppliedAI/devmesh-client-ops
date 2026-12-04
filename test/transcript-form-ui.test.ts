/**
 * The transcript import forms as an operator sees them: one create
 * presentation (`Meeting details`, then `Transcript source`) and one attachment
 * presentation (`Transcript source` only), each drawn from a single definition
 * so the GET page and every `FormError` correction page are the same usable
 * form, and each refusal is shown in the operator's own words beside the field
 * it is about while the raw validator message reaches programmatic callers
 * unchanged.
 *
 * Everything here goes over ordinary loopback HTTP against the real registered
 * routes: forms are read from the page markup and submitted through the shared
 * multipart fixture, and a request the browser could not build (an omitted
 * control, a project the select does not offer) is hand-built.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml, FormError } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import {
  engagementImportHref,
  meetingImportHref,
  projectImportHref,
  transcriptImportRoutes,
} from "../src/transcript-import-pages.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { FILE_CONTROL, PASTE_CONTROL } from "../src/transcript-multipart.ts";
import {
  BOUNDARY,
  get,
  keepAliveTransport,
  MULTIPART_TYPE,
  parseForm,
  send,
  submit,
  type ParsedForm,
  type Reply,
} from "./fixtures/transcript-http.ts";

// ---------------------------------------------------------------------------
// Fixture and helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "transcript-form-ui-"));
  roots.push(dir);
  return dir;
}

interface Fixture {
  readonly store: Store;
  readonly dir: string;
  readonly origin: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly secondProjectId: string;
  readonly foreignProjectId: string;
  readonly meetingId: string;
  close(): Promise<void>;
}

async function running(): Promise<Fixture> {
  const dir = tempDir();
  const store = await openStore(dir);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  const client = await store.createClient({ name: "Acme" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Engagement" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Proj one" });
  const second = await store.createProject({ engagementId: engagement.id, name: "Second" });
  const sibling = await store.createEngagement({ clientId: client.id, name: "Sibling" });
  const foreign = await store.createProject({ engagementId: sibling.id, name: "Foreign" });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Manual meeting",
    date: "2026-01-10",
    notes: "Kept notes",
  });
  return {
    store,
    dir,
    origin: server.origin,
    engagementId: engagement.id,
    projectId: project.id,
    secondProjectId: second.id,
    foreignProjectId: foreign.id,
    meetingId: meeting.id,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

/** The one multipart import form on a page, ignoring an archive Restore form. */
function importFormOf(document: string): string {
  const forms = [...document.matchAll(/<form[^>]*>[\s\S]*?<\/form>/g)].map((match) => match[0]);
  const imports = forms.filter((form) => /enctype="multipart\/form-data"/.test(form));
  assert.equal(imports.length, 1, "the page carries exactly one multipart import form");
  return imports[0];
}

/** The multipart import form of a page, parsed. */
function importForm(document: string): ParsedForm {
  return parseForm(importFormOf(document));
}

/** One rendered fieldset: its legend, its guidance and its markup. */
interface Group {
  readonly legend: string;
  readonly guidance: string;
  readonly inner: string;
}

function groupsOf(form: string): Group[] {
  return [...form.matchAll(/<fieldset>[\s\S]*?<\/fieldset>/g)].map((match) => {
    const inner = match[0];
    const legend = /<legend>([^<]*)<\/legend>/.exec(inner)?.[1] ?? "";
    const guidance = /<p class="group-guidance">([^<]*)<\/p>/.exec(inner)?.[1] ?? "";
    return { legend: unescape(legend), guidance: unescape(guidance), inner };
  });
}

function unescape(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The control names of a fieldset, in the order they are rendered. */
function namesIn(group: Group): string[] {
  return [...group.inner.matchAll(/<(?:input|textarea|select)[^>]*\sname="([^"]+)"/g)].map((match) =>
    unescape(match[1]),
  );
}

/** True when the control's label precedes it and points at its id. */
function labelledBefore(group: Group, name: string): boolean {
  const label = group.inner.indexOf(`<label for="field-${name}">`);
  const control = group.inner.indexOf(`name="${name}"`);
  return label >= 0 && control >= 0 && label < control;
}

/** The alert's visible text on a page. */
function alertOf(document: string): string {
  const alert = /<div role="alert">([\s\S]*?)<\/div>/.exec(document);
  assert.ok(alert !== null, "the page carries an alert");
  return unescape(alert[1].replace(/<[^>]+>/g, " ")).trim();
}

/** The message the control for `field` points at, or null when it is unmarked. */
function inlineOf(document: string, field: string): string | null {
  const control = new RegExp(
    `<(?<tag>input|textarea|select)[^>]*\\sid="field-${field}"[^>]*\\saria-invalid="true"\\saria-describedby="(?<described>[^"]+)"`,
  ).exec(document);
  if (control === null || control.groups === undefined) return null;
  const message = new RegExp(`<p id="${control.groups.described}">([^<]*)</p>`).exec(document);
  return message === null ? null : unescape(message[1]);
}

/** The controls the page marks invalid, in rendered order. */
function invalidFields(document: string): string[] {
  return [...document.matchAll(/<(?:input|textarea|select)[^>]*\sname="([^"]+)"[^>]*\saria-invalid="true"/g)].map(
    (match) => unescape(match[1]),
  );
}

/** One hand-built multipart part. */
interface HandPart {
  readonly name: string;
  readonly body: string;
  readonly filename?: string;
}

function multipartBody(parts: readonly HandPart[]): Buffer {
  const pieces = parts.map((part) => {
    const disposition = [`name="${part.name}"`];
    if (part.filename !== undefined) disposition.push(`filename="${part.filename}"`);
    const head = [
      `--${BOUNDARY}`,
      `Content-Disposition: form-data; ${disposition.join("; ")}`,
      ...(part.filename !== undefined ? ["Content-Type: application/octet-stream"] : []),
      "",
      "",
    ].join("\r\n");
    return Buffer.concat([Buffer.from(head, "utf8"), Buffer.from(part.body, "utf8"), Buffer.from("\r\n")]);
  });
  return Buffer.concat([...pieces, Buffer.from(`--${BOUNDARY}--\r\n`)]);
}

/** POST a hand-built multipart body, as only a hand-built request can. */
function handPost(origin: string, path: string, parts: readonly HandPart[]): Promise<Reply> {
  const transport = keepAliveTransport();
  return send(transport, origin, {
    method: "POST",
    path,
    contentType: MULTIPART_TYPE,
    body: multipartBody(parts),
  }).finally(() => transport.close());
}

/**
 * Submit a rendered import form as a browser would, always carrying the file
 * control: the fixture sends a file part only for a supplied file, so an
 * unselected picker is stated explicitly as the empty filename a browser sends.
 */
function submitForm(
  origin: string,
  path: string,
  form: ParsedForm,
  values: Readonly<Record<string, string | { readonly filename: string; readonly body: string | Uint8Array }>> = {},
): Promise<Reply> {
  const withFile = form.controls.has(FILE_CONTROL) && !Object.hasOwn(values, FILE_CONTROL)
    ? { ...values, [FILE_CONTROL]: { filename: "", body: "" } }
    : values;
  return submit(origin, path, form, withFile);
}

/** What a refusal must leave untouched: the records, the journal and the files. */
function snapshot(store: Store, dir: string): string {
  const state = store.snapshot();
  return JSON.stringify({
    clients: state.clients,
    engagements: state.engagements,
    projects: state.projects,
    meetings: state.meetings,
    transcripts: state.transcripts ?? [],
    activity: state.activity ?? [],
    originals: originals(dir),
  });
}

function originals(dir: string): string[] {
  try {
    return readdirSync(join(dir, "originals")).sort();
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// The two presentations
// ---------------------------------------------------------------------------

describe("transcript import presentations", () => {
  it("gives the engagement form one grouped create presentation", async () => {
    const fixture = await running();
    try {
      const path = engagementImportHref(fixture.engagementId);
      const page = await get(fixture.origin, path);
      assert.equal(page.status, 200);
      const form = importFormOf(page.body);
      assert.ok(form.includes(`action="${escapeHtml(path)}"`), "the form posts to its own URL");
      assert.match(form, /enctype="multipart\/form-data"/);
      const groups = groupsOf(form);
      assert.deepEqual(
        groups.map((group) => group.legend),
        ["Meeting details", "Transcript source"],
      );
      assert.deepEqual(namesIn(groups[0]!), ["title", "date", "notes", "projectId"]);
      assert.deepEqual(namesIn(groups[1]!), [PASTE_CONTROL, FILE_CONTROL]);
      for (const group of groups) {
        for (const name of namesIn(group)) assert.ok(labelledBefore(group, name), `the label precedes ${name}`);
      }
      assert.match(groups[0]!.inner, /<input type="text"[^>]*id="field-title"[^>]*required>/);
      assert.match(groups[0]!.inner, /<input type="date"[^>]*id="field-date"[^>]*required>/);
      assert.ok(groups[0]!.inner.includes('<label for="field-notes">Notes (optional)</label>'));
      assert.ok(
        groups[0]!.inner.includes(
          '<label for="field-projectId">Project (inside this engagement) (optional)</label>',
        ),
      );
      assert.match(groups[0]!.inner, /<select[^>]*id="field-projectId"/);
      assert.equal(parseForm(form).controls.get("projectId")!.value, "");
      // The guidance applies to both alternatives, so it sits once below the legend.
      assert.equal(groups[1]!.guidance, "Paste text or choose one file.");
      assert.equal((form.match(/Paste text or choose one file\./g) ?? []).length, 1);
      for (const name of [PASTE_CONTROL, FILE_CONTROL]) {
        assert.ok(!new RegExp(`name="${name}"[^>]*\\srequired`).test(form), `the ${name} control is not required`);
      }
      assert.match(groups[1]!.inner, /alternative/);
      assert.match(
        form,
        /<button class="action-primary" type="submit">Import transcript<\/button>\s*<\/form>$/,
      );
      assert.equal((form.match(/<button/g) ?? []).length, 1, "the only submit is the create button");
      assert.ok(unescape(page.body).includes("Supported formats:"));
      assert.match(unescape(page.body), /15 MiB/);
      assert.ok(!page.body.includes('class="archive-notice"'), "an active scope carries no notice");
    } finally {
      await fixture.close();
    }
  });

  it("posts the project form to the project URL with P selected and the meeting form to M's URL", async () => {
    const fixture = await running();
    try {
      const projectPath = projectImportHref(fixture.projectId);
      const projectPage = await get(fixture.origin, projectPath);
      assert.equal(projectPage.status, 200);
      const projectForm = importFormOf(projectPage.body);
      assert.ok(projectForm.includes(`action="${escapeHtml(projectPath)}"`));
      assert.deepEqual(
        groupsOf(projectForm).map((group) => group.legend),
        ["Meeting details", "Transcript source"],
      );
      assert.equal(parseForm(projectForm).controls.get("projectId")!.value, fixture.projectId);

      const meetingPath = meetingImportHref(fixture.meetingId);
      const meetingPage = await get(fixture.origin, meetingPath);
      assert.equal(meetingPage.status, 200);
      const meetingForm = importFormOf(meetingPage.body);
      assert.ok(meetingForm.includes(`action="${escapeHtml(meetingPath)}"`));
      const groups = groupsOf(meetingForm);
      assert.deepEqual(
        groups.map((group) => group.legend),
        ["Transcript source"],
      );
      assert.deepEqual(namesIn(groups[0]!), [PASTE_CONTROL, FILE_CONTROL]);
      assert.equal(groups[0]!.guidance, "Paste text or choose one file.");
      assert.deepEqual([...parseForm(meetingForm).controls.keys()], [PASTE_CONTROL, FILE_CONTROL]);
      assert.match(
        meetingForm,
        /<button class="action-primary" type="submit">Attach transcript<\/button>\s*<\/form>$/,
      );
    } finally {
      await fixture.close();
    }
  });

  it("keeps both presentations, guidance and notices on correction pages", async () => {
    const fixture = await running();
    try {
      // An archived URL project whose correction selects an active sibling: the
      // URL project's notice stays, and the correction keeps both groups.
      await fixture.store.setArchived("project", fixture.projectId, true);
      const projectPath = projectImportHref(fixture.projectId);
      const correction = await submitForm(
        fixture.origin,
        projectPath,
        importForm((await get(fixture.origin, projectPath)).body),
        { title: "Review", date: "2026-02-30", projectId: fixture.secondProjectId, [PASTE_CONTROL]: "Words." },
      );
      assert.equal(correction.status, 400);
      assert.match(correction.body, /class="archive-notice"/);
      const form = importFormOf(correction.body);
      const groups = groupsOf(form);
      assert.deepEqual(
        groups.map((group) => group.legend),
        ["Meeting details", "Transcript source"],
      );
      assert.equal(groups[1]!.guidance, "Paste text or choose one file.");
      assert.match(groups[1]!.inner, /alternative/);
      assert.match(
        form,
        /<button class="action-primary" type="submit">Import transcript<\/button>\s*<\/form>$/,
      );
      assert.ok(unescape(correction.body).includes("Supported formats:"));
      assert.match(unescape(correction.body), /15 MiB/);

      // A meeting attachment correction keeps only the source group, the
      // attachment wording and the meeting's archive notice.
      await fixture.store.setArchived("project", fixture.projectId, false);
      await fixture.store.setArchived("engagement", fixture.engagementId, true);
      const meetingPath = meetingImportHref(fixture.meetingId);
      const meetingCorrection = await submitForm(
        fixture.origin,
        meetingPath,
        importForm((await get(fixture.origin, meetingPath)).body),
        { [PASTE_CONTROL]: "", [FILE_CONTROL]: { filename: "", body: "" } },
      );
      assert.equal(meetingCorrection.status, 400);
      assert.match(meetingCorrection.body, /class="archive-notice"/);
      const meetingForm = importFormOf(meetingCorrection.body);
      assert.deepEqual(
        groupsOf(meetingForm).map((group) => group.legend),
        ["Transcript source"],
      );
      assert.equal(groupsOf(meetingForm)[0]!.guidance, "Paste text or choose one file.");
      assert.match(
        meetingForm,
        /<button class="action-primary" type="submit">Attach transcript<\/button>\s*<\/form>$/,
      );
      assert.ok(unescape(meetingCorrection.body).includes("Supported formats:"));
      assert.ok(unescape(meetingCorrection.body).includes("Keep the whole submission"));
    } finally {
      await fixture.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Refusals, in the operator's own words
// ---------------------------------------------------------------------------

describe("transcript import refusals", () => {
  it("says Title is required for a blank title and keeps the raw message on a direct call", async () => {
    const fixture = await running();
    try {
      const path = engagementImportHref(fixture.engagementId);
      const before = snapshot(fixture.store, fixture.dir);
      const reply = await submitForm(fixture.origin, path, importForm((await get(fixture.origin, path)).body), {
        title: "",
        date: "2026-05-01",
        [PASTE_CONTROL]: "Words.",
      });
      assert.equal(reply.status, 400);
      assert.equal(alertOf(reply.body), "Title is required");
      assert.equal(inlineOf(reply.body, "title"), "Title is required");
      assert.deepEqual(invalidFields(reply.body), ["title"]);
      assert.deepEqual(snapshot(fixture.store, fixture.dir), before, "a refusal writes nothing");

      // A direct route call still throws the validator's full message.
      const table = transcriptImportRoutes(fixture.store);
      await assert.rejects(
        async () =>
          table.engagementImport.post!.render({
            method: "POST",
            path,
            form: { title: "", date: "2026-05-01", [PASTE_CONTROL]: "Words." },
            file: null,
          }),
        (error: unknown) =>
          error instanceof FormError &&
          error.message === "transcript target.create.title must be a nonblank string",
      );
    } finally {
      await fixture.close();
    }
  });

  it("says Enter a valid date for date and keeps every value escaped and editable", async () => {
    const fixture = await running();
    try {
      for (const metacharacters of [false, true]) {
        const title = metacharacters ? 'Review <b>"&amp;</b>' : "Review";
        const paste = metacharacters ? 'Words <script>alert("x")</script> & more' : "Words.";
        const path = engagementImportHref(fixture.engagementId);
        const before = snapshot(fixture.store, fixture.dir);
        const reply = await submitForm(fixture.origin, path, importForm((await get(fixture.origin, path)).body), {
          title,
          date: "2026-02-30",
          [PASTE_CONTROL]: paste,
        });
        assert.equal(reply.status, 400);
        assert.equal(alertOf(reply.body), "Enter a valid date for date");
        assert.equal(inlineOf(reply.body, "date"), "Enter a valid date for date");
        assert.deepEqual(invalidFields(reply.body), ["date"]);
        assert.deepEqual(snapshot(fixture.store, fixture.dir), before);
        const parsed = importForm(reply.body);
        assert.equal(parsed.controls.get("date")!.type, "text", "the rejected date stays editable text");
        assert.equal(parsed.controls.get("date")!.value, "2026-02-30");
        assert.equal(parsed.controls.get("title")!.value, title);
        assert.equal(parsed.controls.get(PASTE_CONTROL)!.value, paste);
        assert.ok(!reply.body.includes("<script>"), "the paste is escaped");
        assert.ok(!reply.body.includes("<b>"), "the title is escaped");
      }
    } finally {
      await fixture.close();
    }
  });

  it("keeps the existing missing-field refusal and attribution for an omitted title", async () => {
    const fixture = await running();
    try {
      const before = snapshot(fixture.store, fixture.dir);
      const reply = await handPost(fixture.origin, engagementImportHref(fixture.engagementId), [
        { name: "date", body: "2026-05-02" },
        { name: PASTE_CONTROL, body: "Words." },
        { name: FILE_CONTROL, body: "", filename: "" },
      ]);
      assert.equal(reply.status, 400);
      assert.ok(alertOf(reply.body).includes("creating a meeting needs a Title and a Date"));
      assert.equal(inlineOf(reply.body, "title"), "creating a meeting needs a Title and a Date");
      assert.deepEqual(snapshot(fixture.store, fixture.dir), before);
    } finally {
      await fixture.close();
    }
  });

  it("says Choose a project in this engagement and keeps the refused option escaped", async () => {
    const fixture = await running();
    try {
      for (const selection of [fixture.foreignProjectId, 'unknown"<b>&amp;\' title must be a nonblank string']) {
        const before = snapshot(fixture.store, fixture.dir);
        const reply = await handPost(fixture.origin, engagementImportHref(fixture.engagementId), [
          { name: "title", body: "Foreign" },
          { name: "date", body: "2026-06-01" },
          { name: "notes", body: "" },
          { name: "projectId", body: selection },
          { name: PASTE_CONTROL, body: "Fresh words." },
          { name: FILE_CONTROL, body: "", filename: "" },
        ]);
        assert.equal(reply.status, 400, selection);
        const alert = alertOf(reply.body);
        assert.ok(alert.includes("Choose a project in this engagement"), selection);
        assert.ok(!alert.includes("is not a project of engagement"), "the alert exposes no internal instruction");
        assert.equal(inlineOf(reply.body, "projectId"), "Choose a project in this engagement");
        assert.deepEqual(invalidFields(reply.body), ["projectId"]);
        assert.ok(
          reply.body.includes(
            `<option value="${escapeHtml(selection)}" selected>${escapeHtml(selection)} (not a valid choice)</option>`,
          ),
          selection,
        );
        assert.deepEqual(snapshot(fixture.store, fixture.dir), before);
      }
    } finally {
      await fixture.close();
    }
  });

  it("keeps the exactly-one-source refusal, its attribution and its submit label in both modes", async () => {
    const fixture = await running();
    try {
      for (const [path, label] of [
        [engagementImportHref(fixture.engagementId), "Import transcript"],
        [meetingImportHref(fixture.meetingId), "Attach transcript"],
      ] as const) {
        const form = importForm((await get(fixture.origin, path)).body);
        for (const sources of [
          { [PASTE_CONTROL]: "Text.", [FILE_CONTROL]: { filename: "words.txt", body: "Text." } },
          { [PASTE_CONTROL]: "", [FILE_CONTROL]: { filename: "", body: "" } },
        ]) {
          const before = snapshot(fixture.store, fixture.dir);
          const reply = await submitForm(
            fixture.origin,
            path,
            form,
            path.includes("/engagements/") ? { title: "Both", date: "2026-06-02", ...sources } : sources,
          );
          assert.equal(reply.status, 400, path);
          const alternatives = [
            "Paste transcript text (an alternative to the file below)",
            "Or choose a transcript file (an alternative to the text above)",
          ];
          for (const alternative of alternatives) {
            assert.ok(alertOf(reply.body).includes(alternative), `${path}: the alert names ${alternative}`);
            assert.ok((inlineOf(reply.body, PASTE_CONTROL) ?? "").includes(alternative), `${path}: beside Paste`);
          }
          assert.match(alertOf(reply.body), /exactly one transcript/, path);
          assert.deepEqual(invalidFields(reply.body), [PASTE_CONTROL], path);
          const corrected = importFormOf(reply.body);
          assert.ok(corrected.includes(`action="${escapeHtml(path)}"`), path);
          assert.match(corrected, /enctype="multipart\/form-data"/, path);
          assert.ok(corrected.includes(`>${label}</button>`), `${path}: the submit keeps its wording`);
          assert.deepEqual(snapshot(fixture.store, fixture.dir), before, path);
        }
      }
    } finally {
      await fixture.close();
    }
  });

  it("names a rejected file escaped beside an empty picker and never its bytes", async () => {
    const fixture = await running();
    try {
      const marker = "MARKER-FILE-BODY-7f3a";
      const filename = "bad <script>&.exe";
      const path = engagementImportHref(fixture.engagementId);
      const before = snapshot(fixture.store, fixture.dir);
      const reply = await submitForm(fixture.origin, path, importForm((await get(fixture.origin, path)).body), {
        title: "Unsupported",
        date: "2026-06-03",
        [FILE_CONTROL]: { filename, body: marker },
      });
      assert.equal(reply.status, 400);
      assert.ok(reply.body.includes(`Submitted file: ${escapeHtml(filename)}`), "the refused file is named escaped");
      assert.ok(!reply.body.includes("<script>"));
      assert.ok(!reply.body.includes(marker), "the file's bytes never reach the page");
      assert.match(reply.body, /<input type="file" id="field-file" name="file"[^>]*>/, "the picker is still empty");
      assert.deepEqual(snapshot(fixture.store, fixture.dir), before);
    } finally {
      await fixture.close();
    }
  });
});

// ---------------------------------------------------------------------------
// A corrected submission still works
// ---------------------------------------------------------------------------

describe("transcript import corrections", () => {
  it("commits the returned engagement correction with the corrected date", async () => {
    const fixture = await running();
    try {
      const path = engagementImportHref(fixture.engagementId);
      const refused = await submitForm(fixture.origin, path, importForm((await get(fixture.origin, path)).body), {
        title: "Review",
        date: "2026-02-30",
        [PASTE_CONTROL]: "The reviewed words.",
      });
      assert.equal(refused.status, 400);
      const corrected = await submitForm(fixture.origin, path, importForm(refused.body), { date: "2026-02-28" });
      assert.equal(corrected.status, 200);
      const state = fixture.store.snapshot();
      assert.equal(state.meetings.length, 2, "one new meeting beside the seeded one");
      const created = state.meetings.filter((meeting) => meeting.title === "Review");
      assert.equal(created.length, 1, "exactly one meeting holds the submitted title");
      assert.equal(created[0]!.date, "2026-02-28");
      assert.equal(created[0]!.engagementId, fixture.engagementId);
      const held = (state.transcripts ?? []).filter((transcript) => transcript.meetingId === created[0]!.id);
      assert.equal(held.length, 1, "the meeting carries the transcript");
      const sources = held[0]!.sources;
      assert.ok(
        sources.some((source) => (source.originalText ?? source.extractedText).includes("The reviewed words.")),
        "the submitted paste is stored",
      );
    } finally {
      await fixture.close();
    }
  });

  it("attaches a corrected meeting form and keeps the meeting's metadata", async () => {
    const fixture = await running();
    try {
      const path = meetingImportHref(fixture.meetingId);
      const before = fixture.store.snapshot();
      const refused = await submitForm(fixture.origin, path, importForm((await get(fixture.origin, path)).body), {
        [PASTE_CONTROL]: "",
        [FILE_CONTROL]: { filename: "", body: "" },
      });
      assert.equal(refused.status, 400);
      const corrected = await submitForm(fixture.origin, path, importForm(refused.body), {
        [PASTE_CONTROL]: "Attached words.",
      });
      assert.equal(corrected.status, 200);
      const after = fixture.store.snapshot();
      assert.equal(after.meetings.length, before.meetings.length, "no meeting is created");
      const meeting = after.meetings.find((candidate) => candidate.id === fixture.meetingId)!;
      const original = before.meetings.find((candidate) => candidate.id === fixture.meetingId)!;
      assert.deepEqual(
        {
          title: meeting.title,
          date: meeting.date,
          notes: meeting.notes,
          clientId: meeting.clientId,
          engagementId: meeting.engagementId,
          projectId: meeting.projectId,
        },
        {
          title: original.title,
          date: original.date,
          notes: original.notes,
          clientId: original.clientId,
          engagementId: original.engagementId,
          projectId: original.projectId,
        },
      );
      const attached = (after.transcripts ?? []).filter((transcript) => transcript.meetingId === fixture.meetingId);
      assert.equal(attached.length, 1, "the transcript is attached to the meeting");
    } finally {
      await fixture.close();
    }
  });
});
