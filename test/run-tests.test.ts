/**
 * Regression coverage for the protected factory runner, scripts/run-tests.mjs.
 *
 * The runner writes the child's captured TAP to stdout and then stops. It must
 * stop by setting an exit code rather than calling process.exit(1), so Node can
 * drain pending writes into a pipe before exiting: a large failing TAP stream
 * keeps its late failure, its totals and the runner's own failure diagnostic.
 * Each case runs the real runner by absolute path in its own temporary working
 * directory with a generated fixture, so nothing enters the repository suite.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

/** The repository's real runner, invoked by absolute path from the fixture cwd. */
const runnerPath = fileURLToPath(new URL("../scripts/run-tests.mjs", import.meta.url));

/** What one runner invocation returned, with stdout and stderr kept separate. */
interface RunnerResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Run the real runner in a fresh temporary working directory whose `test/`
 * directory holds one generated `.test.ts` fixture, or none when `source` is
 * null. The directory is removed recursively afterwards, whatever happened.
 */
function runFixture(source: string | null, inspect: (result: RunnerResult) => void): void {
  const cwd = mkdtempSync(join(tmpdir(), "run-tests-fixture-"));
  try {
    mkdirSync(join(cwd, "test"), { recursive: true });
    if (source !== null) {
      writeFileSync(join(cwd, "test", "fixture.test.ts"), source, "utf8");
    }
    // A nested runner must not inherit its parent's test-isolation context.
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [runnerPath], { cwd, env, encoding: "utf8", stdio: "pipe" });
    assert.equal(run.error, undefined, `spawning the runner failed: ${run.error?.message ?? ""}`);
    inspect({ status: run.status, signal: run.signal, stdout: run.stdout ?? "", stderr: run.stderr ?? "" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// A passing test that floods TAP with 512 KiB of diagnostics, then a failing
// test whose error detail sits at the very end of the captured output. The
// generated stream is far larger than a pipe buffer and fits the runner's
// default child capture limit (1 MiB).
const LARGE_FAILING_FIXTURE = [
  'import { it } from "node:test";',
  'import type { TestContext } from "node:test";',
  "",
  'it("prefix", (t: TestContext) => {',
  "  for (let index = 0; index < 512; index += 1) {",
  '    t.diagnostic("x".repeat(1024));',
  "  }",
  "});",
  "",
  'it("late failure", () => {',
  '  throw new Error("tail marker 1029");',
  "});",
  "",
].join("\n");

// Two passing tests in one fixture file: compatibility for a normal run.
const PASSING_FIXTURE = [
  'import { it } from "node:test";',
  "",
  'it("first passing test", () => {',
  '  if (1 + 1 !== 2) throw new Error("arithmetic");',
  "});",
  "",
  'it("second passing test", () => {',
  '  if ("a".repeat(2) !== "aa") throw new Error("repetition");',
  "});",
  "",
].join("\n");

it("keeps the late failure, TAP totals and failure diagnostic of a large failing stream", () => {
  runFixture(LARGE_FAILING_FIXTURE, (result) => {
    const stdout = result.stdout;
    const stderr = result.stderr;
    // Every check reports only a short message, never the flooded stream.
    assert.equal(result.signal, null, "the runner exits on its own rather than being signalled");
    assert.equal(result.status, 1, "the runner reports failure with status 1");
    assert.ok(stdout.includes("not ok 2 - late failure"), "the late failure's test line survives on stdout");
    assert.ok(stdout.includes("tail marker 1029"), "the late failure's error detail survives on stdout");
    assert.ok(stdout.includes("# tests 2"), "the TAP test total survives on stdout");
    assert.ok(stdout.includes("# pass 1"), "the TAP pass total survives on stdout");
    assert.ok(
      stderr.includes("run-tests: failed (exit 1, 1 of 2 passed)"),
      "the runner's failure diagnostic names the child status and pass count on stderr",
    );
    assert.ok(!stdout.includes("Tests 1 passed (2)"), "a failed run omits the success line on stdout");
    assert.ok(!stderr.includes("Tests 1 passed (2)"), "a failed run omits the success line on stderr");
  });
});

it("prints only the empty-selection diagnostic on stderr and exits 1 when no test files exist", () => {
  runFixture(null, (result) => {
    assert.equal(result.signal, null, "the runner exits on its own rather than being signalled");
    assert.equal(result.status, 1, "an empty selection fails with status 1");
    assert.equal(
      result.stderr,
      "run-tests: no test files under test/\n",
      "stderr carries only the empty-selection diagnostic and its newline",
    );
    assert.equal(result.stdout, "", "an empty selection writes nothing to stdout");
  });
});

it("prints the TAP totals and the success line on a passing run and exits 0", () => {
  runFixture(PASSING_FIXTURE, (result) => {
    assert.equal(result.signal, null, "the runner exits on its own rather than being signalled");
    assert.equal(result.status, 0, "a passing run exits 0");
    assert.ok(result.stdout.includes("# tests 2"), "the TAP output reports two tests");
    assert.ok(result.stdout.includes("# pass 2"), "the TAP output reports two passes");
    assert.ok(
      result.stdout.trimEnd().endsWith("Tests 2 passed (2)"),
      "stdout ends with the factory success line for the passing run",
    );
    assert.equal(result.stderr, "", "a passing run writes nothing to stderr");
  });
});
