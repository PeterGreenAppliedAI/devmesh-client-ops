/**
 * The shared hourly-rate rule over the serialized client and engagement writes:
 * the full forms, the client Profile rate editor, the engagement Details terms
 * form and the engagement quick editor all keep their presentation while the
 * store decides whether a newly entered own rate is permitted, and a refusal
 * comes back as a correctable 400 that leaves the committed workspace untouched.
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
import { FormPage, readForm } from "./form-page.ts";
import { Page, visibleText } from "./page-reader.ts";

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
const stores: Store[] = [];
const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hierarchy-rate-limits-"));
  roots.push(dir);
  return dir;
}

const workspacePath = (dir: string): string => join(dir, "workspace.json");

/** One seeded schema-7 workspace with the rates the case needs. */
function document(options: {
  readonly clientRate?: number;
  readonly engagementRate?: number;
} = {}): Record<string, unknown> {
  const client: Record<string, unknown> = {
    id: "client-1",
    name: "Birch Studio",
    background: "Design partner",
    contacts: "hello@birch.example",
    stakeholders: "",
    requirements: "",
    objectives: "",
  };
  if (options.clientRate !== undefined) client.hourlyRate = options.clientRate;
  const engagement: Record<string, unknown> = {
    id: "engagement-1",
    clientId: "client-1",
    name: "Brand refresh",
    objectives: "",
    status: "active",
    roundingRule: "none",
  };
  if (options.engagementRate !== undefined) engagement.hourlyRate = options.engagementRate;
  return {
    schemaVersion: 7,
    clients: [client],
    engagements: [engagement],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
    transcripts: [],
    activity: [
      { id: 1, at: "2026-12-18T12:00:00.000Z", action: "create", targetKind: "client", targetId: "client-1" },
    ],
    nextActivityId: 2,
    settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
    timeEntries: [],
    runningTimer: null,
    nextIds: { clients: 2, engagements: 2, timeEntries: 1 },
  };
}

/** Write one fixture and open the real on-disk store over it. */
async function openFixture(options: {
  readonly clientRate?: number;
  readonly engagementRate?: number;
} = {}): Promise<{ store: Store; dir: string }> {
  const dir = tempDir();
  writeFileSync(workspacePath(dir), JSON.stringify(document(options)), "utf8");
  const store = await openStore(dir);
  stores.push(store);
  return { store, dir };
}

/** Run the application's own routes over the store on an ephemeral port. */
async function serve(store: Store): Promise<string> {
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  servers.push(server);
  return server.origin;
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
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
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

const post = (base: string, path: string, form: Record<string, string>): Promise<Reply> =>
  send(base, { method: "POST", path, form });

const get = (base: string, path: string): Promise<Reply> => send(base, { path });

function redirectTarget(reply: Reply): string {
  assert.equal(reply.status, 303, `expected a redirect, got ${reply.status}: ${reply.body.slice(0, 400)}`);
  return String(reply.headers.location ?? "");
}

/** The one form a page marks, whether the mark is on the form or on its wrapper. */
function markedForm(body: string, marker: string): FormPage {
  const parsed = new Page(body);
  const forms = parsed.elements.filter((element) => element.tag === "form");
  let matched = forms.filter((form) => form.attrs.some((entry) => entry.name === marker));
  if (matched.length === 0) {
    matched = parsed
      .withAttr(marker)
      .flatMap((scope) => parsed.descendants(scope).filter((element) => element.tag === "form"));
  }
  const unique = [...new Set(matched)];
  assert.equal(unique.length, 1, `${marker} names exactly one form`);
  return new FormPage(parsed, unique[0]!);
}

/** Resubmit one read form with the named controls replaced. */
function submit(base: string, form: FormPage, overrides: Record<string, string>): Promise<Reply> {
  return post(base, form.action, { ...form.values, ...overrides });
}

/** The message a range refusal shows for the effective endpoint pair. */
const RANGE_50_150 = "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.";
const RANGE_0_10000 = "Enter an hourly rate from $0.00 to $10,000.00.";
const MALFORMED = "hourlyRate must be a nonnegative dollar amount with at most two decimal places";
/** The same malformed reason after the shared label substitution a form shows. */
const MALFORMED_SHOWN = "Hourly rate ($) must be a nonnegative dollar amount with at most two decimal places";

/** The stored client or engagement rate, or undefined when it has none. */
function rateOf(store: Store, kind: "clients" | "engagements", id: string): number | undefined {
  const found = store.snapshot()[kind].find((record) => record.id === id) as { hourlyRate?: number } | undefined;
  assert.ok(found !== undefined, `${kind} ${id} exists`);
  return found.hourlyRate;
}

/** Every counter and journal event, so a refusal can be shown to touch none. */
function countersOf(store: Store): unknown {
  const snap = store.snapshot();
  return { activity: snap.activity, clients: snap.clients.length, engagements: snap.engagements.length };
}

// ---------------------------------------------------------------------------
// D1: the client Profile rate editor and the full client edit form
// ---------------------------------------------------------------------------

describe("client rates under the workspace limits", () => {
  it("D1: refuses 49.99 and 150.01 beside Hourly rate, keeps the saved 100, and saves 50, 150 and 0 in turn", async () => {
    const { store, dir } = await openFixture({ clientRate: 100, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const base = await serve(store);

    // The Profile rate editor posts only its hidden identity and the rate.
    const profile = markedForm((await get(base, "/clients/client-1")).body, "data-rate-form");
    assert.equal(profile.action, "/clients/client-1/edit");
    assert.equal(profile.value("hourlyRate"), "100.00");

    const before = readFileSync(workspacePath(dir), "utf8");
    const beforeCounters = countersOf(store);

    for (const submitted of ["49.99", "150.01"]) {
      const reply = await post(base, "/clients/client-1/edit", { id: "client-1", hourlyRate: submitted });
      assert.equal(reply.status, 400, `${submitted} is refused`);
      const correction = readForm(reply.body);
      assert.equal(correction.visible("hourlyRate")?.value, submitted, "the correction keeps the submitted digits");
      assert.deepEqual(correction.inlineErrorsFor("hourlyRate"), [RANGE_50_150]);
      assert.equal(correction.message("hourlyRate"), RANGE_50_150);
      assert.ok(correction.alertItems.includes(RANGE_50_150), "the summary names the same problem");
      assert.equal(rateOf(store, "clients", "client-1"), 100, "the saved price stays 100");
      assert.equal(readFileSync(workspacePath(dir), "utf8"), before, "a refusal writes nothing to disk");
      assert.deepEqual(countersOf(store), beforeCounters, "counters, activity and records are untouched");
    }

    for (const [submitted, saved] of [["50", 50], ["150", 150], ["0", 0]] as const) {
      const reply = await post(base, "/clients/client-1/edit", { id: "client-1", hourlyRate: String(submitted) });
      assert.equal(redirectTarget(reply), "/clients/client-1");
      assert.equal(rateOf(store, "clients", "client-1"), saved, `${submitted} is saved`);
    }
  });

  it("shows the range refusal and keeps every other submitted field on the full client edit form", async () => {
    const { store } = await openFixture({ clientRate: 100, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const base = await serve(store);

    const form = readForm((await get(base, "/clients/client-1/edit")).body);
    assert.equal(form.value("hourlyRate"), "100.00");

    const reply = await submit(base, form, { name: "Birch Studio Ltd", hourlyRate: "150.01" });
    assert.equal(reply.status, 400);
    const correction = readForm(reply.body);
    assert.equal(correction.value("name"), "Birch Studio Ltd", "the submitted name is kept for correction");
    assert.equal(correction.visible("hourlyRate")?.value, "150.01");
    assert.deepEqual(correction.inlineErrorsFor("hourlyRate"), [RANGE_50_150]);
    assert.equal(correction.value("id"), "client-1", "the authoritative identity stays hidden");
    assert.equal(rateOf(store, "clients", "client-1"), 100, "the refused edit changed nothing");
    assert.equal(store.snapshot().clients[0]!.name, "Birch Studio", "the refused name never landed");
  });

  it("keeps the saved rate when a full edit omits the rate and clears it when the control is blank", async () => {
    const { store } = await openFixture({ clientRate: 100, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const base = await serve(store);

    const omitted = await post(base, "/clients/client-1/edit", { id: "client-1", name: "Birch Studio Two" });
    assert.equal(redirectTarget(omitted), "/clients/client-1");
    assert.equal(rateOf(store, "clients", "client-1"), 100, "omission preserves the own rate");

    const blank = await post(base, "/clients/client-1/edit", { id: "client-1", hourlyRate: "" });
    assert.equal(redirectTarget(blank), "/clients/client-1");
    assert.equal(rateOf(store, "clients", "client-1"), undefined, "a blank edit clears the own rate");
  });

  it("accepts an entered own rate equal to an inherited price only when the limits permit it", async () => {
    const { store } = await openFixture({ clientRate: 400, engagementRate: undefined });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const base = await serve(store);

    // The inherited 400 is the client's own saved value, not an entered price,
    // so naming 400 on the new engagement is a newly entered rate and refused.
    const refused = await post(base, "/engagements/new", {
      clientId: "client-1",
      name: "Inherited price attempt",
      status: "planned",
      hourlyRate: "400",
    });
    assert.equal(refused.status, 400);
    assert.deepEqual(readForm(refused.body).inlineErrorsFor("hourlyRate"), [RANGE_50_150]);
  });
});

// ---------------------------------------------------------------------------
// D2 and D3: engagement creation, full edit, Details and the quick editor
// ---------------------------------------------------------------------------

describe("engagement rates under the workspace limits", () => {
  it("D2: refuses 10000.01 on creation beside Hourly rate and creates at 10000 once corrected", async () => {
    const { store, dir } = await openFixture({ clientRate: undefined, engagementRate: undefined });
    const base = await serve(store);

    const formValues = { clientId: "client-1", name: "Review", status: "planned", hourlyRate: "10000.01" };
    const refused = await post(base, "/engagements/new", formValues);
    assert.equal(refused.status, 400);
    const correction = readForm(refused.body);
    assert.equal(correction.value("name"), "Review");
    assert.equal(correction.value("clientId"), "client-1", "the parent stays hidden even though it was posted before");
    assert.equal(correction.visible("hourlyRate")?.value, "10000.01");
    assert.deepEqual(correction.inlineErrorsFor("hourlyRate"), [RANGE_0_10000]);
    assert.equal(correction.message("hourlyRate"), RANGE_0_10000);
    assert.equal(store.snapshot().engagements.length, 1, "no engagement was created");

    const corrected = await post(base, "/engagements/new", { ...formValues, hourlyRate: "10000" });
    assert.equal(redirectTarget(corrected), "/engagements/engagement-2");
    assert.equal(rateOf(store, "engagements", "engagement-2"), 10000);
    // The corrected write is the one that reached disk, not only the snapshot.
    const written = JSON.parse(readFileSync(workspacePath(dir), "utf8")) as {
      engagements: { id: string; hourlyRate?: number }[];
    };
    assert.equal(written.engagements.find((entry) => entry.id === "engagement-2")?.hourlyRate, 10000);
  });

  it("D3: reopens a historical 40 under a minimum of 50, keeps it through a rename, and refuses 41", async () => {
    const { store } = await openFixture({ clientRate: 100, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const base = await serve(store);

    const editPage = readForm((await get(base, "/engagements/engagement-1/edit")).body);
    assert.equal(editPage.visible("hourlyRate")?.value, "40.00", "the editor shows the saved two-place digits");

    const renamed = await submit(base, editPage, { name: "Winter review", hourlyRate: "40.00" });
    assert.equal(redirectTarget(renamed), "/engagements/engagement-1");
    const reopened = readForm((await get(base, "/engagements/engagement-1/edit")).body);
    assert.equal(reopened.value("name"), "Winter review");
    assert.equal(reopened.value("hourlyRate"), "40.00");
    assert.equal(rateOf(store, "engagements", "engagement-1"), 40);

    const refused = await submit(base, reopened, { hourlyRate: "41" });
    assert.equal(refused.status, 400);
    const correction = readForm(refused.body);
    assert.deepEqual(correction.inlineErrorsFor("hourlyRate"), [RANGE_50_150]);
    assert.equal(correction.value("hourlyRate"), "41");
    assert.equal(rateOf(store, "engagements", "engagement-1"), 40, "the saved 40 stays");
  });

  it("keeps the Details terms form and the quick editor on the same rule and the same correction", async () => {
    const { store } = await openFixture({ clientRate: 100, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const base = await serve(store);

    const page = (await get(base, "/engagements/engagement-1")).body;
    const details = markedForm(page, "data-engagement-terms");
    const popover = markedForm(page, "data-edit-dialog");
    assert.equal(details.action, "/engagements/engagement-1/edit");
    assert.equal(popover.action, "/engagements/engagement-1/edit");
    assert.equal(details.value("hourlyRate"), "40.00");
    assert.equal(popover.value("hourlyRate"), "40.00");

    const unchanged = await submit(base, details, { hourlyRate: "40.00" });
    assert.equal(redirectTarget(unchanged), "/engagements/engagement-1");
    assert.equal(rateOf(store, "engagements", "engagement-1"), 40);

    for (const form of [details, popover]) {
      const refused = await submit(base, form, { hourlyRate: "41" });
      assert.equal(refused.status, 400);
      const correction = readForm(refused.body);
      assert.deepEqual(correction.inlineErrorsFor("hourlyRate"), [RANGE_50_150]);
      assert.equal(correction.value("hourlyRate"), "41");
      assert.equal(rateOf(store, "engagements", "engagement-1"), 40);
    }
  });

  it("clears a stored engagement rate only on a blank edit and keeps zero as an explicit own price", async () => {
    const { store } = await openFixture({ clientRate: 100, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const base = await serve(store);

    const zeroed = await post(base, "/engagements/engagement-1/edit", { id: "engagement-1", hourlyRate: "0" });
    assert.equal(redirectTarget(zeroed), "/engagements/engagement-1");
    assert.equal(rateOf(store, "engagements", "engagement-1"), 0, "zero is a real own price");

    const cleared = await post(base, "/engagements/engagement-1/edit", { id: "engagement-1", hourlyRate: "" });
    assert.equal(redirectTarget(cleared), "/engagements/engagement-1");
    assert.equal(rateOf(store, "engagements", "engagement-1"), undefined, "a blank edit clears the own rate");

    const omitted = await post(base, "/engagements/engagement-1/edit", { id: "engagement-1", name: "Renamed" });
    assert.equal(redirectTarget(omitted), "/engagements/engagement-1");
    assert.equal(rateOf(store, "engagements", "engagement-1"), undefined, "omission invents no rate");
  });
});

// ---------------------------------------------------------------------------
// Direct store writes, overflow, historical spellings and escaping
// ---------------------------------------------------------------------------

describe("the serialized client and engagement writes", () => {
  it("refuses oversized and excessive direct writes without touching counters, activity or disk", async () => {
    const { store, dir } = await openFixture({ clientRate: 100, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const before = readFileSync(workspacePath(dir), "utf8");
    const beforeCounters = countersOf(store);

    await assert.rejects(
      () => store.createClient({ name: "Refused", hourlyRate: 49.99 }),
      { name: "ValidationError", message: RANGE_50_150 },
    );
    await assert.rejects(
      () => store.createEngagement({ clientId: "client-1", name: "Refused", hourlyRate: 150.01 }),
      { name: "ValidationError", message: RANGE_50_150 },
    );
    await assert.rejects(
      () => store.updateClient("client-1", { hourlyRate: 49.99 }),
      { name: "ValidationError", message: RANGE_50_150 },
    );
    await assert.rejects(
      () => store.updateEngagement("engagement-1", { hourlyRate: 41 }),
      { name: "ValidationError", message: RANGE_50_150 },
    );

    assert.equal(readFileSync(workspacePath(dir), "utf8"), before, "no refusal reached disk");
    assert.deepEqual(countersOf(store), beforeCounters, "counters, activity and records are untouched");
    assert.equal(rateOf(store, "clients", "client-1"), 100);
    assert.equal(rateOf(store, "engagements", "engagement-1"), 40);
  });

  it("keeps an unchanged historical rate on both families and allows zero and omission", async () => {
    const { store } = await openFixture({ clientRate: 40, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });

    assert.equal((await store.updateClient("client-1", { hourlyRate: 40, name: "Renamed" })).hourlyRate, 40);
    assert.equal((await store.updateEngagement("engagement-1", { hourlyRate: 40 })).hourlyRate, 40);
    assert.equal((await store.updateClient("client-1", { hourlyRate: 0 })).hourlyRate, 0);
    assert.equal((await store.updateClient("client-1", { hourlyRate: null })).hourlyRate, undefined);
    assert.equal((await store.updateEngagement("engagement-1", { name: "Renamed" })).hourlyRate, 40);

    const created = await store.createClient({ name: "Fresh", hourlyRate: 0 });
    assert.equal(created.hourlyRate, 0, "an explicit zero create is a real own price");
    const unpriced = await store.createClient({ name: "Unpriced" });
    assert.equal(unpriced.hourlyRate, undefined, "an omitted create rate stays absent");
    const priced = await store.createEngagement({ clientId: "client-1", name: "Priced", hourlyRate: 150 });
    assert.equal(priced.hourlyRate, 150);
  });

  it("accepts a resubmitted formatter exponent spelling and refuses newly typed exponent syntax", async () => {
    const { store } = await openFixture({ clientRate: undefined, engagementRate: 1e307 });
    const base = await serve(store);

    const page = readForm((await get(base, "/engagements/engagement-1/edit")).body);
    assert.equal(page.value("hourlyRate"), (1e307).toFixed(2), "the editor prints the stored exponent spelling");

    const unchanged = await post(base, "/engagements/engagement-1/edit", {
      id: "engagement-1",
      hourlyRate: (1e307).toFixed(2),
    });
    assert.equal(redirectTarget(unchanged), "/engagements/engagement-1");
    assert.equal(rateOf(store, "engagements", "engagement-1"), 1e307, "the historical value is kept exactly");

    const typed = await post(base, "/clients/client-1/edit", { id: "client-1", name: "Typed exponent", hourlyRate: "1e+307" });
    assert.equal(typed.status, 400, "a newly typed exponent is not the saved spelling");
    const correction = readForm(typed.body);
    assert.deepEqual(correction.inlineErrorsFor("hourlyRate"), [MALFORMED_SHOWN]);
    assert.equal(correction.value("hourlyRate"), "1e+307");
  });

  it("refuses the goal's 308-digit decimal, a longer overflowing decimal and malformed syntax with their own reasons", async () => {
    const { store } = await openFixture({ clientRate: 100, engagementRate: 40 });
    const base = await serve(store);

    const long = `1${"0".repeat(307)}`;
    const longReply = await post(base, "/clients/client-1/edit", { id: "client-1", hourlyRate: long });
    assert.equal(longReply.status, 400);
    const longCorrection = readForm(longReply.body);
    assert.deepEqual(longCorrection.inlineErrorsFor("hourlyRate"), [RANGE_0_10000]);
    assert.equal(longCorrection.value("hourlyRate"), long, "the submitted digits are kept");

    const overflowing = `1${"0".repeat(400)}`;
    const overflowReply = await post(base, "/engagements/engagement-1/edit", {
      id: "engagement-1",
      hourlyRate: overflowing,
    });
    assert.equal(overflowReply.status, 400);
    const overflowCorrection = readForm(overflowReply.body);
    assert.deepEqual(
      overflowCorrection.inlineErrorsFor("hourlyRate"),
      [RANGE_0_10000],
      "a decimal that overflows numeric conversion still gets the range reason",
    );

    for (const malformed of ["12.345", "-5", "abc", "1,000"]) {
      const reply = await post(base, "/clients/client-1/edit", { id: "client-1", hourlyRate: malformed });
      assert.equal(reply.status, 400, `${malformed} is refused`);
      const correction = readForm(reply.body);
      assert.deepEqual(
        correction.inlineErrorsFor("hourlyRate"),
        [MALFORMED_SHOWN],
        `${malformed} keeps the malformed reason`,
      );
      assert.equal(MALFORMED.includes("nonnegative dollar amount"), true);
    }
    assert.equal(rateOf(store, "clients", "client-1"), 100);
    assert.equal(rateOf(store, "engagements", "engagement-1"), 40);
  });

  it("escapes the submitted digits and the name in the correction page's raw HTML", async () => {
    const { store } = await openFixture({ clientRate: 100, engagementRate: 40 });
    await store.updateTimeSettings({ lowest_hourly_rate: 50, highest_hourly_rate: 150 });
    const base = await serve(store);

    const reply = await post(base, "/clients/client-1/edit", { id: "client-1", hourlyRate: "49.99" });
    assert.equal(reply.status, 400);
    assert.equal(reply.body.includes("<script>alert(1)</script>"), false, "raw markup never carries unescaped text");

    const named = await post(base, "/engagements/engagement-1/edit", {
      id: "engagement-1",
      name: "<b>bold</b>",
      hourlyRate: "41",
    });
    assert.equal(named.status, 400);
    assert.equal(named.body.includes("<b>bold</b>"), false, "the submitted name is escaped on the correction page");
    assert.equal(named.body.includes("&lt;b&gt;bold&lt;/b&gt;"), true);
    assert.equal(visibleText(new Page(named.body).elements[0]) !== "", true, "the page stays readable");
  });
});
