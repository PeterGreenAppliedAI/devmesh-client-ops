/**
 * The shared presentation values as Due actually renders them: a real `/due`
 * response at a fixed local clock of 2028-02-28, whose one in-progress task is
 * due on the leap day. The test reads the row a consultant reads: the status is
 * a visible "In progress" badge on the info pair, the date is a semantic
 * `time` in readable text, and the introduction and both range captions carry
 * the same readable days.
 *
 * The test is deliberately independent of `src/ui-values.ts`: it asserts the
 * rendered page, so it fails on the old Due page that printed the stored status
 * text without a badge.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { appRoutes, startServer } from "../src/server.ts";
import { registerRoutes } from "../src/index.ts";
import { escapeHtml } from "../src/html.ts";
import { UI_STYLE } from "../src/ui-style.ts";
import { openStore, type Store } from "../src/store.ts";
import { readDue, type CollectionRow, type DueRowLayout } from "./collection-page.ts";
import { attrOf, Page, visibleText } from "./page-reader.ts";
import { browserStyles, type BrowserFixture, type BrowserPage } from "./browser-styles.ts";

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture: BrowserFixture = browserStyles();

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ui-values-page-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

/** One GET over loopback HTTP with the canonical Host header. */
function send(base: string, path: string): Promise<Reply> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "GET", path, headers: { host: url.host }, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The document's decoded text of a fragment, tags stripped and unescaped. */
function textOf(fragment: string): string {
  return unescapeHtml(fragment.replace(/<[^>]*>/g, ""));
}

/** The one task row that carries the given task path, read from its Due group. */
function rowOf(body: string, href: string): CollectionRow {
  const id = href.replace(/^\/tasks\//, "");
  const row = readDue(body).row(id);
  assert.ok(row !== undefined, `the page draws the ${href} row`);
  assert.equal(row.href, href, `the ${href} row links its own task`);
  return row;
}

/**
 * One labelled field's value markup inside a row, so a badge's own markup stays
 * inside the value it belongs to: the row's own marked value element.
 */
function fieldMarkupOf(row: CollectionRow, label: string): string {
  const field = row.field(label);
  assert.ok(field !== undefined, `the row has the ${label} field`);
  const page = new Page(row.outer);
  const element = page
    .withAttr("data-field-value")
    .find((one) => attrOf(one, "data-field-value") === label);
  assert.ok(element !== undefined, `the ${label} field has a value`);
  return element.outer;
}

/** The visible labels a rendered filter select offers, in order. */
function optionLabels(document: string, name: string): string[] {
  const select = readDue(document).filters.find((entry) => entry.name === name);
  assert.ok(select !== undefined, `the page renders the ${name} select`);
  return select.options.map((option) => option.label);
}

/** The one rule body of a selector in the shared stylesheet. */
function ruleOf(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\{([^}]*)\\}`).exec(UI_STYLE);
  assert.ok(match !== null, `the stylesheet provides ${selector}`);
  return match[1];
}

/** One declaration of a rule body, as written. */
function declarationOf(rule: string, property: string): string {
  const match = new RegExp(`(?:^|;)${property}:([^;}]*)(?:;|$)`).exec(rule);
  assert.ok(match !== null, `the rule declares ${property}`);
  return match[1];
}

const TODAY = "2028-02-28";
const OWNER = "on_hold <A>";
const LEAP_DAY = "2028-02-29";

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start the registered routes with the fixed local clock the issue names. */
async function running(): Promise<Running> {
  const store = await openStore(tempDir());
  const server = await startServer({
    store,
    port: 0,
    routes: { ...registerRoutes(store), ...appRoutes(store, { now: () => new Date(2028, 1, 28, 12, 0, 0) }) },
  });
  return {
    origin: server.origin,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

/** Seed the one in-progress task due on the leap day, plus an overdue one. */
async function seed(store: Store): Promise<void> {
  const client = await store.createClient({ name: "Acme & Co" });
  const engagement = await store.createEngagement({ clientId: client.id, name: "Delivery" });
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Leap day task",
    dueDate: LEAP_DAY,
    owner: OWNER,
    status: "in_progress",
    priority: "high",
  });
  await store.createTask({
    clientId: client.id,
    engagementId: engagement.id,
    title: "Late task",
    dueDate: "2028-02-27",
    owner: "Sam",
    status: "waiting",
    priority: "normal",
  });
}

describe("ui-values: Due renders the shared vocabulary", () => {
  it("shows the status as a visible info badge and every date readably", async () => {
    const app = await running();
    try {
      await seed(app.store);
      const due = await send(app.origin, "/due");
      assert.equal(due.status, 200, due.body);

      const row = rowOf(due.body, "/tasks/task-1");
      const status = row.field("Status")!;
      assert.equal(status.text, "In progress", "the badge reads as the human wording");
      const statusValue = row.valueElement("Status")!;
      const badge = row.page.descendants(statusValue).find((element) => attrOf(element, "class").split(/\s+/).includes("badge"))!;
      assert.ok(badge !== undefined, "the status is a visible badge");
      assert.equal(visibleText(badge), "In progress", "the badge's own word is the one a person reads");
      assert.equal(attrOf(badge, "data-tone"), "info", "the in-progress badge carries the info tone");
      const priority = row.field("Priority")!;
      assert.equal(priority.text, "High", "the priority reads as its own word");
      assert.equal(priority.glyph, "high", "the stored high priority draws the high chevrons");
      const priorityValue = row.valueElement("Priority")!;
      assert.ok(
        !row.page.descendants(priorityValue).some((element) => attrOf(element, "class").split(/\s+/).includes("badge")),
        "the priority is not a badge",
      );
      assert.equal(row.datetime, LEAP_DAY, "the row's own day is readable and stored");
      assert.equal(row.date, "Tue 29 Feb 2028", "the row shows the shared readable text");
      // Both the leap-day row and the overdue row are measured together on the
      // one served response at 1366 px light, and each reading is reused.
      const late = rowOf(due.body, "/tasks/task-2");
      const measured: Record<string, DueRowLayout> = {};
      await browserFixture.withPage(
        { html: due.body },
        { width: 1366, theme: "light" },
        async (view: BrowserPage) => {
          measured["task-1"] = await row.dueLayout(view, { width: 1366, theme: "light" });
          measured["task-2"] = await late.dueLayout(view, { width: 1366, theme: "light" });
        },
      );
      const layout = measured["task-1"]!;
      assert.equal(layout.day?.day, LEAP_DAY, "the Due value's own semantic day is the stored leap day");
      assert.equal(layout.day?.label, "Tue 29 Feb 2028", "the Due value shows that day readably");
      assert.equal(layout.calendar, "calendar", "the Due value draws its calendar beside the day");
      assert.ok(layout.calendarSeparated, "the calendar is held apart from the day it stands beside");
      assert.ok(layout.calendarGap > 0, "the visible calendar-to-date separation is a real distance");
      assert.deepEqual(layout.day, { label: "Tue 29 Feb 2028", day: LEAP_DAY },
        "the written date and the semantic day sit inside the leap task's own Due value");
      assert.equal(textOf(fieldMarkupOf(row, "Owner")), OWNER, "the owner reads literally");
      assert.ok(due.body.includes("on_hold &lt;A&gt;"), "the owner's angle brackets are escaped");
      assert.ok(!due.body.includes("on_hold <A>"), "the owner never reaches the document unescaped");
      assert.deepEqual(optionLabels(due.body, "owner"), ["All owners", "Sam", OWNER], "owners stay free text");

      // The overdue group's row shows its own badge on the warning pair.
      const lateStatus = late.field("Status")!;
      assert.equal(lateStatus.text, "Waiting");
      const lateBadge = late.page
        .descendants(late.valueElement("Status")!)
        .find((element) => attrOf(element, "class").split(/\s+/).includes("badge"))!;
      assert.equal(visibleText(lateBadge), "Waiting", "the waiting status reads as its own word");
      assert.equal(attrOf(lateBadge, "data-tone"), "warning", "the waiting status is a warning badge");
      assert.equal(measured["task-2"]!.day?.day, "2028-02-27", "the overdue row stores its own day");
      assert.ok(measured["task-2"]!.calendarSeparated, "the overdue row keeps its calendar apart from its day");

      // The introduction and both captions carry the same readable days.
      const page = readDue(due.body);
      assert.equal(page.day, TODAY, "the introduction states the injected local day");
      assert.equal(page.introduction, "Tasks needing attention as of Mon 28 Feb 2028.");
      const overdue = page.group("Overdue")!;
      assert.equal(overdue.range, "Before 28 Feb 2028");
      assert.deepEqual(overdue.days, [TODAY], "the caption stores the one day it reads");
      const week = page.group("Due soon")!;
      assert.equal(week.range, "28 Feb 2028 \u2013 6 Mar 2028", "the rolling window spells one written range");
      assert.deepEqual(week.days, [TODAY, "2028-03-06"],
        "the caption stores its window's first and last days, in the order it reads them");
      // A Due field is resolved through its own visible label, so asking for a
      // label the row does not show finds nothing rather than a near match.
      assert.equal(row.field("Due date"), undefined, "the Due row shows no Due date field");
      assert.equal(row.field("Due")!.text, "Tue 29 Feb 2028", "the Due field reads the day beside its own label");
      assert.equal(row.field("Due")!.glyph, "calendar", "the Due value draws its calendar beside the words");
      assert.equal(layout.day?.label, "Tue 29 Feb 2028", "the Due field's value is that same labelled day");
    } finally {
      await app.close();
    }
  });

  it("selects each semantic badge's existing token pair, and the neutral pair for an unknown status", () => {
    const pairs: Array<[string, string, string]> = [
      [".badge-info", "--info-text", "--info-bg"],
      [".badge-success", "--success-text", "--success-bg"],
      [".badge-warning", "--warning-text", "--warning-bg"],
      [".badge-danger", "--danger-text", "--danger-bg"],
    ];
    for (const [selector, foreground, background] of pairs) {
      const rule = ruleOf(selector);
      assert.equal(declarationOf(rule, "color"), `var(${foreground})`, `${selector} foreground`);
      assert.equal(declarationOf(rule, "background"), `var(${background})`, `${selector} background`);
    }
    // The base badge is the info pair, so it is the info default.
    const base = ruleOf(".badge");
    assert.equal(declarationOf(base, "color"), "var(--info-text)");
    assert.equal(declarationOf(base, "background"), "var(--info-bg)");
    // The neutral tone re-points the base pair at the muted surface, body text
    // and the ordinary border, which is what an unknown status selects.
    const neutral = ruleOf('.badge[data-tone="neutral"]');
    assert.equal(declarationOf(neutral, "color"), "var(--text)", "neutral foreground");
    assert.equal(declarationOf(neutral, "background"), "var(--surface-muted)", "neutral background");
    assert.equal(declarationOf(neutral, "border-color"), "var(--border)", "neutral border");
    for (const selector of [".badge-info", ".badge-success", ".badge-warning", ".badge-danger"]) {
      assert.ok(UI_STYLE.includes(`${selector}{`), `the stylesheet provides ${selector}`);
    }
  });
});
