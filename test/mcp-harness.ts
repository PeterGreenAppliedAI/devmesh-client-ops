/**
 * The reusable offline integration fixture for the MCP stdio bridge: one
 * temporary workspace store, one real loopback web server on an ephemeral port
 * and one real SDK client connected to a child `node --experimental-strip-types
 * src/mcp.ts` process. Nothing here is mocked: the child reaches the web
 * application over loopback HTTP exactly as the documented bridge does.
 *
 * Ownership is ordered and every step is idempotent. Cleanup runs in reverse
 * ownership order — SDK client and child transport first, then the web server,
 * then the store, then the temporary directory — so a failed assertion or a
 * partial startup still releases every resource.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { registerRoutes } from "../src/index.ts";
import { appRoutes, startServer, type StartedServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";

/** The absolute path of the bridge entry, resolved from this module's URL. */
export const MCP_ENTRY_PATH = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));

/** The options one fixture accepts: the optional clock the pages read. */
export interface McpHarnessOptions {
  /** The clock handed to `appRoutes`, as `test/due-pages.test.ts` does. */
  readonly now?: () => Date;
  /**
   * The clock handed to `openStore`, independently of the route clock: it
   * stamps journal events and finish dates inside the serialized commit, so a
   * test can pin the local calendar day a transition is recorded on.
   */
  readonly storeNow?: () => Date;
}

/** One running fixture: the store, the bound port and the live MCP session. */
export interface McpHarness {
  /** The temporary directory the store owns; removed on cleanup. */
  readonly directory: string;
  /** The owned store, exposed so a test can snapshot it independently. */
  readonly store: Store;
  /** The port the web application bound; derived from `startServer` on port 0. */
  readonly port: number;
  /** The canonical loopback origin of the running web application. */
  readonly origin: string;
  /** The SDK client already connected to the child bridge process. */
  readonly client: Client;
  /** The child transport, kept so its `close` and `pid` stay reachable. */
  readonly transport: StdioClientTransport;
  /**
   * Stop only the web application, keeping the MCP child and the store alive.
   * This is the stopped-app case: the same stdio session must then report the
   * unreachable message and still advertise its tools.
   */
  stopWeb(): Promise<void>;
  /** Release every resource in reverse ownership order; safe to call twice. */
  close(): Promise<void>;
}

/** Build the child transport that spawns the bridge through Node's type stripping. */
function childTransport(port: number): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", MCP_ENTRY_PATH, "--port", String(port)],
    stderr: "pipe",
  });
}

/**
 * Start one fixture: a temporary directory, an open store, the real route table
 * (`registerRoutes` overlaid with `appRoutes` when a clock is supplied) on port
 * 0, and an SDK client connected to the spawned bridge.
 */
export async function startHarness(options: McpHarnessOptions = {}): Promise<McpHarness> {
  const directory = mkdtempSync(join(tmpdir(), "mcp-bridge-"));
  let store: Store | undefined;
  let server: StartedServer | undefined;
  let transport: StdioClientTransport | undefined;
  let client: Client | undefined;
  let closed = false;

  const stopWeb = async (): Promise<void> => {
    const running = server;
    server = undefined;
    if (running !== undefined) await running.close();
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (client !== undefined) {
      await client.close().catch(() => undefined);
      client = undefined;
    }
    if (transport !== undefined) {
      await transport.close().catch(() => undefined);
      transport = undefined;
    }
    await stopWeb().catch(() => undefined);
    if (store !== undefined) {
      await store.close().catch(() => undefined);
      store = undefined;
    }
    rmSync(directory, { recursive: true, force: true });
  };

  try {
    store = await openStore(
      directory,
      options.storeNow === undefined ? {} : { now: options.storeNow },
    );
    const routes = options.now === undefined
      ? registerRoutes(store)
      : { ...registerRoutes(store), ...appRoutes(store, { now: options.now }) };
    server = await startServer({ store, port: 0, routes });
    transport = childTransport(server.port);
    client = new Client({ name: "mcp-bridge-test", version: "0.1.0" });
    await client.connect(transport);
  } catch (error) {
    await close();
    throw error;
  }

  const ownedStore = store as Store;
  const ownedServer = server as StartedServer;
  const ownedClient = client as Client;
  const ownedTransport = transport as StdioClientTransport;
  return {
    directory,
    store: ownedStore,
    port: ownedServer.port,
    origin: ownedServer.origin,
    client: ownedClient,
    transport: ownedTransport,
    stopWeb,
    close,
  };
}
