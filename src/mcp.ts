/**
 * The standalone MCP stdio bridge: one process that advertises the data-only
 * operation catalogue from `src/ops-tools.ts` as MCP tools and forwards each
 * call to the running web application's fixed loopback JSON endpoint
 * `POST http://127.0.0.1:<port>/api/ops`.
 *
 * It owns no workspace state: it opens no store, takes no lock, reads no
 * workspace file and listens on no socket. The web process keeps every request
 * guard, every validation rule and every write, so an operation reaches the
 * store only through the same endpoint a browser-side JSON client uses.
 * Standard output is reserved for MCP protocol frames; only startup failures
 * are written to stderr.
 */
import { request as httpRequest } from "node:http";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { OPS_OPERATIONS, findOperation, type OpsOperation } from "./ops-tools.ts";

/** The port the bridge talks to when `--port` is omitted, matching the web CLI. */
export const DEFAULT_PORT = 3000;

/** A readable command-line refusal, reported on stderr with a nonzero exit. */
export class McpCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpCliError";
  }
}

/** The validated command line of the bridge: one port for the fixed loopback URL. */
export interface McpOptions {
  readonly port: number;
}

/** Parse a decimal port in 1..65535, mirroring the web CLI's validation exactly. */
export function parsePort(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new McpCliError(`Invalid port: ${value}. The port must be a number from 1 to 65535.`);
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new McpCliError(`Invalid port: ${value}. The port must be a number from 1 to 65535.`);
  }
  return port;
}

/**
 * Parse the bridge arguments: no argument at all (the default port) or exactly
 * one `--port <decimal>` pair. Unknown, repeated, missing, nondecimal and
 * out-of-range arguments are all refused before the SDK starts.
 */
export function parseArguments(args: readonly string[]): McpOptions {
  let port: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg !== "--port") {
      throw new McpCliError(`Unknown argument: ${arg}`);
    }
    const value = args[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new McpCliError(`Missing value for ${arg}`);
    }
    if (port !== undefined) throw new McpCliError("--port may only be given once");
    port = parsePort(value);
    index += 1;
  }
  return { port: port ?? DEFAULT_PORT };
}

/**
 * True when this module is the process's own entry: the literal entry URL
 * matches directly, or Node's own module resolution resolves a symlinked entry
 * (a differently named link to the bridge) to this module's URL. A missing
 * entry argument is never this module's entry, and importing the bridge from
 * another program never matches, so the importer keeps its own arguments and
 * stdio.
 */
export function isEntryPoint(moduleUrl: string, argv: readonly string[]): boolean {
  const entry = argv[1];
  if (entry === undefined) return false;
  const entryUrl = pathToFileURL(entry).href;
  return entryUrl === moduleUrl || import.meta.resolve(entryUrl) === moduleUrl;
}

/** The fixed loopback operation endpoint for one validated port. */
function endpoint(port: number): { readonly url: string; readonly origin: string } {
  const parsed = new URL(`http://127.0.0.1:${port}/api/ops`);
  return { url: parsed.href, origin: parsed.origin };
}

/** The one readable message for a web application that is not listening. */
function unreachable(port: number): string {
  return `Cannot reach client-ops at http://127.0.0.1:${port}. Start the web app and try again.`;
}

/** One MCP text result: a successful value or a readable failure reason. */
type ToolOutcome = CallToolResult;

function success(text: string): ToolOutcome {
  return { content: [{ type: "text", text }] };
}

function failure(message: string): ToolOutcome {
  return { content: [{ type: "text", text: message }], isError: true };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One advertised tool property. A scalar carries exactly its declared type and
 * description; an array property additionally carries a fresh copy of its
 * declared `items` object so the SDK's mutable schema type accepts it.
 */
type ToolProperty = {
  readonly type: string;
  readonly description: string;
  readonly items?: { readonly type: string };
};

/**
 * Translate one catalogue entry into an MCP tool: the same name, description
 * and complete input schema, with its readonly arrays copied into the mutable
 * shape the SDK's tool type expects.
 */
function toolFor(entry: OpsOperation) {
  const properties: Record<string, ToolProperty> = {};
  for (const key of Object.keys(entry.inputSchema.properties)) {
    const declared = entry.inputSchema.properties[key];
    properties[key] =
      declared.type === "array"
        ? { type: declared.type, description: declared.description, items: { type: declared.items.type } }
        : { type: declared.type, description: declared.description };
  }
  const inputSchema = {
    type: "object" as const,
    properties,
    required: [...entry.inputSchema.required],
    additionalProperties: false,
  };
  return { name: entry.name, description: entry.description, inputSchema };
}

/** The fixed request headers every forwarding call sends; no argument shapes these. */
const FORWARDING: Record<string, string> = { "content-type": "application/json" };

const FORWARD_TIMEOUT_MS = 10000;

/**
 * Forward one operation to the fixed loopback endpoint and translate the web
 * application's JSON reply into one MCP text block. Failures are contained in
 * the returned outcome, so a later call or a discovery request still works.
 */
async function forward(
  port: number,
  operation: string,
  args: unknown,
  pending: Set<AbortController>,
): Promise<ToolOutcome> {
  const { origin } = endpoint(port);
  const controller = new AbortController();
  pending.add(controller);
  const timer = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);
  let status = 0;
  let text = "";
  try {
    const reply = await new Promise<{ readonly status: number; readonly text: string }>((resolve, reject) => {
      const request = httpRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/ops",
        method: "POST",
        headers: { ...FORWARDING, origin },
      });
      const cancel = () => {
        const error = new Error("The client-ops request was aborted.");
        error.name = "AbortError";
        request.destroy(error);
      };
      controller.signal.addEventListener("abort", cancel, { once: true });
      request.on("close", () => controller.signal.removeEventListener("abort", cancel));
      request.on("error", reject);
      request.on("response", (head) => {
        let body = "";
        head.setEncoding("utf8");
        head.on("data", (chunk: string) => { body += chunk; });
        head.on("error", reject);
        head.on("end", () => resolve({ status: head.statusCode ?? 0, text: body }));
      });
      request.end(JSON.stringify({ operation, arguments: args }));
    });
    status = reply.status;
    text = reply.text;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return failure(`The client-ops request timed out after ${FORWARD_TIMEOUT_MS} ms.`);
    }
    return failure(unreachable(port));
  } finally {
    clearTimeout(timer);
    pending.delete(controller);
  }
  if (status !== 200) return failure(refusal(status, text));
  return decode(text, port);
}

/** A readable reason for a non-200 reply, preferring the API's own error string. */
function refusal(status: number, text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return `client-ops refused the request with HTTP ${status}.`;
  }
  if (isPlainObject(parsed) && typeof parsed["error"] === "string") return parsed["error"];
  return `client-ops refused the request with HTTP ${status}.`;
}

/** Decode a 200 reply envelope: `{result}` succeeds, `{error}` is a readable refusal. */
function decode(text: string, port: number): ToolOutcome {
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return failure(`client-ops at http://127.0.0.1:${port} returned a reply that is not valid JSON.`);
  }
  if (!isPlainObject(envelope)) {
    return failure(`client-ops at http://127.0.0.1:${port} returned an unrecognised reply.`);
  }
  if (Object.prototype.hasOwnProperty.call(envelope, "result")) {
    return success(JSON.stringify(envelope["result"]));
  }
  const error = envelope["error"];
  if (typeof error === "string") return failure(error);
  return failure(`client-ops at http://127.0.0.1:${port} returned an unrecognised reply.`);
}

/** One registered session: the SDK server plus the pending HTTP resources it owns. */
interface Session {
  readonly server: Server;
  readonly pending: Set<AbortController>;
}

function createSession(port: number): Session {
  const server = new Server(
    { name: "client-ops", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  const pending = new Set<AbortController>();
  const session: Session = { server, pending };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: OPS_OPERATIONS.map(toolFor),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const declared = findOperation(request.params.name);
    if (declared === undefined) {
      return failure(`Unknown tool: ${request.params.name}.`);
    }
    const args = request.params.arguments ?? {};
    return forward(port, declared.name, args, pending);
  });

  server.onclose = () => {
    for (const controller of pending) controller.abort();
    pending.clear();
  };
  return session;
}

/** Start the stdio session for one validated port. Errors reject to the caller. */
export async function startMcp(port: number): Promise<Session> {
  const session = createSession(port);
  const transport = new StdioServerTransport();
  const releasePending = (): void => {
    for (const controller of session.pending) controller.abort();
    session.pending.clear();
  };
  transport.onclose = releasePending;
  // The parent closing the child's stdin is the ordinary end of a session: close
  // the SDK server and its transport so the process exits without a stray handle.
  process.stdin.once("end", () => {
    void session.server.close().catch(() => undefined);
  });
  await session.server.connect(transport);
  return session;
}

/** Dependencies of `main`, injectable so a test can simulate failures without a process. */
export interface McpEnvironment {
  readonly args: readonly string[];
  readonly stderr: (line: string) => void;
  readonly start: (port: number) => Promise<void>;
  readonly exit: (code: number) => void;
}

/**
 * Run the bridge command line: validate the arguments first, then start the
 * stdio session. A failed parse or startup reports one readable line on stderr
 * and sets a nonzero exit code; stdout is never written to.
 */
export async function main(environment: McpEnvironment): Promise<void> {
  let options: McpOptions;
  try {
    options = parseArguments(environment.args);
  } catch (error) {
    environment.stderr(error instanceof Error ? error.message : String(error));
    environment.exit(1);
    return;
  }
  try {
    await environment.start(options.port);
  } catch (error) {
    environment.stderr(error instanceof Error ? error.message : String(error));
    environment.exit(1);
  }
}

function cliEnvironment(args: readonly string[]): McpEnvironment {
  return {
    args,
    stderr: (line) => {
      process.stderr.write(`${line}\n`);
    },
    start: async (port) => {
      await startMcp(port);
    },
    exit: (code) => {
      process.exitCode = code;
    },
  };
}

// The bridge runs only when this file is the process's own entry point, never
// when it is imported: that importer keeps its arguments and stdio. The guard
// matches the entry's literal file URL or the URL Node resolves a symlinked
// entry to, so `node bridge.js --port 3000` beside `node dist/mcp.js --port
// 3000` starts the same bridge when `bridge.js` is a symlink to `dist/mcp.js`.
if (isEntryPoint(import.meta.url, process.argv)) {
  void main(cliEnvironment(process.argv.slice(2)));
}
