/**
 * The task detail's native Notes composer and dated timeline: the served page's
 * Notes panel over a real on-disk store, the POST-only work action that appends
 * through `store.addTaskNote` and redirects back to the task, the blank-note
 * refusal and its correction form, and the same log read through the MCP bridge.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { readForm } from "./form-page.ts";
import { attrOf, exactText, Page, visibleText, type PageElement } from "./page-reader.ts";
import { readRecord } from "./record-page.ts";
import { browserStyles, type BrowserPage, type Theme } from "./browser-styles.ts";
import { startHarness, type McpHarness } from "./mcp-harness.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "task-notes-pages-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  readonly directory: string;
  close(): Promise<void>;
}

/** Start one server over a store whose clock the test moves with local Dates. */
async function startWithClock(
  directory: string,
  at: Date,
): Promise<Running & { setClock(next: Date): void }> {
  let current = at;
  const store = await openStore(directory, { now: () => current });
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    directory,
    setClock(next: Date): void {
      current = next;
    },
    async close() {
      await server.close();
      await store.close();
    },
  };
}

async function startWithStore(directory: string, store: Store): Promise<Running> {
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
    directory,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

interface RequestOptions {
  readonly method?: string;
  readonly path?: string;
  readonly form?: Record<string, string>;
  /** A raw application/x-www-form-urlencoded body, sent exactly as written. */
  readonly raw?: string;
}

function send(base: string, options: RequestOptions = {}): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body =
    options.raw !== undefined
      ? options.raw
      : options.form === undefined
        ? ""
        : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        method,
        path: options.path ?? "/",
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function redirectTo(reply: Reply): string {
  assert.equal(reply.status, 303, `expected a redirect, got ${reply.status}: ${reply.body.slice(0, 200)}`);
  const location = String(reply.headers.location ?? "");
  assert.ok(location.startsWith("/"), `the redirect stays internal, got ${location}`);
  return location;
}

function workspaceBytes(directory: string): string {
  return readFileSync(join(directory, "workspace.json"), "utf8");
}

interface Seeded {
  readonly clientId: string;
  readonly engagementId: string;
  readonly taskId: string;
  readonly secondTaskId: string;
}

async function seed(store: Store): Promise<Seeded> {
  const client = await store.createClient({ name: "Northwind" });
  const engagement = await store.createEngagement({
    clientId: client.id,
    name: "Retainer",
    status: "active",
  });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Prepare the quarterly review",
    status: "open",
    priority: "normal",
    owner: "Sam",
    context: "Summarise renewals",
  });
  const second = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Second task",
    status: "open",
  });
  return { clientId: client.id, engagementId: engagement.id, taskId: task.id, secondTaskId: second.id };
}

/** The Notes panel element of one served task page, failing when it is absent. */
function notesPanel(html: string): { page: Page; panel: PageElement } {
  const page = new Page(html);
  const panels = page.withAttr("data-record-panel").filter((el) => attrOf(el, "data-record-panel") === "Notes");
  assert.equal(panels.length, 1, "the task page carries one Notes panel");
  return { page, panel: panels[0] };
}

/** The note composer form, marked on the composer itself. */
function composerOf(html: string): { page: Page; form: PageElement } {
  const page = new Page(html);
  const forms = page.withAttr("data-task-note-composer");
  assert.equal(forms.length, 1, "the detail page carries one note composer");
  return { page, form: forms[0] };
}

/** The visible count in the Notes heading's action slot. */
function notesCount(html: string): string {
  const { page, panel } = notesPanel(html);
  const count = page.within(panel, "data-task-note-count")[0];
  assert.ok(count !== undefined, "the Notes heading carries its count");
  return visibleText(count);
}

/** Every stored note entry, in the order the timeline shows them. */
function noteEntries(html: string): Array<{ text: string; datetime: string; shown: string }> {
  const { page, panel } = notesPanel(html);
  return page.within(panel, "data-task-note-entry").map((entry) => {
    const text = page.within(entry, "data-task-note-text")[0];
    const time = page.within(entry, "data-task-note-time")[0];
    const date = page.within(entry, "data-task-note-date")[0];
    const clock = page.within(entry, "data-task-note-clock")[0];
    assert.ok(text !== undefined, "a note entry carries its text");
    assert.ok(time !== undefined, "a note entry carries its timestamp");
    return {
      text: exactText(text),
      datetime: attrOf(time, "datetime"),
      // The date sits above the time in the entry's timestamp.
      shown: `${visibleText(date)} ${visibleText(clock)}`,
    };
  });
}

/** The correction page's form, read through the shared form reader. */
function correctionForm(html: string) {
  return readForm(html);
}

describe("task notes D1: one native submit appends a dated note and survives a reopen", () => {
  it("D1: appends Sent the revised slides at 14:35, redirects, reopens with count 2 and the stored order", async () => {
    const directory = tempDir();
    const opened = await startWithClock(directory, new Date(2026, 11, 20, 10, 15));
    let canonicalNewest = "";
    try {
      const seeded = await seed(opened.store);
      assert.equal(seeded.taskId, "task-1");
      await opened.store.addTaskNote("task-1", "Drafted");
      canonicalNewest = opened.store.snapshot().tasks[0]!.notes![0]!.at;
      const page = await send(opened.origin, { path: "/tasks/task-1" });
      assert.equal(page.status, 200);
      assert.equal(notesCount(page.body), "1");
      // The composer posts to the task's own notes action with one unnamed button.
      const composer = composerOf(page.body);
      assert.equal(attrOf(composer.form, "action"), "/tasks/task-1/notes");
      assert.equal(attrOf(composer.form, "method").toLowerCase(), "post");
      const form = readForm(
        `<html><body>${composer.form.outer}</body></html>`,
      );
      assert.equal(form.action, "/tasks/task-1/notes");
      assert.equal(form.method, "post");
      assert.equal(form.submitLabel, "Add note");
      const control = form.controls.find((candidate) => candidate.name === "text");
      assert.ok(control !== undefined && !control.hidden, "the composer offers one named text control");
      assert.equal(control.label, "New note", "the composer's textarea is labelled New note");

      // The submit goes through at 14:35 that day and answers 303 to the task.
      opened.setClock(new Date(2026, 11, 20, 14, 35));
      const reply = await send(opened.origin, {
        method: "POST",
        path: "/tasks/task-1/notes",
        form: { text: "Sent the revised slides" },
      });
      assert.equal(redirectTo(reply), "/tasks/task-1");
    } finally {
      await opened.close();
    }

    // Close and reopen the workspace: the log is on disk in its stored order.
    const reopened = await startWithStore(directory, await openStore(directory));
    try {
      const page = await send(reopened.origin, { path: "/tasks/task-1" });
      assert.equal(page.status, 200);
      const record = readRecord(page.body);
      assert.ok(record.section("Context").text.includes("Summarise renewals"), "the original context stays");
      assert.equal(notesCount(page.body), "2");
      const entries = noteEntries(page.body);
      assert.deepEqual(
        entries.map((entry) => entry.text),
        ["Sent the revised slides", "Drafted"],
        "the newest note stands first",
      );
      assert.equal(entries[0]!.shown, "Sun 20 Dec 2026 14:35");
      assert.equal(entries[1]!.shown, "Sun 20 Dec 2026 10:15");
      assert.equal(entries[1]!.datetime, canonicalNewest, "the canonical stored instant stays on the time element");
      assert.match(entries[0]!.datetime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "the timestamp carries its canonical instant");
      // The composer is empty after the reload and still offers Add note.
      const composer = composerOf(page.body);
      const form = readForm(`<html><body>${composer.form.outer}</body></html>`);
      assert.equal(form.submitLabel, "Add note");
      const control = form.controls.find((candidate) => candidate.name === "text");
      assert.equal(control?.value, "", "the composer opens empty");
      // The stored order is marked as newest first beside the count.
      const { page: parsed, panel } = notesPanel(page.body);
      const order = parsed.within(panel, "data-task-note-order")[0];
      assert.ok(order !== undefined, "a populated log states its descending order");
      assert.equal(visibleText(order), "Newest first");
    } finally {
      await reopened.close();
    }
  });
});

describe("task notes D2: the blank refusal is correctable and leaves the workspace untouched", () => {
  it("D2: a legacy task with no log shows count 0 and No notes yet., and both blank bodies return 400", async () => {
    const directory = tempDir();
    const opened = await startWithClock(directory, new Date(2026, 11, 20, 10, 15));
    try {
      const seeded = await seed(opened.store);
      // The legacy task carries no notes property at all.
      const stored = opened.store.snapshot().tasks.find((task) => task.id === seeded.taskId)!;
      assert.equal("notes" in stored, false, "the seeded task has no notes key");
      const before = workspaceBytes(directory);
      const page = await send(opened.origin, { path: "/tasks/task-1" });
      assert.equal(page.status, 200);
      assert.equal(notesCount(page.body), "0");
      assert.ok(page.body.includes("No notes yet."), "the empty log states its quiet sentence");
      assert.equal(noteEntries(page.body).length, 0, "an empty log renders no timeline");
      assert.equal(
        notesPanel(page.body).page.within(notesPanel(page.body).panel, "data-task-note-order").length,
        0,
        "an empty log omits the ordering indication",
      );
      assert.equal(composerOf(page.body).page.withAttr("data-task-note-composer").length, 1);

      for (const raw of ["text=", "text=+%09%0A"]) {
        const reply = await send(opened.origin, { method: "POST", path: "/tasks/task-1/notes", raw });
        assert.equal(reply.status, 400, `blank body ${JSON.stringify(raw)} is refused`);
        const correction = correctionForm(reply.body);
        assert.equal(correction.action, "/tasks/task-1/notes", "the correction targets the same task");
        assert.equal(correction.method, "post");
        assert.equal(correction.submitLabel, "Add note");
        const alerts = new Page(reply.body).elements.filter((el) => attrOf(el, "role") === "alert");
        assert.ok(
          alerts.some((alert) => visibleText(alert).includes("Type a note before adding it. Spaces alone don’t count.")),
          "the correction states the exact blank guidance",
        );
        const control = correction.controls.find((candidate) => candidate.name === "text");
        assert.ok(control !== undefined, "the correction keeps the offered text control");
        assert.equal(control.invalid, true, "the blank refusal marks the note control invalid");
        assert.deepEqual(
          control.inlineErrors,
          ["Type a note before adding it. Spaces alone don’t count."],
          "the guidance sits beside the control it corrects",
        );
      }
      assert.equal(workspaceBytes(directory), before, "refusals leave the workspace bytes unchanged");
      const after = await send(opened.origin, { path: "/tasks/task-1" });
      assert.equal(notesCount(after.body), "0");
      assert.ok(readRecord(after.body).section("Context").text.includes("Summarise renewals"));
    } finally {
      await opened.close();
    }
  });

  it("refuses an omitted text control, an unsupported control and keeps the offered value for a retry", async () => {
    const directory = tempDir();
    const opened = await startWithClock(directory, new Date(2026, 11, 20, 10, 15));
    try {
      await seed(opened.store);
      const before = workspaceBytes(directory);

      // An omitted text control reads as an empty note.
      const omitted = await send(opened.origin, { method: "POST", path: "/tasks/task-1/notes", form: {} });
      assert.equal(omitted.status, 400);
      assert.ok(omitted.body.includes("Type a note before adding it. Spaces alone don’t count."));

      // A control the composer never offers is refused in the summary alone,
      // keeping the offered text for correction.
      const unsupported = await send(opened.origin, {
        method: "POST",
        path: "/tasks/task-1/notes",
        form: { text: "Keep me", title: "Tampered" },
      });
      assert.equal(unsupported.status, 400);
      const correction = correctionForm(unsupported.body);
      assert.equal(correction.action, "/tasks/task-1/notes");
      assert.equal(correction.submitLabel, "Add note");
      const shown = new Page(unsupported.body);
      const alerts = shown.elements.filter((el) => attrOf(el, "role") === "alert");
      assert.ok(alerts.length > 0, "the refusal is stated in the summary");
      assert.equal(
        shown.withAttr("data-field-errors").length,
        0,
        "an unsupported control leaves no inline field error",
      );
      const offered = correction.controls.find((candidate) => candidate.name === "text");
      assert.equal(offered?.value, "Keep me", "the offered text is retained for correction");
      assert.equal(offered?.invalid ?? false, false, "the offered control is not marked invalid");

      // A corrected retry of the retained text appends one note.
      const retry = await send(opened.origin, {
        method: "POST",
        path: "/tasks/task-1/notes",
        form: { text: offered!.value },
      });
      assert.equal(redirectTo(retry), "/tasks/task-1");
      assert.deepEqual(
        noteEntries((await send(opened.origin, { path: "/tasks/task-1" })).body).map((entry) => entry.text),
        ["Keep me"],
      );
      assert.notEqual(workspaceBytes(directory), before, "the accepted retry commits to disk");
    } finally {
      await opened.close();
    }
  });
});

describe("task notes: escaping, targets, methods, archives and independent logs", () => {
  it("stores plain multiline text literally and escapes raw markup on the served timeline", async () => {
    const opened = await startWithClock(tempDir(), new Date(2026, 11, 20, 10, 15));
    try {
      await seed(opened.store);
      const literal = '  First line <script>alert("x")</script>\nand a second line  ';
      const reply = await send(opened.origin, {
        method: "POST",
        path: "/tasks/task-1/notes",
        form: { text: literal },
      });
      assert.equal(redirectTo(reply), "/tasks/task-1");
      const page = await send(opened.origin, { path: "/tasks/task-1" });
      // Raw markup stays escaped and the stored text is exact.
      assert.ok(!page.body.includes("<script>alert"), "the stored markup never becomes an element");
      assert.ok(page.body.includes("&lt;script&gt;"), "the markup is shown as escaped text");
      const entries = noteEntries(page.body);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.text, literal, "surrounding whitespace and line breaks are stored unchanged");
      assert.ok(
        page.body.includes("<p data-task-note-text>  First line &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;\nand a second line  </p>"),
        "the timeline keeps the literal text in a pre-wrapped paragraph",
      );
    } finally {
      await opened.close();
    }
  });

  it("answers 404 for a missing or malformed target and 405 for a GET of the notes action", async () => {
    const opened = await startWithClock(tempDir(), new Date(2026, 11, 20, 10, 15));
    try {
      const seeded = await seed(opened.store);
      const before = workspaceBytes(opened.directory);
      const missing = await send(opened.origin, {
        method: "POST",
        path: "/tasks/task-99/notes",
        form: { text: "x" },
      });
      assert.equal(missing.status, 404, "a missing task is refused before the form is read");
      const malformed = await send(opened.origin, {
        method: "POST",
        path: "/tasks/%zz/notes",
        form: { text: "x" },
      });
      assert.equal(malformed.status, 404, "a malformed escape names no record");
      const get = await send(opened.origin, { path: "/tasks/task-1/notes" });
      assert.equal(get.status, 405, "the notes action is POST-only");
      assert.equal(notesCount((await send(opened.origin, { path: `/tasks/${seeded.taskId}` })).body), "0");
      assert.equal(workspaceBytes(opened.directory), before, "refused requests change no bytes");
    } finally {
      await opened.close();
    }
  });

  it("still composes a note on an archived task and keeps each task's log independent", async () => {
    const opened = await startWithClock(tempDir(), new Date(2026, 11, 20, 10, 15));
    try {
      await seed(opened.store);
      await opened.store.setArchived("task", "task-1", true);
      const reply = await send(opened.origin, {
        method: "POST",
        path: "/tasks/task-1/notes",
        form: { text: "On the archived task" },
      });
      assert.equal(redirectTo(reply), "/tasks/task-1");
      const archived = await send(opened.origin, { path: "/tasks/task-1" });
      assert.equal(archived.status, 200, "an archived task keeps its page");
      assert.deepEqual(noteEntries(archived.body).map((entry) => entry.text), ["On the archived task"]);
      // The sibling task keeps its own empty log.
      const sibling = await send(opened.origin, { path: "/tasks/task-2" });
      assert.equal(notesCount(sibling.body), "0");
      assert.ok(sibling.body.includes("No notes yet."));
    } finally {
      await opened.close();
    }
  });

  it("lets an unexpected clock failure follow its error path rather than a correctable note error", async () => {
    const directory = tempDir();
    const seeding = await startWithClock(directory, new Date(2026, 11, 20, 10, 15));
    try {
      await seed(seeding.store);
    } finally {
      await seeding.close();
    }
    const bytes = readFileSync(join(directory, "workspace.json"), "utf8");
    assert.ok(bytes.includes("Prepare the quarterly review"), "the seeded workspace is on disk");
    // Reopen the same committed workspace with a clock that cannot be read.
    const broken = tempDir();
    writeFileSync(join(broken, "workspace.json"), bytes, "utf8");
    const store = await openStore(broken, {
      now: () => {
        throw new Error("clock unavailable");
      },
    });
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const reply = await send(server.origin, {
        method: "POST",
        path: "/tasks/task-1/notes",
        form: { text: "x" },
      });
      assert.equal(reply.status, 500, "a clock failure answers its own server error");
      assert.equal(
        reply.body.includes("Type a note before adding it"),
        false,
        "a clock failure is never presented as a blank-note correction",
      );
      assert.equal(
        reply.body.includes('data-form'),
        false,
        "a clock failure presents no correction form",
      );
    } finally {
      await server.close();
      await store.close();
    }
  });
});

describe("task notes: the served three-entry example in stored order", () => {
  it("shows date above time beside each note, newest first, with count 3", async () => {
    const opened = await startWithClock(tempDir(), new Date(2026, 11, 20, 10, 15));
    try {
      const seeded = await seed(opened.store);
      await opened.store.addTaskNote("task-1", "Drafted the agenda and asked finance for the final renewal figures.");
      opened.setClock(new Date(2026, 11, 20, 10, 15));
      await opened.store.addTaskNote("task-1", "Finance confirmed two renewals moved to January.");
      opened.setClock(new Date(2026, 11, 20, 14, 35));
      await opened.store.addTaskNote("task-1", "Sent the revised slides to the client.");
      void seeded;
      const page = await send(opened.origin, { path: "/tasks/task-1" });
      assert.equal(notesCount(page.body), "3");
      const { page: parsed, panel } = notesPanel(page.body);
      const list = parsed.within(panel, "data-task-note-entries")[0];
      assert.ok(list !== undefined && list.tag === "ol", "the timeline is one ordered list");
      assert.equal(visibleText(parsed.within(panel, "data-task-note-order")[0]), "Newest first");
      assert.deepEqual(
        noteEntries(page.body).map((entry) => entry.shown),
        ["Sun 20 Dec 2026 14:35", "Sun 20 Dec 2026 10:15", "Sun 20 Dec 2026 10:15"],
      );
      const shown = noteEntries(page.body);
      assert.equal(shown.length, 3);
      assert.equal(shown[0]!.text, "Sent the revised slides to the client.");
      assert.equal(shown[1]!.text, "Finance confirmed two renewals moved to January.");
      assert.equal(shown[2]!.text, "Drafted the agenda and asked finance for the final renewal figures.");
    } finally {
      await opened.close();
    }
  });
});

describe("task notes: the MCP bridge and the served composer share one log", () => {
  it("adds through add_task_note, reads it on the served page, then submits through the page and lists both", async () => {
    let now = new Date(2026, 11, 20, 10, 15);
    const started: McpHarness = await startHarness({ storeNow: () => now });
    try {
      const client = await started.store.createClient({ name: "Northwind" });
      const engagement = await started.store.createEngagement({
        clientId: client.id,
        name: "Retainer",
        status: "active",
      });
      void engagement;
      await started.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Prepare the quarterly review",
        status: "open",
      });
      const added = await started.client.callTool({
        name: "add_task_note",
        arguments: { taskId: "task-1", text: "Drafted" },
      });
      assert.notEqual(added.isError, true, "add_task_note succeeds");
      const page = await send(started.origin, { path: "/tasks/task-1" });
      assert.equal(notesCount(page.body), "1");
      assert.deepEqual(noteEntries(page.body).map((entry) => entry.text), ["Drafted"]);

      now = new Date(2026, 11, 20, 14, 35);
      const reply = await send(started.origin, {
        method: "POST",
        path: "/tasks/task-1/notes",
        form: { text: "Sent the revised slides" },
      });
      assert.equal(redirectTo(reply), "/tasks/task-1");
      const listed = await started.client.callTool({
        name: "list_task_notes",
        arguments: { taskId: "task-1" },
      });
      assert.notEqual(listed.isError, true, "list_task_notes succeeds");
      const content = (listed as { readonly content?: readonly { readonly text?: string }[] }).content;
      assert.ok(Array.isArray(content) && content.length === 1, "the reply carries one text block");
      const parsed = JSON.parse(content[0]!.text ?? "") as {
        readonly taskId: string;
        readonly notes: readonly { readonly text: string }[];
      };
      assert.equal(parsed.taskId, "task-1");
      assert.deepEqual(
        parsed.notes.map((note) => note.text),
        ["Sent the revised slides", "Drafted"],
        "the page's native submit is the same stored log the bridge reads",
      );
    } finally {
      await started.close();
    }
  });
});

describe("task notes: the local weekday across the UTC day boundary", () => {
  it("shows each note's local weekday beside its clock while every stored and listed instant stays canonical", async () => {
    // A local 23:03 and a local 04:03 on consecutive local days: in
    // America/New_York these straddle the UTC day boundary, so the local
    // weekday and the canonical UTC date disagree for the earlier note.
    let now = new Date(2026, 11, 21, 23, 3);
    const started: McpHarness = await startHarness({ storeNow: () => now });
    try {
      await seed(started.store);
      const draftedAt = now.toISOString();
      await started.store.addTaskNote("task-1", "Drafted");

      now = new Date(2026, 11, 22, 4, 3);
      const sentAt = now.toISOString();
      const added = await started.client.callTool({
        name: "add_task_note",
        arguments: { taskId: "task-1", text: "Sent" },
      });
      assert.notEqual(added.isError, true, "add_task_note succeeds");
      const addedContent = (added as { readonly content?: readonly { readonly text?: string }[] }).content;
      assert.ok(Array.isArray(addedContent) && addedContent.length === 1, "the reply carries one text block");
      assert.deepEqual(JSON.parse(addedContent[0]!.text ?? ""), {
        taskId: "task-1",
        note: { text: "Sent", at: sentAt },
      });

      const page = await send(started.origin, { path: "/tasks/task-1" });
      assert.equal(page.status, 200);
      assert.deepEqual(noteEntries(page.body), [
        { text: "Sent", datetime: sentAt, shown: "Tue 22 Dec 2026 04:03" },
        { text: "Drafted", datetime: draftedAt, shown: "Mon 21 Dec 2026 23:03" },
      ]);

      const expected = [
        { text: "Sent", at: sentAt },
        { text: "Drafted", at: draftedAt },
      ];
      const stored = started.store.snapshot().tasks.find((task) => task.id === "task-1");
      assert.deepEqual(stored?.notes, expected, "the stored log keeps its canonical instants newest first");

      const listed = await started.client.callTool({
        name: "list_task_notes",
        arguments: { taskId: "task-1" },
      });
      assert.notEqual(listed.isError, true, "list_task_notes succeeds");
      const listedContent = (listed as { readonly content?: readonly { readonly text?: string }[] }).content;
      assert.ok(Array.isArray(listedContent) && listedContent.length === 1, "the reply carries one text block");
      const parsed = JSON.parse(listedContent[0]!.text ?? "") as {
        readonly taskId: string;
        readonly notes: readonly { readonly text: string; readonly at: string }[];
      };
      assert.equal(parsed.taskId, "task-1");
      assert.deepEqual(parsed.notes, expected, "the bridge lists the same canonical records as the store");
    } finally {
      await started.close();
    }
  });
});

// One lazy headless browser for the live-page observations below.
const browser = browserStyles();

describe("task notes: the composer and timeline at 390 px in both themes", () => {
  it("keeps the textarea and Add note usable, reveals the native empty-field guidance and wraps a long note", async () => {
    const opened = await startWithClock(tempDir(), new Date(2026, 11, 20, 10, 15));
    try {
      const seeded = await seed(opened.store);
      const long = `A long note ${"without any natural break opportunities ".repeat(10)}and a very long token ${"x".repeat(160)}`;
      await opened.store.addTaskNote("task-1", long);
      const themes: readonly Theme[] = ["light", "dark"];
      for (const theme of themes) {
        await browser.withPage(
          { origin: opened.origin, path: `/tasks/${seeded.taskId}` },
          { width: 390, theme },
          async (view: BrowserPage) => {
            const textarea = view.locator('[data-task-note-composer] textarea[name="text"]');
            const button = view.locator('[data-task-note-composer] button[type="submit"]');
            assert.equal(await textarea.isVisible(), true, `${theme}: the textarea is visible at 390 px`);
            assert.equal(await textarea.isEnabled(), true, `${theme}: the textarea is usable at 390 px`);
            assert.equal(await button.isVisible(), true, `${theme}: the Add note button is visible at 390 px`);
            assert.match((await button.textContent()) ?? "", /Add note/);
            // The empty textarea is required and its native guidance is hidden
            // until the user has interacted with the invalid control.
            assert.equal(await textarea.evaluate((el: HTMLTextAreaElement) => el.required), true);
            assert.equal(
              await view
                .locator("[data-task-note-error]")
                .evaluate((el: HTMLElement) => el.offsetParent !== null),
              false,
              `${theme}: the guidance is hidden before the field is used`,
            );
            // Choosing Add note with an empty field runs the native constraint
            // validation, marks the control user-invalid and reveals the exact
            // guidance without a script.
            await button.click();
            await view.waitForTimeout(150);
            assert.equal(
              await textarea.evaluate((el: HTMLTextAreaElement) => el.matches(":user-invalid")),
              true,
              `${theme}: the native empty-field validation marks the field user-invalid`,
            );
            assert.equal(
              await view
                .locator("[data-task-note-error]")
                .evaluate((el: HTMLElement) => el.offsetParent !== null),
              true,
              `${theme}: the exact guidance appears once the blank field is revealed`,
            );
            // The long note wraps inside the page without horizontal overflow.
            const overflow = await view.evaluate(
              () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
            );
            assert.ok(overflow <= 1, `${theme}: the page never scrolls horizontally, overflow ${overflow}px`);
            const text = view.locator('[data-task-note-text]').first();
            const box = await text.boundingBox();
            assert.ok(box !== null && box.height > 20, `${theme}: the long note is rendered`);
            const width = await view.evaluate(() => document.documentElement.clientWidth);
            assert.ok(box!.x + box!.width <= width + 1, `${theme}: the note stays inside the viewport`);
          },
        );
      }
    } finally {
      await opened.close();
    }
  });
});
