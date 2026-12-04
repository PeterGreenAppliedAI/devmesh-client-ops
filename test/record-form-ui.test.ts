/**
 * Record forms: the twelve create and edit forms of the six record families are
 * one presentation each. This suite seeds a workspace, reads every rendered
 * form's own grouping, labels, controls and submit wording independently of the
 * renderer, refuses an invalid submission on each and compares the correction
 * form to the form that was served, and checks the translated refusals and the
 * retained values end to end over the real HTTP server.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { escapeHtml, renderForm, renderFormError, FormError } from "../src/html.ts";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "record-form-ui-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

async function running(): Promise<Running> {
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    store,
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

function send(
  base: string,
  options: { readonly method?: string; readonly path?: string; readonly form?: Record<string, string> } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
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
      { host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false },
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

function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The one form of a page, as its own markup. */
function formOf(document: string): string {
  const forms = document.match(/<form[\s\S]*?<\/form>/g) ?? [];
  assert.equal(forms.length, 1, "the page carries exactly one form, never a nested one");
  return forms[0];
}

/** The ordered legends of a form, top to bottom. */
function legends(form: string): string[] {
  return [...form.matchAll(/<legend>([\s\S]*?)<\/legend>/g)].map((match) => unescapeHtml(match[1]));
}

interface Control {
  readonly name: string;
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly hidden: boolean;
  readonly value: string;
}

/** Every control of a form in document order, ids counted rather than mapped. */
function controls(form: string): Control[] {
  const found: Control[] = [];
  const labels = new Map<string, string>();
  for (const match of form.matchAll(/<label for="([^"]+)">([\s\S]*?)<\/label>/g)) {
    labels.set(unescapeHtml(match[1]), unescapeHtml(match[2]));
  }
  for (const match of form.matchAll(/<(input|textarea|select)([^>]*)>/g)) {
    const attributes = match[2];
    const name = /\sname="([^"]*)"/.exec(attributes)?.[1];
    if (name === undefined) continue;
    const id = /\sid="([^"]*)"/.exec(attributes)?.[1] ?? "";
    const type = /\stype="([^"]*)"/.exec(attributes)?.[1] ?? (match[1] === "input" ? "text" : match[1]);
    const value = /\svalue="([^"]*)"/.exec(attributes)?.[1] ?? "";
    found.push({
      name: unescapeHtml(name),
      id,
      label: labels.get(id) ?? "",
      required: /\srequired/.test(attributes),
      hidden: type === "hidden",
      value: unescapeHtml(value),
    });
  }
  return found;
}

/** The controls a browser would submit, as a plain map. */
function values(form: string): Record<string, string> {
  const submitted: Record<string, string> = {};
  for (const control of controls(form)) {
    if (control.hidden) submitted[control.name] = control.value;
  }
  for (const match of form.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
    submitted[unescapeHtml(match[1])] = unescapeHtml(match[2]);
  }
  for (const match of form.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) {
    submitted[unescapeHtml(match[1])] = unescapeHtml(match[2]);
  }
  for (const match of form.matchAll(/<select[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const options = [...match[2].matchAll(/<option value="([^"]*)"([^>]*)>/g)];
    const chosen = options.find((option) => option[2].includes("selected")) ?? options[0];
    submitted[unescapeHtml(match[1])] = chosen === undefined ? "" : unescapeHtml(chosen[1]);
  }
  return submitted;
}

/** The page's one alert, as text. */
function alertText(document: string): string {
  const match = /<div role="alert">([\s\S]*?)<\/div>/.exec(document);
  assert.notEqual(match, null, "the refusal carries an alert");
  return unescapeHtml(match![1].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/** The inline message of one field. */
function inlineMessage(document: string, field: string): string | null {
  const match = new RegExp(`<p id="field-${field}-error">([^<]*)<\\/p>`).exec(document);
  return match === null ? null : unescapeHtml(match[1]);
}

/** The filled button that ends a form. */
function submitButton(form: string): string {
  const buttons = [...form.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)];
  const last = buttons[buttons.length - 1];
  assert.ok(last !== undefined, "the form has a submit button");
  assert.equal(buttons.length, 1, "the form has exactly one button");
  return unescapeHtml(last[2]);
}

/** A client, an engagement and a project to seed every family. */
async function seed(store: Store) {
  const client = await store.createClient({ name: "Acme", contacts: "a" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Discovery" });
  const project = await store.createProject({ engagementId: engagement.id, name: "Prototype" });
  const task = await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Original",
  });
  const item = await store.createItem({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    kind: "decision",
    state: "open",
    title: "Original item",
  });
  const meeting = await store.createMeeting({
    clientId: client.id,
    engagementId: engagement.id,
    projectId: project.id,
    title: "Kickoff",
    date: "2026-01-05",
    notes: "opening",
  });
  return { client, engagement, project, task, item, meeting };
}

interface Case {
  readonly mode: string;
  readonly path: string;
  readonly action: string;
  readonly legends: readonly string[];
  readonly controls: readonly string[];
  readonly optional: readonly string[];
  readonly required: readonly string[];
  readonly hidden: readonly string[];
  readonly button: string;
  /** The one visible control that is blanked to force a refusal. */
  readonly reject: string;
}

function cases(h: Awaited<ReturnType<typeof seed>>): readonly Case[] {
  const e = h.engagement.id;
  const p = h.project.id;
  return [
    {
      mode: "create client",
      path: "/clients/new",
      action: "/clients/new",
      legends: ["Client details", "People"],
      controls: ["name", "background", "requirements", "objectives", "contacts", "stakeholders"],
      optional: ["background", "requirements", "objectives", "contacts", "stakeholders"],
      required: ["name"],
      hidden: [],
      button: "Create client",
      reject: "name",
    },
    {
      mode: "edit client",
      path: `/clients/${h.client.id}/edit`,
      action: `/clients/${h.client.id}/edit`,
      legends: ["Client details", "People"],
      controls: ["name", "background", "requirements", "objectives", "contacts", "stakeholders"],
      optional: ["background", "requirements", "objectives", "contacts", "stakeholders"],
      required: ["name"],
      hidden: ["id"],
      button: "Save client",
      reject: "name",
    },
    {
      mode: "create engagement",
      path: `/clients/${h.client.id}/engagements/new`,
      action: "/engagements/new",
      legends: ["Engagement details"],
      controls: ["name", "objectives", "status"],
      optional: ["objectives"],
      required: ["name"],
      hidden: ["clientId"],
      button: "Create engagement",
      reject: "name",
    },
    {
      mode: "edit engagement",
      path: `/engagements/${e}/edit`,
      action: `/engagements/${e}/edit`,
      legends: ["Engagement details"],
      controls: ["name", "objectives", "status"],
      optional: ["objectives"],
      required: ["name"],
      hidden: ["id"],
      button: "Save engagement",
      reject: "name",
    },
    {
      mode: "create project",
      path: `/engagements/${e}/projects/new`,
      action: "/projects/new",
      legends: ["Project details"],
      controls: ["name", "objectives", "status"],
      optional: ["objectives"],
      required: ["name"],
      hidden: ["engagementId"],
      button: "Create project",
      reject: "name",
    },
    {
      mode: "edit project",
      path: `/projects/${p}/edit`,
      action: `/projects/${p}/edit`,
      legends: ["Project details"],
      controls: ["name", "objectives", "status"],
      optional: ["objectives"],
      required: ["name"],
      hidden: ["id"],
      button: "Save project",
      reject: "name",
    },
    {
      mode: "create task",
      path: `/engagements/${e}/tasks/new`,
      action: `/engagements/${e}/tasks/new`,
      legends: ["Task details", "Planning"],
      controls: ["title", "context", "status", "priority", "owner", "dueDate", "projectId"],
      optional: ["context", "owner", "dueDate", "projectId"],
      required: ["title"],
      hidden: ["engagementId"],
      button: "Create task",
      reject: "title",
    },
    {
      mode: "edit task",
      path: `/tasks/${h.task.id}/edit`,
      action: `/tasks/${h.task.id}/edit`,
      legends: ["Task details", "Planning"],
      controls: ["title", "context", "status", "priority", "owner", "dueDate", "projectId"],
      optional: ["context", "owner", "dueDate", "projectId"],
      required: ["title"],
      hidden: ["id", "engagementId", "clientId"],
      button: "Save task",
      reject: "title",
    },
    {
      mode: "create work item",
      path: `/engagements/${e}/items/new`,
      action: `/engagements/${e}/items/new`,
      legends: ["Work item details", "Placement"],
      controls: ["title", "kind", "state", "context", "projectId"],
      optional: ["context", "projectId"],
      required: ["title"],
      hidden: ["engagementId"],
      button: "Create work item",
      reject: "title",
    },
    {
      mode: "edit work item",
      path: `/items/${h.item.id}/edit`,
      action: `/items/${h.item.id}/edit`,
      legends: ["Work item details", "Placement"],
      controls: ["title", "kind", "state", "context", "projectId"],
      optional: ["context", "projectId"],
      required: ["title"],
      hidden: ["id", "engagementId", "clientId"],
      button: "Save work item",
      reject: "title",
    },
    {
      mode: "create meeting",
      path: `/engagements/${e}/meetings/new`,
      action: `/engagements/${e}/meetings/new`,
      legends: ["Meeting details", "Notes"],
      controls: ["title", "date", "projectId", "notes"],
      optional: ["projectId", "notes"],
      required: ["title", "date"],
      hidden: ["engagementId", "clientId"],
      button: "Create meeting",
      reject: "title",
    },
    {
      mode: "edit meeting",
      path: `/meetings/${h.meeting.id}/edit`,
      action: `/meetings/${h.meeting.id}/edit`,
      legends: ["Meeting details", "Notes"],
      controls: ["title", "date", "projectId", "notes"],
      optional: ["projectId", "notes"],
      required: ["title", "date"],
      hidden: ["id", "engagementId", "clientId"],
      button: "Save meeting",
      reject: "title",
    },
  ];
}

describe("record forms: one presentation per family and mode", () => {
  it("renders each create and edit form with its exact legends, controls and button", async () => {
    const server = await running();
    try {
      const h = await seed(server.store);
      for (const item of cases(h)) {
        const reply = await send(server.origin, { path: item.path });
        assert.equal(reply.status, 200, item.mode);
        const form = formOf(reply.body);
        // The grouping, order and wording are the presentation's own, not the
        // field array's order.
        assert.deepEqual(legends(form), item.legends, item.mode);
        const rendered = controls(form);
        // Visible controls appear once each, in order, and every id is unique.
        const ids = rendered.map((control) => control.id).filter((id) => id !== "");
        assert.equal(new Set(ids).size, ids.length, `${item.mode} unique ids`);
        const visible = rendered.filter((control) => !control.hidden).map((control) => control.name);
        assert.deepEqual(visible, item.controls, item.mode);
        assert.equal(new Set(visible).size, visible.length, `${item.mode} renders each control once`);
        for (const control of rendered) {
          if (control.hidden) continue;
          // The label sits above the control: the label is emitted first.
          assert.ok(
            form.indexOf(`<label for="${control.id}">`) < form.indexOf(`id="${control.id}" name=`),
            `${item.mode} label above ${control.name}`,
          );
          const expected = item.optional.includes(control.name)
            ? `${control.label.replace(/ \(optional\)$/, "")} (optional)`
            : control.label.replace(/ \(optional\)$/, "");
          assert.equal(control.label, expected, `${item.mode} label of ${control.name}`);
          assert.equal(control.required, item.required.includes(control.name), `${item.mode} required ${control.name}`);
          assert.match(form, new RegExp(`for="${control.id}"`), `${item.mode} ${control.name} has a label`);
        }
        // The hidden identities and parents are present exactly once each.
        const hiddenNames = rendered.filter((control) => control.hidden).map((control) => control.name);
        assert.deepEqual(hiddenNames, item.hidden, item.mode);
        // The page's one filled button is the form's last element and reads the
        // presentation's wording.
        assert.equal(submitButton(form), item.button, item.mode);
        assert.match(
          form,
          new RegExp(`<button class="action-primary" type="submit">${escapeHtml(item.button)}</button>\\n</form>$`),
          item.mode,
        );
        // The form posts to its own action with the method and encoding a
        // browser submits.
        assert.match(form, new RegExp(`^<form method="post" action="${item.action}"`), item.mode);
      }
    } finally {
      await server.close();
    }
  });

  it("keeps the same form on a refusal and saves the corrected resubmission", async () => {
    const server = await running();
    try {
      const h = await seed(server.store);
      for (const item of cases(h)) {
        const before = JSON.stringify(server.store.snapshot());
        const served = formOf((await send(server.origin, { path: item.path })).body);
        const submitted = values(served);
        submitted[item.reject] = "   ";
        const refused = await send(server.origin, { method: "POST", path: item.action, form: submitted });
        assert.equal(refused.status, 400, item.mode);
        assert.equal(JSON.stringify(server.store.snapshot()), before, `${item.mode} wrote nothing`);
        const correction = formOf(refused.body);
        // The correction form is the served form: same grouping, action,
        // method, encoding, button and authoritative hidden values.
        assert.deepEqual(legends(correction), legends(served), item.mode);
        assert.match(correction, new RegExp(`^<form method="post" action="${escapeHtml(item.action)}"`), item.mode);
        assert.equal(submitButton(correction), item.button, item.mode);
        const servedHidden = controls(served).filter((control) => control.hidden);
        const correctionHidden = controls(correction).filter((control) => control.hidden);
        assert.deepEqual(
          correctionHidden.map((control) => [control.name, control.value]),
          servedHidden.map((control) => [control.name, control.value]),
          item.mode,
        );
        // The refused control is marked and carries its own message, and the
        // alert states the same translated problem.
        const fixed = values(correction);
        assert.equal(fixed[item.reject], "   ", `${item.mode} keeps the refused value`);
        const errorId = `field-${item.reject}-error`;
        assert.match(
          correction,
          new RegExp(`id="field-${item.reject}"[^>]*aria-invalid="true"[^>]*aria-describedby="${errorId}"`),
          item.mode,
        );
        const inline = inlineMessage(refused.body, item.reject);
        assert.equal(inline, `${controls(served).find((c) => c.name === item.reject)!.label.replace(/ \(optional\)$/, "")} is required`, item.mode);
        assert.ok(alertText(refused.body).includes(inline!), `${item.mode} alert states the same problem`);
        // Correct the rejected control and resubmit the correction form.
        const corrected: Record<string, string> = { ...fixed, [item.reject]: "Fixed" };
        // A meeting needs a real date, so a refused blank title keeps one.
        if (item.mode.includes("meeting")) corrected.date = "2026-05-05";
        const saved = await send(server.origin, { method: "POST", path: item.action, form: corrected });
        assert.equal(saved.status, 303, `${item.mode}: ${Object.entries(corrected).map(([k, v]) => `${k}=${v}`).join("&")}`);
        assert.match(String(saved.headers.location ?? ""), /^\/(clients|engagements|projects|tasks|items|meetings)\/[A-Za-z0-9_-]+$/, item.mode);
      }
      const snapshot = server.store.snapshot();
      assert.equal(snapshot.clients[0].name, "Fixed");
      assert.equal(snapshot.engagements[0].name, "Fixed");
      assert.equal(snapshot.projects[0].name, "Fixed");
      assert.equal(snapshot.tasks[0].title, "Fixed");
      assert.equal(snapshot.items[0].title, "Fixed");
      assert.equal(snapshot.meetings[0].title, "Fixed");
    } finally {
      await server.close();
    }
  });
});

describe("record forms: translated refusals and their values", () => {
  it("states a blank required name once and preserves contacts containing an ampersand", async () => {
    const server = await running();
    try {
      const before = JSON.stringify(server.store.snapshot());
      const reply = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { name: "   ", contacts: "A&B" },
      });
      assert.equal(reply.status, 400);
      assert.equal(alertText(reply.body), "Name is required");
      assert.equal(inlineMessage(reply.body, "name"), "Name is required");
      const form = formOf(reply.body);
      assert.equal((reply.body.match(/aria-invalid="true"/g) ?? []).length, 1);
      assert.match(form, /id="field-name"[^>]*aria-invalid="true" aria-describedby="field-name-error"/);
      assert.doesNotMatch(form, /id="field-contacts"[^>]*aria-invalid/);
      const submitted = values(form);
      assert.equal(submitted.contacts, "A&B");
      submitted.name = "A & B Ltd";
      const saved = await send(server.origin, { method: "POST", path: "/clients/new", form: submitted });
      assert.equal(saved.status, 303);
      const client = server.store.snapshot().clients.find((candidate) => candidate.name === "A & B Ltd");
      assert.equal(client?.contacts, "A&B");
      assert.notEqual(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("submits the exact stored token behind an offered human label", async () => {
    const server = await running();
    try {
      const h = await seed(server.store);
      const form = formOf((await send(server.origin, { path: `/engagements/${h.engagement.id}/tasks/new` })).body);
      assert.match(form, /<option value="in_progress">In progress<\/option>/);
      assert.match(form, /<option value="waiting">Waiting<\/option>/);
      const submitted = { ...values(form), title: "Token", status: "in_progress" };
      const saved = await send(server.origin, {
        method: "POST",
        path: `/engagements/${h.engagement.id}/tasks/new`,
        form: submitted,
      });
      assert.equal(saved.status, 303);
      const stored = server.store.snapshot().tasks.find((task) => task.title === "Token");
      assert.equal(stored?.status, "in_progress");
      const edit = formOf((await send(server.origin, { path: `/tasks/${stored!.id}/edit` })).body);
      assert.match(edit, /<option value="in_progress" selected>In progress<\/option>/);
      // The hierarchy statuses and the work-item choices share the same labels.
      const engagement = formOf((await send(server.origin, { path: `/engagements/${h.engagement.id}/edit` })).body);
      assert.match(engagement, /<option value="on_hold">On hold<\/option>/);
      assert.match(engagement, /<option value="on_hold">On hold<\/option>/);
      const item = formOf((await send(server.origin, { path: `/engagements/${h.engagement.id}/items/new` })).body);
      assert.match(item, /<option value="follow_up">Follow-up<\/option>/);
      const task = formOf((await send(server.origin, { path: `/engagements/${h.engagement.id}/tasks/new` })).body);
      assert.match(task, /<option value="high">High<\/option>/);
    } finally {
      await server.close();
    }
  });

  it("keeps a rejected date visible as text with one plain instruction", async () => {
    const server = await running();
    try {
      const h = await seed(server.store);
      const before = JSON.stringify(server.store.snapshot());
      const served = values(formOf((await send(server.origin, { path: `/tasks/${h.task.id}/edit` })).body));
      for (const badDate of ["2027-02-30", "not a date"]) {
        const reply = await send(server.origin, {
          method: "POST",
          path: `/tasks/${h.task.id}/edit`,
          form: { ...served, dueDate: badDate },
        });
        assert.equal(reply.status, 400, badDate);
        assert.match(reply.body, new RegExp(`<input type="text" id="field-dueDate" name="dueDate" value="${escapeHtml(badDate)}"`), badDate);
        assert.equal(alertText(reply.body), "Enter a valid date for due date", badDate);
        assert.equal(inlineMessage(reply.body, "dueDate"), "Enter a valid date for due date", badDate);
        const correction = values(formOf(reply.body));
        assert.equal(correction.dueDate, badDate, badDate);
        assert.equal(correction.id, h.task.id);
        assert.equal(correction.clientId, h.client.id);
        assert.equal(correction.engagementId, h.engagement.id);
        assert.equal(submitButton(formOf(reply.body)), "Save task", badDate);
        assert.equal(JSON.stringify(server.store.snapshot()), before, badDate);
      }
      // A valid date and a blank optional one stay date controls.
      const edit = formOf((await send(server.origin, { path: `/tasks/${h.task.id}/edit` })).body);
      assert.match(edit, /<input type="date" id="field-dueDate" name="dueDate" value="">/);
      const dated = { ...served, dueDate: "2027-02-28" };
      assert.equal((await send(server.origin, { method: "POST", path: `/tasks/${h.task.id}/edit`, form: dated })).status, 303);
      const after = formOf((await send(server.origin, { path: `/tasks/${h.task.id}/edit` })).body);
      assert.match(after, /<input type="date" id="field-dueDate" name="dueDate" value="2027-02-28">/);
    } finally {
      await server.close();
    }
  });

  it("asks for a valid choice and keeps a rejected enum of another family literal", async () => {
    const server = await running();
    try {
      const h = await seed(server.store);
      const before = JSON.stringify(server.store.snapshot());
      const served = values(formOf((await send(server.origin, { path: `/tasks/${h.task.id}/edit` })).body));
      const reply = await send(server.origin, {
        method: "POST",
        path: `/tasks/${h.task.id}/edit`,
        form: { ...served, status: "active" },
      });
      assert.equal(reply.status, 400);
      assert.equal(alertText(reply.body), "Choose a valid status");
      assert.equal(inlineMessage(reply.body, "status"), "Choose a valid status");
      const form = formOf(reply.body);
      assert.match(form, /<option value="active" selected>active \(not a valid choice\)<\/option>/);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
      // A project named like an enum token is shown literally and submitted by id.
      const named = await server.store.createProject({ engagementId: h.engagement.id, name: "in_progress" });
      const choices = formOf((await send(server.origin, { path: `/tasks/${h.task.id}/edit` })).body);
      assert.match(choices, new RegExp(`<option value="${named.id}">in_progress</option>`));
      const saved = await send(server.origin, {
        method: "POST",
        path: `/tasks/${h.task.id}/edit`,
        form: { ...served, projectId: named.id },
      });
      assert.equal(saved.status, 303);
      assert.equal(server.store.snapshot().tasks.find((task) => task.id === h.task.id)?.projectId, named.id);
    } finally {
      await server.close();
    }
  });

  it("keeps a parent-conflict reason summary-only beside an invalid visible field", async () => {
    const server = await running();
    try {
      const h = await seed(server.store);
      const other = await server.store.createEngagement({ clientId: h.client.id, name: "Sibling" });
      const before = JSON.stringify(server.store.snapshot());
      const served = values(formOf((await send(server.origin, { path: `/meetings/${h.meeting.id}/edit` })).body));
      const reply = await send(server.origin, {
        method: "POST",
        path: `/meetings/${h.meeting.id}/edit`,
        form: { ...served, engagementId: "notes", title: "" },
      });
      assert.equal(reply.status, 400);
      const alert = alertText(reply.body);
      assert.match(alert, /is not the parent engagement of this form/);
      assert.match(alert, /"notes"/);
      assert.doesNotMatch(reply.body, /id="field-notes"[^>]*aria-invalid/);
      assert.equal(inlineMessage(reply.body, "notes"), null);
      const form = formOf(reply.body);
      assert.match(form, new RegExp(`<input type="hidden" name="engagementId" value="${h.engagement.id}">`));
      assert.equal(values(form).engagementId, h.engagement.id);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
      assert.ok(other.id !== h.engagement.id);
    } finally {
      await server.close();
    }
  });

  it("lists every problem once, links a control to all of its messages and keeps the enctype", () => {
    const fields = [
      { name: "title", label: "Title", required: true },
      { name: "notes", label: "Notes", type: "textarea" as const, optional: true },
      { name: "id", label: "Id", hidden: true, value: "task-1" },
    ];
    const error = new FormError(
      "task.title must be nonblank",
      { title: "", notes: "", id: "task-1" },
      [
        { field: "title", message: "task.title must be nonblank" },
        { field: "title", message: "task.title must be nonblank" },
        { field: "id", message: "The submitted task id does not match this URL" },
      ],
      fields,
      "/tasks/task-1/edit",
    ).withEnctype("multipart/form-data").withPresentation({
      groups: [{ legend: "Task details", fields: ["title", "notes"] }],
      submitLabel: "Save task",
    });
    const page = renderFormError(error);
    const form = formOf(page.body!);
    const alert = page.body!.slice(page.body!.indexOf('<div role="alert">'), page.body!.indexOf("</form>"));
    const alertBlock = /<div role="alert">([\s\S]*?)<\/div>/.exec(page.body!)![1];
    assert.equal((alertBlock.match(/<li>/g) ?? []).length, 3, "one alert lists all three problems");
    assert.ok(alert.length > 0);
    assert.equal((page.body!.match(/id="field-title-error"/g) ?? []).length, 1);
    assert.equal((page.body!.match(/id="field-title-error-2"/g) ?? []).length, 1);
    assert.match(form, /id="field-title"[^>]*aria-describedby="field-title-error field-title-error-2"/);
    for (const errorId of ["field-title-error", "field-title-error-2"]) {
      assert.equal((page.body!.match(new RegExp(`id="${errorId}"`, "g")) ?? []).length, 1, `${errorId} once`);
      const message = new RegExp(`<p id="${errorId}">([^<]*)</p>`).exec(page.body!);
      assert.ok(message !== null, `${errorId} is a reachable message`);
    }
    assert.match(form, /^<form method="post" action="\/tasks\/task-1\/edit" enctype="multipart\/form-data">/);
    assert.match(form, /<button class="action-primary" type="submit">Save task<\/button>/);
    // The plain renderer without presentation metadata is unchanged.
    const plain = renderForm({ action: "/x", fields, values: {} });
    assert.match(plain, /<button type="submit">Save<\/button>/);
    assert.doesNotMatch(plain, /<fieldset>/);
  });
});
