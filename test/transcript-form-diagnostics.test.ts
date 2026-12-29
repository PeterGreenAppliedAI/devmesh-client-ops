/**
 * Structured transcript submission diagnostics: the store's refusals carry the
 * exact context they compared, the page shows the operator's own instruction
 * from that diagnostic, and the raw refusal is kept beside it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { ValidationError } from "../src/model.ts";
import { transcriptService } from "../src/transcript-store.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { engagementImportHref, meetingImportHref, transcriptImportRoutes } from "../src/transcript-import-pages.ts";
import { FILE_CONTROL, PASTE_CONTROL } from "../src/transcript-multipart.ts";
import { readImportForm } from "./form-page.ts";
import {
  BOUNDARY,
  get,
  keepAliveTransport,
  MULTIPART_TYPE,
  parseForm,
  send,
  submit,
} from "./fixtures/transcript-http.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "transcript-form-diagnostics-"));
  roots.push(dir);
  return dir;
}

const REWRITTEN = "Please revise.";

interface Fixture {
  readonly store: Store;
  readonly dir: string;
  readonly origin: string;
  readonly engagementId: string;
  readonly projectId: string;
  readonly meetingId: string;
  close(): Promise<void>;
}

async function running(): Promise<Fixture> {
  const dir = tempDir();
  const base = await openStore(dir);
  const server = await startServer({ store: base, port: 0, routes: registerRoutes(base) });
  const client = await base.createClient({ name: "Acme" });
  const engagement = await base.createEngagement({ clientId: client.id, name: "Engagement" });
  const project = await base.createProject({ engagementId: engagement.id, name: "Proj one" });
  const meeting = await base.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Manual meeting",
    date: "2026-01-10",
    notes: "Kept notes",
  });
  return {
    store: base,
    dir,
    origin: server.origin,
    engagementId: engagement.id,
    projectId: project.id,
    meetingId: meeting.id,
    async close() {
      await server.close();
      await base.close();
    },
  };
}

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

function handPost(origin: string, path: string, parts: readonly HandPart[]) {
  const transport = keepAliveTransport();
  return send(transport, origin, {
    method: "POST",
    path,
    contentType: MULTIPART_TYPE,
    body: multipartBody(parts),
  }).finally(() => transport.close());
}

function importFormOf(document: string): string {
  return readImportForm(document).outer;
}

function importForm(document: string) {
  return parseForm(importFormOf(document));
}

function submitForm(
  origin: string,
  path: string,
  form: ReturnType<typeof parseForm>,
  values: Readonly<Record<string, string | { readonly filename: string; readonly body: string | Uint8Array }>> = {},
) {
  const withFile =
    form.controls.has(FILE_CONTROL) && !Object.hasOwn(values, FILE_CONTROL)
      ? { ...values, [FILE_CONTROL]: { filename: "", body: "" } }
      : values;
  return submit(origin, path, form, withFile);
}

function alertOf(document: string): string {
  return readImportForm(document).alert;
}

function inlineOf(document: string, field: string): string | null {
  const messages = readImportForm(document).inlineErrorsFor(field);
  return messages.length === 0 ? null : messages[0];
}

function invalidFields(document: string): string[] {
  return readImportForm(document)
    .controls.filter((control) => control.invalid && !control.hidden)
    .map((control) => control.name);
}

function originals(dir: string): string[] {
  try {
    return readdirSync(join(dir, "originals")).sort();
  } catch {
    return [];
  }
}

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

/** A borrowed-store proxy: binds every method to the underlying store and
 * intercepts the store queue's rejected promise, rewriting only the selected
 * ValidationError's message and rethrowing the same object. */
function rewritingStore(store: Store, select: (error: ValidationError) => boolean): Store {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop === "runExclusive") {
        return (operation: () => Promise<unknown>): Promise<unknown> =>
          (value as (op: () => Promise<unknown>) => Promise<unknown>).call(target, operation).then(
            undefined,
            (error: unknown) => {
              if (error instanceof ValidationError && select(error)) {
                Object.defineProperty(error, "message", { value: REWRITTEN, configurable: true });
              }
              throw error;
            },
          );
      }
      return (value as (...args: unknown[]) => unknown).bind(target);
    },
  });
}

function isRecordField(family: string, field: string, reason?: string) {
  return (error: ValidationError): boolean =>
    error.diagnostic?.kind === "record_field" &&
    error.diagnostic.family === family &&
    error.diagnostic.field === field &&
    (reason === undefined || error.diagnostic.reason === reason);
}

function isTranscriptField(reason: string) {
  return (error: ValidationError): boolean =>
    error.diagnostic?.kind === "transcript_field" && error.diagnostic.reason === reason;
}

describe("transcript submission diagnostics: D1 and blank date", () => {
  it("D1: a rewritten title refusal is shown as Title is required and keeps date and paste", async () => {
    const dir = tempDir();
    const base = await openStore(dir);
    const client = await base.createClient({ name: "Acme" });
    const engagement = await base.createEngagement({ clientId: client.id, name: "Engagement" });
    const store = rewritingStore(base, isRecordField("meeting", "title"));
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const path = engagementImportHref(engagement.id);
      const before = snapshot(base, dir);
      const reply = await submitForm(
        server.origin,
        path,
        importForm((await get(server.origin, path)).body),
        { title: "", date: "2026-05-01", [PASTE_CONTROL]: "Words." },
      );
      assert.equal(reply.status, 400);
      assert.equal(alertOf(reply.body), "Title is required");
      assert.equal(inlineOf(reply.body, "title"), "Title is required");
      assert.deepEqual(invalidFields(reply.body), ["title"]);
      const corrected = importForm(reply.body);
      assert.equal(corrected.controls.get("date")!.value, "2026-05-01");
      assert.equal(corrected.controls.get(PASTE_CONTROL)!.value, "Words.");
      assert.equal(corrected.controls.get("title")!.value, "");
      assert.deepEqual(snapshot(base, dir), before);
    } finally {
      await server.close();
      await base.close();
    }
  });

  it("keeps a blank date distinct from an invalid calendar date", async () => {
    const dir = tempDir();
    const base = await openStore(dir);
    const client = await base.createClient({ name: "Acme" });
    const engagement = await base.createEngagement({ clientId: client.id, name: "Engagement" });
    const store = rewritingStore(base, isTranscriptField("blank_date"));
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const path = engagementImportHref(engagement.id);
      const before = snapshot(base, dir);
      const blank = await submitForm(
        server.origin,
        path,
        importForm((await get(server.origin, path)).body),
        { title: "Review", date: "", [PASTE_CONTROL]: "Words." },
      );
      assert.equal(blank.status, 400);
      assert.equal(alertOf(blank.body), "Date is required");
      assert.equal(inlineOf(blank.body, "date"), "Date is required");
      assert.deepEqual(invalidFields(blank.body), ["date"]);
      assert.equal(importForm(blank.body).controls.get("title")!.value, "Review");
      assert.equal(importForm(blank.body).controls.get(PASTE_CONTROL)!.value, "Words.");
      assert.deepEqual(snapshot(base, dir), before);

      const invalid = await submitForm(
        server.origin,
        path,
        importForm((await get(server.origin, path)).body),
        { title: "Review", date: "2026-02-30", [PASTE_CONTROL]: "Words." },
      );
      assert.equal(invalid.status, 400);
      assert.equal(alertOf(invalid.body), "Enter a valid date for date");
      assert.deepEqual(invalidFields(invalid.body), ["date"]);
    } finally {
      await server.close();
      await base.close();
    }
  });
});

describe("transcript submission diagnostics: D4", () => {
  it("D4: a rewritten calendar refusal associates Date and the retry commits", async () => {
    const dir = tempDir();
    const base = await openStore(dir);
    const client = await base.createClient({ name: "Acme" });
    const engagement = await base.createEngagement({ clientId: client.id, name: "Engagement" });
    const store = rewritingStore(base, isRecordField("meeting", "date", "invalid_date"));
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const path = engagementImportHref(engagement.id);
      const refused = await submitForm(
        server.origin,
        path,
        importForm((await get(server.origin, path)).body),
        { title: "Review", date: "2026-02-30", [PASTE_CONTROL]: "Words." },
      );
      assert.equal(refused.status, 400);
      assert.equal(alertOf(refused.body), "Enter a valid date for date");
      assert.equal(inlineOf(refused.body, "date"), "Enter a valid date for date");
      assert.deepEqual(invalidFields(refused.body), ["date"]);
      const form = importForm(refused.body);
      assert.equal(form.controls.get("date")!.type, "text");
      assert.equal(form.controls.get("date")!.value, "2026-02-30");
      // The raw refusal keeps its own wording for programmatic callers.
      const routes = transcriptImportRoutes(base);
      await assert.rejects(
        async () =>
          routes.engagementImport.post!.render({
            method: "POST",
            path,
            form: { title: "Review", date: "2026-02-30", [PASTE_CONTROL]: "Words." },
            file: null,
          }),
        (error: unknown) => error instanceof Error,
      );
      const corrected = await submitForm(server.origin, path, form, { date: "2026-02-28" });
      assert.equal(corrected.status, 200);
      const state = base.snapshot();
      const created = state.meetings.filter((meeting) => meeting.title === "Review");
      assert.equal(created.length, 1);
      assert.equal(created[0]!.date, "2026-02-28");
      assert.equal(created[0]!.engagementId, engagement.id);
      const held = (state.transcripts ?? []).filter((t) => t.meetingId === created[0]!.id);
      assert.equal(held.length, 1);
      assert.ok(held[0]!.sources.some((s) => (s.originalText ?? s.extractedText).includes("Words.")));
    } finally {
      await server.close();
      await base.close();
    }
  });
});

describe("transcript submission diagnostics: D2 and omitted controls", () => {
  it("D2: a rewritten project refusal associates the visible select and keeps the option", async () => {
    const dir = tempDir();
    const base = await openStore(dir);
    const client = await base.createClient({ name: "Acme" });
    const engagement = await base.createEngagement({ clientId: client.id, name: "Engagement" });
    const second = await base.createEngagement({ clientId: client.id, name: "Second" });
    const foreign = await base.createProject({ engagementId: second.id, name: "Foreign" });
    const store = rewritingStore(base, isTranscriptField("project_outside_engagement"));
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const path = engagementImportHref(engagement.id);
      const before = snapshot(base, dir);
      const meetingsBefore = base.snapshot().meetings.length;
      const reply = await handPost(server.origin, path, [
        { name: "title", body: "Review" },
        { name: "date", body: "2026-06-01" },
        { name: "notes", body: "" },
        { name: "projectId", body: foreign.id },
        { name: PASTE_CONTROL, body: "Words." },
        { name: FILE_CONTROL, body: "", filename: "" },
      ]);
      assert.equal(reply.status, 400);
      const alert = alertOf(reply.body);
      assert.ok(alert.includes("Choose a project in this engagement"));
      assert.ok(!alert.includes("is not a project of engagement"));
      assert.equal(inlineOf(reply.body, "projectId"), "Choose a project in this engagement");
      assert.deepEqual(invalidFields(reply.body), ["projectId"]);
      assert.ok(
        reply.body.includes(
          `<option value="${escapeHtml(foreign.id)}" selected>${escapeHtml(foreign.id)} (not a valid choice)</option>`,
        ),
      );
      assert.equal(base.snapshot().meetings.length, meetingsBefore);
      assert.deepEqual(snapshot(base, dir), before);
    } finally {
      await server.close();
      await base.close();
    }
  });
});

describe("transcript submission diagnostics: omitted controls and D3", () => {
  it("associates an omitted title or date with its control and distinguishes a blank title", async () => {
    const dir = tempDir();
    const base = await openStore(dir);
    const client = await base.createClient({ name: "Acme" });
    const engagement = await base.createEngagement({ clientId: client.id, name: "Engagement" });
    const store = rewritingStore(base, isTranscriptField("omitted_create_controls"));
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const path = engagementImportHref(engagement.id);
      const before = snapshot(base, dir);
      const omittedTitle = await handPost(server.origin, path, [
        { name: "date", body: "2026-05-02" },
        { name: PASTE_CONTROL, body: "Words." },
        { name: FILE_CONTROL, body: "", filename: "" },
      ]);
      assert.equal(omittedTitle.status, 400);
      assert.equal(alertOf(omittedTitle.body), "creating a meeting needs a Title and a Date");
      assert.equal(inlineOf(omittedTitle.body, "title"), "creating a meeting needs a Title and a Date");
      assert.deepEqual(invalidFields(omittedTitle.body), ["title"]);

      const omittedBoth = await handPost(server.origin, path, [
        { name: PASTE_CONTROL, body: "Words." },
        { name: FILE_CONTROL, body: "", filename: "" },
      ]);
      assert.equal(omittedBoth.status, 400);
      assert.equal(alertOf(omittedBoth.body), "creating a meeting needs a Title and a Date");
      assert.deepEqual(invalidFields(omittedBoth.body), ["title"]);
      assert.deepEqual(snapshot(base, dir), before);

      const blankTitle = await submitForm(
        server.origin,
        path,
        importForm((await get(server.origin, path)).body),
        { title: "", date: "2026-05-02", [PASTE_CONTROL]: "Words." },
      );
      assert.equal(blankTitle.status, 400);
      assert.equal(inlineOf(blankTitle.body, "title"), "Title is required");
    } finally {
      await server.close();
      await base.close();
    }
  });

  it("D3: both sources mark Paste and neither source is marked too, keeping the paste and the action", async () => {
    const dir = tempDir();
    const base = await openStore(dir);
    const client = await base.createClient({ name: "Acme" });
    const engagement = await base.createEngagement({ clientId: client.id, name: "Engagement" });
    const meeting = await base.createMeeting({
      clientId: client.id,
      engagementId: engagement.id,
      title: "Manual meeting",
      date: "2026-01-10",
      notes: "",
    });
    const store = rewritingStore(base, isTranscriptField("source_exclusivity"));
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const path = meetingImportHref(meeting.id);
      const before = snapshot(base, dir);
      const reply = await submitForm(
        server.origin,
        path,
        importForm((await get(server.origin, path)).body),
        { [PASTE_CONTROL]: "Words.", [FILE_CONTROL]: { filename: "words.txt", body: "Words." } },
      );
      assert.equal(reply.status, 400);
      const alert = alertOf(reply.body);
      assert.ok(alert.includes("Paste transcript text (an alternative to the file below)"));
      assert.ok(alert.includes("Or choose a transcript file (an alternative to the text above)"));
      assert.match(alert, /exactly one transcript/);
      assert.match(alert, /never both and never neither/);
      assert.deepEqual(invalidFields(reply.body), [PASTE_CONTROL]);
      const inline = inlineOf(reply.body, PASTE_CONTROL);
      assert.ok(inline !== null && inline.includes("Paste transcript text (an alternative to the file below)"));
      const form = importFormOf(reply.body);
      assert.equal(importForm(reply.body).controls.get(PASTE_CONTROL)!.value, "Words.");
      assert.equal(importForm(reply.body).controls.get(FILE_CONTROL)!.type, "file");
      assert.match(form, /enctype="multipart\/form-data"/);
      assert.ok(form.includes(`action="${escapeHtml(path)}"`));
      assert.ok(form.includes(">Attach transcript</button>"));
      assert.ok(reply.body.includes("Submitted file: words.txt"), "the submitted file name is kept escaped");
      assert.deepEqual(snapshot(base, dir), before);
    } finally {
      await server.close();
      await base.close();
    }
  });
});
