/**
 * The shared worked-minute and hourly-rate limits on the ordinary manual-entry
 * creation path: D2, draft submissions, malformed and overflowing numeric
 * strings, maximum-safe minutes, the 308-digit rate, placement precedence and
 * field-specific corrections, read through the form reader and the committed
 * workspace bytes.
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
  const dir = mkdtempSync(join(tmpdir(), "time-create-limits-"));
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

/** A fresh temporary store and registered server, seeded with limits when given. */
async function startApp(
  options: { readonly lowest?: number; readonly highest?: number } = {},
): Promise<{ readonly store: Store; readonly origin: string; readonly directory: string }> {
  const directory = tempDir();
  const store = await openStore(directory);
  stores.push(store);
  await store.createClient({ name: "Northwind Advisory" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Spring Planning Review",
    hourlyRate: 80,
    roundingRule: "quarter_hour",
  });
  await store.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
  if (options.lowest !== undefined) {
    await store.updateTimeSettings({
      lowest_hourly_rate: options.lowest,
      ...(options.highest === undefined ? {} : { highest_hourly_rate: options.highest }),
    });
  }
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  servers.push(server);
  return { store, origin: server.origin, directory };
}

/** One confirmed manual submission of the D2 shape with overridable controls. */
function entryForm(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    clientId: "client-1",
    engagementId: "engagement-1",
    date: "2026-12-22",
    minutes: "30",
    kind: "prep",
    type: "billable",
    description: "Outline",
    rate: "80.00",
    action: "confirm",
    ...overrides,
  };
}

/** The stored ledger entries read back from the committed workspace document. */
function savedEntries(dir: string): Record<string, unknown>[] {
  return (JSON.parse(readFileSync(storePath(dir), "utf8")) as { timeEntries: Record<string, unknown>[] }).timeEntries;
}


/** The refusal's one manual editor scope. */
function editorOf(page: Page): PageElement {
  const matches = page
    .withAttr("data-time-editor")
    .filter((element) => element.tag === "form" && attrOf(element, "data-mode") === "manual");
  assert.equal(matches.length, 1, "the refusal serves one manual editor");
  return matches[0]!;
}

/** One visible control of the editor through its data hook and submitted name. */
function controlOf(page: Page, name: string): PageElement {
  const scope = editorOf(page);
  const control = page
    .descendants(scope)
    .find((element) => attrOf(element, "name") === name);
  assert.ok(control !== undefined, `the editor shows a ${name} control`);
  return control;
}

/** One control's submitted value as a browser renders it. */
function valueOf(page: Page, name: string): string {
  const control = controlOf(page, name);
  if (control.tag === "select") {
    const chosen = page
      .descendants(control)
      .find((option) => option.attrs.some((entry) => entry.name === "selected"));
    return chosen === undefined ? "" : attrOf(chosen, "value");
  }
  return attrOf(control, "value");
}

/** The visible reason a control's accessible description names. */
function reasonOf(page: Page, name: string): string {
  const control = controlOf(page, name);
  const tokens = attrOf(control, "aria-describedby").split(/\s+/).filter((token) => token !== "");
  assert.ok(tokens.length > 0, `${name} carries an accessible description`);
  const texts = tokens.map((token) => visibleText(page.byId(token))).filter((text) => text !== "");
  return texts[texts.length - 1] ?? "";
}

/** True when a control is marked invalid. */
function invalidOf(page: Page, name: string): boolean {
  return attrOf(controlOf(page, name), "aria-invalid") === "true";
}

/** The one summary alert a refusal shows. */
function alertOf(page: Page): string {
  const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
  assert.equal(alerts.length, 1, "the refusal shows one summary alert");
  return visibleText(alerts[0]);
}

describe("shared limits on POST /new/time-entry", () => {
  it("D2: refuses 1441 minutes with the shared message, keeps the editor, then saves 1440 minutes", async () => {
    const { store, origin, directory } = await startApp();
    const before = readFileSync(storePath(directory), "utf8");
    const snapshotBefore = JSON.stringify(store.snapshot());
    const refused = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ minutes: "1441" }),
    });
    assert.equal(refused.status, 400, "an excessive duration is refused with the correction form");
    const page = new Page(refused.body);
    const form = editorOf(page);
    assert.equal(attrOf(editorOf(page), "action"), "/new/time-entry", "the correction posts at the manual entry form");
    assert.equal(invalidOf(page, "minutes"), true, "Minutes is marked invalid");
    assert.equal(
      reasonOf(page, "minutes"),
      "Enter 1 to 1440 whole minutes (24 hours maximum).",
      "the shared duration message is associated with Minutes",
    );
    assert.equal(valueOf(page, "minutes"), "1441", "the submitted minutes survive the refusal");
    assert.equal(valueOf(page, "rate"), "80.00", "the submitted rate text survives the refusal");
    assert.equal(valueOf(page, "description"), "Outline", "the submitted description survives the refusal");
    assert.equal(valueOf(page, "kind"), "prep", "the submitted kind survives the refusal");
    assert.equal(valueOf(page, "clientId"), "client-1", "the submitted client stays selected");
    assert.equal(valueOf(page, "engagementId"), "engagement-1", "the submitted engagement stays selected");
    assert.match(alertOf(page), /Enter 1 to 1440 whole minutes \(24 hours maximum\)\./, "the alert states the shared reason once");
    assert.equal(savedEntries(directory).length, 0, "the ledger stays empty");
    assert.equal(readFileSync(storePath(directory), "utf8"), before, "the refused write changes no committed byte");
    assert.equal(JSON.stringify(store.snapshot()), snapshotBefore, "the snapshot is unchanged");

    const saved = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ minutes: "1440" }),
    });
    assert.equal(saved.status, 303, "1440 minutes is the inclusive maximum");
    assert.equal(saved.headers.location, "/time");
    const entries = savedEntries(directory);
    assert.equal(entries.length, 1, "exactly one entry is stored");
    assert.equal(entries[0]!["id"], "time-1");
    assert.equal(entries[0]!["minutes"], 1440);
    assert.equal(entries[0]!["state"], "confirmed");
  });

  it("refuses a zero-minute draft and an explicit rate below the configured minimum, keeping every field", async () => {
    const { store, origin, directory } = await startApp({ lowest: 50, highest: 150 });
    const before = readFileSync(storePath(directory), "utf8");
    const zero = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ minutes: "0", action: "draft" }),
    });
    assert.equal(zero.status, 400, "zero minutes is refused on a draft too");
    const zeroPage = new Page(zero.body);
    const zeroForm = editorOf(zeroPage);
    assert.equal(
      reasonOf(zeroPage, "minutes"),
      "minutes must be a whole number of at least 1.",
      "zero is not complete digits, so the typed parse reason stands",
    );
    assert.equal(valueOf(zeroPage, "minutes"), "0", "the literal zero is retained");
    const submits = zeroPage
      .descendants(editorOf(zeroPage))
      .filter((element) => element.tag === "button" && attrOf(element, "name") === "action")
      .map((element) => attrOf(element, "value"));
    assert.deepEqual(submits, ["confirm", "draft"], "both submit actions remain offered");
    assert.equal(savedEntries(directory).length, 0, "no draft is stored");

    const below = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ rate: "49.99" }),
    });
    assert.equal(below.status, 400, "a price below the configured minimum is refused");
    const belowPage = new Page(below.body);
    const belowForm = editorOf(belowPage);
    assert.equal(invalidOf(belowPage, "rate"), true, "Rate is marked invalid");
    assert.equal(
      reasonOf(belowPage, "rate"),
      "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.",
      "the shared rate bounds message is associated with Rate",
    );
    assert.equal(valueOf(belowPage, "rate"), "49.99", "the submitted rate text is kept");
    assert.equal(valueOf(belowPage, "minutes"), "30");
    assert.equal(valueOf(belowPage, "description"), "Outline");
    assert.equal(savedEntries(directory).length, 0, "the ledger stays empty");
    assert.equal(readFileSync(storePath(directory), "utf8"), before, "the refusal changes no committed byte");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0);

    const above = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ rate: "150.01" }),
    });
    assert.equal(above.status, 400, "a price above the configured maximum is refused");
    assert.equal(
      reasonOf(new Page(above.body), "rate"),
      "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.",
    );
  });

  it("keeps malformed numeric strings refused by the parser while overflowing digits reach the shared limits", async () => {
    const { origin, directory } = await startApp({ lowest: 50, highest: 150 });
    for (const malformed of ["abc", "-5", "12.345", "1e3", "10.", "0", "01"]) {
      const reply = await send(origin, {
        method: "POST",
        path: "/new/time-entry",
        form: entryForm({ minutes: malformed }),
      });
      assert.equal(reply.status, 400, `${malformed} is refused`);
      assert.equal(
        reasonOf(new Page(reply.body), "minutes"),
        "minutes must be a whole number of at least 1.",
        `${malformed} keeps its malformed-input reason`,
      );
    }
    const overflowing = `${"9".repeat(400)}`;
    const huge = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ minutes: overflowing }),
    });
    assert.equal(huge.status, 400, "digits beyond the safe integer domain are refused as excessive");
    const hugePage = new Page(huge.body);
    const hugeForm = editorOf(hugePage);
    assert.equal(
      reasonOf(hugePage, "minutes"),
      "Enter 1 to 1440 whole minutes (24 hours maximum).",
      "the shared range message, not the malformed one, answers an excessive duration",
    );
    assert.equal(valueOf(hugePage, "minutes"), overflowing, "the original submitted digits are retained");

    const maxSafe = String(Number.MAX_SAFE_INTEGER);
    const maxSafeReply = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ minutes: maxSafe }),
    });
    assert.equal(maxSafeReply.status, 400, "the maximum safe integer exceeds the duration ceiling");
    assert.equal(
      reasonOf(new Page(maxSafeReply.body), "minutes"),
      "Enter 1 to 1440 whole minutes (24 hours maximum).",
    );

    const longRate = `1${"0".repeat(307)}`;
    const hugeRate = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ rate: longRate }),
    });
    assert.equal(hugeRate.status, 400, "the 308-digit rate is refused as excessive");
    const ratePage = new Page(hugeRate.body);
    const rateForm = editorOf(ratePage);
    assert.equal(
      reasonOf(ratePage, "rate"),
      "Enter an hourly rate from $50.00 to $150.00, or $0.00 for unpaid work.",
      "the shared range message answers an overflowing finite rate",
    );
    assert.equal(valueOf(ratePage, "rate"), longRate, "the submitted digits are retained");
    assert.equal(savedEntries(directory).length, 0, "every refusal leaves the ledger empty");
  });

  it("accepts an explicit zero, an omitted inherited rate inside the bounds and a rate equal to the ceiling", async () => {
    const { origin, directory } = await startApp({ lowest: 50, highest: 150 });
    const zero = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ rate: "0", date: "2026-12-20" }),
    });
    assert.equal(zero.status, 303, "zero keeps an unpaid entry regardless of the minimum");
    const inherited = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ rate: "", minutes: "60" }),
    });
    assert.equal(inherited.status, 303, "an omitted rate inherits the engagement's 80, inside the bounds");
    const ceiling = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ rate: "150", minutes: "60", action: "draft" }),
    });
    assert.equal(ceiling.status, 303, "the inclusive ceiling is accepted");
    const entries = savedEntries(directory);
    assert.equal(entries.length, 3, "three entries are stored");
    assert.equal(entries[0]!["rate"], 0, "the explicit zero is stored on rate");
    assert.equal("inheritedRate" in entries[0]!, false, "an explicit override stores no inherited basis");
    assert.equal("rate" in entries[1]!, false, "an inherited manual entry stores no explicit rate");
    assert.equal(entries[1]!["inheritedRate"], 80, "the inherited basis is the engagement rate");
    assert.equal(entries[2]!["rate"], 150, "the inclusive ceiling is stored verbatim");
    assert.equal(entries[2]!["state"], "draft");
  });

  it("keeps placement precedence ahead of the shared limits inside the queued create", async () => {
    const { store, origin, directory } = await startApp({ lowest: 50, highest: 150 });
    const foreign = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ engagementId: "engagement-99", minutes: "1441" }),
    });
    assert.equal(foreign.status, 400, "an unavailable engagement is refused first");
    const foreignPage = new Page(foreign.body);
    const foreignForm = editorOf(foreignPage);
    assert.equal(
      reasonOf(foreignPage, "engagementId"),
      "Choose an engagement for this client.",
      "the placement correction precedes the duration refusal",
    );
    assert.equal(valueOf(foreignPage, "minutes"), "1441", "the submitted minutes survive the placement refusal");
    assert.equal(valueOf(foreignPage, "rate"), "80.00", "the submitted rate survives the placement refusal");
    assert.equal(savedEntries(directory).length, 0, "nothing is stored");

    const counted = await send(origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ projectId: "project-1", minutes: "1441" }),
    });
    assert.equal(counted.status, 400, "a valid placement with excessive minutes reaches the duration limit");
    const countedPage = new Page(counted.body);
    const countedForm = editorOf(countedPage);
    assert.equal(
      reasonOf(countedPage, "minutes"),
      "Enter 1 to 1440 whole minutes (24 hours maximum).",
    );
    assert.equal(valueOf(countedPage, "projectId"), "project-1", "the submitted project is kept");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");
  });
});

describe("shared ceiling on an inherited historical rate", () => {
  it("refuses a manual inherit above the absolute ceiling with the guidance and stores nothing", async () => {
    const dir = tempDir();
    const document = {
      schemaVersion: 7,
      clients: [
        { id: "client-1", name: "Northwind", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
      ],
      engagements: [
        { id: "engagement-1", clientId: "client-1", name: "Legacy", objectives: "", status: "active", hourlyRate: 20000, roundingRule: "none" },
      ],
      projects: [],
      tasks: [],
      items: [],
      meetings: [],
      transcripts: [],
      activity: [{ id: 1, at: "2026-12-18T12:00:00.000Z", action: "create", targetKind: "engagement", targetId: "engagement-1" }],
      nextActivityId: 2,
      settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
      timeEntries: [],
      runningTimer: null,
      nextIds: { clients: 2, engagements: 2, timeEntries: 1 },
    };
    const text = `${JSON.stringify(document, null, 2)}\n`;
    writeFileSync(storePath(dir), text, "utf8");
    const store = await openStore(dir);
    stores.push(store);
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    servers.push(server);
    const before = readFileSync(storePath(dir), "utf8");
    const refused = await send(server.origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ rate: "" }),
    });
    assert.equal(refused.status, 400, "an inherited price above the ceiling is refused");
    const page = new Page(refused.body);
    const form = editorOf(page);
    assert.match(
      alertOf(page),
      /Enter an hourly rate from \$0\.00 to \$10,000\.00\. Correct the inherited rate or enter an override\./,
      "the shared refusal keeps its guidance",
    );
    assert.equal(valueOf(page, "rate"), "", "the field stays empty so an override can be entered");
    assert.equal(valueOf(page, "minutes"), "30", "the submitted minutes survive");
    assert.equal(readFileSync(storePath(dir), "utf8"), before, "no byte is committed");
    assert.equal(savedEntries(dir).length, 0, "the ledger stays empty");

    const overridden = await send(server.origin, {
      method: "POST",
      path: "/new/time-entry",
      form: entryForm({ rate: "80" }),
    });
    assert.equal(overridden.status, 303, "an explicit override under the ceiling saves the entry");
    assert.equal(savedEntries(dir)[0]!["rate"], 80);
  });
});
