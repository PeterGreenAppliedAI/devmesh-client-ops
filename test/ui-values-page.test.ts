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

/** The one task row that links the given task path. */
function rowOf(body: string, href: string): string {
  const at = body.indexOf(`href="${href}"`);
  assert.ok(at >= 0, `the page links ${href}`);
  const start = body.lastIndexOf('<li class="due-row">', at);
  const end = body.indexOf("</li>", at);
  assert.ok(start >= 0 && end >= 0, `the ${href} row is complete`);
  return body.slice(start, end);
}

/**
 * One labelled field's value markup inside a row, up to the field's closing
 * `div`, so a badge's own closing `span` stays inside the value it belongs to.
 */
function fieldMarkupOf(row: string, label: string): string {
  const at = row.indexOf(`<span class="field-label">${escapeHtml(label)}</span>`);
  assert.ok(at >= 0, `the row has the ${label} field`);
  const value = /<span class="field-value">([\s\S]*?)<\/div>/.exec(row.slice(at));
  assert.ok(value !== null, `the ${label} field has a value`);
  return value[1];
}

/** The visible labels a rendered filter select offers, in order. */
function optionLabels(document: string, name: string): string[] {
  const select = new RegExp(`<select[^>]*name="${name}"[^>]*>([\\s\\S]*?)</select>`).exec(document);
  assert.ok(select !== null, `the page renders the ${name} select`);
  return [...select[1].matchAll(/<option value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/g)].map((match) =>
    unescapeHtml(match[2]),
  );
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
      const status = fieldMarkupOf(row, "Status");
      assert.ok(
        status.includes('<span class="badge badge-info" data-tone="info">In progress</span>'),
        "the status is a visible info badge",
      );
      assert.equal(textOf(status), "In progress", "the badge reads as the human wording");
      const priority = fieldMarkupOf(row, "Priority");
      assert.equal(textOf(priority), "High", "the priority is plain text");
      assert.ok(!priority.includes("badge"), "the priority is not a badge");
      assert.ok(row.includes(`<time datetime="${LEAP_DAY}">Tue 29 Feb 2028</time>`), "the row's day is readable");
      assert.equal(textOf(fieldMarkupOf(row, "Owner")), OWNER, "the owner reads literally");
      assert.ok(due.body.includes("on_hold &lt;A&gt;"), "the owner's angle brackets are escaped");
      assert.ok(!due.body.includes("on_hold <A>"), "the owner never reaches the document unescaped");
      assert.deepEqual(optionLabels(due.body, "owner"), ["All owners", "Sam", OWNER], "owners stay free text");

      // The overdue group's row shows its own badge on the warning pair.
      const late = rowOf(due.body, "/tasks/task-2");
      assert.ok(
        fieldMarkupOf(late, "Status").includes(
          '<span class="badge badge-warning" data-tone="warning">Waiting</span>',
        ),
        "the waiting status is a warning badge",
      );

      // The introduction and both captions carry the same readable days.
      assert.match(
        due.body,
        new RegExp(`<p>Tasks needing attention as of <time datetime="${TODAY}">Mon 28 Feb 2028</time>\\.</p>`),
      );
      assert.match(due.body, new RegExp(`<p class="range">Before <time datetime="${TODAY}">Mon 28 Feb 2028</time></p>`));
      assert.match(
        due.body,
        new RegExp(
          `<p class="range"><time datetime="${TODAY}">Mon 28 Feb 2028</time> to <time datetime="2028-03-06">Mon 6 Mar 2028</time></p>`,
        ),
      );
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
