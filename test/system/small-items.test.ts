/**
 * System checks for the small items in this slice: the corrected task form
 * messages and the journal retention of the workspace file. Each check starts
 * the application's own source in a disposable child over a synthetic
 * workspace, follows the form action the page actually rendered, and reads the
 * returned document over loopback HTTP.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openStore } from "../../src/store.ts";
import { get, parseForm, unescapeHtml } from "../fixtures/transcript-http.ts";
import { startChildServer, type ChildServer } from "./harness.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "small-items-"));
  roots.push(dir);
  return dir;
}

const TASK_ID = "task-1";
const ENGAGEMENT_ID = "engagement-1";
const PROJECT_ID = "project-1";

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** Submit one url-encoded form over loopback HTTP, as a browser would. */
function post(
  origin: string,
  path: string,
  form: Record<string, string>,
): Promise<Reply> {
  const url = new URL(origin);
  const body = new URLSearchParams(form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    origin: url.origin,
    "content-type": "application/x-www-form-urlencoded",
    "content-length": Buffer.byteLength(body),
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "POST", path, headers, agent: false },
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

/** The controls a rendered form would submit, as plain values. */
function formValues(document: string): Record<string, string> {
  const form = parseForm(document);
  const values: Record<string, string> = {};
  for (const [name, control] of form.controls) {
    if (control.enabled) values[name] = control.value;
  }
  return values;
}

/** The text of the page's one form alert, with markup removed. */
function alertText(document: string): string {
  const match = /<div role="alert">([\s\S]*?)<\/div>/.exec(document);
  assert.notEqual(match, null, "the reply carries a form alert");
  return unescapeHtml(match![1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/** The text of one visible field's inline message. */
function inlineMessage(document: string, field: string): string {
  const match = new RegExp(`<p id="field-${field}-error">([^<]*)<\\/p>`).exec(document);
  assert.notEqual(match, null, `the reply carries the ${field} inline message`);
  return unescapeHtml(match![1]);
}

/** The visible controls a page marks invalid with an associated message. */
function markedFields(document: string): string[] {
  const fields: string[] = [];
  for (const match of document.matchAll(
    /<(?:input|textarea|select)[^>]*\sid="field-(?<field>[^"]+)"[^>]*\saria-invalid="true"/g,
  )) {
    if (match.groups !== undefined) fields.push(match.groups.field);
  }
  return fields;
}

/** The full instants of the recent-activity rows Home renders, in document order. */
function homeActivityDetails(document: string): string[] {
  const start = document.indexOf("<h2>Recent activity</h2>");
  assert.ok(start >= 0, "Home carries the recent-activity section");
  const end = document.indexOf("</section>", start);
  const section = document.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/<time datetime="([^"]+)">/g)].map((match) =>
    unescapeHtml(match[1]),
  );
}

/**
 * The two portions of the feed, read separately so an event in the wrong one
 * fails: the initial `ul.rows` before any disclosure, and the single closed
 * `details` holding the earlier events. Both are read from the served document.
 */
function homeActivityPortions(document: string): {
  readonly initial: string[];
  readonly earlier: string[];
  readonly summary: string | null;
} {
  const start = document.indexOf("<h2>Recent activity</h2>");
  assert.ok(start >= 0, "Home carries the recent-activity section");
  const end = document.indexOf("</section>", start);
  const section = document.slice(start, end < 0 ? undefined : end);
  const disclosureAt = section.indexOf("<details");
  const initialPart = disclosureAt < 0 ? section : section.slice(0, disclosureAt);
  const earlierPart = disclosureAt < 0 ? "" : section.slice(disclosureAt);
  const instantsOf = (part: string): string[] =>
    [...part.matchAll(/<time datetime="([^"]+)">/g)].map((match) => unescapeHtml(match[1]));
  const summary = /<summary>([^<]+)<\/summary>/.exec(earlierPart);
  assert.ok(!/<details[^>]*\sopen\b/.test(section), "the disclosure is closed in the served markup");
  return {
    initial: instantsOf(initialPart),
    earlier: instantsOf(earlierPart),
    summary: summary === null ? null : unescapeHtml(summary[1]),
  };
}

/** A valid schema-6 document with 50 clients and one task under the first. */
function workspaceDocument(activity: readonly unknown[] = [], nextActivityId = 1): Record<string, unknown> {
  const clients = [];
  for (let index = 1; index <= 50; index += 1) {
    clients.push({
      id: `client-${index}`,
      name: `Client ${index}`,
      background: "",
      contacts: "",
      stakeholders: "",
      requirements: "",
      objectives: "",
    });
  }
  return {
    schemaVersion: 6,
    clients,
    engagements: [
      { id: ENGAGEMENT_ID, clientId: "client-1", name: "Eng", objectives: "", status: "planned" },
    ],
    projects: [
      { id: PROJECT_ID, engagementId: ENGAGEMENT_ID, name: "P", objectives: "", status: "planned" },
    ],
    tasks: [
      {
        id: TASK_ID,
        clientId: "client-1",
        engagementId: ENGAGEMENT_ID,
        projectId: PROJECT_ID,
        title: "Original",
        status: "in_progress",
        priority: "high",
        owner: "Owner",
        dueDate: "2026-01-15",
        context: "Original context",
      },
    ],
    items: [],
    meetings: [],
    transcripts: [],
    activity,
    nextActivityId,
    nextIds: {
      clients: 51,
      engagements: 2,
      projects: 2,
      tasks: 2,
      items: 1,
      meetings: 1,
    },
  };
}

/** Seed a disposable workspace before the real child opens it. */
function seedWorkspace(directory: string): void {
  writeFileSync(join(directory, "workspace.json"), JSON.stringify(workspaceDocument()), "utf8");
}

/** Start one real child over a freshly seeded workspace. */
async function running(): Promise<{ readonly server: ChildServer; readonly origin: string; readonly dir: string }> {
  const dir = tempDir();
  const server = await startChildServer({ directory: dir, seed: seedWorkspace });
  const origin = await server.waitReady();
  return { server, origin, dir };
}

async function stop(server: ChildServer, dir: string): Promise<void> {
  try {
    await server.cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("small items: corrected form and retained journal", () => {
  it("task edit shows the due date label in the alert and beside the marked field (row 1)", async () => {
    const { server, origin, dir } = await running();
    try {
      const page = await get(origin, `/tasks/${TASK_ID}/edit`);
      assert.equal(page.status, 200);
      const values = formValues(page.body);
      values.dueDate = "2026-02-30";
      const reply = await post(origin, `/tasks/${TASK_ID}/edit`, values);
      assert.equal(reply.status, 400);
      assert.match(alertText(reply.body), /Enter a valid date for due date/);
      assert.equal(inlineMessage(reply.body, "dueDate"), "Enter a valid date for due date");
      assert.deepEqual(markedFields(reply.body), ["dueDate"]);
      assert.match(
        reply.body,
        /id="field-dueDate"[^>]*value="2026-02-30"[^>]*aria-invalid="true"[^>]*aria-describedby="field-dueDate-error"/,
      );
      const correction = formValues(reply.body);
      assert.equal(correction.dueDate, "2026-02-30");
      assert.equal(correction.title, "Original");
      assert.equal(correction.owner, "Owner");
      assert.equal(correction.projectId, PROJECT_ID);
    } finally {
      await stop(server, dir);
    }
  });

  it("task create and partial edits use each field label and keep submitted, default and omitted values (row 2)", async () => {
    const { server, origin, dir } = await running();
    try {
      // A create refusal keeps the submitted title and the create defaults.
      const createPage = await get(origin, `/engagements/${ENGAGEMENT_ID}/tasks/new`);
      const createValues = formValues(createPage.body);
      createValues.title = "New task";
      createValues.status = "not-a-status";
      const createReply = await post(origin, `/engagements/${ENGAGEMENT_ID}/tasks/new`, createValues);
      assert.equal(createReply.status, 400);
      assert.match(alertText(createReply.body), /Choose a valid status/);
      assert.equal(inlineMessage(createReply.body, "status"), "Choose a valid status");
      const createCorrection = formValues(createReply.body);
      assert.equal(createCorrection.title, "New task");
      assert.equal(createCorrection.status, "not-a-status");
      assert.equal(createCorrection.priority, "normal");
      assert.equal(createCorrection.owner, "");
      assert.equal(createCorrection.dueDate, "");
      assert.equal(createCorrection.context, "");
      assert.equal(createCorrection.projectId, "");

      // An item create refusal uses its own State label and keeps defaults too.
      const itemPage = await get(origin, `/engagements/${ENGAGEMENT_ID}/items/new`);
      const itemValues = formValues(itemPage.body);
      itemValues.title = "New item";
      itemValues.state = "closed-ish";
      const itemReply = await post(origin, `/engagements/${ENGAGEMENT_ID}/items/new`, itemValues);
      assert.equal(itemReply.status, 400);
      assert.match(alertText(itemReply.body), /Choose a valid state/);
      assert.equal(inlineMessage(itemReply.body, "state"), "Choose a valid state");
      const itemCorrection = formValues(itemReply.body);
      assert.equal(itemCorrection.title, "New item");
      assert.equal(itemCorrection.context, "");

      // A partial edit changes only what it submitted; the refused correction
      // shows the stored values of the omitted controls.
      const partial = await post(origin, `/tasks/${TASK_ID}/edit`, {
        id: TASK_ID,
        title: "Partial change",
        priority: "urgent",
      });
      assert.equal(partial.status, 400);
      assert.match(alertText(partial.body), /Choose a valid priority/);
      assert.equal(inlineMessage(partial.body, "priority"), "Choose a valid priority");
      const partialCorrection = formValues(partial.body);
      assert.equal(partialCorrection.title, "Partial change");
      assert.equal(partialCorrection.priority, "urgent");
      assert.equal(partialCorrection.status, "in_progress");
      assert.equal(partialCorrection.owner, "Owner");
      assert.equal(partialCorrection.dueDate, "2026-01-15");
      assert.equal(partialCorrection.context, "Original context");
      assert.equal(partialCorrection.projectId, PROJECT_ID);
    } finally {
      await stop(server, dir);
    }
  });

  it("a hidden parent conflict uses available labels, preserves quoted text and marks no visible control (row 3)", async () => {
    const { server, origin, dir } = await running();
    try {
      const page = await get(origin, `/tasks/${TASK_ID}/edit`);
      const values = formValues(page.body);
      values.title = "Keep quoted parent";
      values.engagementId = 'quote "title" projectId';
      const reply = await post(origin, `/tasks/${TASK_ID}/edit`, values);
      assert.equal(reply.status, 400);
      const alert = alertText(reply.body);
      assert.match(alert, /^Submitted Engagement /);
      assert.match(alert, /not the parent engagement of this form/);
      // The quoted submitted value is shown literally, not translated.
      assert.ok(alert.includes('quote \\"title\\" projectId'), alert);
      assert.doesNotMatch(alert, /^Submitted engagementId/);
      assert.deepEqual(markedFields(reply.body), []);
      const correction = formValues(reply.body);
      assert.equal(correction.title, "Keep quoted parent");
      // The hidden parent keeps the server-chosen URL value, not the refused one.
      assert.equal(correction.engagementId, ENGAGEMENT_ID);
    } finally {
      await stop(server, dir);
    }
  });

  it("a general refusal without a field reference stays in the summary and reads literally (row 4)", async () => {
    const { server, origin, dir } = await running();
    try {
      const page = await get(origin, `/tasks/${TASK_ID}/edit`);
      const values = formValues(page.body);
      values.id = "task-99";
      values.title = "literal task.title text";
      const reply = await post(origin, `/tasks/${TASK_ID}/edit`, values);
      assert.equal(reply.status, 400);
      assert.match(
        alertText(reply.body),
        /The submitted task id does not match this URL/,
      );
      assert.deepEqual(markedFields(reply.body), []);
      assert.match(reply.body, /value="literal task\.title text"/);
      const correction = formValues(reply.body);
      assert.equal(correction.title, "literal task.title text");
      // The hidden identity keeps the server-chosen URL value.
      assert.equal(correction.id, TASK_ID);
    } finally {
      await stop(server, dir);
    }
  });

  it("an unknown selected project is associated with its select and stays selected (row 5)", async () => {
    const { server, origin, dir } = await running();
    try {
      const page = await get(origin, `/tasks/${TASK_ID}/edit`);
      const values = formValues(page.body);
      values.title = "Unknown project";
      values.projectId = "project-99";
      const reply = await post(origin, `/tasks/${TASK_ID}/edit`, values);
      assert.equal(reply.status, 400);
      const expected = 'No project with id "project-99"';
      assert.ok(alertText(reply.body).includes(expected));
      assert.equal(inlineMessage(reply.body, "projectId"), expected);
      assert.deepEqual(markedFields(reply.body), ["projectId"]);
      assert.match(
        reply.body,
        /<option value="project-99" selected>project-99 \(not a valid choice\)<\/option>/,
      );
      const correction = formValues(reply.body);
      assert.equal(correction.projectId, "project-99");
      assert.equal(correction.title, "Unknown project");
    } finally {
      await stop(server, dir);
    }
  });

  it("a corrected task form redirects to the task and the saved edit keeps omitted fields (row 6)", async () => {
    const { server, origin, dir } = await running();
    try {
      const page = await get(origin, `/tasks/${TASK_ID}/edit`);
      const invalid = formValues(page.body);
      invalid.dueDate = "2026-02-30";
      const refused = await post(origin, `/tasks/${TASK_ID}/edit`, invalid);
      assert.equal(refused.status, 400);
      const correction = formValues(refused.body);
      correction.title = "Corrected task";
      correction.dueDate = "2026-02-28";
      const saved = await post(origin, `/tasks/${TASK_ID}/edit`, correction);
      assert.equal(saved.status, 303);
      assert.equal(String(saved.headers.location), `/tasks/${TASK_ID}`);
    } finally {
      await server.cleanup();
    }
    const store = await openStore(dir);
    try {
      const task = store.snapshot().tasks.find((candidate) => candidate.id === TASK_ID);
      assert.ok(task !== undefined);
      assert.equal(task.title, "Corrected task");
      assert.equal(task.status, "in_progress");
      assert.equal(task.priority, "high");
      assert.equal(task.owner, "Owner");
      assert.equal(task.dueDate, "2026-02-28");
      assert.equal(task.context, "Original context");
      assert.equal(task.projectId, PROJECT_ID);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a completed save at the cap survives restart and Home keeps its 20 newest visible events (row 14)", async () => {
    const dir = tempDir();
    const base = Date.UTC(2026, 1, 3, 4, 5, 6);
    const events = [];
    for (let id = 1; id <= 5000; id += 1) {
      events.push({
        id,
        at: new Date(base + id * 1000).toISOString(),
        action: "edit",
        targetKind: "task",
        targetId: TASK_ID,
      });
    }
    writeFileSync(
      join(dir, "workspace.json"),
      JSON.stringify(workspaceDocument(events, 5001)),
      "utf8",
    );
    const expected = events
      .slice(-20)
      .reverse()
      .map((event) => event.at);

    const first = await startChildServer({ directory: dir });
    let firstOrigin = "";
    let portions: ReturnType<typeof homeActivityPortions> | undefined;
    try {
      firstOrigin = await first.waitReady();
      const firstHome = (await get(firstOrigin, "/")).body;
      assert.deepEqual(homeActivityDetails(firstHome), expected);
      // The five newest are the initial list and the fifteen older ones sit in
      // the one closed disclosure, exactly matching the newest 20 in order.
      portions = homeActivityPortions(firstHome);
      assert.deepEqual(portions.initial, expected.slice(0, 5), "the initial list is the five newest");
      assert.deepEqual(portions.earlier, expected.slice(5), "the disclosure holds the fifteen older");
      assert.equal(portions.summary, "15 earlier events");
      assert.deepEqual(
        [...new Set([...portions.initial, ...portions.earlier])],
        expected,
        "no event occurs in both portions and none is missing",
      );

      // A no-op task edit is a completed save at the cap: it persists the same
      // retained window and allocates no event.
      const page = await get(firstOrigin, `/tasks/${TASK_ID}/edit`);
      const saved = await post(firstOrigin, `/tasks/${TASK_ID}/edit`, formValues(page.body));
      assert.equal(saved.status, 303);
    } finally {
      await first.cleanup();
    }

    const savedFile = JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8"));
    assert.equal(savedFile.activity.length, 5000);
    assert.equal(savedFile.activity[0].id, 1);
    assert.equal(savedFile.activity.at(-1).id, 5000);
    assert.equal(savedFile.nextActivityId, 5001);

    const second = await startChildServer({ directory: dir });
    try {
      const secondOrigin = await second.waitReady();
      const secondHome = (await get(secondOrigin, "/")).body;
      assert.deepEqual(homeActivityDetails(secondHome), expected);
      // The same five-plus-fifteen order and the same stored instants as before
      // the restart.
      assert.deepEqual(homeActivityPortions(secondHome), portions, "the feed survives the restart");
      assert.deepEqual(
        homeActivityDetails(secondHome),
        expected,
        "retained order survives the restart",
      );
    } finally {
      await second.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
