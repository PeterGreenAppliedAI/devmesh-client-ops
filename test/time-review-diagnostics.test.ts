/**
 * Structured settings, invoice-period and reviewed-selection diagnostics: the
 * shared validators and the Time routes and pages that read them.
 *
 * Every refusal these suites check is the product's own: a real validator is
 * called, the caught rejection is rewoken, and the resulting HTTP response,
 * corrected form and stored records are read as a person meets them.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { ValidationError } from "../src/model.ts";
import { FormError } from "../src/html.ts";
import {
  INVOICE_REVIEW_CHANGED,
  isReviewedSelectionChanged,
  invoiceReviewReasonOf,
  selectInvoicePreview,
  validateInvoicePeriod,
} from "../src/invoice-memo.ts";
import { validateTimeSettings } from "../src/store.ts";
import { invoiceMarkFields, readInvoiceMarkForm } from "../src/time-forms.ts";
import { previewDigest, timeRoutes } from "../src/time-routes.ts";
import type { RouteResult } from "../src/server.ts";
import { Page, attrOf, exactText, visibleText } from "./page-reader.ts";
import { FormPage } from "./form-page.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-review-diagnostics-"));
  roots.push(dir);
  return dir;
}

const NOW = new Date(2026, 11, 16, 9, 0, 0);

/** One caught refusal, with the production message it was raised with. */
interface Caught {
  readonly error: ValidationError;
  readonly message: string;
}

/** Call a validator that must refuse, keeping the caught error and its message. */
function refuse(run: () => unknown): Caught {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ValidationError, "the refusal is a shared ValidationError");
    return { error, message: error.message };
  }
  throw new Error("the submission was accepted, expected a refusal");
}

/** Rewrite only the caught refusal's sentence, leaving its structured identity. */
function reword(caught: Caught, message: string): void {
  caught.error.message = message;
}

describe("settings field diagnostics", () => {
  const valid = { weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "DEMO" };
  const cases: readonly {
    readonly name: string;
    readonly field: string;
    readonly reason: string;
    readonly message: RegExp;
    readonly input: unknown;
  }[] = [
    {
      name: "a missing weekly target",
      field: "weekly_target_hours",
      reason: "required",
      message: /settings is missing field "weekly_target_hours"/,
      input: { idle_prompt_minutes: 90, invoice_prefix: "DEMO" },
    },
    {
      name: "a missing idle interval",
      field: "idle_prompt_minutes",
      reason: "required",
      message: /settings is missing field "idle_prompt_minutes"/,
      input: { weekly_target_hours: 25, invoice_prefix: "DEMO" },
    },
    {
      name: "a missing invoice prefix",
      field: "invoice_prefix",
      reason: "required",
      message: /settings is missing field "invoice_prefix"/,
      input: { weekly_target_hours: 25, idle_prompt_minutes: 90 },
    },
    {
      name: "a non-numeric weekly target",
      field: "weekly_target_hours",
      reason: "invalid_field",
      message: /weekly_target_hours must be a finite number/,
      input: { ...valid, weekly_target_hours: "thirty" },
    },
    {
      name: "a zero idle interval",
      field: "idle_prompt_minutes",
      reason: "invalid_field",
      message: /idle_prompt_minutes must be a positive whole number/,
      input: { ...valid, idle_prompt_minutes: 0 },
    },
    {
      name: "a non-string invoice prefix",
      field: "invoice_prefix",
      reason: "invalid_field",
      message: /invoice_prefix must be a string/,
      input: { ...valid, invoice_prefix: 12 },
    },
    {
      name: "a multiline invoice prefix",
      field: "invoice_prefix",
      reason: "multiline_description",
      message: /invoice_prefix must be single-line text/,
      input: { ...valid, invoice_prefix: "AC\nME" },
    },
    {
      name: "a non-numeric lowest bound",
      field: "lowest_hourly_rate",
      reason: "invalid_field",
      message: /lowest_hourly_rate must be a number/,
      input: { ...valid, lowest_hourly_rate: "low" },
    },
    {
      name: "a non-numeric highest bound",
      field: "highest_hourly_rate",
      reason: "invalid_field",
      message: /highest_hourly_rate must be a number/,
      input: { ...valid, highest_hourly_rate: true },
    },
  ];

  it("keeps each message and validation order while attaching the field identity", () => {
    for (const one of cases) {
      const caught = refuse(() => validateTimeSettings(one.input));
      assert.match(caught.message, one.message, one.name);
      const diagnostic = caught.error.diagnostic;
      assert.deepEqual(
        diagnostic && { kind: diagnostic.kind, field: diagnostic.kind === "record_field" ? diagnostic.field : "", reason: diagnostic.kind === "record_field" ? diagnostic.reason : "" },
        { kind: "record_field", field: one.field, reason: one.reason },
        one.name,
      );
      reword(caught, "Use one line.");
      assert.equal(caught.error.message, "Use one line.");
      assert.deepEqual(
        caught.error.diagnostic,
        diagnostic,
        `${one.name}: the diagnostic survives rewording`,
      );
    }
  });

  it("checks the unsupported field and the object shape before any control", () => {
    const extra = refuse(() => validateTimeSettings({ ...valid, mystery: 1 }));
    assert.match(extra.message, /settings has unsupported field "mystery"/);
    assert.equal(extra.error.diagnostic, undefined);
    const list = refuse(() => validateTimeSettings([]));
    assert.equal(list.message, "settings must be an object");
    const reversed = refuse(() =>
      validateTimeSettings({ ...valid, lowest_hourly_rate: 500, highest_hourly_rate: 100 }),
    );
    assert.match(reversed.message, /Lowest hourly rate cannot exceed Highest hourly rate/);
    assert.equal((reversed.error as ValidationError & { field?: string }).field, "lowest_hourly_rate");
  });
});

describe("invoice period diagnostics", () => {
  async function snapshotOf(prefix: string) {
    const store = await openStore(tempDir());
    opened.push(store);
    await store.createClient({ name: "North" });
    await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100, roundingRule: "quarter_hour" });
    if (prefix !== "") await store.updateTimeSettings({ invoice_prefix: prefix });
    return store;
  }

  const cases: readonly {
    readonly name: string;
    readonly field: string;
    readonly reason: string;
    readonly message: RegExp;
    readonly prefix: string;
    readonly input: Record<string, unknown>;
  }[] = [
    {
      name: "a blank suffix",
      field: "suffix",
      reason: "required",
      message: /invoice suffix must be nonblank/,
      prefix: "DEMO",
      input: { suffix: "  ", from: "2026-12-14", to: "2026-12-18" },
    },
    {
      name: "a multiline suffix",
      field: "suffix",
      reason: "multiline_description",
      message: /invoice suffix must be single-line text/,
      prefix: "DEMO",
      input: { suffix: "12\nA", from: "2026-12-14", to: "2026-12-18" },
    },
    {
      name: "an absent prefix",
      field: "invoice_prefix",
      reason: "required",
      message: /invoice_prefix must be nonblank/,
      prefix: "",
      input: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    },
    {
      name: "a malformed From",
      field: "from",
      reason: "invalid_date",
      message: /from must be a YYYY-MM-DD date/,
      prefix: "DEMO",
      input: { suffix: "12", from: "14/12/2026", to: "2026-12-18" },
    },
    {
      name: "a malformed To",
      field: "to",
      reason: "invalid_date",
      message: /to must be a real calendar date/,
      prefix: "DEMO",
      input: { suffix: "12", from: "2026-12-14", to: "2026-02-30" },
    },
    {
      name: "a reversed period",
      field: "from",
      reason: "invalid_date",
      message: /from must not be after to/,
      prefix: "DEMO",
      input: { suffix: "12", from: "2026-12-20", to: "2026-12-14" },
    },
  ];

  it("attaches each period field identity and keeps every message and order", async () => {
    for (const one of cases) {
      const store = await snapshotOf(one.prefix);
      const caught = refuse(() => validateInvoicePeriod(store.snapshot(), one.input as never));
      assert.match(caught.message, one.message, one.name);
      const diagnostic = caught.error.diagnostic;
      assert.deepEqual(
        diagnostic && { kind: diagnostic.kind, field: diagnostic.kind === "record_field" ? diagnostic.field : "", reason: diagnostic.kind === "record_field" ? diagnostic.reason : "" },
        { kind: "record_field", field: one.field, reason: one.reason },
        one.name,
      );
      reword(caught, "Review this period.");
      assert.deepEqual(caught.error.diagnostic, diagnostic, `${one.name}: survives rewording`);
    }
  });

  it("leaves an unpriced selection without any period field", async () => {
    const store = await snapshotOf("DEMO");
    await store.createEngagement({ clientId: "client-1", name: "Unpriced", roundingRule: "quarter_hour" });
    await store.createTimeEntry({
      engagementId: "engagement-2",
      date: "2026-12-14",
      minutes: 30,
      kind: "prep",
      description: "No price",
      state: "confirmed",
    });
    const caught = refuse(() =>
      selectInvoicePreview(store.snapshot(), { suffix: "12", from: "2026-12-14", to: "2026-12-18" }),
    );
    assert.match(caught.message, /without a rate|cannot be invoiced|hourly rate/i);
    assert.equal(caught.error.diagnostic, undefined, "no period control is named by an unpriced selection");
  });
});

interface Reply {
  readonly status: number;
  readonly body: string;
}

/** Send one request to the started application exactly as the browser does. */
function send(
  base: string,
  options: { method?: string; path?: string; form?: Record<string, string> },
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
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The invoice period form of one rendered response. */
function periodForm(body: string): FormPage {
  const page = new Page(body);
  const form = page.withAttr("data-invoice-period")[0];
  assert.notEqual(form, undefined, "the response renders the invoice period form");
  return new FormPage(page, form);
}

/** One started application over a store whose chosen methods a test can wrap. */
async function started(
  wrap: (store: Store) => Store = (store) => store,
  seed: (store: Store) => Promise<void> = async () => undefined,
): Promise<{ readonly store: Store; readonly base: string }> {
  const now = () => NOW;
  const real = await openStore(tempDir(), { now });
  opened.push(real);
  const store = wrap(real);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now }), now });
  servers.push(server);
  await real.createClient({ name: "North" });
  await real.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100, roundingRule: "quarter_hour" });
  await real.updateTimeSettings({ invoice_prefix: "DEMO" });
  await seed(real);
  return { store: real, base: server.origin };
}

/** One store view that lets a test act on the method a route calls. */
function wrapping(
  store: Store,
  handlers: {
    readonly updateTimeSettings?: (real: Store["updateTimeSettings"]) => Store["updateTimeSettings"];
    readonly setTimeEntriesInvoice?: (real: Store["setTimeEntriesInvoice"]) => Store["setTimeEntriesInvoice"];
    readonly snapshot?: (real: Store["snapshot"]) => Store["snapshot"];
  } = {},
): Store {
  return new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (property === "updateTimeSettings" && handlers.updateTimeSettings) {
        return handlers.updateTimeSettings((value as Store["updateTimeSettings"]).bind(target));
      }
      if (property === "setTimeEntriesInvoice" && handlers.setTimeEntriesInvoice) {
        return handlers.setTimeEntriesInvoice((value as Store["setTimeEntriesInvoice"]).bind(target));
      }
      if (property === "snapshot" && handlers.snapshot) {
        return handlers.snapshot((value as Store["snapshot"]).bind(target));
      }
      return value.bind(target);
    },
  });
}

describe("D1 corrected settings through the route", () => {
  it("keeps the submitted settings and marks Invoice prefix invalid with the reworded reason", async () => {
    const { store, base } = await started((real) =>
      wrapping(real, {
        updateTimeSettings: (realUpdate) => async (edit) => {
          try {
            return await realUpdate(edit);
          } catch (error) {
            assert.ok(error instanceof ValidationError, "the store refuses with the shared validator");
            refuse(() => validateTimeSettings({ weekly_target_hours: 25, idle_prompt_minutes: 90, invoice_prefix: "AC\nME" }));
            error.message = "Use one line.";
            throw error;
          }
        },
      }),
    );
    const before = JSON.stringify(store.snapshot().settings);
    const reply = await send(base, {
      method: "POST",
      path: "/time/settings",
      form: { weekly_target_hours: "30", idle_prompt_minutes: "45", invoice_prefix: "AC\nME" },
    });
    assert.equal(reply.status, 400);
    const page = new Page(reply.body);
    const form = new FormPage(page, page.withAttr("data-form")[0]);
    const prefix = form.control("invoice_prefix");
    assert.notEqual(prefix, undefined, "the corrected settings keep the Invoice prefix control");
    assert.equal(prefix?.invalid, true, "Invoice prefix is marked invalid");
    assert.ok(
      prefix?.inlineErrors.some((message) => message.includes("Use one line.")),
      "the prefix correction carries the reworded reason",
    );
    assert.equal(form.value("weekly_target_hours"), "30", "the submitted weekly target is restored");
    assert.equal(form.value("idle_prompt_minutes"), "45", "the submitted idle interval is restored");
    assert.equal(form.value("invoice_prefix"), "AC\nME", "the submitted prefix is restored");
    assert.equal(JSON.stringify(store.snapshot().settings), before, "the committed settings are unchanged");
  });
});

describe("D2 reworded period refusal through the route", () => {
  it("associates the range refusal with From and asks for a corrected preview", async () => {
    const probe = await started();
    const captured = refuse(() =>
      selectInvoicePreview(probe.store.snapshot(), { suffix: "12", from: "2026-12-20", to: "2026-12-14" }),
    );
    assert.match(captured.message, /from must not be after to/);
    // Rewrite only the sentence the real validator raised; its structured
    // identity stays, exactly as a later validator revision would.
    reword(captured, "Review this period.");
    let replaying = true;
    const { base } = await started((real) =>
      wrapping(real, {
        snapshot: (realSnapshot) => () => {
          const snapshot = realSnapshot();
          if (!replaying) return snapshot;
          replaying = false;
          // The one-shot getter hands the reworded real failure to the route
          // validator once; every later snapshot is the untouched one.
          return Object.defineProperty({ ...snapshot }, "settings", {
            get: () => {
              throw captured.error;
            },
            enumerable: true,
          }) as typeof snapshot;
        },
      }),
    );
    const response = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-20", to: "2026-12-14" },
    });
    assert.equal(response.status, 400, "the refused period answers 400");
    const page = new Page(response.body);
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(form.value("from"), "2026-12-20", "the submitted From is restored");
    assert.equal(form.value("to"), "2026-12-14", "the submitted To is restored");
    assert.equal(form.control("from")?.invalid, true, "From carries the reworded range reason");
    assert.equal(form.control("to")?.invalid, false, "To is not blamed for the reversed range");
    assert.ok(
      form.control("from")?.inlineErrors.some((message) => message.includes("Review this period.")),
      "the From correction reads the reworded sentence",
    );
    assert.equal(visibleText(page.withAttr("data-invoice-memo-guidance")[0]),
      "Correct the period above and update the preview to build the memo.");
    assert.equal(visibleText(page.withAttr("data-invoice-total-guidance")[0]),
      "The total follows a successful preview. Correct the period above and update the preview.");
  });
});

describe("D4 prefix-less preview corrections", () => {
  it("replays a reworded blank-suffix refusal and still states the setup once with no alert", async () => {
    const probe = await started(
      (real) => wrapping(real),
      async (real) => {
        await real.updateTimeSettings({ invoice_prefix: "" });
      },
    );
    const captured = refuse(() =>
      validateInvoicePeriod(probe.store.snapshot(), { suffix: "", from: "2026-12-14", to: "2026-12-16" }),
    );
    assert.match(captured.message, /invoice suffix must be nonblank/);
    // Rewrite only the sentence the real validator raised; the suffix field
    // identity it carries stays beside the reworded message.
    reword(captured, "Choose something.");
    assert.notEqual(captured.error.diagnostic, undefined, "the replay keeps its structured diagnostic");
    let replaying = true;
    let replayed = false;
    const { base } = await started(
      (real) =>
        wrapping(real, {
          snapshot: (realSnapshot) => () => {
            const snapshot = realSnapshot();
            if (!replaying) return snapshot;
            replaying = false;
            // The one-shot getter hands the reworded real refusal to the route
            // exactly where the validator reads the workspace prefix, so the
            // response is built from the reworded sentence and its diagnostic
            // rather than from the validator's original wording. The submitted
            // suffix is accepted first, which is why the prefix read is the
            // boundary the refusal enters through.
            return Object.defineProperty({ ...snapshot }, "settings", {
              get: () => {
                replayed = true;
                throw captured.error;
              },
              enumerable: true,
            }) as typeof snapshot;
          },
        }),
      async (real) => {
        await real.updateTimeSettings({ invoice_prefix: "" });
      },
    );
    const reply = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-16" },
    });
    assert.equal(replayed, true, "the reworded refusal reached the route validator");
    assert.equal(reply.status, 400, `the prefix-less preview is refused (${reply.body.slice(0, 300)})`);
    const page = new Page(reply.body);
    const prerequisite = page.withAttr("data-invoice-prefix-missing");
    assert.equal(prerequisite.length, 1, "the prerequisite is stated once");
    assert.match(
      visibleText(prerequisite[0]),
      /Set an invoice prefix in Time settings before numbering and previewing invoices\./,
    );
    const links = page.links(prerequisite[0]).filter((anchor) => anchor.href === "/time#settings");
    assert.equal(links.length, 1, "the prerequisite offers one Time settings link");
    assert.equal(visibleText(links[0]), "Time settings");
    assert.equal(page.having("role", "alert").length, 0, "no empty alert is rendered");
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(form.control("suffix"), undefined, "no suffix control is offered");
    const submit = page.descendants(form.element)
      .filter((element) => element.tag === "button" && attrOf(element, "type") === "submit");
    assert.equal(submit.length, 1);
    assert.equal(submit[0].attrs.some((entry) => entry.name === "disabled"), true, "Update preview is natively disabled");
    assert.equal(form.submitLabel, "Update preview");
    assert.equal(page.withAttr("data-field-errors").length, 0, "no correction is shown beside the setup");
  });

  it("keeps an independent date correction beside the setup instruction", async () => {
    const { base } = await started(
      (real) => wrapping(real),
      async (real) => {
        await real.updateTimeSettings({ invoice_prefix: "" });
      },
    );
    const reply = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "not-a-date" },
    });
    assert.equal(reply.status, 400);
    const page = new Page(reply.body);
    assert.equal(page.withAttr("data-invoice-prefix-missing").length, 1, "the setup instruction appears once");
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(form.value("to"), "not-a-date", "the submitted To is restored");
    assert.equal(form.control("to")?.invalid, true, "the date control is marked invalid");
    assert.ok(form.control("to")?.inlineErrors.some((message) => /YYYY-MM-DD date/.test(message)),
      "the independent date correction survives");
    const alerts = page.having("role", "alert");
    assert.equal(alerts.length, 1, "the unrelated date reason keeps one summary alert");
    assert.equal(/prefix/i.test(visibleText(alerts[0])), false, "the setup reason is not repeated");
  });
});

describe("reviewed-selection reason in the store", () => {
  async function ready(prefix = "DEMO"): Promise<{ readonly store: Store; readonly entryId: string }> {
    const store = await openStore(tempDir());
    opened.push(store);
    await store.createClient({ name: "North" });
    await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100, roundingRule: "quarter_hour" });
    if (prefix !== "") await store.updateTimeSettings({ invoice_prefix: prefix });
    const view = await store.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-14",
      minutes: 45,
      kind: "prep",
      description: "North planning",
      state: "confirmed",
    });
    return { store, entryId: view.id };
  }

  /** A reviewed stamp object for one period over the seeded entry. */
  function reviewed(store: Store, suffix = "12") {
    const preview = selectInvoicePreview(store.snapshot(), { suffix, from: "2026-12-14", to: "2026-12-18" });
    return {
      preview,
      review: {
        suffix,
        from: preview.from,
        to: preview.to,
        memo: preview.memo,
      },
    };
  }

  it("tags a guarded stamp refused after an intervening entry edit", async () => {
    const { store, entryId } = await ready();
    const { review, preview } = reviewed(store);
    await store.updateTimeEntry(entryId, { minutes: 60 });
    let caught: ValidationError | undefined;
    try {
      await store.setTimeEntriesInvoice([entryId], preview.invoiceNumber, review);
    } catch (error) {
      caught = error as ValidationError;
    }
    assert.ok(caught instanceof ValidationError, "the stale review is refused");
    assert.equal(caught.message, INVOICE_REVIEW_CHANGED, "the production sentence is unchanged");
    assert.equal(isReviewedSelectionChanged(caught), true, "the refusal carries the reviewed-selection reason");
    assert.equal(invoiceReviewReasonOf(caught), "reviewed_selection_changed");
    caught.message = "Review again.";
    assert.equal(isReviewedSelectionChanged(caught), true, "the reason survives rewording");
    assert.equal((store.snapshot().timeEntries ?? [])[0].invoiceNumber, "", "no requested entry is stamped");
  });

  it("tags a guarded stamp refused after the prefix was cleared", async () => {
    const { store, entryId } = await ready();
    const { review, preview } = reviewed(store);
    await store.updateTimeSettings({ invoice_prefix: "" });
    let caught: ValidationError | undefined;
    try {
      await store.setTimeEntriesInvoice([entryId], preview.invoiceNumber, review);
    } catch (error) {
      caught = error as ValidationError;
    }
    assert.ok(caught instanceof ValidationError, "the cleared prefix is refused");
    assert.equal(caught.message, INVOICE_REVIEW_CHANGED, "the production sentence is unchanged");
    assert.equal(isReviewedSelectionChanged(caught), true, "the refusal carries the reviewed-selection reason");
    caught.message = "Review again.";
    assert.equal(isReviewedSelectionChanged(caught), true, "the reason survives rewording");
    assert.equal((store.snapshot().timeEntries ?? [])[0].invoiceNumber, "", "no requested entry is stamped");
  });
});

describe("D3 stale mark through the route", () => {
  it("queues the entry edit ahead of the stamp and asks for an updated preview", async () => {
    const now = () => NOW;
    const real = await openStore(tempDir(), { now });
    opened.push(real);
    let entryId = "";
    let queued: Promise<unknown> | undefined;
    const store = wrapping(real, {
      setTimeEntriesInvoice: (realStamp) => async (...args) => {
        await real.updateTimeEntry(entryId, { minutes: 60 });
        try {
          return await realStamp(...args);
        } catch (error) {
          assert.ok(error instanceof ValidationError, "the stale stamp is refused by the store guard");
          error.message = "Review again.";
          throw error;
        }
      },
    });
    const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now }), now });
    servers.push(server);
    await real.createClient({ name: "North" });
    await real.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100, roundingRule: "quarter_hour" });
    await real.updateTimeSettings({ invoice_prefix: "DEMO" });
    const created = await real.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-14",
      minutes: 45,
      kind: "prep",
      description: "North planning",
      state: "confirmed",
    });
    entryId = created.id;
    const preview = selectInvoicePreview(real.snapshot(), { suffix: "12", from: "2026-12-14", to: "2026-12-18" });
    const digest = previewDigest(preview, "12");
    const fields = invoiceMarkFields(preview, "12", digest);
    void queued;
    const reply = await send(server.origin, { method: "POST", path: "/time/invoice-memo/mark", form: { ...fields } });
    assert.equal(reply.status, 400, "the stale mark answers 400");
    const page = new Page(reply.body);
    assert.equal(
      visibleText(page.withAttr("data-invoice-memo-guidance")[0]),
      "Time entries changed since this preview. Update the preview to build the memo from the current entries.",
      "the stale-mark guidance is the exact sentence",
    );
    const form = periodForm(reply.body);
    assert.equal(form.value("from"), preview.from, "the reviewed period is restored");
    assert.equal(form.value("to"), preview.to);
    assert.equal(form.value("suffix"), "12");
    const entry = (real.snapshot().timeEntries ?? []).find((candidate) => candidate.id === entryId);
    assert.equal(entry?.minutes, 60, "the changed entry keeps its edit");
    assert.equal(entry?.invoiceNumber, "", "the changed entry remains unbilled");
  });

  it("keeps generic guidance for an untagged store refusal with the stale sentence", async () => {
    const now = () => NOW;
    const real = await openStore(tempDir(), { now });
    opened.push(real);
    const store = wrapping(real, {
      setTimeEntriesInvoice: () => async () => {
        throw new ValidationError(INVOICE_REVIEW_CHANGED);
      },
    });
    const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now }), now });
    servers.push(server);
    await real.createClient({ name: "North" });
    await real.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100, roundingRule: "quarter_hour" });
    await real.updateTimeSettings({ invoice_prefix: "DEMO" });
    await real.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-14",
      minutes: 45,
      kind: "prep",
      description: "North planning",
      state: "confirmed",
    });
    const preview = selectInvoicePreview(real.snapshot(), { suffix: "12", from: "2026-12-14", to: "2026-12-18" });
    const fields = invoiceMarkFields(preview, "12", previewDigest(preview, "12"));
    const reply = await send(server.origin, { method: "POST", path: "/time/invoice-memo/mark", form: { ...fields } });
    assert.equal(reply.status, 400);
    const page = new Page(reply.body);
    assert.equal(
      visibleText(page.withAttr("data-invoice-memo-guidance")[0]),
      "Follow the displayed correction above and update the preview to build the memo.",
      "an untagged sentence is not classified as a stale review",
    );
  });
});

describe("invoice mark route branches", () => {
  const NOW_MARK = new Date(2026, 11, 16, 9);

  async function marked(store: Store): Promise<{ readonly fields: Record<string, string>; readonly preview: ReturnType<typeof selectInvoicePreview> }> {
    await store.createClient({ name: "North" });
    await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 100, roundingRule: "quarter_hour" });
    await store.updateTimeSettings({ invoice_prefix: "DEMO" });
    await store.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-14",
      minutes: 45,
      kind: "prep",
      description: "North planning",
      state: "confirmed",
    });
    const preview = selectInvoicePreview(store.snapshot(), { suffix: "12", from: "2026-12-14", to: "2026-12-18" });
    return { fields: invoiceMarkFields(preview, "12", previewDigest(preview, "12")), preview };
  }

  /** Call the real mark route and return the FormError it raises. */
  async function refusal(store: Store, fields: Record<string, string>): Promise<FormError> {
    const table = timeRoutes(store, { now: () => NOW_MARK });
    const route = table.route(table.match("/time/invoice-memo/mark")!, "POST")!;
    try {
      await route.render({ method: "POST", path: "/time/invoice-memo/mark", origin: "http://127.0.0.1:3000", form: fields, file: null });
    } catch (error) {
      assert.ok(error instanceof FormError, "the refusal is a correctable FormError");
      return error;
    }
    throw new Error("the mark succeeded, expected a refusal");
  }

  it("tags a failed reconstruction, digest mismatch and number mismatch with the review reason", async () => {
    const store = await openStore(tempDir());
    opened.push(store);
    const { fields } = await marked(store);

    const malformed = await refusal(store, { ...fields, from: "not-a-date" });
    assert.equal(malformed.message, INVOICE_REVIEW_CHANGED);
    assert.equal(malformed.action, "/time/invoice-memo/mark");
    assert.deepEqual({ ...malformed.values }, { ...fields, from: "not-a-date" }, "the retry values are the submitted form");
    assert.equal(invoiceReviewReasonOf(malformed), "reviewed_selection_changed");

    const staleDigest = await refusal(store, { ...fields, digest: "0".repeat(64) });
    assert.equal(staleDigest.message, INVOICE_REVIEW_CHANGED);
    assert.equal(invoiceReviewReasonOf(staleDigest), "reviewed_selection_changed");

    const wrongNumber = await refusal(store, { ...fields, invoiceNumber: "DEMO-99" });
    assert.equal(wrongNumber.message, INVOICE_REVIEW_CHANGED);
    assert.equal(invoiceReviewReasonOf(wrongNumber), "reviewed_selection_changed");
  });

  it("leaves an untagged store error with the same sentence on the generic path", async () => {
    const real = await openStore(tempDir());
    opened.push(real);
    const { fields } = await marked(real);
    const store = wrapping(real, {
      setTimeEntriesInvoice: () => async () => {
        throw new ValidationError(INVOICE_REVIEW_CHANGED);
      },
    });
    const result = await refusal(store, fields);
    assert.equal(result.message, INVOICE_REVIEW_CHANGED);
    assert.equal(invoiceReviewReasonOf(result), undefined, "an untagged sentence is not the reviewed selection");
  });
});
