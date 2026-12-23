/**
 * Offline entry-point regression coverage for the MCP stdio bridge: a real
 * temporary file symlink named `bridge.ts` points at the bridge source, and
 * the SDK client drives a child launched through that symlink and, separately,
 * through the direct source path. Discovery and initialization reach no HTTP,
 * so neither case needs a running web application, prebuilt `dist`, SSH or an
 * external service. Further cases prove importing the bridge from another
 * program leaves that program's arguments and stdout in control.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MCP_ENTRY_PATH } from "./mcp-harness.ts";

/** The catalogue size the bridge advertises from `src/ops-tools.ts`. */
const EXPECTED_TOOL_COUNT = 35;

/** One temp directory, owned until the caller removes it. */
function tempDirectory(): string {
  return mkdtempSync(join(tmpdir(), "mcp-entry-"));
}

/**
 * Start one child bridge through the SDK transport, assert its server identity
 * and full catalogue, then close both client and transport in every outcome.
 */
async function discover(entry: string): Promise<readonly string[]> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", entry, "--port", "3000"],
    stderr: "pipe",
  });
  const client = new Client({ name: "mcp-entry-test", version: "0.1.0" });
  try {
    await client.connect(transport);
    const version = client.getServerVersion();
    assert.ok(version !== undefined, "initialization reports a server version");
    assert.equal(version.name, "client-ops", "the server identifies as client-ops");
    assert.equal(version.version, "0.1.0", "the server reports version 0.1.0");
    const listed = await client.listTools();
    assert.equal(listed.tools.length, EXPECTED_TOOL_COUNT, `discovery advertises exactly ${EXPECTED_TOOL_COUNT} tools`);
    return listed.tools.map((tool) => tool.name);
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

describe("MCP bridge entry point", () => {
  it("starts a symlinked entry named differently from the bridge target", async () => {
    const directory = tempDirectory();
    try {
      const link = join(directory, "bridge.ts");
      symlinkSync(MCP_ENTRY_PATH, link);
      const names = await discover(link);
      assert.ok(names.includes("list_clients"), "a symlinked launch advertises list_clients");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("starts the direct source path with the same identity and catalogue", async () => {
    const names = await discover(MCP_ENTRY_PATH);
    assert.ok(names.includes("list_clients"), "a direct launch advertises list_clients");
  });

  it("does not run the CLI when imported, even from a file named mcp.ts", () => {
    const directory = tempDirectory();
    try {
      const banner = "imported-bridge-kept-stdout";
      const importer = join(directory, "mcp.ts");
      writeFileSync(
        importer,
        `import ${JSON.stringify(pathToFileURL(MCP_ENTRY_PATH).href)};\nprocess.stdout.write(${JSON.stringify(banner)});\n`,
        "utf8",
      );
      const run = spawnSync(process.execPath, ["--experimental-strip-types", importer, "--unrelated", "7"], {
        encoding: "utf8",
        timeout: 20000,
        input: "",
      });
      assert.equal(run.status, 0, "importing the bridge exits successfully");
      assert.equal(run.stdout, banner, "the importer keeps stdout and the bridge writes no protocol frame");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("treats a missing entry argument and a foreign module URL as no entry point", async () => {
    const bridge = await import("../src/mcp.ts");
    assert.equal(bridge.isEntryPoint(import.meta.url, [process.execPath]), false, "a bare node invocation is not the bridge");
    assert.equal(bridge.isEntryPoint(bridge.DEFAULT_PORT.toString(), [process.execPath]), false, "a foreign module URL is not the bridge");
    assert.equal(bridge.isEntryPoint(import.meta.url, []), false, "an empty argv is not the bridge");
  });
});
