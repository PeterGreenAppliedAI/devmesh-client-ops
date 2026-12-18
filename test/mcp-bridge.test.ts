/**
 * The MCP stdio bridge over one real session: the web application serves a
 * synthetic client on an ephemeral loopback port, the SDK client drives the
 * child bridge over stdio, and every operation still runs through the running
 * web process's JSON endpoint. No SSH, Claude, external network, prebuilt
 * `dist` or mocked HTTP is involved.
 *
 * One sequential scenario covers D1 through D3 on the same MCP session, because
 * acceptance depends on that session staying usable after a refusal and after
 * the web application stops. Focused cases then cover CLI refusal, absent
 * arguments, an unknown tool and discovery with the web app unavailable.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MCP_ENTRY_PATH, startHarness } from "./mcp-harness.ts";

/** Narrow the SDK's content union to the one text block a tool invocation must return. */
function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0];
  assert.equal(block.type, "text", "the single content block is text");
  return block.text ?? "";
}

/** Spawn the bridge with raw arguments and collect its outcome without an SDK session. */
function rawBridge(args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", MCP_ENTRY_PATH, ...args], {
    encoding: "utf8",
    timeout: 20000,
    input: "",
  });
  return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

/** One loopback port nobody is listening on: bind port 0, read it, release it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

/** Connect one SDK client to a child bridge on a fixed port, closing both on teardown. */
async function connectBridge(port: number): Promise<{
  client: Client;
  transport: StdioClientTransport;
  close(): Promise<void>;
}> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", MCP_ENTRY_PATH, "--port", String(port)],
    stderr: "pipe",
  });
  const client = new Client({ name: "mcp-bridge-focused", version: "0.1.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    async close() {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    },
  };
}

const harnesses: { close(): Promise<void> }[] = [];
after(async () => {
  for (const harness of harnesses) await harness.close();
});

describe("MCP stdio bridge", () => {
  it("D1-D3: lists tools, returns the live client, refuses an unsupported field and survives a stopped app", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    try {
      const north = await harness.store.createClient({ name: "North" });
      const archived = await harness.store.createClient({ name: "South" });
      await harness.store.setArchived("client", archived.id, true);

      // D1: discovery advertises the catalogue as tools with their real schemas.
      const listed = await harness.client.listTools();
      const listClients = listed.tools.find((tool) => tool.name === "list_clients");
      assert.ok(listClients !== undefined, "the tool list includes list_clients");
      assert.deepEqual(
        listClients.inputSchema,
        { type: "object", properties: {}, required: [], additionalProperties: false },
        "list_clients takes an empty closed object",
      );
      assert.equal(typeof listClients.description, "string");
      assert.ok((listClients.description ?? "").length > 0, "list_clients carries its description");

      // D1: invoking it returns the North projection from the running app.
      const first = await harness.client.callTool({ name: "list_clients", arguments: {} });
      assert.notEqual(first.isError, true, "a valid list_clients call succeeds");
      assert.equal(
        singleText(first),
        JSON.stringify({
          clients: [
            {
              id: north.id,
              name: "North",
              scope: { client: { id: north.id, name: "North" }, engagement: null, project: null },
            },
          ],
        }),
        "the text block is the JSON result with North's own identity and null engagement and project",
      );

      // D2: an unsupported argument is refused by the web app, naming the field.
      const refused = await harness.client.callTool({ name: "list_clients", arguments: { archive: true } });
      assert.equal(refused.isError, true, "an unsupported field is an error result");
      assert.match(singleText(refused), /archive/, "the refusal names the unsupported field archive");

      // D2: the same session still works and the stored record stays active.
      const second = await harness.client.callTool({ name: "list_clients", arguments: {} });
      assert.notEqual(second.isError, true, "the session is usable after a failed invocation");
      const secondText = singleText(second);
      assert.ok(secondText.includes(north.id), "list_clients still returns North");
      assert.ok(secondText.includes("North"), "list_clients still returns North's name");
      const snapshot = harness.store.snapshot();
      const stored = snapshot.clients.find((client) => client.id === north.id);
      assert.ok(stored !== undefined, "North exists in the stored workspace");
      assert.notEqual(stored.archived, true, "North remains active after the refusal");
      assert.ok(
        snapshot.clients.some((client) => client.id === archived.id && client.archived === true),
        "the archived South record is untouched",
      );

      // D3: with only the web app stopped, the same session reports the exact message.
      await harness.stopWeb();
      const unreachable = await harness.client.callTool({ name: "list_clients", arguments: {} });
      assert.equal(unreachable.isError, true, "a stopped web app is an error result");
      assert.equal(
        singleText(unreachable),
        `Cannot reach client-ops at http://127.0.0.1:${harness.port}. Start the web app and try again.`,
        "the stopped-app message names the configured port",
      );

      // D3: discovery still works after the web app stopped.
      const again = await harness.client.listTools();
      assert.ok(
        again.tools.some((tool) => tool.name === "list_clients"),
        "the next tool-list request still advertises list_clients",
      );
    } finally {
      await harness.close();
    }
  });

  it("refuses invalid, repeated, missing and unknown CLI arguments with a nonzero exit", () => {
    for (const args of [
      ["--port"],
      ["--port", ""],
      ["--port", "abc"],
      ["--port", "12ab"],
      ["--port", "0"],
      ["--port", "65536"],
      ["--port", "4321", "--port", "4322"],
      ["--bogus"],
      ["extra"],
      ["--port", "4321", "--port"],
    ]) {
      const run = rawBridge(args);
      assert.notEqual(run.status, 0, `${JSON.stringify(args)} exits nonzero`);
      assert.equal(run.stdout, "", `${JSON.stringify(args)} writes nothing to stdout`);
      assert.ok(run.stderr.trim().length > 0, `${JSON.stringify(args)} reports a readable message`);
    }
  });

  it("starts with no arguments, defaulting to port 3000", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--experimental-strip-types", MCP_ENTRY_PATH],
      stderr: "pipe",
    });
    const client = new Client({ name: "mcp-bridge-default", version: "0.1.0" });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      assert.ok(listed.tools.some((tool) => tool.name === "list_clients"), "a default-port session advertises the catalogue");
      const denied = await client.callTool({ name: "list_clients", arguments: {} });
      assert.equal(denied.isError, true, "a default-port call to no running app is an error result");
      assert.equal(
        singleText(denied),
        "Cannot reach client-ops at http://127.0.0.1:3000. Start the web app and try again.",
        "the default port is 3000",
      );
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }
  });

  it("rejects an unknown tool name locally and keeps the session alive", async () => {
    const port = await freePort();
    const bridge = await connectBridge(port);
    try {
      const refused = await bridge.client.callTool({ name: "archive_client", arguments: {} });
      assert.equal(refused.isError, true, "an unknown tool is an error result");
      assert.match(singleText(refused), /archive_client/, "the refusal names the unknown tool");
      const listed = await bridge.client.listTools();
      assert.ok(listed.tools.some((tool) => tool.name === "list_clients"), "discovery survives an unknown tool");
    } finally {
      await bridge.close();
    }
  });

  it("discovers tools with the web application unavailable", async () => {
    const port = await freePort();
    const bridge = await connectBridge(port);
    try {
      const listed = await bridge.client.listTools();
      const listClients = listed.tools.find((tool) => tool.name === "list_clients");
      assert.ok(listClients !== undefined, "discovery does not require a running web app");
      assert.deepEqual(listClients.inputSchema, {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      });
      const denied = await bridge.client.callTool({ name: "list_clients", arguments: {} });
      assert.equal(denied.isError, true, "an unreachable app is an error result");
      assert.equal(
        singleText(denied),
        `Cannot reach client-ops at http://127.0.0.1:${port}. Start the web app and try again.`,
      );
    } finally {
      await bridge.close();
    }
  });
});
