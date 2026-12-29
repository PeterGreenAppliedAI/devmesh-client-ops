/**
 * Structured entry and timer diagnostics: the record-field and timer-field
 * reasons the entry validators, timer arithmetic and store attach, and the
 * instructions the Time pages show from those reasons when a refusal message
 * has been reworded.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { ValidationError } from "../src/model.ts";
import { startServer, type Routes, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import {
  parseTimeEntry,
  validateTimeEntryCreate,
  validateTimeEntryEdit,
} from "../src/time-entries.ts";
import { activeMilliseconds, stopDetails } from "../src/timer-math.ts";
import { FormPage, readForm } from "./form-page.ts";
import { Page, attrOf, visibleText } from "./page-reader.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(() => {
  for (const server of servers) void server.close();
  for (const store of opened) void store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-entry-diagnostics-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  base: string,
  options: { method?: string; path?: string; form?: Record<string, string> } = {},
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
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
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

/** A mutable UTC clock over Friday 18 December 2026. */
interface Clock {
  now: () => Date;
  set(instant: string): void;
}

function clock(start = "2026-12-18T09:00:00.000Z"): Clock {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    set(instant: string) {
      current = Date.parse(instant);
    },
  };
}

/** Rewrite only the caught error's message, keeping its diagnostic. */
function rewrite<T>(method: keyof Store, message: string): (target: Store) => Store {
  return (target) =>
    new Proxy(target, {
      get(object, property, receiver) {
        if (property === method) {
          return async (...args: unknown[]) => {
            try {
              return await (object[property] as (...inner: unknown[]) => Promise<unknown>).apply(object, args);
            } catch (error) {
              if (error instanceof Error) error.message = message;
              throw error;
            }
          };
        }
        const value = Reflect.get(object, property, receiver) as unknown;
        return typeof value === "function" ? (value as (...inner: unknown[]) => unknown).bind(object) : value;
      },
    });
}

interface App {
  readonly store: Store;
  readonly base: string;
  readonly clock: Clock;
}

/** One store, an optional message-rewriting proxy and one registered server. */
async function startApp(rewriteMethod?: { readonly method: keyof Store; readonly message: string }): Promise<App> {
  const tick = clock();
  const store = await openStore(tempDir(), { now: tick.now });
  opened.push(store);
  const served = rewriteMethod === undefined ? store : rewrite(rewriteMethod.method, rewriteMethod.message)(store);
  const routes: Routes = registerRoutes(served, { now: tick.now });
  const server = await startServer({ store: served, port: 0, routes, now: tick.now });
  servers.push(server);
  return { store, base: server.origin, clock: tick };
}

/** North / Build / Launch, leaving the ledger empty. */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
}

/** A valid raw stored entry, edited by each caller as needed. */
function storedRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "time-1",
    date: "2026-12-18",
    clientId: "client-1",
    engagementId: "engagement-1",
    minutes: 30,
    kind: "prep",
    type: "billable",
    roundingRule: "quarter_hour",
    description: "Planning",
    invoiceNumber: "",
    state: "draft",
    source: "manual",
    inheritedRate: 100,
    ...overrides,
  };
}

/** The one correction form a refused Time page renders, read through the shared reader. */
function correctionForm(html: string): FormPage {
  const page = new Page(html);
  const forms = page.elements.filter(
    (element) => element.tag === "form" && element.attrs.some((entry) => entry.name === "data-form"),
  );
  assert.equal(forms.length, 1, "the correction page renders one shared form");
  return new FormPage(page, forms[0]);
}

/** One alert's visible text. */
function alertOf(html: string): string {
  const page = new Page(html);
  const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
  assert.equal(alerts.length, 1, "the refusal shows one alert");
  return visibleText(alerts[0]);
}

/** Every list item the one alert shows. */
function alertItems(html: string): readonly string[] {
  const page = new Page(html);
  const alert = page.elements.find((element) => attrOf(element, "role") === "alert");
  assert.ok(alert !== undefined, "the refusal shows an alert");
  return page.descendants(alert).filter((element) => element.tag === "li").map((item) => visibleText(item));
}

describe("entry record-field diagnostics", () => {
  it("attaches the date identity and invalid_date to create, edit and parse paths", () => {
    const cases: readonly [unknown, string][] = [
      ["2026-02-30", "must be a real calendar date"],
      ["18-12-2026", "must be a YYYY-MM-DD date"],
    ];
    for (const [date, suffix] of cases) {
      assert.throws(
        () =>
          validateTimeEntryCreate({
            clientId: "client-1",
            engagementId: "engagement-1",
            date,
            minutes: 30,
            kind: "prep",
          }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, `time entry.date ${suffix}`);
          assert.deepEqual(error.diagnostic, {
            kind: "record_field",
            family: "time entry",
            field: "date",
            reason: "invalid_date",
          });
          return true;
        },
      );
      assert.throws(
        () => validateTimeEntryEdit({ date }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, `time entry edit.date ${suffix}`);
          assert.deepEqual(error.diagnostic, {
            kind: "record_field",
            family: "time entry",
            field: "date",
            reason: "invalid_date",
          });
          return true;
        },
      );
      assert.throws(
        () => parseTimeEntry(storedRecord({ date })),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, `time entry.date ${suffix}`);
          assert.deepEqual(error.diagnostic, {
            kind: "record_field",
            family: "time entry",
            field: "date",
            reason: "invalid_date",
          });
          return true;
        },
      );
      assert.throws(
        () => parseTimeEntry({ ...storedRecord(), date }, "archived time entry"),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.message, `archived time entry.date ${suffix}`);
          assert.deepEqual(error.diagnostic, {
            kind: "record_field",
            family: "time entry",
            field: "date",
            reason: "invalid_date",
          });
          return true;
        },
      );
    }
  });

  it("distinguishes blank confirmed and multiline descriptions through every entry path", () => {
    assert.throws(
      () =>
        validateTimeEntryCreate({
          clientId: "client-1",
          engagementId: "engagement-1",
          date: "2026-12-18",
          minutes: 30,
          kind: "prep",
          description: "",
          state: "confirmed",
        }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "time entry.description must be nonblank on a confirmed entry");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "time entry",
          field: "description",
          reason: "blank_confirmed_description",
        });
        return true;
      },
    );
    assert.throws(
      () => validateTimeEntryEdit({ description: "One\nTwo" }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "time entry edit.description must be single-line text");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "time entry",
          field: "description",
          reason: "multiline_description",
        });
        return true;
      },
    );
    assert.throws(
      () => parseTimeEntry(storedRecord({ description: "One\r\nTwo" })),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "time entry.description must be single-line text");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "time entry",
          field: "description",
          reason: "multiline_description",
        });
        return true;
      },
    );
    assert.throws(
      () => parseTimeEntry(storedRecord({ description: "", state: "confirmed" })),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "time entry.description must be nonblank on a confirmed entry");
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "time entry",
          field: "description",
          reason: "blank_confirmed_description",
        });
        return true;
      },
    );
    // A draft may stay blank, and a line break is refused before trimming.
    assert.equal(parseTimeEntry(storedRecord({ description: "" })).description, "");
    assert.throws(
      () => parseTimeEntry(storedRecord({ description: " Line " })),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "time entry.description must be trimmed");
        assert.equal(error.diagnostic, undefined);
        return true;
      },
    );
    // An omitted description on a confirmed draft is refused on the final record.
    assert.throws(
      () =>
        parseTimeEntry(
          storedRecord({ state: "confirmed", description: "" }),
        ),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.deepEqual(error.diagnostic, {
          kind: "record_field",
          family: "time entry",
          field: "description",
          reason: "blank_confirmed_description",
        });
        return true;
      },
    );
  });
});

describe("timer-field diagnostics", () => {
  it("attaches the running reasons at the existing comparisons and keeps the messages", () => {
    const start = Date.parse("2026-12-18T09:00:00.000Z");
    const now = Date.parse("2026-12-18T10:00:00.000Z");
    assert.throws(
      () => activeMilliseconds(now, start, []),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "end must not precede start");
        assert.deepEqual(error.diagnostic, {
          kind: "timer_field",
          field: "endTime",
          reason: "running_end_before_start",
        });
        return true;
      },
    );
    assert.throws(
      () => stopDetails(start, Date.parse("2026-12-18T10:01:00.000Z"), now, []),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "end must not be after now");
        assert.deepEqual(error.diagnostic, {
          kind: "timer_field",
          field: "endTime",
          reason: "running_end_after_now",
        });
        return true;
      },
    );
    assert.deepEqual(stopDetails(start, now, now, []), { minutes: 60, needsReview: false });
  });

  it("attaches the saved reasons to the store's end corrections and leaves the draft unchanged", async () => {
    const tick = clock();
    const store = await openStore(tempDir(), { now: tick.now });
    opened.push(store);
    await seed(store);
    await store.startTimer({ projectId: "project-1", kind: "build" });
    tick.set("2026-12-18T10:00:00.000Z");
    const stopped = await store.stopTimer();
    assert.equal(stopped.entry.id, "time-1");
    const before = JSON.stringify(store.snapshot());
    await assert.rejects(
      () => store.correctTimerEntryEnd("time-1", "2026-12-18T08:59:00.000Z", {}),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "The corrected end must not be before the timer start");
        assert.deepEqual(error.diagnostic, {
          kind: "timer_field",
          field: "endTime",
          reason: "saved_end_before_start",
        });
        return true;
      },
    );
    tick.set("2026-12-18T11:00:00.000Z");
    await assert.rejects(
      () => store.correctTimerEntryEnd("time-1", "2026-12-18T10:01:00.000Z", {}),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "The corrected end must not be after the original, current or clock instant");
        assert.deepEqual(error.diagnostic, {
          kind: "timer_field",
          field: "endTime",
          reason: "saved_end_after_bound",
        });
        return true;
      },
    );
    assert.equal(JSON.stringify(store.snapshot()), before, "the refused corrections change nothing");
    // A previously shortened end stays the upper bound.
    await store.correctTimerEntryEnd("time-1", "2026-12-18T09:30:00.000Z", {});
    await assert.rejects(
      () => store.correctTimerEntryEnd("time-1", "2026-12-18T09:40:00.000Z", {}),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.diagnostic?.kind, "timer_field");
        return true;
      },
    );
    assert.equal((store.snapshot().timeEntries ?? [])[0].endedAt, "2026-12-18T09:30:00.000Z");
  });

  it("names its own control for a multiline timer note and stop description", async () => {
    const tick = clock();
    const store = await openStore(tempDir(), { now: tick.now });
    opened.push(store);
    await seed(store);
    await assert.rejects(
      () => store.startTimer({ projectId: "project-1", note: "One\nTwo" }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "timer.note must be single-line text");
        assert.deepEqual(error.diagnostic, {
          kind: "timer_field",
          field: "note",
          reason: "multiline_text",
        });
        return true;
      },
    );
    assert.equal(store.snapshot().runningTimer, null, "the refused note starts nothing");
    await store.startTimer({ projectId: "project-1", note: "Planning" });
    await assert.rejects(
      () => store.stopTimer({ description: "One\nTwo" }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.message, "timer stop.description must be single-line text");
        assert.deepEqual(error.diagnostic, {
          kind: "timer_field",
          field: "description",
          reason: "multiline_text",
        });
        return true;
      },
    );
    assert.notEqual(store.snapshot().runningTimer, null, "the refused stop leaves the session running");
    assert.equal((store.snapshot().timeEntries ?? []).length, 0);
  });
});

describe("entry page instructions from structured reasons", () => {
  it("D1: a reworded impossible date shows the calendar date instruction and keeps the submitted value", async () => {
    const app = await startApp({ method: "createTimeEntry", message: "Please revise." });
    await seed(app.store);
    const reply = await send(app.base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        date: "2026-02-30",
        minutes: "30",
        kind: "prep",
        type: "billable",
        description: "Planning",
        rate: "",
        action: "confirm",
      },
    });
    assert.equal(reply.status, 400);
    assert.equal(alertOf(reply.body), "Choose a valid calendar date.");
    assert.deepEqual(alertItems(reply.body), ["Choose a valid calendar date."]);
    const form = readForm(reply.body);
    assert.equal(form.action, "/new/time-entry");
    assert.equal(form.control("date")?.value, "2026-02-30");
    assert.equal(form.control("date")?.invalid, true);
    assert.deepEqual(form.inlineErrors("date"), ["Choose a valid calendar date."]);
    assert.equal(form.control("description")?.value, "Planning");
    assert.equal((app.store.snapshot().timeEntries ?? []).length, 0);
  });

  it("D1: an empty followed-by-malformed date chooses the empty-date instruction", async () => {
    const app = await startApp();
    await seed(app.store);
    // A date field error is recognisable on its own, so the malformed token
    // shows the calendar instruction while an empty submission shows Choose a date.
    const malformed = await send(app.base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        date: "18/12/2026",
        minutes: "30",
        kind: "prep",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(readForm(malformed.body).inlineErrors("date"), ["Choose a valid calendar date."]);
    const empty = await send(app.base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        date: "",
        minutes: "30",
        kind: "prep",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(empty.status, 400);
    assert.deepEqual(readForm(empty.body).inlineErrors("date"), ["Choose a date."]);
  });

  it("D2: a reworded blank confirmation shows the invoice description instruction on Description", async () => {
    const app = await startApp({ method: "updateTimeEntry", message: "Please revise." });
    await seed(app.store);
    await app.store.createTimeEntry({
      clientId: "client-1",
      engagementId: "engagement-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "",
      state: "draft",
    });
    const before = JSON.stringify(app.store.snapshot());
    const reply = await send(app.base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "30", description: "", action: "confirm" },
    });
    assert.equal(reply.status, 400);
    assert.equal(alertOf(reply.body), "Enter an invoice description to confirm this entry.");
    assert.deepEqual(alertItems(reply.body), ["Enter an invoice description to confirm this entry."]);
    const form = readForm(reply.body);
    assert.equal(form.action, "/time/time-1");
    assert.equal(form.control("description")?.invalid, true);
    assert.deepEqual(form.inlineErrors("description"), ["Enter an invoice description to confirm this entry."]);
    assert.equal(JSON.stringify(app.store.snapshot()), before, "the stored entry stays a draft");
    assert.equal((app.store.snapshot().timeEntries ?? [])[0].state, "draft");
  });

  it("associates a multiline entry description with Description on create and edit", async () => {
    const app = await startApp();
    await seed(app.store);
    const created = await send(app.base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        date: "2026-12-18",
        minutes: "30",
        kind: "prep",
        description: "One\nTwo",
        action: "confirm",
      },
    });
    assert.equal(created.status, 400);
    assert.deepEqual(
      readForm(created.body).inlineErrors("description"),
      ["Enter the invoice description on one line."],
    );
    assert.equal(readForm(created.body).control("description")?.value, "One\nTwo");
    await app.store.createTimeEntry({
      clientId: "client-1",
      engagementId: "engagement-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "Planning",
      state: "draft",
    });
    const edited = await send(app.base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", description: "One\r\nTwo", minutes: "30" },
    });
    assert.equal(edited.status, 400);
    assert.deepEqual(
      readForm(edited.body).inlineErrors("description"),
      ["Enter the invoice description on one line."],
    );
  });

  it("keeps an independent placement correction beside the entry instruction and confirms on retry", async () => {
    const app = await startApp({ method: "createTimeEntry", message: "Please revise." });
    await seed(app.store);
    const refused = await send(app.base, {
      method: "POST",
      path: "/new/time-entry",
      form: {
        clientId: "client-1",
        engagementId: "engagement-1",
        projectId: "project-9",
        date: "2026-02-30",
        minutes: "30",
        kind: "prep",
        description: "Planning",
        action: "confirm",
      },
    });
    assert.equal(refused.status, 400);
    const form = readForm(refused.body);
    assert.deepEqual(form.inlineErrors("date"), ["Choose a valid calendar date."]);
    // A visible submitted project the form cannot offer keeps its value and no
    // instruction beyond the independent date error.
    assert.equal(form.control("date")?.value, "2026-02-30");
    const retried = await send(app.base, {
      method: "POST",
      path: "/new/time-entry",
      form: { ...form.values, projectId: "", date: "2026-12-18", action: "confirm" },
    });
    assert.equal(retried.status, 303);
    assert.equal(retried.headers.location, "/time");
    assert.equal((app.store.snapshot().timeEntries ?? []).length, 1);
  });

  it("confirms a sparse draft through only id and action while keeping the invoice instruction", async () => {
    const app = await startApp();
    await seed(app.store);
    await app.store.createTimeEntry({
      clientId: "client-1",
      engagementId: "engagement-1",
      date: "2026-12-18",
      minutes: 30,
      kind: "prep",
      description: "",
      state: "draft",
    });
    const before = JSON.stringify(app.store.snapshot());
    const reply = await send(app.base, { method: "POST", path: "/time/time-1", form: { id: "time-1", action: "confirm" } });
    assert.equal(reply.status, 400);
    assert.equal(alertOf(reply.body), "Enter an invoice description to confirm this entry.");
    const form = readForm(reply.body);
    assert.equal(form.control("description")?.invalid, true);
    assert.deepEqual(form.inlineErrors("description"), ["Enter an invoice description to confirm this entry."]);
    assert.equal(JSON.stringify(app.store.snapshot()), before);
  });
});

describe("timer page instructions from structured reasons", () => {
  it("D3: a reworded running stop upper bound shows the current-time instruction and keeps the session", async () => {
    const app = await startApp({ method: "stopTimer", message: "Please revise." });
    await seed(app.store);
    await app.store.startTimer({ projectId: "project-1", kind: "build" });
    const startedAt = app.store.snapshot().runningTimer!.startedAt;
    app.clock.set("2026-12-18T10:00:00.000Z");
    const before = JSON.stringify(app.store.snapshot());
    const reply = await send(app.base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt, endDate: "2026-12-18", endTime: "10:01", description: "Planning" },
    });
    assert.equal(reply.status, 400);
    assert.equal(alertOf(reply.body), "Choose an end time at or before the current time.");
    assert.deepEqual(alertItems(reply.body), ["Choose an end time at or before the current time."]);
    const form = correctionForm(reply.body);
    assert.equal(form.action, "/time/timer/stop");
    assert.equal(form.control("endTime")?.invalid, true);
    assert.deepEqual(form.inlineErrors("endTime"), ["Choose an end time at or before the current time."]);
    assert.equal(form.control("endTime")?.value, "10:01");
    assert.equal(form.control("description")?.value, "Planning");
    assert.equal(form.control("startedAt")?.value, startedAt);
    assert.equal(JSON.stringify(app.store.snapshot()), before, "the session stays running");
    assert.equal((app.store.snapshot().timeEntries ?? []).length, 0);
  });

  it("D3: the running lower bound shows the timer-start instruction", async () => {
    const app = await startApp({ method: "stopTimer", message: "Please revise." });
    await seed(app.store);
    await app.store.startTimer({ projectId: "project-1", kind: "build" });
    const startedAt = app.store.snapshot().runningTimer!.startedAt;
    app.clock.set("2026-12-18T10:00:00.000Z");
    const reply = await send(app.base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt, endDate: "2026-12-18", endTime: "08:59", description: "Planning" },
    });
    assert.equal(reply.status, 400);
    assert.deepEqual(correctionForm(reply.body).inlineErrors("endTime"), [
      "Choose an end time at or after the timer start.",
    ]);
  });

  it("D4: a reworded saved end bound shows the saved-end instruction and retries at 09:30", async () => {
    const app = await startApp({ method: "correctTimerEntryEnd", message: "Please revise." });
    await seed(app.store);
    await app.store.startTimer({ projectId: "project-1", kind: "build" });
    app.clock.set("2026-12-18T10:00:00.000Z");
    await app.store.stopTimer({ description: "Original" });
    app.clock.set("2026-12-18T11:00:00.000Z");
    const before = JSON.stringify(app.store.snapshot());
    const reply = await send(app.base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", endDate: "2026-12-18", endTime: "10:01" },
    });
    assert.equal(reply.status, 400);
    assert.equal(
      alertOf(reply.body),
      "Choose an end time at or before the saved end time and the current time.",
    );
    assert.deepEqual(alertItems(reply.body), [
      "Choose an end time at or before the saved end time and the current time.",
    ]);
    const form = correctionForm(reply.body);
    assert.equal(form.action, "/time/time-1");
    assert.equal(form.control("endTime")?.invalid, true);
    assert.deepEqual(form.inlineErrors("endTime"), [
      "Choose an end time at or before the saved end time and the current time.",
    ]);
    assert.equal(form.control("endTime")?.value, "10:01");
    assert.equal(form.control("endDate")?.value, "2026-12-18");
    assert.equal(JSON.stringify(app.store.snapshot()), before, "the draft is unchanged");
    const retried = await send(app.base, {
      method: "POST",
      path: form.action,
      form: { ...form.values, endTime: "09:30" },
    });
    assert.equal(retried.status, 303);
    assert.equal(retried.headers.location, "/time");
    const saved = (app.store.snapshot().timeEntries ?? [])[0];
    assert.equal(saved.minutes, 30);
  });

  it("D4: the saved lower bound shows the timer-start instruction on a fresh draft", async () => {
    const app = await startApp({ method: "correctTimerEntryEnd", message: "Please revise." });
    await seed(app.store);
    await app.store.startTimer({ projectId: "project-1", kind: "build" });
    app.clock.set("2026-12-18T10:00:00.000Z");
    await app.store.stopTimer({ description: "Original" });
    app.clock.set("2026-12-18T11:00:00.000Z");
    const reply = await send(app.base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", endDate: "2026-12-18", endTime: "08:59" },
    });
    assert.equal(reply.status, 400);
    assert.deepEqual(correctionForm(reply.body).inlineErrors("endTime"), [
      "Choose an end time at or after the timer start.",
    ]);
  });

  it("associates a multiline note on start and a multiline description on stop with their own controls", async () => {
    const app = await startApp();
    await seed(app.store);
    const started = await send(app.base, {
      method: "POST",
      path: "/time/timer/start",
      form: { projectId: "project-1", kind: "build", note: "One\nTwo", startedAt: "" },
    });
    assert.equal(started.status, 400);
    const startForm = correctionForm(started.body);
    assert.equal(startForm.action, "/time/timer/start");
    assert.equal(startForm.control("note")?.invalid, true);
    assert.deepEqual(startForm.inlineErrors("note"), ["timer.note must be single-line text"]);
    assert.equal(startForm.control("note")?.value, "One\nTwo");
    assert.equal(app.store.snapshot().runningTimer, null);

    await app.store.startTimer({ projectId: "project-1", kind: "build", note: "Planning" });
    const startedAt = app.store.snapshot().runningTimer!.startedAt;
    app.clock.set("2026-12-18T10:00:00.000Z");
    const stopped = await send(app.base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt, endDate: "2026-12-18", endTime: "10:00", description: "One\nTwo" },
    });
    assert.equal(stopped.status, 400);
    const stopForm = correctionForm(stopped.body);
    assert.equal(stopForm.action, "/time/timer/stop");
    assert.equal(stopForm.control("description")?.invalid, true);
    assert.deepEqual(stopForm.inlineErrors("description"), ["Enter the invoice description on one line."]);
    assert.equal(stopForm.control("description")?.value, "One\nTwo");
    assert.notEqual(app.store.snapshot().runningTimer, null);
  });

  it("keeps an overlong stop's range and recovery text on End time and allows the earlier end", async () => {
    const app = await startApp();
    await seed(app.store);
    await app.store.startTimer({ projectId: "project-1", kind: "build" });
    const startedAt = app.store.snapshot().runningTimer!.startedAt;
    // A session starting two days earlier overruns the 24-hour maximum.
    app.clock.set("2026-12-20T10:00:00.000Z");
    const before = JSON.stringify(app.store.snapshot());
    const reply = await send(app.base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt, description: "Planning" },
    });
    assert.equal(reply.status, 400);
    const instruction =
      "Enter 1 to 1440 whole minutes (24 hours maximum). Choose an earlier end time to stop this timer.";
    assert.equal(alertOf(reply.body), instruction);
    const form = correctionForm(reply.body);
    assert.equal(form.control("endTime")?.invalid, true);
    assert.deepEqual(form.inlineErrors("endTime"), [instruction]);
    assert.equal(JSON.stringify(app.store.snapshot()), before, "the overlong stop changes nothing");
    // A real earlier end from the same session stops it, but the derived
    // duration still binds, so this reply is retried with an explicit end.
    const retried = await send(app.base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { ...form.values, endDate: "2026-12-18", endTime: "10:00" },
    });
    assert.equal(retried.status, 303);
    assert.equal((app.store.snapshot().runningTimer ?? null), null);
    assert.equal((app.store.snapshot().timeEntries ?? [])[0].minutes, 60);
  });

  it("leaves an unrelated refusal with no end instruction", async () => {
    const app = await startApp();
    await seed(app.store);
    await app.store.startTimer({ projectId: "project-1", kind: "build" });
    const stale = "2026-12-18T08:00:00.000Z";
    const reply = await send(app.base, {
      method: "POST",
      path: "/time/timer/stop",
      form: { startedAt: stale, endDate: "2026-12-18", endTime: "10:01", description: "Planning" },
    });
    assert.equal(reply.status, 400);
    const text = alertOf(reply.body);
    assert.equal(text.includes("Choose an end time"), false, "an unrelated refusal carries no end instruction");
  });
});
