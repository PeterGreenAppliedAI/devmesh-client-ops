/**
 * Registered-server invoice memo tests: the populated reviewed preview, the
 * stale-mark refusal form, the mark confirmation and the single-entry clear.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { buildInvoiceMemo, selectInvoicePreview } from "../src/invoice-memo.ts";
import { previewDigest } from "../src/time-routes.ts";
import { Page, attrOf, exactText, visibleText } from "./page-reader.ts";
import { FormPage, readForm } from "./form-page.ts";
import { LAYOUT_EPSILON, VIEWPORT_HEIGHT, browserStyles, launchChromium, renderedBox, type Box, type BrowserPage, type Theme } from "./browser-styles.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-invoice-pages-"));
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
  options: { method?: string; path?: string; form?: Record<string, string> | URLSearchParams } = {},
): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined
    ? ""
    : options.form instanceof URLSearchParams
      ? options.form.toString()
      : new URLSearchParams(options.form).toString();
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
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const NOW = new Date(Date.UTC(2026, 11, 18, 12, 0));

/**
 * One fresh application with its synthetic workspace seeded at the supplied
 * reference instant: two clients, one engagement each and the DEMO prefix, and
 * no time entries. Both the store and the route table read the same clock.
 */
async function startAt(reference: Date): Promise<{ store: Store; base: string; dir: string }> {
  const dir = tempDir();
  const now = () => reference;
  const store = await openStore(dir, { now });
  opened.push(store);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now }), now });
  servers.push(server);
  await store.createClient({ name: "North" });
  await store.createClient({ name: "South" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.createEngagement({ clientId: "client-2", name: "Support", hourlyRate: 100, roundingRule: "quarter_hour" });
  await store.updateTimeSettings({ invoice_prefix: "DEMO" });
  return { store, base: server.origin, dir };
}

async function startApp(): Promise<{ store: Store; base: string; dir: string }> {
  const started = await startAt(NOW);
  const { store } = started;
  await store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-14", minutes: 45, kind: "prep", description: "North planning", state: "confirmed" });
  await store.createTimeEntry({ engagementId: "engagement-2", date: "2026-12-15", minutes: 60, kind: "build", description: "South build", state: "confirmed" });
  return started;
}

/** One fresh application whose two confirmed entries are both locked on DEMO-12. */
async function startLockedApp(): Promise<{ store: Store; base: string; dir: string }> {
  const started = await startApp();
  await started.store.setTimeEntriesInvoice(["time-1", "time-2"], "DEMO-12");
  return started;
}

/** A URL-encoded form retaining repeated controls and literal field names. */
function formParams(...entries: readonly (readonly [string, string])[]): URLSearchParams {
  const params = new URLSearchParams();
  for (const [name, value] of entries) params.append(name, value);
  return params;
}

/** The stored workspace document text of one application directory. */
function workspaceBytes(dir: string): string {
  return readFileSync(join(dir, "workspace.json"), "utf8");
}

/** The stored time-entry records persisted in the workspace document. */
function storedTimeEntries(dir: string): readonly Record<string, unknown>[] {
  const document = JSON.parse(workspaceBytes(dir)) as { timeEntries?: readonly Record<string, unknown>[] };
  return document.timeEntries ?? [];
}

/** The visible words of the page's form alert. */
function alertText(html: string): string {
  const alerts = new Page(html).having("role", "alert");
  assert.equal(alerts.length, 1, "the refusal page shows one alert");
  return visibleText(alerts[0]);
}

/** The one form inside a marked scope of a page, read through the shared reader. */
function scopedForm(html: string, marker: string): FormPage {
  const page = new Page(html);
  const scopes = page.withAttr(marker);
  assert.equal(scopes.length, 1, `the page carries one ${marker} scope`);
  const scope = scopes[0];
  if (scope.tag === "form") return new FormPage(page, scope);
  const forms = page.descendants(scope).filter((element) => element.tag === "form");
  assert.equal(forms.length, 1, `the ${marker} scope carries one form`);
  return new FormPage(page, forms[0]);
}

/** The five-entry example workspace: two clients at $100/hour, 16.5 hours and $1,650. */
async function startExampleApp(): Promise<{ store: Store; base: string; dir: string }> {
  const dir = tempDir();
  const store = await openStore(dir, { now: () => NOW });
  opened.push(store);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now: () => NOW }), now: () => NOW });
  servers.push(server);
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
  return { store, base: server.origin, dir };
}


/** The two colour schemes the rendered invoice layout is measured in. */
const THEMES: readonly Theme[] = ["light", "dark"];
/** The phone width, where the period form pairs the two dates. */
const PHONE_WIDTH = 390;
/** The desktop width, where the period form is one row. */
const DESKTOP_WIDTH = 1366;
/** The narrow desktop width after the rail appears, where the period form pairs the dates. */
const NARROW_DESKTOP_WIDTH = 901;

/** The measure of one rendered control box, with its usable content width. */
interface MeasuredControl {
  readonly box: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number };
  readonly usableWidth: number;
}

/** One control measured inside the rendered period form. */
async function measureField(view: BrowserPage, field: string): Promise<MeasuredControl> {
  const locator = view.locator(`[data-invoice-period] [data-field="${field}"]`);
  assert.equal(await locator.count(), 1, `the ${field} control is rendered once`);
  const box = await renderedBox(locator, `${field} control`);
  const inset = await locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return (
      parseFloat(style.borderLeftWidth) +
      parseFloat(style.borderRightWidth) +
      parseFloat(style.paddingLeft) +
      parseFloat(style.paddingRight)
    );
  });
  return { box, usableWidth: box.width - inset };
}

/** One unconstrained browser-rendered text measurement and its line count. */
interface MeasuredText {
  readonly text: string;
  readonly width: number;
  readonly rectCount: number;
}

/**
 * Settle the document's fonts and two animation frames before a populated
 * measurement reads the live controls. A JavaScript-disabled document never
 * resolves the awaited font promise, so the settle is bounded and leaves the
 * already-loaded document in place.
 */
async function settleLayout(view: BrowserPage): Promise<void> {
  const settling = view.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    settling.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 200);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

/**
 * Measure the live suffix text in an off-screen, non-wrapping browser probe
 * carrying the input's own computed typography, independent of the constrained
 * control. The probe is removed before returning.
 */
async function measureSuffixText(view: BrowserPage): Promise<MeasuredText> {
  const locator = view.locator('[data-invoice-period] [data-field="suffix"]');
  assert.equal(await locator.count(), 1, "the suffix control is rendered once");
  return await locator.evaluate((element) => {
    const input = element as HTMLInputElement;
    const style = getComputedStyle(input);
    const probe = document.createElement("span");
    probe.textContent = input.value;
    probe.style.cssText =
      "position:absolute;left:-9999px;top:-9999px;visibility:hidden;margin:0;padding:0;border:0;white-space:pre;";
    for (const name of [
      "font-family",
      "font-size",
      "font-style",
      "font-variant",
      "font-variant-numeric",
      "font-weight",
      "font-kerning",
      "letter-spacing",
      "text-transform",
      "word-spacing",
    ]) {
      probe.style.setProperty(name, style.getPropertyValue(name));
    }
    document.body.appendChild(probe);
    try {
      return {
        text: input.value,
        width: probe.getBoundingClientRect().width,
        rectCount: probe.getClientRects().length,
      };
    } finally {
      probe.remove();
    }
  });
}

/**
 * Measure one live native date control's intrinsic border-box width with an
 * off-screen, intrinsically sized date-input clone carrying the same value,
 * typography, padding, borders and native picker, with no imposed width or flex
 * constraints. The clone is removed before returning.
 */
async function measureDateIntrinsic(
  view: BrowserPage,
  field: string,
): Promise<{ readonly value: string; readonly width: number }> {
  const locator = view.locator(`[data-invoice-period] [data-field="${field}"]`);
  assert.equal(await locator.count(), 1, `the ${field} control is rendered once`);
  return await locator.evaluate((element) => {
    const input = element as HTMLInputElement;
    const style = getComputedStyle(input);
    const clone = document.createElement("input");
    clone.type = "date";
    clone.value = input.value;
    clone.style.cssText =
      "position:absolute;left:-9999px;top:-9999px;visibility:hidden;width:auto;min-width:0;max-width:none;flex:0 0 auto;box-sizing:border-box;margin:0;";
    for (const name of [
      "font-family",
      "font-size",
      "font-style",
      "font-variant",
      "font-variant-numeric",
      "font-weight",
      "font-kerning",
      "letter-spacing",
      "text-transform",
      "word-spacing",
      "padding-top",
      "padding-right",
      "padding-bottom",
      "padding-left",
      "border-top-width",
      "border-right-width",
      "border-bottom-width",
      "border-left-width",
      "border-top-style",
      "border-right-style",
      "border-bottom-style",
      "border-left-style",
      "border-radius",
      "color-scheme",
    ]) {
      clone.style.setProperty(name, style.getPropertyValue(name));
    }
    document.body.appendChild(clone);
    try {
      return { value: clone.value, width: clone.getBoundingClientRect().width };
    } finally {
      clone.remove();
    }
  });
}

/** Measure the configured prefix text as the browser laid it out. */
async function measurePrefixText(view: BrowserPage): Promise<MeasuredText> {
  const locator = view.locator("[data-invoice-prefix]").first();
  assert.equal(await locator.count(), 1, "the prefix is rendered once");
  return await locator.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = [...range.getClientRects()];
    return {
      text: (element.textContent ?? "").trim(),
      width: rects.reduce((total, rect) => total + rect.width, 0),
      rectCount: rects.length,
    };
  });
}

/** The rendered period form's own outer box. */
async function measurePeriod(view: BrowserPage): Promise<MeasuredControl> {
  const box = await renderedBox(view.locator("[data-invoice-period]").first(), "period form");
  return { box, usableWidth: box.width };
}

/** The one rendered submit action of the period form. */
async function measureSubmit(view: BrowserPage): Promise<MeasuredControl> {
  const box = await renderedBox(view.locator('[data-invoice-period] button[type="submit"]'), "Update preview button");
  return { box, usableWidth: box.width };
}

/** One rendered inline correction: the field it names, its words and its box. */
interface RenderedCorrection {
  readonly field: string;
  readonly text: string;
  readonly box: Box;
}

/** Every inline correction the rendered period form shows, in document order. */
async function measureCorrections(view: BrowserPage): Promise<readonly RenderedCorrection[]> {
  const locator = view.locator("[data-invoice-period] [data-field-errors]");
  const count = await locator.count();
  const readings: RenderedCorrection[] = [];
  for (let index = 0; index < count; index += 1) {
    const one = locator.nth(index);
    const field = (await one.getAttribute("data-field-errors")) ?? "";
    assert.notEqual(field, "", "every inline correction names the field it belongs to");
    readings.push({
      field,
      text: (await one.innerText()).trim(),
      box: await renderedBox(one, `the ${field} correction`),
    });
  }
  return readings;
}

/**
 * Assert one control's visible correction is associated with it: the control is
 * marked invalid, its aria-describedby resolves to the one correction that names
 * its field, and that correction is visible and reads as the expected refusal.
 */
async function assertFieldCorrection(
  view: BrowserPage,
  field: string,
  expected: RegExp,
  at: string,
): Promise<void> {
  const input = view.locator(`[data-invoice-period] [data-field="${field}"]`);
  assert.equal(await input.count(), 1, `${at}: the ${field} control is rendered once`);
  assert.equal(await input.getAttribute("aria-invalid"), "true", `${at}: the ${field} control is marked invalid`);
  const describedBy = (await input.getAttribute("aria-describedby")) ?? "";
  const tokens = describedBy.split(/\s+/).filter((token) => token !== "");
  assert.equal(tokens.length, 1, `${at}: the ${field} control describes one correction (${JSON.stringify(describedBy)})`);
  const corrections = view.locator(`[data-invoice-period] [data-field-errors="${field}"]`);
  assert.equal(await corrections.count(), 1, `${at}: the page shows one inline correction beside ${field}`);
  assert.equal(await corrections.isVisible(), true, `${at}: the ${field} correction is visible`);
  assert.equal(
    await corrections.getAttribute("id"),
    tokens[0],
    `${at}: the ${field} correction is the element its control describes`,
  );
  const text = (await corrections.innerText()).trim();
  assert.match(text, expected, `${at}: the ${field} correction explains the refusal`);
}

/**
 * Assert the rendered period form's layout contract at one width and theme:
 * every control inside the form and viewport, no horizontal scrolling, room for
 * the value and the native picker, and the width's own arrangement.
 */
async function assertPeriodLayout(
  view: BrowserPage,
  width: number,
  at: string,
  options: { readonly aligned?: boolean; readonly populated?: boolean } = {},
): Promise<void> {
  const number = await measureField(view, "suffix");
  const from = await measureField(view, "from");
  const to = await measureField(view, "to");
  const submit = await measureSubmit(view);
  const form = await measurePeriod(view);
  const prefixBox = await renderedBox(view.locator("[data-invoice-prefix]").first(), "invoice prefix");
  const corrections = await measureCorrections(view);
  const dateCorrections = corrections.filter(
    (correction) => correction.field === "from" || correction.field === "to",
  );
  for (const correction of dateCorrections) {
    const own = correction.field === "from" ? from : to;
    assert.ok(
      correction.box.top >= own.box.bottom - LAYOUT_EPSILON,
      `${at}: the ${correction.field} correction sits below its own input (${correction.box.top} vs ${own.box.bottom})`,
    );
    assert.ok(
      correction.box.left >= own.box.left - LAYOUT_EPSILON,
      `${at}: the ${correction.field} correction starts within its own field`,
    );
    assert.ok(
      correction.box.right <= own.box.right + LAYOUT_EPSILON,
      `${at}: the ${correction.field} correction ends within its own field (${correction.box.right} vs ${own.box.right})`,
    );
  }
  const viewportWidth = await view.evaluate(() => document.documentElement.clientWidth);
  const scrollWidth = await view.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(scrollWidth <= viewportWidth + LAYOUT_EPSILON, `${at}: the page does not scroll horizontally (${scrollWidth} vs ${viewportWidth})`);

  for (const [name, control] of [["suffix", number], ["from", from], ["to", to], ["submit", submit]] as const) {
    assert.ok(control.box.left >= form.box.left - LAYOUT_EPSILON, `${at}: ${name} starts inside the period form`);
    assert.ok(control.box.right <= form.box.right + LAYOUT_EPSILON, `${at}: ${name} ends inside the period form`);
    assert.ok(control.box.left >= -LAYOUT_EPSILON, `${at}: ${name} starts inside the viewport`);
    assert.ok(
      control.box.right <= viewportWidth + LAYOUT_EPSILON,
      `${at}: ${name} ends inside the viewport (${control.box.right} vs ${viewportWidth})`,
    );
  }

  // The configured prefix sits inside the form and viewport, beside and clear of the suffix.
  assert.ok(prefixBox.left >= form.box.left - LAYOUT_EPSILON, `${at}: the prefix starts inside the period form`);
  assert.ok(prefixBox.right <= form.box.right + LAYOUT_EPSILON, `${at}: the prefix ends inside the period form`);
  assert.ok(prefixBox.left >= -LAYOUT_EPSILON, `${at}: the prefix starts inside the viewport`);
  assert.ok(prefixBox.right <= viewportWidth + LAYOUT_EPSILON, `${at}: the prefix ends inside the viewport`);
  assert.ok(
    prefixBox.right <= number.box.left + LAYOUT_EPSILON,
    `${at}: the prefix stays left of and clear of the suffix (${prefixBox.right} vs ${number.box.left})`,
  );
  assert.ok(
    Math.abs(prefixBox.top - number.box.top) <= number.box.height && prefixBox.bottom >= number.box.top,
    `${at}: the prefix stays beside the suffix on the same row`,
  );

  // The prefix text renders in full on one line inside its own rendered box.
  const prefixText = await measurePrefixText(view);
  const prefixInset = await view.locator("[data-invoice-prefix]").first().evaluate((element) => {
    const style = getComputedStyle(element);
    return (
      parseFloat(style.borderLeftWidth) +
      parseFloat(style.borderRightWidth) +
      parseFloat(style.paddingLeft) +
      parseFloat(style.paddingRight)
    );
  });
  assert.equal(prefixText.text, "DEMO-", `${at}: the prefix text is the configured DEMO-`);
  assert.equal(prefixText.rectCount, 1, `${at}: the prefix text stays on one line`);
  assert.ok(
    prefixText.width <= prefixBox.width - prefixInset + LAYOUT_EPSILON,
    `${at}: the prefix text fits its rendered box (${prefixText.width} vs ${prefixBox.width - prefixInset})`,
  );

  assert.ok(number.usableWidth >= 40, `${at}: the suffix keeps usable room for its digits (${number.usableWidth})`);
  for (const [name, control] of [["from", from], ["to", to]] as const) {
    assert.ok(
      control.usableWidth >= 110,
      `${at}: the ${name} date keeps room for its value and picker (${control.usableWidth})`,
    );
  }
  assert.ok(submit.box.height >= 44 - LAYOUT_EPSILON, `${at}: the action keeps its full touch height`);

  // A populated review must fit the actual value rather than only the minimum
  // floor: the live suffix text and an intrinsically sized native date control
  // carrying the same value, typography, padding, borders and picker must fit
  // inside the rendered controls they belong to.
  if (options.populated === true) {
    await settleLayout(view);
    const suffixText = await measureSuffixText(view);
    assert.notEqual(suffixText.text, "", `${at}: the reviewed suffix is populated`);
    assert.equal(suffixText.rectCount, 1, `${at}: the suffix text stays on one line`);
    assert.ok(
      suffixText.width <= number.usableWidth + LAYOUT_EPSILON,
      `${at}: the suffix text ${JSON.stringify(suffixText.text)} fits its control (${suffixText.width} vs ${number.usableWidth})`,
    );
    for (const [name, control] of [["from", from], ["to", to]] as const) {
      const liveValue = await view
        .locator(`[data-invoice-period] [data-field="${name}"]`)
        .inputValue();
      if (liveValue === "") continue;
      const intrinsic = await measureDateIntrinsic(view, name);
      assert.equal(intrinsic.value, liveValue, `${at}: the ${name} measurement uses the live date`);
      assert.ok(
        intrinsic.width <= control.box.width + LAYOUT_EPSILON,
        `${at}: the ${name} date ${liveValue} and its picker fit the rendered control (${intrinsic.width} vs ${control.box.width})`,
      );
    }
  }

  // Suffix, dates and action never overlap, whichever axis the width reflows along.
  const apart = (one: MeasuredControl, other: MeasuredControl, what: string): void => {
    const separated =
      one.box.right <= other.box.left + LAYOUT_EPSILON ||
      other.box.right <= one.box.left + LAYOUT_EPSILON ||
      one.box.bottom <= other.box.top + LAYOUT_EPSILON ||
      other.box.bottom <= one.box.top + LAYOUT_EPSILON;
    assert.ok(separated, `${at}: ${what} occupy non-overlapping boxes`);
  };
  apart(number, from, "the suffix and From");
  apart(number, to, "the suffix and To");
  apart(number, submit, "the suffix and the action");
  apart(from, to, "From and To");
  apart(from, submit, "From and the action");
  apart(to, submit, "To and the action");

  // The width's own arrangement, named explicitly: the phone (390 px) and the
  // narrow desktop after the rail appears (901 px) pair the two dates in one
  // row with the number group above them and the action spanning the pair;
  // the desktop (1366 px) lays all four controls out in one row.
  assert.ok(
    width === PHONE_WIDTH || width === NARROW_DESKTOP_WIDTH || width === DESKTOP_WIDTH,
    `${at}: the width is one of the measured layouts`,
  );
  const paired = width === PHONE_WIDTH || width === NARROW_DESKTOP_WIDTH;
  if (paired) {
    // The number group first, then both dates in one equal-width row starting
    // from the same top edge, then the action below the taller field.
    assert.ok(number.box.bottom <= from.box.top + LAYOUT_EPSILON, `${at}: the number group sits above the dates`);
    assert.ok(
      Math.abs(from.box.top - to.box.top) <= LAYOUT_EPSILON,
      `${at}: From and To start level on one row (${from.box.top} vs ${to.box.top})`,
    );
    assert.ok(from.box.right <= to.box.left + LAYOUT_EPSILON, `${at}: From sits left of To with no overlap`);
    assert.ok(Math.abs(from.box.width - to.box.width) <= LAYOUT_EPSILON, `${at}: both dates share one width`);
    assert.ok(submit.box.top >= Math.max(from.box.bottom, to.box.bottom) - LAYOUT_EPSILON, `${at}: the action follows the dates`);
    for (const correction of dateCorrections) {
      assert.ok(
        submit.box.top >= correction.box.bottom - LAYOUT_EPSILON,
        `${at}: the action sits below the ${correction.field} correction (${submit.box.top} vs ${correction.box.bottom})`,
      );
    }
    const pairLeft = Math.min(from.box.left, to.box.left);
    const pairRight = Math.max(from.box.right, to.box.right);
    assert.ok(
      prefixBox.left <= pairLeft + LAYOUT_EPSILON,
      `${at}: the number group starts at the pair's left edge (${prefixBox.left} vs ${pairLeft})`,
    );
    assert.ok(submit.box.left <= pairLeft + LAYOUT_EPSILON, `${at}: the action starts at the pair's left edge`);
    assert.ok(submit.box.right >= pairRight - LAYOUT_EPSILON, `${at}: the action reaches the pair's right edge`);
  } else {
    // One row of bottom-aligned controls, unobstructed.
    assert.ok(Math.abs(from.box.bottom - to.box.bottom) <= LAYOUT_EPSILON, `${at}: both dates share a bottom edge`);
    if (options.aligned !== false) {
      assert.ok(Math.abs(number.box.bottom - from.box.bottom) <= LAYOUT_EPSILON, `${at}: the number group bottom-aligns with the dates`);
      assert.ok(Math.abs(submit.box.bottom - from.box.bottom) <= LAYOUT_EPSILON, `${at}: the action bottom-aligns with the dates`);
    }
    assert.ok(from.box.right <= to.box.left + LAYOUT_EPSILON, `${at}: From sits left of To with no overlap`);
    assert.ok(to.box.right <= submit.box.left + LAYOUT_EPSILON, `${at}: the dates stay left of the action`);
  }

  const prefix = (await view.locator("[data-invoice-prefix]").first().innerText()).trim();
  assert.equal(prefix, "DEMO-", `${at}: the complete prefix is shown`);
  for (const field of ["suffix", "from", "to"]) {
    const locator = view.locator(`[data-invoice-period] [data-field="${field}"]`);
    assert.equal(await locator.isEditable(), true, `${at}: the ${field} control stays editable`);
  }
}

describe("registered invoice memo pages", () => {
  it("defaults to the local Monday through today on a Wednesday morning", async () => {
    const { base } = await startAt(new Date(2026, 11, 16, 9));
    const reply = await send(base, { path: "/time/invoice-memo" });
    assert.equal(reply.status, 200);
    const period = scopedForm(reply.body, "data-invoice-period");
    assert.equal(period.value("from"), "2026-12-14");
    assert.equal(period.value("to"), "2026-12-16");
    assert.equal(period.value("suffix"), "");
  });

  it("defaults a Saturday review through Saturday and previews its billable work", async () => {
    const { store, base, dir } = await startAt(new Date(2026, 11, 19, 12));
    const entries: readonly (readonly [string, number])[] = [
      ["2026-12-14", 60],
      ["2026-12-19", 60],
      ["2026-12-20", 60],
    ];
    const descriptions = ["Monday build", "Saturday build", "Sunday build"];
    for (let index = 0; index < entries.length; index += 1) {
      const [date, minutes] = entries[index];
      await store.createTimeEntry({
        engagementId: "engagement-1",
        date,
        minutes,
        kind: "build",
        type: "billable",
        description: descriptions[index],
        state: "confirmed",
      });
    }

    const opening = await send(base, { path: "/time/invoice-memo" });
    assert.equal(opening.status, 200);
    const form = scopedForm(opening.body, "data-invoice-period");
    assert.equal(form.value("from"), "2026-12-14");
    assert.equal(form.value("to"), "2026-12-19");

    const preview = await send(base, {
      method: "POST",
      path: form.action,
      form: { ...form.values, suffix: "12" },
    });
    assert.equal(preview.status, 200);
    const previewPage = new Page(preview.body);
    assert.equal(previewPage.withAttr("data-invoice-review").length, 1, "the response is the reviewed page");
    const memo = exactText(previewPage.withAttr("data-invoice-memo-text")[0]);
    assert.equal(
      memo,
      [
        "Invoice DEMO-12, period 12/14 to 12/19",
        "12/14 North: Monday build, 1 hrs $100 $100",
        "12/19 North: Saturday build, 1 hrs $100 $100",
        "North: 2 hrs $200",
        "Total: 2 hrs $200",
      ].join("\n"),
    );
    assert.ok(!memo.includes("Sunday build"), "the December 20 entry stays outside the default period");
    const monday = memo.indexOf("Monday build");
    const saturday = memo.indexOf("Saturday build");
    assert.ok(monday >= 0 && saturday > monday, "the entries appear in date order");
    const stored = storedTimeEntries(dir);
    assert.equal(stored.length, 3, "all three entries are stored");
    assert.deepEqual(stored.map((entry) => entry["invoiceNumber"]), ["", "", ""], "previewing keeps every invoice number empty");
  });

  it("D1: shows the prefix prerequisite at a cleared prefix and refuses a dates-only POST", async () => {
    const { store, base, dir } = await startAt(new Date(2026, 11, 19, 12));
    await store.updateTimeSettings({ invoice_prefix: "" });
    await store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-14", minutes: 60, kind: "build", description: "Monday build", state: "confirmed" });
    const before = store.snapshot();
    const bytes = workspaceBytes(dir);

    const opening = await send(base, { path: "/time/invoice-memo" });
    assert.equal(opening.status, 200);
    const page = new Page(opening.body);
    const form = scopedForm(opening.body, "data-invoice-period");
    assert.equal(form.value("from"), "2026-12-14");
    assert.equal(form.value("to"), "2026-12-19");
    assert.equal(form.control("from")?.label, "From");
    assert.equal(form.control("to")?.label, "To");
    assert.equal(form.control("suffix"), undefined, "no suffix field is offered without a prefix");
    assert.equal(form.controlLabeled("Invoice suffix"), undefined, "no suffix label is offered without a prefix");
    assert.equal(page.withAttr("data-invoice-prefix").length, 0);
    const prerequisite = page.withAttr("data-invoice-prefix-missing");
    assert.equal(prerequisite.length, 1, "one prefix prerequisite is shown");
    const settings = page.links(prerequisite[0]).filter((anchor) => anchor.href === "/time#settings");
    assert.equal(settings.length, 1, "the prerequisite offers one Time settings action");
    assert.equal(visibleText(settings[0]), "Time settings");
    const submit = page
      .descendants(form.element)
      .filter((element) => element.tag === "button" && attrOf(element, "type") === "submit");
    assert.equal(submit.length, 1, "Update preview is the form's sole submit");
    assert.equal(submit[0].attrs.some((entry) => entry.name === "disabled"), true, "the submit is natively disabled");
    assert.equal(form.submitLabel, "Update preview");
    assert.equal(page.having("role", "alert").length, 0);
    // Both unreviewed cards: memo with Unbilled and setup guidance, total with explanation and disabled action.
    const memoCard = page.withAttr("data-invoice-memo");
    const totalCard = page.withAttr("data-invoice-total");
    assert.equal(memoCard.length, 1);
    assert.equal(totalCard.length, 1);
    assert.equal(visibleText(page.withAttr("data-invoice-status")[0]), "Unbilled");
    assert.match(visibleText(memoCard[0]), /Memo preview/);
    assert.match(visibleText(page.withAttr("data-invoice-memo-guidance")[0]), /memo text appears here once a preview has been built/);
    assert.match(visibleText(totalCard[0]), /Invoice total/);
    assert.match(visibleText(page.withAttr("data-invoice-total-guidance")[0]), /preview/);
    const disabled = page.within(totalCard[0], "disabled");
    assert.equal(disabled.length, 1);
    assert.equal(visibleText(disabled[0]), "Mark entries invoiced");
    assert.equal(page.withAttr("data-invoice-memo-text").length, 0, "no memo lines appear before a review");
    assert.equal(page.withAttr("data-invoice-amount").length, 0, "no calculated amount appears before a review");
    assert.equal(page.withAttr("data-invoice-confirm").length, 0, "no confirmation form appears before a review");
    assert.equal(page.withAttr("data-invoice-mark-trigger").length, 0);

    // A direct POST carrying only the two dates is refused with the same setup.
    const refused = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { from: "2026-12-14", to: "2026-12-19" },
    });
    assert.equal(refused.status, 400);
    const refusedPage = new Page(refused.body);
    const refusedForm = scopedForm(refused.body, "data-invoice-period");
    assert.equal(refusedForm.value("from"), "2026-12-14", "the submitted dates are retained");
    assert.equal(refusedForm.value("to"), "2026-12-19");
    assert.equal(refusedPage.withAttr("data-invoice-prefix-missing").length, 1, "the instruction appears once");
    assert.equal(refusedPage.withAttr("data-invoice-prefix").length, 0);
    assert.equal(refusedPage.withAttr("data-invoice-memo-text").length, 0);
    assert.equal(refusedPage.withAttr("data-invoice-amount").length, 0);
    const alerts = refusedPage.having("role", "alert");
    for (const alert of alerts) {
      assert.equal(/suffix/i.test(visibleText(alert)), false, "no suffix validation is presented without a suffix field");
    }
    assert.equal(refusedPage.having("role", "alert").length, 0, "no empty alert or duplicate setup sentence is shown");
    assert.deepEqual(store.snapshot(), before, "the refusal writes nothing");
    assert.equal(workspaceBytes(dir), bytes, "the workspace bytes are unchanged");
  });

  it("D2: explains the suffix step on the configured opening page without derived output", async () => {
    const { base } = await startExampleApp();
    const opening = await send(base, { path: "/time/invoice-memo" });
    assert.equal(opening.status, 200);
    const page = new Page(opening.body);
    const form = scopedForm(opening.body, "data-invoice-period");
    assert.equal(visibleText(page.withAttr("data-invoice-prefix")[0]), "DEMO-");
    assert.equal(form.control("suffix")?.required, true);
    assert.equal(form.value("suffix"), "");
    assert.equal(form.value("from"), "2026-12-14");
    assert.equal(form.value("to"), "2026-12-18");
    const submit = page
      .descendants(form.element)
      .filter((element) => element.tag === "button" && attrOf(element, "type") === "submit")[0];
    assert.equal(submit.attrs.some((entry) => entry.name === "disabled"), false, "the configured submit stays enabled");
    assert.equal(visibleText(page.withAttr("data-invoice-status")[0]), "Unbilled");
    const memoGuidance = visibleText(page.withAttr("data-invoice-memo-guidance")[0]);
    assert.match(memoGuidance, /suffix/);
    assert.match(memoGuidance, /preview/);
    assert.match(visibleText(page.withAttr("data-invoice-total-guidance")[0]), /follows a successful preview/);
    const disabled = page.within(page.withAttr("data-invoice-total")[0], "disabled");
    assert.equal(disabled.length, 1);
    assert.equal(visibleText(disabled[0]), "Mark entries invoiced");
    assert.equal(page.withAttr("data-invoice-memo-text").length, 0, "no memo lines are generated on opening");
    assert.equal(page.withAttr("data-invoice-amount").length, 0, "no calculated amount is generated on opening");
    assert.equal(page.withAttr("data-invoice-confirm").length, 0, "no confirmation form is generated on opening");
  });

  it("refuses a blank suffix with suffix guidance while keeping the valid dates", async () => {
    const { store, base, dir } = await startApp();
    const refused = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(refused.status, 400, "a blank suffix refuses the preview for correction");
    const page = new Page(refused.body);
    const period = scopedForm(refused.body, "data-invoice-period");
    assert.equal(period.action, "/time/invoice-memo/preview");
    assert.equal(period.submitLabel, "Update preview");
    assert.equal(period.value("suffix"), "", "the blank suffix stays an editable blank");
    assert.equal(period.value("from"), "2026-12-14", "the valid From date is restored");
    assert.equal(period.value("to"), "2026-12-18", "the valid To date is restored");
    const suffix = period.controlLabeled("Invoice suffix");
    assert.ok(suffix !== undefined, "the invoice suffix control keeps its label");
    assert.equal(suffix.value, "", "the suffix control is editable and blank");
    assert.equal(suffix.invalid, true, "the suffix control is marked invalid");
    assert.equal(suffix.inlineErrors.length, 1, "the suffix control carries one associated correction");
    assert.match(suffix.inlineErrors[0], /invoice suffix must be nonblank/u);
    assert.equal(period.control("from")?.invalid, false, "the valid From date is not challenged");
    assert.equal(period.control("to")?.invalid, false, "the valid To date is not challenged");
    assert.equal(page.having("role", "alert").length, 1, "the original alert heads the correction");

    // Both unreviewed cards: the memo names the suffix step, the total stays
    // neutral, marking is refused and no reviewed output is shown.
    const memoCards = page.withAttr("data-invoice-memo");
    const totalCards = page.withAttr("data-invoice-total");
    assert.equal(memoCards.length, 1, "one Memo preview card stands beside the correction");
    assert.equal(totalCards.length, 1, "one Invoice total card stands beside the correction");
    assert.equal(page.withAttr("data-invoice-unreviewed").length, 2, "both cards are unreviewed");
    const memoGuidance = visibleText(page.withAttr("data-invoice-memo-guidance")[0]);
    assert.match(memoGuidance, /suffix/u, "the memo guidance names the suffix correction");
    assert.match(memoGuidance, /preview/u, "the memo guidance asks for an updated preview");
    assert.equal(/period/u.test(memoGuidance), false, "the memo guidance does not diagnose the valid period");
    const totalGuidance = visibleText(page.withAttr("data-invoice-total-guidance")[0]);
    assert.match(totalGuidance, /follows a successful preview/u);
    assert.equal(/period/u.test(totalGuidance), false, "the total guidance does not diagnose the valid period");
    assert.equal(page.within(totalCards[0], "disabled").length, 1, "marking stays disabled on refusal");
    assert.equal(visibleText(page.within(totalCards[0], "disabled")[0]), "Mark entries invoiced");
    assert.equal(page.withAttr("data-invoice-mark-trigger").length, 0);
    assert.equal(page.withAttr("data-invoice-memo-text").length, 0, "no reviewed memo text appears");
    assert.equal(page.withAttr("data-invoice-amount").length, 0, "no calculated amount appears");
    assert.equal(page.withAttr("data-invoice-confirm").length, 0, "no confirmation form appears");
    assert.deepEqual(
      storedTimeEntries(dir).map((entry) => entry["invoiceNumber"]),
      ["", ""],
      "the refusal leaves every invoice number empty",
    );

    // Retrying the restored form's own values with the suffix entered reviews.
    const retry = await send(base, {
      method: "POST",
      path: period.action,
      form: { ...period.values, suffix: "012" },
    });
    assert.equal(retry.status, 200, "entering the suffix alone previews the selection");
    const reviewed = new Page(retry.body);
    assert.equal(reviewed.withAttr("data-invoice-review").length, 1);
    assert.match(
      exactText(reviewed.withAttr("data-invoice-memo-text")[0]),
      /^Invoice DEMO-012, period 12\/14 to 12\/18$/mu,
    );
    assert.equal(visibleText(reviewed.withAttr("data-invoice-amount")[0]), "$175");
    assert.equal(reviewed.withAttr("data-invoice-mark-trigger").length, 1, "marking is available again");
    assert.equal(storedEntry(store, "time-1").invoiceNumber, "", "previewing still writes nothing");
  });

  it("renders a populated reviewed preview with ordered memo, subtotals and mark confirmation", async () => {
    const { store, base, dir } = await startExampleApp();
    const snapshotBefore = store.snapshot();
    const bytesBefore = workspaceBytes(dir);
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(preview.status, 200);
    const page = new Page(preview.body);
    assert.equal(page.withAttr("data-invoice-review").length, 1, "the response is the reviewed page");

    // The restored period form carries the submitted suffix and dates.
    const period = scopedForm(preview.body, "data-invoice-period");
    assert.equal(period.action, "/time/invoice-memo/preview");
    assert.equal(period.method, "post");
    assert.equal(period.submitLabel, "Update preview");
    assert.equal(period.value("suffix"), "12");
    assert.equal(period.value("from"), "2026-12-14");
    assert.equal(period.value("to"), "2026-12-18");
    assert.equal(visibleText(page.withAttr("data-invoice-prefix")[0]), "DEMO-");

    // The selectable memo is the shared builder's text, byte for byte, in date
    // order with its ungrouped dollars and the client subtotals closing it.
    const memo = exactText(page.withAttr("data-invoice-memo-text")[0]);
    assert.equal(
      memo,
      buildInvoiceMemo(snapshotBefore, { invoiceNumber: "12", from: "2026-12-14", to: "2026-12-18" }),
    );
    const descriptions = [
      "Quarterly planning",
      "Website research",
      "Workshop preparation",
      "Homepage build",
      "Year-end review",
    ];
    const positions = descriptions.map((description) => memo.indexOf(description));
    assert.ok(positions.every((position) => position >= 0), "every dated description is in the memo");
    assert.deepEqual([...positions].sort((a, b) => a - b), positions, "the memo lists the entries in date order");
    assert.match(memo, /Total: 16\.5 hrs \$1650$/);

    // The headline, summary, ordered client subtotals and status all read from
    // the one reviewed Invoice total card, scoped through Page.within.
    assert.equal(page.withAttr("data-invoice-review").length, 1, "the review area is shown once");
    const totalCards = page.withAttr("data-invoice-total");
    assert.equal(totalCards.length, 1, "the review shows one Invoice total card");
    const totalCard = totalCards[0];
    const amount = page.within(totalCard, "data-invoice-amount");
    assert.equal(amount.length, 1, "the total card shows one headline amount");
    assert.equal(visibleText(amount[0]), "$1,650");
    const summary = page.within(totalCard, "data-invoice-summary");
    assert.equal(summary.length, 1, "the total card shows one headline summary");
    assert.equal(visibleText(summary[0]), "16.5 hours · 5 entries · 2 clients");
    assert.match(visibleText(totalCard), /Invoice total/, "the total card names its own title");
    assert.equal(visibleText(page.withAttr("data-invoice-status")[0]), "Unbilled");
    assert.deepEqual(
      page.withAttr("data-client-name").map((element) => visibleText(element)),
      ["Northwind Advisory", "Harbor Lane Studio"],
    );
    assert.deepEqual(
      page.withAttr("data-client-amount").map((element) => visibleText(element)),
      ["$850", "$800"],
    );
    const scopedSubtitles = page.within(totalCard, "data-client-name");
    assert.equal(scopedSubtitles.length, 2, "both client subtotals sit inside the total card");

    // The mark action opens its confirmation, which posts the five known values.
    assert.equal(visibleText(page.withAttr("data-invoice-mark-trigger")[0]), "Mark entries invoiced");
    assert.equal(visibleText(page.withAttr("data-confirm-number")[0]), "DEMO-12");
    assert.equal(visibleText(page.withAttr("data-confirm-amount")[0]), "$1650");
    const confirm = scopedForm(preview.body, "data-invoice-confirm");
    assert.equal(confirm.action, "/time/invoice-memo/mark");
    assert.deepEqual(Object.keys(confirm.values).sort(), ["digest", "from", "invoiceNumber", "suffix", "to"]);
    assert.equal(confirm.values["invoiceNumber"], "DEMO-12");
    assert.equal(confirm.values["suffix"], "12");
    assert.equal(confirm.values["from"], "2026-12-14");
    assert.equal(confirm.values["to"], "2026-12-18");
    assert.notEqual(confirm.values["digest"], "");

    // Previewing writes nothing.
    assert.deepEqual(store.snapshot(), snapshotBefore);
    assert.equal(workspaceBytes(dir), bytesBefore);
  });

  it("names the actual correction in the cards for unrelated, period and setup refusals", async () => {
    const { base } = await startApp();

    // An unsupported control is an unrelated refusal: the alert stays and
    // neither card diagnoses a date problem.
    const unsupported = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18", note: "unexpected" },
    });
    assert.equal(unsupported.status, 400);
    const unsupportedPage = new Page(unsupported.body);
    assert.equal(unsupportedPage.having("role", "alert").length, 1, "the original alert stays visible");
    assert.match(alertText(unsupported.body), /unsupported field/u);
    const unrelatedMemo = visibleText(unsupportedPage.withAttr("data-invoice-memo-guidance")[0]);
    assert.match(unrelatedMemo, /displayed correction above/u, "the memo card points at the displayed correction");
    assert.match(unrelatedMemo, /update the preview/u);
    assert.equal(/\bperiod\b|\bdate\b/iu.test(unrelatedMemo), false, "the memo card diagnoses no date problem");
    const unrelatedTotal = visibleText(unsupportedPage.withAttr("data-invoice-total-guidance")[0]);
    assert.match(unrelatedTotal, /follows a successful preview/u);
    assert.equal(/\bperiod\b|\bdate\b/iu.test(unrelatedTotal), false, "the total card diagnoses no date problem");
    assert.equal(unsupportedPage.withAttr("data-invoice-unreviewed").length, 2, "both cards stay unreviewed");
    assert.equal(unsupportedPage.within(unsupportedPage.withAttr("data-invoice-total")[0], "disabled").length, 1);

    // Reversed dates and a missing To keep the period guidance on both cards.
    for (const form of [
      { suffix: "12", from: "2026-12-18", to: "2026-12-14" },
      { suffix: "12", from: "2026-12-14", to: "" },
    ]) {
      const periodRefusal = await send(base, { method: "POST", path: "/time/invoice-memo/preview", form });
      assert.equal(periodRefusal.status, 400);
      const periodPage = new Page(periodRefusal.body);
      assert.match(visibleText(periodPage.withAttr("data-invoice-memo-guidance")[0]), /Correct the period above/u);
      assert.match(visibleText(periodPage.withAttr("data-invoice-total-guidance")[0]), /Correct the period above/u);
    }

    // A prefix-less workspace keeps the setup guidance on both cards.
    const bare = await startAt(NOW);
    await bare.store.updateTimeSettings({ invoice_prefix: "" });
    const setup = await send(bare.base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(setup.status, 400);
    const setupPage = new Page(setup.body);
    assert.match(
      visibleText(setupPage.withAttr("data-invoice-memo-guidance")[0]),
      /memo text appears here once a preview has been built/u,
    );
    assert.match(
      visibleText(setupPage.withAttr("data-invoice-total-guidance")[0]),
      /follows a successful preview, showing the hours/u,
    );
  });

  it("keeps the stale mark usable in the browser and refreshes the preview", async () => {
    const { store, base } = await startApp();
    await withNavigationBrowser(true, async (page) => {
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const period = page.locator("[data-invoice-period]");
      await period.locator('[data-field="suffix"]').fill("12");
      await period.locator('[data-field="from"]').fill("2026-12-14");
      await period.locator('[data-field="to"]').fill("2026-12-18");
      await Promise.all([
        page.waitForSelector("[data-invoice-mark-trigger]"),
        period.locator('button[type="submit"]').click(),
      ]);
      await store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-16", minutes: 30, kind: "prep", description: "Late work", state: "confirmed" });
      const [stale] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/mark", base).href && response.request().method() === "POST"),
        page.locator("[data-invoice-mark-trigger]").click().then(() =>
          page.locator("[data-invoice-confirm] form button[type=\"submit\"]").click()),
      ]);
      assert.equal(stale.status(), 400, "the stale confirmation is refused");
      await page.waitForSelector('[role="alert"]');
      assert.equal((await page.locator('[role="alert"]').innerText()).trim(), "Time entries changed. Update the preview.");
      const restored = page.locator("[data-invoice-period]");
      assert.equal(await restored.locator('[data-field="suffix"]').inputValue(), "12");
      assert.equal(await restored.locator('[data-field="from"]').inputValue(), "2026-12-14");
      assert.equal(await restored.locator('[data-field="to"]').inputValue(), "2026-12-18");
      assert.equal(await page.locator("[data-invoice-unreviewed]").count(), 2, "both cards stay unreviewed");
      assert.equal(await page.locator("[data-invoice-mark-trigger]").count(), 0, "marking stays unavailable");
      assert.equal(await page.locator("[data-unpriced-editors]").count(), 0, "no editor is offered");
      assert.match(await page.locator("[data-invoice-memo-guidance]").innerText(), /changed since this preview/u);

      // Update preview from the restored form shows the fresh review.
      await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/preview", base).href && response.request().method() === "POST"),
        restored.locator('button[type="submit"]').click(),
      ]);
      await page.waitForSelector("[data-invoice-memo-text]");
      assert.equal((await page.locator("[data-invoice-amount]").innerText()).trim(), "$225");
      assert.equal((await page.locator("[data-invoice-summary]").innerText()).trim(), "2.25 hours · 3 entries · 2 clients");
      await page.locator("[data-invoice-mark-trigger]").click();
      assert.match(await page.locator("[data-invoice-confirm]").innerText(), /Mark 3 entries invoiced\?/u);
    });
    assert.deepEqual(storedEntry(store, "time-1").invoiceNumber, "");
  });

  it("keeps the unreviewed cards on a stale mark and refreshes the preview", async () => {
    const { store, base, dir } = await startApp();
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(preview.status, 200);
    const captured = scopedForm(preview.body, "data-invoice-confirm").values;
    assert.notEqual(captured["digest"] ?? "", "", "the review carries a digest");

    // A changed selection makes the reviewed digest stale.
    await store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-16", minutes: 30, kind: "prep", description: "Late work", state: "confirmed" });
    const stale = await send(base, { method: "POST", path: "/time/invoice-memo/mark", form: captured });
    assert.equal(stale.status, 400);
    assert.equal(alertText(stale.body), "Time entries changed. Update the preview.");
    const page = new Page(stale.body);
    const restored = scopedForm(stale.body, "data-invoice-period");
    assert.equal(restored.action, "/time/invoice-memo/preview", "the mark target is not offered again");
    assert.equal(restored.submitLabel, "Update preview");
    assert.equal(restored.value("suffix"), "12");
    assert.equal(restored.value("from"), "2026-12-14");
    assert.equal(restored.value("to"), "2026-12-18");

    // One Memo preview card then one Invoice total card, both unreviewed.
    const memoCards = page.withAttr("data-invoice-memo");
    const totalCards = page.withAttr("data-invoice-total");
    assert.equal(memoCards.length, 1, "a stale mark shows the Memo preview card");
    assert.equal(totalCards.length, 1, "a stale mark shows the Invoice total card");
    assert.equal(page.withAttr("data-invoice-unreviewed").length, 2, "both cards stay unreviewed");
    const order = [page.elements.indexOf(memoCards[0]), page.elements.indexOf(totalCards[0])];
    assert.ok(order[0] >= 0 && order[1] > order[0], "the memo card precedes the total card");
    assert.match(visibleText(memoCards[0]), /Memo preview/u);
    assert.match(visibleText(totalCards[0]), /Invoice total/u);
    assert.equal(visibleText(page.withAttr("data-invoice-status")[0]), "Unbilled");
    assert.match(visibleText(memoCards[0]), /Only confirmed, unbilled billable time is included\./u);
    assert.match(visibleText(page.withAttr("data-invoice-memo-guidance")[0]), /changed since this preview/u);
    assert.match(visibleText(page.withAttr("data-invoice-memo-guidance")[0]), /Update the preview/u);
    assert.match(visibleText(page.withAttr("data-invoice-total-guidance")[0]), /follows a successful preview/u);
    assert.match(visibleText(page.withAttr("data-invoice-total-guidance")[0]), /Update the preview/u);
    const disabled = page.within(totalCards[0], "disabled");
    assert.equal(disabled.length, 1, "marking is refused on the stale card");
    assert.equal(visibleText(disabled[0]), "Mark entries invoiced");

    // No editor, reviewed output or stored assignment appears on the refusal.
    assert.equal(page.withAttr("data-unpriced-editors").length, 0, "a stale mark carries no compact editor");
    assert.equal(page.withAttr("data-invoice-memo-text").length, 0, "the old memo is withheld");
    assert.equal(page.withAttr("data-invoice-amount").length, 0, "the old amount is withheld");
    assert.equal(page.withAttr("data-invoice-summary").length, 0, "the old summary is withheld");
    assert.equal(page.withAttr("data-invoice-subtotals").length, 0, "no client subtotal is shown");
    assert.equal(page.withAttr("data-invoice-confirm").length, 0, "no confirmation is offered");
    assert.equal(page.withAttr("data-invoice-mark-trigger").length, 0);
    assert.deepEqual(
      storedTimeEntries(dir).map((entry) => entry["invoiceNumber"]),
      ["", "", ""],
      "the refused batch leaves every invoice number empty",
    );

    // Updating the preview shows the fresh three-entry review.
    const fresh = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { ...restored.values },
    });
    assert.equal(fresh.status, 200);
    const freshPage = new Page(fresh.body);
    assert.match(exactText(freshPage.withAttr("data-invoice-memo-text")[0]), /Late work/u);
    assert.equal(visibleText(freshPage.withAttr("data-invoice-amount")[0]), "$225");
    assert.equal(visibleText(freshPage.withAttr("data-invoice-summary")[0]), "2.25 hours · 3 entries · 2 clients");
    assert.equal(freshPage.withAttr("data-invoice-mark-trigger").length, 1);
    const confirm = scopedForm(fresh.body, "data-invoice-confirm");
    assert.equal(confirm.action, "/time/invoice-memo/mark");
    assert.match(visibleText(freshPage.withAttr("data-invoice-confirm")[0]), /Mark 3 entries invoiced\?/u);
  });

  it("refuses a stale mark on the restored period form and marks a fresh review", async () => {
    const { store, base } = await startApp();
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    const digest = scopedForm(preview.body, "data-invoice-confirm").values["digest"] ?? "";
    assert.notEqual(digest, "");

    // A changed selection makes the reviewed digest stale: the refusal restores the period form.
    await store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-16", minutes: 30, kind: "prep", description: "Late work", state: "confirmed" });
    const stale = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/mark",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18", invoiceNumber: "DEMO-12", digest },
    });
    assert.equal(stale.status, 400);
    const restored = scopedForm(stale.body, "data-invoice-period");
    assert.equal(restored.action, "/time/invoice-memo/preview", "a stale mark returns to the preview target");
    assert.equal(restored.submitLabel, "Update preview");
    assert.match(restored.alert, /Update the preview/, "the refusal asks for a fresh preview");
    assert.equal(restored.value("suffix"), "12");
    assert.equal(restored.value("from"), "2026-12-14");
    assert.equal(restored.value("to"), "2026-12-18");
    assert.equal(
      readForm(new Page(stale.body)).action,
      "/time/invoice-memo/preview",
      "the stale mark's own target is not offered again",
    );

    // A fresh review marks the whole batch and redirects back to the memo page.
    const fresh = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    const marked = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/mark",
      form: { ...scopedForm(fresh.body, "data-invoice-confirm").values },
    });
    assert.equal(marked.status, 303);
    assert.equal(marked.headers.location, "/time/invoice-memo");

    // The memo page now shows one labelled opener targeting its locked group.
    const memo = await send(base, { path: "/time/invoice-memo" });
    assert.equal(memo.status, 200);
    const memoPage = new Page(memo.body);
    const openers = memoPage.withAttr("data-locked-opener");
    assert.equal(openers.length, 1, "the memo page offers one opener per visible group");
    const target = attrOf(openers[0], "popovertarget") ?? "";
    assert.notEqual(target, "", "the opener targets its own popover");
    const groups = memoPage.withAttr("data-locked-result");
    assert.equal(groups.length, 1, "the memo page renders one locked result");
    assert.equal(groups[0].id, target, "the opener targets the rendered locked result");
    assert.equal(visibleText(memoPage.within(groups[0], "data-locked-number")[0]), "DEMO-12");
    assert.match(visibleText(groups[0]), /Clear the invoice number on an entry to edit it again\./, "the clearing explanation is shown");
    const clear = memoPage
      .within(groups[0], "data-form")
      .filter((element) => element.tag === "form")
      .map((element) => new FormPage(memoPage, element))
      .filter((form) => form.action === "/time/time-1/clear-invoice");
    assert.equal(clear.length, 1, "the locked entry offers its own clear target");
    assert.equal(clear[0].values["id"], "time-1");
    const done = memoPage.within(groups[0], "data-locked-done");
    assert.equal(done.length, 1, "the result offers its Done action");
    assert.equal(done[0].href, "/time", "Done returns to Time");

    // Clearing one entry returns to the memo page and frees it for editing.
    const cleared = await send(base, { method: "POST", path: clear[0].action, form: { ...clear[0].values } });
    assert.equal(cleared.status, 303);
    assert.equal(cleared.headers.location, "/time/invoice-memo");
    const entry = (store.snapshot().timeEntries ?? []).find((candidate) => candidate.id === "time-1");
    assert.equal(entry?.invoiceNumber, "");
  });

  it("keeps the preview form on a stale mark with an empty submission", async () => {
    const { base } = await startApp();
    const stale = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/mark",
      form: { suffix: "", from: "2026-12-14", to: "2026-12-18", invoiceNumber: "DEMO-", digest: "x" },
    });
    assert.equal(stale.status, 400);
    const period = scopedForm(stale.body, "data-invoice-period");
    assert.equal(period.action, "/time/invoice-memo/preview");
    assert.equal(period.value("suffix"), "", "an empty suffix comes back blank and editable");
    assert.equal(period.control("suffix")?.required, true, "the suffix is still required");
    assert.equal(period.value("from"), "2026-12-14");
    assert.equal(period.value("to"), "2026-12-18");
  });

  it("D1: keeps the literal submitted suffix through the confirmation and marks the batch", async () => {
    const { store, base, dir } = await startApp();
    const submitted = { suffix: " 12 ", from: "2026-12-14", to: "2026-12-18" };
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: submitted,
    });
    assert.equal(preview.status, 200);
    const page = new Page(preview.body);
    assert.equal(visibleText(page.withAttr("data-confirm-number")[0]), "DEMO-12");
    assert.equal(visibleText(page.withAttr("data-invoice-amount")[0]), "$175");

    const confirm = scopedForm(preview.body, "data-invoice-confirm");
    assert.equal(confirm.action, "/time/invoice-memo/mark");
    assert.deepEqual(Object.keys(confirm.values).sort(), [
      "digest",
      "from",
      "invoiceNumber",
      "suffix",
      "to",
    ]);
    const reviewed = selectInvoicePreview(store.snapshot(), submitted);
    assert.equal(confirm.values["suffix"], " 12 ", "the literal submitted suffix is retained");
    assert.equal(confirm.values["from"], "2026-12-14");
    assert.equal(confirm.values["to"], "2026-12-18");
    assert.equal(confirm.values["invoiceNumber"], "DEMO-12");
    assert.equal(confirm.values["digest"], previewDigest(reviewed, submitted.suffix));

    const marked = await send(base, {
      method: "POST",
      path: confirm.action,
      form: { ...confirm.values },
    });
    assert.equal(marked.status, 303);
    assert.equal(marked.headers.location, "/time/invoice-memo");
    const numbers = new Map(storedTimeEntries(dir).map((entry) => [entry["id"], entry["invoiceNumber"]]));
    assert.equal(numbers.get("time-1"), "DEMO-12");
    assert.equal(numbers.get("time-2"), "DEMO-12");
  });

  it("D2: refuses the unchanged confirmation after a new entry and keeps the literal suffix", async () => {
    const { store, base, dir } = await startApp();
    const preview = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: " 12 ", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(preview.status, 200);
    const confirm = scopedForm(preview.body, "data-invoice-confirm");
    const captured = { ...confirm.values };

    await store.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-16",
      minutes: 30,
      kind: "prep",
      description: "Late work",
      state: "confirmed",
    });
    const stale = await send(base, {
      method: "POST",
      path: confirm.action,
      form: captured,
    });
    assert.equal(stale.status, 400);
    assert.equal(alertText(stale.body), "Time entries changed. Update the preview.");
    const correction = scopedForm(stale.body, "data-invoice-period");
    assert.equal(correction.action, "/time/invoice-memo/preview");
    assert.equal(correction.value("suffix"), " 12 ", "the correction form keeps the literal suffix");
    assert.equal(correction.value("from"), "2026-12-14");
    assert.equal(correction.value("to"), "2026-12-18");
    assert.deepEqual(
      storedTimeEntries(dir).map((entry) => entry["invoiceNumber"]),
      ["", "", ""],
      "the refused batch leaves every invoice number empty",
    );
  });
});

/**
 * Run one callback on a fresh browser context with the requested JavaScript
 * setting, closing the context and the browser that actually launched.
 */
async function withNavigationBrowser<T>(
  javaScriptEnabled: boolean,
  callback: (page: BrowserPage) => Promise<T>,
): Promise<T> {
  const browser = await launchChromium();
  const context = await browser.newContext({
    javaScriptEnabled,
    viewport: { width: 1366, height: 900 },
  });
  try {
    const page = await context.newPage();
    return await callback(page);
  } finally {
    await context.close();
    await browser.close();
  }
}

/**
 * One fresh application holding the two confirmed, billable, unpriced hours the
 * refused-preview editor checks price: time-1 on December 14 and optionally
 * time-2 on December 19, both on engagement-1 at the explicit unset rate so
 * neither inherits the engagement's $100 rate.
 */
async function startUnpricedApp(options: { readonly second?: boolean } = {}): Promise<{
  store: Store;
  base: string;
  dir: string;
}> {
  const started = await startAt(new Date(Date.UTC(2026, 11, 19, 12, 0)));
  await started.store.createTimeEntry({
    engagementId: "engagement-1",
    date: "2026-12-14",
    minutes: 60,
    kind: "build",
    type: "billable",
    description: "Unpriced work",
    state: "confirmed",
    rate: null,
  });
  if (options.second === true) {
    await started.store.createTimeEntry({
      engagementId: "engagement-1",
      date: "2026-12-19",
      minutes: 60,
      kind: "build",
      type: "billable",
      description: "Unpriced Saturday",
      state: "confirmed",
      rate: null,
    });
  }
  return started;
}

/** One stored entry read from the owned store's snapshot, failing when absent. */
function storedEntry(store: Store, id: string): { rate: number | null; state: string; invoiceNumber: string } {
  const entry = (store.snapshot().timeEntries ?? []).find((candidate) => candidate.id === id);
  assert.ok(entry !== undefined, `${id} is stored`);
  return { rate: entry!.rate, state: entry!.state, invoiceNumber: entry!.invoiceNumber };
}

describe("invoice settings navigation", () => {

  /** The visible words of a dialog's Invoice prefix control, wherever it sits. */
  function settingsDialog(page: BrowserPage): ReturnType<BrowserPage["locator"]> {
    return page.locator('[data-settings-dialog="time"]');
  }

  it("D1: follows Time settings with JavaScript enabled, focuses Invoice prefix, saves DEMO and shows DEMO-", async () => {
    const { store, base } = await startAt(NOW);
    await store.updateTimeSettings({ invoice_prefix: "" });

    await withNavigationBrowser(true, async (page) => {
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const settingsLink = page.getByRole("link", { name: "Time settings" });
      assert.equal(await settingsLink.count(), 1, "the missing-prefix memo offers one Time settings link");
      assert.equal(await settingsLink.getAttribute("href"), "/time#settings");
      await Promise.all([
        page.waitForURL((url) => url.pathname === "/time" && url.hash === "#settings"),
        settingsLink.click(),
      ]);

      assert.equal(await page.locator(":target").count(), 1, "exactly one element is the fragment target");
      const target = page.locator(":target");
      assert.equal(await target.getAttribute("id"), "settings");
      assert.equal(await target.getAttribute("data-time-settings-trigger"), "time");
      assert.equal(await target.isVisible(), true, "the visible Settings button is the fragment target");

      const dialog = settingsDialog(page);
      await dialog.waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await dialog.isVisible(), true, "the associated Settings popover opens on navigation");
      const prefix = dialog.locator('[data-field="invoice_prefix"]');
      assert.equal(await prefix.evaluate((element) => element === document.activeElement), true, "Invoice prefix receives focus");

      // Cancelling closes the dialog, and an unrelated fragment leaves it closed.
      await dialog.getByRole("button", { name: "Cancel" }).click();
      assert.equal(await dialog.isVisible(), false, "Cancel closes the Settings dialog");
      await page.evaluate(() => {
        window.location.hash = "#unbilled";
      });
      assert.equal(await dialog.isVisible(), false, "an unrelated fragment leaves Settings closed");
      await page.evaluate(() => {
        window.location.hash = "#settings";
      });
      await dialog.waitFor({ state: "visible" });
      assert.equal(await dialog.isVisible(), true, "returning to #settings reopens the dialog");
      assert.equal(await prefix.evaluate((element) => element === document.activeElement), true, "Invoice prefix is focused again");

      // Ordinary visits and unrelated fragments leave Settings closed.
      await page.goto(new URL("/time", base).href, { waitUntil: "load" });
      assert.equal(await settingsDialog(page).isVisible(), false, "an ordinary /time visit keeps Settings closed");
      await page.goto(new URL("/time#unbilled", base).href, { waitUntil: "load" });
      assert.equal(await settingsDialog(page).isVisible(), false, "an unrelated fragment keeps Settings closed");

      // From the invoice memo again, save the prefix and return to the ledger.
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      await Promise.all([
        page.waitForURL((url) => url.pathname === "/time" && url.hash === "#settings"),
        page.getByRole("link", { name: "Time settings" }).click(),
      ]);
      const reopened = settingsDialog(page);
      await reopened.waitFor({ state: "visible" });
      assert.equal(await reopened.isVisible(), true);
      await reopened.locator('[data-field="invoice_prefix"]').fill("DEMO");
      const [saveResponse] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/settings", base).href && response.request().method() === "POST"),
        reopened.getByRole("button", { name: "Save settings" }).click(),
      ]);
      assert.equal(saveResponse.status(), 303, "Save settings redirects");
      assert.equal(saveResponse.headers()["location"], "/time", "the redirect returns to the Time ledger");
      await page.waitForURL((url) => url.pathname === "/time" && url.hash === "");

      await Promise.all([
        page.waitForURL((url) => url.pathname === "/time/invoice-memo"),
        page.locator("[data-invoice-memo]").first().click(),
      ]);
      const prefixText = (await page.locator("[data-invoice-prefix]").first().innerText()).trim();
      assert.equal(prefixText, "DEMO-", "the invoice form shows the saved prefix");
      const suffix = page.locator('[data-invoice-period] [data-field="suffix"]');
      assert.equal(await suffix.isEditable(), true, "the suffix stays editable beside the prefix");
    });
    assert.equal(store.snapshot().settings?.invoice_prefix, "DEMO");
  });

  it("D2: follows Time settings natively with JavaScript disabled and corrects a zero idle interval", async () => {
    const { store, base } = await startAt(NOW);
    await store.updateTimeSettings({ invoice_prefix: "" });

    await withNavigationBrowser(false, async (page) => {
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      await Promise.all([
        page.waitForURL((url) => url.pathname === "/time" && url.hash === "#settings"),
        page.getByRole("link", { name: "Time settings" }).click(),
      ]);

      const targets = page.locator(":target");
      assert.equal(await targets.count(), 1, "the Settings button is the unique fragment target");
      assert.equal(await targets.getAttribute("id"), "settings");
      assert.equal(await targets.isVisible(), true, "the Settings button is visible at the fragment");
      const dialog = settingsDialog(page);
      assert.equal(await dialog.isVisible(), false, "the Settings popover starts closed");

      await page.locator('button#settings[data-time-settings-trigger="time"]').click();
      assert.equal(await dialog.isVisible(), true, "the native Settings button opens the form");
      await dialog.locator('[data-field="invoice_prefix"]').fill("OPS");
      await dialog.locator('[data-field="weekly_target_hours"]').fill("25");
      await dialog.locator('[data-field="idle_prompt_minutes"]').fill("0");

      const [refused] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/settings", base).href && response.request().method() === "POST"),
        dialog.getByRole("button", { name: "Save settings" }).click(),
      ]);
      assert.equal(refused.status(), 400, "a zero idle interval is refused for correction");
      await page.waitForSelector('[role="alert"]');
      assert.match(await page.locator('[role="alert"]').innerText(), /at least 1/u, "the idle error explains the minimum of 1");
      const correction = page.locator('form[data-time-editor][data-mode="settings"]');
      assert.equal(await correction.count(), 1, "the standalone correction form is shown");
      assert.equal(await correction.locator('[data-field="invoice_prefix"]').inputValue(), "OPS");
      assert.equal(await correction.locator('[data-field="weekly_target_hours"]').inputValue(), "25");
      assert.equal(await correction.locator('[data-field="idle_prompt_minutes"]').inputValue(), "0");
      assert.equal(await correction.locator('[data-field="invoice_prefix"]').isEditable(), true);

      await correction.locator('[data-field="idle_prompt_minutes"]').fill("45");
      const [saved] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/settings", base).href && response.request().method() === "POST"),
        correction.getByRole("button", { name: "Save settings" }).click(),
      ]);
      assert.equal(saved.status(), 303, "the corrected settings save");
      assert.equal(saved.headers()["location"], "/time");
      await page.waitForURL((url) => url.pathname === "/time" && url.hash === "");

      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      assert.equal((await page.locator("[data-invoice-prefix]").first().innerText()).trim(), "OPS-");
      assert.equal(await page.locator('[data-invoice-period] [data-field="suffix"]').isEditable(), true);
    });
    assert.deepEqual(store.snapshot().settings, {
      weekly_target_hours: 25,
      idle_prompt_minutes: 45,
      invoice_prefix: "OPS",
    });
  });
});

describe("registered clear-invoice submissions", () => {
  it("D1: refuses an unsupported field and leaves both locked entries unchanged", async () => {
    const { store, base, dir } = await startLockedApp();
    const snapshotBefore = store.snapshot();
    const bytesBefore = workspaceBytes(dir);
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-2"], ["unexpected", "1"]),
    });
    assert.equal(reply.status, 400);
    assert.match(alertText(reply.body), /The form carried an unsupported field "unexpected"\./);
    assert.deepEqual(store.snapshot(), snapshotBefore);
    assert.equal(workspaceBytes(dir), bytesBefore);
    const entries = store.snapshot().timeEntries ?? [];
    assert.deepEqual(entries.map((entry) => entry.invoiceNumber), ["DEMO-12", "DEMO-12"]);
  });

  it("D2: refuses a conflicting supplied identity without clearing either entry", async () => {
    const { store, base, dir } = await startLockedApp();
    const snapshotBefore = store.snapshot();
    const bytesBefore = workspaceBytes(dir);
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: { id: "time-2" },
    });
    assert.equal(reply.status, 400);
    assert.equal(reply.body, "Invalid input: The submitted time entry does not match the requested entry.\n");
    assert.deepEqual(store.snapshot(), snapshotBefore);
    assert.equal(workspaceBytes(dir), bytesBefore);
    const entries = store.snapshot().timeEntries ?? [];
    assert.deepEqual(entries.map((entry) => entry.invoiceNumber), ["DEMO-12", "DEMO-12"]);
  });

  it("D3: clears only the requested entry's invoice number and returns to the memo page", async () => {
    const { store, base, dir } = await startLockedApp();
    const storedBefore = storedTimeEntries(dir);
    const reply = await send(base, {
      method: "POST",
      path: "/time/time-2/clear-invoice",
      form: { id: "time-2" },
    });
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, "/time/invoice-memo");
    const storedAfter = storedTimeEntries(dir);
    assert.deepEqual(storedAfter[0], storedBefore[0]);
    assert.deepEqual(storedAfter[1], { ...storedBefore[1], invoiceNumber: "" });
    assert.deepEqual(storedAfter.map((entry) => entry.invoiceNumber), ["DEMO-12", ""]);
    const projected = store.snapshot().timeEntries ?? [];
    assert.deepEqual(projected.map((entry) => entry.invoiceNumber), ["DEMO-12", ""]);
  });

  it("keeps both locked entries whenever the clear submission is refused", async () => {
    const { store, base, dir } = await startLockedApp();
    const snapshotBefore = store.snapshot();
    const bytesBefore = workspaceBytes(dir);

    const unsupportedOnly = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: { id: "time-1", unexpected: "1" },
    });
    assert.equal(unsupportedOnly.status, 400);
    assert.match(alertText(unsupportedOnly.body), /The form carried an unsupported field "unexpected"\./);

    const blank = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: { id: "" },
    });
    assert.equal(blank.status, 400);
    assert.equal(blank.body, "Invalid input: The submitted time entry does not match the requested entry.\n");

    for (const mismatched of ["TIME-1", "time- 1", " time-1", "time-1 "]) {
      const reply = await send(base, {
        method: "POST",
        path: "/time/time-1/clear-invoice",
        form: { id: mismatched },
      });
      assert.equal(reply.status, 400, mismatched);
      assert.equal(reply.body, "Invalid input: The submitted time entry does not match the requested entry.\n");
    }

    const conflictingRepeat = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-2"], ["id", "time-1"]),
    });
    assert.equal(conflictingRepeat.status, 400);
    assert.equal(conflictingRepeat.body, "Invalid input: The submitted time entry does not match the requested entry.\n");

    const conflictingWithUnsupported = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-2"], ["id", "time-1"], ["unexpected", "1"]),
    });
    assert.equal(conflictingWithUnsupported.status, 400);
    assert.match(alertText(conflictingWithUnsupported.body), /The form carried an unsupported field "unexpected"\./);

    const protoControl = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-1"], ["__proto__", "1"]),
    });
    assert.equal(protoControl.status, 400);
    assert.match(alertText(protoControl.body), /The form carried an unsupported field "__proto__"\./);

    assert.deepEqual(store.snapshot(), snapshotBefore);
    assert.equal(workspaceBytes(dir), bytesBefore);
    const entries = store.snapshot().timeEntries ?? [];
    assert.deepEqual(entries.map((entry) => entry.invoiceNumber), ["DEMO-12", "DEMO-12"]);

    const identicalRepeat = await send(base, {
      method: "POST",
      path: "/time/time-1/clear-invoice",
      form: formParams(["id", "time-1"], ["id", "time-1"]),
    });
    assert.equal(identicalRepeat.status, 303);
    assert.equal(identicalRepeat.headers.location, "/time/invoice-memo");
    const cleared = store.snapshot().timeEntries ?? [];
    assert.deepEqual(cleared.map((entry) => entry.invoiceNumber), ["", "DEMO-12"]);
  });
});

describe("rendered invoice period layout", () => {
  const browserFixture = browserStyles();

  /**
   * Submit the period form through its real button and return the status of
   * the exact preview POST response. The navigation wait is registered before
   * the click and awaited through the new document's load, so a repeated
   * submission to the same URL cannot be satisfied by the previous review.
   */
  async function submitPeriod(view: BrowserPage, base: string): Promise<number> {
    const navigation = view.waitForNavigation({ waitUntil: "load" });
    navigation.catch(() => undefined);
    const response = view.waitForResponse(
      (candidate) =>
        candidate.url() === new URL("/time/invoice-memo/preview", base).href &&
        candidate.request().method() === "POST",
    );
    const [reply] = await Promise.all([
      response,
      navigation,
      view.locator('[data-invoice-period] button[type="submit"]').click(),
    ]);
    await view.locator("[data-invoice-period]").first().waitFor({ state: "visible" });
    await settleLayout(view);
    return reply.status();
  }

  /**
   * Assert the rendered reviewed response's visible headline in the single
   * reviewed Invoice total card: the card's title, the grouped amount above its
   * summary, both within the page width, and the selectable memo's first and
   * last rendered lines. Expected strings are supplied by the example, not
   * computed or reformatted here.
   */
  async function assertRenderedReview(
    view: BrowserPage,
    at: string,
    expected: {
      readonly invoiceNumber: string;
      readonly amount: string;
      readonly summary: string;
      readonly memoFirst: string;
      readonly memoLast: string;
    },
  ): Promise<void> {
    await settleLayout(view);
    const cards = view.locator("[data-invoice-review] [data-invoice-total]");
    assert.equal(await cards.count(), 1, `${at}: the review shows one Invoice total card`);
    const card = cards.first();
    assert.equal(await card.isVisible(), true, `${at}: the Invoice total card is visible`);
    const title = card.getByRole("heading", { name: "Invoice total", exact: true });
    assert.equal(await title.count(), 1, `${at}: the card shows its Invoice total title`);
    assert.equal(await title.isVisible(), true, `${at}: the Invoice total title is visible`);

    const amount = card.locator("[data-invoice-amount]");
    assert.equal(await amount.count(), 1, `${at}: the card shows one headline amount`);
    assert.equal(await amount.isVisible(), true, `${at}: the headline amount is visible`);
    assert.equal((await amount.innerText()).trim(), expected.amount, `${at}: the headline reads ${expected.amount}`);
    const summary = card.locator("[data-invoice-summary]");
    assert.equal(await summary.count(), 1, `${at}: the card shows one headline summary`);
    assert.equal(await summary.isVisible(), true, `${at}: the headline summary is visible`);
    assert.equal(
      (await summary.innerText()).trim(),
      expected.summary,
      `${at}: the summary reads ${expected.summary}`,
    );

    const viewportWidth = await view.evaluate(() => document.documentElement.clientWidth);
    const amountBox = await renderedBox(amount, `${at}: invoice headline`);
    const summaryBox = await renderedBox(summary, `${at}: invoice summary`);
    assert.ok(
      amountBox.bottom <= summaryBox.top + LAYOUT_EPSILON,
      `${at}: the amount sits above its summary (${amountBox.bottom} vs ${summaryBox.top})`,
    );
    assert.ok(
      amountBox.right <= viewportWidth + LAYOUT_EPSILON,
      `${at}: the headline stays inside the page width (${amountBox.right} vs ${viewportWidth})`,
    );
    assert.ok(
      summaryBox.right <= viewportWidth + LAYOUT_EPSILON,
      `${at}: the summary stays inside the page width (${summaryBox.right} vs ${viewportWidth})`,
    );

    // The selectable memo keeps its own exact text, read as rendered lines.
    const memo = view.locator("[data-invoice-review] [data-invoice-memo-text]");
    assert.equal(await memo.count(), 1, `${at}: the review shows one selectable memo`);
    assert.equal(await memo.isVisible(), true, `${at}: the memo is visible`);
    const selectable = await memo.evaluate((element) => getComputedStyle(element).userSelect);
    assert.notEqual(selectable, "none", `${at}: the memo text stays selectable`);
    const lines = (await memo.innerText()).trim().split(/\r?\n/u).map((line) => line.trim());
    assert.equal(lines[0], expected.memoFirst, `${at}: the memo opens with its reviewed invoice heading`);
    assert.equal(
      lines[lines.length - 1],
      expected.memoLast,
      `${at}: the memo ends with its ungrouped total`,
    );
  }

  /**
   * Drive the whole invoice period flow at the page's current width: the opening
   * form, the reviewed response and the refused restore.
   */
  async function exerciseInvoicePage(
    view: BrowserPage,
    base: string,
    width: number,
    at: string,
  ): Promise<void> {
    // The opening form: the whole period is visible, enterable and carries the D1 defaults.
    await assertPeriodLayout(view, width, `${at} opening`);
    assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "", `${at}: the suffix opens blank`);
    assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14", `${at}: From opens on 2026-12-14`);
    assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-18", `${at}: To opens on 2026-12-18`);

    // Fill the literal suffix and the native dates, then submit through the real button.
    await view.locator('[data-invoice-period] [data-field="suffix"]').fill("12");
    await view.locator('[data-invoice-period] [data-field="from"]').fill("2026-12-14");
    await view.locator('[data-invoice-period] [data-field="to"]').fill("2026-12-18");
    assert.equal(await submitPeriod(view, base), 200, `${at}: the reviewed preview answers 200`);
    await view.waitForSelector("[data-invoice-review]");

    // The reviewed response repeats the arrangement with the submitted values,
    // and the populated controls fit their actual suffix and dates at this width.
    await assertPeriodLayout(view, width, `${at} reviewed`, { populated: true });
    assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "12");
    assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14");
    assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-18");

    // The visible total card carries the grouped headline above its summary,
    // inside the page width, beside the ungrouped memo ending.
    await assertRenderedReview(view, `${at} reviewed`, {
      invoiceNumber: "DEMO-12",
      amount: "$1,650",
      summary: "16.5 hours · 5 entries · 2 clients",
      memoFirst: "Invoice DEMO-12, period 12/14 to 12/18",
      memoLast: "Total: 16.5 hrs $1650",
    });

    // A refused submission restores the form with the same arrangement; the
    // wait is for this response's own correction, not any earlier document.
    await view.locator('[data-invoice-period] [data-field="suffix"]').fill("");
    assert.equal(await submitPeriod(view, base), 400, `${at}: the blank suffix answers 400`);
    await view.waitForSelector('[data-invoice-period] [data-field-errors="suffix"]');
    await assertPeriodLayout(view, width, `${at} restored`, { aligned: false });
    assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "");
    assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14");
    assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-18");
    await assertFieldCorrection(view, "suffix", /invoice suffix must be nonblank/u, `${at} restored`);
    await view.waitForSelector('[role="alert"]');
    assert.match(await view.locator('[role="alert"]').innerText(), /invoice suffix must be nonblank/u);
  }

  it("fits the period controls and pairs the phone dates in both themes", async () => {
    for (const theme of THEMES) {
      // Desktop: measure the same page at 1366 px, then narrow the live page to 901 px.
      {
        const { base } = await startExampleApp();
        await browserFixture.withPage({ origin: base, path: "/time/invoice-memo" }, { width: DESKTOP_WIDTH, theme }, async (view, observations) => {
          await exerciseInvoicePage(view, base, DESKTOP_WIDTH, `${DESKTOP_WIDTH}px ${theme}`);

          await view.setViewportSize({ width: NARROW_DESKTOP_WIDTH, height: observations.viewport.height });
          await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
          await exerciseInvoicePage(view, base, NARROW_DESKTOP_WIDTH, `${NARROW_DESKTOP_WIDTH}px ${theme}`);
        });
      }

      // Phone: the paired-date arrangement at 390 px.
      {
        const { base } = await startExampleApp();
        await browserFixture.withPage({ origin: base, path: "/time/invoice-memo" }, { width: PHONE_WIDTH, theme }, async (view) => {
          await exerciseInvoicePage(view, base, PHONE_WIDTH, `${PHONE_WIDTH}px ${theme}`);
        });
      }
    }

    // The phone correction path with JavaScript disabled runs once, in the
    // default light theme, on a fresh workspace whose five entries total $1,650.
    const IDS = ["time-1", "time-2", "time-3", "time-4", "time-5"] as const;
    const { store, base } = await startExampleApp();
    await withNavigationBrowser(false, async (view) => {
      const at = `${PHONE_WIDTH}px light without JavaScript`;
      await view.setViewportSize({ width: PHONE_WIDTH, height: VIEWPORT_HEIGHT });
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });

      // D1 opening: the whole period is paired and carries the defaults before anything is filled.
      await assertPeriodLayout(view, PHONE_WIDTH, `${at} opening`);
      assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "");
      assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-18");

      // A blank suffix with the dates reversed is refused before the range is judged.
      await view.locator('[data-invoice-period] [data-field="from"]').fill("2026-12-18");
      await view.locator('[data-invoice-period] [data-field="to"]').fill("2026-12-14");
      assert.equal(await submitPeriod(view, base), 400, `${at}: the blank suffix answers 400`);
      await view.waitForSelector('[data-invoice-period] [data-field-errors="suffix"]');
      assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "");
      assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-18");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-14");
      await assertFieldCorrection(view, "suffix", /invoice suffix must be nonblank/u, `${at} blank suffix`);
      assert.match(await view.locator('[role="alert"]').innerText(), /invoice suffix must be nonblank/u);
      await assertPeriodLayout(view, PHONE_WIDTH, `${at} blank suffix`);

      // Entering the suffix alone still refuses the reversed dates beside From.
      await view.locator('[data-invoice-period] [data-field="suffix"]').fill("12");
      assert.equal(await submitPeriod(view, base), 400, `${at}: the reversed dates answer 400`);
      await view.waitForSelector('[data-invoice-period] [data-field-errors="from"]');
      assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "12");
      assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-18");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-14");
      assert.equal(await view.locator('[data-invoice-period] [data-field-errors="suffix"]').count(), 0, `${at}: the suffix correction clears`);
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').getAttribute("aria-invalid"), null, `${at}: To is not marked invalid`);
      await assertFieldCorrection(view, "from", /from must not be after to/u, `${at} reversed dates`);
      assert.match(await view.locator('[role="alert"]').innerText(), /from must not be after to/u);
      await assertPeriodLayout(view, PHONE_WIDTH, `${at} reversed dates`);

      // Correcting both dates produces the $1,650 review on the same paired layout.
      await view.locator('[data-invoice-period] [data-field="from"]').fill("2026-12-14");
      await view.locator('[data-invoice-period] [data-field="to"]').fill("2026-12-18");
      assert.equal(await submitPeriod(view, base), 200, `${at}: the corrected preview answers 200`);
      await view.waitForSelector("[data-invoice-memo-text]");
      await assertPeriodLayout(view, PHONE_WIDTH, `${at} reviewed`, { populated: true });
      assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "12");
      assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-18");
      await assertRenderedReview(view, `${at} reviewed`, {
        invoiceNumber: "DEMO-12",
        amount: "$1,650",
        summary: "16.5 hours · 5 entries · 2 clients",
        memoFirst: "Invoice DEMO-12, period 12/14 to 12/18",
        memoLast: "Total: 16.5 hrs $1650",
      });
      for (const id of IDS) {
        const entry = storedEntry(store, id);
        assert.equal(entry.invoiceNumber, "", `${at}: ${id} stays unbilled before confirming`);
        assert.equal(entry.state, "confirmed", `${at}: ${id} stays confirmed`);
      }

      // Confirming Mark entries invoiced saves DEMO-12 on all five entries.
      await view.locator("[data-invoice-mark-trigger]").click();
      const [marked] = await Promise.all([
        view.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/mark", base).href && response.request().method() === "POST"),
        view.locator('[data-invoice-confirm] form button[type="submit"]').click(),
      ]);
      assert.equal(marked.status(), 303, `${at}: confirming the mark redirects`);
      assert.equal(marked.headers()["location"], "/time/invoice-memo");
      await view.waitForURL((url) => url.pathname === "/time/invoice-memo");
      for (const id of IDS) {
        const entry = storedEntry(store, id);
        assert.equal(entry.invoiceNumber, "DEMO-12", `${at}: ${id} carries the reviewed invoice number`);
        assert.equal(entry.state, "confirmed", `${at}: ${id} stays confirmed`);
      }
    });
  });

  it("D2: refuses a cleared To at 390 px, keeps the correction and retries to the five-entry review", async () => {
    const IDS = ["time-1", "time-2", "time-3", "time-4", "time-5"] as const;
    const { store, base } = await startExampleApp();
    await withNavigationBrowser(true, async (view) => {
      const at = `${PHONE_WIDTH}px light retry`;
      await view.setViewportSize({ width: PHONE_WIDTH, height: VIEWPORT_HEIGHT });
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      await assertPeriodLayout(view, PHONE_WIDTH, `${at} opening`);

      // The leading-zero suffix and From date with a cleared To are refused for correction.
      await view.locator('[data-invoice-period] [data-field="suffix"]').fill("0012");
      await view.locator('[data-invoice-period] [data-field="from"]').fill("2026-12-14");
      await view.locator('[data-invoice-period] [data-field="to"]').fill("");
      assert.equal(await submitPeriod(view, base), 400, `${at}: the cleared To answers 400`);
      await view.waitForSelector('[data-invoice-period] [data-field-errors="to"]');
      await assertFieldCorrection(view, "to", /to must be a YYYY-MM-DD date/u, `${at} refused`);
      await view.waitForSelector('[role="alert"]');
      assert.match(await view.locator('[role="alert"]').innerText(), /to must be a YYYY-MM-DD date/u);
      await assertPeriodLayout(view, PHONE_WIDTH, `${at} refused`, { aligned: false });

      // The correction retains the supplied suffix and From date beside the empty To.
      assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "0012");
      assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "");
      assert.equal(await view.locator("[data-invoice-review]").count(), 0, `${at}: no review is built from the refusal`);
      assert.equal(await view.locator("[data-invoice-memo-text]").count(), 0, `${at}: no memo is generated from the refusal`);
      for (const id of IDS) {
        const entry = storedEntry(store, id);
        assert.equal(entry.invoiceNumber, "", `${at}: ${id} stays unbilled through the refusal`);
        assert.equal(entry.state, "confirmed", `${at}: ${id} stays confirmed`);
      }

      // Filling only To and retrying the restored form builds the five-entry review.
      await view.locator('[data-invoice-period] [data-field="to"]').fill("2026-12-18");
      assert.equal(await submitPeriod(view, base), 200, `${at}: the retried preview answers 200`);
      await view.waitForSelector("[data-invoice-review]");
      await assertPeriodLayout(view, PHONE_WIDTH, `${at} reviewed`, { populated: true });
      assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "0012");
      assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-18");
      await assertRenderedReview(view, `${at} reviewed`, {
        invoiceNumber: "DEMO-0012",
        amount: "$1,650",
        summary: "16.5 hours · 5 entries · 2 clients",
        memoFirst: "Invoice DEMO-0012, period 12/14 to 12/18",
        memoLast: "Total: 16.5 hrs $1650",
      });
      for (const id of IDS) {
        const entry = storedEntry(store, id);
        assert.equal(entry.invoiceNumber, "", `${at}: ${id} stays unbilled after the retry`);
        assert.equal(entry.state, "confirmed", `${at}: ${id} stays confirmed after the retry`);
      }
    });
  });

  it("D3: changes To twice before one submission at 1366 px and marks the first four entries", async () => {
    const IDS = ["time-1", "time-2", "time-3", "time-4", "time-5"] as const;
    const { store, base } = await startExampleApp();
    await withNavigationBrowser(true, async (view) => {
      const at = `${DESKTOP_WIDTH}px light reselection`;
      await view.setViewportSize({ width: DESKTOP_WIDTH, height: VIEWPORT_HEIGHT });
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });

      // Establish the 14–18 December review with the leading-zero suffix.
      await view.locator('[data-invoice-period] [data-field="suffix"]').fill("0012");
      await view.locator('[data-invoice-period] [data-field="from"]').fill("2026-12-14");
      await view.locator('[data-invoice-period] [data-field="to"]').fill("2026-12-18");
      assert.equal(await submitPeriod(view, base), 200, `${at}: the first review answers 200`);
      await view.waitForSelector("[data-invoice-review]");
      await assertRenderedReview(view, `${at} first review`, {
        invoiceNumber: "DEMO-0012",
        amount: "$1,650",
        summary: "16.5 hours · 5 entries · 2 clients",
        memoFirst: "Invoice DEMO-0012, period 12/14 to 12/18",
        memoLast: "Total: 16.5 hrs $1650",
      });

      // Change To twice without submitting, then submit the restored form once.
      await view.locator('[data-invoice-period] [data-field="to"]').fill("2026-12-16");
      await view.locator('[data-invoice-period] [data-field="to"]').fill("2026-12-17");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-17");
      assert.equal(await submitPeriod(view, base), 200, `${at}: the changed period answers 200`);
      await view.waitForSelector("[data-invoice-review]");
      await assertPeriodLayout(view, DESKTOP_WIDTH, `${at} changed`, { populated: true });
      assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "0012");
      assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-17");
      await assertRenderedReview(view, `${at} changed`, {
        invoiceNumber: "DEMO-0012",
        amount: "$1,500",
        summary: "15 hours · 4 entries · 2 clients",
        memoFirst: "Invoice DEMO-0012, period 12/14 to 12/17",
        memoLast: "Total: 15 hrs $1500",
      });
      for (const id of IDS) {
        const entry = storedEntry(store, id);
        assert.equal(entry.invoiceNumber, "", `${at}: ${id} stays unbilled before confirming`);
        assert.equal(entry.state, "confirmed", `${at}: ${id} stays confirmed`);
      }

      // Confirming Mark entries invoiced saves DEMO-0012 on the first four entries only.
      await view.locator("[data-invoice-mark-trigger]").click();
      const [marked] = await Promise.all([
        view.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/mark", base).href && response.request().method() === "POST"),
        view.locator('[data-invoice-confirm] form button[type="submit"]').click(),
      ]);
      assert.equal(marked.status(), 303, `${at}: confirming the mark redirects`);
      assert.equal(marked.headers()["location"], "/time/invoice-memo");
      await view.waitForURL((url) => url.pathname === "/time/invoice-memo");
      const opened = view.locator('[data-locked-result][data-invoice="DEMO-0012"]');
      await opened.waitFor({ state: "visible" });
      assert.equal(await opened.isVisible(), true, `${at}: the reviewed DEMO-0012 result opens after marking`);
      assert.deepEqual(
        await opened.locator("[data-entry-description]").allInnerTexts(),
        ["Quarterly planning", "Website research", "Workshop preparation", "Homepage build"],
      );
      for (const id of IDS.slice(0, 4)) {
        const entry = storedEntry(store, id);
        assert.equal(entry.invoiceNumber, "DEMO-0012", `${at}: ${id} carries the reviewed invoice number`);
        assert.equal(entry.state, "confirmed", `${at}: ${id} stays confirmed`);
      }
      const outside = storedEntry(store, "time-5");
      assert.equal(outside.invoiceNumber, "", `${at}: time-5 stays unbilled`);
      assert.equal(outside.state, "confirmed", `${at}: time-5 stays confirmed`);
    });
  });
});

describe("refused preview compact rate editors", () => {
  /** The one compact editor section an unpriced selection renders. */
  function editorSection(page: BrowserPage): ReturnType<BrowserPage["locator"]> {
    return page.locator("[data-unpriced-editors]");
  }

  /** One entry's fragment editor, scoped to the fragment section that holds it. */
  function fragmentEditor(page: BrowserPage, id: string): ReturnType<BrowserPage["locator"]> {
    return page.locator(`[data-fragment="${id}"]`);
  }

  it("D1: prices the unpriced entry from the refusal, resets and retries the same review", async () => {
    const { store, base } = await startUnpricedApp();

    await withNavigationBrowser(true, async (page) => {
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const period = page.locator("[data-invoice-period]");
      await period.locator('[data-field="suffix"]').fill("12");
      await period.locator('[data-field="from"]').fill("2026-12-14");
      await period.locator('[data-field="to"]').fill("2026-12-18");
      const [refused] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/preview", base).href && response.request().method() === "POST"),
        period.locator('button[type="submit"]').click(),
      ]);
      assert.equal(refused.status(), 400, "an unpriced selection refuses the preview for correction");

      // The refused page restores the number and dates beside the explanation,
      // both unreviewed cards and one link to the unpriced entry's editor.
      assert.equal(await period.locator('[data-field="suffix"]').inputValue(), "12");
      assert.equal(await period.locator('[data-field="from"]').inputValue(), "2026-12-14");
      assert.equal(await period.locator('[data-field="to"]').inputValue(), "2026-12-18");
      assert.match(await page.locator('[role="alert"]').innerText(), /Time entries without a rate cannot be invoiced: time-1/u);
      assert.equal(await page.locator("[data-invoice-unreviewed]").count(), 2, "both cards stay unreviewed");
      assert.equal(await page.locator("[data-invoice-mark-trigger]").count(), 0, "marking stays unavailable");
      const link = editorSection(page).locator('[data-unpriced-editor="time-1"]');
      assert.equal(await link.count(), 1, "the refusal links the unpriced entry once");
      assert.equal((await link.innerText()).replace(/\s+/gu, " ").trim(), "Unpriced work time-1");

      // Following the link targets the entry's own fragment editor.
      await link.click();
      assert.equal(new URL(page.url()).hash, "#time-1", "the link targets the entry's own fragment");
      const editor = fragmentEditor(page, "time-1");
      assert.equal(await editor.isVisible(), true, "the fragment editor opens on its own section");
      const rate = editor.locator('input[name="rate"]');
      assert.equal(await rate.inputValue(), "", "an unset rate starts blank");
      assert.equal((await editor.locator("[data-preview-amount]").innerText()).trim(), "No rate set");

      // The live calculation follows the typed rate before any save.
      await rate.fill("100");
      assert.equal((await editor.locator("[data-preview-hours]").innerText()).trim(), "1 h");
      assert.equal((await editor.locator("[data-preview-amount]").innerText()).trim(), "$100.00");

      // Reset empties the typed rate and restores the unpriced readout.
      await editor.locator("[data-rate-reset]").click();
      assert.equal(await rate.inputValue(), "", "Reset empties the rate");
      assert.equal((await editor.locator("[data-preview-amount]").innerText()).trim(), "No rate set");

      // Entering the rate again and saving returns to Time with the entry still unbilled.
      await rate.fill("100");
      const [saved] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/time-1", base).href && response.request().method() === "POST"),
        editor.locator('button[type="submit"]').click(),
      ]);
      assert.equal(saved.status(), 303, "saving the compact editor redirects");
      assert.equal(saved.headers()["location"], "/time");
      await page.waitForURL((url) => url.pathname === "/time");
      assert.deepEqual(storedEntry(store, "time-1"), { rate: 100, state: "confirmed", invoiceNumber: "" });

      // Retrying the same review now builds the memo and offers the one-entry confirmation.
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const retryPeriod = page.locator("[data-invoice-period]");
      await retryPeriod.locator('[data-field="suffix"]').fill("12");
      await retryPeriod.locator('[data-field="from"]').fill("2026-12-14");
      await retryPeriod.locator('[data-field="to"]').fill("2026-12-18");
      const [reviewed] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/preview", base).href && response.request().method() === "POST"),
        retryPeriod.locator('button[type="submit"]').click(),
      ]);
      assert.equal(reviewed.status(), 200, "the priced selection previews");
      await page.waitForSelector("[data-invoice-memo-text]");
      const memo = (await page.locator("[data-invoice-memo-text]").innerText()).trim();
      assert.match(memo, /^Invoice DEMO-12, period 12\/14 to 12\/18$/mu);
      assert.match(memo, /^Total: 1 hrs \$100$/mu);
      assert.equal(await page.locator("[data-invoice-mark-trigger]").count(), 1, "marking is available again");
      assert.equal((await page.locator("[data-invoice-confirm]").innerText()).includes("Mark 1 entry invoiced?"), true);
    });
    assert.deepEqual(storedEntry(store, "time-1"), { rate: 100, state: "confirmed", invoiceNumber: "" });
  });

  it("D3: explains the unpriced rate in the cards, prices the entry and retries the review", async () => {
    const { store, base } = await startUnpricedApp();

    await withNavigationBrowser(true, async (page) => {
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const period = page.locator("[data-invoice-period]");
      await period.locator('[data-field="suffix"]').fill("12");
      await period.locator('[data-field="from"]').fill("2026-12-14");
      await period.locator('[data-field="to"]').fill("2026-12-18");
      const [refused] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/preview", base).href && response.request().method() === "POST"),
        period.locator('button[type="submit"]').click(),
      ]);
      assert.equal(refused.status(), 400, "an unpriced selection refuses the preview for correction");

      // The cards explain the pricing correction, keep the dates unchallenged
      // and withhold every reviewed figure.
      assert.equal(await page.locator("[data-invoice-unreviewed]").count(), 2, "both cards stay unreviewed");
      const memoGuidance = (await page.locator("[data-invoice-memo-guidance]").innerText()).trim();
      assert.match(memoGuidance, /listed entry/u, "the memo guidance names the listed entry");
      assert.match(memoGuidance, /hourly rate/u, "the memo guidance names the hourly rate");
      assert.match(memoGuidance, /update the preview again/u, "the memo guidance asks for another preview");
      assert.equal(/\bperiod\b/u.test(memoGuidance), false, "the memo guidance does not diagnose the dates");
      const totalGuidance = (await page.locator("[data-invoice-total-guidance]").innerText()).trim();
      assert.match(totalGuidance, /follows a successful preview/u, "the total guidance stays neutral");
      assert.equal(/\bperiod\b/u.test(totalGuidance), false, "the total guidance does not diagnose the dates");
      assert.equal(await page.locator("[data-invoice-period] [data-field-errors]").count(), 0, "no date is challenged");
      assert.equal(await page.locator("[data-invoice-mark-trigger]").count(), 0, "marking stays unavailable");
      assert.equal(await page.locator("[data-invoice-memo-text]").count(), 0, "no memo is shown on refusal");
      assert.equal(await page.locator("[data-invoice-amount]").count(), 0, "no amount is shown on refusal");
      assert.equal(await page.locator("[data-invoice-confirm]").count(), 0, "no confirmation is offered on refusal");
      assert.equal(await page.locator("[data-unpriced-editors]").count(), 1, "the single editor section stays");

      // The served fragment link opens the entry's compact editor.
      const editor = fragmentEditor(page, "time-1");
      await editorSection(page).locator('[data-unpriced-editor="time-1"]').click();
      assert.equal(new URL(page.url()).hash, "#time-1", "the fragment opens the compact editor");
      const rate = editor.locator('input[name="rate"]');
      assert.equal(await rate.inputValue(), "", "an unset rate starts blank");
      await rate.fill("100");
      assert.equal((await editor.locator("[data-preview-hours]").innerText()).trim(), "1 h");
      assert.equal((await editor.locator("[data-preview-amount]").innerText()).trim(), "$100.00");
      await editor.locator("[data-rate-reset]").click();
      assert.equal(await rate.inputValue(), "", "Discard empties the rate");
      assert.equal((await editor.locator("[data-preview-amount]").innerText()).trim(), "No rate set");
      await rate.fill("100");
      const [saved] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/time-1", base).href && response.request().method() === "POST"),
        editor.locator('button[type="submit"]').click(),
      ]);
      assert.equal(saved.status(), 303, "saving the compact editor redirects");
      await page.waitForURL((url) => url.pathname === "/time");
      assert.deepEqual(storedEntry(store, "time-1"), { rate: 100, state: "confirmed", invoiceNumber: "" });

      // Retrying the same suffix and dates shows the priced review.
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const retry = page.locator("[data-invoice-period]");
      await retry.locator('[data-field="suffix"]').fill("12");
      await retry.locator('[data-field="from"]').fill("2026-12-14");
      await retry.locator('[data-field="to"]').fill("2026-12-18");
      const [reviewed] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/preview", base).href && response.request().method() === "POST"),
        retry.locator('button[type="submit"]').click(),
      ]);
      assert.equal(reviewed.status(), 200);
      await page.waitForSelector("[data-invoice-memo-text]");
      const memo = (await page.locator("[data-invoice-memo-text]").innerText()).trim();
      assert.match(memo, /^Invoice DEMO-12, period 12\/14 to 12\/18$/mu);
      assert.match(memo, /^Total: 1 hrs \$100$/mu);
      assert.match((await page.locator("[data-invoice-amount]").innerText()).trim(), /\$100/u);
      await page.locator("[data-invoice-mark-trigger]").click();
      assert.equal((await page.locator("[data-invoice-confirm]").innerText()).includes("Mark 1 entry invoiced?"), true);
    });
    assert.deepEqual(storedEntry(store, "time-1"), { rate: 100, state: "confirmed", invoiceNumber: "" });
  });

  it("D2: keeps the blank-suffix editor live, refuses zero minutes and repairs the rate", async () => {
    const { store, base } = await startUnpricedApp();

    await withNavigationBrowser(true, async (page) => {
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const period = page.locator("[data-invoice-period]");
      await period.locator('[data-field="from"]').fill("2026-12-14");
      await period.locator('[data-field="to"]').fill("2026-12-18");
      await period.locator('[data-field="suffix"]').fill("");
      const [refused] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/preview", base).href && response.request().method() === "POST"),
        period.locator('button[type="submit"]').click(),
      ]);
      assert.equal(refused.status(), 400);
      assert.match(await page.locator('[role="alert"]').innerText(), /nonblank/u, "the refusal names the required suffix");
      assert.match(await page.locator("[data-invoice-memo-guidance]").innerText(), /suffix/u, "the suffix correction takes precedence over the pricing wording");
      assert.equal(/hourly rate/u.test(await page.locator("[data-invoice-memo-guidance]").innerText()), false, "the suffix guidance replaces the pricing wording");
      const editor = fragmentEditor(page, "time-1");
      assert.equal(await editor.count(), 1, "the suffix refusal still offers the compact editor");
      await editorSection(page).locator('[data-unpriced-editor="time-1"]').click();
      assert.equal(new URL(page.url()).hash, "#time-1", "the fragment opens the compact editor");
      await editor.locator('input[name="rate"]').fill("80");
      assert.equal((await editor.locator("[data-preview-amount]").innerText()).trim(), "$80.00");

      // Saving a zero duration is refused, keeps the typed rate and stores nothing.
      await editor.locator('input[name="minutes"]').fill("0");
      const [bad] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/time-1", base).href && response.request().method() === "POST"),
        editor.locator('button[type="submit"]').click(),
      ]);
      assert.equal(bad.status(), 400, "zero minutes is refused");
      await page.waitForSelector('[role="alert"]');
      assert.match(await page.locator('[role="alert"]').innerText(), /at least 1/u);
      assert.equal(await page.locator('[data-unpriced-editors]').count(), 0, "the correction is the entry's own editor");
      const correction = page.locator('form[data-time-editor][data-mode="review"]');
      assert.equal(await correction.count(), 1, "the standalone review correction form is shown");
      assert.equal(await correction.locator('input[name="rate"]').inputValue(), "80", "the refused rate stays in the correction");
      assert.deepEqual(storedEntry(store, "time-1"), { rate: null, state: "confirmed", invoiceNumber: "" });

      // Correcting the duration stores the confirmed, priced entry.
      await correction.locator('input[name="minutes"]').fill("60");
      const [saved] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/time-1", base).href && response.request().method() === "POST"),
        correction.locator('button[type="submit"]').click(),
      ]);
      assert.equal(saved.status(), 303);
      await page.waitForURL((url) => url.pathname === "/time");
      assert.deepEqual(storedEntry(store, "time-1"), { rate: 80, state: "confirmed", invoiceNumber: "" });

      // Reviewing the same dates with the literal leading-zero suffix succeeds.
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const retry = page.locator("[data-invoice-period]");
      await retry.locator('[data-field="suffix"]').fill("012");
      await retry.locator('[data-field="from"]').fill("2026-12-14");
      await retry.locator('[data-field="to"]').fill("2026-12-18");
      const [reviewed] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/preview", base).href && response.request().method() === "POST"),
        retry.locator('button[type="submit"]').click(),
      ]);
      assert.equal(reviewed.status(), 200);
      await page.waitForSelector("[data-invoice-memo-text]");
      const memo = (await page.locator("[data-invoice-memo-text]").innerText()).trim();
      assert.match(memo, /^Invoice DEMO-012, period 12\/14 to 12\/18$/mu);
      assert.match(memo, /^Total: 1 hrs \$80$/mu);
    });
    assert.deepEqual(storedEntry(store, "time-1"), { rate: 80, state: "confirmed", invoiceNumber: "" });
  });

  it("D3: keeps the correction usable with JavaScript disabled and marks the one repriced entry", async () => {
    const { store, base } = await startUnpricedApp({ second: true });

    await withNavigationBrowser(false, async (page) => {
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const period = page.locator("[data-invoice-period]");
      await period.locator('[data-field="suffix"]').fill("12");
      await period.locator('[data-field="from"]').fill("2026-12-14");
      await period.locator('[data-field="to"]').fill("2026-12-19");
      await Promise.all([
        page.waitForSelector('[role="alert"]'),
        period.locator('button[type="submit"]').click(),
      ]);
      const initialLinks = editorSection(page).locator("[data-unpriced-editor]");
      assert.equal(await initialLinks.count(), 2, "the initial refusal links both unpriced entries");
      assert.equal(await initialLinks.nth(0).getAttribute("href"), "#time-1");
      assert.equal(await initialLinks.nth(1).getAttribute("href"), "#time-2");

      // Narrow the period: only the December 19 entry keeps an editor.
      const narrowed = page.locator("[data-invoice-period]");
      await narrowed.locator('[data-field="from"]').fill("2026-12-15");
      await narrowed.locator('[data-field="from"]').fill("2026-12-19");
      await Promise.all([
        page.waitForSelector("[data-unpriced-editors]"),
        narrowed.locator('button[type="submit"]').click(),
      ]);
      assert.equal(await page.locator('[data-unpriced-editor="time-1"]').count(), 0, "December 14 leaves the selection");
      assert.equal(await fragmentEditor(page, "time-1").count(), 0, "no editor for the left-out entry");
      assert.equal(await page.locator('[data-unpriced-editor="time-2"]').count(), 1);

      // The native editor prices the entry and saves through its own form.
      const editor = fragmentEditor(page, "time-2");
      assert.equal(await editor.count(), 1, "the December 19 entry keeps its editor");
      await page.locator('[data-unpriced-editor="time-2"]').click();
      assert.equal(new URL(page.url()).hash, "#time-2", "the fragment opens the compact editor");
      const rate = editor.locator('input[name="rate"]');
      assert.equal(await rate.inputValue(), "");
      await rate.fill("120");
      await Promise.all([
        page.waitForURL((url) => url.pathname === "/time"),
        editor.locator('button[type="submit"]').click(),
      ]);
      assert.equal(new URL(page.url()).pathname, "/time", "the native save returns to Time");
      assert.deepEqual(storedEntry(store, "time-2"), { rate: 120, state: "confirmed", invoiceNumber: "" });
      assert.deepEqual(storedEntry(store, "time-1"), { rate: null, state: "confirmed", invoiceNumber: "" });

      // Review December 19 alone, open the mark confirmation and confirm it.
      await page.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const day = page.locator("[data-invoice-period]");
      await day.locator('[data-field="suffix"]').fill("12");
      await day.locator('[data-field="from"]').fill("2026-12-19");
      await day.locator('[data-field="to"]').fill("2026-12-19");
      await Promise.all([
        page.waitForSelector("[data-invoice-memo-text]"),
        day.locator('button[type="submit"]').click(),
      ]);
      const memo = (await page.locator("[data-invoice-memo-text]").innerText()).trim();
      assert.match(memo, /^Invoice DEMO-12, period 12\/19 to 12\/19$/mu);
      assert.match(memo, /^Total: 1 hrs \$120$/mu);
      await page.locator("[data-invoice-mark-trigger]").click();
      const confirm = page.locator("[data-invoice-confirm] form");
      const [marked] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/mark", base).href && response.request().method() === "POST"),
        confirm.locator('button[type="submit"]').click(),
      ]);
      assert.equal(marked.status(), 303, "confirming the mark redirects");
      await page.waitForURL((url) => url.pathname === "/time/invoice-memo");
    });
    assert.deepEqual(storedEntry(store, "time-2"), { rate: 120, state: "confirmed", invoiceNumber: "DEMO-12" });
    assert.deepEqual(storedEntry(store, "time-1"), { rate: null, state: "confirmed", invoiceNumber: "" });
  });
});

describe("visible locked invoice groups", () => {
  it("D1: hides an archived client's invoice group, keeps the stored assignment and restores it", async () => {
    const { store, base } = await startApp();
    await store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
    await store.setArchived("client", "client-1", true);

    const hidden = await send(base, { path: "/time/invoice-memo" });
    assert.equal(hidden.status, 200);
    const hiddenPage = new Page(hidden.body);
    assert.equal(scopedForm(hidden.body, "data-invoice-period").value("suffix"), "", "the period form stays");
    assert.equal(hiddenPage.withAttr("data-locked-result").length, 0, "no hidden group is rendered");
    assert.equal(hiddenPage.withAttr("data-locked-opener").length, 0, "no opener is rendered");
    assert.equal(hiddenPage.withAttr("data-locked-empty").length, 0, "no empty-lock notice is rendered");
    assert.equal(hiddenPage.withAttr("data-locked-summary").length, 0, "no lock summary is rendered");
    assert.deepEqual(
      hiddenPage.withAttr("data-form")
        .filter((element) => element.tag === "form")
        .map((element) => attrOf(element, "action") ?? "")
        .filter((action) => action.endsWith("/clear-invoice")),
      [],
      "no clear action is rendered for a hidden group",
    );
    assert.equal(storedEntry(store, "time-1").invoiceNumber, "DEMO-12", "the stored assignment is unchanged");

    await store.setArchived("client", "client-1", false);
    const visible = await send(base, { path: "/time/invoice-memo" });
    const page = new Page(visible.body);
    const openers = page.withAttr("data-locked-opener");
    assert.equal(openers.length, 1, "restoring North brings one opener back");
    assert.match(visibleText(openers[0]), /Invoice DEMO-12/);
    const groups = page.withAttr("data-locked-result");
    assert.equal(groups.length, 1, "restoring North brings one group back");
    assert.deepEqual(
      page.within(groups[0], "data-entry-description").map((element) => visibleText(element)),
      ["North planning"],
    );
    const clear = page.within(groups[0], "data-form").filter((element) => element.tag === "form");
    assert.equal(clear.length, 1, "the restored entry offers its clear action");
    assert.equal(attrOf(clear[0], "action"), "/time/time-1/clear-invoice");
  });

  it("shows only the visible members of a mixed group in its rows, totals and clear actions", async () => {
    const { store, base } = await startLockedApp();
    await store.setArchived("client", "client-2", true);
    const reply = await send(base, { path: "/time/invoice-memo" });
    const page = new Page(reply.body);
    const group = page.withAttr("data-locked-result")[0];
    assert.ok(group !== undefined, "the visible DEMO-12 member still opens its group");
    assert.equal(visibleText(group.id === undefined ? group : group).length > 0, true);
    assert.match(visibleText(page.withAttr("data-locked-summary")[0]), /1 entry locked · 0\.75 h · \$75/);
    assert.deepEqual(
      page.within(group, "data-entry-description").map((element) => visibleText(element)),
      ["North planning"],
    );
    assert.ok(visibleText(group).includes("North"), "the visible client name is shown");
    assert.equal(visibleText(group).includes("South build"), false, "the hidden member is excluded");
    const clear = page.within(group, "data-form").filter((element) => element.tag === "form");
    assert.equal(clear.length, 1, "only the visible member offers a clear action");
    assert.equal(attrOf(clear[0], "action"), "/time/time-1/clear-invoice");
    assert.equal(storedEntry(store, "time-2").invoiceNumber, "DEMO-12", "the hidden assignment stays stored");
  });

  it("orders groups by first visible occurrence, never by a hidden-only number", async () => {
    const { store, base } = await startApp();
    await store.createTimeEntry({ engagementId: "engagement-2", date: "2026-12-16", minutes: 30, kind: "prep", description: "Late planning", state: "confirmed" });
    await store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
    await store.setTimeEntriesInvoice(["time-3"], "DEMO-11");
    await store.setArchived("client", "client-1", true);
    const reply = await send(base, { path: "/time/invoice-memo" });
    const page = new Page(reply.body);
    const numbers = page.withAttr("data-locked-result").map((group) => attrOf(group, "data-invoice") ?? "");
    assert.deepEqual(numbers, ["DEMO-11"], "the hidden-only DEMO-12 group is absent");
    assert.equal(page.withAttr("data-locked-opener").length, 1);
    assert.deepEqual(
      page.withAttr("data-entry-description").map((element) => visibleText(element)),
      ["Late planning"],
    );
  });

  it("D2: marks South build as DEMO-12, opens the matching result and switches between groups", async () => {
    const { store, base } = await startApp();
    await store.setTimeEntriesInvoice(["time-1"], "DEMO-11");
    await withNavigationBrowser(true, async (view) => {
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      await view.locator('[data-invoice-period] [data-field="suffix"]').fill("12");
      await view.locator('[data-invoice-period] [data-field="from"]').fill("2026-12-14");
      await view.locator('[data-invoice-period] [data-field="to"]').fill("2026-12-18");
      await view.locator('[data-invoice-period] button[type="submit"]').click();
      await view.locator("[data-invoice-mark-trigger]").waitFor({ state: "visible" });

      // The confirmation form posts the reviewed invoice number to the fixed mark target.
      await view.locator("[data-invoice-mark-trigger]").click();
      const confirm = view.locator("[data-invoice-confirm]");
      assert.equal(await confirm.getByRole("button", { name: "Mark invoiced" }).isVisible(), true);
      const [marked] = await Promise.all([
        view.waitForResponse((response) =>
          response.url() === new URL("/time/invoice-memo/mark", base).href && response.request().method() === "POST"),
        confirm.getByRole("button", { name: "Mark invoiced" }).click(),
      ]);
      assert.equal(marked.status(), 303, "confirming the mark redirects");
      assert.equal(marked.headers()["location"], "/time/invoice-memo");
      await view.waitForURL((url) => url.pathname === "/time/invoice-memo");

      // The matching DEMO-12 result opens by itself.
      const demoTwevle = view.locator('[data-locked-result][data-invoice="DEMO-12"]');
      await demoTwevle.waitFor({ state: "visible" });
      assert.equal(await demoTwevle.isVisible(), true, "the matching group opens after marking");
      assert.match((await demoTwevle.getByRole("heading", { name: "Invoice DEMO-12" }).innerText()).trim(), /Invoice DEMO-12/);
      assert.equal(
        (await demoTwevle.locator("[data-locked-summary]").innerText()).replace(/\s+/gu, " ").trim(),
        "1 entry locked · 1 h · $100",
      );
      assert.deepEqual(
        await demoTwevle.locator("[data-entry-description]").allInnerTexts(),
        ["South build"],
      );
      const other = view.locator('[data-locked-result][data-invoice="DEMO-11"]');
      assert.equal(await other.isVisible(), false, "the unmatched group stays closed");

      // Close dismisses it, and an ordinary GET leaves every group closed.
      await demoTwevle.getByRole("button", { name: "Close" }).click();
      assert.equal(await demoTwevle.isVisible(), false, "Close dismisses the result");
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      assert.equal(await demoTwevle.isVisible(), false, "an ordinary subsequent GET keeps the group closed");

      // Opening DEMO-11 shows North planning and its own totals.
      await view.locator('[data-locked-opener][data-locked-for="DEMO-11"]').click();
      await other.waitFor({ state: "visible" });
      assert.equal(
        (await other.locator("[data-locked-summary]").innerText()).replace(/\s+/gu, " ").trim(),
        "1 entry locked · 0.75 h · $75",
      );
      assert.deepEqual(await other.locator("[data-entry-description]").allInnerTexts(), ["North planning"]);

      // Done reaches /time with both assignments unchanged.
      await other.getByRole("link", { name: "Done" }).click();
      await view.waitForURL((url) => url.pathname === "/time");
      assert.equal(storedEntry(store, "time-1").invoiceNumber, "DEMO-11");
      assert.equal(storedEntry(store, "time-2").invoiceNumber, "DEMO-12");
    });
  });

  it("opens and closes a group natively with JavaScript disabled, and escapes invoice punctuation", async () => {
    const { store, base } = await startApp();
    const number = 'DEMO-12"><X/>&';
    await store.setTimeEntriesInvoice(["time-1"], number);
    const html = (await send(base, { path: "/time/invoice-memo" })).body;
    const page = new Page(html);
    const opener = page.withAttr("data-locked-opener")[0];
    assert.equal(attrOf(opener, "data-locked-for"), number, "the opener carries the escaped invoice identity");
    assert.equal(opener.attrs.some((entry) => entry.name === "data-locked-opener"), true);
    await withNavigationBrowser(false, async (view) => {
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const group = view.locator("[data-locked-result]");
      assert.equal(await group.isVisible(), false, "a group starts closed without script");
      await view.locator("[data-locked-opener]").click();
      await group.waitFor({ state: "visible" });
      assert.equal(await group.isVisible(), true, "the native opener shows the group");
      assert.match((await group.locator("[data-locked-number]").first().innerText()).trim(), /DEMO-12/u);
      await group.getByRole("button", { name: "Close" }).click();
      assert.equal(await group.isVisible(), false, "the native Close control dismisses the group");
    });
  });

  it("ignores a stale or unmatched hint and keeps storage failures harmless", async () => {
    const { store, base } = await startLockedApp();
    await withNavigationBrowser(true, async (view) => {
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      const group = view.locator("[data-locked-result]");
      await view.evaluate(() => {
        sessionStorage.setItem("devmesh.invoice.pending", "DEMO-999");
      });
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      assert.equal(await group.isVisible(), false, "an unmatched hint opens nothing");
      await view.evaluate(() => {
        Object.defineProperty(window, "sessionStorage", {
          configurable: true,
          get() {
            throw new Error("storage unavailable");
          },
        });
      });
      await view.goto(new URL("/time/invoice-memo", base).href, { waitUntil: "load" });
      assert.equal(await group.isVisible(), false, "unavailable storage leaves the group closed");
      await view.locator('[data-locked-opener][data-locked-for="DEMO-12"]').click();
      await group.waitFor({ state: "visible" });
      assert.equal(await group.isVisible(), true, "native controls stay usable without storage");
    });
    assert.equal(storedEntry(store, "time-1").invoiceNumber, "DEMO-12");
  });
});

/**
 * Reopening an assigned invoice through the registered period form: the locked
 * presenter answers a visible assignment from the same snapshot before any
 * unbilled selection runs, and falls through to the ordinary reviewed preview
 * when nothing visible carries the submitted number.
 */
describe("reopening a locked invoice through the period form", () => {
  /** The visible words of one alert on the page, normalised to single spaces. */
  function pageAlert(html: string): string {
    return alertText(html).replace(/\s+/gu, " ").trim();
  }

  /** Every form of the page whose action posts to the mark target. */
  function markForms(html: string): readonly ReturnType<Page["withAttr"]>[number][] {
    return new Page(html)
      .withAttr("data-form")
      .filter((element) => element.tag === "form")
      .filter((element) => (attrOf(element, "action") ?? "") === "/time/invoice-memo/mark");
  }

  /** The locked result group of one opened preview page, read through the shared reader. */
  function lockedGroup(html: string, number: string): ReturnType<Page["withAttr"]>[number] {
    const groups = new Page(html).withAttr("data-locked-result");
    assert.equal(groups.length, 1, "the reopened page carries one locked result group");
    assert.equal(attrOf(groups[0], "data-invoice"), number, "the group names its full invoice number");
    return groups[0];
  }

  /** Every clear-invoice action a locked group offers, in row order. */
  function groupClearTargets(page: Page, group: ReturnType<Page["withAttr"]>[number]): readonly string[] {
    return page
      .within(group, "data-form")
      .filter((element) => element.tag === "form")
      .map((element) => attrOf(element, "action") ?? "");
  }

  /** Fill the period form of the live page and submit it, answering its status. */
  async function updatePreview(view: BrowserPage, base: string, suffix: string, from: string, to: string): Promise<number> {
    await view.locator('[data-invoice-period] [data-field="suffix"]').fill(suffix);
    await view.locator('[data-invoice-period] [data-field="from"]').fill(from);
    await view.locator('[data-invoice-period] [data-field="to"]').fill(to);
    const response = view.waitForResponse(
      (candidate) =>
        candidate.url() === new URL("/time/invoice-memo/preview", base).href &&
        candidate.request().method() === "POST",
    );
    const [reply] = await Promise.all([
      response,
      view.locator('[data-invoice-period] button[type="submit"]').click(),
    ]);
    await view.locator("[data-invoice-period]").first().waitFor({ state: "visible" });
    return reply.status();
  }

  /** Reach /time/invoice-memo from the Time ledger through its Invoice memo action. */
  async function reopenFromTime(view: BrowserPage, base: string): Promise<void> {
    await view.goto(new URL("/time", base).href, { waitUntil: "load" });
    await Promise.all([
      view.waitForURL((url) => url.pathname === "/time/invoice-memo"),
      view.locator("[data-invoice-memo]").first().click(),
    ]);
  }

  it("D1: reopens the marked invoice from /time with the restored period and only its locked rows", async () => {
    const { store, base, dir } = await startApp();
    await store.setTimeEntriesInvoice(["time-1", "time-2"], "DEMO-12");
    const bytesBefore = workspaceBytes(dir);

    await withNavigationBrowser(true, async (view) => {
      await reopenFromTime(view, base);
      assert.equal(await updatePreview(view, base, "12", "2026-12-14", "2026-12-18"), 200, "the reopened preview answers 200");

      const group = view.locator('[data-locked-result][data-invoice="DEMO-12"]');
      await group.waitFor({ state: "visible" });
      assert.equal(await group.isVisible(), true, "the visible assignment opens its locked result");
      assert.equal(
        (await group.locator("[data-locked-summary]").innerText()).replace(/\s+/gu, " ").trim(),
        "2 entries locked · 1.75 h · $175",
      );
      assert.match((await group.locator("[data-locked-number]").first().innerText()).trim(), /^Invoice DEMO-12$|^DEMO-12$/u);
      assert.deepEqual(
        await group.locator("[data-entry-description]").allInnerTexts(),
        ["North planning", "South build"],
        "rows are ordered by date then numeric id",
      );
      assert.deepEqual(
        await group.locator("form.inv-clear-form button").allInnerTexts().then((labels) => labels.map((label) => label.trim())),
        ["Clear invoice", "Clear invoice"],
      );
      assert.deepEqual(
        await group.locator("form.inv-clear-form").evaluateAll((forms) => forms.map((form) => form.getAttribute("action"))),
        ["/time/time-1/clear-invoice", "/time/time-2/clear-invoice"],
      );

      assert.equal(await view.locator('[data-invoice-period] [data-field="suffix"]').inputValue(), "12");
      assert.equal(await view.locator('[data-invoice-period] [data-field="from"]').inputValue(), "2026-12-14");
      assert.equal(await view.locator('[data-invoice-period] [data-field="to"]').inputValue(), "2026-12-18");
      assert.equal(await view.locator('[data-invoice-mark-trigger]').count(), 0, "no assignment trigger is offered");
      assert.equal(await view.locator('[data-invoice-confirm]').count(), 0, "no confirmation form is offered");
      assert.equal(
        await view.locator("form").evaluateAll((forms) => forms.filter((form) => form.getAttribute("action") === "/time/invoice-memo/mark").length),
        0,
        "the assignment form count is zero",
      );
      assert.equal(await view.locator("[data-invoice-memo-text]").count(), 0, "no unbilled memo is composed");
    });

    assert.deepEqual(
      storedTimeEntries(dir).map((entry) => entry["invoiceNumber"]),
      ["DEMO-12", "DEMO-12"],
      "both stored numbers remain DEMO-12",
    );
    assert.equal(workspaceBytes(dir), bytesBefore, "a reopened preview writes nothing");
  });

  it("D2: clears only the row's entry, reopens the remainder and keeps the editing guards", async () => {
    const { store, base, dir } = await startApp();
    await store.setTimeEntriesInvoice(["time-1", "time-2"], "DEMO-12");

    await withNavigationBrowser(true, async (view) => {
      await reopenFromTime(view, base);
      assert.equal(await updatePreview(view, base, "12", "2026-12-14", "2026-12-18"), 200);
      const group = view.locator('[data-locked-result][data-invoice="DEMO-12"]');
      await group.waitFor({ state: "visible" });

      // North planning's own clear action submits only its committed id.
      const [cleared] = await Promise.all([
        view.waitForResponse((response) =>
          response.url() === new URL("/time/time-1/clear-invoice", base).href && response.request().method() === "POST"),
        group.locator('li[data-entry="time-1"] button[type="submit"]').click(),
      ]);
      assert.equal(cleared.status(), 303, "clearing redirects");
      assert.equal(cleared.headers()["location"], "/time/invoice-memo");
      assert.equal(cleared.request().postData(), "id=time-1", "the clear form submits only its own id");
      await view.waitForURL((url) => url.pathname === "/time/invoice-memo");

      // Returning through /time and the same period form reopens the remainder.
      await reopenFromTime(view, base);
      assert.equal(await updatePreview(view, base, "12", "2026-12-14", "2026-12-18"), 200, "the partial reopen answers 200");
      const remaining = view.locator('[data-locked-result][data-invoice="DEMO-12"]');
      await remaining.waitFor({ state: "visible" });
      assert.equal(
        (await remaining.locator("[data-locked-summary]").innerText()).replace(/\s+/gu, " ").trim(),
        "1 entry locked · 1 h · $100",
      );
      assert.deepEqual(await remaining.locator("[data-entry-description]").allInnerTexts(), ["South build"]);
      assert.equal(await view.locator('[data-invoice-confirm]').count(), 0, "zero assignment forms remain");
      assert.equal(
        await view.locator("form").evaluateAll((forms) => forms.filter((form) => form.getAttribute("action") === "/time/invoice-memo/mark").length),
        0,
      );

      // The unlocked entry offers its ordinary editor again.
      await view.goto(new URL("/time/time-1", base).href, { waitUntil: "load" });
      assert.equal(await view.getByRole("button", { name: "Save changes" }).isVisible(), true);
    });

    // A change to 60 minutes is accepted with the invoice number empty.
    const saved = await send(base, {
      method: "POST",
      path: "/time/time-1",
      form: { id: "time-1", minutes: "60", state: "confirmed" },
    });
    assert.equal(saved.status, 303, "saving the cleared entry redirects");
    assert.equal(saved.headers["location"], "/time");
    assert.deepEqual(storedEntry(store, "time-1"), { rate: 100, state: "confirmed", invoiceNumber: "" });
    const stored = storedTimeEntries(dir).find((entry) => entry["id"] === "time-1");
    assert.equal(stored?.["minutes"], 60, "the changed minutes are persisted");

    // The assigned entry stays locked with Clear invoice as its sole action.
    const lockedPage = await send(base, { path: "/time/time-2" });
    assert.equal(lockedPage.status, 200);
    const page = new Page(lockedPage.body);
    assert.match(visibleText(page.withAttr("data-time-error-form")[0]), /Entry locked on invoice/u);
    assert.match(visibleText(page.withAttr("data-invoice-number")[0]), /DEMO-12/u);
    assert.deepEqual(
      page.withAttr("data-form")
        .filter((element) => element.tag === "form")
        .map((element) => attrOf(element, "action") ?? ""),
      ["/time/time-2/clear-invoice"],
      "Clear invoice is the entry's sole action",
    );
    assert.equal(lockedPage.body.includes("Save changes"), false, "no editable action is offered");
    assert.deepEqual(storedEntry(store, "time-2"), { rate: 100, state: "confirmed", invoiceNumber: "DEMO-12" });
    const south = storedTimeEntries(dir).find((entry) => entry["id"] === "time-2");
    assert.equal(south?.["minutes"], 60, "the locked entry retains its minutes");
  });

  it("D3: reopens a spaced suffix over an out-of-period group and refuses a distinct leading-zero number", async () => {
    const { store, base, dir } = await startApp();
    await store.setTimeEntriesInvoice(["time-2"], "DEMO-12");
    await store.createTimeEntry({ engagementId: "engagement-1", date: "2026-12-18", minutes: 30, kind: "prep", description: "North work", state: "confirmed", rate: null });
    const bytesBefore = workspaceBytes(dir);

    const spaced = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: " 12 ", from: "2026-12-18", to: "2026-12-18" },
    });
    assert.equal(spaced.status, 200, "the assigned number reopens even though its entry lies outside the period");
    const spacedForm = scopedForm(spaced.body, "data-invoice-period");
    assert.equal(spacedForm.value("suffix"), " 12 ", "the original spaced suffix is restored");
    assert.equal(spacedForm.value("from"), "2026-12-18");
    assert.equal(spacedForm.value("to"), "2026-12-18");
    const spacedPage = new Page(spaced.body);
    const group = lockedGroup(spaced.body, "DEMO-12");
    assert.equal(
      visibleText(spacedPage.within(group, "data-locked-summary")[0]).replace(/\s+/gu, " ").trim(),
      "1 entry locked · 1 h · $100",
    );
    assert.deepEqual(spacedPage.within(group, "data-entry-description").map((element) => visibleText(element)), ["South build"]);
    assert.equal(spacedPage.withAttr("data-locked-open").length, 1, "the reopened group is marked for automatic opening");
    assert.equal(markForms(spaced.body).length, 0, "no assignment form is composed for the locked reopen");

    // DEMO-0012 is distinct from DEMO-12 and reaches the ordinary unpriced correction.
    const zeroed = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "0012", from: "2026-12-18", to: "2026-12-18" },
    });
    assert.equal(zeroed.status, 400, "an unassigned leading-zero number falls through to the unbilled selector");
    assert.match(pageAlert(zeroed.body), /Time entries without a rate cannot be invoiced: time-3/u);
    assert.equal(scopedForm(zeroed.body, "data-invoice-period").value("suffix"), "0012");
    assert.equal(new Page(zeroed.body).withAttr("data-locked-result").length, 0);

    assert.equal(workspaceBytes(dir), bytesBefore, "read-only submissions write nothing");
    assert.deepEqual(
      storedTimeEntries(dir).map((entry) => entry["invoiceNumber"]),
      ["", "DEMO-12", ""],
      "both records retain their original invoice numbers",
    );
  });

  it("refuses a reversed period even when the submitted number is visibly assigned", async () => {
    const { store, base } = await startLockedApp();
    const refused = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-18", to: "2026-12-14" },
    });
    assert.equal(refused.status, 400);
    assert.match(pageAlert(refused.body), /from must not be after to/u);
    assert.equal(scopedForm(refused.body, "data-invoice-period").value("suffix"), "12");
    assert.equal(scopedForm(refused.body, "data-invoice-period").value("from"), "2026-12-18");
    assert.equal(new Page(refused.body).withAttr("data-locked-result").length, 0);
    assert.equal(storedEntry(store, "time-1").invoiceNumber, "DEMO-12");
  });

  it("falls through to the ordinary preview when the number is only hidden, and after the final clear", async () => {
    const { store, base } = await startApp();
    await store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
    await store.setArchived("client", "client-1", true);
    const hidden = await send(base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(hidden.status, 200, "a hidden-only assignment falls through to the unbilled preview");
    assert.equal(new Page(hidden.body).withAttr("data-locked-result").length, 0);
    assert.equal(new Page(hidden.body).withAttr("data-invoice-review").length, 1, "the ordinary reviewed preview is composed");
    assert.equal(new Page(hidden.body).withAttr("data-invoice-mark-trigger").length, 1);

    // A separate workspace whose one assignment has been cleared returns to a fresh preview.
    const fresh = await startApp();
    await fresh.store.setTimeEntriesInvoice(["time-1"], "DEMO-12");
    await fresh.store.clearTimeEntryInvoice("time-1");
    const cleared = await send(fresh.base, {
      method: "POST",
      path: "/time/invoice-memo/preview",
      form: { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
    });
    assert.equal(cleared.status, 200, "after the final clear the number is freshly assignable");
    assert.equal(new Page(cleared.body).withAttr("data-locked-result").length, 0);
    assert.equal(new Page(cleared.body).withAttr("data-invoice-review").length, 1);
    assert.equal(new Page(cleared.body).withAttr("data-invoice-mark-trigger").length, 1);
  });
});
