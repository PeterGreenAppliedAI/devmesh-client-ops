/**
 * Registered-server tests for the two optional hourly-rate limits in Time
 * settings: the dialog's fresh controls, the persisted amounts after a store
 * restart, the correction page's refusals and associations, clearing a side,
 * equal endpoints, zero and the shared rate enforcement on later client writes.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer, type Routes, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { FormPage, readForm } from "./form-page.ts";
import { Page, attrOf, visibleText, type PageElement } from "./page-reader.ts";
import type { FieldError } from "../src/html.ts";

const roots: string[] = [];
const opened: Store[] = [];
const servers: StartedServer[] = [];
after(async () => {
  for (const server of servers) await server.close();
  for (const store of opened) await store.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "time-limit-pages-"));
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

interface App {
  readonly store: Store;
  readonly base: string;
  readonly dir: string;
  readonly close: () => Promise<void>;
}

/** One store and one registered server over the same temporary directory. */
async function openApp(dir: string): Promise<App> {
  const store = await openStore(dir);
  opened.push(store);
  const routes: Routes = registerRoutes(store);
  const server = await startServer({ store, port: 0, routes });
  servers.push(server);
  return {
    store,
    base: server.origin,
    dir,
    close: async () => {
      await server.close();
      await store.close();
    },
  };
}

/** The settings dialog and form the Time page serves, when it serves one. */
function settingsForm(html: string): FormPage {
  const page = new Page(html);
  const dialogs = page.withAttr("data-settings-dialog");
  assert.equal(dialogs.length, 1, "the Time page serves exactly one settings dialog");
  const forms = page.descendants(dialogs[0]).filter((element) => element.tag === "form");
  assert.equal(forms.length, 1, "the settings dialog serves exactly one form");
  return readForm(forms[0]!.outer);
}

/** The one settings correction form a refused settings save serves. */
function correctionForm(html: string): FormPage {
  const page = new Page(html);
  const matches = page
    .withAttr("data-time-editor")
    .filter((element) => element.tag === "form" && attrOf(element, "data-mode") === "settings");
  assert.equal(matches.length, 1, "the refusal serves one settings correction form");
  return readForm(matches[0]!.outer);
}

/** The private corrected-field renderer, reached without widening production exports. */
type CorrectedField = (
  prefix: string,
  name: string,
  label: string,
  control: string,
  errors: readonly FieldError[],
  wide?: boolean,
  describedBy?: string,
) => string;

/**
 * Load the checkout's own Time page module with one extra test-only export of
 * its private corrected-field renderer. The module is assembled in memory from
 * the tracked source, its relative imports are rewritten to the tracked files
 * and a data: URL serves it, so the production module keeps its exports private
 * and no file is written.
 */
async function correctedFieldRenderer(): Promise<CorrectedField> {
  const file = fileURLToPath(new URL("../src/time-pages.ts", import.meta.url));
  const source = `${readFileSync(file, "utf8")}\nexport { correctedField as __testCorrectedField };\n`;
  const script = stripTypeScriptTypes(source, { mode: "strip" }).replace(
    /from\s+"(\.\/[^"]+)"/g,
    (_match: string, relative: string) => `from "${new URL(relative, pathToFileURL(file)).href}"`,
  );
  const inMemory = `data:text/javascript;base64,${Buffer.from(script, "utf8").toString("base64")}`;
  const loaded = (await import(inMemory)) as { readonly __testCorrectedField: CorrectedField };
  return loaded.__testCorrectedField;
}

/** The alert the refused settings save shows, as a person reads it. */
function alertText(html: string): string {
  const page = new Page(html);
  const alerts = page.elements.filter((element) => attrOf(element, "role") === "alert");
  assert.equal(alerts.length, 1, "the refusal shows one summary alert");
  return visibleText(alerts[0]);
}

describe("hourly-rate limits in Time settings", () => {
  it("D1: fresh settings show empty optional bounds, save 50 and 150, reopen as two-decimal amounts and refuse a client rate below them", async () => {
    const dir = tempDir();
    const first = await openApp(dir);
    await first.store.createClient({ name: "Northwind Advisory" });
    const time = await send(first.base, { path: "/time" });
    assert.equal(time.status, 200, "the Time page answers 200");
    const fresh = settingsForm(time.body);
    assert.equal(fresh.action, "/time/settings");
    assert.equal(fresh.value("lowest_hourly_rate"), "", "a fresh workspace shows an empty lowest bound");
    assert.equal(fresh.value("highest_hourly_rate"), "", "a fresh workspace shows an empty highest bound");
    assert.equal(fresh.value("invoice_prefix"), "");
    const labels = fresh.controls.filter((control) => !control.hidden).map((control) => control.label);
    assert.ok(
      labels.indexOf("Lowest hourly rate") > labels.indexOf("Invoice prefix") &&
        labels.indexOf("Highest hourly rate") > labels.indexOf("Lowest hourly rate"),
      "the two rate bounds sit after Invoice prefix in lowest-then-highest order",
    );
    const lowest = fresh.visible("lowest_hourly_rate");
    const highest = fresh.visible("highest_hourly_rate");
    assert.equal(lowest?.required, false, "the lowest bound is optional");
    assert.equal(highest?.required, false, "the highest bound is optional");
    assert.equal(lowest?.type, "text", "the lowest bound is a text control");
    assert.equal(highest?.type, "text", "the highest bound is a text control");
    assert.ok((lowest?.element.outer ?? "").includes('inputmode="decimal"'), "the lowest control carries a decimal keypad");
    assert.ok((highest?.element.outer ?? "").includes('inputmode="decimal"'), "the highest control carries a decimal keypad");

    const saved = await send(first.base, {
      method: "POST",
      path: "/time/settings",
      form: {
        weekly_target_hours: "25",
        idle_prompt_minutes: "90",
        invoice_prefix: "",
        lowest_hourly_rate: "50",
        highest_hourly_rate: "150",
      },
    });
    assert.equal(saved.status, 303, "saving the pair redirects");
    assert.equal(saved.headers.location, "/time", "the redirect returns to the Time page");
    await first.close();

    const second = await openApp(dir);
    const reopened = settingsForm((await send(second.base, { path: "/time" })).body);
    assert.equal(reopened.value("lowest_hourly_rate"), "50.00", "a stored bound reopens at two decimals");
    assert.equal(reopened.value("highest_hourly_rate"), "150.00");
    assert.equal(reopened.value("invoice_prefix"), "");
    assert.equal(reopened.value("weekly_target_hours"), "25");
    assert.equal(reopened.value("idle_prompt_minutes"), "90");

    const below = await send(second.base, {
      method: "POST",
      path: "/clients/new",
      form: { name: "Low Rate Probe", hourlyRate: "49.99" },
    });
    assert.equal(below.status, 400, "a client rate below the saved lowest bound is refused");
    assert.match(alertText(below.body), /\$50\.00 to \$150\.00/, "the refusal names the configured range");
    assert.equal(second.store.snapshot().clients.length, 1, "the refused client is not created");
    await second.close();
  });
});

describe("hourly-rate limits correction", () => {
  it("D2: refuses a reversed pair and an excessive bound, associates the supplied control, keeps submitted values and leaves the stored settings and records unchanged", async () => {
    const dir = tempDir();
    const app = await openApp(dir);
    await app.store.createClient({ name: "Northwind Advisory" });
    await app.store.createEngagement({
      clientId: "client-1",
      name: "Spring Planning Review",
      hourlyRate: 100,
    });
    await app.store.updateTimeSettings({
      weekly_target_hours: 30,
      idle_prompt_minutes: 45,
      invoice_prefix: "DEMO",
      lowest_hourly_rate: 50,
      highest_hourly_rate: 150,
    });
    const before = JSON.stringify(app.store.snapshot());

    const reversed = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: {
        weekly_target_hours: "25",
        idle_prompt_minutes: "90",
        invoice_prefix: "NEW",
        lowest_hourly_rate: "160.00",
        highest_hourly_rate: "150",
      },
    });
    assert.equal(reversed.status, 400, "a reversed pair is refused");
    const correction = correctionForm(reversed.body);
    assert.equal(correction.action, "/time/settings");
    assert.equal(correction.submitLabel, "Save settings");
    assert.match(alertText(reversed.body), /Lowest hourly rate cannot exceed Highest hourly rate\./);
    assert.equal(correction.value("lowest_hourly_rate"), "160.00", "the correction keeps the submitted lowest text");
    assert.equal(correction.value("highest_hourly_rate"), "150", "the correction keeps the submitted highest text");
    assert.equal(correction.value("invoice_prefix"), "NEW", "the correction keeps the submitted prefix");
    assert.equal(correction.value("weekly_target_hours"), "25", "the correction keeps the submitted weekly target");
    assert.equal(correction.value("idle_prompt_minutes"), "90", "the correction keeps the submitted idle interval");
    const lowest = correction.visible("lowest_hourly_rate");
    assert.equal(lowest?.invalid, true, "the lowest control is marked invalid");
    assert.match((lowest?.inlineErrors ?? []).join(" "), /Lowest hourly rate cannot exceed Highest hourly rate\./);
    assert.equal(correction.visible("highest_hourly_rate")?.invalid, false, "the highest control stays valid");
    assert.equal(JSON.stringify(app.store.snapshot()), before, "a refused save changes nothing");

    const excessive = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { ...correction.values, lowest_hourly_rate: "50", highest_hourly_rate: "10000.01" },
    });
    assert.equal(excessive.status, 400, "an excessive bound is refused");
    const excessiveForm = correctionForm(excessive.body);
    assert.match(alertText(excessive.body), /\$0\.00 to \$10,000\.00/);
    assert.equal(excessiveForm.value("highest_hourly_rate"), "10000.01", "the excessive text is kept");
    assert.equal(excessiveForm.visible("highest_hourly_rate")?.invalid, true, "the highest control is marked invalid");
    assert.match(
      (excessiveForm.visible("highest_hourly_rate")?.inlineErrors ?? []).join(" "),
      /\$0\.00 to \$10,000\.00/,
    );
    assert.equal(JSON.stringify(app.store.snapshot()), before, "the excessive refusal changes nothing");

    const oneSided = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { highest_hourly_rate: "40" },
    });
    assert.equal(oneSided.status, 400, "a one-sided conflict against the stored lowest is refused");
    const oneSidedForm = correctionForm(oneSided.body);
    assert.match(alertText(oneSided.body), /Lowest hourly rate cannot exceed Highest hourly rate\./);
    assert.equal(oneSidedForm.value("highest_hourly_rate"), "40");
    assert.equal(oneSidedForm.visible("highest_hourly_rate")?.invalid, true, "the supplied side takes the refusal");
    assert.equal(oneSidedForm.value("lowest_hourly_rate"), "50.00", "the omitted side keeps its stored amount");
    assert.equal(oneSidedForm.visible("lowest_hourly_rate")?.invalid, false, "the stored side is not marked invalid");
    assert.equal(JSON.stringify(app.store.snapshot()), before, "the one-sided refusal changes nothing");

    const malformed = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { lowest_hourly_rate: "12.345" },
    });
    assert.equal(malformed.status, 400, "fractional cents are refused");
    const malformedForm = correctionForm(malformed.body);
    assert.match(alertText(malformed.body), /\$0\.00 to \$10,000\.00/);
    assert.equal(malformedForm.value("lowest_hourly_rate"), "12.345", "the malformed text survives correction");
    assert.equal(malformedForm.visible("lowest_hourly_rate")?.invalid, true);
    assert.equal(JSON.stringify(app.store.snapshot()), before, "the malformed refusal changes nothing");

    const cleared = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { lowest_hourly_rate: "", weekly_target_hours: "30", idle_prompt_minutes: "45" },
    });
    assert.equal(cleared.status, 303, "clearing one side succeeds");
    assert.equal(cleared.headers.location, "/time");
    const afterClear = app.store.snapshot().settings!;
    assert.equal(afterClear.lowest_hourly_rate, undefined, "the cleared side removes its bound");
    assert.equal(afterClear.highest_hourly_rate, 150, "the other bound stays");
    assert.equal(afterClear.invoice_prefix, "DEMO", "the stored prefix stays DEMO");

    // After every refusal the stored settings still reopen as 50, 150 and DEMO.
    const afterRefusals = settingsForm((await send(app.base, { path: "/time" })).body);
    assert.equal(afterRefusals.value("lowest_hourly_rate"), "", "the cleared lowest reopens empty");
    assert.equal(afterRefusals.value("highest_hourly_rate"), "150.00");
    assert.equal(afterRefusals.value("invoice_prefix"), "DEMO", "the stored prefix is still DEMO");

    // A successful retry from the correction form's own values redirects and
    // persists what that form carried.
    const retried = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { ...excessiveForm.values, lowest_hourly_rate: "50", highest_hourly_rate: "150" },
    });
    assert.equal(retried.status, 303, "the corrected retry succeeds");
    assert.equal(retried.headers.location, "/time");
    const reopened = settingsForm((await send(app.base, { path: "/time" })).body);
    assert.equal(reopened.value("lowest_hourly_rate"), "50.00", "the saved lowest reopens at two decimals");
    assert.equal(reopened.value("highest_hourly_rate"), "150.00");
    assert.equal(reopened.value("invoice_prefix"), "NEW", "the retry saved the correction's prefix");
    await app.close();
  });

  it("D3: escapes the lowest-rate description's two references in order on a real correction, resolving to the shared help and the field's error, while the highest rate keeps the help alone", async () => {
    const dir = tempDir();
    const app = await openApp(dir);
    try {
      const refused = await send(app.base, {
        method: "POST",
        path: "/time/settings",
        form: {
          weekly_target_hours: "25",
          idle_prompt_minutes: "90",
          invoice_prefix: "NEW",
          lowest_hourly_rate: "160.00",
          highest_hourly_rate: "150",
        },
      });
      assert.equal(refused.status, 400, "a reversed pair is refused");
      const correction = correctionForm(refused.body);
      assert.equal(correction.value("lowest_hourly_rate"), "160.00", "the correction keeps the submitted lowest text");
      assert.equal(correction.value("highest_hourly_rate"), "150", "the correction keeps the submitted highest text");
      const lowest = correction.visible("lowest_hourly_rate");
      assert.equal(lowest?.invalid, true, "the lowest control is marked invalid");
      assert.deepEqual(
        lowest?.describedBy,
        ["time-error--time-settings-rate-help", "time-error--time-settings-lowest_hourly_rate-error"],
        "the lowest description names the shared help first and the field error second",
      );
      const help = correction.page.byId("time-error--time-settings-rate-help");
      const error = correction.page.byId("time-error--time-settings-lowest_hourly_rate-error");
      assert.equal(
        help !== undefined && help.attrs.some((entry) => entry.name === "data-rate-bounds-help"),
        true,
        "the first reference resolves to the shared hourly-rate help",
      );
      assert.ok(visibleText(help).includes("$10,000.00"), "the shared help names the absolute maximum");
      assert.equal(attrOf(error, "data-field-error"), "lowest_hourly_rate", "the second reference resolves to the field's own error element");
      assert.equal(visibleText(error), "Lowest hourly rate cannot exceed Highest hourly rate.");
      assert.equal(
        lowest?.messages[0],
        visibleText(help),
        "the control's first resolved message is the shared help",
      );
      assert.equal(
        lowest?.messages[1],
        "Lowest hourly rate cannot exceed Highest hourly rate.",
        "the control's second resolved message is its own error",
      );
      const highest = correction.visible("highest_hourly_rate");
      assert.equal(highest?.invalid, false, "the highest control stays valid");
      assert.deepEqual(
        highest?.describedBy,
        ["time-error--time-settings-rate-help"],
        "the highest control retains the shared help reference alone",
      );
      assert.equal(
        correction.page.byId(highest?.describedBy[0] ?? ""),
        help,
        "the highest reference resolves to the same shared help",
      );
    } finally {
      await app.close();
    }
  });

  it("D2 correction renderer: escapes the shared help and the field error identifier exactly once, in help-then-error order", async () => {
    const renderField = await correctedFieldRenderer();
    const prefix = `qa&<>"'`;
    const encoded = "qa&amp;&lt;&gt;&quot;&#39;";
    const rendered = renderField(
      prefix,
      "lowest_hourly_rate",
      "Lowest hourly rate",
      `<input type="text" name="lowest_hourly_rate" data-field="lowest_hourly_rate">`,
      [{ field: "lowest_hourly_rate", message: "Review the rate." }],
      false,
      `${prefix}-rate-help`,
    );
    const page = new Page(rendered);
    const controls = page.having("data-field", "lowest_hourly_rate");
    assert.equal(controls.length, 1, "the corrected control is rendered once");
    const control = controls[0]!;
    assert.ok(
      control.outer.includes(`aria-describedby="${encoded}-rate-help ${encoded}-lowest_hourly_rate-error"`),
      "the raw description escapes the shared help and the error identifier exactly once, help first",
    );
    assert.equal(
      control.attrs.filter((entry) => entry.name === "aria-describedby").length,
      1,
      "the control carries exactly one aria-describedby",
    );
    assert.equal(attrOf(control, "aria-invalid"), "true", "the invalid control is marked invalid");
    const references = attrOf(control, "aria-describedby").split(/\s+/).filter((token) => token !== "");
    assert.deepEqual(
      references,
      [`${prefix}-rate-help`, `${prefix}-lowest_hourly_rate-error`],
      "the decoded description names the shared help and then the field error",
    );
    const errors = page.having("data-field-error", "lowest_hourly_rate");
    assert.equal(errors.length, 1, "the message element is rendered once");
    assert.ok(
      errors[0]!.outer.includes(`id="${encoded}-lowest_hourly_rate-error"`),
      "the error element's id escapes the same identifier exactly once",
    );
    assert.equal(attrOf(errors[0], "id"), references[1], "the second reference resolves to the rendered error element");
    assert.equal(page.byId(references[1]!), errors[0], "the error reference resolves by id");
    assert.equal(visibleText(errors[0]), "Review the rate.", "the visible error reads as supplied");
  });
});

describe("hourly-rate limits clearing and the absolute ceiling", () => {
  it("D3: clears one side and both sides, accepts zero and equal endpoints, and enforces the absolute ceiling on client writes", async () => {
    const dir = tempDir();
    let app = await openApp(dir);
    await app.store.updateTimeSettings({
      weekly_target_hours: 25,
      idle_prompt_minutes: 90,
      invoice_prefix: "",
      lowest_hourly_rate: 50,
      highest_hourly_rate: 150,
    });
    const clearedLower = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { lowest_hourly_rate: "", highest_hourly_rate: "120" },
    });
    assert.equal(clearedLower.status, 303, "clearing the lower side succeeds");
    await app.close();
    app = await openApp(dir);
    const oneSide = settingsForm((await send(app.base, { path: "/time" })).body);
    assert.equal(oneSide.value("lowest_hourly_rate"), "", "the cleared lowest bound reopens empty");
    assert.equal(oneSide.value("highest_hourly_rate"), "120.00", "the highest bound reopens at two decimals");

    const clearedBoth = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { lowest_hourly_rate: "", highest_hourly_rate: "" },
    });
    assert.equal(clearedBoth.status, 303, "clearing both sides succeeds");
    await app.close();
    app = await openApp(dir);
    const bothEmpty = settingsForm((await send(app.base, { path: "/time" })).body);
    assert.equal(bothEmpty.value("lowest_hourly_rate"), "", "both cleared bounds reopen empty");
    assert.equal(bothEmpty.value("highest_hourly_rate"), "");

    const zero = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { lowest_hourly_rate: "0", highest_hourly_rate: "0" },
    });
    assert.equal(zero.status, 303, "a zero pair is accepted");
    assert.equal(app.store.snapshot().settings!.lowest_hourly_rate, 0, "an explicit zero is stored");
    assert.equal(app.store.snapshot().settings!.highest_hourly_rate, 0, "equal endpoints are valid");
    const zeroForm = settingsForm((await send(app.base, { path: "/time" })).body);
    assert.equal(zeroForm.value("lowest_hourly_rate"), "0.00", "a stored zero shows 0.00");
    assert.equal(zeroForm.value("highest_hourly_rate"), "0.00", "an equal stored ceiling shows 0.00");
    const paidOverZero = await send(app.base, {
      method: "POST",
      path: "/clients/new",
      form: { name: "Unpaid Probe", hourlyRate: "1" },
    });
    assert.equal(paidOverZero.status, 400, "a positive rate above a zero ceiling is refused");

    const cleared = await send(app.base, {
      method: "POST",
      path: "/time/settings",
      form: { lowest_hourly_rate: "", highest_hourly_rate: "" },
    });
    assert.equal(cleared.status, 303, "the limits clear again");
    const atCeiling = await send(app.base, {
      method: "POST",
      path: "/clients/new",
      form: { name: "Ceiling Probe", hourlyRate: "10000" },
    });
    assert.equal(atCeiling.status, 303, "a client rate at the absolute ceiling succeeds");
    const createdLocation = String(atCeiling.headers.location ?? "");
    assert.equal(createdLocation.startsWith("/clients/"), true, "the created client opens its own page");
    const overCeiling = await send(app.base, {
      method: "POST",
      path: "/clients/new",
      form: { name: "Over Ceiling Probe", hourlyRate: "10000.01" },
    });
    assert.equal(overCeiling.status, 400, "a rate above the absolute ceiling is refused");
    assert.match(
      alertText(overCeiling.body),
      /Enter an hourly rate from \$0\.00 to \$10,000\.00\./,
      "the refusal names the absolute settings range",
    );
    await app.close();
  });
});

describe("readSettingsForm hourly-rate bounds", () => {
  it("reads own supplied fields only, omits absent ones, trims for parsing, clears blanks, keeps zero and fractions, and retains the raw strings", async () => {
    const { readSettingsForm } = await import("../src/time-forms.ts");
    const { FormError } = await import("../src/html.ts");

    const parsed = readSettingsForm({
      lowest_hourly_rate: "  50.5  ",
      highest_hourly_rate: "150",
      invoice_prefix: "DEMO",
    });
    assert.deepEqual(
      parsed.edit,
      { lowest_hourly_rate: 50.5, highest_hourly_rate: 150, invoice_prefix: "DEMO" },
      "trimmed amounts become finite numbers and the prefix is kept",
    );
    assert.equal(parsed.values["lowest_hourly_rate"], "  50.5  ", "the raw submitted text is kept");
    assert.equal(parsed.values["highest_hourly_rate"], "150");
    assert.deepEqual(
      parsed.fields.map((field) => field.name),
      ["invoice_prefix", "lowest_hourly_rate", "highest_hourly_rate"],
      "the corrected form carries exactly the supplied controls in settings order",
    );

    const omitted = readSettingsForm({ invoice_prefix: "DEMO" });
    assert.deepEqual(omitted.edit, { invoice_prefix: "DEMO" });
    assert.ok(!Object.hasOwn(omitted.edit, "lowest_hourly_rate"));
    assert.ok(!Object.hasOwn(omitted.edit, "highest_hourly_rate"));
    const cleared = readSettingsForm({ lowest_hourly_rate: "", highest_hourly_rate: "  " });
    assert.deepEqual(cleared.edit, { lowest_hourly_rate: null, highest_hourly_rate: null });
    assert.equal(cleared.values["lowest_hourly_rate"], "", "a submitted blank is retained verbatim");
    assert.equal(cleared.values["highest_hourly_rate"], "  ");
    const zero = readSettingsForm({ lowest_hourly_rate: "0", highest_hourly_rate: "0.0" });
    assert.deepEqual(zero.edit, { lowest_hourly_rate: 0, highest_hourly_rate: 0 });
    const fractions = readSettingsForm({ lowest_hourly_rate: "0.01", highest_hourly_rate: "10000.00" });
    assert.deepEqual(fractions.edit, { lowest_hourly_rate: 0.01, highest_hourly_rate: 10000 });

    const inherited = Object.create({ lowest_hourly_rate: "50", highest_hourly_rate: "150" });
    inherited.invoice_prefix = "OWN";
    const own = readSettingsForm(inherited as Record<string, string>);
    assert.deepEqual(own.edit, { invoice_prefix: "OWN" }, "inherited rate fields are ignored");
    assert.ok(!Object.hasOwn(own.values, "lowest_hourly_rate"), "an inherited key is not kept as a value");

    const malformed = ["12.345", "+50", "1e3", "1,000", "1.", ".5", "-5", "abc", "0x10"];
    for (const text of malformed) {
      let caught: unknown;
      try {
        readSettingsForm({ lowest_hourly_rate: text });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof FormError, `${JSON.stringify(text)} is refused`);
      const failure = caught as InstanceType<typeof FormError>;
      assert.equal(failure.action, "/time/settings");
      assert.equal(
        failure.message,
        "Lowest hourly rate: Enter a dollar amount from $0.00 to $10,000.00 with at most two decimal places.",
        `${JSON.stringify(text)} reports the shared settings guidance`,
      );
      assert.deepEqual(
        failure.fieldErrors.map((error) => error.field),
        ["lowest_hourly_rate"],
        "the refusal is associated with the supplied lowest control",
      );
      assert.equal(failure.values["lowest_hourly_rate"], text, "the raw submitted string is retained");
    }
    let upper: unknown;
    try {
      readSettingsForm({ highest_hourly_rate: "1.234" });
    } catch (error) {
      upper = error;
    }
    assert.ok(upper instanceof FormError);
    assert.equal(
      (upper as InstanceType<typeof FormError>).message,
      "Highest hourly rate: Enter a dollar amount from $0.00 to $10,000.00 with at most two decimal places.",
      "the highest control names its own label",
    );
    let overflow: unknown;
    try {
      readSettingsForm({ highest_hourly_rate: "9".repeat(400) });
    } catch (error) {
      overflow = error;
    }
    assert.ok(overflow instanceof FormError, "a nonfinite amount is refused rather than converted to Infinity");
  });
});
