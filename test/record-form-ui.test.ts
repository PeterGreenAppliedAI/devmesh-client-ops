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
import { readForm, type FormPage } from "./form-page.ts";
import { attrOf, visibleText as visibleTextOf } from "./page-reader.ts";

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

/** The page's one form, read through the relationships it carries. */
function formOf(document: string): string {
  const forms = document.match(/<form[\s\S]*?<\/form>/g) ?? [];
  assert.equal(forms.length, 1, "the page carries exactly one form, never a nested one");
  return forms[0];
}

/** The page's one form, as the reader reads it. */
function formPage(document: string): FormPage {
  return readForm(document);
}

/** The ordered legends of a form, top to bottom. */
function legends(form: string): string[] {
  return [...readForm(`<main>${form}</main>`).legends];
}

/** A rendered control, in the shape the cases compare against. */
interface Control {
  readonly name: string;
  readonly id: string;
  readonly label: string;
  readonly type: string;
  readonly required: boolean;
  readonly hidden: boolean;
  readonly enabled: boolean;
  readonly value: string;
}

/** Every control of a form, named or unnamed, in document order, read through its own label. */
function controls(form: string): Control[] {
  return readForm(`<main>${form}</main>`).allControls.map((control) => ({
    name: control.name,
    id: control.id,
    label: control.label,
    type: control.type,
    required: control.required,
    hidden: control.hidden,
    enabled: control.enabled,
    value: control.value,
  }));
}

/** The controls a browser would submit, as a plain map. */
function values(form: string): Record<string, string> {
  return { ...readForm(`<main>${form}</main>`).values };
}

/** The page's one alert, as the words a person reads. */
function alertText(document: string): string {
  const alert = formPage(document).alert;
  assert.notEqual(alert, "", "the refusal carries an alert");
  return alert;
}

/** The message the form associates with one field's control. */
function inlineMessage(document: string, field: string): string | null {
  const message = formPage(document).message(field);
  return message === "" ? null : message;
}

/** The filled button that ends a form. */
function submitButton(form: string): string {
  return readForm(`<main>${form}</main>`).submitLabel;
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
      legends: ["Client details"],
      controls: ["name", "hourlyRate", "background", "contacts", "stakeholders", "requirements", "objectives"],
      optional: ["hourlyRate", "background", "contacts", "stakeholders", "requirements", "objectives"],
      required: ["name"],
      hidden: [],
      button: "Add client",
      reject: "name",
    },
    {
      mode: "edit client",
      path: `/clients/${h.client.id}/edit`,
      action: `/clients/${h.client.id}/edit`,
      legends: ["Client details"],
      controls: ["name", "hourlyRate", "background", "contacts", "stakeholders", "requirements", "objectives"],
      optional: ["hourlyRate", "background", "contacts", "stakeholders", "requirements", "objectives"],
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
      controls: ["name", "objectives", "status", "hourlyRate", "roundingRule"],
      optional: ["objectives", "hourlyRate"],
      required: ["name"],
      hidden: ["clientId"],
      button: "Add engagement",
      reject: "name",
    },
    {
      mode: "edit engagement",
      path: `/engagements/${e}/edit`,
      action: `/engagements/${e}/edit`,
      legends: ["Engagement details"],
      controls: ["name", "objectives", "status", "hourlyRate", "roundingRule"],
      optional: ["objectives", "hourlyRate"],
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
        const everyControl = controls(form);
        // Only the client presentation adds an unnamed control: the disabled
        // Status indication beside the rate. Every other family renders named
        // controls only, and no other unnamed control may appear anywhere.
        const unnamed = everyControl.filter((control) => control.name === "");
        const isClient = item.mode === "create client" || item.mode === "edit client";
        if (isClient) {
          // The client presentation's one unnamed control is the disabled
          // Status indication beside the rate: a select, labelled Status, and
          // never submitted because a disabled control is not.
          assert.equal(unnamed.length, 1, `${item.mode}: one unnamed Status indication`);
          const [status] = unnamed;
          assert.equal(status.id, "field-status", `${item.mode}: Status indication id`);
          assert.equal(status.label, "Status", `${item.mode}: Status indication label`);
          assert.equal(status.type, "select", `${item.mode}: Status indication is a select`);
          assert.equal(status.enabled, false, `${item.mode}: Status indication is disabled and never submitted`);
        } else {
          // No other family renders an unnamed control of any kind, enabled or
          // disabled, so an extra one cannot hide behind the client exception.
          assert.equal(unnamed.length, 0, `${item.mode}: no unnamed control`);
        }
        const named = everyControl.filter((control) => control.name !== "");
        // Visible controls appear once each, in order, and every id is unique
        // across every rendered control, named or not.
        const ids = everyControl.map((control) => control.id).filter((id) => id !== "");
        assert.equal(new Set(ids).size, ids.length, `${item.mode} unique ids`);
        const visible = named.filter((control) => !control.hidden).map((control) => control.name);
        assert.deepEqual(visible, item.controls, item.mode);
        assert.equal(new Set(visible).size, visible.length, `${item.mode} renders each control once`);
        // The client form's Status indication sits between the rate it qualifies
        // and the next named control, and the client's Status is never named
        // (an engagement or project Status is the named `status` control).
        const order = everyControl
          .filter((control) => !control.hidden)
          .map((control) => (control.name === "" ? "Status" : control.name));
        const expectedOrder = isClient
          ? item.controls.flatMap((name) => (name === "hourlyRate" ? [name, "Status"] : [name]))
          : item.controls;
        assert.deepEqual(order, expectedOrder, `${item.mode} control order`);
        for (const control of named) {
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
        // The hidden identities and parents are present exactly once each, and
        // the disabled Status indication is never submitted.
        const submitted = values(form);
        assert.ok(
          !Object.keys(submitted).includes("") &&
            (!isClient || !("status" in submitted && !item.controls.includes("status"))),
          `${item.mode}: the disabled Status indication is never submitted`,
        );
        const hiddenNames = named.filter((control) => control.hidden).map((control) => control.name);
        assert.deepEqual(hiddenNames, item.hidden, item.mode);
        // The page's one filled button is the form's last element and reads the
        // presentation's wording.
        assert.equal(submitButton(form), item.button, item.mode);
        // The one filled submit button carries the presentation's wording and is
        // the form's last control: only closing tags follow it.
        const submits = [...form.matchAll(/<button[^>]*type="submit"[^>]*>([\s\S]*?)<\/button>/g)];
        assert.equal(submits.length, 1, `${item.mode}: exactly one submit button`);
        const button = submits[0]!;
        assert.equal(button[1], escapeHtml(item.button), item.mode);
        assert.match(button[0], /class="action-primary"/, `${item.mode}: the filled primary action`);
        assert.match(
          form.slice((button.index ?? 0) + button[0].length),
          /^(\s*<\/(div|form)>)*$/,
          `${item.mode}: the primary action closes the form`,
        );
        // The form posts to its own action with the method and encoding a
        // browser submits.
        assert.match(form, new RegExp(`^<form method="post" action="${item.action}"`), item.mode);
        if (item.mode === "create engagement") {
          // The creation card is opt-in: it links the parent client it was
          // opened from, keeps its own Cancel footer beside the one primary
          // submit, and shows its local rate explanation outside every
          // submitted control.
          const pageForm = readForm(reply.body);
          const cancel = pageForm.page.links(pageForm.element).filter((anchor) => visibleTextOf(anchor) === "Cancel");
          assert.equal(cancel.length, 1, "create engagement: one Cancel destination in the footer");
          assert.equal(
            cancel[0]?.href,
            `/clients/${h.client.id}`,
            "create engagement: Cancel returns to the parent client",
          );
          const explanation = pageForm.page.elements.find((element) =>
            element.attrs.some((entry) => entry.name === "data-engagement-rate-help"),
          );
          assert.ok(explanation !== undefined, "create engagement: the rate explanation is marked for a reader");
          assert.ok(
            visibleTextOf(explanation).includes("Enter 0 for $0.00."),
            "create engagement: the explanation states the zero guidance",
          );
          assert.equal(
            Object.hasOwn(pageForm.values, "clientRate"),
            false,
            "create engagement: the fallback is never a submitted control",
          );
        }
        if (item.mode === "edit engagement") {
          // The full Edit card is the same opt-in presentation as Add: the Edit
          // heading, the linked owning client, the local rate explanation and
          // the edit-only historical-price note, one detail Cancel and one
          // primary Save engagement.
          const pageForm = readForm(reply.body);
          assert.equal(/<h1>([^<]*)<\/h1>/.exec(reply.body)?.[1], "Edit engagement", "edit engagement heading");
          const clientLink = pageForm.page
            .links(pageForm.element)
            .find((anchor) => visibleTextOf(anchor) === h.client.name);
          assert.equal(clientLink?.href, `/clients/${h.client.id}`, "edit engagement links the owning client");
          assert.equal(
            pageForm.value("id"),
            h.engagement.id,
            "edit engagement keeps the authoritative hidden id",
          );
          assert.equal(pageForm.action, `/engagements/${h.engagement.id}/edit`, "edit engagement posts to itself");
          const cancel = pageForm.page.links(pageForm.element).filter((anchor) => visibleTextOf(anchor) === "Cancel");
          assert.equal(cancel.length, 1, "edit engagement: one Cancel destination in the footer");
          assert.equal(cancel[0]?.href, `/engagements/${h.engagement.id}`, "edit engagement: Cancel returns to the detail");
          const explanation = pageForm.page.elements.find((element) =>
            element.attrs.some((entry) => entry.name === "data-engagement-rate-help"),
          );
          assert.ok(explanation !== undefined, "edit engagement: the rate explanation is marked for a reader");
          assert.ok(
            visibleTextOf(explanation).includes("Enter 0 for $0.00."),
            "edit engagement: the explanation states the zero guidance",
          );
          const historical = pageForm.page.elements.find((element) =>
            element.attrs.some((entry) => entry.name === "data-engagement-rate-note"),
          );
          assert.ok(
            visibleTextOf(historical).includes("Changes to the rate apply only to new entries."),
            "edit engagement: the historical-price note is stated",
          );
          assert.equal(
            Object.hasOwn(pageForm.values, "clientRate"),
            false,
            "edit engagement: the fallback is never a submitted control",
          );
        }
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
        if (item.mode === "edit engagement") {
          // The refused edit keeps the same Edit card, heading, linked client,
          // historical note and one detail Cancel, with the authoritative id.
          const correctionPage = readForm(refused.body);
          assert.equal(/<h1>([^<]*)<\/h1>/.exec(refused.body)?.[1], "Edit engagement", "refusal keeps the Edit heading");
          assert.equal(correctionPage.value("id"), h.engagement.id, "refusal keeps the authoritative id");
          const cancel = correctionPage.page
            .links(correctionPage.element)
            .filter((anchor) => visibleTextOf(anchor) === "Cancel");
          assert.equal(cancel.length, 1, "refusal: one Cancel destination");
          assert.equal(cancel[0]?.href, `/engagements/${h.engagement.id}`, "refusal: Cancel returns to the detail");
          assert.ok(
            correctionPage.page.elements.some((element) =>
              element.attrs.some((entry) => entry.name === "data-engagement-rate-help"),
            ),
            "refusal: the rate explanation is kept",
          );
          assert.ok(
            correctionPage.page.elements.some((element) =>
              element.attrs.some((entry) => entry.name === "data-engagement-rate-note"),
            ),
            "refusal: the historical-price note is kept",
          );
        }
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

describe("record forms: the reader's own acceptance cases", () => {
  it("returns the Planning group's Status choice and Save task for a task edit (D2)", async () => {
    const server = await running();
    try {
      const h = await seed(server.store);
      await server.store.updateTask(h.task.id, { status: "in_progress" });
      const reply = await send(server.origin, { path: `/tasks/${h.task.id}/edit` });
      assert.equal(reply.status, 200, "the edit form is served");
      const form = readForm(reply.body);
      // The control belongs to the Planning group, shows the human wording and
      // submits the exact stored token behind it.
      assert.deepEqual(form.legends, ["Task details", "Planning"]);
      const status = form.controlIn("Planning", "Status")!;
      const chosen = status.choices.filter((choice) => choice.selected);
      assert.equal(chosen.length, 1, "exactly one choice is marked chosen");
      assert.deepEqual(chosen[0], { value: "in_progress", label: "In progress", selected: true });
      assert.equal(status.value, "in_progress", "the select submits the stored token");
      assert.equal(form.values.status, "in_progress");
      // The principal submission is the form's own filled button.
      assert.equal(form.submitLabel, "Save task");
    } finally {
      await server.close();
    }
  });

  it("reads a blank client name beside its correction and resubmits it (D3)", async () => {
    const server = await running();
    try {
      const before = JSON.stringify(server.store.snapshot());
      const refused = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { name: "   ", contacts: "R&D" },
      });
      assert.equal(refused.status, 400, "a blank required name is refused");
      assert.equal(JSON.stringify(server.store.snapshot()), before, "the refusal wrote nothing");
      const correction = readForm(refused.body);
      // The error is associated with Name's own control, read through the label
      // and the control's `aria-describedby`, and stated once above it.
      const name = correction.controlLabeled("Name")!;
      assert.equal(name.name, "name");
      assert.equal(name.invalid, true);
      assert.deepEqual(name.messages, ["Name is required"]);
      assert.equal(correction.message("name"), "Name is required");
      assert.deepEqual(correction.alertItems, ["Name is required"]);
      assert.equal(correction.alert, "Name is required");
      // Contacts still reads the refused value, which needs no correction.
      const contacts = correction.control("contacts")!;
      assert.equal(contacts.value, "R&D");
      assert.equal(contacts.invalid, false);
      assert.equal(correction.value("contacts"), "R&D");
      // And Add client posts to the client creation route.
      assert.equal(correction.submitLabel, "Add client");
      assert.equal(correction.action, "/clients/new");
      // Correct Name and resubmit the returned values to the rendered action.
      const saved = await send(server.origin, {
        method: "POST",
        path: correction.action,
        form: { ...correction.values, name: "A & B Ltd" },
      });
      assert.equal(saved.status, 303, "the corrected submission redirects");
      const client = server.store.snapshot().clients.find((candidate) => candidate.name === "A & B Ltd");
      assert.equal(client?.contacts, "R&D", "the ampersand survives the round trip");
      // The redirect the corrected submission returns leads to the client's own
      // detail page, which shows the stored name and contacts.
      const location = String(saved.headers.location ?? "");
      assert.notEqual(location, "", "the 303 names its destination");
      const detail = await send(server.origin, { path: location });
      assert.equal(detail.status, 200, `${location} shows the new client`);
      assert.ok(detail.body.includes("A &amp; B Ltd"), "the detail page names the client");
      assert.ok(detail.body.includes("R&amp;D"), "the detail page shows the retained contacts");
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
      // A project offers the same hierarchy statuses, with the same wording.
      const project = formOf((await send(server.origin, { path: `/projects/${h.project.id}/edit` })).body);
      assert.match(project, /<option value="on_hold">On hold<\/option>/);
      assert.match(project, /<option value="active">Active<\/option>/);
      assert.match(project, /<option value="planned" selected>Planned<\/option>/);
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
        // The rejected date stays editable text, its own correction is associated
        // with it, and Save task is the correction form's last control.
        const refused = readForm(reply.body);
        const date = refused.control("dueDate")!;
        assert.equal(date.type, "text", `${badDate} stays editable as text`);
        assert.equal(date.value, badDate, `${badDate} reads back literal`);
        assert.equal(date.invalid, true, `${badDate} is marked invalid`);
        assert.deepEqual(date.messages, ["Enter a valid date for due date"], `${badDate} names its own date error`);
        assert.deepEqual(date.inlineErrors, ["Enter a valid date for due date"], `${badDate} shows it beside the control`);
        const submit = refused.page
          .descendants(refused.element)
          .filter((element) => element.tag === "button" && attrOf(element, "type") === "submit");
        assert.equal(submit.length, 1, `${badDate} renders one submit control`);
        const all = refused.page.descendants(refused.element);
        assert.equal(all[all.length - 1], submit[0], `${badDate} keeps Save task at the end of the form`);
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
      // The base check, restored independently of the control's own
      // description: the rendered Notes correction element and its block are
      // absent from the page outright, so a visible copy that named no
      // control, or that the control never referred to, would still fail here.
      assert.doesNotMatch(reply.body, /id="field-notes-error"/);
      assert.doesNotMatch(reply.body, /data-field-errors="notes"/);
      // The Notes control carries no invalid mark, names no message and shows
      // no inline correction of its own: the reason names the parent
      // engagement, summary-only. The correction is found by the mark the
      // renderer puts on the block beside the control, never by following the
      // control's own `aria-describedby`, so a visible, unreferenced copy of
      // the parent error beside Notes would still fail this check.
      const notes = formPage(reply.body).control("notes")!;
      assert.equal(notes.invalid, false, "Notes is not marked invalid");
      assert.deepEqual(notes.describedBy, [], "Notes describes no message");
      assert.deepEqual(notes.messages, [], "Notes shows no described error");
      assert.deepEqual(notes.inlineErrors, [], "Notes shows no inline error beside it");
      const read = formPage(reply.body);
      assert.ok(!read.inlineErrorFields.includes("notes"), "no correction block names Notes");
      assert.equal(read.inlineErrors("notes").length, 0, "no correction text sits beside Notes");
      // Every correction block the page shows belongs to a control it marks
      // invalid, so the parent-conflict reason stayed in the summary alone on
      // this form and on every other form the renderer emits.
      const marked = read.controls.filter((control) => control.invalid).map((control) => control.name);
      assert.deepEqual(
        [...read.inlineErrorFields].sort(),
        [...new Set(marked)].sort(),
        "each correction block names a control the page marks invalid",
      );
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
      { kind: "record_field", family: "task", field: "title", reason: "required" },
    ).withEnctype("multipart/form-data").withPresentation({
      groups: [{ legend: "Task details", fields: ["title", "notes"] }],
      submitLabel: "Save task",
    });
    const read = readForm(renderFormError(error));
    // One alert lists all three problems, in the words the reader sees.
    assert.deepEqual(read.alertItems, [
      "Title is required",
      "Title is required",
      "The submitted task id does not match this URL",
    ]);
    const title = read.control("title")!;
    // The control names both of its own messages, each reachable and distinct.
    assert.deepEqual(title.describedBy, ["field-title-error", "field-title-error-2"]);
    assert.deepEqual(title.messages, ["Title is required", "Title is required"]);
    // Each description id names exactly one element, so the message compared
    // is the one the control's own association resolves to.
    for (const errorId of ["field-title-error", "field-title-error-2"]) {
      assert.equal(read.page.having("id", errorId).length, 1, `${errorId} names one element`);
      assert.equal(read.messageWithId(errorId), "Title is required", errorId);
    }
    // The form states its own method, action, encoding and principal wording.
    assert.equal(read.method, "post");
    assert.equal(read.action, "/tasks/task-1/edit");
    assert.equal(read.enctype, "multipart/form-data");
    assert.equal(read.submitLabel, "Save task");
    assert.equal(read.value("id"), "task-1");
    // The plain renderer without presentation metadata is unchanged.
    const plain = renderForm({ action: "/x", fields, values: {} });
    assert.match(plain, /<button type="submit">Save<\/button>/);
    assert.doesNotMatch(plain, /<fieldset>/);
  });

  it("escapes each control id once and renders a repeated control at its first group", () => {
    // A field name carrying markup characters is emitted escaped exactly once in
    // every attribute, so the browser reads the literal name and a parser that
    // unescapes once finds the id it was told to expect.
    const fields = [
      { name: `odd"<name`, label: "Odd", required: true },
      { name: "second", label: "Second" },
    ];
    const page = renderForm({
      action: "/x",
      fields,
      values: { [`odd"<name`]: "v" },
      errors: [{ field: `odd"<name`, message: `odd"<name must be nonblank` }],
      summary: `odd"<name must be nonblank`,
      presentation: {
        // The second group names the first group's own control: it is rendered
        // once, at its first occurrence, so no id is emitted twice.
        groups: [
          { legend: "First", fields: [`odd"<name`, "second"] },
          { legend: "Again", fields: ["second", `odd"<name`] },
        ],
        submitLabel: "Save",
      },
    });
    const read = readForm(page);
    const escapedId = escapeHtml(`field-odd"<name`);
    // The control is read back under the literal name it was told to expect,
    // marked once and pointed at its one message.
    assert.deepEqual(read.legends, ["First"], "the second group repeats nothing and is left out");
    assert.deepEqual(read.controls.map((control) => control.name), [`odd"<name`, "second"]);
    const odd = read.control(`odd"<name`)!;
    assert.equal(odd.id, `field-odd"<name`, "the id reads back literal");
    assert.equal(odd.invalid, true);
    assert.deepEqual(odd.describedBy, [`field-${`odd"<name`}-error`]);
    assert.deepEqual(odd.messages, ["Odd must be nonblank"], "the message reads through its own description");
    assert.equal((page.match(/aria-invalid="true"/g) ?? []).length, 1, "one control is marked");
    assert.ok(page.includes(`id="${escapedId}-error"`), "the message id is escaped exactly once");
    assert.ok(!page.includes("&amp;quot;"), "no id is escaped twice");
    for (const name of [`field-${`odd"<name`}`, "field-second"]) {
      assert.equal((page.match(new RegExp(`id="${escapeHtml(name)}"`, "g")) ?? []).length, 1, `${name} once`);
    }
  });

  it("recognises only the validator's complete messages and matches an enum's offered values", () => {
    const fields = [
      { name: "name", label: "Name", required: true },
      { name: "title", label: "Title", required: true },
      { name: "dueDate", label: "Due date", type: "date" as const, optional: true },
      {
        name: "status",
        label: "Status",
        type: "select" as const,
        enumOptions: true,
        options: [
          { value: "open", label: "open" },
          { value: "in_progress", label: "in_progress" },
          { value: "waiting", label: "waiting" },
          { value: "done", label: "done" },
        ],
      },
    ];
    const translate = (
      message: string,
      field?: string,
      diagnostic?: import("../src/model.ts").ValidationDiagnostic,
    ): string => {
      const error = new FormError(
        message,
        { name: "", dueDate: "x", title: "", status: "active" },
        field === undefined ? [] : [{ field, message }],
        fields,
        "/x",
        diagnostic,
      ).withPresentation({ submitLabel: "Save" });
      const page = renderFormError(error);
      const block = /<div role="alert">([\s\S]*?)<\/div>/.exec(page.body!)![1];
      return unescapeHtml(block.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
    };
    // The complete validator messages become the user's instructions.
    const required = (family: "task" | "client", field: string) =>
      ({ kind: "record_field", family, field, reason: "required" }) as const;
    const date = (family: "task", field: string) =>
      ({ kind: "record_field", family, field, reason: "invalid_date" }) as const;
    const choice = (family: "task", field: string, allowed: readonly string[]) =>
      ({ kind: "record_field", family, field, reason: "invalid_choice", allowed }) as const;
    assert.equal(
      translate("task.title must be nonblank", "title", required("task", "title")),
      "Title is required",
    );
    assert.equal(
      translate("name must be nonblank", "name", required("client", "name")),
      "Name is required",
    );
    assert.equal(
      translate("task.dueDate must be a YYYY-MM-DD date", "dueDate", date("task", "dueDate")),
      "Enter a valid date for due date",
    );
    assert.equal(
      translate("task.dueDate must be a real calendar date", "dueDate", date("task", "dueDate")),
      "Enter a valid date for due date",
    );
    // An enum refusal is an instruction only when it lists this select's own
    // offered values; a value from another enum keeps the label substitution
    // and its own quoted detail, never a `Choose a valid` instruction.
    const statusVocabulary = ["open", "in_progress", "waiting", "done"];
    assert.equal(
      translate(
        "task.status must be one of open, in_progress, waiting, done",
        "status",
        choice("task", "status", statusVocabulary),
      ),
      "Choose a valid status",
    );
    const foreign = translate(
      "task.status must be one of planned, active",
      "status",
      choice("task", "status", ["planned", "active"]),
    );
    assert.doesNotMatch(foreign, /Choose a valid/, "an unoffered enum list is not an instruction");
    assert.match(foreign, /Status must be one of planned, active/);
    // A message that only resembles the shape, or that quotes submitted text,
    // keeps the quote-aware substitution instead of becoming an instruction.
    assert.doesNotMatch(
      translate("task.title must be nonblank because it is empty", "title"),
      /is required/,
    );
    // A plain form with no presentation metadata suppresses its summary sentence
    // on the same test: the listed status error carries the raw message, so the
    // alert reads one instruction and never repeats it as a raw sentence.
    const plainStatus = new FormError(
      "task.status must be one of open, in_progress, waiting, done",
      { status: "paused" },
      [{ field: "status", message: "task.status must be one of open, in_progress, waiting, done" }],
      fields,
      "/tasks/task-1/move",
      choice("task", "status", statusVocabulary),
    );
    const plainPage = renderFormError(plainStatus);
    assert.match(plainPage.body!, /<div role="alert"><ul><li>Choose a valid status<\/li><\/ul><\/div>/);
    assert.doesNotMatch(plainPage.body!, /must be one of open/);
    assert.match(plainPage.body!, /<button type="submit">Try again<\/button>/);
    assert.doesNotMatch(plainPage.body!, /<fieldset>/);
    // The date wording is a record form's instruction only. A form rendered
    // without presentation metadata keeps the validator's date reason, so a
    // transcript import refusal reads exactly as it always has.
    const plainDate = new FormError(
      "date must be a real calendar date",
      { date: "2026-02-30" },
      [{ field: "date", message: "date must be a real calendar date" }],
      [{ name: "date", label: "Date", type: "date" as const, required: true }],
      "/meetings/m-1/transcripts/import",
      { kind: "record_field", family: "meeting", field: "date", reason: "invalid_date" },
    );
    const plainDatePage = renderFormError(plainDate);
    assert.match(plainDatePage.body!, /real calendar date/);
    assert.doesNotMatch(plainDatePage.body!, /Enter a valid date for date/);
    assert.equal(
      translate("task.title must be one of \"a b\"", "title"),
      'Title must be one of "a b"',
    );
  });
});
