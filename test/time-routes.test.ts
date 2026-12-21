/**
 * Guarded time form actions and route matching: exact path matching, the
 * optional renderer callbacks, the form adapters and the store transitions they
 * guard.
 *
 * The tests use real on-disk stores in temporary directories, a shared mutable
 * clock, and presentation callbacks supplied by each test. Route results are
 * exercised through the same `Render` results the HTTP shell sends, and the
 * store is inspected through its own snapshot.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { FormError, redirect, renderFormError } from "../src/html.ts";
import { MissingRecordError, ValidationError } from "../src/model.ts";
import { selectInvoicePreview } from "../src/invoice-memo.ts";
import { openStore, type Store } from "../src/store.ts";
import { matchTimePath, previewDigest, timeRoutes, type TimeRouteOptions } from "../src/time-routes.ts";
import { NEW_ENTRY_FIELDS, localDayOf, localTimeOf, readEntryEditForm, readNewEntryForm } from "../src/time-forms.ts";
import type { RouteResult } from "../src/server.ts";
import type { FieldSpec } from "../src/html.ts";
import { readForm } from "./form-page.ts";

const roots: string[] = [];
const opened: Store[] = [];
after(async () => {
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-routes-"));
  roots.push(dir);
  return dir;
}

/** One workspace: a priced engagement and a project under it, prefix DEMO. */
async function seeded(clock?: { readonly now: () => Date }): Promise<Store> {
  const store = await openStore(tempDir(), clock === undefined ? {} : { now: clock.now });
  opened.push(store);
  await store.createClient({ name: "North" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Retainer",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.createProject({ engagementId: "engagement-1", name: "Workshop" });
  void clock;
  return store;
}

/** A shared mutable clock: each read is the value the test set last. */
function mutableClock(start: string): { now: () => Date; set: (instant: string) => void } {
  let current = new Date(start);
  return {
    now: () => new Date(current),
    set: (instant: string) => {
      current = new Date(instant);
    },
  };
}

/** The redirect target of one result, or null when it is not a redirect. */
function locationOf(result: RouteResult): string | null {
  return "location" in result ? result.location : null;
}

/** A page result with its `html` state marker, or an empty string. */
function pageHtml(result: RouteResult): string {
  return "html" in result ? result.html : "";
}

/** One form submission as the decoded browser form. */
function form(fields: Record<string, string>): Readonly<Record<string, string>> {
  return fields;
}

/** Call the matched POST route for one path and return its result. */
async function post(
  store: Store,
  options: TimeRouteOptions,
  path: string,
  fields: Record<string, string>,
): Promise<RouteResult> {
  const table = timeRoutes(store, options);
  const matched = table.match(path);
  assert.notEqual(matched, null, `expected ${path} to match`);
  const route = table.route(matched!, "POST");
  assert.notEqual(route, undefined, `expected a POST route on ${path}`);
  return route!.render({
    method: "POST",
    path,
    origin: "http://127.0.0.1:3000",
    form: form(fields),
    file: null,
  });
}

/** Read one committed entry through the store snapshot. */
function storedEntry(store: Store, id: string) {
  return (store.snapshot().timeEntries ?? []).find((entry) => entry.id === id);
}

describe("matchTimePath and the time route table", () => {
  it("D1 route: matches the fixed destinations and the canonical entry pattern", () => {
    assert.deepEqual(matchTimePath("/time"), { pattern: "/time" });
    assert.deepEqual(matchTimePath("/new/time-entry"), { pattern: "/new/time-entry" });
    assert.deepEqual(matchTimePath("/time/invoice-memo"), { pattern: "/time/invoice-memo" });
    assert.deepEqual(matchTimePath("/time/time-1"), { pattern: "/time/time-N", id: "time-1" });
    assert.deepEqual(matchTimePath("/time/time-12?x=1"), { pattern: "/time/time-N", id: "time-12" });
    assert.deepEqual(matchTimePath("/time/settings"), { pattern: "/time/settings" });
    assert.deepEqual(matchTimePath("/time/timer/start"), { pattern: "/time/timer/start" });
    assert.deepEqual(matchTimePath("/time/timer/stop"), { pattern: "/time/timer/stop" });
    assert.deepEqual(matchTimePath("/time/time-7/clear-invoice"), {
      pattern: "/time/time-N/clear-invoice",
      id: "time-7",
    });
    assert.deepEqual(matchTimePath("/time/invoice-memo/preview"), {
      pattern: "/time/invoice-memo/preview",
    });
    assert.deepEqual(matchTimePath("/time/invoice-memo/mark"), { pattern: "/time/invoice-memo/mark" });
  });

  it("D1 route: refuses malformed segments, leading zeros, zero and unsafe suffixes", () => {
    for (const path of [
      "/time/time-0",
      "/time/time-01",
      "/time/time-1a",
      "/time/time-+1",
      "/time/time-1.0",
      "/time/time-99999999999999999999",
      "/time/time-1/",
      "/time/time-1/edit",
      "/urn:time-1",
      "/time/",
      "/time/time-",
      "/time/nope",
      "/time/time-0/clear-invoice",
      "/time/time-01/clear-invoice",
    ]) {
      assert.equal(matchTimePath(path), null, path);
    }
  });

  it("D1 route: refuses an unsafe redirect destination and keeps the allowlist closed", () => {
    assert.equal(redirect("/time").location, "/time");
    assert.equal(redirect("/new/time-entry").location, "/new/time-entry");
    assert.equal(redirect("/time/time-1").location, "/time/time-1");
    assert.equal(redirect("/time/invoice-memo").location, "/time/invoice-memo");
    for (const target of [
      "/elsewhere",
      "//evil.example/time",
      "/\\evil.example",
      "/time/time-0",
      "/time/time-01",
      "/time/time-99999999999999999999",
      "/time/../../etc/passwd",
      " time",
      "/time%2Ftime-1",
      "/time/time-1/edit",
      "/time/time-1/clear-invoice",
    ]) {
      assert.throws(() => redirect(target), target);
    }
  });

  it("D1 route: leaves an absent renderer unregistered and an unsupported method undefined", async () => {
    const store = await seeded();
    const table = timeRoutes(store, {});
    const time = table.route({ pattern: "/time" }, "GET");
    assert.equal(time, undefined);
    assert.equal(table.route({ pattern: "/new/time-entry" }, "GET"), undefined);
    assert.equal(table.route({ pattern: "/time/invoice-memo" }, "GET"), undefined);
    assert.equal(table.route({ pattern: "/time/time-N", id: "time-1" }, "GET"), undefined);
    assert.equal(table.route({ pattern: "/time/settings" }, "GET"), undefined);
    assert.equal(table.route({ pattern: "/time/timer/start" }, "GET"), undefined);
    assert.equal(table.route({ pattern: "/time/invoice-memo/preview" }, "POST"), undefined);
    assert.equal(table.route({ pattern: "/time", id: undefined }, "POST"), undefined);
    assert.equal(table.route({ pattern: "/time/time-N" }, "POST"), undefined);

    // The supplied renderers are called with the snapshot, the clock and the
    // matched id, and lookup itself reads and writes nothing.
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const seen: string[] = [];
    const withPages = timeRoutes(store, {
      now: clock.now,
      time: (context) => {
        seen.push(`time:${context.snapshot.clients.length}`);
        return { html: "time" } as never;
      },
      entry: (context) => {
        seen.push(`entry:${context.id ?? ""}`);
        return { html: "entry" } as never;
      },
    });
    const before = JSON.stringify(store.snapshot());
    const page = await withPages.route({ pattern: "/time" }, "GET")!.render({
      method: "GET",
      path: "/time",
      origin: "http://127.0.0.1:3000",
      form: {},
      file: null,
    });
    assert.equal(pageHtml(page), "time");
    await withPages.route({ pattern: "/time/time-N", id: "time-4" }, "GET")!.render({
      method: "GET",
      path: "/time/time-4",
      origin: "http://127.0.0.1:3000",
      form: {},
      file: null,
    });
    assert.deepEqual(seen, ["time:1", "entry:time-4"]);
    assert.equal(JSON.stringify(store.snapshot()), before);
  });
});

describe("D1 manual entry creation", () => {
  it("D1: commits time-1 as a confirmed manual entry and redirects to /time", async () => {
    const store = await seeded();
    const clock = mutableClock("2026-12-18T12:00:00.000Z");
    const result = await post(store, { now: clock.now }, "/new/time-entry", {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "50",
      kind: "prep",
      description: "Prepare agenda",
      action: "confirm",
    });
    assert.equal(locationOf(result), "/time");
    const entry = storedEntry(store, "time-1");
    assert.notEqual(entry, undefined);
    assert.equal(entry!.source, "manual");
    assert.equal(entry!.state, "confirmed");
    assert.equal(entry!.minutes, 50);
    assert.equal(entry!.description, "Prepare agenda");
    assert.equal(entry!.projectId, "project-1");
  });

describe("manual-entry correction choices", () => {
  /** North owning Build with Launch and Review, listed before South. */
  async function hier(): Promise<Store> {
    const store = await openStore(tempDir());
    opened.push(store);
    await store.createClient({ name: "North" });
    await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 300, roundingRule: "quarter_hour" });
    await store.createProject({ engagementId: "engagement-1", name: "Launch" });
    await store.createProject({ engagementId: "engagement-1", name: "Review" });
    await store.createClient({ name: "South" });
    await store.createEngagement({ clientId: "client-2", name: "Support", hourlyRate: 200, roundingRule: "half_hour" });
    await store.createProject({ engagementId: "engagement-2", name: "Pilot" });
    await store.createProject({ engagementId: "engagement-2", name: "Review" });
    return store;
  }

  /** The FormError a refused POST /new/time-entry throws. */
  async function refusal(store: Store, fields: Record<string, string>): Promise<FormError> {
    let error: FormError | undefined;
    await assert.rejects(
      () => post(store, {}, "/new/time-entry", fields),
      (thrown: unknown) => {
        assert.ok(thrown instanceof FormError);
        error = thrown;
        return true;
      },
    );
    return error!;
  }

  it("D1: offers the visible placement choices on a parser refusal and keeps the hidden action", async () => {
    const store = await hier();
    const before = JSON.stringify(store.snapshot());
    const error = await refusal(store, {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "0",
      kind: "prep",
      type: "billable",
      description: "Planning",
      rate: "80",
      action: "confirm",
    });
    assert.equal(error.action, "/new/time-entry");
    const form = readForm(renderFormError(error));
    assert.equal(form.action, "/new/time-entry", "the shared form posts at the manual-entry destination");

    const project = form.control("projectId")!;
    assert.equal(project.value, "project-1");
    assert.deepEqual(
      project.choices.map((choice) => [choice.value, choice.label, choice.selected]),
      [
        ["", "Choose a project", false],
        ["project-1", "Launch", true],
        ["project-2", "Review (Project #2)", false],
        ["project-3", "Pilot", false],
        ["project-4", "Review (Project #4)", false],
      ],
    );
    assert.deepEqual(
      form.control("clientId")!.choices.map((choice) => [choice.value, choice.label]),
      [["", "Choose a client"], ["client-1", "North"], ["client-2", "South"]],
    );
    assert.deepEqual(
      form.control("engagementId")!.choices.map((choice) => [choice.value, choice.label]),
      [["", "Choose an engagement"], ["engagement-1", "Build"], ["engagement-2", "Support"]],
    );
    assert.equal(form.value("minutes"), "0");
    assert.equal(form.value("kind"), "prep");
    assert.equal(form.value("type"), "billable");
    assert.equal(form.value("description"), "Planning");
    assert.equal(form.value("rate"), "80");
    assert.equal(form.control("action")!.hidden, true);
    assert.equal(form.value("action"), "confirm");
    const minutes = form.control("minutes")!;
    assert.equal(minutes.invalid, true);
    assert.match(minutes.inlineErrors.join(" "), /whole number of at least 1/);
    assert.equal(JSON.stringify(store.snapshot()), before, "the parser refusal changes nothing");
  });

  it("D1: associates a store validation refusal with the submitted field and keeps the placement choices", async () => {
    const store = await seeded();
    const before = JSON.stringify(store.snapshot());
    const error = await refusal(store, {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "",
      action: "confirm",
    });
    assert.equal(error.message, "time entry.description must be nonblank on a confirmed entry");
    assert.equal(error.action, "/new/time-entry");
    assert.deepEqual(error.values, {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "",
      action: "confirm",
    });
    assert.deepEqual(error.fieldErrors, [
      {
        field: "description",
        message: "time entry.description must be nonblank on a confirmed entry",
        value: "",
      },
    ]);
    // The manual placement choices stay installed and the literal definitions stay intact.
    assert.deepEqual(
      error.fields.find((field) => field.name === "projectId")!.options!.map((choice) => [choice.value, choice.label]),
      [["", "Choose a project"], ["project-1", "Workshop"]],
    );
    assert.deepEqual(
      error.fields.map((field) => field.name),
      ["clientId", "engagementId", "projectId", "date", "minutes", "kind", "description", "type", "rate", "action"],
    );
    assert.equal(JSON.stringify(store.snapshot()), before, "reading the refusal writes nothing");
  });

  it("offers the same choices on a store validation and a missing selector refusal", async () => {
    const store = await hier();
    const base = {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "",
      action: "confirm",
    };
    const validation = readForm(renderFormError(await refusal(store, base)));
    assert.equal(validation.action, "/new/time-entry");
    assert.deepEqual(
      validation.control("projectId")!.choices.map((choice) => [choice.value, choice.label]),
      [
        ["", "Choose a project"],
        ["project-1", "Launch"],
        ["project-2", "Review (Project #2)"],
        ["project-3", "Pilot"],
        ["project-4", "Review (Project #4)"],
      ],
    );
    assert.equal(validation.value("projectId"), "project-1");
    assert.equal(validation.value("action"), "confirm");
    assert.equal(validation.control("action")!.hidden, true);

    const missing = readForm(renderFormError(await refusal(store, { ...base, projectId: "project-99" })));
    const project = missing.control("projectId")!;
    assert.equal(project.value, "project-99", "an unavailable id stays the submitted value");
    assert.equal(
      project.choices.some((choice) => choice.value === "project-99" && !choice.selected),
      false,
      "an unavailable id is not offered as an ordinary choice",
    );
    assert.ok(
      project.choices.some(
        (choice) => choice.value === "project-99" && choice.selected && choice.label.includes("not a valid choice"),
      ),
      "the generic renderer marks the unavailable submitted id",
    );
    assert.deepEqual(
      project.choices.filter((choice) => choice.value !== "project-99").map((choice) => choice.value),
      ["", "project-1", "project-2", "project-3", "project-4"],
    );
  });

  it("marks an archived selector unavailable, escapes labels and leaves the shared fields unchanged", async () => {
    const store = await hier();
    await store.createClient({ name: "R&D <Ops>" });
    await store.createEngagement({ clientId: "client-3", name: "August", hourlyRate: 100, roundingRule: "quarter_hour" });
    const hidden = await store.createProject({ engagementId: "engagement-3", name: "Hidden Pilot" });
    await store.setArchived("project", hidden.id, true);

    const base = {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "",
      action: "confirm",
    };
    const own = await refusal(store, base);
    const archived = readForm(renderFormError(await refusal(store, { ...base, projectId: hidden.id })));
    const project = archived.control("projectId")!;
    assert.equal(project.value, hidden.id);
    assert.equal(
      project.choices.some((choice) => choice.value === hidden.id && !choice.selected),
      false,
      "an archived project is neither offered nor named as an ordinary choice",
    );
    assert.equal(
      project.choices.some((choice) => choice.label.includes("Hidden Pilot")),
      false,
      "no hidden record name is disclosed",
    );
    assert.equal(
      archived.control("clientId")!.choices.some((choice) => choice.label === "R&D <Ops>"),
      true,
      "a visible label is shown decoded",
    );
    assert.equal(archived.outer.includes("R&amp;D &lt;Ops&gt;"), true, "the raw markup escapes the stored label");
    assert.equal(archived.outer.includes("R&D <Ops>"), false);

    // The shared literal field definitions keep their own metadata across refusals.
    const literal = JSON.stringify(NEW_ENTRY_FIELDS);
    await refusal(store, { ...base, projectId: "project-99" });
    assert.equal(own.fields.find((field) => field.name === "projectId")!.options!.length, 5);
    assert.equal(
      JSON.stringify(NEW_ENTRY_FIELDS),
      literal,
      "successive refusals leave NEW_ENTRY_FIELDS unchanged",
    );
    assert.equal(NEW_ENTRY_FIELDS.find((field) => field.name === "projectId")!.options, undefined);
    assert.equal(Object.isFrozen(NEW_ENTRY_FIELDS), true);
    assert.equal(NEW_ENTRY_FIELDS.length, 10);
    assert.deepEqual(Object.keys(NEW_ENTRY_FIELDS[0]), ["name", "label", "type", "optional"]);
  });

  it("leaves an unsupported field refusal untouched and restores no request data", async () => {
    const store = await hier();
    let error: FormError | undefined;
    await assert.rejects(
      () => post(store, {}, "/new/time-entry", { nickname: "Nope" }),
      (thrown: unknown) => {
        assert.ok(thrown instanceof FormError);
        error = thrown;
        return true;
      },
    );
    assert.match(error!.message, /unsupported field "nickname"/);
    assert.deepEqual(error!.values, {}, "no request value is restored for an unsupported control");
    assert.deepEqual(error!.fields, [], "the refusal with empty controls is untouched");
  });

  it("refuses an unresolved pending engagement before placement inference, even with a valid project", async () => {
    const store = await hier();
    const before = JSON.stringify(store.snapshot());
    const error = await refusal(store, {
      pendingEngagementId: "engagement-1",
      clientId: "client-1",
      projectId: "project-2",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      type: "billable",
      description: "Planning",
      rate: "80",
      action: "confirm",
    });
    assert.equal(error.action, "/new/time-entry");
    assert.equal(error.message, "Choose another engagement before saving this entry.");
    assert.equal(error.values.engagementId, "engagement-1", "the pending engagement id is restored as correction context");
    assert.equal(error.values.projectId, "project-2", "the independently submitted project is preserved");
    assert.equal(error.values.rate, "80", "the submitted rate is preserved");
    assert.deepEqual(error.fieldErrors, [], "no field error is invented by the parser refusal");
    assert.deepEqual(
      error.fields.map((field) => field.name),
      NEW_ENTRY_FIELDS.map((field) => field.name),
      "the refusal carries the shared manual-entry controls in order",
    );
    assert.equal(JSON.stringify(store.snapshot()), before, "the unresolved refusal writes nothing");

    const omitted = await refusal(store, {
      pendingEngagementId: "engagement-1",
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "Planning",
      action: "draft",
    });
    assert.equal(omitted.message, "Choose another engagement before saving this entry.");
    assert.equal(omitted.values.engagementId, "engagement-1");
    assert.equal(JSON.stringify(store.snapshot()), before, "an omitted engagement writes nothing either");
  });

  it("keeps the original parsing error when a pending engagement accompanies invalid minutes", async () => {
    const store = await hier();
    const before = JSON.stringify(store.snapshot());
    const error = await refusal(store, {
      pendingEngagementId: "engagement-1",
      clientId: "client-1",
      date: "2026-12-18",
      minutes: "0",
      kind: "prep",
      type: "billable",
      description: "Planning",
      rate: "100",
      action: "confirm",
    });
    assert.equal(error.message, "minutes must be a whole number of at least 1.");
    assert.equal(error.values.engagementId, "engagement-1");
    assert.equal(error.values.minutes, "0");
    assert.deepEqual(
      error.fieldErrors.map((entry) => [entry.field, entry.message]),
      [["minutes", "minutes must be a whole number of at least 1."]],
    );
    assert.equal(JSON.stringify(store.snapshot()), before);
  });

  it("refuses the correction-only control on every other action", async () => {
    const store = await hier();
    const before = JSON.stringify(store.snapshot());
    const startError = await (async () => {
      let error: FormError | undefined;
      await assert.rejects(
        () => post(store, {}, "/time/timer/start", { pendingEngagementId: "engagement-1", projectId: "project-1" }),
        (thrown: unknown) => {
          assert.ok(thrown instanceof FormError);
          error = thrown;
          return true;
        },
      );
      return error!;
    })();
    assert.match(startError.message, /unsupported field "pendingEngagementId"/);
    assert.deepEqual(startError.values, {});
    await assert.rejects(
      () => post(store, {}, "/new/time-entry", { pendingEngagementId: "engagement-1", projectId: "project-1" }),
      (thrown: unknown) => thrown instanceof FormError,
      "the same control is accepted on the manual-entry action alone",
    );
    assert.equal(JSON.stringify(store.snapshot()), before, "no other action accepts the correction context");
  });

  it("admits the correction context on the manual action alone and keeps it out of the store", async () => {
    const store = await hier();
    const before = JSON.stringify(store.snapshot());
    let startError: FormError | undefined;
    await assert.rejects(
      () => post(store, {}, "/time/timer/start", { correctionEngagementId: "engagement-1", projectId: "project-1" }),
      (thrown: unknown) => {
        assert.ok(thrown instanceof FormError);
        startError = thrown;
        return true;
      },
    );
    assert.match(startError!.message, /unsupported field "correctionEngagementId"/);
    let startInherited: FormError | undefined;
    await assert.rejects(
      () => post(store, {}, "/time/timer/start", { correctionInheritedRate: "100", projectId: "project-1" }),
      (thrown: unknown) => {
        assert.ok(thrown instanceof FormError);
        startInherited = thrown;
        return true;
      },
    );
    assert.match(startInherited!.message, /unsupported field "correctionInheritedRate"/);
    assert.equal(JSON.stringify(store.snapshot()), before, "no other action accepts the correction context");

    const result = await post(store, {}, "/new/time-entry", {
      clientId: "client-1",
      engagementId: "engagement-1",
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      type: "billable",
      description: "Planning",
      rate: "100",
      correctionEngagementId: "engagement-1",
      correctionInheritedRate: "100",
      action: "confirm",
    });
    assert.equal(locationOf(result), "/time");
    const entry = storedEntry(store, "time-1")!;
    assert.equal(entry.engagementId, "engagement-1");
    assert.equal(entry.projectId, "project-1");
    assert.equal(entry.rate, 100, "an equal explicit rate stays the entry's own amount");
    assert.equal("correctionEngagementId" in (entry as unknown as Record<string, unknown>), false);
    assert.equal("correctionInheritedRate" in (entry as unknown as Record<string, unknown>), false);
  });

  it("refuses an empty engagement that still carries unresolved correction context", async () => {
    const store = await hier();
    const before = JSON.stringify(store.snapshot());
    // A visible previous engagement with a conflicting visible project.
    const conflicting = await refusal(store, {
      clientId: "client-1",
      engagementId: "",
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      type: "billable",
      description: "Planning",
      rate: "200",
      correctionEngagementId: "engagement-2",
      correctionInheritedRate: "200",
      action: "confirm",
    });
    assert.equal(conflicting.message, "Choose another engagement before saving this entry.");
    assert.equal(conflicting.values.engagementId, "engagement-2", "the previous engagement is restored for redisplay");
    assert.equal(conflicting.values.projectId, "project-1", "the independently submitted project is kept");
    assert.equal(JSON.stringify(store.snapshot()), before, "the unresolved refusal writes nothing");

    // An unavailable previous engagement with a placement remaining.
    await store.setArchived("engagement", "engagement-1", true);
    const archived = JSON.stringify(store.snapshot());
    const unavailable = await refusal(store, {
      clientId: "client-2",
      engagementId: "",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "Planning",
      correctionEngagementId: "engagement-1",
      correctionInheritedRate: "300",
      action: "draft",
    });
    assert.equal(unavailable.message, "Choose another engagement before saving this entry.");
    assert.equal(unavailable.values.engagementId, "engagement-1");
    assert.equal(unavailable.values.clientId, "client-2", "the submitted client is preserved");
    assert.equal(JSON.stringify(store.snapshot()), archived);

    // A fully cleared ordinary placement keeps its own empty-placement refusal.
    const cleared = await assert.rejects(
      () => post(store, {}, "/new/time-entry", {
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        description: "Planning",
        correctionEngagementId: "engagement-2",
        action: "confirm",
      }),
      (thrown: unknown) => thrown instanceof FormError,
    );
    void cleared;
    assert.equal((store.snapshot().timeEntries ?? []).length, 0);
  });

  it("omits rate for an explicit replacement when blank or equal by value and keeps distinct overrides", async () => {
    const store = await hier();
    const base = {
      clientId: "client-2",
      engagementId: "engagement-2",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      type: "billable",
      description: "Planning",
      correctionEngagementId: "engagement-1",
      action: "confirm",
    };
    // Blank copied amount inherits the replacement's current rate.
    const blank = await post(store, {}, "/new/time-entry", {
      ...base,
      rate: "",
      correctionInheritedRate: "300",
    });
    assert.equal(locationOf(blank), "/time");
    assert.equal(storedEntry(store, "time-1")!.rate, 200, "a blank rate inherits the replacement's rate");
    assert.equal(storedEntry(store, "time-1")!.roundingRule, "half_hour");

    // Numerically equal decimal spellings count as the inherited amount.
    const decimal = await post(store, {}, "/new/time-entry", {
      ...base,
      rate: "300.00",
      correctionInheritedRate: "300",
    });
    assert.equal(locationOf(decimal), "/time");
    assert.equal(storedEntry(store, "time-2")!.rate, 200, "an equivalent decimal copied amount is inherited");

    // Distinct overrides, including zero and 150, stay explicit.
    const zero = await post(store, {}, "/new/time-entry", { ...base, rate: "0", correctionInheritedRate: "300" });
    assert.equal(locationOf(zero), "/time");
    assert.equal(storedEntry(store, "time-3")!.rate, 0, "a zero override is preserved");
    const override = await post(store, {}, "/new/time-entry", {
      ...base,
      rate: "150",
      correctionInheritedRate: "300",
    });
    assert.equal(locationOf(override), "/time");
    assert.equal(storedEntry(store, "time-4")!.rate, 150, "a distinct override is preserved");

    // An invalid rate keeps the existing readable refusal.
    await assert.rejects(
      () => post(store, {}, "/new/time-entry", { ...base, rate: "1.234", correctionInheritedRate: "300" }),
      (thrown: unknown) =>
        thrown instanceof FormError && thrown.message === "rate must be a nonnegative dollar amount with at most two decimal places.",
    );
    assert.equal((store.snapshot().timeEntries ?? []).length, 4);
  });

  it("recognizes a scripted replacement's unchanged numeric inherited marker as omission", () => {
    const placement = {
      engagements: [
        { id: "engagement-1", clientId: "client-1", hourlyRate: 300, roundingRule: "quarter_hour" as const },
        { id: "engagement-2", clientId: "client-2", hourlyRate: 200, roundingRule: "half_hour" as const },
      ],
      projects: [],
    };
    const base = {
      clientId: "client-2",
      engagementId: "engagement-2",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "Planning",
      correctionEngagementId: "engagement-2",
      action: "confirm",
    };
    // The script synchronized the hidden identity to the chosen engagement and
    // kept the rate it copied from those visible terms: the store inherits.
    const inherited = readNewEntryForm({ ...base, rate: "200", correctionInheritedRate: "200" }, placement);
    assert.equal(inherited.input.rate, undefined, "the unchanged numeric marker omits rate");
    assert.equal(inherited.values.rate, "200");
    assert.equal(inherited.values.correctionEngagementId, "engagement-2");
    assert.equal(inherited.values.correctionInheritedRate, "200");
    const decimal = readNewEntryForm({ ...base, rate: "200.00", correctionInheritedRate: "200" }, placement);
    assert.equal(decimal.input.rate, undefined, "an equivalent decimal marker omits rate too");
    const blank = readNewEntryForm({ ...base, rate: "", correctionInheritedRate: "200" }, placement);
    assert.equal(blank.input.rate, undefined, "a blank rate still inherits");
    // Distinct overrides, zero included, stay explicit even after synchronization.
    assert.equal(readNewEntryForm({ ...base, rate: "0", correctionInheritedRate: "200" }, placement).input.rate, 0);
    assert.equal(readNewEntryForm({ ...base, rate: "150", correctionInheritedRate: "200" }, placement).input.rate, 150);
    assert.throws(
      () => readNewEntryForm({ ...base, rate: "1.234", correctionInheritedRate: "200" }, placement),
      (thrown: unknown) =>
        thrown instanceof FormError && thrown.message === "rate must be a nonnegative dollar amount with at most two decimal places.",
    );
    // Refresh after a field failure keeps the synchronized identity and marker.
    const refused = (() => {
      try {
        readNewEntryForm({ ...base, minutes: "0", rate: "150", correctionInheritedRate: "200" }, placement);
      } catch (thrown) {
        return thrown instanceof FormError ? thrown : undefined;
      }
      return undefined;
    })();
    assert.equal(refused?.values.correctionEngagementId, "engagement-2");
    assert.equal(refused?.values.rate, "150", "the override is kept after the field failure");
    assert.equal(refused?.values.correctionInheritedRate, "200", "the copied history stays the visible terms");
  });

  it("regenerates the replacement's copied rate context through a repeated validation failure", async () => {
    const store = await hier();
    const first = await refusal(store, {
      clientId: "client-2",
      engagementId: "engagement-2",
      date: "2026-12-18",
      minutes: "0",
      kind: "prep",
      type: "billable",
      description: "Planning",
      rate: "300",
      correctionEngagementId: "engagement-1",
      correctionInheritedRate: "300",
      action: "confirm",
    });
    assert.equal(first.message, "minutes must be a whole number of at least 1.");
    assert.equal(first.values.rate, "200", "the refused editor shows the replacement's copied amount");
    assert.equal(first.values.correctionEngagementId, "engagement-2", "the context follows the replacement");
    assert.equal(first.values.correctionInheritedRate, "200", "the copied amount is regenerated");

    const saved = await post(store, {}, "/new/time-entry", {
      ...first.values,
      minutes: "30",
      action: "confirm",
    });
    assert.equal(locationOf(saved), "/time");
    const entry = storedEntry(store, "time-1")!;
    assert.equal(entry.engagementId, "engagement-2");
    assert.equal(entry.rate, 200);
    assert.equal(entry.roundingRule, "half_hour");
  });

  it("saves an explicit replacement engagement with an explicit rate override and no copied context", async () => {
    const store = await hier();
    const result = await post(store, {}, "/new/time-entry", {
      pendingEngagementId: "engagement-1",
      clientId: "client-2",
      engagementId: "engagement-2",
      projectId: "project-3",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      type: "billable",
      description: "Planning",
      rate: "150",
      action: "draft",
    });
    assert.equal(locationOf(result), "/time");
    const entry = storedEntry(store, "time-1");
    assert.ok(entry !== undefined);
    assert.equal(entry!.state, "draft");
    assert.equal(entry!.clientId, "client-2");
    assert.equal(entry!.engagementId, "engagement-2");
    assert.equal(entry!.projectId, "project-3");
    assert.equal(entry!.rate, 150, "the explicitly supplied valid rate stays an entry override");
    assert.equal("pendingEngagementId" in (entry as unknown as Record<string, unknown>), false);
  });
});

  it("D1: selects draft for the draft action, inherits pricing and refuses bad numbers", async () => {
    const store = await seeded();
    const result = await post(store, {}, "/new/time-entry", {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "15",
      kind: "build",
      description: "Draft",
      action: "draft",
    });
    assert.equal(locationOf(result), "/time");
    const draft = storedEntry(store, "time-1");
    assert.equal(draft!.state, "draft");
    assert.equal(draft!.rate, 100);

    for (const minutes of ["0", "01", "-5", "50.5", "abc", "", "1e3", " 5"]) {
      await assert.rejects(
        () =>
          post(store, {}, "/new/time-entry", {
            projectId: "project-1",
            date: "2026-12-18",
            minutes,
            kind: "prep",
            description: "x",
            action: "confirm",
          }),
        (error: unknown) => error instanceof FormError,
        minutes,
      );
    }
    // Nothing was written by any refused submission.
    assert.equal((store.snapshot().timeEntries ?? []).length, 1);
  });

  it("D1: a rate override is honoured and a blank rate inherits the engagement rate", async () => {
    const store = await seeded();
    await post(store, {}, "/new/time-entry", {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "Zero rate",
      rate: "0",
      action: "confirm",
    });
    await post(store, {}, "/new/time-entry", {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "30",
      kind: "prep",
      description: "Blank rate",
      rate: "",
      action: "confirm",
    });
    assert.equal(storedEntry(store, "time-1")!.rate, 0);
    assert.equal(storedEntry(store, "time-2")!.rate, 100);
    await assert.rejects(
      () =>
        post(store, {}, "/new/time-entry", {
          projectId: "project-1",
          date: "2026-12-18",
          minutes: "30",
          kind: "prep",
          description: "Bad rate",
          rate: "1.234",
          action: "confirm",
        }),
      (error: unknown) => error instanceof FormError,
    );
  });

  it("D1: refuses unsupported fields and an unknown placement selector", async () => {
    const store = await seeded();
    await assert.rejects(
      () =>
        post(store, {}, "/new/time-entry", {
          projectId: "project-1",
          date: "2026-12-18",
          minutes: "30",
          kind: "prep",
          description: "x",
          action: "confirm",
          source: "timer",
        }),
      (error: unknown) => error instanceof FormError && /unsupported field/.test((error as Error).message),
    );
    await assert.rejects(
      () =>
        post(store, {}, "/new/time-entry", {
          projectId: "project-99",
          date: "2026-12-18",
          minutes: "30",
          kind: "prep",
          description: "x",
          action: "confirm",
        }),
      (error: unknown) => error instanceof FormError && /project-99/.test((error as Error).message),
    );
    await assert.rejects(
      () =>
        post(store, {}, "/new/time-entry", {
          projectId: "project-1",
          date: "2026-12-18",
          minutes: "30",
          kind: "prep",
          description: "x",
        }),
      (error: unknown) => error instanceof FormError,
    );
  });

  it("D1: a refused form keeps its action, submitted values and controls", async () => {
    const store = await seeded();
    const submitted = {
      projectId: "project-1",
      date: "2026-12-18",
      minutes: "0",
      kind: "prep",
      description: "Keep me",
      action: "confirm",
    };
    await assert.rejects(
      () => post(store, {}, "/new/time-entry", submitted),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal(error.action, "/new/time-entry");
        assert.equal(error.values.minutes, "0");
        assert.equal(error.values.description, "Keep me");
        assert.equal(error.values.action, "confirm");
        assert.ok(error.fields.some((field: FieldSpec) => field.name === "minutes"));
        return true;
      },
    );
  });
});

describe("D2 time settings", () => {
  it("D2: commits the three settings and refuses idle minutes of zero", async () => {
    const store = await seeded();
    const result = await post(store, {}, "/time/settings", {
      weekly_target_hours: "30",
      idle_prompt_minutes: "45",
      invoice_prefix: "DEMO",
    });
    assert.equal(locationOf(result), "/time");
    const settings = store.snapshot().settings!;
    assert.equal(settings.weekly_target_hours, 30);
    assert.equal(settings.idle_prompt_minutes, 45);
    assert.equal(settings.invoice_prefix, "DEMO");

    await assert.rejects(
      () =>
        post(store, {}, "/time/settings", {
          weekly_target_hours: "30",
          idle_prompt_minutes: "0",
          invoice_prefix: "DEMO",
        }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal(error.action, "/time/settings");
        assert.equal(error.values.weekly_target_hours, "30");
        assert.equal(error.values.idle_prompt_minutes, "0");
        assert.equal(error.values.invoice_prefix, "DEMO");
        assert.ok(error.fieldErrors.some((fieldError) => fieldError.field === "idle_prompt_minutes"));
        return true;
      },
    );
    assert.equal(store.snapshot().settings!.idle_prompt_minutes, 45);
  });

  it("D3: associates a store refusal on the invoice prefix with its submitted string", async () => {
    const store = await seeded();
    await post(store, {}, "/time/settings", { invoice_prefix: "DEMO" });
    const before = JSON.stringify(store.snapshot());
    const submitted = {
      weekly_target_hours: "30",
      idle_prompt_minutes: "45",
      invoice_prefix: "AC\nME",
    };
    await assert.rejects(
      () => post(store, {}, "/time/settings", submitted),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal(error.message, "invoice_prefix must be single-line text");
        assert.equal(error.action, "/time/settings");
        assert.deepEqual(error.values, submitted);
        assert.deepEqual(error.fieldErrors, [
          {
            field: "invoice_prefix",
            message: "invoice_prefix must be single-line text",
            value: "AC\nME",
          },
        ]);
        assert.deepEqual(
          error.fields.map((field: FieldSpec) => field.name),
          ["weekly_target_hours", "idle_prompt_minutes", "invoice_prefix"],
        );
        return true;
      },
    );
    assert.equal(JSON.stringify(store.snapshot()), before, "the refused settings save changes nothing");
    assert.equal(store.snapshot().settings!.invoice_prefix, "DEMO", "the stored prefix stays DEMO");
  });

  it("D2: refuses a fractional idle interval and a below-target weekly hours value", async () => {
    const store = await seeded();
    for (const idle of ["4.5", "45.0", "-1", "abc"]) {
      await assert.rejects(
        () =>
          post(store, {}, "/time/settings", {
            idle_prompt_minutes: idle,
            invoice_prefix: "DEMO",
          }),
        (error: unknown) => error instanceof FormError,
        idle,
      );
    }
    for (const hours of ["0", "0.5", "abc", "2e2"]) {
      await assert.rejects(
        () =>
          post(store, {}, "/time/settings", {
            weekly_target_hours: hours,
            invoice_prefix: "DEMO",
          }),
        (error: unknown) => error instanceof FormError,
        hours,
      );
    }
    // A partial edit keeps the committed values it did not name.
    await post(store, {}, "/time/settings", { invoice_prefix: "ACME" });
    assert.equal(store.snapshot().settings!.weekly_target_hours, 25);
    assert.equal(store.snapshot().settings!.invoice_prefix, "ACME");
  });
});

describe("D3 timer transitions", () => {
  it("D3: a stale stop reports the timer changed and leaves the 09:30 session running", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", {
      projectId: "project-1",
      kind: "prep",
      note: "First",
      startedAt: "",
    });
    const first = store.snapshot().runningTimer!;
    assert.equal(first.startedAt, "2026-12-18T09:00:00.000Z");

    clock.set("2026-12-18T09:30:00.000Z");
    await post(store, options, "/time/timer/start", {
      projectId: "project-1",
      kind: "prep",
      note: "Replacement",
      startedAt: "2026-12-18T09:00:00.000Z",
    });
    const replacement = store.snapshot().runningTimer!;
    assert.equal(replacement.startedAt, "2026-12-18T09:30:00.000Z");

    clock.set("2026-12-18T10:00:00.000Z");
    await assert.rejects(
      () =>
        post(store, options, "/time/timer/stop", {
          startedAt: "2026-12-18T09:00:00.000Z",
          description: "Stale stop",
        }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.match((error as Error).message, /timer changed/i);
        assert.equal(error.action, "/time/timer/stop");
        return true;
      },
    );
    const still = store.snapshot().runningTimer!;
    assert.equal(still.startedAt, "2026-12-18T09:30:00.000Z");
  });

  it("D3: pause, resume and stop require the identity the page showed", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const startedAt = store.snapshot().runningTimer!.startedAt;

    clock.set("2026-12-18T09:15:00.000Z");
    await post(store, options, "/time/timer/pause", { startedAt });
    assert.equal(store.snapshot().runningTimer!.pausedAt, "2026-12-18T09:15:00.000Z");

    clock.set("2026-12-18T09:20:00.000Z");
    await post(store, options, "/time/timer/resume", { startedAt });
    assert.equal(store.snapshot().runningTimer!.pausedAt, undefined);

    // A stale identity is refused by the queued check, not by the store state.
    await assert.rejects(
      () => post(store, options, "/time/timer/pause", { startedAt: "2026-12-18T08:00:00.000Z" }),
      (error: unknown) => error instanceof FormError && /timer changed/i.test((error as Error).message),
    );
    // A missing identity is refused before any transition is attempted.
    await assert.rejects(
      () => post(store, options, "/time/timer/stop", { description: "No identity" }),
      (error: unknown) => error instanceof FormError,
    );

    clock.set("2026-12-18T10:45:00.000Z");
    const result = await post(store, options, "/time/timer/stop", {
      startedAt,
      description: "Worked the plan",
    });
    assert.equal(locationOf(result), "/time/time-1", "the stop redirects to the committed entry's own page");
    assert.equal(store.snapshot().runningTimer, null);
    const entry = storedEntry(store, "time-1");
    assert.equal(entry!.source, "timer");
    assert.equal(entry!.description, "Worked the plan");
    assert.equal(entry!.minutes, 100);
  });

  it("D1: an already-paused session keeps the submitted identity when the pause is refused", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    assert.equal(startedAt, "2026-12-18T09:00:00.000Z");

    clock.set("2026-12-18T09:10:00.000Z");
    await post(store, options, "/time/timer/pause", { startedAt });

    clock.set("2026-12-18T09:15:00.000Z");
    await assert.rejects(
      () => post(store, options, "/time/timer/pause", { startedAt }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal((error as Error).message, "The running timer is already paused");
        assert.equal(error.action, "/time/timer/pause");
        assert.deepEqual(error.values, { startedAt: "2026-12-18T09:00:00.000Z" });
        assert.deepEqual(error.fields.map((field: FieldSpec) => field.name), ["startedAt"]);
        assert.equal(error.fields[0]!.hidden, true);
        assert.deepEqual(error.fieldErrors, [], "a summary-only session refusal carries no field association");
        return true;
      },
    );
    assert.equal(store.snapshot().runningTimer!.pausedAt, "2026-12-18T09:10:00.000Z");

    // The saved retry succeeds once the same session resumes at 09:20.
    clock.set("2026-12-18T09:20:00.000Z");
    await post(store, options, "/time/timer/resume", { startedAt });
    clock.set("2026-12-18T09:25:00.000Z");
    const retried = await post(store, options, "/time/timer/pause", { startedAt });
    assert.equal(locationOf(retried), "/time");
    assert.equal(store.snapshot().runningTimer!.pausedAt, "2026-12-18T09:25:00.000Z");
  });

  it("D2: an active session keeps the submitted identity when the resume is refused", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const startedAt = store.snapshot().runningTimer!.startedAt;

    clock.set("2026-12-18T09:05:00.000Z");
    await assert.rejects(
      () => post(store, options, "/time/timer/resume", { startedAt }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal((error as Error).message, "The running timer is not paused");
        assert.equal(error.action, "/time/timer/resume");
        assert.deepEqual(error.values, { startedAt: "2026-12-18T09:00:00.000Z" });
        assert.deepEqual(error.fields.map((field: FieldSpec) => field.name), ["startedAt"]);
        assert.equal(error.fields[0]!.hidden, true);
        return true;
      },
    );
    assert.equal(store.snapshot().runningTimer!.pausedAt, undefined);

    // The saved retry succeeds once the same session pauses at 09:10.
    clock.set("2026-12-18T09:10:00.000Z");
    await post(store, options, "/time/timer/pause", { startedAt });
    clock.set("2026-12-18T09:15:00.000Z");
    const retried = await post(store, options, "/time/timer/resume", { startedAt });
    assert.equal(locationOf(retried), "/time");
    const resumed = store.snapshot().runningTimer!;
    assert.equal(resumed.pausedAt, undefined);
    assert.equal(resumed.pausedMs, 300000);
  });

  it("D3: a replaced session keeps the submitted identity when the pause is refused", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const previous = store.snapshot().runningTimer!.startedAt;
    assert.equal(previous, "2026-12-18T09:00:00.000Z");

    clock.set("2026-12-18T09:30:00.000Z");
    await post(store, options, "/time/timer/start", {
      projectId: "project-1",
      kind: "prep",
      note: "Replacement",
      startedAt: previous,
    });
    const replacement = store.snapshot().runningTimer!;
    assert.equal(replacement.startedAt, "2026-12-18T09:30:00.000Z");
    const history = JSON.stringify(replacement.pauses);

    clock.set("2026-12-18T09:35:00.000Z");
    await assert.rejects(
      () => post(store, options, "/time/timer/pause", { startedAt: previous }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal((error as Error).message, "The timer changed. Refresh the page and try again.");
        assert.equal(error.action, "/time/timer/pause");
        assert.deepEqual(error.values, { startedAt: "2026-12-18T09:00:00.000Z" });
        assert.deepEqual(error.fields.map((field: FieldSpec) => field.name), ["startedAt"]);
        assert.equal(error.fields[0]!.hidden, true);
        return true;
      },
    );
    const still = store.snapshot().runningTimer!;
    assert.equal(still.startedAt, "2026-12-18T09:30:00.000Z");
    assert.equal(JSON.stringify(still.pauses), history);
  });

  it("D3: the stop destination follows the injected stopped-draft choice", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = {
      now: clock.now,
      stoppedDraft: (entry: { readonly id: string }, over12Hours: boolean) =>
        over12Hours ? ("entry" as const) : ("time" as const),
    };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    clock.set("2026-12-18T10:00:00.000Z");
    const result = await post(store, options, "/time/timer/stop", { startedAt });
    assert.equal(locationOf(result), "/time");

    // Over twelve hours: the choice names the committed entry's own editor.
    clock.set("2026-12-19T09:00:00.000Z");
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const second = store.snapshot().runningTimer!.startedAt;
    clock.set("2026-12-19T22:00:00.000Z");
    const over = await post(store, options, "/time/timer/stop", { startedAt: second });
    assert.equal(locationOf(over), "/time/time-2");
  });

  it("D3: an explicit empty expectation allows a start with no session", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    await assert.rejects(
      () => post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" }),
      (error: unknown) => error instanceof FormError && /timer changed/i.test((error as Error).message),
    );
    // The omitted expectation of a non-browser caller still replaces the session.
    await store.startTimer({ projectId: "project-1" });
    assert.equal(store.snapshot().runningTimer!.startedAt, "2026-12-18T09:00:00.000Z");
  });
});

describe("partial edits and corrected ends", () => {
  it("gives a refused partial edit the visible entry's own destination on the shared correction form", async () => {
    const store = await seeded();
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Original one",
      state: "draft",
    });
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Original two",
      state: "draft",
    });
    const before = JSON.stringify(store.snapshot());
    let refusal: FormError | undefined;
    await assert.rejects(
      () => post(store, {}, "/time/time-2", { minutes: "0", description: "Kept" }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        refusal = error;
        return true;
      },
    );
    // The refused form offers the saved entry it belongs to, never the pattern.
    assert.equal(refusal!.action, "/time/time-2");

    const corrected = readForm(renderFormError(refusal!));
    assert.equal(corrected.action, "/time/time-2");
    assert.deepEqual(
      corrected.controls.map((control) => control.name).sort(),
      ["description", "id", "minutes"],
      "only the supplied controls and the entry's own identity are shown",
    );
    assert.equal(corrected.control("id")!.hidden, true);
    assert.equal(corrected.control("id")!.value, "time-2", "the identity comes from the visible entry");
    assert.equal(corrected.value("minutes"), "0");
    assert.equal(corrected.value("description"), "Kept");
    assert.match(
      corrected.inlineErrors("minutes").join(" "),
      /whole number of at least 1/,
      "the whole-number refusal sits beside Minutes",
    );
    assert.equal(JSON.stringify(store.snapshot()), before, "the refused edit changes nothing");
  });

  it("gives every parsing refusal the entry's own destination and leaves the store untouched", async () => {
    const store = await seeded();
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Original",
      state: "draft",
    });
    const before = JSON.stringify(store.snapshot());
    const cases: readonly { readonly what: string; readonly fields: Record<string, string> }[] = [
      { what: "an invalid rate", fields: { rate: "-1" } },
      { what: "an invalid enum", fields: { kind: "nap" } },
      { what: "an end date without a time", fields: { endDate: "2026-12-18" } },
      { what: "a malformed end time", fields: { endTime: "9:30" } },
      { what: "an unsupported field", fields: { nickname: "Nope" } },
      { what: "an empty edit", fields: {} },
    ];
    for (const { what, fields } of cases) {
      await assert.rejects(
        () => post(store, {}, "/time/time-1", fields),
        (error: unknown) => {
          assert.ok(error instanceof FormError, what);
          assert.equal(error.action, "/time/time-1", `${what} carries the concrete destination`);
          return true;
        },
      );
    }
    // The allowlist still refuses an unsupported control before reading it.
    await assert.rejects(
      () => post(store, {}, "/time/time-1", { nickname: "Nope" }),
      (error: unknown) =>
        error instanceof FormError &&
        /unsupported field "nickname"/.test(error.message) &&
        Object.keys(error.values).length === 0,
    );
    assert.equal(JSON.stringify(store.snapshot()), before, "every refusal changes nothing");
  });

  it("keeps an omitted rate and distinguishes an explicitly blank rate", async () => {
    const store = await seeded();
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Original",
      state: "draft",
    });
    const omitted = await post(store, {}, "/time/time-1", { minutes: "45" });
    assert.equal(locationOf(omitted), "/time");
    assert.equal(storedEntry(store, "time-1")!.rate, 100, "an omitted rate keeps the stored one");
    const blank = await post(store, {}, "/time/time-1", { rate: "" });
    assert.equal(locationOf(blank), "/time");
    assert.equal(storedEntry(store, "time-1")!.rate, null, "an explicitly blank rate clears it");
  });

  it("preserves an omitted field and applies a partial date, minutes and kind edit", async () => {
    const store = await seeded();
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Original",
      state: "draft",
    });
    const result = await post(store, {}, "/time/time-1", { kind: "build", minutes: "45" });
    assert.equal(locationOf(result), "/time");
    const entry = storedEntry(store, "time-1")!;
    assert.equal(entry.kind, "build");
    assert.equal(entry.minutes, 45);
    assert.equal(entry.date, "2026-12-18");
    assert.equal(entry.description, "Original");
    assert.equal(entry.rate, 100);
  });

  it("D2: associates a store refusal on an edited entry date with the submitted date", async () => {
    const store = await seeded();
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Original",
      state: "confirmed",
    });
    const before = JSON.stringify(store.snapshot());
    const submitted = { date: "2026-02-30", description: "Keep this" };
    await assert.rejects(
      () => post(store, {}, "/time/time-1", submitted),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal(error.message, "time entry edit.date must be a real calendar date");
        assert.equal(error.action, "/time/time-1");
        assert.deepEqual(error.values, submitted);
        assert.deepEqual(error.fieldErrors, [
          {
            field: "date",
            message: "time entry edit.date must be a real calendar date",
            value: "2026-02-30",
          },
        ]);
        assert.deepEqual(
          error.fields.map((field: FieldSpec) => field.name).sort(),
          ["date", "description", "id"],
          "only the supplied controls and the entry's own identity are shown",
        );
        assert.equal(error.fields.find((field: FieldSpec) => field.name === "id")!.value, "time-1");
        return true;
      },
    );
    assert.equal(JSON.stringify(store.snapshot()), before, "the refused edit leaves the stored entry unchanged");
    assert.equal(storedEntry(store, "time-1")!.date, "2026-12-18");
  });

  it("keeps supplied values and identity, and omits unsupplied fields, on a refused partial edit", async () => {
    const store = await seeded();
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Original",
    });
    const entry = storedEntry(store, "time-1")!;
    await assert.rejects(
      () => post(store, {}, "/time/time-1", { minutes: "0", description: "Kept" }),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        const names = error.fields.map((field: FieldSpec) => field.name);
        // Only the controls that were supplied come back, plus the entry path's
        // own identity; the omitted editable fields stay omitted on retry.
        assert.deepEqual([...names].sort(), ["description", "id", "minutes"]);
        assert.equal(error.fields.find((field: FieldSpec) => field.name === "id")!.value, "time-1");
        assert.deepEqual(error.values, { minutes: "0", description: "Kept" });
        return true;
      },
    );
    // The store still holds the original entry untouched.
    assert.equal(storedEntry(store, "time-1")!.minutes, 30);
    assert.equal(storedEntry(store, "time-1")!.description, "Original");
  });

  it("preserves the stored instant when the shown local end controls are unchanged", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    // A stopped draft whose stored end carries seconds is shown at minute precision.
    clock.set("2026-12-18T10:00:45.000Z");
    await post(store, options, "/time/timer/stop", { startedAt });
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.endedAt, "2026-12-18T10:00:45.000Z");

    const shown = { endTime: localTimeOf(saved.endedAt!), endDate: localDayOf(saved.endedAt!) };
    const form = readEntryEditForm({ minutes: "45", ...shown }, saved);
    assert.equal(form.endedAt, undefined, "an unchanged local end is not converted or replaced");

    const result = await post(store, options, "/time/time-1", { minutes: "45", ...shown });
    assert.equal(locationOf(result), "/time");
    const edited = storedEntry(store, "time-1")!;
    assert.equal(edited.minutes, 45);
    assert.equal(edited.endedAt, "2026-12-18T10:00:45.000Z");
  });

  it("refuses an unknown entry path, a malformed id and a mismatched hidden id", async () => {
    const store = await seeded();
    await assert.rejects(
      () => post(store, {}, "/time/time-99", { minutes: "20" }),
      (error: unknown) => error instanceof MissingRecordError,
    );
    assert.equal(matchTimePath("/time/time-01"), null);
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Original",
    });
    await assert.rejects(
      () => post(store, {}, "/time/time-1", { id: "time-2", minutes: "20" }),
      (error: unknown) => error instanceof ValidationError,
    );
  });

  it("keeps an unchanged local end and permits an ordinary minutes edit of a stopped draft", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    clock.set("2026-12-18T10:00:00.000Z");
    await post(store, options, "/time/timer/stop", { startedAt });
    const saved = storedEntry(store, "time-1")!;
    assert.equal(saved.minutes, 60);
    assert.equal(saved.endedAt, "2026-12-18T10:00:00.000Z");

    // The local end the page shows: the stored end's own local minute.
    const localEnd = `${String(new Date(saved.endedAt!).getHours()).padStart(2, "0")}:${String(
      new Date(saved.endedAt!).getMinutes(),
    ).padStart(2, "0")}`;
    const result = await post(store, options, "/time/time-1", {
      minutes: "45",
      endTime: localEnd,
    });
    assert.equal(locationOf(result), "/time");
    const edited = storedEntry(store, "time-1")!;
    assert.equal(edited.minutes, 45);
    assert.equal(edited.endedAt, "2026-12-18T10:00:00.000Z");
  });

  it("corrects a changed local end in one commit and accepts an explicit overnight date", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    clock.set("2026-12-18T10:00:00.000Z");
    await post(store, options, "/time/timer/stop", { startedAt });

    const day = new Date(startedAt);
    const localDay = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(
      day.getDate(),
    ).padStart(2, "0")}`;
    // A changed end plus review fields land in one correction commit.
    const result = await post(store, options, "/time/time-1", {
      endTime: "09:30",
      endDate: localDay,
      description: "Corrected",
    });
    assert.equal(locationOf(result), "/time", "a corrected end returns to the Time ledger");
    const corrected = storedEntry(store, "time-1")!;
    assert.equal(corrected.minutes, 30);
    assert.equal(corrected.description, "Corrected");
    assert.equal(new Date(corrected.endedAt!).getHours(), 9);
    assert.equal(new Date(corrected.endedAt!).getMinutes(), 30);
  });

  it("refuses a malformed end time and a changed end before the stored start", async () => {
    const clock = mutableClock("2026-12-18T09:00:00.000Z");
    const store = await seeded(clock);
    const options = { now: clock.now };
    await post(store, options, "/time/timer/start", { projectId: "project-1", startedAt: "" });
    const startedAt = store.snapshot().runningTimer!.startedAt;
    clock.set("2026-12-18T09:40:00.000Z");
    await post(store, options, "/time/timer/stop", { startedAt });
    await assert.rejects(
      () => post(store, options, "/time/time-1", { endTime: "9:30" }),
      (error: unknown) => error instanceof FormError,
    );
    await assert.rejects(
      () => post(store, options, "/time/time-1", { endTime: "08:00" }),
      (error: unknown) =>
        error instanceof FormError && /corrected end must not be before/.test((error as Error).message),
    );
  });
});

describe("invoice preview and marking", () => {
  it("previews read-only and marks the reviewed selection", async () => {
    const store = await seeded();
    await store.updateTimeSettings({ invoice_prefix: "DEMO" });
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-14",
      minutes: 45,
      kind: "prep",
      description: "Plan",
      state: "confirmed",
    });
    const preview = selectInvoicePreview(store.snapshot(), {
      suffix: "1024",
      from: "2026-12-01",
      to: "2026-12-31",
    });
    const seen: string[] = [];
    const options = {
      presentPreview: (context: { readonly digest: string; readonly preview: typeof preview }) => {
        seen.push(`${context.preview.invoiceNumber}:${context.digest}`);
        return { html: `preview ${context.preview.invoiceNumber}` } as never;
      },
    };
    const before = JSON.stringify(store.snapshot());
    const shown = await post(store, options, "/time/invoice-memo/preview", {
      suffix: "1024",
      from: "2026-12-01",
      to: "2026-12-31",
    });
    assert.match(pageHtml(shown), /preview DEMO-1024/);
    assert.equal(JSON.stringify(store.snapshot()), before);
    assert.match(seen[0], /^DEMO-1024:[0-9a-f]{64}$/);
  });

  it("refuses a stale preview and a changed selection before and during assignment", async () => {
    const store = await seeded();
    await store.updateTimeSettings({ invoice_prefix: "DEMO" });
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-14",
      minutes: 45,
      kind: "prep",
      description: "Plan",
      state: "confirmed",
    });
    const preview = selectInvoicePreview(store.snapshot(), {
      suffix: "1024",
      from: "2026-12-01",
      to: "2026-12-31",
    });
    const digest = previewDigest(preview, "1024");
    const formValues = {
      suffix: "1024",
      from: "2026-12-01",
      to: "2026-12-31",
      invoiceNumber: preview.invoiceNumber,
      digest,
    };

    // A tampered digest or number is refused before any entry is stamped.
    await assert.rejects(
      () => post(store, {}, "/time/invoice-memo/mark", { ...formValues, digest: "0".repeat(64) }),
      (error: unknown) => error instanceof FormError && /changed/.test((error as Error).message),
    );
    await assert.rejects(
      () => post(store, {}, "/time/invoice-memo/mark", { ...formValues, invoiceNumber: "DEMO-9999" }),
      (error: unknown) => error instanceof FormError,
    );

    // A second entry created after the preview changes the rebuilt selection,
    // so the stale digest is refused.
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-15",
      minutes: 30,
      kind: "build",
      description: "Later",
      state: "confirmed",
    });
    await assert.rejects(
      () => post(store, {}, "/time/invoice-memo/mark", formValues),
      (error: unknown) => error instanceof FormError && /changed/.test((error as Error).message),
    );
    assert.equal(storedEntry(store, "time-1")!.invoiceNumber, "");

    // The fresh preview marks both entries and returns to the memo page.
    const fresh = selectInvoicePreview(store.snapshot(), {
      suffix: "1024",
      from: "2026-12-01",
      to: "2026-12-31",
    });
    const result = await post(store, {}, "/time/invoice-memo/mark", {
      suffix: "1024",
      from: "2026-12-01",
      to: "2026-12-31",
      invoiceNumber: fresh.invoiceNumber,
      digest: previewDigest(fresh, "1024"),
    });
    assert.equal(locationOf(result), "/time/invoice-memo");
    assert.equal(storedEntry(store, "time-1")!.invoiceNumber, "DEMO-1024");
    assert.equal(storedEntry(store, "time-2")!.invoiceNumber, "DEMO-1024");
  });

  it("clears one entry's invoice lock and redirects to its editor", async () => {
    const store = await seeded();
    await store.updateTimeSettings({ invoice_prefix: "DEMO" });
    await store.createTimeEntry({
      projectId: "project-1",
      date: "2026-12-14",
      minutes: 45,
      kind: "prep",
      description: "Plan",
      state: "confirmed",
    });
    await store.setTimeEntriesInvoice(["time-1"], "DEMO-1024");
    const result = await post(store, {}, "/time/time-1/clear-invoice", {});
    assert.equal(locationOf(result), "/time/time-1");
    assert.equal(storedEntry(store, "time-1")!.invoiceNumber, "");
    // Clearing an unknown entry propagates the store's missing-record refusal.
    await assert.rejects(
      () => post(store, {}, "/time/time-9/clear-invoice", {}),
      (error: unknown) => error instanceof MissingRecordError,
    );
  });

  it("refuses malformed clear submissions before any store write and awaits one clear on success", async () => {
    const store = await seeded();
    await store.updateTimeSettings({ invoice_prefix: "DEMO" });
    for (const date of ["2026-12-14", "2026-12-15"]) {
      await store.createTimeEntry({
        projectId: "project-1",
        date,
        minutes: 45,
        kind: "prep",
        description: "Plan",
        state: "confirmed",
      });
    }
    await store.setTimeEntriesInvoice(["time-1", "time-2"], "DEMO-12");

    const calls: string[] = [];
    const spied = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "clearTimeEntryInvoice") {
          return async (id: string) => {
            calls.push(id);
            return target.clearTimeEntryInvoice(id);
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    const before = store.snapshot();
    const unsupported = Object.fromEntries([["id", "time-1"], ["unexpected", "1"]]);
    await assert.rejects(
      () => post(spied, {}, "/time/time-1/clear-invoice", unsupported),
      (error: unknown) => {
        assert.ok(error instanceof FormError);
        assert.equal(error.message, 'The form carried an unsupported field "unexpected".');
        assert.deepEqual(error.values, {});
        assert.deepEqual(error.fields, []);
        assert.equal(error.action, "/time/time-N/clear-invoice");
        return true;
      },
    );
    const proto = Object.fromEntries([["id", "time-1"], ["__proto__", "1"]]);
    await assert.rejects(
      () => post(spied, {}, "/time/time-1/clear-invoice", proto),
      (error: unknown) => error instanceof FormError &&
        /unsupported field "__proto__"/.test((error as Error).message) &&
        Object.keys(error.values).length === 0 &&
        error.fields.length === 0,
    );
    for (const bad of [{ id: "time-2" }, { id: "" }]) {
      await assert.rejects(
        () => post(spied, {}, "/time/time-1/clear-invoice", bad),
        (error: unknown) =>
          error instanceof ValidationError &&
          error.message === "The submitted time entry does not match the requested entry.",
        bad.id,
      );
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(store.snapshot(), before);

    // An inherited id is not an own submitted control and is ignored.
    const inherited = Object.create({ id: "time-2" }) as Record<string, string>;
    const cleared = await post(spied, {}, "/time/time-1/clear-invoice", inherited);
    assert.equal(locationOf(cleared), "/time/time-1");
    assert.deepEqual(calls, ["time-1"]);
    assert.equal(storedEntry(store, "time-1")!.invoiceNumber, "");
    assert.equal(storedEntry(store, "time-2")!.invoiceNumber, "DEMO-12");
  });
});

