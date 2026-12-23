/**
 * The shared worked-minute and hourly-rate limits on the saved-entry edit path:
 * D1 and D2 through the registered server and the page reader, with the schema
 * 7 document fixtures of test/time-entries.test.ts, the correction fields and
 * retry destinations, reopening and unchanged workspace bytes, independent
 * historical exceptions, the editor's exact and altered exponent spellings,
 * inherited versus explicit prices, deliberate inheritance after parent
 * repricing, excessive newly copied prices, compact submissions and the
 * invoice-linked correction. Queued settings and saved-entry changes are
 * exercised through the serialized store.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { MAX_WORKED_MINUTES } from "../src/time-limits.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";

const roots: string[] = [];
const stores: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-edit-limits-"));
  roots.push(dir);
  return dir;
}

function storePath(dir: string): string {
  return join(dir, "workspace.json");
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  origin: string,
  options: { method?: string; path?: string; form?: Record<string, string> },
): Promise<Reply> {
  const url = new URL(origin);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = origin;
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

/** A schema-7 document holding one client, one engagement, a project and one entry. */
function documentWith(
  entry: Record<string, unknown>,
  engagement: Record<string, unknown> = {},
  settings: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 7,
    clients: [
      { id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
    ],
    engagements: [
      { id: "engagement-1", clientId: "client-1", name: "Retainer", objectives: "", status: "active", hourlyRate: 100, roundingRule: "quarter_hour", ...engagement },
    ],
    projects: [{ id: "project-1", engagementId: "engagement-1", name: "Workshop", objectives: "", status: "planned" }],
    tasks: [],
    items: [],
    meetings: [],
    transcripts: [],
    activity: [],
    nextActivityId: 1,
    settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "", ...settings },
    timeEntries: [entry],
    runningTimer: null,
    nextIds: { clients: 2, engagements: 2, projects: 2, timeEntries: 2 },
  };
}

function storedEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "time-1",
    date: "2026-12-18",
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "project-1",
    minutes: 30,
    kind: "prep",
    type: "billable",
    rate: 80,
    roundingRule: "quarter_hour",
    description: "Workshop preparation",
    invoiceNumber: "",
    state: "confirmed",
    source: "manual",
    ...overrides,
  };
}

function inheritedStoredEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { rate: _rate, ...rest } = storedEntry(overrides);
  return { ...rest, inheritedRate: 80, ...overrides };
}

/** One raw stored entry read back from the committed document. */
function savedEntry(dir: string, index = 0): Record<string, unknown> {
  return (JSON.parse(readFileSync(storePath(dir), "utf8")) as { timeEntries: Record<string, unknown>[] }).timeEntries[index]!;
}

/** A fresh store, registered routes and a running server over that document. */
async function startApp(
  document: Record<string, unknown>,
): Promise<{ readonly store: Store; readonly origin: string; readonly directory: string }> {
  const directory = tempDir();
  writeFileSync(storePath(directory), JSON.stringify(document), "utf8");
  const store = await openStore(directory);
  stores.push(store);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  servers.push(server);
  return { store, origin: server.origin, directory };
}

/** The one entry editor the page serves, whichever of its shapes it takes. */
function editorOf(page: Page): PageElement {
  const forms = page
    .elements
    .filter((element) => element.tag === "form" && /^\/time\/time-1$/.test(attrOf(element, "action")));
  assert.equal(forms.length, 1, "the page serves one entry editor");
  return forms[0]!;
}

/** One visible control of the editor through its submitted name. */
function controlOf(page: Page, name: string): PageElement {
  const control = page.descendants(editorOf(page)).find((element) => attrOf(element, "name") === name);
  assert.ok(control !== undefined, `the editor shows a ${name} control`);
  return control;
}

/** One control's submitted value as a browser renders it. */
function valueOf(page: Page, name: string): string {
  const control = controlOf(page, name);
  if (control.tag === "select") {
    const chosen = page.descendants(control).find((option) => option.attrs.some((entry) => entry.name === "selected"));
    return chosen === undefined ? "" : attrOf(chosen, "value");
  }
  return attrOf(control, "value");
}

/** Every named control the editor would submit, as a browser sends them. */
function formValuesOf(page: Page): Record<string, string> {
  const values: Record<string, string> = {};
  for (const element of page.descendants(editorOf(page))) {
    const name = attrOf(element, "name");
    if (name === "" || element.tag === "button") continue;
    if (element.tag === "select") {
      const chosen = page.descendants(element).find((option) => option.attrs.some((entry) => entry.name === "selected"));
      values[name] = chosen === undefined ? "" : attrOf(chosen, "value");
    } else {
      values[name] = attrOf(element, "value");
    }
  }
  return values;
}

/** The visible reason a control's accessible description names. */
function reasonOf(page: Page, name: string): string {
  const control = controlOf(page, name);
  const tokens = attrOf(control, "aria-describedby").split(/\s+/).filter((token) => token !== "");
  assert.ok(tokens.length > 0, `${name} carries an accessible description`);
  const texts = tokens.map((token) => visibleText(page.byId(token))).filter((text) => text !== "");
  return texts[texts.length - 1] ?? "";
}

function invalidOf(page: Page, name: string): boolean {
  return attrOf(controlOf(page, name), "aria-invalid") === "true";
}

function alertOf(page: Page): string {
  const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
  assert.ok(alerts.length >= 1, "the refusal shows its summary alert");
  return visibleText(alerts[0]);
}

describe("shared limits on POST /time/time-N", () => {
  it("D1: refuses rate 150.01 keeping the submitted strings, then saves 150 on retry", async () => {
    const { store, origin, directory } = await startApp(documentWith(storedEntry(), {}, {
      lowest_hourly_rate: 50,
      highest_hourly_rate: 150,
    }));
    const before = readFileSync(storePath(directory), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());
    const refusal = "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.";

    const refused = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "30", description: "Revised", rate: "150.01" },
    });
    assert.equal(refused.status, 400, "an excessive explicit rate is refused with the correction editor");
    const page = new Page(refused.body);
    assert.equal(attrOf(editorOf(page), "action"), "/time/time-1", "the correction keeps the concrete entry destination");
    assert.equal(invalidOf(page, "rate"), true, "Rate is marked invalid");
    assert.equal(reasonOf(page, "rate"), refusal, "the shared rate message is associated with Rate");
    assert.equal(valueOf(page, "rate"), "150.01", "the submitted rate text survives the refusal");
    assert.equal(valueOf(page, "description"), "Revised", "the submitted description survives the refusal");
    assert.equal(valueOf(page, "minutes"), "30");
    assert.match(alertOf(page), /\$50\.00 to \$150\.00/, "the summary states the shared reason");
    assert.equal(readFileSync(storePath(directory), "utf8"), before, "no committed byte changes");
    assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the snapshot, activity and counters are unchanged");
    assert.equal(savedEntry(directory)["rate"], 80, "the saved rate stays unchanged");
    assert.equal(savedEntry(directory)["description"], "Workshop preparation", "the saved description stays unchanged");

    const saved = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "30", description: "Revised", rate: "150" },
    });
    assert.equal(saved.status, 303, "a rate at the inclusive configured maximum is accepted");
    assert.equal(saved.headers.location, "/time", "the retry returns to Time");
    assert.equal(savedEntry(directory)["rate"], 150);
    assert.equal(savedEntry(directory)["description"], "Revised");
    const reopened = await send(origin, { path: "/time/time-1" });
    assert.equal(reopened.status, 200);
    const reopenedPage = new Page(reopened.body);
    assert.equal(valueOf(reopenedPage, "description"), "Revised", "the revised description reopens");
    assert.equal(valueOf(reopenedPage, "rate"), "150");
  });

  it("D2: opens a schema-7 grandfathered entry unchanged and accepts its own historical values", async () => {
    const document = documentWith(storedEntry({ minutes: 1500, rate: 12000 }), {}, {
      lowest_hourly_rate: 50,
      highest_hourly_rate: 150,
    });
    const prepared = tempDir();
    writeFileSync(storePath(prepared), JSON.stringify(document), "utf8");
    const before = readFileSync(storePath(prepared), "utf8");
    const store = await openStore(prepared);
    stores.push(store);
    assert.equal(readFileSync(storePath(prepared), "utf8"), before, "opening the historical document writes no byte");
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    servers.push(server);
    const origin = server.origin;

    const opened = await send(origin, { path: "/time/time-1" });
    assert.equal(opened.status, 200, "the historical entry opens its editor");
    const page = new Page(opened.body);
    assert.equal(attrOf(editorOf(page), "action"), "/time/time-1");
    assert.equal(readFileSync(storePath(prepared), "utf8"), before, "reading the editor writes no byte");

    const saved = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", description: "Corrected note", rate: "12000.00", minutes: "1500" },
    });
    assert.equal(saved.status, 303, "the entry keeps its own historical rate and minutes");
    assert.equal(saved.headers.location, "/time");
    assert.equal(savedEntry(prepared)["minutes"], 1500);
    assert.equal(savedEntry(prepared)["rate"], 12000, "the explicit historical rate survives the save");
    assert.equal(savedEntry(prepared)["description"], "Corrected note");
    const reopened = await send(origin, { path: "/time/time-1" });
    const reopenedPage = new Page(reopened.body);
    assert.equal(valueOf(reopenedPage, "description"), "Corrected note");
    assert.equal(valueOf(reopenedPage, "minutes"), "1500");
    assert.equal(valueOf(reopenedPage, "rate"), "12000", "the explicit historical rate reopens");

    const beforeRefusal = readFileSync(storePath(prepared), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());
    const minutesRefusal = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "1499" },
    });
    assert.equal(minutesRefusal.status, 400, "a changed historical duration outside the ceiling is refused");
    const minutesPage = new Page(minutesRefusal.body);
    assert.equal(
      reasonOf(minutesPage, "minutes"),
      `Enter 1 to ${MAX_WORKED_MINUTES} whole minutes (24 hours maximum).`,
      "the shared duration message is associated with Minutes",
    );
    assert.equal(valueOf(minutesPage, "minutes"), "1499", "the submitted minutes survive the refusal");
    assert.equal(savedEntry(prepared)["minutes"], 1500, "the stored historical duration is preserved");
    assert.equal(readFileSync(storePath(prepared), "utf8"), beforeRefusal, "the refusal writes no byte");
    assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the snapshot, activity and counters are unchanged");
  });

  it("accepts the editor's exact saved exponent spelling and refuses an altered one", async () => {
    const document = documentWith(storedEntry({ minutes: 30, rate: 1e21, description: "Exponent" }), {}, {
      lowest_hourly_rate: 50,
      highest_hourly_rate: 150,
    });
    const { origin, directory, store } = await startApp(document);
    const opened = await send(origin, { path: "/time/time-1" });
    assert.equal(opened.status, 200);
    const page = new Page(opened.body);
    assert.equal(valueOf(page, "rate"), String(1e21), "the editor shows the saved spelling");
    const values = formValuesOf(page);
    assert.equal(values["rate"], "1e+21");

    const exact = await send(origin, { method: "POST", path: "/time/time-1", form: { ...values, description: "Kept" } });
    assert.equal(exact.status, 303, "the exact saved exponent spelling passes unchanged");
    assert.equal(savedEntry(directory)["rate"], 1e21);
    assert.equal(savedEntry(directory)["description"], "Kept");

    const before = readFileSync(storePath(directory), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());
    for (const altered of ["1E+21", "1.0e+21", "1e22"]) {
      const refused = await send(origin, { method: "POST", path: "/time/time-1", form: { id: "time-1", rate: altered } });
      assert.equal(refused.status, 400, `${altered} is not a complete decimal rate`);
      assert.equal(
        reasonOf(new Page(refused.body), "rate"),
        "rate must be a nonnegative dollar amount with at most two decimal places.",
        `${altered} keeps its malformed-input reason`,
      );
    }
    assert.equal(readFileSync(storePath(directory), "utf8"), before, "the altered spellings write no byte");
    assert.equal(JSON.stringify(store.snapshot()), snapshotBefore);
    assert.equal((store.snapshot().timeEntries ?? [])[0]!.rate, 1e21);
  });

  it("treats a grandfathered inherited blank rate as omitted pricing, and refuses a newly copied excessive price", async () => {
    const document = documentWith(
      inheritedStoredEntry({ minutes: 30, inheritedRate: 12000, description: "Inherited" }),
      { hourlyRate: 12000 },
      { lowest_hourly_rate: 50, highest_hourly_rate: 150 },
    );
    const { origin, directory } = await startApp(document);
    const opened = await send(origin, { path: "/time/time-1" });
    const page = new Page(opened.body);
    assert.equal(valueOf(page, "rate"), "", "an inherited manual price is shown with an empty rate control");

    const unrelated = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { ...formValuesOf(page), description: "Corrected unrelated" },
    });
    assert.equal(unrelated.status, 303, "the blank rate accompanying editor details keeps the recorded basis");
    assert.equal(savedEntry(directory)["inheritedRate"], 12000, "the historical inherited basis survives");
    assert.equal("rate" in savedEntry(directory), false, "no explicit rate is introduced");
    assert.equal(savedEntry(directory)["description"], "Corrected unrelated");

    const deliberate = await send(origin, { method: "POST", path: "/time/time-1", form: { rate: "" } });
    assert.equal(deliberate.status, 303, "the resolved current price equals the historical inherited basis");
    assert.equal(savedEntry(directory)["inheritedRate"], 12000);

    const repricedDir = tempDir();
    const repricedDoc = documentWith(
      inheritedStoredEntry({ minutes: 30, inheritedRate: 80 }),
      { hourlyRate: 13000 },
      { lowest_hourly_rate: 50, highest_hourly_rate: 150 },
    );
    writeFileSync(storePath(repricedDir), JSON.stringify(repricedDoc), "utf8");
    const repricedStore = await openStore(repricedDir);
    stores.push(repricedStore);
    const server = await startServer({ store: repricedStore, port: 0, routes: registerRoutes(repricedStore) });
    servers.push(server);
    const beforeRepriced = readFileSync(storePath(repricedDir), "utf8");
    const refused = await send(server.origin, { method: "POST", path: "/time/time-1", form: { rate: "" } });
    assert.equal(refused.status, 400, "a deliberate inheritance copying an above-ceiling price is refused");
    assert.equal(
      reasonOf(new Page(refused.body), "rate"),
      "Enter an hourly rate from $0.00 to $10,000.00.",
      "only the same inherited historical price may exceed the absolute ceiling",
    );
    assert.equal(readFileSync(storePath(repricedDir), "utf8"), beforeRepriced, "the refusal writes no byte");
    assert.equal(savedEntry(repricedDir)["inheritedRate"], 80, "the historical inherited basis stays stored");
  });

  it("serves the compact dialog through the same correction path", async () => {
    const document = documentWith(
      storedEntry({ rate: null, type: "billable", state: "confirmed", description: "Unpriced work" }),
      {},
      { lowest_hourly_rate: 50, highest_hourly_rate: 150, invoice_prefix: "DEMO" },
    );
    const { store, origin, directory } = await startApp(document);
    const before = readFileSync(storePath(directory), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());
    const refusal = "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.";

    const preview = await send(origin, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(preview.status, 400, "an unpriced confirmed billable entry refuses the preview");
    const previewPage = new Page(preview.body);
    const dialogs = previewPage.withAttr("data-fragment").filter((element) => element.tag === "section");
    assert.equal(dialogs.length, 1, "the refused preview offers the compact editor for the unpriced entry");
    const compactForm = previewPage.descendants(dialogs[0]).find((element) => element.tag === "form");
    assert.ok(compactForm !== undefined, "the compact dialog carries its own form");
    assert.equal(attrOf(compactForm, "action"), "/time/time-1", "the compact editor posts to the concrete entry path");
    const values = formValuesOf(previewPage);
    assert.equal(values["rate"], "", "the compact editor shows an empty rate control");

    const refused = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { ...values, rate: "150.01", description: "Unpriced work" },
    });
    assert.equal(refused.status, 400, "the compact submission reaches the same shared refusal");
    const refusedPage = new Page(refused.body);
    assert.equal(attrOf(editorOf(refusedPage), "action"), "/time/time-1");
    assert.equal(reasonOf(refusedPage, "rate"), refusal);
    assert.equal(valueOf(refusedPage, "rate"), "150.01", "the compact submitted rate text survives");
    assert.equal(readFileSync(storePath(directory), "utf8"), before, "the refusal writes no byte");
    assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the invoice selection and counters are unchanged");

    const saved = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { ...values, rate: "80", description: "Unpriced work" },
    });
    assert.equal(saved.status, 303, "a rate within the configured bounds saves the compact submission");
    assert.equal(savedEntry(directory)["rate"], 80);
  });

  it("D1: uses the preserved historical rate for the full editor's blank-rate preview and guidance, and keeps it across a correction and retry", async () => {
    const document = documentWith(
      inheritedStoredEntry({ minutes: 30, inheritedRate: 12000, description: "Inherited" }),
      { hourlyRate: 200 },
      { lowest_hourly_rate: 50, highest_hourly_rate: 150 },
    );
    const { origin, directory } = await startApp(document);
    const opened = await send(origin, { path: "/time/time-1" });
    assert.equal(opened.status, 200);
    const opening = new Page(opened.body);
    const openingEditor = editorOf(opening);
    assert.equal(valueOf(opening, "rate"), "", "an inherited manual price opens with an empty rate control");
    assert.equal(
      visibleText(
        opening.descendants(openingEditor).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"))!,
      ),
      "$6000.00",
      "the opening preview is the recorded $12000 historical charge, not the current $200 price",
    );
    assert.match(
      visibleText(opening.descendants(openingEditor).find((element) => element.attrs.some((entry) => entry.name === "data-rate-source-title"))!),
      /\$12000\.00 per hour/u,
      "the source names the recorded historical rate the adapter preserves",
    );
    assert.doesNotMatch(
      visibleText(opening.descendants(openingEditor).find((element) => element.attrs.some((entry) => entry.name === "data-rate-source-title"))!),
      /\$200\.00/u,
      "the current agreement price is not named as the blank-rate basis",
    );
    const openingHelp = visibleText(
      opening.descendants(openingEditor).find((element) => element.attrs.some((entry) => entry.name === "data-rate-help"))!,
    );
    assert.match(openingHelp, /recorded rate/u, "the guidance explains the blank control keeps the recorded rate");
    assert.match(openingHelp, /\$12000\.00/u, "the guidance names the preserved historical amount");
    assert.doesNotMatch(openingHelp, /use the current rate/u, "the guidance does not promise the current agreement price");

    const before = readFileSync(storePath(directory), "utf8");
    const refusedRate = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "30", description: "Revised", rate: "150.01" },
    });
    assert.equal(refusedRate.status, 400, "an altered rate outside the configured bounds is refused");
    const refusedPage = new Page(refusedRate.body);
    assert.equal(valueOf(refusedPage, "rate"), "150.01", "the submitted rate text survives the refusal");
    assert.equal(readFileSync(storePath(directory), "utf8"), before, "the refusal writes no byte");

    const refusedMinutes = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { ...formValuesOf(refusedPage), rate: "", minutes: "1499", description: "Corrected note" },
    });
    assert.equal(refusedMinutes.status, 400, "a duration past the absolute ceiling is refused");
    assert.equal(
      reasonOf(new Page(refusedMinutes.body), "minutes"),
      "Enter 1 to 1440 whole minutes (24 hours maximum).",
      "the shared minute range is associated with Minutes",
    );
    const corrected = new Page(refusedMinutes.body);
    const correctedEditor = editorOf(corrected);
    assert.equal(valueOf(corrected, "rate"), "", "the cleared rate is shown as the correction value");
    const correctedAmount = visibleText(
      corrected.descendants(correctedEditor).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"))!,
    );
    assert.equal(
      correctedAmount,
      "\u2014",
      "the blank-rate correction with an out-of-range duration withholds the amount instead of previewing a stale historical charge",
    );
    assert.notEqual(correctedAmount, "$5000.00", "the current agreement price is never the blank-rate preview");
    const correctedHelp = visibleText(
      corrected.descendants(correctedEditor).find((element) => element.attrs.some((entry) => entry.name === "data-rate-help"))!,
    );
    assert.match(correctedHelp, /recorded rate/u, "the correction guidance still names the preserved recorded rate");
    assert.match(correctedHelp, /\$12000\.00/u);
    assert.equal(savedEntry(directory)["inheritedRate"], 12000, "the refusal keeps the historical inherited basis");
    assert.equal(savedEntry(directory)["description"], "Inherited", "the refusal leaves the saved description unchanged");

    const saved = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { ...formValuesOf(corrected), minutes: "30", description: "Corrected note", rate: "" },
    });
    assert.equal(saved.status, 303, "the retry with the blank control beside other details keeps the recorded basis");
    assert.equal(saved.headers.location, "/time");
    assert.equal(savedEntry(directory)["inheritedRate"], 12000, "the historical inherited basis survives the retry");
    assert.equal("rate" in savedEntry(directory), false, "no explicit rate is introduced");
    assert.equal(savedEntry(directory)["description"], "Corrected note");
  });

  it("D1: clears a submitted override in a correction to the preserved historical basis, not the current agreement price", async () => {
    const document = documentWith(
      inheritedStoredEntry({ minutes: 30, inheritedRate: 12000, description: "Inherited" }),
      { hourlyRate: 200 },
      { lowest_hourly_rate: 50, highest_hourly_rate: 150 },
    );
    const { origin, directory } = await startApp(document);
    const refusedRate = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "30", description: "Revised", rate: "150.01" },
    });
    assert.equal(refusedRate.status, 400, "an altered rate outside the configured bounds is refused");
    const refusedPage = new Page(refusedRate.body);
    assert.equal(valueOf(refusedPage, "rate"), "150.01", "the submitted override is kept for correction");

    // The correction carries the submitted override, so the blank the person
    // clears it to must preview the recorded basis the adapter will preserve,
    // never the current $200 agreement price.
    const refusedMinutes = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { ...formValuesOf(refusedPage), rate: "", minutes: "1499", description: "Corrected note" },
    });
    assert.equal(refusedMinutes.status, 400, "a duration past the absolute ceiling is refused");
    const corrected = new Page(refusedMinutes.body);
    const correctedEditor = editorOf(corrected);
    assert.equal(valueOf(corrected, "rate"), "", "the cleared rate is shown as the correction value");
    assert.equal(
      attrOf(correctedEditor, "data-default-rate"),
      "12000",
      "the editor's blank-rate fallback is the recorded historical rate, not the current agreement price",
    );
    assert.equal(
      visibleText(
        corrected.descendants(correctedEditor).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"))!,
      ),
      "\u2014",
      "clearing the submitted override beside an out-of-range duration withholds the amount",
    );
    const correctedHelp = visibleText(
      corrected.descendants(correctedEditor).find((element) => element.attrs.some((entry) => entry.name === "data-rate-help"))!,
    );
    assert.match(correctedHelp, /recorded rate/u);
    assert.match(correctedHelp, /\$12000\.00/u, "the guidance names the preserved historical amount");
    assert.doesNotMatch(correctedHelp, /use the current rate/u, "the guidance never promises the current agreement price");

    const saved = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { ...formValuesOf(corrected), minutes: "30", description: "Cleared note", rate: "" },
    });
    assert.equal(saved.status, 303, "the cleared field beside the editor details keeps the recorded basis");
    assert.equal(savedEntry(directory)["inheritedRate"], 12000, "the historical inherited basis survives");
    assert.equal("rate" in savedEntry(directory), false, "no explicit rate is introduced");
    assert.equal(savedEntry(directory)["description"], "Cleared note");
  });

  it("D1: the compact dialog keeps the preserved historical rate for its blank-rate preview and guidance and saves it", async () => {
    const document = documentWith(
      inheritedStoredEntry({ minutes: 30, inheritedRate: 12000, description: "Inherited compact" }),
      { hourlyRate: 200 },
      { lowest_hourly_rate: 50, highest_hourly_rate: 150 },
    );
    const { origin, directory } = await startApp(document);
    const opened = await send(origin, { path: "/time" });
    assert.equal(opened.status, 200);
    const ledgerPage = new Page(opened.body);
    const dialog = ledgerPage.withAttr("data-dialog").find((element) => element.tag === "section");
    assert.ok(dialog !== undefined, "the ledger serves the compact saved-entry dialog");
    const compactForm = ledgerPage.descendants(dialog).find((element) => element.tag === "form");
    assert.ok(compactForm !== undefined, "the compact dialog carries its own form");
    assert.equal(attrOf(compactForm, "action"), "/time/time-1");
    const compactRate = ledgerPage.descendants(compactForm).find((element) => attrOf(element, "data-field") === "rate");
    assert.equal(attrOf(compactRate, "value"), "", "the compact editor shows an empty rate control");
    assert.equal(
      visibleText(
        ledgerPage.descendants(compactForm).find((element) => element.attrs.some((entry) => entry.name === "data-preview-amount"))!,
      ),
      "$6000.00",
      "the compact preview is the recorded historical charge",
    );
    assert.match(
      visibleText(
        ledgerPage.descendants(compactForm).find((element) => element.attrs.some((entry) => entry.name === "data-rate-source-title"))!,
      ),
      /\$12000\.00 per hour/u,
      "the compact source names the preserved recorded rate",
    );
    const compactHelp = visibleText(
      ledgerPage.descendants(compactForm).find((element) => element.attrs.some((entry) => entry.name === "data-rate-help"))!,
    );
    assert.match(compactHelp, /recorded rate/u);
    assert.match(compactHelp, /\$12000\.00/u);
    assert.doesNotMatch(compactHelp, /use the current rate/u);

    const values = formValuesOf(ledgerPage);
    assert.equal(values["rate"], "", "the compact submission carries the empty rate control");
    const saved = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { ...values, description: "Compact edit" },
    });
    assert.equal(saved.status, 303, "a compact save with the blank control keeps the recorded basis");
    assert.equal(savedEntry(directory)["inheritedRate"], 12000);
    assert.equal("rate" in savedEntry(directory), false);
    assert.equal(savedEntry(directory)["description"], "Compact edit");
  });

  it("queued settings and saved-entry changes are observed inside the serialized validation", async () => {
    const { store, directory } = await startApp(documentWith(storedEntry({ minutes: 30, rate: 12000 }), {}, {
      lowest_hourly_rate: 50,
      highest_hourly_rate: 150,
    }));
    const settled = await Promise.allSettled([
      store.updateTimeSettings({ highest_hourly_rate: 100 }),
      store.updateTimeEntry("time-1", { rate: 200 }),
    ]);
    assert.equal(settled[0].status, "fulfilled", "the settings edit commits first");
    assert.equal(settled[1].status, "rejected", "the queued edit sees the newly committed ceiling");
    assert.match(String((settled[1] as PromiseRejectedResult).reason), /\$50\.00 to \$100\.00/);
    assert.equal(savedEntry(directory)["rate"], 12000, "the queued refusal writes no byte");

    const now = await store.updateTimeEntry("time-1", { rate: 100 });
    assert.equal(now.rate, 100);
    assert.equal(savedEntry(directory)["rate"], 100);
    await assert.rejects(
      store.updateTimeEntry("time-1", { rate: 12000 }),
      (error: unknown) => /Enter an hourly rate/.test(String(error)),
      "12000 is no longer this entry's own historical rate",
    );
    assert.equal(savedEntry(directory)["rate"], 100, "the stored override is unchanged by the refusal");
  });
});
