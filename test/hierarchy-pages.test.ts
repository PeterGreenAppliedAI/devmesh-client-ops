import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";
import { escapeHtml, renderForm } from "../src/html.ts";
import { enumLabel } from "../src/ui-values.ts";
import { matchHierarchyPath } from "../src/hierarchy-pages.ts";
import {
  DEFAULT_PORT,
  DATA_DIRECTORY_NAME,
  cliEnvironment,
  defaultDataDirectory,
  isEntryPoint,
  main,
  parseCliArguments,
  registerRoutes,
  startApplication,
  CliError,
  StartupError,
  health,
  type Application,
  type ApplicationDependencies,
  type CliEnvironment,
} from "../src/index.ts";
import { readForm } from "./form-page.ts";
import { ClientPage } from "./client-page.ts";
import { startServer, canonicalOrigin } from "../src/server.ts";
import { openStore, MissingRecordError, type Store } from "../src/store.ts";
import { readCollection } from "./collection-page.ts";
import { readShell } from "./shell-page.ts";
import { readRecord } from "./record-page.ts";
import { Page, attrOf, visibleText } from "./page-reader.ts";
import {
  browserStyles,
  liveActionTreatment,
  observePair,
  presentationsDistinct,
  recognisableAction,
  visitedPresentation,
} from "./browser-styles.ts";

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers
// ---------------------------------------------------------------------------

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture = browserStyles();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hierarchy-"));
  roots.push(dir);
  return dir;
}

/** True when `candidate` is, or sits inside, `root`; portable path handling. */
function isInside(candidate: string, root: string): boolean {
  const rel = relative(portablePath(root), portablePath(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve a path to an absolute one; on Windows, lower its case the way that
 * filesystem compares names, so paths that differ only in case compare equal.
 */
function portablePath(value: string): string {
  const absolute = resolve(value);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

interface Running {
  readonly origin: string;
  readonly port: number;
  readonly store: Store;
  close(): Promise<void>;
}

/**
 * Start a server over a real on-disk store with the application's routes,
 * always on an ephemeral port so tests never clash with a fixed port.
 */
async function running(): Promise<Running> {
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    port: server.port,
    store,
    async close() {
      await server.close();
      await store.close();
    },
  };
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

interface RequestOptions {
  readonly method?: string;
  readonly path?: string;
  readonly origin?: string;
  readonly host?: string;
  readonly form?: Record<string, string>;
}

function formBody(form: Record<string, string>): string {
  return new URLSearchParams(form).toString();
}

/** Send a request to the running server over loopback HTTP. */
function send(base: string, options: RequestOptions = {}): Promise<Reply> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : formBody(options.form);
  // The canonical Host authority is set explicitly from the URL, so the same
  // request is sent on every platform; Node's own default Host header differs
  // between platforms and would otherwise fail the server's Host check.
  const headers: Record<string, string | number> = {
    host: options.host ?? url.host,
    "content-length": Buffer.byteLength(body),
  };
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    // A same-origin Origin header is required for POST; it defaults to the
    // canonical origin unless a test overrides it.
    headers.origin = options.origin ?? base;
  } else if (options.origin !== undefined) {
    headers.origin = options.origin;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        method,
        path: options.path ?? "/",
        headers,
        agent: false,
      },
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

/** The origin of a started server, as a plain string. */
function serverOrigin(app: { readonly origin: string }): string {
  return app.origin;
}

/** Post a url-encoded form to the running server and report its answer. */
function post(origin: string, path: string, form: Readonly<Record<string, string>>): Promise<Reply> {
  return send(origin, { method: "POST", path, form });
}

/** Follow one redirect from the reply, returning the target's path. */
function redirectTarget(reply: Reply): string {
  assert.equal(reply.status, 303);
  const location = String(reply.headers.location ?? "");
  assert.ok(location.startsWith("/"), `redirect location must be internal, got ${location}`);
  return location;
}

/** True when a page body contains the escaped form of `text`. */
function containsEscaped(body: string, text: string): boolean {
  return body.includes(escapeHtml(text));
}

function assertNoRaw(body: string, hostile: string): void {
  // The hostile text must not appear as raw markup; only its escaped form.
  assert.ok(!body.includes(hostile), `hostile text must be escaped, found ${JSON.stringify(hostile)}`);
  assert.ok(containsEscaped(body, hostile), `escaped hostile text must be shown: ${JSON.stringify(hostile)}`);
}

/**
 * A rendered form as a browser would submit it: the form's action (escaped in
 * the markup, decoded here) and each named control's current value (the text of
 * a textarea, the selected option of a select, the value attribute of an input).
 * A resubmission test posts the extracted action and controls, so it exercises
 * the real rendered form rather than a hard-coded destination.
 */
interface ParsedForm {
  readonly action: string;
  readonly controls: Map<string, string>;
}

function parseForm(document: string): ParsedForm {
  const form = readForm(document);
  assert.notEqual(form.action, "", "the form has an action");
  return {
    action: form.action,
    controls: new Map(form.controls.map((control) => [control.name, control.value])),
  };
}

/**
 * The markup of one section, from its heading up to the close of the section
 * that encloses it. The walk increments the nesting on every nested opening
 * `<section>` tag and stops at the enclosing section's own closing tag, so a
 * section that holds nested groups returns those groups' markup whole and
 * never stops early at a nested group's close.
 */
function sectionOf(document: string, title: string): string {
  const body = document;
  const heading = `<h2>${escapeHtml(title)}</h2>`;
  const start = body.indexOf(heading);
  assert.ok(start >= 0, `the page renders a ${title} section`);
  const before = body.slice(0, start);
  const depth = (before.match(/<section\b/g) ?? []).length - (before.match(/<\/section>/g) ?? []).length;
  const rest = body.slice(start);
  const tokens = /<section\b|<\/section>/g;
  let level = depth;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(rest)) !== null) {
    if (match[0] === "<section") level += 1;
    else if (--level === depth - 1) return rest.slice(0, match.index);
  }
  return rest;
}

/**
 * The markup of the one element carrying the given fragment id, whole. The walk
 * counts nested section and div openings, so a pair of panels is returned with
 * both of its panels rather than up to the first close.
 */
function fragmentOf(document: string, id: string): string {
  const opening = new RegExp(`<(section|div)\\b[^>]*\\bid="${id}"[^>]*>`, "u").exec(document);
  assert.ok(opening !== null, `the page carries the #${id} fragment`);
  const start = opening.index;
  const tokens = /<(section|div)\b|<\/(section|div)>/g;
  tokens.lastIndex = start;
  let level = 0;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(document)) !== null) {
    if (match[0].startsWith("</")) {
      level -= 1;
      if (level === 0) return document.slice(start, match.index + match[0].length);
    } else {
      level += 1;
    }
  }
  assert.fail(`the #${id} fragment closes`);
}

/** The markup of one section inside an already-sliced fragment, whole. */
function sectionIn(fragment: string, title: string): string {
  const heading = `<h2>${escapeHtml(title)}</h2>`;
  const start = fragment.indexOf(heading);
  assert.ok(start >= 0, `the fragment renders a ${title} section`);
  const before = fragment.slice(0, start);
  const depth = (before.match(/<section\b/g) ?? []).length - (before.match(/<\/section>/g) ?? []).length;
  const rest = fragment.slice(start);
  const tokens = /<section\b|<\/section>/g;
  let level = depth;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(rest)) !== null) {
    if (match[0] === "<section") level += 1;
    else if (--level === depth - 1) return rest.slice(0, match.index);
  }
  return rest;
}

/** The client page's Work pair: its Current tasks and its other work panels. */
function clientWorkFragment(document: string): string {
  return fragmentOf(document, "work");
}

/** The client page's Meetings pair: its history beside its Decisions panel. */
function clientMeetingFragment(document: string): string {
  return fragmentOf(document, "meetings");
}

/**
 * The one anchor labelled exactly `label` inside a fragment, with its
 * destination.
 */
function anchorLabelled(fragment: string, label: string): { readonly href: string; readonly label: string } {
  const found = [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)]
    .map((match) => ({
      href: unescapeHtml(/\bhref="([^"]*)"/.exec(match[1])![1]),
      label: unescapeHtml(match[2].replace(/<[^>]*>/g, "")),
    }))
    .filter((anchor) => anchor.label === label);
  assert.equal(found.length, 1, `exactly one ${label} anchor`);
  return found[0];
}

/**
 * The control a field's error is associated with: the input, textarea or select
 * that carries `aria-invalid="true"` and an `aria-describedby` that names a
 * message element with the same text as the field error.
 */
function invalidControl(
  body: string,
  field: string,
): { readonly control: string; readonly describedBy: string } | null {
  const form = readForm(body);
  const control = form.control(field);
  if (control === undefined || !control.invalid || control.describedBy.length === 0) return null;
  return { control: control.element.outer, describedBy: control.describedBy.join(" ") };
}

/** The message paragraph with the given id, when the page has one. */
function messageWithId(body: string, id: string): string | null {
  const match = new RegExp(`<p id="${id}">([\\s\\S]*?)</p>`).exec(body);
  return match === null ? null : match[1];
}

/**
 * A document as a person reads it: every tag removed, then the entities
 * decoded, so a check on readable text is not satisfied by a stored token that
 * only survives inside an element attribute.
 */
function readableText(document: string): string {
  return unescapeHtml(document.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ");
}

/** Reverse `escapeHtml` for a parsed attribute or text value. */
function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** A client profile with every field populated, including hostile text. */
function fullProfile(): Record<string, string> {
  return {
    name: "Acme <Ltd>",
    background: "Founded < 1990 & grew",
    contacts: 'Ada "Lovelace" <ada@example.test>',
    stakeholders: "Board & 'staff'",
    requirements: "Must <work> offline",
    objectives: "Ship <v1> & learn",
  };
}

// ---------------------------------------------------------------------------
// health, entry point and CLI parsing (no listener started)
// ---------------------------------------------------------------------------

describe("index exports and entry point", () => {
  it("keeps exported health() returning ok", () => {
    assert.deepEqual(health(), { status: "ok" });
  });

  it("importing index.ts starts no listener, in an isolated child process", async () => {
    // The import runs in a fresh Node process, so no other test's listener or
    // a listener on a fixed port can confuse the result. The child imports
    // index.ts, reports whether the process holds a TCP listening handle, then
    // exits of its own accord. The parent bounds the child's lifetime: a child
    // that stayed alive because the import left a listener would be killed for
    // exceeding the bound, which fails this test instead of blocking it.
    const { spawnSync } = await import("node:child_process");
    const script = [
      `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "src/index.ts")).href)});`,
      'const { getActiveResourcesInfo } = await import("node:process");',
      'await new Promise((resolve) => setTimeout(resolve, 50));',
      'const listeners = getActiveResourcesInfo().filter((name) => name === "TCPServerWrap");',
      'process.stdout.write(JSON.stringify(listeners));',
    ].join("\n");
    const child = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", script],
      { encoding: "utf8", timeout: 60_000 },
    );
    // A child killed for hanging past the timeout is a failure, not a pass.
    assert.equal(child.signal, null, "the importing child did not exit on its own");
    assert.equal(child.status, 0, child.stderr);
    assert.equal((child.stderr ?? "").trim(), "");
    const listeners = JSON.parse(child.stdout) as string[];
    assert.deepEqual(listeners, [], `import started a listener: ${child.stdout}`);
  });

  it("recognises its own entry point and not an import", () => {
    const entry = join(tempDir(), "index.js");
    const url = pathToFileURL(entry).href;
    assert.equal(isEntryPoint(url, ["node", entry]), true);
    assert.equal(isEntryPoint(url, ["node", "dist/other.js"]), false);
    assert.equal(isEntryPoint(url, ["node"]), false);
  });

  it("defaults the data directory to a location under the user's home", () => {
    const dir = defaultDataDirectory();
    // The default is an absolute location outside the repository checkout, so
    // workspace data never lands in the source tree. The repository is found
    // from this module's own location, not from a launch directory.
    assert.ok(isAbsolute(dir));
    const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
    assert.equal(isInside(dir, repository), false, `${dir} is inside ${repository}`);
  });

  it("uses the OS user's home directory default for an omitted --data-dir", async () => {
    // The default data directory is computed from the OS user's home with the
    // platform's path rules, so on Windows it is an absolute Windows path
    // under that home and outside the repository. The home directory is
    // injected, so no environment is changed for the check.
    const home = resolve(tmpdir(), "home-user");
    const defaultDir = join(home, DATA_DIRECTORY_NAME);
    assert.ok(isAbsolute(defaultDir), defaultDir);
    const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
    assert.equal(isInside(defaultDir, repository), false, `${defaultDir} is inside ${repository}`);
    // main passes exactly that default to the application when it is omitted.
    let seen: string | undefined;
    const recorded = recordingEnvironment([], async (options) => {
      seen = options.dataDirectory;
      return fakeApplication("http://127.0.0.1:3000").application;
    });
    recorded.environment.defaultDataDirectory = defaultDir;
    const result = await main(recorded.environment);
    assert.ok(result !== null);
    assert.equal(portablePath(seen ?? ""), portablePath(defaultDir));
    assert.deepEqual(recorded.exits, []);
    await result.shutdown();
  });

  it("refuses a default data directory that collides with the repository", async () => {
    // The checkout sits exactly at the default home-directory path, so the
    // default would write workspace data into the repository. The collision is
    // detected from this module's own repository, independent of the launch
    // directory, and refused before anything starts. No --data-dir is given,
    // so this is the default path the rule protects. A data directory inside
    // another checkout is not this one and is accepted.
    const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
    const defaultDir = resolve(join(repository, DATA_DIRECTORY_NAME));
    assert.ok(isAbsolute(defaultDir));
    assert.equal(isInside(defaultDir, repository), true);
    let started = 0;
    const recorded = recordingEnvironment([], async () => {
      started += 1;
      return fakeApplication("http://127.0.0.1:3000").application;
    });
    recorded.environment.defaultDataDirectory = defaultDir;
    const result = await main(recorded.environment);
    assert.equal(result, null);
    assert.equal(started, 0);
    assert.deepEqual(recorded.exits, [2]);
    assert.equal(recorded.stderr.length, 1);
    assert.match(recorded.stderr[0], /inside the repository/);
    assert.deepEqual(recorded.stdout, []);
  });

  it("uses an explicitly named data directory inside the checkout as given", async () => {
    // A2-F8 covers the default only: a directory the user names with
    // --data-dir is used as given, even when it lies inside the checkout.
    const repository = join(tempDir(), "checkout");
    const chosen = join(repository, "workspace", "data");
    const fake = fakeApplication("http://127.0.0.1:3000");
    let seen: string | undefined;
    const recorded = recordingEnvironment(["--data-dir", chosen], async (options) => {
      seen = options.dataDirectory;
      return fake.application;
    });
    // An unrelated default that would be refused if it were used.
    recorded.environment.defaultDataDirectory = join(repository, DATA_DIRECTORY_NAME);
    const result = await main(recorded.environment);
    assert.ok(result !== null);
    assert.ok(seen !== undefined, "start received a data directory");
    assert.equal(portablePath(seen), portablePath(chosen));
    assert.equal(seen, chosen);
    assert.deepEqual(recorded.exits, []);
    await result.shutdown();
  });
});

describe("CLI argument parsing", () => {
  // The default directory is a portable absolute path, built with the
  // platform's own path rules so it is absolute on Windows and Linux alike.
  const defaults = { dataDirectory: defaultDataDirectory() };

  it("defaults to port 3000 and the default data directory", () => {
    assert.deepEqual(parseCliArguments([], defaults), {
      port: DEFAULT_PORT,
      dataDirectory: defaults.dataDirectory,
    });
    assert.equal(DEFAULT_PORT, 3000);
  });

  it("accepts --port and --data-dir in any order", () => {
    // A portable absolute directory: built with the platform's path rules, so
    // it stays absolute and unchanged on Windows as well as Linux.
    const dataDir = resolve(tmpdir(), "hierarchy-arguments");
    assert.ok(isAbsolute(dataDir), "fixture directory is absolute");
    assert.deepEqual(parseCliArguments(["--port", "8080", "--data-dir", dataDir], defaults), {
      port: 8080,
      dataDirectory: dataDir,
    });
    assert.deepEqual(parseCliArguments(["--data-dir", dataDir, "--port", "1"], defaults), {
      port: 1,
      dataDirectory: dataDir,
    });
  });

  it("rejects invalid ports and unknown arguments clearly", () => {
    for (const bad of ["0", "65536", "abc", "-1", "3000.5", "1e3", ""]) {
      assert.throws(() => parseCliArguments(["--port", bad], defaults), CliError, bad);
    }
    assert.throws(() => parseCliArguments(["--bogus"], defaults), /Unknown argument/);
    assert.throws(() => parseCliArguments(["--port"], defaults), /Missing value/);
    // Portable fixture paths: the options are refused whatever the platform.
    const first = resolve(tmpdir(), "arg-a");
    const second = resolve(tmpdir(), "arg-b");
    assert.throws(() => parseCliArguments(["--port", "--data-dir", first], defaults), /Missing value/);
    assert.throws(() => parseCliArguments(["--port", "3000", "--port", "3001"], defaults), /once/);
    assert.throws(() => parseCliArguments(["--data-dir", first, "--data-dir", second], defaults), /once/);
    assert.throws(() => parseCliArguments(["--data-dir", ""], defaults), /Missing value/);
  });

  it("resolves a relative --data-dir against the launch directory", () => {
    // A relative directory follows the usual CLI convention: it is resolved
    // against the process's current working directory, the launch directory.
    assert.equal(
      parseCliArguments(["--data-dir", join("relative", "dir")], defaults).dataDirectory,
      resolve(join("relative", "dir")),
    );
    assert.equal(
      parseCliArguments(["--data-dir", join("a", "b")], defaults).dataDirectory,
      resolve(join("a", "b")),
    );
    // An absolute directory is kept as an absolute location.
    const absolute = resolve("named", "dir");
    assert.ok(isAbsolute(absolute));
    assert.equal(parseCliArguments(["--data-dir", absolute], defaults).dataDirectory, absolute);
  });
});

// ---------------------------------------------------------------------------
// CLI startup, shutdown and failure cleanup, with an injected environment
// ---------------------------------------------------------------------------

interface CliRecorder {
  /** Mutable so a test can supply the default directory for this checkout. */
  readonly environment: { -readonly [K in keyof CliEnvironment]: CliEnvironment[K] };
  readonly stdout: string[];
  readonly stderr: string[];
  readonly exits: number[];
  readonly handlers: (() => void)[];
}

function recordingEnvironment(
  args: string[],
  start: CliEnvironment["start"],
): CliRecorder {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exits: number[] = [];
  const handlers: (() => void)[] = [];
  return {
    stdout,
    stderr,
    exits,
    handlers,
    environment: {
      args,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      defaultDataDirectory: resolve(tmpdir(), "home", "default"),
      start,
      onShutdown: (handler) => {
        handlers.push(handler);
        return () => {
          const at = handlers.indexOf(handler);
          if (at >= 0) handlers.splice(at, 1);
        };
      },
      exit: (code) => exits.push(code),
    },
  };
}

/** A fake application that records its close count. */
function fakeApplication(url: string): { application: Application; closes: () => number } {
  let closes = 0;
  return {
    closes: () => closes,
    application: {
      url,
      port: Number(new URL(url).port),
      async close() {
        closes += 1;
      },
    },
  };
}

describe("CLI main and startup cleanup", () => {
  it("prints the canonical URL and releases resources on shutdown", async () => {
    const runningApp = await running();
    const recorded = recordingEnvironment([], async (options) => {
      assert.equal(options.port, DEFAULT_PORT);
      // No --data-dir is given, so the application is started on the default
      // directory the recorded environment computed from the user's home.
      assert.equal(
        portablePath(options.dataDirectory),
        portablePath(recorded.environment.defaultDataDirectory),
      );
      return {
        url: runningApp.origin,
        port: runningApp.port,
        close: async () => {
          await runningApp.close();
        },
      };
    });
    try {
      const result = await main(recorded.environment);
      assert.ok(result !== null);
      assert.deepEqual(recorded.stdout, [`Listening on ${runningApp.origin}`]);
      assert.deepEqual(recorded.exits, []);
      // The shutdown handler is registered but not yet fired.
      assert.equal(recorded.handlers.length, 1);
      await result.shutdown();
      // After shutdown the handler is removed and the app is closed exactly once.
      assert.equal(recorded.handlers.length, 0);
      // Closing again is idempotent.
      await result.shutdown();
      // The listener is really gone: a request is refused.
      await assert.rejects(send(runningApp.origin, {}));
    } finally {
      // The fake may have closed already; closing again is idempotent.
      await runningApp.close().catch(() => undefined);
    }
  });

  it("shuts down through a signal handler and exits 0", async () => {
    const fake = fakeApplication("http://127.0.0.1:3000");
    const recorded = recordingEnvironment([], async () => fake.application);
    const result = await main(recorded.environment);
    assert.ok(result !== null);
    assert.equal(recorded.handlers.length, 1);
    // Fire the registered shutdown handler, as a SIGINT would.
    recorded.handlers[0]();
    // Let the shutdown promise (and its exit call) settle.
    await result.shutdown();
    assert.equal(fake.closes(), 1);
    assert.deepEqual(recorded.exits, [0]);
  });

  it("passes a relative --data-dir, resolved against the launch directory, to start", async () => {
    // main observes the directory the application is started with: a relative
    // argument names a directory under the launch directory.
    const fake = fakeApplication("http://127.0.0.1:3000");
    let seen: string | undefined;
    const recorded = recordingEnvironment(["--data-dir", join("workspace", "data")], async (options) => {
      seen = options.dataDirectory;
      return fake.application;
    });
    const result = await main(recorded.environment);
    assert.ok(result !== null);
    assert.equal(portablePath(seen ?? ""), portablePath(join("workspace", "data")));
    assert.ok(isAbsolute(seen ?? ""));
    assert.deepEqual(recorded.exits, []);
    assert.deepEqual(recorded.stdout, [`Listening on ${fake.application.url}`]);
    await result.shutdown();
  });

  it("rejects an invalid argument without starting anything", async () => {
    let started = 0;
    const recorded = recordingEnvironment(["--port", "not-a-number"], async () => {
      started += 1;
      return fakeApplication("http://127.0.0.1:3000").application;
    });
    const result = await main(recorded.environment);
    assert.equal(result, null);
    assert.equal(started, 0);
    assert.deepEqual(recorded.exits, [2]);
    assert.equal(recorded.stderr.length, 1);
    assert.match(recorded.stderr[0], /Invalid port/);
    assert.deepEqual(recorded.stdout, []);
  });

  it("exits 1 with a clear message when startup fails", async () => {
    const recorded = recordingEnvironment([], async () => {
      throw new StartupError("Port 3000 is already in use");
    });
    const result = await main(recorded.environment);
    assert.equal(result, null);
    assert.deepEqual(recorded.exits, [1]);
    assert.deepEqual(recorded.stdout, []);
    assert.match(recorded.stderr[0], /already in use/);
    // No shutdown handler is registered after a failed startup.
    assert.equal(recorded.handlers.length, 0);
  });
});

describe("startApplication startup and cleanup", () => {
  it("starts on an ephemeral port, prints a canonical URL, and releases on close", async () => {
    const dir = tempDir();
    const app = await startApplication({ dataDirectory: dir, port: 0 });
    try {
      assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(new URL(app.url).port, String(app.port));
      const reply = await send(app.url, { path: "/clients" });
      assert.equal(reply.status, 200);
    } finally {
      await app.close();
    }
    // After close, the store lock is released: a fresh open succeeds.
    const reopened = await openStore(dir);
    await reopened.close();
  });

  it("releases the opened store when the server fails to start through injection", async () => {
    // The occupied-port error is injected through the start dependency, and the
    // store is a recording stub, so the cleanup is observed directly rather
    // than induced by binding a real port or touching the environment.
    let closed = 0;
    const store = {
      closed: () => closed,
      async close() {
        closed += 1;
      },
    } as unknown as Store;
    let started = 0;
    const failure = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
    const dependencies: ApplicationDependencies = {
      open: async () => store,
      start: async () => {
        started += 1;
        throw failure;
      },
    };
    await assert.rejects(
      startApplication({ dataDirectory: tempDir(), port: 3000 }, dependencies),
      (error: unknown) => {
        assert.ok(error instanceof StartupError);
        assert.match(error.message, /Port 3000 is already in use/);
        return true;
      },
    );
    assert.equal(started, 1);
    // Startup released the store it opened, so its lock is not left behind.
    assert.equal(closed, 1);
  });

  it("reports a store release failure alongside the startup failure", async () => {
    // A failed store close must not be swallowed while reporting the startup
    // failure: both are reported. Everything is injected.
    let closed = 0;
    const store = {
      async close() {
        closed += 1;
        throw new Error("lock still held");
      },
    } as unknown as Store;
    const dependencies: ApplicationDependencies = {
      open: async () => store,
      start: async () => {
        throw new Error("could not bind");
      },
    };
    await assert.rejects(
      startApplication({ dataDirectory: tempDir(), port: 3001 }, dependencies),
      (error: unknown) => {
        assert.ok(error instanceof StartupError);
        // Both failures appear in the message.
        assert.match(error.message, /Cannot start the server: could not bind/);
        assert.match(error.message, /could not be closed either: lock still held/);
        // The release error is the reported cause.
        assert.match(String((error.cause as Error).message), /lock still held/);
        return true;
      },
    );
    assert.equal(closed, 1);
  });

  it("reports a clear message when the store cannot be opened through injection", async () => {
    // The file/system failure is injected through the open dependency instead
    // of being induced by making a real path invalid.
    let started = 0;
    const dependencies: ApplicationDependencies = {
      open: async () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
      start: async () => {
        started += 1;
        throw new Error("must not start");
      },
    };
    await assert.rejects(
      startApplication({ dataDirectory: tempDir(), port: 0 }, dependencies),
      (error: unknown) => {
        assert.ok(error instanceof StartupError);
        assert.match(error.message, /Cannot open the workspace store/);
        assert.match(error.message, /permission denied/);
        return true;
      },
    );
    // No server was started when the store could not open.
    assert.equal(started, 0);
  });
});

// ---------------------------------------------------------------------------
// Hierarchy pages: rendering and HTTP form submissions
// ---------------------------------------------------------------------------

describe("hierarchy pages", () => {
  it("reads the Client directory's Northwind title apart from Add client in both themes", async () => {
    const server = await running();
    try {
      const northwind = await server.store.createClient({ name: "Northwind Advisory" });
      assert.equal(northwind.id, "client-1", "the client takes the first id");
      const reply = await send(server.origin, { path: "/clients" });
      assert.equal(reply.status, 200, reply.body);
      const collection = readCollection(reply.body, "clients");
      const row = collection.row("client-1");
      assert.ok(row !== undefined, "the directory draws Northwind's row");
      assert.deepEqual(row.links, [{ label: "Northwind Advisory", href: "/clients/client-1" }]);
      const title = row.titleElement;
      const action = collection.actionElement;
      assert.ok(title !== undefined, "the directory entry's name is one anchor");
      assert.ok(action !== undefined, "the card header still offers one Add client");
      assert.equal(visibleText(action), "Add client");
      assert.equal(action.href, "/clients/new");
      for (const theme of ["light", "dark"] as const) {
        for (const width of [390, 1366] as const) {
          const at = `${width}/${theme}`;
          await browserFixture.withPage(
            { origin: server.origin, path: "/clients" },
            { width, theme },
            async (view) => {
              const titleLink = view
                .locator(`[data-row][data-record-id="client-1"]`)
                .getByRole("link", { name: "Northwind Advisory", exact: true });
              assert.equal(await titleLink.count(), 1, `${at}: the directory row draws its one client name link`);
              const addClient = view
                .locator('[data-client-directory] [data-panel-head]')
                .getByRole("link", { name: "Add client", exact: true });
              assert.equal(await addClient.count(), 1, `${at}: the card header offers its one Add client`);
              const reading = await observePair(view, titleLink, addClient, `${at} directory row`);
              assert.ok(reading.titleReads, `${at}: the directory title takes the body ink`);
              assert.ok(reading.distinct, `${at}: the directory title and Add client are told apart`);
              assert.ok(recognisableAction(reading.action), `${at}: Add client still reads as a filled action`);
              const visited = await visitedPresentation(
                browserFixture,
                { origin: server.origin, path: "/clients" },
                { width, theme },
                (page) =>
                  page
                    .locator('[data-row][data-record-id="client-1"]')
                    .getByRole("link", { name: "Northwind Advisory", exact: true }),
                `${at} directory row`,
              );
              assert.ok(visited.readsAsTitle, `${at}: the visited directory title keeps the body ink`);
              assert.ok(
                presentationsDistinct(visited.presentation, reading.other),
                `${at}: a visited directory title stays distinct from Add client`,
              );
            },
          );
        }
      }
      assert.equal((await send(server.origin, { path: "/clients/client-1" })).status, 200, "the title opens the client");
      assert.equal((await send(server.origin, { path: "/clients/new" })).status, 200, "Add client opens the form");
    } finally {
      await server.close();
    }
  });

  it("lists clients and links to the new-client form", async () => {
    const server = await running();
    try {
      const empty = await send(server.origin, { path: "/clients" });
      assert.equal(empty.status, 200);
      assert.match(empty.headers["content-type"] as string, /^text\/html/);
      const collection = readCollection(empty.body, "clients");
      assert.deepEqual(collection.add, { label: "Add client", href: "/clients/new" });
      assert.equal(collection.empty, true, "the list states its empty sentence");
      assert.equal(collection.guidance, "No clients in this workspace yet.");
      assert.deepEqual(collection.rows, [], "an empty list draws no row");
      // The directory is one icon-headed card whose header carries the filled
      // Add client action, and the empty sentence sits inside that same card.
      // The card is read through its own markers: the one directory panel, its
      // panel head with a decorative glyph, the heading and the action beside
      // it, and the quiet sentence in the card's own body below that head.
      const page = collection.page;
      const card = page.withAttr("data-client-directory");
      assert.equal(card.length, 1, "one client directory card");
      const head = page.within(card[0], "data-panel-head");
      assert.equal(head.length, 1, "the card opens with its header");
      const headings = page.descendants(head[0]).filter((one) => one.tag === "h2");
      assert.deepEqual(headings.map((one) => visibleText(one)), ["Client directory"],
        "the card names its contents once");
      const cardAction = collection.actionElement;
      assert.ok(cardAction !== undefined, "the card header carries one creation control");
      // The glyph is the heading's own decoration, so it is read outside the
      // Add client anchor: an icon inside that link cannot stand in for it.
      assert.ok(
        page.descendants(head[0]).some((one) => one !== cardAction &&
          !cardAction.ancestors.includes(one) &&
          one.children.some((child) => child.tag === "svg")),
        "the card's heading carries its icon",
      );
      assert.deepEqual({ label: visibleText(cardAction), href: cardAction.href },
        { label: "Add client", href: "/clients/new" },
        "Add client sits in the card header as the filled primary action");
      const filled = await browserFixture.withPage(
        { origin: server.origin, path: "/clients" },
        { width: 1366, theme: "light" },
        async (view) => {
          const link = view
            .locator('[data-client-directory] [data-panel-head]')
            .getByRole("link", { name: "Add client", exact: true });
          assert.equal(await link.count(), 1, "the empty card header offers its one Add client");
          return await liveActionTreatment(view, link, "empty Add client");
        },
      );
      assert.ok(recognisableAction(filled) && filled.filled, "Add client is the filled primary action");
      assert.ok([head[0], ...page.descendants(head[0])].some((one) => cardAction.ancestors.includes(one)),
        "the action sits inside the card's header");
      assert.ok(
        page.descendants(card[0]).indexOf(page.withAttr("data-collection-empty")[0]) >= 0 &&
          collection.page.elements.indexOf(page.withAttr("data-collection-empty")[0]) >
            collection.page.elements.indexOf(head[0]),
        "the empty sentence sits inside the card, below its header",
      );
      // A GET never mutates.
      assert.equal(server.store.snapshot().clients.length, 0);
    } finally {
      await server.close();
    }
  });

  it("identifies Northwind's list row by id and reads its detail link apart from the rail shortcut", async () => {
    const server = await running();
    try {
      const northwind = await server.store.createClient({ name: "Northwind" });
      assert.equal(northwind.id, "client-1");
      const list = await send(server.origin, { path: "/clients" });
      assert.equal(list.status, 200);
      // The active client is in the rail's shortcuts too, so the list row must
      // be read from the collection and the shortcut from the shell copy.
      const collection = readCollection(list.body, "clients");
      assert.deepEqual(collection.ids, ["client-1"]);
      const row = collection.row("client-1")!;
      assert.equal(row.title, "Northwind");
      assert.deepEqual(row.links, [{ label: "Northwind", href: "/clients/client-1" }]);
      assert.equal(row.field("Title"), undefined, "a client list row is a name, not a table row");
      // The rail carries the same destination as a shortcut; it is read from
      // the shell copy, so the collection row and the shortcut stay separate.
      const shell = readShell(list.body);
      assert.deepEqual(shell.copy("rail").shortcuts.map((link) => [link.label, link.href]),
        [["Northwind", "/clients/client-1"]]);
      assert.deepEqual(shell.copy("phone-menu").shortcuts.map((link) => [link.label, link.href]),
        [["Northwind", "/clients/client-1"]]);
      assert.equal(collection.rows.length, 1, "the collection draws exactly one row");
      const detail = await send(server.origin, { path: row.href });
      assert.equal(detail.status, 200, "following the row opens the client's own page");
      const detailShell = readShell(detail.body);
      assert.deepEqual(
        detailShell.copy("rail").shortcuts.filter((link) => link.current !== "").map((link) => link.href),
        ["/clients/client-1"],
        "the rail marks the client current on its detail page, not on the collection",
      );
    } finally {
      await server.close();
    }
  });

  it("creates a full client profile, redirects and reopens it", async () => {
    const server = await running();
    try {
      const created = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: fullProfile(),
      });
      const target = redirectTarget(created);
      assert.match(target, /^\/clients\/client-1$/);

      const detail = await send(server.origin, { path: target });
      assert.equal(detail.status, 200);
      // Every profile field is shown, escaped.
      for (const value of Object.values(fullProfile())) {
        assert.ok(containsEscaped(detail.body, value), `profile field shown: ${value}`);
      }
      assertNoRaw(detail.body, "Acme <Ltd>");
      assertNoRaw(detail.body, "Must <work> offline");
      // Breadcrumbs/navigation link back to the list.
      assert.match(detail.body, /href="\/clients"/);

      // The list now links the client, read by its stored id on its own row.
      const list = await send(server.origin, { path: "/clients" });
      const rows = readCollection(list.body, "clients").rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].title, fullProfile().name, "the row reads the stored name, decoded");
      assert.equal(rows[0].href, target, "the row links the client's own detail page");
      assert.equal(list.body.includes("Acme &lt;Ltd&gt;"), true, "the stored name is escaped in the markup");
    } finally {
      await server.close();
    }
  });

  it("persists a created client across reopening the store", async () => {
    const dir = tempDir();
    let store = await openStore(dir);
    let app = await startServer({ store, port: 0, routes: registerRoutes(store) });
    let id: string;
    try {
      const created = await send(app.origin, {
        method: "POST",
        path: "/clients/new",
        form: fullProfile(),
      });
      id = redirectTarget(created).split("/").pop() as string;
    } finally {
      await app.close();
      await store.close();
    }
    store = await openStore(dir);
    app = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const detail = await send(app.origin, { path: `/clients/${id}` });
      assert.equal(detail.status, 200);
      for (const value of Object.values(fullProfile())) {
        assert.ok(containsEscaped(detail.body, value));
      }
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("saves the Profile rate on a fresh GET after restart and keeps a historical price", async () => {
    const dir = tempDir();
    let store = await openStore(dir);
    let app = await startServer({ store, port: 0, routes: registerRoutes(store) });
    let clientId: string;
    let entryId: string;
    try {
      const client = await store.createClient({ name: "Birch Studio", contacts: "Mira" });
      clientId = client.id;
      const engagement = await store.createEngagement({
        clientId: client.id,
        name: "Discovery",
      });
      // The entry inherits the client's 120 before the zero and clear edits.
      await post(serverOrigin(app), `/clients/${client.id}/edit`, { id: client.id, hourlyRate: "120" });
      const entry = await store.createTimeEntry({
        engagementId: engagement.id,
        date: "2026-12-18",
        minutes: 60,
        kind: "research",
        description: "Site visit",
        state: "confirmed",
      });
      entryId = entry.id;
      assert.equal(entry.amount, 120, "the 60-minute entry inherits the 120 client rate");
      // Zero, then clear, through the same rate-only edit path the profile
      // form posts to.
      const zero = await post(serverOrigin(app), `/clients/${client.id}/edit`, { id: client.id, hourlyRate: "0" });
      assert.equal(zero.status, 303);
      const zeroPage = new ClientPage((await send(serverOrigin(app), { path: `/clients/${client.id}` })).body);
      assert.equal(zeroPage.profileRate?.value, "$0.00");
      const cleared = await post(serverOrigin(app), `/clients/${client.id}/edit`, { id: client.id, hourlyRate: "" });
      assert.equal(cleared.status, 303);
      const clearedPage = new ClientPage((await send(serverOrigin(app), { path: `/clients/${client.id}` })).body);
      assert.equal(clearedPage.profileRate?.value, "Not set");
      assert.deepEqual(clearedPage.profile.map((fact) => fact.value), ["Mira"], "clearing the rate keeps the contacts");
    } finally {
      await app.close();
      await store.close();
    }
    // The committed snapshot still holds the historical 120 price for the entry.
    const saved = JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8")) as {
      timeEntries?: readonly Record<string, unknown>[];
    };
    const raw = (saved.timeEntries ?? []).find((one) => one["id"] === entryId);
    assert.ok(raw !== undefined, "the time entry is committed");
    assert.equal(raw["inheritedRate"], 120, "the historical price stays 120 after the zero and clear edits");
    // A fresh store and server reopen the saved client and read $120.00 after
    // setting it again, and the existing entry keeps its 120.
    store = await openStore(dir);
    app = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      const set = await post(serverOrigin(app), `/clients/${clientId}/edit`, { id: clientId, hourlyRate: "120" });
      assert.equal(set.status, 303);
      const fresh = await send(serverOrigin(app), { path: `/clients/${clientId}` });
      assert.equal(fresh.status, 200);
      const reopenedPage = new ClientPage(fresh.body);
      assert.equal(reopenedPage.profileRate?.value, "$120.00", "a fresh GET reads the saved $120.00");
      assert.equal(reopenedPage.profileRate?.state, "set");
      assert.equal(reopenedPage.profileRate?.leadsFacts, true);
      const entries = store.snapshot().timeEntries ?? [];
      assert.equal(entries.find((one) => one.id === entryId)?.amount, 120, "the committed entry keeps 120");
    } finally {
      await app.close();
      await store.close();
    }
  });

  it("edits a client profile and redirects to the saved record", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Old", background: "b" });
      const form = await send(server.origin, { path: `/clients/${client.id}/edit` });
      assert.equal(form.status, 200);
      assert.match(form.body, /<form method="post"/);
      assert.match(form.body, /name="background"/);
      assert.match(form.body, new RegExp(`value="Old"`));
      // A hidden id travels with the edit.
      assert.match(form.body, /type="hidden" name="id"/);

      const edited = await send(server.origin, {
        method: "POST",
        path: `/clients/${client.id}/edit`,
        form: { ...fullProfile(), id: client.id },
      });
      assert.equal(redirectTarget(edited), `/clients/${client.id}`);
      const stored = server.store.snapshot().clients[0];
      assert.equal(stored.name, fullProfile().name);
      assert.equal(stored.objectives, fullProfile().objectives);
    } finally {
      await server.close();
    }
  });

  it("creates two engagements and two projects with child lists and breadcrumbs", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme" });

      // Engagement create form links from the client detail page.
      const clientPage = await send(server.origin, { path: `/clients/${client.id}` });
      assert.match(clientPage.body, new RegExp(`/clients/${client.id}/engagements/new`));

      const newEngagementPath = `/clients/${client.id}/engagements/new`;
      const newEngagement = await send(server.origin, { path: newEngagementPath });
      assert.equal(newEngagement.status, 200);
      assert.match(newEngagement.body, /<form method="post"/);
      // The parent client id travels as a hidden field, and the form posts to
      // the collection's new endpoint.
      assert.match(newEngagement.body, new RegExp(`type="hidden" name="clientId" value="${client.id}"`));
      assert.match(newEngagement.body, /action="\/engagements\/new"/);

      const engagementIds: string[] = [];
      for (const name of ["Discovery", "Delivery"]) {
        const reply = await send(server.origin, {
          method: "POST",
          path: "/engagements/new",
          form: { clientId: client.id, name, objectives: `${name} objectives`, status: "active" },
        });
        engagementIds.push(redirectTarget(reply).split("/").pop() as string);
      }
      assert.equal(engagementIds.length, 2);

      // The client page lists both engagements as children.
      const withChildren = await send(server.origin, { path: `/clients/${client.id}` });
      for (const name of ["Discovery", "Delivery"]) {
        assert.ok(containsEscaped(withChildren.body, name), name);
      }

      const projectIds: string[] = [];
      for (const engagementId of engagementIds) {
        const detail = await send(server.origin, { path: `/engagements/${engagementId}` });
        assert.equal(detail.status, 200);
        assert.match(detail.body, new RegExp(`/engagements/${engagementId}/projects/new`));
        // Breadcrumb back to the client.
        assert.match(detail.body, new RegExp(`href="/clients/${client.id}"`));
        // The new-project form is reachable and posts to the collection endpoint.
        const form = await send(server.origin, { path: `/engagements/${engagementId}/projects/new` });
        assert.equal(form.status, 200);
        assert.match(form.body, new RegExp(`type="hidden" name="engagementId" value="${engagementId}"`));
        assert.match(form.body, /action="\/projects\/new"/);
        const reply = await send(server.origin, {
          method: "POST",
          path: "/projects/new",
          form: { engagementId, name: `Project of ${engagementId}`, objectives: "o", status: "planned" },
        });
        projectIds.push(redirectTarget(reply).split("/").pop() as string);
      }
      assert.equal(projectIds.length, 2);

      // Each engagement lists its own project only.
      for (let index = 0; index < engagementIds.length; index += 1) {
        const detail = await send(server.origin, { path: `/engagements/${engagementIds[index]}` });
        assert.ok(containsEscaped(detail.body, `Project of ${engagementIds[index]}`));
        const other = engagementIds[1 - index];
        // The other engagement's own project row is absent; the timer
        // dialog's placement options list every engagement, so only the
        // project row itself is read.
        const projectRows = readRecord(detail.body).section("Projects").rows.map((row) => row.title);
        assert.ok(!projectRows.includes(`Project of ${other}`), "the other engagement's project is not listed");
      }

      // The project detail shows the full breadcrumb chain: client, engagement.
      const project = await send(server.origin, { path: `/projects/${projectIds[0]}` });
      assert.equal(project.status, 200);
      assert.match(project.body, new RegExp(`href="/clients/${client.id}"`));
      assert.match(project.body, new RegExp(`href="/engagements/${engagementIds[0]}"`));
    } finally {
      await server.close();
    }
  });

  it("presents Add engagement from the parent client on the fresh form and its refusal", async () => {
    const server = await running();
    try {
      // A client whose name needs escaping proves the linked context is escaped.
      const client = await server.store.createClient({ name: "Birch & <Studio>", hourlyRate: 120 });
      const path = `/clients/${client.id}/engagements/new`;
      const fresh = await send(server.origin, { path });
      assert.equal(fresh.status, 200);
      const heading = /<h1>([^<]*)<\/h1>/.exec(fresh.body);
      assert.equal(heading?.[1], "Add engagement", "the creation page is headed Add engagement");
      const form = readForm(fresh.body);
      assert.equal(form.action, "/engagements/new", "the form posts to the collection endpoint");
      assert.deepEqual(form.legends, ["Engagement details"], "the one card heads the grouped controls");
      assert.deepEqual(
        form.groups[0]?.controls.filter((control) => !control.hidden).map((control) => control.name),
        ["name", "objectives", "status", "hourlyRate", "roundingRule"],
        "the card shows every control once in order",
      );
      assert.equal(form.control("clientId")?.value, client.id, "the parent travels as a hidden control");
      assert.equal(form.submitLabel, "Add engagement", "the one filled button reads Add engagement");
      // The card links the parent client with its stored name escaped.
      const parent = form.page.links(form.element).filter((anchor) => visibleText(anchor) === "Birch & <Studio>");
      assert.equal(parent.length, 1, "the card links the parent client once");
      assert.equal(parent[0]?.href, `/clients/${client.id}`, "the link names the encoded client detail");
      assert.ok(fresh.body.includes("Birch &amp; &lt;Studio&gt;"), "the stored name is escaped");
      // The card carries its own Cancel footer link, so no Home/Cancel nav stands above it.
      const cancel = form.page.links(form.element).filter((anchor) => visibleText(anchor) === "Cancel");
      assert.equal(cancel.length, 1, "one Cancel destination");
      assert.equal(cancel[0]?.href, `/clients/${client.id}`, "Cancel returns to the parent client");
      assert.ok(!fresh.body.includes(">Home</a>"), "the standalone Home navigation is suppressed");

      // A refusal keeps the same presentation, heading, parent and archive notice.
      const refused = await send(server.origin, {
        method: "POST",
        path: "/engagements/new",
        form: { clientId: client.id, name: "", objectives: "", status: "planned", hourlyRate: "12.345", roundingRule: "half_hour" },
      });
      assert.equal(refused.status, 400);
      const refusedHeading = /<h1>([^<]*)<\/h1>/.exec(refused.body);
      assert.equal(refusedHeading?.[1], "Add engagement", "the refusal keeps the Add engagement heading");
      const correction = readForm(refused.body);
      assert.equal(correction.submitLabel, "Add engagement", "the refusal keeps the Add engagement button");
      assert.deepEqual(correction.legends, ["Engagement details"], "the refusal keeps the one card");
      assert.equal(correction.value("clientId"), client.id, "the authoritative parent survives the refusal");
      const invalid = correction.control("hourlyRate")!;
      assert.equal(invalid.value, "12.345", "the raw submitted rate stays");
      assert.equal(invalid.invalid, true, "the rate is marked invalid");
      assert.ok(invalid.messages.length >= 1, "the rate carries its own correction");
      assert.equal(correction.value("roundingRule"), "half_hour", "Half hour stays selected");
      assert.ok(refused.body.includes("Birch &amp; &lt;Studio&gt;"), "the refusal keeps the escaped parent name");
      assert.deepEqual(
        server.store.snapshot().engagements.map((engagement) => engagement.name),
        [],
        "a refused creation writes nothing",
      );
    } finally {
      await server.close();
    }
  });

  it("edits objectives and statuses and keeps other fields", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        objectives: "old objectives",
        status: "planned",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        objectives: "old",
        status: "planned",
      });

      const editedEngagement = await send(server.origin, {
        method: "POST",
        path: `/engagements/${engagement.id}/edit`,
        form: { id: engagement.id, name: "Discovery", objectives: "new objectives", status: "active" },
      });
      assert.equal(redirectTarget(editedEngagement), `/engagements/${engagement.id}`);
      const storedEngagement = server.store.snapshot().engagements[0];
      assert.equal(storedEngagement.objectives, "new objectives");
      assert.equal(storedEngagement.status, "active");
      assert.equal(storedEngagement.name, "Discovery");

      const editedProject = await send(server.origin, {
        method: "POST",
        path: `/projects/${project.id}/edit`,
        form: { id: project.id, name: "Prototype", objectives: "new", status: "completed" },
      });
      assert.equal(redirectTarget(editedProject), `/projects/${project.id}`);
      const storedProject = server.store.snapshot().projects[0];
      assert.equal(storedProject.objectives, "new");
      assert.equal(storedProject.status, "completed");
    } finally {
      await server.close();
    }
  });

  it("rejects invalid input without mutating the store and keeps submitted values", async () => {
    const server = await running();
    try {
      const before = JSON.stringify(server.store.snapshot());
      const invalid = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { ...fullProfile(), name: "   " },
      });
      assert.equal(invalid.status, 400);
      assert.match(String(invalid.headers["content-type"]), /^text\/html/);
      assert.match(invalid.body, /role="alert"/);
      // The submitted values are preserved for correction: every other field
      // survives, and the invalid name is shown in its control too.
      const submitted = { ...fullProfile(), name: "   " };
      for (const [field, value] of Object.entries(submitted)) {
        if (field === "name") continue;
        assert.ok(containsEscaped(invalid.body, value), `kept submitted value ${value}`);
      }
      assert.match(invalid.body, /value="   "/);
      // Nothing was written.
      assert.equal(JSON.stringify(server.store.snapshot()), before);

      // An invalid status is refused too, with values kept.
      const client = await server.store.createClient({ name: "Acme" });
      const engagementBefore = JSON.stringify(server.store.snapshot().engagements);
      const badStatus = await send(server.origin, {
        method: "POST",
        path: "/engagements/new",
        form: { clientId: client.id, name: "E", objectives: "keep me", status: "nope" },
      });
      assert.equal(badStatus.status, 400);
      assert.match(String(badStatus.headers["content-type"]), /^text\/html/);
      // The invalid-status response itself is a correctable form, not the
      // earlier client response.
      assert.match(badStatus.body, /role="alert"/);
      // The refusal is stated in the user's words, from the field's own label.
      assert.match(badStatus.body, /<li>Choose a valid status<\/li>/);
      // The submitted values are kept, including the hidden parent, and the
      // rejected status is shown as the selected option so it can be corrected.
      assert.ok(containsEscaped(badStatus.body, "keep me"));
      assert.match(badStatus.body, new RegExp(`type="hidden" name="clientId" value="${client.id}"`));
      assert.match(badStatus.body, /<option value="nope" selected>nope \(not a valid choice\)<\/option>/);
      // Nothing was written.
      assert.equal(JSON.stringify(server.store.snapshot().engagements), engagementBefore);
    } finally {
      await server.close();
    }
  });

  it("renders a rejected select value visibly, including an empty one", () => {
    const options = [
      { value: "planned", label: "planned" },
      { value: "active", label: "active" },
    ];
    // An unknown value is kept as a visible, selected, marked option so the
    // browser shows exactly what was rejected.
    const unknown = renderForm({
      action: "/x",
      fields: [{ name: "status", label: "Status", type: "select", options }],
      values: { status: "nope" },
    });
    assert.match(unknown, /<option value="nope" selected>nope \(not a valid choice\)<\/option>/);
    // An explicitly empty value is kept too, rather than showing the first choice.
    const empty = renderForm({
      action: "/x",
      fields: [{ name: "status", label: "Status", type: "select", options }],
      values: { status: "" },
    });
    assert.match(empty, /<option value="" selected>\(not a valid choice\)<\/option>/);
    assert.ok(!/<option value="planned" selected>/.test(empty));
    // A known value is the plain selected option, with no extra choice.
    const known = renderForm({
      action: "/x",
      fields: [{ name: "status", label: "Status", type: "select", options }],
      values: { status: "active" },
    });
    assert.match(known, /<option value="active" selected>active<\/option>/);
    assert.ok(!known.includes("not a valid choice"));
  });

  it("corrects and resubmits an invalid edit for every record type", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme", objectives: "old" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        objectives: "old",
        status: "planned",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        objectives: "old",
        status: "planned",
      });
      // Each invalid edit is refused with the record id still in the form, so
      // the corrected resubmission reaches the same record and saves. The
      // submitted objectives and status are kept for correction.
      const cases: {
        path: string;
        fields: Record<string, string>;
        corrected: Record<string, string>;
        check: (snapshot: ReturnType<Store["snapshot"]>) => void;
      }[] = [
        {
          path: `/clients/${client.id}/edit`,
          fields: { name: "   ", objectives: "correctable" },
          corrected: { name: "Acme again", objectives: "correctable" },
          check: (snapshot: ReturnType<Store["snapshot"]>) => {
            assert.equal(snapshot.clients[0].name, "Acme again");
            assert.equal(snapshot.clients[0].objectives, "correctable");
          },
        },
        {
          path: `/engagements/${engagement.id}/edit`,
          fields: { name: "   ", objectives: "correctable", status: "active" },
          corrected: { name: "Discovery again", objectives: "correctable", status: "active" },
          check: (snapshot: ReturnType<Store["snapshot"]>) => {
            assert.equal(snapshot.engagements[0].name, "Discovery again");
            assert.equal(snapshot.engagements[0].objectives, "correctable");
            assert.equal(snapshot.engagements[0].status, "active");
          },
        },
        {
          path: `/projects/${project.id}/edit`,
          fields: { name: "   ", objectives: "correctable", status: "completed" },
          corrected: { name: "Prototype again", objectives: "correctable", status: "completed" },
          check: (snapshot: ReturnType<Store["snapshot"]>) => {
            assert.equal(snapshot.projects[0].name, "Prototype again");
            assert.equal(snapshot.projects[0].objectives, "correctable");
            assert.equal(snapshot.projects[0].status, "completed");
          },
        },
      ];
      for (const item of cases) {
        const id = item.path.split("/")[2];
        const before = JSON.stringify(server.store.snapshot());
        const invalid = await send(server.origin, {
          method: "POST",
          path: item.path,
          form: { id, ...item.fields },
        });
        assert.equal(invalid.status, 400, item.path);
        assert.match(String(invalid.headers["content-type"]), /^text\/html/, item.path);
        assert.match(invalid.body, /role="alert"/, item.path);
        // The rendered correction form targets the same edit URL and keeps the
        // record identity and every submitted value.
        const { action, controls } = parseForm(invalid.body);
        assert.equal(action, item.path, item.path);
        assert.equal(controls.get("id"), id, item.path);
        for (const [field, value] of Object.entries(item.fields)) {
          if (field === "name") {
            assert.equal(controls.get(field), value, `${item.path} keeps the invalid name`);
          } else {
            assert.equal(controls.get(field), value, `${item.path} keeps ${field}`);
          }
        }
        // Nothing was written by the refused edit.
        assert.equal(JSON.stringify(server.store.snapshot()), before, item.path);

        // Correct and resubmit to the rendered form's own action.
        controls.set("name", item.corrected.name);
        const corrected = await send(server.origin, {
          method: "POST",
          path: action,
          form: Object.fromEntries(controls),
        });
        assert.equal(redirectTarget(corrected), item.path.replace(/\/edit$/, ""), item.path);
        item.check(server.store.snapshot());
      }
    } finally {
      await server.close();
    }
  });

  it("associates each reported visible-field error with its control and keeps identity errors in the summary", async () => {
    const server = await running();
    try {
      const profile = {
        name: "Acme",
        background: "background",
        contacts: "contact",
        stakeholders: "stakeholder",
        requirements: "requirement",
        objectives: "objectives",
      };
      const client = await server.store.createClient(profile);
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        status: "active",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        status: "planned",
      });

      // Inline errors: a blank name, a rejected enum and an explicit empty enum
      // each mark the visible control invalid and describe it with its message.
      const inline = [
        {
          path: `/clients/${client.id}/edit`,
          fields: { name: "   " },
          expected: { field: "name" },
          message: /^Name is required$/,
        },
        {
          path: `/engagements/${engagement.id}/edit`,
          fields: { status: "nope" },
          expected: { field: "status" },
          message: /^Choose a valid status$/,
        },
        {
          path: `/projects/${project.id}/edit`,
          fields: { status: "" },
          expected: { field: "status" },
          message: /^Choose a valid status$/,
        },
      ] as const;
      for (const item of inline) {
        const before = JSON.stringify(server.store.snapshot());
        const reply = await send(server.origin, {
          method: "POST",
          path: item.path,
          form: { id: item.path.split("/")[2], ...item.fields },
        });
        assert.equal(reply.status, 400, item.path);
        // The summary alert names the problem, and the control is associated
        // with a message of its own that carries the same text.
        // The alert lists the translated problem; its own sentence is kept only
        // when the message names no visible control.
        assert.match(reply.body, /<div role="alert"><ul>/);
        const associated = invalidControl(reply.body, item.expected.field);
        assert.ok(associated !== null, `${item.path} marks ${item.expected.field} invalid`);
        const message = messageWithId(reply.body, associated.describedBy);
        assert.ok(message !== null, `${item.path} gives ${item.expected.field} a message`);
        assert.match(message, item.message, item.path);
        assert.ok(reply.body.includes(`<li>${message}<\/li>`), `${item.path} keeps it in the summary`);
        // The submitted value is kept for correction.
        const { controls } = parseForm(reply.body);
        for (const [field, value] of Object.entries(item.fields)) {
          assert.equal(controls.get(field), value, `${item.path} keeps ${field}`);
        }
        assert.equal(JSON.stringify(server.store.snapshot()), before, item.path);
      }

      // The submitted value the form actually holds is also reported by the
      // form error's field errors for the visible control only.
      const emptyStatus = await send(server.origin, {
        method: "POST",
        path: `/engagements/${engagement.id}/edit`,
        form: { status: "nope" },
      });
      assert.equal(emptyStatus.status, 400);
      assert.match(emptyStatus.body, /<option value="nope" selected>nope \(not a valid choice\)<\/option>/);
      // A control that is not reported is not marked invalid.
      assert.match(emptyStatus.body, /<input type="text" id="field-name" name="name" value="Discovery" required>/);

      // Hidden identity errors stay in the summary: a conflicting submitted id
      // has no control of its own, so no visible control is marked invalid.
      const conflict = await send(server.origin, {
        method: "POST",
        path: `/clients/${client.id}/edit`,
        form: { id: "client-99", name: "Corrected" },
      });
      assert.equal(conflict.status, 400);
      assert.match(conflict.body, /The submitted client id does not match this URL/);
      assert.match(conflict.body, /<div role="alert"><p>The submitted client id does not match this URL<\/p>/);
      assert.equal(invalidControl(conflict.body, "id"), null);
      assert.equal((conflict.body.match(/aria-invalid="true"/g) ?? []).length, 0);
    } finally {
      await server.close();
    }
  });

  it("presents the full Edit engagement form from the owning client and its refusal", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Birch & <Studio>", hourlyRate: 120 });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Survey",
        objectives: "Grow",
        status: "planned",
        hourlyRate: 125,
        roundingRule: "half_hour",
      });
      const path = `/engagements/${engagement.id}/edit`;
      const fresh = await send(server.origin, { path });
      assert.equal(fresh.status, 200);
      assert.equal(/<h1>([^<]*)<\/h1>/.exec(fresh.body)?.[1], "Edit engagement", "the page is headed Edit engagement");
      const form = readForm(fresh.body);
      assert.equal(form.action, path, "the form posts to itself");
      assert.equal(form.submitLabel, "Save engagement");
      assert.deepEqual(form.legends, ["Engagement details"], "the one card heads the grouped controls");
      assert.deepEqual(
        form.groups[0]?.controls.filter((control) => !control.hidden).map((control) => control.name),
        ["name", "objectives", "status", "hourlyRate", "roundingRule"],
        "the card shows every control once in order",
      );
      assert.equal(form.value("id"), engagement.id, "the authoritative id travels hidden");
      assert.equal(form.value("hourlyRate"), "125.00", "the stored own rate reads to two places");
      assert.equal(form.value("roundingRule"), "half_hour", "the stored rule stays selected");
      // The card links the owning client with its stored name escaped.
      const parent = form.page.links(form.element).filter((anchor) => visibleText(anchor) === "Birch & <Studio>");
      assert.equal(parent.length, 1, "the card links the owning client once");
      assert.equal(parent[0]?.href, `/clients/${client.id}`, "the link names the encoded client detail");
      assert.ok(fresh.body.includes("Birch &amp; &lt;Studio&gt;"), "the stored name is escaped");
      // The fallback explanation names the client rate and the zero guidance.
      const explanation = form.page.elements.find((element) =>
        element.attrs.some((entry) => entry.name === "data-engagement-rate-help"),
      );
      assert.ok(explanation !== undefined, "the card carries one rate explanation");
      const explainText = visibleText(explanation);
      assert.ok(explainText.includes("This engagement uses its own rate. Clear the field to use the client rate of $120.00 per hour."), explainText);
      assert.ok(explainText.includes("Enter 0 for $0.00."), "the zero guidance is stated");
      const rateLink = form.page.links(explanation).find((anchor) => visibleText(anchor) === "client rate");
      assert.equal(rateLink?.href, `/clients/${client.id}#profile`, "the client rate links to the encoded profile");
      assert.equal(Object.hasOwn(form.values, "clientRate"), false, "the fallback is never a submitted control");
      const historical = form.page.elements.find((element) =>
        element.attrs.some((entry) => entry.name === "data-engagement-rate-note"),
      );
      assert.ok(
        visibleText(historical).includes("Changes to the rate apply only to new entries."),
        "the edit card states the historical-price note",
      );
      // The card's own footer Cancel returns to the engagement detail, and the
      // standalone Home navigation is suppressed.
      const cancel = form.page.links(form.element).filter((anchor) => visibleText(anchor) === "Cancel");
      assert.equal(cancel.length, 1, "one Cancel destination");
      assert.equal(cancel[0]?.href, `/engagements/${engagement.id}`, "Cancel returns to the engagement detail");
      assert.ok(!fresh.body.includes(">Home</a>"), "the standalone Home navigation is suppressed");

      // A refused edit keeps the presentation, the submitted values and the
      // authoritative identity, and writes nothing.
      const before = JSON.stringify(server.store.snapshot());
      const refused = await send(server.origin, {
        method: "POST",
        path,
        form: { id: engagement.id, name: "", objectives: "Review costs", status: "active", hourlyRate: "12.345", roundingRule: "whole_hour" },
      });
      assert.equal(refused.status, 400);
      assert.equal(JSON.stringify(server.store.snapshot()), before, "a refused edit writes nothing");
      assert.equal(/<h1>([^<]*)<\/h1>/.exec(refused.body)?.[1], "Edit engagement", "the refusal keeps the edit heading");
      const correction = readForm(refused.body);
      assert.equal(correction.submitLabel, "Save engagement", "the refusal keeps the Save engagement button");
      assert.deepEqual(correction.legends, ["Engagement details"], "the refusal keeps the one card");
      assert.equal(correction.value("id"), engagement.id, "the authoritative id survives the refusal");
      assert.equal(correction.value("hourlyRate"), "12.345", "the raw submitted rate stays");
      assert.equal(correction.value("objectives"), "Review costs", "the entered objectives stay");
      assert.equal(correction.value("status"), "active", "the submitted status stays selected");
      assert.equal(correction.value("roundingRule"), "whole_hour", "the submitted rule stays selected");
      const invalid = correction.control("hourlyRate")!;
      assert.equal(invalid.invalid, true, "the rate is marked invalid");
      assert.ok(invalid.messages.length >= 1, "the rate carries its own correction");
      assert.ok(refused.body.includes("Birch &amp; &lt;Studio&gt;"), "the refusal keeps the escaped owning name");
      const refusalNote = correction.page.elements.find((element) =>
        element.attrs.some((entry) => entry.name === "data-engagement-rate-help"),
      );
      assert.ok(visibleText(refusalNote).includes("$120.00"), "the refusal keeps the client fallback");
      assert.ok(
        correction.page.links(correction.element).some((anchor) => anchor.href === `/engagements/${engagement.id}` && visibleText(anchor) === "Cancel"),
        "the refusal keeps the Cancel destination",
      );

      // An omitted control on a partial refusal keeps its stored value, and a
      // conflicting id is a summary-only correction on the URL record's form.
      const partial = await send(server.origin, {
        method: "POST",
        path,
        form: { id: engagement.id, hourlyRate: "12.345" },
      });
      assert.equal(partial.status, 400);
      const partialForm = readForm(partial.body);
      assert.equal(partialForm.value("objectives"), "Grow", "an omitted control keeps its stored value");
      assert.equal(partialForm.value("roundingRule"), "half_hour", "an omitted rule keeps the stored one");
      const conflict = await send(server.origin, {
        method: "POST",
        path,
        form: { id: "engagement-99", name: "Survey" },
      });
      assert.equal(conflict.status, 400, "a conflicting identity is refused");
      const conflictForm = readForm(conflict.body);
      assert.equal(conflictForm.value("id"), engagement.id, "the corrected form posts back the URL record");
      assert.equal(conflictForm.action, path);

      // An archived owning client keeps the notice on the edit card.
      await server.store.setArchived("client", client.id, true);
      const archived = await send(server.origin, { path });
      assert.equal(archived.status, 200, "an archived owning client's edit page still opens");
      assert.match(archived.body, /class="archive-notice" role="status"/, "the archive notice is retained");
      assert.ok(archived.body.includes("hidden through an archived ancestor"), "the notice names the archived ancestor");
      assert.equal(readForm(archived.body).submitLabel, "Save engagement", "the archived edit keeps its primary action");
    } finally {
      await server.close();
    }
  });

  it("shows status as a text badge on detail pages, escaped from stored text", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        status: "active",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        status: "completed",
      });
      for (const [path, status, tone] of [
        [`/engagements/${engagement.id}`, "Active", "success"],
        [`/projects/${project.id}`, "Completed", "success"],
      ] as const) {
        const page = await send(server.origin, { path });
        assert.equal(page.status, 200, path);
        // The status is its own labelled value: one badge carrying both the word
        // a person reads and the tone that word means.
        const fact = readRecord(page.body).fact("Status");
        assert.equal(fact.text, status, path);
        const badge = new Page(fact.value).withAttr("data-tone")[0];
        assert.equal(attrOf(badge, "data-tone"), tone, `${path} badges ${status} as ${tone}`);
        assert.equal(visibleText(badge), status, path);
      }
      // A client page groups its sections and asks the user to choose an
      // engagement before adding work.
      const overview = await send(server.origin, { path: `/clients/${client.id}` });
      assert.equal(overview.status, 200);
      assert.match(overview.body, new RegExp(`href="/engagements/${engagement.id}"`));
      // The client's engagement list carries its one Add engagement action and
      // the linked engagement with its stored status; the page's own reader
      // names the engagement by its linked name and status badge.
      const clientPage = new ClientPage(overview.body);
      assert.equal(clientPage.section("engagements")?.link("Add engagement")?.href, `/clients/${client.id}/engagements/new`);
      const row = clientPage.engagement(engagement.id);
      assert.ok(row !== undefined, "the engagement's own row is read by its id");
      assert.equal(row.name, "Discovery");
      assert.equal(row.href, `/engagements/${engagement.id}`);
      assert.equal(row.status, "Active");
      assert.deepEqual(row.projects.map((project) => [project.name, project.status]), [["Prototype", "Completed"]]);
      assert.deepEqual(row.guidance, [], "a populated engagement prints no missing-project sentence");
    } finally {
      await server.close();
    }
  });

  it("gives every empty client section its own scoped next step", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme" });

      // A client with no engagement: its Engagements section offers its own
      // new-engagement form once, beside the one prerequisite sentence, and its
      // Work and Meetings sections offer the client-restricted choosers.
      const empty = await send(server.origin, { path: `/clients/${client.id}` });
      assert.equal(empty.status, 200);
      const createEngagement = `<a href="/clients/${client.id}/engagements/new" class="secondary-add ui-link">`;
      const emptyEngagements = sectionOf(empty.body, "Engagements");
      assert.ok(emptyEngagements.includes(createEngagement));
      assert.match(
        emptyEngagements,
        /<p>Add an engagement before adding projects\.<\/p>$/,
        "the engagement section states its one prerequisite sentence",
      );
      // The Profile section still leads with its always-present rate row: the
      // unset value and its editor's controls, while its text facts stay empty.
      const emptyProfile = new ClientPage(empty.body);
      assert.deepEqual(emptyProfile.profile, [], "no text profile fact is printed for a blank client");
      const rate = emptyProfile.profileRate;
      assert.ok(rate !== undefined, "the Profile card leads with an Hourly rate row");
      assert.equal(rate!.label, "Hourly rate");
      assert.equal(rate!.value, "Not set");
      assert.equal(rate!.state, "unset");
      assert.equal(rate!.editLabel, "Edit rate");
      assert.equal(rate!.cancelLabel, "Cancel");
      assert.equal(rate!.saveLabel, "Save rate");
      assert.equal(rate!.fieldName, "hourlyRate");
      assert.equal(rate!.fieldValue, "");
      assert.equal(rate!.leadsFacts, true, "the rate row leads whatever text facts follow");
      assert.deepEqual(emptyProfile.section("profile")?.guidance, [], "the profile states no empty-profile sentence");
      // The Work stack keeps its Current tasks and Work items cards, each with
      // its own client-wide filled chooser in its own header, the Work items
      // one beside its counted Show closed switch; the Meetings stack holds
      // Meetings with its quiet Add meeting alone and Decisions with no creation
      // action at all. No empty next-step category card renders.
      const emptyWork = clientWorkFragment(empty.body);
      const emptyTasks = sectionIn(emptyWork, "Current tasks");
      assert.match(emptyTasks, /No current tasks\./);
      assert.equal(anchorLabelled(emptyTasks, "Add task").href, `/new/task?client=${client.id}`);
      const emptyItems = sectionIn(emptyWork, "Work items");
      assert.match(emptyItems, /No open work items\./);
      assert.equal(anchorLabelled(emptyItems, "Add work item").href, `/new/work-item?client=${client.id}`);
      assert.equal(
        (emptyWork.match(/class="secondary-add ui-link"/g) ?? []).length,
        0,
        "the Work stack carries no secondary creation action",
      );
      assert.equal(
        (emptyWork.match(/class="action-primary primary-add ui-link"/g) ?? []).length,
        2,
        "one Add task and one Add work item in the Work stack",
      );
      const emptyMeetings = clientMeetingFragment(empty.body);
      const emptyDecisions = sectionIn(emptyMeetings, "Decisions");
      assert.match(emptyDecisions, /No decisions recorded yet\./);
      assert.ok(!emptyDecisions.includes("/new/work-item"), "Decisions offers no creation action");
      assert.equal(anchorLabelled(sectionIn(emptyMeetings, "Meetings"), "Add meeting").href, `/new/meeting?client=${client.id}`);
      assert.equal(
        (emptyMeetings.match(/class="secondary-add ui-link"/g) ?? []).length,
        1,
        "one Add meeting in the Meetings stack and no work-item action",
      );
      for (const title of ["Open blockers", "Open questions", "Open follow-ups", "Open commitments", "Open waiting items"]) {
        assert.ok(!empty.body.includes(`<h2>${title}</h2>`), title);
        assert.ok(!empty.body.includes(`<h3>${title}</h3>`), title);
      }
      // The meeting history offers the client-restricted meeting chooser.
      const emptyHistory = sectionIn(clientMeetingFragment(empty.body), "Meetings");
      assert.match(emptyHistory, /No meetings recorded yet\./);
      assert.ok(emptyHistory.includes(`href="/new/meeting?client=${client.id}"`));
      assert.ok(!empty.body.includes("/engagements//"));

      // A client with an engagement: the engagement row carries its own scoped
      // new-project form, and its work area keeps the client-wide choosers.
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Discovery" });
      const filled = await send(server.origin, { path: `/clients/${client.id}` });
      assert.equal(filled.status, 200);
      const engagements = sectionOf(filled.body, "Engagements");
      assert.match(engagements, new RegExp(`href="/engagements/${engagement.id}/projects/new" class="secondary-add ui-link">`));
      assert.ok(!engagements.includes(`/engagements//projects/new`));
      assert.ok(!engagements.includes("Add an engagement before adding projects."), "the prerequisite belongs to a client with no engagement");
      const work = clientWorkFragment(filled.body);
      assert.ok(work.includes(`href="/new/task?client=${client.id}" class="action-primary primary-add ui-link">`));
      assert.ok(!work.includes("/tasks/new"));
      assert.ok(!work.includes("/items/new"));
      // The client's one Add work item leads the Work items card's header beside
      // its counted Show closed switch, and is the page's only work-item
      // creation action.
      assert.equal(
        anchorLabelled(sectionIn(work, "Work items"), "Add work item").href,
        `/new/work-item?client=${client.id}`,
        "the client's one Add work item sits in the Work items header",
      );
      const meetingsFragment = clientMeetingFragment(filled.body);
      assert.ok(
        !sectionIn(meetingsFragment, "Decisions").includes("/new/work-item"),
        "Decisions offers no work-item creation action",
      );
      assert.equal(filled.body.split(`href="/new/work-item?client=${client.id}"`).length - 1, 1,
        "exactly one Add work item on the client page");
      assert.ok(!filled.body.includes("/engagements//"));
      // The client's own work lists never open the engagement as if it had been
      // chosen: they keep the client scope.
      for (const fragment of [work, meetingsFragment]) {
        assert.ok(!fragment.includes(`/engagements/${engagement.id}`));
      }
    } finally {
      await server.close();
    }
  });

  it("shows stored statuses in hierarchy lists as escaped text badges", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        status: "on_hold",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        status: "planned",
      });
      const before = JSON.stringify(server.store.snapshot());

      // The client overview's engagement and project lists each show a status
      // badge beside their link, and the project's engagement is named as a
      // link after the badge.
      const overview = await send(server.origin, { path: `/clients/${client.id}` });
      const overviewEngagement = new ClientPage(overview.body).engagement(engagement.id);
      assert.ok(overviewEngagement !== undefined);
      assert.equal(overviewEngagement.name, "Discovery");
      assert.equal(overviewEngagement.status, "On hold");
      assert.deepEqual(
        overviewEngagement.projects.map((project) => [project.name, project.status]),
        [["Prototype", "Planned"]],
      );
      // readable label a person can read.
      assert.ok(
        !readableText(overview.body).includes("on_hold"),
        "the stored value stays behind the badge label",
      );
      // The engagement page's project list shows the status badge too, once.
      const engagementPage = await send(server.origin, { path: `/engagements/${engagement.id}` });
      const engagementRecord = readRecord(engagementPage.body);
      const projectRow = engagementRecord.section("Projects").rows[0];
      // The Prototype link keeps its exact project destination, and its own
      // Projects row carries one badge: the word Planned in the neutral tone.
      assert.equal(projectRow.id, project.id);
      assert.equal(projectRow.title, "Prototype");
      assert.equal(projectRow.detailHref, `/projects/${project.id}`);
      const rowElement = engagementRecord.page.elements.find(
        (element) => attrOf(element, "data-record-id") === project.id,
      )!;
      const rowBadges = engagementRecord.page
        .within(rowElement, "data-tone")
        .map((element) => [visibleText(element), attrOf(element, "data-tone")]);
      assert.deepEqual(rowBadges, [["Planned", "neutral"]], "the project's own row badges Planned once, as neutral");
      assert.equal(engagementRecord.section("Projects").rows.length, 1);
      // Reading the page stores nothing: the snapshot is unchanged.
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("keeps omitted edit fields in the correction form and resubmits it", async () => {
    const server = await running();
    try {
      const profile = {
        name: "Acme",
        background: "a background",
        contacts: "a contact",
        stakeholders: "a stakeholder",
        requirements: "a requirement",
        objectives: "old objectives",
      };
      const client = await server.store.createClient(profile);
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        objectives: "engagement objectives",
        status: "active",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        objectives: "project objectives",
        status: "planned",
      });

      // Each edit submits only a name (and an invalid one). The correction form
      // must repopulate every omitted control from the stored record, so the
      // browser resubmits the whole record, not blanks.
      const cases: {
        path: string;
        expected: Record<string, string>;
        name: string;
      }[] = [
        {
          path: `/clients/${client.id}/edit`,
          name: "Acme again",
          expected: profile,
        },
        {
          path: `/engagements/${engagement.id}/edit`,
          name: "Discovery again",
          expected: { name: "Discovery", objectives: "engagement objectives", status: "active" },
        },
        {
          path: `/projects/${project.id}/edit`,
          name: "Prototype again",
          expected: { name: "Prototype", objectives: "project objectives", status: "planned" },
        },
      ];
      for (const item of cases) {
        const id = item.path.split("/")[2];
        const before = JSON.stringify(server.store.snapshot());
        const invalid = await send(server.origin, {
          method: "POST",
          path: item.path,
          form: { id, name: "   " },
        });
        assert.equal(invalid.status, 400, item.path);
        assert.match(String(invalid.headers["content-type"]), /^text\/html/, item.path);
        assert.match(invalid.body, /role="alert"/, item.path);
        // The rendered form is a correction form posting back to the record.
        const { action, controls } = parseForm(invalid.body);
        assert.equal(action, item.path, item.path);
        assert.equal(controls.get("id"), id, item.path);
        for (const [field, value] of Object.entries(item.expected)) {
          // The invalid name keeps the submitted (blank) value for correction,
          // every omitted field shows the stored value instead of blank.
          assert.equal(controls.get(field), field === "name" ? "   " : value, `${item.path} ${field}`);
        }
        // Nothing was written by the refused edit.
        assert.equal(JSON.stringify(server.store.snapshot()), before, item.path);

        // Correct and resubmit to the action the rendered form carries.
        controls.set("name", item.name);
        const corrected = await send(server.origin, {
          method: "POST",
          path: action,
          form: Object.fromEntries(controls),
        });
        assert.equal(redirectTarget(corrected), `/${item.path.split("/")[1]}/${id}`, item.path);
      }

      // The resubmissions kept every field, because the omitted controls were
      // never blanked.
      const snapshot = server.store.snapshot();
      assert.deepEqual({ ...snapshot.clients[0] }, { ...client, name: "Acme again" });
      assert.equal(snapshot.engagements[0].name, "Discovery again");
      assert.equal(snapshot.engagements[0].objectives, "engagement objectives");
      assert.equal(snapshot.engagements[0].status, "active");
      assert.equal(snapshot.projects[0].name, "Prototype again");
      assert.equal(snapshot.projects[0].objectives, "project objectives");
      assert.equal(snapshot.projects[0].status, "planned");
    } finally {
      await server.close();
    }
  });

  it("keeps an identity refusal in the summary even when it quotes a visible field name", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme", background: "old" });
      const before = JSON.stringify(server.store.snapshot());

      // The message names the identity (`submitted client id`), and the value
      // it quotes is a visible field name (background). That quoted word is not
      // a field reference: the refusal stays in the summary and no visible
      // control is marked invalid.
      const reply = await send(server.origin, {
        method: "POST",
        path: `/clients/${client.id}/edit`,
        form: { id: "background", name: "Renamed", background: "new background" },
      });
      assert.equal(reply.status, 400);
      assert.match(reply.body, /The submitted client id does not match this URL/);
      assert.equal((reply.body.match(/aria-invalid="true"/g) ?? []).length, 0);
      assert.equal(invalidControl(reply.body, "background"), null);
      assert.equal(invalidControl(reply.body, "name"), null);
      // The correction keeps every submitted visible value.
      const form = parseForm(reply.body);
      assert.equal(form.action, `/clients/${client.id}/edit`);
      assert.equal(form.controls.get("name"), "Renamed");
      assert.equal(form.controls.get("background"), "new background");
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("corrects a conflicting submitted identity on a form for the URL record", async () => {
    const server = await running();
    try {
      const first = await server.store.createClient({
        name: "First",
        background: "first background",
        objectives: "first objectives",
      });
      const second = await server.store.createClient({ name: "Second" });
      const before = JSON.stringify(server.store.snapshot());
      const conflict = await send(server.origin, {
        method: "POST",
        path: `/clients/${first.id}/edit`,
        form: { id: second.id, name: "Corrected name" },
      });
      // The conflict is invalid input, shown as a correctable form, not plain text.
      assert.equal(conflict.status, 400);
      assert.match(String(conflict.headers["content-type"]), /^text\/html/);
      assert.match(conflict.body, /role="alert"/);
      assert.match(conflict.body, /does not match this URL/);
      // The rendered form targets the record in the URL and keeps the
      // editable values; its extracted action is used for the resubmission.
      const { action, controls } = parseForm(conflict.body);
      assert.equal(action, `/clients/${first.id}/edit`);
      assert.equal(controls.get("id"), first.id);
      assert.equal(controls.get("name"), "Corrected name");
      assert.equal(controls.get("background"), "first background");
      assert.equal(controls.get("objectives"), "first objectives");
      assert.equal(JSON.stringify(server.store.snapshot()), before);

      // Submitting the rendered form saves the URL record, not the other one.
      const saved = await send(server.origin, {
        method: "POST",
        path: action,
        form: Object.fromEntries(controls),
      });
      assert.equal(redirectTarget(saved), `/clients/${first.id}`);
      const snapshot = server.store.snapshot();
      assert.equal(snapshot.clients[0].name, "Corrected name");
      assert.equal(snapshot.clients[0].background, "first background");
      assert.equal(snapshot.clients[1].name, "Second");

      // The same rule for engagements and projects.
      const engagement = await server.store.createEngagement({
        clientId: first.id,
        name: "Discovery",
        objectives: "engagement objectives",
        status: "active",
      });
      const otherEngagement = await server.store.createEngagement({ clientId: first.id, name: "Other" });
      const badEngagement = await send(server.origin, {
        method: "POST",
        path: `/engagements/${engagement.id}/edit`,
        form: { id: otherEngagement.id, objectives: "new objectives" },
      });
      assert.equal(badEngagement.status, 400);
      assert.match(String(badEngagement.headers["content-type"]), /^text\/html/);
      assert.match(badEngagement.body, /role="alert"/);
      const badEngagementForm = parseForm(badEngagement.body);
      assert.equal(badEngagementForm.action, `/engagements/${engagement.id}/edit`);
      const engagementControls = badEngagementForm.controls;
      assert.equal(engagementControls.get("id"), engagement.id);
      assert.equal(engagementControls.get("objectives"), "new objectives");
      assert.equal(engagementControls.get("status"), "active");
      // Invalid input changes nothing: the URL record and the submitted record
      // still hold their names and the URL record keeps its objectives.
      const afterBadEngagement = server.store.snapshot();
      assert.equal(
        afterBadEngagement.engagements.find((e) => e.id === otherEngagement.id)?.name,
        "Other",
      );
      assert.equal(
        afterBadEngagement.engagements.find((e) => e.id === engagement.id)?.objectives,
        "engagement objectives",
      );
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        objectives: "project objectives",
        status: "planned",
      });
      const otherProject = await server.store.createProject({ engagementId: engagement.id, name: "Other project" });
      const badProject = await send(server.origin, {
        method: "POST",
        path: `/projects/${project.id}/edit`,
        form: { id: otherProject.id, status: "completed" },
      });
      assert.equal(badProject.status, 400);
      assert.match(String(badProject.headers["content-type"]), /^text\/html/);
      assert.match(badProject.body, /role="alert"/);
      const badProjectForm = parseForm(badProject.body);
      assert.equal(badProjectForm.action, `/projects/${project.id}/edit`);
      const projectControls = badProjectForm.controls;
      assert.equal(projectControls.get("id"), project.id);
      assert.equal(projectControls.get("name"), "Prototype");
      assert.equal(projectControls.get("objectives"), "project objectives");
      assert.equal(projectControls.get("status"), "completed");
      // Invalid input changes nothing: the other project keeps its name and
      // the URL project keeps its planned status.
      const afterBadProject = server.store.snapshot();
      assert.equal(
        afterBadProject.projects.find((p) => p.id === otherProject.id)?.name,
        "Other project",
      );
      assert.equal(afterBadProject.projects.find((p) => p.id === project.id)?.status, "planned");
      // Correcting and resubmitting the rendered engagement form saves the
      // record the URL names, not the submitted id.
      const correctedEngagement = await send(server.origin, {
        method: "POST",
        path: badEngagementForm.action,
        form: Object.fromEntries(engagementControls),
      });
      assert.equal(redirectTarget(correctedEngagement), `/engagements/${engagement.id}`);
      const correctedProject = await send(server.origin, {
        method: "POST",
        path: badProjectForm.action,
        form: Object.fromEntries(projectControls),
      });
      assert.equal(redirectTarget(correctedProject), `/projects/${project.id}`);
      const after = server.store.snapshot();
      assert.equal(after.engagements.find((e) => e.id === otherEngagement.id)?.name, "Other");
      assert.equal(after.engagements.find((e) => e.id === otherEngagement.id)?.objectives, "");
      assert.equal(after.projects.find((p) => p.id === otherProject.id)?.name, "Other project");
      assert.equal(after.projects.find((p) => p.id === otherProject.id)?.status, "planned");
      assert.equal(after.engagements.find((e) => e.id === engagement.id)?.objectives, "new objectives");
      assert.equal(after.projects.find((p) => p.id === project.id)?.status, "completed");
    } finally {
      await server.close();
    }
  });

  it("edits the record named by its URL and rejects a conflicting submitted id", async () => {
    const server = await running();
    try {
      const first = await server.store.createClient({ name: "First" });
      const second = await server.store.createClient({ name: "Second" });
      const before = JSON.stringify(server.store.snapshot());
      // Posting another record's id to this record's edit URL is refused, and
      // no record is changed.
      const conflict = await send(server.origin, {
        method: "POST",
        path: `/clients/${first.id}/edit`,
        form: { id: second.id, name: "Hijacked" },
      });
      assert.equal(conflict.status, 400);
      assert.equal(JSON.stringify(server.store.snapshot()), before);

      // Without a submitted id, the URL still names the target.
      const edited = await send(server.origin, {
        method: "POST",
        path: `/clients/${first.id}/edit`,
        form: { name: "First edited" },
      });
      assert.equal(redirectTarget(edited), `/clients/${first.id}`);
      const snapshot = server.store.snapshot();
      assert.equal(snapshot.clients[0].name, "First edited");
      assert.equal(snapshot.clients[1].name, "Second");

      // The same rule holds for engagements and projects.
      const engagement = await server.store.createEngagement({ clientId: first.id, name: "E" });
      const otherEngagement = await server.store.createEngagement({ clientId: first.id, name: "E2" });
      const badEngagement = await send(server.origin, {
        method: "POST",
        path: `/engagements/${engagement.id}/edit`,
        form: { id: otherEngagement.id, name: "X" },
      });
      assert.equal(badEngagement.status, 400);
      const project = await server.store.createProject({ engagementId: engagement.id, name: "P" });
      const otherProject = await server.store.createProject({ engagementId: engagement.id, name: "P2" });
      const badProject = await send(server.origin, {
        method: "POST",
        path: `/projects/${project.id}/edit`,
        form: { id: otherProject.id, name: "X" },
      });
      assert.equal(badProject.status, 400);
      const after = server.store.snapshot();
      assert.equal(after.engagements.find((e) => e.id === otherEngagement.id)?.name, "E2");
      assert.equal(after.projects.find((p) => p.id === otherProject.id)?.name, "P2");
    } finally {
      await server.close();
    }
  });

  it("keeps omitted fields when an edit supplies only some of them", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({
        name: "Acme",
        background: "b",
        contacts: "c",
        stakeholders: "s",
        requirements: "r",
        objectives: "o",
      });
      const engagement = await server.store.createEngagement({
        clientId: client.id,
        name: "Discovery",
        objectives: "keep objectives",
        status: "active",
      });
      const project = await server.store.createProject({
        engagementId: engagement.id,
        name: "Prototype",
        objectives: "keep project objectives",
        status: "on_hold",
      });

      // A name-only client edit changes only the name.
      const nameOnly = await send(server.origin, {
        method: "POST",
        path: `/clients/${client.id}/edit`,
        form: { name: "Renamed" },
      });
      assert.equal(redirectTarget(nameOnly), `/clients/${client.id}`);
      const storedClient = server.store.snapshot().clients[0];
      assert.equal(storedClient.name, "Renamed");
      assert.equal(storedClient.background, "b");
      assert.equal(storedClient.contacts, "c");
      assert.equal(storedClient.stakeholders, "s");
      assert.equal(storedClient.requirements, "r");
      assert.equal(storedClient.objectives, "o");

      // An objectives-only engagement edit keeps its name and status.
      const objectivesOnly = await send(server.origin, {
        method: "POST",
        path: `/engagements/${engagement.id}/edit`,
        form: { objectives: "new objectives" },
      });
      assert.equal(redirectTarget(objectivesOnly), `/engagements/${engagement.id}`);
      let storedEngagement = server.store.snapshot().engagements[0];
      assert.equal(storedEngagement.objectives, "new objectives");
      assert.equal(storedEngagement.name, "Discovery");
      assert.equal(storedEngagement.status, "active");

      // A status-only edit keeps the project's other fields.
      const statusOnly = await send(server.origin, {
        method: "POST",
        path: `/projects/${project.id}/edit`,
        form: { status: "completed" },
      });
      assert.equal(redirectTarget(statusOnly), `/projects/${project.id}`);
      const storedProject = server.store.snapshot().projects[0];
      assert.equal(storedProject.status, "completed");
      assert.equal(storedProject.name, "Prototype");
      assert.equal(storedProject.objectives, "keep project objectives");

      // An explicitly empty status is invalid input: it is refused, not
      // defaulted, and nothing is changed.
      const before = JSON.stringify(server.store.snapshot());
      const emptyStatus = await send(server.origin, {
        method: "POST",
        path: `/engagements/${engagement.id}/edit`,
        form: { status: "" },
      });
      assert.equal(emptyStatus.status, 400);
      assert.match(emptyStatus.body, /role="alert"/);
      assert.match(emptyStatus.body, /<li>Choose a valid status<\/li>/);
      // The explicitly empty status is retained as the selected option, not
      // silently replaced by the first valid status.
      assert.match(emptyStatus.body, /<option value="" selected>\(not a valid choice\)<\/option>/);
      assert.match(emptyStatus.body, new RegExp(`type="hidden" name="id" value="${engagement.id}"`));
      assert.equal(JSON.stringify(server.store.snapshot()), before);
      storedEngagement = server.store.snapshot().engagements[0];
      assert.equal(storedEngagement.status, "active");
    } finally {
      await server.close();
    }
  });

  it("shows a missing-record error for an unknown id", async () => {
    const server = await running();
    try {
      for (const path of ["/clients/client-99", "/engagements/engagement-99", "/projects/project-99"]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 404, path);
        assert.match(reply.body, /Not found/);
      }
    } finally {
      await server.close();
    }
  });

  it("escapes hostile text in the client list, details and edit forms", async () => {
    const server = await running();
    try {
      const hostile = '<script>alert("x")</script>&';
      const created = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { name: hostile, background: hostile, objectives: hostile },
      });
      const target = redirectTarget(created);
      for (const path of ["/clients", target, `${target}/edit`]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 200, path);
        assertNoRaw(reply.body, hostile);
        assert.ok(containsEscaped(reply.body, hostile), path);
      }
    } finally {
      await server.close();
    }
  });

  it("rejects an edit for a record that is missing without mutating", async () => {
    const server = await running();
    try {
      const before = JSON.stringify(server.store.snapshot());
      const reply = await send(server.origin, {
        method: "POST",
        path: "/clients/client-99/edit",
        form: { id: "client-99", ...fullProfile() },
      });
      assert.equal(reply.status, 404);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("refuses POST where only GET is registered, without invoking a handler", async () => {
    const server = await running();
    try {
      const before = JSON.stringify(server.store.snapshot());
      for (const path of ["/clients", "/clients/client-1", "/engagements/engagement-1"]) {
        const reply = await send(server.origin, { method: "POST", path, form: { name: "x" } });
        assert.equal(reply.status, 405, path);
      }
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("refuses unregistered paths and keeps POST-only endpoints method-guarded", async () => {
    const server = await running();
    try {
      // A path the hierarchy matcher does not know is a plain 404.
      for (const path of ["/unknown", "/clients/", "/clients/client-1/other"]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 404, path);
      }
      // The collection new endpoints are POST-only; GET is refused by the
      // shell before any handler runs, and the store is untouched.
      const before = JSON.stringify(server.store.snapshot());
      for (const path of ["/engagements/new", "/projects/new"]) {
        const reply = await send(server.origin, { path });
        assert.equal(reply.status, 405, path);
        assert.equal(reply.headers.allow, "GET, POST", path);
      }
      // A same-origin POST to a path with no POST route is refused too.
      const childNew = await send(server.origin, {
        method: "POST",
        path: "/clients/client-99/engagements/new",
        form: { name: "x" },
      });
      assert.equal(childNew.status, 405);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("keeps the Host check ahead of hierarchy dispatch", async () => {
    const server = await running();
    try {
      // A foreign Host is refused before the hierarchy path is matched, so a
      // handler that would mutate never runs.
      const before = JSON.stringify(server.store.snapshot());
      const reply = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        host: "evil.example",
        form: { name: "x" },
      });
      assert.equal(reply.status, 403);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });

  it("keeps the Host/Origin check on hierarchy routes", async () => {
    const server = await running();
    try {
      // A foreign Origin on a POST is refused before any handler runs.
      const before = JSON.stringify(server.store.snapshot());
      const foreign = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        origin: "http://evil.example",
        form: { name: "x" },
      });
      assert.equal(foreign.status, 403);
      assert.equal(JSON.stringify(server.store.snapshot()), before);
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy pages link to their boards", () => {
  it("offers a board link on the client, engagement and project pages", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
      const project = await server.store.createProject({ engagementId: engagement.id, name: "Project" });
      const clientPage = await send(server.origin, { path: `/clients/${client.id}` });
      // The client board entry is one structural link carrying the board glyph,
      // the readable label and the forward arrow, with the client's own board
      // as its destination.
      const board = new ClientPage(clientPage.body).boardLink;
      assert.equal(board?.label, "Client board");
      assert.equal(board?.href, `/clients/${client.id}/kanban`);
      assert.equal(board?.before, 1, "a decorative graphic precedes the label");
      assert.equal(board?.after, 1, "a decorative graphic follows the label");
      const boardPage = await send(server.origin, { path: board?.href ?? "" });
      assert.equal(boardPage.status, 200, "the board destination serves the client's board");
      assert.ok(boardPage.body.includes(escapeHtml(client.name)), "the board is scoped to this client");
      const engagementPage = await send(server.origin, { path: `/engagements/${engagement.id}` });
      assert.match(engagementPage.body, new RegExp(`href="/engagements/${engagement.id}/kanban" class="ui-link">Engagement board</a>`));
      const projectPage = await send(server.origin, { path: `/projects/${project.id}` });
      assert.match(projectPage.body, new RegExp(`href="/projects/${project.id}/kanban" class="ui-link">Project board</a>`));
    } finally {
      await server.close();
    }
  });

  it("lists a waiting task in the client's current-task section", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Acme" });
      const engagement = await server.store.createEngagement({ clientId: client.id, name: "Delivery" });
      const waiting = await server.store.createTask({
        clientId: client.id,
        engagementId: engagement.id,
        title: "Waiting work",
        status: "waiting",
      });
      const overview = await send(server.origin, { path: `/clients/${client.id}` });
      assert.equal(overview.status, 200);
      const heading = escapeHtml("Current tasks");
      const start = overview.body.indexOf(`<h2>${heading}</h2>`);
      assert.ok(start >= 0, "the current-task group has its own heading");
      const section = overview.body.slice(start, overview.body.indexOf("</section>", start));
      assert.match(section, new RegExp(`href="/tasks/${waiting.id}"`));
      assert.match(section, /<span class="badge badge-warning" data-tone="warning">Waiting<\/span>/);
    } finally {
      await server.close();
    }
  });
});

describe("hierarchy route matching", () => {
  it("registers the canonical list and detail routes plus explicit forms", async () => {
    const store = await openStore(tempDir());
    try {
      const routes = registerRoutes(store);
      assert.ok(routes.hierarchy !== undefined);
      const match = routes.hierarchy.match;
      assert.deepEqual(match("/clients"), { pattern: "/clients", id: "" });
      assert.deepEqual(match("/clients/client-1"), { pattern: "/clients/:id", id: "client-1" });
      assert.deepEqual(match("/clients/client-1/edit"), { pattern: "/clients/:id/edit", id: "client-1" });
      assert.deepEqual(match("/clients/new"), { pattern: "/clients/new", id: "" });
      assert.deepEqual(match("/engagements/engagement-1"), { pattern: "/engagements/:id", id: "engagement-1" });
      assert.deepEqual(match("/engagements/new"), { pattern: "/engagements/new", id: "" });
      assert.deepEqual(match("/engagements/engagement-1/projects/new"), { pattern: "/engagements/:id/projects/new", id: "engagement-1" });
      assert.deepEqual(match("/clients/client-1/engagements/new"), { pattern: "/clients/:id/engagements/new", id: "client-1" });
      assert.deepEqual(match("/projects/project-1"), { pattern: "/projects/:id", id: "project-1" });
      assert.deepEqual(match("/projects/new"), { pattern: "/projects/new", id: "" });
      // The canonical hierarchy matcher names only hierarchy paths; a board
      // path is matched earlier, by the board table.
      for (const path of ["/kanban", "/tasks/task-1/move"]) {
        assert.equal(matchHierarchyPath(path), null, path);
      }
      // Paths outside the hierarchy patterns are not matched.
      for (const path of ["/", "/health", "/unknown", "/clients/", "/clients/client-1/other"]) {
        assert.equal(match(path), null, path);
      }
    } finally {
      await store.close();
    }
  });

  it("derives the canonical URL from the same origin helper", () => {
    assert.equal(canonicalOrigin(3000).origin, "http://127.0.0.1:3000");
    assert.equal(new URL(`http://127.0.0.1:${DEFAULT_PORT}`).origin, canonicalOrigin(DEFAULT_PORT).origin);
  });

  it("reports a missing record error type from a detail lookup", async () => {
    const store = await openStore(tempDir());
    try {
      const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
      try {
        const reply = await send(server.origin, { path: "/engagements/missing" });
        assert.equal(reply.status, 404);
      } finally {
        await server.close();
      }
      // The store itself raises MissingRecordError; the route maps it to 404.
      await assert.rejects(store.updateEngagement("engagement-99", { name: "x" }), MissingRecordError);
    } finally {
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Same-named active clients: the directory and the shared shortcuts both
// disambiguate with a stable, id-derived reference, and drop it again once the
// collision is gone (archived clients are not in the visible list).
// ---------------------------------------------------------------------------
describe("hierarchy pages: colliding client names", () => {
  const NAME = "Northwind Advisory";

  async function fourClients(server: Awaited<ReturnType<typeof running>>) {
    for (let n = 1; n <= 4; n += 1) {
      const client = await server.store.createClient({ name: NAME });
      assert.equal(client.id, `client-${n}`);
    }
  }

  it("labels every same-named client in the directory and in the shortcuts", async () => {
    const server = await running();
    try {
      await fourClients(server);
      const reply = await send(server.origin, { path: "/clients" });
      assert.equal(reply.status, 200, reply.body);

      const expected = [
        [`${NAME} (Client #1)`, "/clients/client-1"],
        [`${NAME} (Client #2)`, "/clients/client-2"],
        [`${NAME} (Client #3)`, "/clients/client-3"],
        [`${NAME} (Client #4)`, "/clients/client-4"],
      ] as const;

      const collection = readCollection(reply.body, "clients");
      assert.deepEqual(collection.ids, ["client-1", "client-2", "client-3", "client-4"]);
      assert.deepEqual(
        collection.ids.map((id) => {
          const row = collection.row(id)!;
          assert.equal(row.links.length, 1, "each directory row links to its own client");
          return [row.links[0].label, row.links[0].href];
        }),
        expected,
        "the directory distinguishes the four rows in stored order",
      );
      for (const [index, id] of collection.ids.entries()) {
        const row = collection.row(id)!;
        assert.ok(row.titleElement !== undefined, "the row title is one anchor");
        assert.equal(visibleText(row.titleElement), expected[index][0]);
      }

      const shell = readShell(reply.body);
      const copies = shell.copies();
      assert.equal(copies.length, 2, "one visible copy per presentation");
      for (const copy of copies) {
        assert.equal(copy.shortcutTitle, "Client shortcuts");
        assert.deepEqual(
          copy.shortcuts.map((link) => [link.label, link.href]),
          expected,
          `the ${copy.name} copy distinguishes the four shortcuts in stored order`,
        );
        assert.deepEqual(
          copy.shortcuts.filter((link) => link.current === "location"),
          [],
          "the directory itself is no client's detail page",
        );
      }
    } finally {
      await server.close();
    }
  });

  it("drops the archived client from both lists and leaves a new unique name plain", async () => {
    const server = await running();
    try {
      await fourClients(server);
      await server.store.setArchived("client", "client-2", true);
      const harbor = await server.store.createClient({ name: "Harbor" });
      assert.equal(harbor.id, "client-5");

      const reply = await send(server.origin, { path: "/clients" });
      assert.equal(reply.status, 200, reply.body);
      const expected = [
        [`${NAME} (Client #1)`, "/clients/client-1"],
        [`${NAME} (Client #3)`, "/clients/client-3"],
        [`${NAME} (Client #4)`, "/clients/client-4"],
        ["Harbor", "/clients/client-5"],
      ] as const;

      const collection = readCollection(reply.body, "clients");
      assert.deepEqual(collection.ids, ["client-1", "client-3", "client-4", "client-5"]);
      assert.deepEqual(
        collection.ids.map((id) => {
          const row = collection.row(id)!;
          return [row.links[0].label, row.links[0].href];
        }),
        expected,
        "an archived client does not keep a surviving collision numbered, and a unique name stays plain",
      );

      for (const copy of readShell(reply.body).copies()) {
        assert.deepEqual(
          copy.shortcuts.map((link) => [link.label, link.href]),
          expected,
          `the ${copy.name} copy matches the directory`,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("keeps a unique active client's plain name and escapes it once", async () => {
    const server = await running();
    try {
      await server.store.createClient({ name: "Northwind <&> Advisory" });
      const reply = await send(server.origin, { path: "/clients" });
      assert.equal(reply.status, 200, reply.body);
      const collection = readCollection(reply.body, "clients");
      assert.deepEqual(collection.row("client-1")!.links, [
        { label: "Northwind <&> Advisory", href: "/clients/client-1" },
      ]);
      for (const copy of readShell(reply.body).copies()) {
        assert.deepEqual(
          copy.shortcuts.map((link) => [link.label, link.href]),
          [["Northwind <&> Advisory", "/clients/client-1"]],
        );
      }
      assert.ok(!reply.body.includes("Northwind <&>"), "the raw name is escaped at render time");
    } finally {
      await server.close();
    }
  });
});

describe("client record forms: the hourly rate, the shared card and the footer", () => {
  it("adds Birch Studio with a rate, shows it to two decimals and refuses a three-decimal edit (D1)", async () => {
    const server = await running();
    try {
      const created = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { name: "Birch Studio", hourlyRate: "120" },
      });
      assert.equal(created.status, 303, "Add client redirects to the new client");
      const location = redirectTarget(created);
      assert.equal(location, "/clients/client-1");
      assert.equal(server.store.snapshot().clients[0]?.hourlyRate, 120, "the rate is stored as a number");

      // The edit form opens with the rate shown to two decimal places.
      const editPage = await send(server.origin, { path: location + "/edit" });
      assert.equal(editPage.status, 200);
      const editForm = readForm(editPage.body);
      assert.equal(editForm.control("hourlyRate")!.value, "120.00", "the edit shows 120.00");
      assert.equal(editForm.submitLabel, "Save client");
      assert.deepEqual(editForm.legends, ["Client details"]);

      const before = JSON.stringify(server.store.snapshot());
      const activity = await send(server.origin, { path: "/" });
      assert.equal(activity.status, 200);
      const refused = await send(server.origin, {
        method: "POST",
        path: location + "/edit",
        form: { id: "client-1", name: "Birch Studio", hourlyRate: "12.345", contacts: "Mira" },
      });
      assert.equal(refused.status, 400, "a three-decimal rate is refused");
      assert.equal(JSON.stringify(server.store.snapshot()), before, "the refusal changed nothing, activity included");
      const correction = readForm(refused.body);
      // The submitted strings stay authoritative on refusal, and the rate
      // precision error is associated with the rate control.
      assert.equal(correction.control("hourlyRate")!.value, "12.345");
      assert.equal(correction.control("contacts")!.value, "Mira");
      assert.equal(correction.control("hourlyRate")!.invalid, true);
      assert.match(
        correction.message("hourlyRate"),
        /Hourly rate \(\$\) must be a nonnegative dollar amount with at most two decimal places/,
      );
      assert.deepEqual(correction.values.id, "client-1", "the fixed identity still targets the URL record");
      assert.equal(server.store.snapshot().clients[0]?.hourlyRate, 120, "the stored rate is still 120");

      // Correcting the rate to blank clears it and keeps contacts: the corrected
      // form itself carries Mira, so resubmitting its own values proves the
      // stored contacts survive the correction page and not just the first POST.
      assert.equal(correction.values.contacts, "Mira", "the correction form carries the submitted contacts");
      const saved = await send(server.origin, {
        method: "POST",
        path: correction.action,
        form: { ...correction.values, hourlyRate: "" },
      });
      assert.equal(saved.status, 303);
      assert.equal(redirectTarget(saved), location);
      const stored = server.store.snapshot().clients[0]!;
      assert.equal(stored.hourlyRate, undefined, "a blank edit clears the rate");
      assert.equal(stored.contacts, "Mira", "the rest of the profile is kept");
      const reopened = readForm((await send(server.origin, { path: location + "/edit" })).body);
      assert.equal(reopened.control("hourlyRate")!.value, "", "an unset rate opens blank");
    } finally {
      await server.close();
    }
  });

  it("accepts blank and zero creation, trimmed fractional input, and preserves an omitted edit rate", async () => {
    const server = await running();
    try {
      const blank = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { name: "Blank Rate", hourlyRate: "   " },
      });
      assert.equal(blank.status, 303, "blank creation is accepted");
      assert.equal(redirectTarget(blank), "/clients/client-1");
      assert.equal(server.store.snapshot().clients[0]!.hourlyRate, undefined, "blank creation leaves the rate unset");

      const zero = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { name: "Zero Rate", hourlyRate: "0" },
      });
      assert.equal(zero.status, 303);
      assert.equal(server.store.snapshot().clients[1]!.hourlyRate, 0, "zero is a real rate");
      const zeroEdit = readForm((await send(server.origin, { path: "/clients/client-2/edit" })).body);
      assert.equal(zeroEdit.control("hourlyRate")!.value, "0.00", "zero opens as 0.00");

      const fractional = await send(server.origin, {
        method: "POST",
        path: "/clients/new",
        form: { name: "Fractional", hourlyRate: " 75.5 " },
      });
      assert.equal(fractional.status, 303, "trimmed fractional input is accepted");
      assert.equal(server.store.snapshot().clients[2]!.hourlyRate, 75.5);
      const fractionalEdit = readForm((await send(server.origin, { path: "/clients/client-3/edit" })).body);
      assert.equal(fractionalEdit.control("hourlyRate")!.value, "75.50");

      // An edit that omits the rate keeps the stored one.
      const omitted = await send(server.origin, {
        method: "POST",
        path: "/clients/client-3/edit",
        form: { id: "client-3", name: "Fractional renamed" },
      });
      assert.equal(omitted.status, 303);
      assert.equal(server.store.snapshot().clients[2]!.hourlyRate, 75.5, "an omitted rate is preserved");
      assert.equal(server.store.snapshot().clients[2]!.name, "Fractional renamed");
    } finally {
      await server.close();
    }
  });

  it("refuses malformed, negative and nonfinite rates while preserving the submitted text", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Rate Guard", hourlyRate: 90 });
      for (const bad of ["abc", "-5", "1e3", "12.345", "Infinity", "NaN", "12,50"]) {
        const before = JSON.stringify(server.store.snapshot());
        const reply = await send(server.origin, {
          method: "POST",
          path: `/clients/${client.id}/edit`,
          form: { id: client.id, name: "Rate Guard", hourlyRate: bad },
        });
        assert.equal(reply.status, 400, `${JSON.stringify(bad)} is refused`);
        assert.equal(JSON.stringify(server.store.snapshot()), before, `${JSON.stringify(bad)} wrote nothing`);
        const form = readForm(reply.body);
        assert.equal(form.control("hourlyRate")!.value, bad, `${JSON.stringify(bad)} stays visible exactly as submitted`);
        assert.equal(form.control("hourlyRate")!.invalid, true, `${JSON.stringify(bad)} marks its control invalid`);
        assert.match(form.message("hourlyRate"), /nonnegative dollar amount/);
        assert.equal(form.submitLabel, "Save client");
      }
      // Whitespace around a refused value is kept verbatim too.
      const spaced = await send(server.origin, {
        method: "POST",
        path: `/clients/${client.id}/edit`,
        form: { id: client.id, name: "Rate Guard", hourlyRate: " 12.345 " },
      });
      assert.equal(spaced.status, 400);
      assert.equal(readForm(spaced.body).control("hourlyRate")!.value, " 12.345 ");
      assert.equal(server.store.snapshot().clients[0]!.hourlyRate, 90);
    } finally {
      await server.close();
    }
  });

  it("keeps the fixed identity and shows the archive-derived Status in a disabled indication", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({ name: "Fixed Identity" });
      // A conflicting id is refused on the URL record's own form.
      const conflict = await send(server.origin, {
        method: "POST",
        path: `/clients/${client.id}/edit`,
        form: { id: "client-99", name: "Fixed Identity", hourlyRate: "50" },
      });
      assert.equal(conflict.status, 400, "a conflicting identity is refused");
      const conflictForm = readForm(conflict.body);
      assert.equal(conflictForm.values.id, client.id, "the corrected form posts back the URL record");
      assert.equal(conflictForm.action, `/clients/${client.id}/edit`);

      // The active edit page shows one disabled, unnamed Status indication
      // reading Active, and it is never submitted.
      const activePage = await send(server.origin, { path: `/clients/${client.id}/edit` });
      const active = readForm(activePage.body);
      // Status is a disabled, unnamed select, so it shows the lifecycle word
      // without ever becoming a submitted field.
      const statusSelect = activePage.body.match(/<select id="field-status" disabled>([\s\S]*?)<\/select>/);
      assert.ok(statusSelect !== null, "the card carries one disabled Status select");
      assert.ok(statusSelect![0].includes("<option selected>Active</option>"), "the active edit reads Active");
      assert.ok(!Object.hasOwn(active.values, "status"), "no status value is submitted");
      assert.ok(!/name="status"/.test(activePage.body), "Status carries no name");
      // The footer Cancel links to the encoded client detail on edit.
      const cancel = (document: string): string | undefined =>
        /<a href="([^"]+)" class="action-secondary ui-link">Cancel<\/a>/.exec(document)?.[1];
      assert.equal(cancel(activePage.body), `/clients/${client.id}`, "edit Cancel leads to the client detail");
      // The add form's Cancel leads to the list.
      const addPage = await send(server.origin, { path: "/clients/new" });
      assert.equal(cancel(addPage.body), "/clients", "add Cancel leads to the client list");
      const addShell = readShell(addPage.body);
      assert.deepEqual(addShell.headings(), ["Add client"], "the create heading reads Add client");

      // Archive the client: the edit form derives Archived and keeps the notice.
      await server.store.setArchived("client", client.id, true);
      const archivedPage = await send(server.origin, { path: `/clients/${client.id}/edit` });
      assert.equal(archivedPage.status, 200, "an archived client's edit page still opens");
      const archivedSelect = archivedPage.body.match(/<select id="field-status" disabled>([\s\S]*?)<\/select>/);
      assert.ok(archivedSelect !== null, "the archived edit still carries the disabled Status select");
      assert.ok(archivedSelect![0].includes("<option selected>Archived</option>"), "the archived edit reads Archived");
      assert.ok(!/name="status"/.test(archivedPage.body), "Status stays unnamed");
      assert.match(archivedPage.body, /data-archive-notice|Restore/, "the archive notice is retained");
    } finally {
      await server.close();
    }
  });
});
