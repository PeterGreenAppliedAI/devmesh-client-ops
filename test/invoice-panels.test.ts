/**
 * Invoice panels: the server-rendered period form, memo preview, total card,
 * mark confirmation and locked-invoice result, driven through real stores, an
 * injected clock and the guarded time routes the panels post to.
 *
 * The store holds one client priced at $100 and one priced at $80, each with
 * one confirmed 45-minute and 60-minute billable entry in the reference week,
 * so a DEMO-12 preview reports North's 0.75 h/$75 and South's 1 h/$80 for
 * $155 and 1.75 hours over two entries and two clients.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { FormError } from "../src/html.ts";
import { buildInvoiceMemo, selectInvoicePreview } from "../src/invoice-memo.ts";
import {
  defaultInvoicePeriod,
  invoiceDollars,
  invoiceHours,
  renderInvoiceMarkConfirm,
  renderInvoiceMemoPanel,
  renderInvoicePeriodForm,
  openingReviewState,
  renderInvoicePreviewFromContext,
  renderInvoiceReviewArea,
  renderInvoiceTotalCard,
  setupReviewState,
  renderLockedInvoiceResult,
  renderUnpricedNotice,
  selectLockedInvoice,
  selectUnpricedInvoiceEntries,
  type InvoicePanelInput,
} from "../src/invoice-panels.ts";
import { openStore, type Store } from "../src/store.ts";
import { invoiceMarkFields, readInvoiceMarkForm } from "../src/time-forms.ts";
import { previewDigest, timeRoutes } from "../src/time-routes.ts";
import type { RouteResult } from "../src/server.ts";
import { attrOf, exactText, Page, visibleText } from "./page-reader.ts";
import { FormPage } from "./form-page.ts";

const NOW = new Date(2026, 11, 16, 9, 0, 0);
const START = "2026-12-14";
const END = "2026-12-18";

const roots: string[] = [];
const opened: Store[] = [];
after(async () => {
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "invoice-panels-"));
  roots.push(dir);
  return dir;
}

/**
 * One workspace with two priced clients and one confirmed billable entry each
 * in the reference week: North 45 minutes at $100 and South 60 minutes at $80.
 */
async function seeded(prefix = "DEMO"): Promise<Store> {
  const store = await openStore(tempDir());
  opened.push(store);
  await store.createClient({ name: "North" });
  await store.createClient({ name: "South" });
  await store.createEngagement({
    clientId: "client-1",
    name: "Retainer",
    hourlyRate: 100,
    roundingRule: "quarter_hour",
  });
  await store.createEngagement({
    clientId: "client-2",
    name: "Support",
    hourlyRate: 80,
    roundingRule: "quarter_hour",
  });
  await store.createTimeEntry({
    engagementId: "engagement-1",
    date: "2026-12-14",
    minutes: 45,
    kind: "prep",
    description: "North planning",
    state: "confirmed",
  });
  await store.createTimeEntry({
    engagementId: "engagement-2",
    date: "2026-12-15",
    minutes: 60,
    kind: "build",
    description: "South build",
    state: "confirmed",
  });
  if (prefix !== "") await store.updateTimeSettings({ invoice_prefix: prefix });
  return store;
}

/** The five-entry example workspace: two clients at $100/hour, 16.5 hours and $1,650. */
async function seededExample(): Promise<Store> {
  const store = await openStore(tempDir(), { now: () => NOW });
  opened.push(store);
  await store.createClient({ name: "Northwind Advisory" });
  await store.createClient({ name: "Harbor Lane Studio" });
  await store.createEngagement({ clientId: "client-1", name: "Advisory", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-2", name: "Studio", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.updateTimeSettings({ invoice_prefix: "DEMO" });
  const entries: readonly (readonly [string, string, number, string])[] = [
    ["engagement-1", "2026-12-14", 240, "Quarterly planning"],
    ["engagement-2", "2026-12-15", 240, "Website research"],
    ["engagement-1", "2026-12-16", 180, "Workshop preparation"],
    ["engagement-2", "2026-12-17", 240, "Homepage build"],
    ["engagement-1", "2026-12-18", 90, "Year-end review"],
  ];
  for (const [engagementId, date, minutes, description] of entries) {
    await store.createTimeEntry({ engagementId, date, minutes, kind: "build", description, state: "confirmed" });
  }
  return store;
}

/** One panel input reading the store's current snapshot at the injected clock. */
function inputOf(store: Store, overrides: Partial<InvoicePanelInput> = {}): InvoicePanelInput {
  return { snapshot: store.snapshot(), now: NOW, prefix: "inv", ...overrides };
}

/** The reviewed preview of the reference week. */
function previewOf(store: Store, suffix = "12") {
  return selectInvoicePreview(store.snapshot(), { suffix, from: START, to: END });
}

/** Post one form through the guarded time route table, as the browser would. */
async function post(
  store: Store,
  path: string,
  fields: Record<string, string>,
  presentPreview?: (context: never) => RouteResult,
): Promise<RouteResult> {
  const table = timeRoutes(store, presentPreview === undefined ? {} : { presentPreview: presentPreview as never });
  const matched = table.match(path);
  assert.notEqual(matched, null, `expected ${path} to match a time route`);
  const route = table.route(matched!, "POST");
  assert.notEqual(route, undefined, `expected a POST route on ${path}`);
  return route!.render({
    method: "POST",
    path,
    origin: "http://127.0.0.1:3000",
    form: fields,
    file: null,
  });
}

/** The committed entry a snapshot carries, or undefined. */
function storedEntry(store: Store, id: string) {
  return (store.snapshot().timeEntries ?? []).find((entry) => entry.id === id);
}

/** The visible words of the form's one submit button carrying those words. */
function submitButton(page: Page, label: string) {
  return page.withAttr("type").find(
    (element) => element.tag === "button" && element.attrs.some((entry) => entry.name === "type" && entry.value === "submit") && visibleText(element).includes(label),
  );
}

describe("invoice period form", () => {
  it("defaults the period to the reference week and the suffix to empty", async () => {
    const store = await seeded();
    const html = renderInvoicePeriodForm(inputOf(store));
    const page = new Page(html);
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(form.action, "/time/invoice-memo/preview");
    assert.equal(form.method, "post");
    assert.equal(form.value("suffix"), "");
    assert.equal(form.value("from"), START);
    assert.equal(form.value("to"), "2026-12-16");
    assert.equal(visibleText(page.withAttr("data-invoice-prefix")[0]), "DEMO-");
    assert.equal(submitButton(page, "Update preview") !== undefined, true);
    assert.equal(form.controlLabeled("Invoice suffix")?.name, "suffix");
    assert.equal(form.controlLabeled("From")?.name, "from");
    assert.equal(form.controlLabeled("To")?.name, "to");
    assert.deepEqual(defaultInvoicePeriod(store.snapshot(), NOW), { from: START, to: "2026-12-16" });
  });

  it("restores submitted strings including blanks and associates a correction", async () => {
    const store = await seeded();
    const page = new Page(
      renderInvoicePeriodForm(
        inputOf(store, {
          values: { suffix: "", from: "2026-12-01", to: "2026-12-07" },
          summary: "invoice suffix must be a nonblank string",
          errors: [{ field: "suffix", message: "invoice suffix must be a nonblank string" }],
        }),
      ),
    );
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(form.value("suffix"), "", "a submitted blank is restored as a blank");
    assert.equal(form.value("from"), "2026-12-01");
    assert.equal(form.value("to"), "2026-12-07");
    const suffix = form.control("suffix")!;
    assert.equal(suffix.invalid, true);
    assert.ok(suffix.messages.some((message) => /nonblank/.test(message)));
    assert.ok(suffix.inlineErrors.some((message) => /nonblank/.test(message)));
  });

  it("links to Time settings when the prefix is unset and sends no suffix control", async () => {
    const store = await seeded("");
    const html = renderInvoicePeriodForm(inputOf(store));
    const page = new Page(html);
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    // One prerequisite sentence naming the missing prefix and one settings action.
    const prerequisite = page.withAttr("data-invoice-prefix-missing")[0];
    assert.notEqual(prerequisite, undefined, "the unset prefix shows its prerequisite");
    assert.match(visibleText(prerequisite), /invoice prefix/i);
    assert.match(visibleText(prerequisite), /Time settings/);
    const settingsLinks = page.links(form.element).filter((anchor) => anchor.href === "/time#settings");
    assert.equal(settingsLinks.length, 1, "the form offers exactly one Time settings action");
    assert.equal(visibleText(settingsLinks[0]), "Time settings");
    assert.equal(attrOf(settingsLinks[0], "data-time-settings"), "", "the action is marked as the settings link");
    assert.ok((attrOf(settingsLinks[0], "class") ?? "").includes("action-primary"), "the settings link is the primary action");
    // No suffix field, no suffix label, and no prefix chip.
    assert.equal(form.control("suffix"), undefined, "no suffix control is rendered");
    assert.equal(form.controlLabeled("Invoice suffix"), undefined, "no  suffix label is rendered");
    assert.equal(page.withAttr("data-invoice-prefix").length, 0);
    assert.equal(page.withAttr("data-field").filter((element) => attrOf(element, "data-field") === "suffix").length, 0);
    assert.equal(page.withAttr("data-field-errors").length, 0, "no suffix correction is shown beside the setup");
    // The two labelled dates keep their restored values.
    assert.equal(form.control("from")?.label, "From");
    assert.equal(form.control("to")?.label, "To");
    assert.equal(form.value("from"), "2026-12-14");
    assert.equal(form.value("to"), "2026-12-16");
    // The sole submit button is natively disabled so implicit Enter cannot post.
    const submits = page
      .descendants(form.element)
      .filter((element) => element.tag === "button" && attrOf(element, "type") === "submit");
    assert.equal(submits.length, 1, "the form has one submit button");
    assert.equal(submits[0].attrs.some((entry) => entry.name === "disabled"), true, "the submit button is natively disabled");
    assert.equal(form.submitLabel, "Update preview");
  });

  it("keeps the configured submit and suffix enabled beside the shown prefix", async () => {
    const store = await seeded("DEMO");
    const html = renderInvoicePeriodForm(inputOf(store));
    const page = new Page(html);
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(visibleText(page.withAttr("data-invoice-prefix")[0]), "DEMO-");
    assert.equal(form.control("suffix")?.required, true);
    assert.equal(form.control("suffix")?.label, "Invoice suffix");
    const submit = page
      .descendants(form.element)
      .filter((element) => element.tag === "button" && attrOf(element, "type") === "submit")[0];
    assert.equal(submit.attrs.some((entry) => entry.name === "disabled"), false, "the configured submit stays enabled");
  });

  it("normalizes missing-prefix corrections and keeps unrelated reasons", async () => {
    const store = await seeded("");
    const page = new Page(
      renderInvoicePeriodForm(
        inputOf(store, {
          values: { suffix: "12", from: "2026-12-20", to: "2026-12-14" },
          summary: "invoice_prefix must be nonblank",
          errors: [
            { field: "to", message: "to must not be before from" },
            { field: "suffix", message: "invoice_prefix must be nonblank" },
          ],
        }),
      ),
    );
    const alerts = page.having("role", "alert");
    assert.equal(alerts.length, 1, "the unrelated reason keeps one summary alert");
    const alert = visibleText(alerts[0]);
    assert.match(alert, /to must not be before from/, "the independent date reason survives");
    assert.equal(/prefix/i.test(alert), false, "the missing-prefix reason is folded into the prerequisite");
    assert.equal(/suffix/i.test(alert), false, "the suffix error is removed with its field");
    const corrections = page.withAttr("data-field-errors").map((element) => attrOf(element, "data-field-errors"));
    assert.deepEqual(corrections, ["to"], "only the unrelated date correction survives");
    assert.equal(corrections.includes("suffix"), false, "no suffix correction survives");
    assert.equal(page.withAttr("data-invoice-prefix-missing").length, 1, "the setup instruction appears once");
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(form.value("from"), "2026-12-20", "the submitted date is retained");
    assert.equal(form.value("to"), "2026-12-14");
    assert.equal(form.control("to")?.invalid, true, "the date error stays associated with its control");
  });

  it("drops an empty alert when the only correction was the missing prefix", async () => {
    const store = await seeded("");
    const page = new Page(
      renderInvoicePeriodForm(
        inputOf(store, {
          values: { suffix: "12", from: START, to: END },
          summary: "invoice_prefix must be nonblank",
          errors: [{ field: "suffix", message: "invoice_prefix must be nonblank" }],
        }),
      ),
    );
    assert.equal(page.having("role", "alert").length, 0, "no empty alert is rendered");
    assert.equal(page.withAttr("data-invoice-prefix-missing").length, 1, "the prerequisite stands once");
  });

  it("renders the unreviewed cards with guidance and disabled controls", async () => {
    const store = await seeded("");
    const html = renderInvoiceReviewArea(inputOf(store), setupReviewState());
    const page = new Page(html);
    assert.equal(page.withAttr("data-invoice-status")[0] && visibleText(page.withAttr("data-invoice-status")[0]), "Unbilled");
    assert.match(visibleText(page.withAttr("data-invoice-memo")[0]), /Memo preview/);
    assert.match(visibleText(page.withAttr("data-invoice-memo")[0]), /Only confirmed, unbilled billable time is included/);
    assert.match(visibleText(page.withAttr("data-invoice-memo-guidance")[0]), /memo text appears here once a preview has been built/);
    assert.match(visibleText(page.withAttr("data-invoice-total")[0]), /Invoice total/);
    assert.match(visibleText(page.withAttr("data-invoice-total-guidance")[0]), /follows a successful preview/);
    assert.equal(page.withAttr("data-invoice-memo-text").length, 0, "no memo lines are rendered");
    assert.equal(page.withAttr("data-invoice-amount").length, 0, "no calculated amount is rendered");
    assert.equal(page.withAttr("data-invoice-confirm").length, 0, "no confirmation form is rendered");
    assert.equal(page.withAttr("data-invoice-mark-trigger").length, 0);
    const buttons = page.withAttr("data-invoice-total").flatMap((card) => page.within(card, "disabled"));
    assert.equal(buttons.length, 1, "the unreviewed total offers one disabled control");
    const control = buttons[0];
    assert.equal(control.tag, "button");
    assert.equal(attrOf(control, "type"), "button", "the disabled control is a plain type=button");
    assert.equal(visibleText(control), "Mark entries invoiced");
    assert.equal(page.withAttr("data-invoice-total").flatMap((card) => page.within(card, "popovertarget")).length, 0,
      "the unreviewed control targets no popover");
  });

  it("explains the suffix step on a configured opening page", async () => {
    const store = await seeded("DEMO");
    const page = new Page(renderInvoiceReviewArea(inputOf(store), openingReviewState()));
    assert.match(visibleText(page.withAttr("data-invoice-memo-guidance")[0]), /suffix/);
    assert.match(visibleText(page.withAttr("data-invoice-memo-guidance")[0]), /update the preview/);
    assert.match(visibleText(page.withAttr("data-invoice-total-guidance")[0]), /follows a successful preview/);
    assert.equal(page.withAttr("data-invoice-memo-text").length, 0);
    assert.equal(page.withAttr("data-invoice-amount").length, 0);
    assert.equal(page.withAttr("data-invoice-mark-trigger").length, 0);
    assert.equal(page.withAttr("data-invoice-confirm").length, 0);
  });

  it("escapes a hostile prefix and suffix rather than emitting markup", async () => {
    const store = await seeded("<b>X</b>");
    const html = renderInvoicePeriodForm(
      inputOf(store, { values: { suffix: '"><script>alert(1)</script>', from: START, to: END } }),
    );
    assert.equal(html.includes("<script>alert(1)</script>"), false);
    const page = new Page(html);
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(form.value("suffix"), '"><script>alert(1)</script>');
    assert.equal(visibleText(page.withAttr("data-invoice-prefix")[0]), "<b>X</b>-");
  });

  it("keeps the period form available when the selection is refused", async () => {
    const store = await seeded();
    const html = renderInvoicePeriodForm(
      inputOf(store, {
        values: { suffix: "12", from: "2026-12-20", to: "2026-12-14" },
        summary: "to must not be before from",
        errors: [{ field: "to", message: "to must not be before from" }],
      }),
    );
    const page = new Page(html);
    const form = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(form.value("from"), "2026-12-20");
    assert.equal(form.control("to")!.invalid, true);
  });
});

describe("D1 memo preview and total card", () => {
  it("shows the shared memo, Unbilled, the totals and the two client subtotals", async () => {
    const store = await seeded();
    const preview = previewOf(store);
    const pageHtml = renderInvoiceMemoPanel(inputOf(store), preview) + renderInvoiceTotalCard(
      inputOf(store),
      preview,
      previewDigest(preview, "12"),
    );
    const page = new Page(pageHtml);

    // The exact memo text the shared builder returns, read byte for byte.
    assert.equal(
      exactText(page.withAttr("data-invoice-memo-text")[0]),
      buildInvoiceMemo(store.snapshot(), { invoiceNumber: "12", from: START, to: END }),
    );

    assert.equal(visibleText(page.withAttr("data-invoice-status")[0]), "Unbilled");
    assert.match(visibleText(page.withAttr("data-invoice-memo")[0]), /leaves all 2 entries unbilled/);
    assert.equal(visibleText(page.withAttr("data-invoice-amount")[0]), "$155");
    assert.equal(
      visibleText(page.withAttr("data-invoice-summary")[0]),
      "1.75 hours · 2 entries · 2 clients",
    );
    const subtotals = page.withAttr("data-client-name").map((element) => visibleText(element));
    assert.deepEqual(subtotals, ["North", "South"]);
    assert.deepEqual(
      page.withAttr("data-client-amount").map((element) => visibleText(element)),
      ["$75", "$80"],
    );
  });

  it("groups the headline dollars while the memo keeps its ungrouped total", async () => {
    const store = await seededExample();
    const preview = previewOf(store);
    const page = new Page(
      renderInvoiceMemoPanel(inputOf(store), preview) +
        renderInvoiceTotalCard(inputOf(store), preview, previewDigest(preview, "12")),
    );
    assert.equal(visibleText(page.withAttr("data-invoice-amount")[0]), "$1,650");
    assert.equal(
      visibleText(page.withAttr("data-invoice-summary")[0]),
      "16.5 hours · 5 entries · 2 clients",
    );
    const memo = exactText(page.withAttr("data-invoice-memo-text")[0]);
    assert.equal(memo, buildInvoiceMemo(store.snapshot(), { invoiceNumber: "12", from: START, to: END }));
    assert.match(memo, /Total: 16\.5 hrs \$1650$/);
    assert.deepEqual(
      page.withAttr("data-client-amount").map((element) => visibleText(element)),
      ["$850", "$800"],
    );
  });

  it("groups a fractional four-or-more-digit headline and keeps its cents", async () => {
    const store = await openStore(tempDir(), { now: () => NOW });
    opened.push(store);
    await store.createClient({ name: "Fractional" });
    await store.createEngagement({ clientId: "client-1", name: "Retainer", hourlyRate: 246.91, roundingRule: "quarter_hour" });
    await store.updateTimeSettings({ invoice_prefix: "DEMO" });
    for (const date of ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"]) {
      await store.createTimeEntry({ engagementId: "engagement-1", date, minutes: 600, kind: "build", description: `Work ${date}`, state: "confirmed" });
    }
    const preview = previewOf(store);
    const page = new Page(renderInvoiceTotalCard(inputOf(store), preview, previewDigest(preview, "12")));
    assert.equal(visibleText(page.withAttr("data-invoice-amount")[0]), "$12,345.50");
    assert.equal(invoiceDollars(12345.5), "$12345.50", "the exported memo formatter stays ungrouped");
  });

  it("formats aggregate hours and dollars as the memo conventions do", () => {
    assert.equal(invoiceDollars(1650), "$1650");
    assert.equal(invoiceDollars(155.5), "$155.50");
    assert.equal(invoiceHours(1.75), "1.75");
    assert.equal(invoiceHours(2), "2");
    assert.equal(invoiceHours(0.8333), "0.83");
  });

  it("omits the mark trigger and assignment form for an empty selection", async () => {
    const store = await seeded();
    const empty = selectInvoicePreview(store.snapshot(), {
      suffix: "12",
      from: "2026-01-01",
      to: "2026-01-07",
    });
    const page = new Page(renderInvoiceTotalCard(inputOf(store), empty, previewDigest(empty, "12")));
    assert.equal(page.withAttr("data-invoice-mark-trigger").length, 0);
    assert.equal(page.withAttr("data-invoice-confirm").length, 0);
    assert.equal(page.withAttr("data-invoice-empty").length, 1);
  });

  it("escapes a hostile entry description once inside the memo pre", async () => {
    const store = await seeded();
    await store.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-16",
      minutes: 30,
      kind: "prep",
      description: "Fix <img src=x onerror=alert(1)> & close",
      state: "confirmed",
    });
    const preview = previewOf(store);
    const html = renderInvoiceMemoPanel(inputOf(store), preview);
    assert.equal(html.includes("<img"), false);
    const page = new Page(html);
    assert.equal(exactText(page.withAttr("data-invoice-memo-text")[0]), preview.memo);
  });
});

describe("D2 mark confirmation", () => {
  it("names the reviewed invoice, count and amount and posts only the five identities", async () => {
    const store = await seeded();
    const preview = previewOf(store);
    const digest = previewDigest(preview, "12");
    const page = new Page(renderInvoiceTotalCard(inputOf(store), preview, digest));

    const trigger = page.withAttr("data-invoice-mark-trigger")[0]!;
    assert.equal(visibleText(trigger), "Mark entries invoiced");
    const dialogId = trigger.attrs.find((entry) => entry.name === "popovertarget")?.value ?? "";
    const dialog = page.byId(dialogId);
    assert.notEqual(dialog, undefined, "the trigger targets its own labelled popover");
    const heading = dialog!.attrs.find((entry) => entry.name === "aria-labelledby")?.value ?? "";
    assert.match(visibleText(page.byId(heading)), /Mark 2 entries invoiced\?/);

    const confirm = new FormPage(
      page,
      page.within(page.withAttr("data-invoice-confirm")[0], "action")
        .find((element) => element.tag === "form")!,
    );
    assert.equal(visibleText(page.withAttr("data-confirm-number")[0]), "DEMO-12");
    assert.equal(visibleText(page.withAttr("data-confirm-amount")[0]), "$155");
    assert.equal(
      confirm.action,
      "/time/invoice-memo/mark",
      "the assignment posts to the fixed mark target",
    );
    assert.deepEqual(Object.keys(confirm.values).sort(), [
      "digest",
      "from",
      "invoiceNumber",
      "suffix",
      "to",
    ]);
    assert.equal(confirm.values["digest"], digest);
    assert.equal(confirm.values["invoiceNumber"], "DEMO-12");
    assert.equal(confirm.values["suffix"], "12");
    assert.equal(
      page.withAttr("data-invoice-cancel")[0]?.attrs.some((entry) => entry.name === "type" && entry.value === "button"),
      true,
      "Cancel does not submit",
    );
    const form = readInvoiceMarkForm(confirm.values);
    assert.deepEqual(invoiceMarkFields(preview, "12", digest), {
      suffix: "12",
      from: START,
      to: END,
      invoiceNumber: "DEMO-12",
      digest,
    });
    assert.equal(form.invoiceNumber, "DEMO-12");

    // Cancelling writes nothing: both entries keep their original empty numbers.
    assert.deepEqual(
      (store.snapshot().timeEntries ?? []).map((entry) => entry.invoiceNumber),
      ["", ""],
    );
  });

  it("marks the rendered values and refuses a stale review without writing", async () => {
    const store = await seeded();
    const preview = previewOf(store);
    const digest = previewDigest(preview, "12");
    const page = new Page(renderInvoiceTotalCard(inputOf(store), preview, digest));
    const confirm = new FormPage(
      page,
      page.within(page.withAttr("data-invoice-confirm")[0], "action")
        .find((element) => element.tag === "form")!,
    );
    const values = { ...confirm.values };

    // A tampered digest is refused as a correctable form error.
    await assert.rejects(
      () => post(store, "/time/invoice-memo/mark", { ...values, digest: "0".repeat(64) }),
      (error: unknown) => error instanceof FormError && /changed/.test((error as Error).message),
    );
    assert.deepEqual(
      (store.snapshot().timeEntries ?? []).map((entry) => entry.invoiceNumber),
      ["", ""],
    );

    // A new entry makes the review stale; the stale digest is refused again.
    await store.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-16",
      minutes: 30,
      kind: "prep",
      description: "Later",
      state: "confirmed",
    });
    await assert.rejects(
      () => post(store, "/time/invoice-memo/mark", values),
      (error: unknown) => error instanceof FormError && /changed/.test((error as Error).message),
    );

    // The fresh render assigns DEMO-12 to every reviewed entry and redirects to
    // the memo page, so the whole batch stays unchanged until it is re-reviewed.
    const fresh = previewOf(store);
    const freshPage = new Page(renderInvoiceTotalCard(inputOf(store), fresh, previewDigest(fresh, "12")));
    const freshConfirm = new FormPage(
      freshPage,
      freshPage.within(freshPage.withAttr("data-invoice-confirm")[0], "action")
        .find((element) => element.tag === "form")!,
    );
    const result = await post(store, "/time/invoice-memo/mark", { ...freshConfirm.values });
    assert.equal("location" in result ? result.location : "", "/time/invoice-memo");
    assert.deepEqual(
      (store.snapshot().timeEntries ?? []).map((entry) => entry.invoiceNumber),
      ["DEMO-12", "DEMO-12", "DEMO-12"],
    );
  });

  it("keeps the confirm popover out of the preview form", async () => {
    const store = await seeded();
    const preview = previewOf(store);
    const digest = previewDigest(preview, "12");
    const page = new Page(renderInvoiceTotalCard(inputOf(store), preview, digest));
    const period = new Page(renderInvoicePeriodForm(inputOf(store)));
    assert.equal(period.within(period.withAttr("data-invoice-period")[0], "data-invoice-mark-trigger").length, 0);
    assert.equal(page.withAttr("data-invoice-confirm").length, 1);
    assert.equal(renderInvoiceMarkConfirm(inputOf(store), preview, digest).includes("data-invoice-confirm"), true);
  });
});

describe("D3 locked invoice result", () => {
  it("shows both locked descriptions and one clear control each, then clears one entry at a time", async () => {
    const store = await seeded();
    const preview = previewOf(store);
    await post(store, "/time/invoice-memo/mark", {
      ...invoiceMarkFields(preview, "12", previewDigest(preview, "12")),
    });
    assert.equal(storedEntry(store, "time-1")!.invoiceNumber, "DEMO-12");
    assert.equal(storedEntry(store, "time-2")!.invoiceNumber, "DEMO-12");

    const locked = new Page(renderLockedInvoiceResult(inputOf(store), "DEMO-12"));
    const opener = locked.withAttr("data-locked-opener")[0];
    const group = locked.withAttr("data-locked-result")[0];
    assert.ok(opener !== undefined, "the result offers a labelled opener");
    assert.ok(group !== undefined, "the result renders its own dialog");
    assert.equal(attrOf(opener, "popovertarget"), group.id, "the opener targets the result dialog");
    assert.equal(attrOf(group, "popover"), "auto", "the dialog is a native auto popover");
    assert.equal(visibleText(locked.withAttr("data-locked-number")[0]), "DEMO-12");
    assert.ok(visibleText(group).includes("Invoice DEMO-12"), "the dialog heading names the invoice");
    assert.ok(visibleText(group).includes("Clear the invoice number on an entry to edit it again."), "the clearing explanation is shown");
    const done = locked.within(group, "data-locked-done");
    assert.equal(done.length, 1, "the result offers its Done action");
    assert.equal(done[0].href, "/time", "Done returns to Time");
    assert.equal(visibleText(done[0]), "Done");
    const labelledBy = attrOf(group, "aria-labelledby") ?? "";
    assert.notEqual(labelledBy, "", "the dialog is labelled by its heading");
    assert.ok(locked.descendants(group).some((element) => element.id === labelledBy), "the heading it is labelled by is inside the dialog");
    assert.match(
      visibleText(locked.withAttr("data-locked-summary")[0]),
      /2 entries locked · 1\.75 h · \$155/,
    );
    assert.deepEqual(
      locked.withAttr("data-entry-description").map((element) => visibleText(element)),
      ["North planning", "South build"],
    );
    const clearForms = locked
      .within(locked.withAttr("data-locked-list")[0], "action")
      .filter((element) => element.tag === "form")
      .map((form) => form.attrs.find((entry) => entry.name === "action")?.value ?? "");
    assert.deepEqual(clearForms.sort(), [
      "/time/time-1/clear-invoice",
      "/time/time-2/clear-invoice",
    ]);

    const lockForms = locked
      .within(group, "data-form")
      .filter((element) => element.tag === "form")
      .map((element) => new FormPage(locked, element));
    assert.deepEqual(
      lockForms.map((form) => attrOf(locked.within(form.element, "aria-label")[0], "aria-label")),
      ["Clear invoice for North planning", "Clear invoice for South build"],
      "each row's Clear invoice action names the description it clears",
    );
    assert.deepEqual(
      lockForms.map((form) => form.action),
      ["/time/time-1/clear-invoice", "/time/time-2/clear-invoice"],
    );
    const firstClear = lockForms[0];
    assert.deepEqual(Object.keys(firstClear.values), ["id"], "each clear posts only the committed id");

    // Clear time-1: time-2 stays locked and time-1 is available for editing.
    await post(store, "/time/time-1/clear-invoice", { id: "time-1" });
    assert.equal(storedEntry(store, "time-1")!.invoiceNumber, "");
    assert.equal(storedEntry(store, "time-2")!.invoiceNumber, "DEMO-12");

    const remaining = new Page(renderLockedInvoiceResult(inputOf(store), "DEMO-12"));
    assert.deepEqual(
      remaining.withAttr("data-entry-description").map((element) => visibleText(element)),
      ["South build"],
    );
    assert.match(visibleText(remaining.withAttr("data-locked-summary")[0]), /1 entry locked/);

    // The unlocked entry can be edited through the ordinary editor route.
    await post(store, "/time/time-1", {
      id: "time-1",
      date: "2026-12-14",
      minutes: "60",
      kind: "prep",
      type: "billable",
      description: "North planning, extended",
      rate: "100",
      state: "confirmed",
      action: "",
    });
    assert.equal(storedEntry(store, "time-1")!.minutes, 60);
    assert.equal(storedEntry(store, "time-1")!.description, "North planning, extended");

    // Clearing the last entry leaves an explicit zero-locked-entry result.
    await post(store, "/time/time-2/clear-invoice", { id: "time-2" });
    const empty = new Page(renderLockedInvoiceResult(inputOf(store), "DEMO-12"));
    assert.equal(empty.withAttr("data-locked-list").length, 0);
    assert.match(visibleText(empty.withAttr("data-locked-empty")[0]), /No entries are locked/);
  });

  it("selects a locked result from a fresh snapshot by exact nonempty invoice number", async () => {
    const store = await seeded();
    const snapshot = store.snapshot();
    assert.deepEqual(selectLockedInvoice(snapshot, "").entries, []);
    const preview = previewOf(store);
    await post(store, "/time/invoice-memo/mark", {
      ...invoiceMarkFields(preview, "12", previewDigest(preview, "12")),
    });
    const fresh = selectLockedInvoice(store.snapshot(), "DEMO-12");
    assert.deepEqual(fresh.entries.map((entry) => entry.id), ["time-1", "time-2"]);
    assert.equal(fresh.totals.count, 2);
    assert.equal(fresh.totals.amount, 155);
    assert.equal(selectLockedInvoice(store.snapshot(), "DEMO-1").entries.length, 0);
  });
});

describe("unpriced work and context composition", () => {
  it("links each unpriced entry to its editor from the submitted period", async () => {
    const store = await seeded();
    await store.createEngagement({ clientId: "client-2", name: "Unpriced" });
    await store.createTimeEntry({
      engagementId: "engagement-3",
      date: "2026-12-17",
      minutes: 30,
      kind: "prep",
      description: "Unpriced work",
      state: "confirmed",
    });
    const affected = selectUnpricedInvoiceEntries(store.snapshot(), START, END);
    assert.deepEqual(affected.map((entry) => entry.id), ["time-3"]);
    const page = new Page(renderUnpricedNotice(inputOf(store), affected));
    const links = page.withAttr("data-unpriced-link");
    assert.equal(links.length, 1);
    assert.equal(links[0].href, "/time/time-3");
    assert.match(visibleText(links[0]), /Unpriced work/);
    assert.match(visibleText(links[0]), /time-3/);
    assert.equal(renderUnpricedNotice(inputOf(store), []), "");
  });

  it("composes the review from a preview context and keeps the digest intact", async () => {
    const store = await seeded();
    const preview = previewOf(store);
    const digest = previewDigest(preview, "12");
    const context = {
      snapshot: store.snapshot(),
      now: NOW,
      preview,
      digest,
      suffix: "12",
    };
    const html = renderInvoicePreviewFromContext(context, "inv");
    const page = new Page(html);
    const period = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(period.value("suffix"), "12");
    assert.equal(period.value("from"), START);
    assert.equal(period.value("to"), END);
    const confirm = new FormPage(
      page,
      page.within(page.withAttr("data-invoice-confirm")[0], "action")
        .find((element) => element.tag === "form")!,
    );
    assert.equal(confirm.values["digest"], digest);
    assert.equal(
      exactText(page.withAttr("data-invoice-memo-text")[0]),
      buildInvoiceMemo(store.snapshot(), { invoiceNumber: "12", from: START, to: END }),
    );
  });

  it("keeps the literal supplied suffix and digest through the composed review", async () => {
    const store = await seeded();
    const suffix = " 12 ";
    const preview = previewOf(store, suffix);
    const digest = previewDigest(preview, suffix);
    const context = {
      snapshot: store.snapshot(),
      now: NOW,
      preview,
      digest,
      suffix,
    };
    const page = new Page(renderInvoicePreviewFromContext(context, "inv"));
    const period = new FormPage(page, page.withAttr("data-invoice-period")[0]);
    assert.equal(period.value("suffix"), suffix, "the period form retains the literal suffix");
    assert.equal(period.value("from"), START);
    assert.equal(period.value("to"), END);
    const confirm = new FormPage(
      page,
      page.within(page.withAttr("data-invoice-confirm")[0], "action")
        .find((element) => element.tag === "form")!,
    );
    assert.equal(confirm.values["suffix"], suffix, "the confirmation keeps the literal suffix");
    assert.equal(confirm.values["digest"], digest, "the supplied digest is kept");
    assert.equal(confirm.values["invoiceNumber"], preview.invoiceNumber, "the normalized number is kept");
    assert.equal(confirm.values["invoiceNumber"], "DEMO-12");
  });
});
