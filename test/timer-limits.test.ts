/**
 * The shared duration limit on timer-derived writes through the registered
 * server: D1 (a 25-hour stop refused, the retained session and the correction
 * form retried with an earlier local end) and D3 (an overlong stored timer
 * draft whose corrected end is refused with earlier-end guidance and then
 * saved at exactly 1440 active minutes with its original start retained).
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
import { FormPage } from "./form-page.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";

/** The one stop correction form a refused stop page serves. */
function stopForm(html: string): FormPage {
  const page = new Page(html);
  const forms = page.elements.filter(
    (element) =>
      element.tag === "form" &&
      attrOf(element, "action") === "/time/timer/stop" &&
      page.descendants(element).some((child) => attrOf(child, "name") === "description"),
  );
  assert.equal(forms.length, 1, "the refused stop page serves one stop correction form");
  return new FormPage(page, forms[0]!);
}

/** The visible correction text a control's own accessible description names. */
function reasonOf(page: Page, form: FormPage, name: string): string {
  const control = form.controls.find((candidate) => candidate.name === name);
  assert.ok(control !== undefined, `the form shows a ${name} control`);
  const tokens = control.describedBy.filter((token) => token !== "");
  return tokens.map((token) => visibleText(page.byId(token))).join(" ");
}

/** The entry editor form of one refused correction page. */
function entryForm(html: string): { readonly page: Page; readonly element: PageElement } {
  const page = new Page(html);
  const forms = page.elements.filter(
    (element) => element.tag === "form" && attrOf(element, "action") === "/time/time-1",
  );
  assert.equal(forms.length, 1, "the refused entry page serves one editor form");
  return { page, element: forms[0]! };
}

/** One control of an entry editor form by its submitted name. */
function entryControl(page: Page, element: PageElement, name: string): PageElement {
  const found = page.descendants(element).filter((child) => attrOf(child, "name") === name);
  assert.equal(found.length, 1, `the editor carries one ${name} control`);
  return found[0]!;
}

/** The visible correction an entry control's accessible description names. */
function entryReason(page: Page, element: PageElement, name: string): string {
  const control = entryControl(page, element, name);
  const tokens = attrOf(control, "aria-describedby").split(/\s+/).filter((token) => token !== "");
  return tokens.map((token) => visibleText(page.byId(token))).join(" ");
}

const roots: string[] = [];
const stores: Store[] = [];
const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of stores) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "timer-limits-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  origin: string,
  options: { readonly method?: string; readonly path?: string; readonly form?: Record<string, string> } = {},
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
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** One mutable UTC clock shared by the store, the route clock and the request clock. */
function clockOf(start: string): { readonly now: () => Date; set(instant: string): void } {
  let instant = Date.parse(start);
  return {
    now: () => new Date(instant),
    set(instantText: string) {
      instant = Date.parse(instantText);
    },
  };
}

async function startApp(
  dir: string,
  clock: { readonly now: () => Date },
): Promise<{ readonly store: Store; readonly origin: string }> {
  const store = await openStore(dir, { now: clock.now });
  stores.push(store);
  const routes = registerRoutes(store, { now: clock.now });
  const server = await startServer({ store, port: 0, routes, now: clock.now });
  servers.push(server);
  return { store, origin: server.origin };
}

/** A schema-7 document holding one client, one engagement and no entries. */
function emptyDocument(): Record<string, unknown> {
  return {
    schemaVersion: 7,
    clients: [
      { id: "client-1", name: "Acme", background: "", contacts: "", stakeholders: "", requirements: "", objectives: "" },
    ],
    engagements: [
      { id: "engagement-1", clientId: "client-1", name: "Retainer", objectives: "", status: "active", hourlyRate: 100, roundingRule: "quarter_hour" },
    ],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
    transcripts: [],
    activity: [],
    nextActivityId: 1,
    settings: { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "" },
    timeEntries: [],
    runningTimer: null,
    nextIds: { clients: 2, engagements: 2, projects: 1, timeEntries: 1 },
  };
}

describe("duration limits on timer-derived writes", () => {
  it("D1: refuses a 25-hour stop, keeps the session and ledger, and retries through its correction form", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(emptyDocument()), "utf8");
    const clock = clockOf("2026-12-21T09:00:00.000Z");
    const { store, origin } = await startApp(dir, clock);

    await store.startTimer({ engagementId: "engagement-1", kind: "research", note: "" });
    const startedAt = store.getRunningTimer(clock.now())?.startedAt;
    assert.equal(startedAt, "2026-12-21T09:00:00.000Z", "the session records the canonical start");

    clock.set("2026-12-22T10:00:00.000Z");
    const before = readFileSync(join(dir, "workspace.json"), "utf8");
    const refused = await send(origin, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt: startedAt ?? "", description: "Planning" },
    });
    assert.equal(refused.status, 400, "the overlong stop answers 400");
    assert.equal(
      refused.body.includes(
        "Enter 1 to 1440 whole minutes (24 hours maximum). Choose an earlier end time to stop this timer.",
      ),
      true,
      "the refusal carries the shared range and the earlier-end guidance",
    );

    assert.equal(store.getRunningTimer(clock.now())?.startedAt, "2026-12-21T09:00:00.000Z");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0, "the ledger stays empty");
    assert.equal(readFileSync(join(dir, "workspace.json"), "utf8"), before, "no byte is committed");

    const form = stopForm(refused.body);
    assert.equal(form.action, "/time/timer/stop", "the correction posts to the guarded stop route");
    const byName = new Map(form.controls.map((control) => [control.name, control]));
    assert.equal(byName.get("startedAt")?.value, startedAt, "the correction retains the original session");
    assert.equal(byName.get("description")?.value, "Planning", "the correction retains the description");
    assert.equal(byName.get("endTime")?.invalid, true, "the end control is marked invalid");
    assert.equal(
      reasonOf(form.page, form, "endTime"),
      "Enter 1 to 1440 whole minutes (24 hours maximum). Choose an earlier end time to stop this timer.",
      "the end control describes the shared refusal",
    );

    const retry = Object.fromEntries(
      form.controls
        .filter((control) => control.name !== "")
        .map((control) => [control.name, control.value]),
    );
    const saved = await send(origin, {
      method: "POST",
      path: "/time/timer/stop",
      form: { ...retry, endDate: "2026-12-22", endTime: "09:00" },
    });
    assert.equal(saved.status, 303, "the corrected stop redirects");
    assert.equal(saved.headers["location"], "/time/time-1", "to the saved entry page");
    const entries = store.snapshot().timeEntries ?? [];
    assert.equal(entries.length, 1, "one draft is saved");
    assert.equal(entries[0]?.id, "time-1");
    assert.equal(entries[0]?.minutes, 1440, "exactly 1440 minutes");
    assert.equal(entries[0]?.description, "Planning", "with the submitted description");
    assert.equal(store.getRunningTimer(clock.now()), null, "the timer is cleared");
  });

  it("D3: refuses an overlong end correction and saves exactly 1440 minutes at the earlier end", async () => {
    const dir = tempDir();
    const document = emptyDocument();
    document["timeEntries"] = [
      {
        id: "time-1",
        date: "2026-12-21",
        clientId: "client-1",
        engagementId: "engagement-1",
        minutes: 1560,
        kind: "research",
        type: "billable",
        rate: 100,
        roundingRule: "quarter_hour",
        description: "Long run",
        invoiceNumber: "",
        state: "draft",
        source: "timer",
        startedAt: "2026-12-21T09:00:00.000Z",
        endedAt: "2026-12-22T11:00:00.000Z",
        originalEndedAt: "2026-12-22T11:00:00.000Z",
        pauseHistory: [],
      },
    ];
    document["nextIds"] = { clients: 2, engagements: 2, projects: 1, timeEntries: 2 };
    writeFileSync(join(dir, "workspace.json"), JSON.stringify(document), "utf8");
    const clock = clockOf("2026-12-22T12:00:00.000Z");
    const { store, origin } = await startApp(dir, clock);
    assert.equal((store.snapshot().timeEntries ?? [])[0]?.minutes, 1560, "the stored draft has 1560 minutes");

    const before = readFileSync(join(dir, "workspace.json"), "utf8");
    const refused = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", endDate: "2026-12-22", endTime: "10:00" },
    });
    assert.equal(refused.status, 400, "the overlong correction answers 400");
    assert.equal(
      refused.body.includes("Enter 1 to 1440 whole minutes (24 hours maximum). Choose an earlier end time."),
      true,
      "the correction carries earlier-end guidance",
    );
    assert.equal(readFileSync(join(dir, "workspace.json"), "utf8"), before, "the draft is preserved");
    const form = entryForm(refused.body);
    assert.equal(attrOf(entryControl(form.page, form.element, "endTime"), "value"), "10:00", "the attempted end is retained");
    assert.equal(attrOf(entryControl(form.page, form.element, "endTime"), "aria-invalid"), "true", "the end control is marked invalid");
    assert.equal(
      entryReason(form.page, form.element, "endTime"),
      "Enter 1 to 1440 whole minutes (24 hours maximum). Choose an earlier end time.",
      "the end control describes the earlier-end refusal",
    );

    const saved = await send(origin, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", endDate: "2026-12-22", endTime: "09:00" },
    });
    assert.equal(saved.status, 303, "the earlier end is saved");
    const entry = (store.snapshot().timeEntries ?? [])[0];
    assert.equal(entry?.minutes, 1440, "1440 active minutes are stored");
    assert.equal(entry?.startedAt, "2026-12-21T09:00:00.000Z", "the original start is retained");
  });
});
