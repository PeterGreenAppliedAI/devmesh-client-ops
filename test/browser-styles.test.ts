/**
 * Focused coverage of the shared browser fixture's emitted-document branch:
 * a rendered page with its linked shared stylesheet and one local `<style>`
 * override, observed through the browser's own computed styles and sheet list,
 * then a callback failure followed by a successful fresh context to check
 * isolation and cleanup.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderPage } from "../src/html.ts";
import { UI_STYLESHEET_PATH } from "../src/ui-stylesheet.ts";
import { browserStyles, computedStyle } from "./browser-styles.ts";

/** The file-scoped lazy Chromium fixture this file shares across its cases. */
const browserFixture = browserStyles();

/** The repository checkout the child regression runs from. */
const REPOSITORY = dirname(dirname(fileURLToPath(import.meta.url)));

/** A rendered document: the shared shell's markup, a local override block. */
function emittedDocument(): string {
  const rendered = renderPage(
    "Emitted document",
    [
      '<p id="lead" data-emitted="lead">Emitted markup stays exactly as rendered.</p>',
      '<style>[data-emitted="lead"]{color:var(--accent);margin-top:0}</style>',
      '<p id="second" data-emitted="second">The local block applies after the shared sheet.</p>',
    ].join("\n"),
  );
  return rendered.html;
}

describe("browser styles: emitted documents and local style blocks", () => {
  it("serves the exact rendered markup with the linked shared stylesheet and the local override applied", async () => {
    const html = emittedDocument();
    await browserFixture.withPage({ html }, { width: 1366, theme: "light" }, async (page, observations) => {
      // The original markup reaches the browser: the shared shell's linked
      // stylesheet, the lead paragraph and the local style block all stay.
      assert.ok(html.includes(`<link rel="stylesheet" href="${UI_STYLESHEET_PATH}">`),
        "the rendered document links the shared stylesheet");
      assert.ok(html.includes('data-emitted="lead"'), "the rendered document keeps its original markup");
      assert.equal(await page.locator("html").getAttribute("lang"), "en", "the document root keeps its language");
      assert.equal(await page.title(), "Emitted document", "the document title is the rendered one");
      assert.equal(
        await page.locator('[data-emitted="lead"]').innerText(),
        "Emitted markup stays exactly as rendered.",
        "the lead paragraph reaches the browser unchanged",
      );

      // The linked stylesheet is the shared one, same-origin, and loaded with
      // rules; the local block follows it in the document's sheet list.
      const linked = observations.sheets.filter((sheet) => sheet.path === UI_STYLESHEET_PATH);
      assert.equal(linked.length, 1, "the document loads its one shared stylesheet");
      assert.ok(linked[0]!.rules > 0, "the linked stylesheet carries rules");
      assert.equal(linked[0]!.origin, new URL(page.url()).origin, "the shared sheet is same-origin");
      assert.ok(observations.sheets.some((sheet) => sheet.path === "" && sheet.rules > 0),
        "the local style block is an inline sheet with rules");
      assert.equal(observations.viewport.width, 1366, "the requested viewport is applied");

      // The browser's own computed style: the local override wins over the
      // shared sheet's default, resolved through the theme tokens by Chromium.
      const lead = await computedStyle(page.locator('[data-emitted="lead"]'), [
        "color",
        "margin-top",
        "font-size",
      ]);
      const accent = await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.style.color = "var(--accent)";
        document.body.append(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        return value;
      });
      assert.equal(lead["color"], accent, "the local override reads the accent token the browser resolves");
      assert.equal(lead["margin-top"], "0px", "the local zero margin stays 0px as the browser serializes it");
      assert.notEqual(lead["font-size"], "", "the shared sheet still styles the paragraph");

      // The second paragraph has no local override, so the shared sheet alone
      // styles it and the override stayed on its own selector.
      const second = await computedStyle(page.locator('[data-emitted="second"]'), ["color", "margin-top"]);
      assert.notEqual(second["color"], accent, "the local rule reaches only its own element");
    });
  });

  it("closes the failed context, then gives a fresh successful context with the emitted markup intact", async () => {
    const html = emittedDocument();
    let seen = "";
    await assert.rejects(
      browserFixture.withPage({ html }, { width: 390, theme: "dark" }, async (page) => {
        assert.equal(await page.locator('[data-emitted="lead"]').count(), 1, "the emitted markup is there");
        await page.locator('[data-emitted="lead"]').evaluate((el) => {
          (el as HTMLElement).style.setProperty("color", "rgb(1, 2, 3)");
        });
        seen = await page.locator('[data-emitted="lead"]').evaluate((el) => getComputedStyle(el).color);
        throw new Error("callback failure after touching the document");
      }),
      /callback failure after touching the document/,
      "the callback's own failure propagates through withPage",
    );
    assert.equal(seen, "rgb(1, 2, 3)", "the override applied before the failure");

    // A fresh context on a new request sees the untouched emitted document:
    // the previous context's override and failure left nothing behind.
    await browserFixture.withPage({ html }, { width: 390, theme: "dark" }, async (page) => {
      assert.equal(await page.locator('[data-emitted="lead"]').count(), 1, "the emitted markup survives cleanup");
      const lead = await computedStyle(page.locator('[data-emitted="lead"]'), ["color"]);
      assert.notEqual(lead["color"], "rgb(1, 2, 3)", "the failed context's override never leaked into the next one");
      const scheme = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
      assert.ok(scheme.split(/\s+/).includes("dark"), "the requested colour scheme is applied in the fresh context");
    });
  });
});

describe("browser styles: a missing configured Chromium executable", () => {
  it("fails the client alignment test in a child process with the launch diagnostic and the install command", () => {
    // The client upper-pair alignment test is run in its own Node process with
    // PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH naming a nonexistent executable. The
    // launcher must not retry another browser, download or skip: the child
    // exits nonzero and its output carries the underlying executable
    // diagnostic (with the configured path) and the installation hint.
    const missing = "/nonexistent/devmesh-chromium";
    const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: missing };
    // A nested test runner must not inherit its parent's test-isolation context.
    delete env.NODE_TEST_CONTEXT;
    delete env.CHROMIUM_EXECUTABLE_PATH;
    const child = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--test",
        "--test-name-pattern=aligns the upper pair",
        "test/client-acceptance.test.ts",
      ],
      { cwd: REPOSITORY, encoding: "utf8", timeout: 120_000, env },
    );
    const output = `${child.stdout ?? ""}\n${child.stderr ?? ""}`;
    assert.equal(child.signal, null, "the child process exits on its own rather than hanging");
    assert.notEqual(child.status, 0, `the child test fails with a missing executable:\n${output}`);
    assert.match(
      output,
      /Failed to launch chromium because executable doesn't exist at \/nonexistent\/devmesh-chromium/,
      "the child's output carries the underlying executable diagnostic",
    );
    assert.ok(
      output.includes("npx playwright install chromium"),
      "the child's output carries the installation command",
    );
  });
});
