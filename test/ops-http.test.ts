import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { DEFAULT_MAX_BODY_BYTES, startServer, type Routes } from "../src/server.ts";
import { MissingRecordError, openStore, type Store } from "../src/store.ts";
import { runOperation } from "../src/ops-api.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ops-http-"));
  roots.push(dir);
  return dir;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
  readonly bytes: Buffer;
}

interface RawOptions {
  readonly method?: string;
  readonly path?: string;
  readonly host?: string;
  readonly origin?: string | null;
  readonly contentType?: string | null;
  readonly body?: string;
  readonly headers?: Record<string, string>;
}

function parseReply(buffer: Buffer): Reply {
  const end = buffer.indexOf("\r\n\r\n");
  const head = buffer.subarray(0, end).toString("utf8");
  const bytes = buffer.subarray(end + 4);
  const lines = head.split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const at = line.indexOf(":");
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return { status: Number(lines[0]?.split(" ")[1] ?? 0), headers, body: bytes.toString("utf8"), bytes };
}

function send(origin: string, options: RawOptions): Promise<Reply> {
  const url = new URL(origin);
  const body = options.body ?? "";
  const headers: Record<string, string> = {};
  if (options.host !== undefined) headers.host = options.host;
  const originHeader = options.origin === undefined ? origin : options.origin;
  if (originHeader !== null) headers.origin = originHeader;
  if (options.contentType !== null) headers["content-type"] = options.contentType ?? "application/json";
  Object.assign(headers, options.headers);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        method: options.method ?? "POST",
        path: options.path ?? "/api/ops",
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: bytes.toString("utf8"),
            bytes,
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function postOps(origin: string, payload: string | Buffer, options: RawOptions = {}): Promise<Reply> {
  return send(origin, { ...options, method: "POST", path: options.path ?? "/api/ops", body: payload as string });
}

function chunkedOps(origin: string, payload: string, terminate: boolean): Promise<Reply> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    const chunks: Buffer[] = [];
    let settled = false;
    socket.on("connect", () => {
      socket.write(
        [
          "POST /api/ops HTTP/1.1",
          `Host: ${url.host}`,
          `Origin: ${origin}`,
          "Content-Type: application/json",
          "Transfer-Encoding: chunked",
          "",
          "",
        ].join("\r\n"),
      );
      socket.write(`${Buffer.byteLength(payload).toString(16)}\r\n${payload}\r\n`);
      if (terminate) socket.write("0\r\n\r\n");
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const reply = parseReply(buffer);
      const declared = reply.headers["content-length"];
      if (declared !== undefined && reply.bytes.byteLength >= Number(declared)) {
        settled = true;
        socket.destroy();
        resolve(reply);
      }
    });
    socket.on("error", reject);
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error("timed out reading the chunked reply"));
    });
  });
}

const LIST_CLIENTS = JSON.stringify({ operation: "list_clients", arguments: {} });

interface Fixture {
  readonly origin: string;
  readonly port: number;
  readonly store: Store;
  readonly clientId: string;
  readonly archivedId: string;
  close(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const store = await openStore(tempDir());
  const north = await store.createClient({ name: "North" });
  const south = await store.createClient({ name: "South" });
  await store.setArchived("client", south.id, true);
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
    port: server.port,
    store,
    clientId: north.id,
    archivedId: south.id,
    close: async () => {
      await server.close();
      await store.close();
    },
  };
}

function wrapSnapshot(inner: Store, snapshot: () => never): Store {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "snapshot") return snapshot;
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as Store;
}

function okRoute(body: string): { method: "GET"; render: () => { status: number; body: string } } {
  return { method: "GET", render: () => ({ status: 200, body }) };
}

describe("POST /api/ops list_clients", () => {
  it("returns the active client projected with its scope, as JSON with no-store", async () => {
    const f = await fixture();
    try {
      const reply = await postOps(f.origin, LIST_CLIENTS);
      assert.equal(reply.status, 200);
      assert.equal(reply.headers["content-type"], "application/json; charset=utf-8");
      assert.equal(reply.headers["cache-control"], "no-store");
      assert.equal(reply.headers["content-length"], String(reply.bytes.byteLength));
      assert.equal(
        reply.body,
        JSON.stringify({
          result: {
            clients: [
              {
                id: f.clientId,
                name: "North",
                scope: { client: { id: f.clientId, name: "North" }, engagement: null, project: null },
              },
            ],
          },
        }),
      );
      assert.deepEqual(JSON.parse(reply.body), {
        result: {
          clients: [
            {
              id: f.clientId,
              name: "North",
              scope: { client: { id: f.clientId, name: "North" }, engagement: null, project: null },
            },
          ],
        },
      });
    } finally {
      await f.close();
    }
  });

  it("accepts JSON with one UTF-8 charset parameter in any case", async () => {
    const f = await fixture();
    try {
      for (const type of [
        "application/json; charset=utf-8",
        'Application/JSON; charset="UTF-8"',
        "application/json;charset=UTF-8",
        "application/json",
      ]) {
        const reply = await postOps(f.origin, LIST_CLIENTS, { contentType: type });
        assert.equal(reply.status, 200, type);
      }
    } finally {
      await f.close();
    }
  });

  it("refuses an unsupported media type or parameter with 415", async () => {
    const f = await fixture();
    try {
      for (const type of [
        "text/plain",
        "application/json; charset=utf-16",
        "application/json; charset=utf-8; charset=utf-8",
        "application/json; profile=x",
        "application/json;",
      ]) {
        const reply = await postOps(f.origin, LIST_CLIENTS, { contentType: type });
        assert.equal(reply.status, 415, type);
      }
    } finally {
      await f.close();
    }
  });

  it("refuses GET /api/ops with 405 and Allow: POST", async () => {
    const f = await fixture();
    try {
      const reply = await send(f.origin, { method: "GET", path: "/api/ops", origin: null });
      assert.equal(reply.status, 405);
      assert.equal(reply.headers["allow"], "POST");
    } finally {
      await f.close();
    }
  });

  it("ignores a query suffix and does not match neighbouring paths", async () => {
    const f = await fixture();
    try {
      assert.equal((await postOps(f.origin, LIST_CLIENTS, { path: "/api/ops?x=1" })).status, 200);
      // A neighbouring path is not the operation endpoint: it goes through the
      // ordinary body guards (415 for a JSON type) and then the unregistered
      // answer once a form body passes.
      assert.equal((await postOps(f.origin, LIST_CLIENTS, { path: "/api/ops/" })).status, 415);
      for (const path of ["/api/ops/", "/api/ops/extra", "/api/op", "/api/opsx"]) {
        const reply = await postOps(f.origin, "", { path, contentType: "application/x-www-form-urlencoded" });
        assert.equal(reply.status, 404, path);
      }
    } finally {
      await f.close();
    }
  });

  it("requires a matching loopback authority and origin, and ignores forwarding headers", async () => {
    const f = await fixture();
    try {
      const outside = await postOps(f.origin, LIST_CLIENTS, {
        host: `outside.example:${f.port}`,
        origin: `http://outside.example:${f.port}`,
        headers: { "x-forwarded-host": `127.0.0.1:${f.port}`, "x-forwarded-proto": "https" },
      });
      assert.equal(outside.status, 403);
      const mixed = await postOps(f.origin, LIST_CLIENTS, { origin: `http://localhost:${f.port}` });
      assert.equal(mixed.status, 403);
      const missingOrigin = await postOps(f.origin, LIST_CLIENTS, { origin: null });
      assert.equal(missingOrigin.status, 403);
      const matched = await postOps(f.origin, LIST_CLIENTS, {
        headers: { "x-forwarded-host": "outside.example", "x-forwarded-proto": "http" },
      });
      assert.equal(matched.status, 200);
    } finally {
      await f.close();
    }
  });

  it("answers an unknown operation with exactly Unknown operation.", async () => {
    const f = await fixture();
    try {
      const reply = await postOps(f.origin, JSON.stringify({ operation: "archive_client", arguments: {} }));
      assert.equal(reply.status, 400);
      assert.equal(reply.headers["content-type"], "application/json; charset=utf-8");
      assert.equal(reply.body, '{"error":"Unknown operation."}');
    } finally {
      await f.close();
    }
  });

  it("refuses prototype-like operation and argument names", async () => {
    const f = await fixture();
    try {
      for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
        const reply = await postOps(f.origin, JSON.stringify({ operation: name, arguments: {} }));
        assert.equal(reply.status, 400, name);
        assert.equal(reply.body, '{"error":"Unknown operation."}');
      }
      for (const key of ["__proto__", "constructor"]) {
        const payload = `{"operation":"list_clients","arguments":{"${key}":"x"}}`;
        const reply = await postOps(f.origin, payload);
        assert.equal(reply.status, 400, key);
        assert.match(JSON.parse(reply.body).error as string, /^Unknown argument: /);
      }
    } finally {
      await f.close();
    }
  });

  it("refuses malformed UTF-8, malformed JSON and invalid envelopes with 400", async () => {
    const f = await fixture();
    try {
      const invalid: Array<string | Buffer> = [
        Buffer.from([0x7b, 0xff, 0x7d]),
        "{",
        "null",
        "[]",
        '"x"',
        "42",
        JSON.stringify({ operation: "list_clients" }),
        JSON.stringify({ operation: "list_clients", arguments: {}, extra: 1 }),
        JSON.stringify({ operation: 1, arguments: {} }),
        JSON.stringify({ operation: "list_clients", arguments: [] }),
        JSON.stringify({ operation: "list_clients", arguments: null }),
        JSON.stringify({ operation: "list_clients", arguments: { extra: 1 } }),
      ];
      for (const payload of invalid) {
        const reply = await postOps(f.origin, payload);
        assert.equal(reply.status, 400, String(payload));
        const parsed = JSON.parse(reply.body) as { error?: unknown };
        assert.equal(typeof parsed.error, "string");
        assert.equal("result" in parsed, false);
      }
    } finally {
      await f.close();
    }
  });

  it("accepts whitespace-padded JSON exactly at the inclusive limit and refuses declared excess", async () => {
    const f = await fixture();
    try {
      const padded =
        " ".repeat(DEFAULT_MAX_BODY_BYTES - Buffer.byteLength(LIST_CLIENTS)) + LIST_CLIENTS;
      assert.equal(Buffer.byteLength(padded), DEFAULT_MAX_BODY_BYTES);
      assert.equal((await postOps(f.origin, padded)).status, 200);
      const excess = " ".repeat(DEFAULT_MAX_BODY_BYTES + 1 - Buffer.byteLength(LIST_CLIENTS)) + LIST_CLIENTS;
      assert.equal(Buffer.byteLength(excess), DEFAULT_MAX_BODY_BYTES + 1);
      assert.equal((await postOps(f.origin, excess)).status, 413);
    } finally {
      await f.close();
    }
  });

  it("refuses a streamed chunked body that crosses the limit before its terminator", async () => {
    const f = await fixture();
    try {
      const payload = " ".repeat(DEFAULT_MAX_BODY_BYTES) + LIST_CLIENTS;
      assert.equal((await chunkedOps(f.origin, payload, false)).status, 413);
      assert.equal((await chunkedOps(f.origin, payload, true)).status, 413);
    } finally {
      await f.close();
    }
  });

  it("keeps the committed snapshot and journal intact across reads and refusals", async () => {
    const f = await fixture();
    try {
      const before = JSON.stringify(f.store.snapshot());
      assert.equal((await postOps(f.origin, LIST_CLIENTS)).status, 200);
      assert.equal((await postOps(f.origin, JSON.stringify({ operation: "archive_client", arguments: {} }))).status, 400);
      const excess = " ".repeat(DEFAULT_MAX_BODY_BYTES + 1 - Buffer.byteLength(LIST_CLIENTS)) + LIST_CLIENTS;
      assert.equal((await postOps(f.origin, excess)).status, 413);
      assert.equal((await postOps(f.origin, "{")).status, 400);
      assert.equal(JSON.stringify(f.store.snapshot()), before);
      const reply = await postOps(f.origin, LIST_CLIENTS);
      assert.equal(reply.status, 200);
      const names = (JSON.parse(reply.body) as { result: { clients: Array<{ name: string }> } }).result.clients.map(
        (client) => client.name,
      );
      assert.deepEqual(names, ["North"]);
    } finally {
      await f.close();
    }
  });
});

describe("POST /api/ops reply details and fallbacks", () => {
  it("sends an exact UTF-8 Content-Length for a non-ASCII client name", async () => {
    const store = await openStore(tempDir());
    const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
    try {
      await store.createClient({ name: "Zürich Ü" });
      const reply = await postOps(server.origin, LIST_CLIENTS);
      assert.equal(reply.status, 200);
      assert.equal(reply.headers["content-length"], String(Buffer.byteLength(reply.body, "utf8")));
      assert.ok(Buffer.byteLength(reply.body, "utf8") > reply.body.length);
      const parsed = JSON.parse(reply.body) as { result: { clients: Array<{ name: string }> } };
      assert.equal(parsed.result.clients[0]?.name, "Zürich Ü");
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("keeps snapshot order and excludes archived clients", async () => {
    const store = await openStore(tempDir());
    const server = await startServerFor(store);
    try {
      await store.createClient({ name: "Alpha" });
      const beta = await store.createClient({ name: "Beta" });
      await store.createClient({ name: "Gamma" });
      await store.setArchived("client", beta.id, true);
      const reply = await postOps(server.origin, LIST_CLIENTS);
      const parsed = JSON.parse(reply.body) as { result: { clients: Array<{ name: string }> } };
      assert.deepEqual(parsed.result.clients.map((client) => client.name), ["Alpha", "Gamma"]);
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("falls back to ordinary dispatch when the ops slot is absent", async () => {
    const store = await openStore(tempDir());
    const routes: Routes = { home: { get: okRoute("home") }, health: { get: okRoute("ok") } };
    const server = await startServer({ store, port: 0, routes });
    try {
      const formPost = await postOps(server.origin, "", { contentType: "application/x-www-form-urlencoded" });
      assert.equal(formPost.status, 404);
      assert.equal((await send(server.origin, { method: "GET", path: "/api/ops", origin: null })).status, 404);
    } finally {
      await server.close();
      await store.close();
    }
  });

  it("maps a missing record to a safe 404 and an unexpected failure to a generic 500", async () => {
    const inner = await openStore(tempDir());
    try {
      const missingStore = wrapSnapshot(inner, () => {
        throw new MissingRecordError("client-9 is missing at /tmp/secret");
      });
      const missing = runOperation(missingStore, () => new Date(), Buffer.from(LIST_CLIENTS));
      assert.ok(!("then" in missing), "the dispatch is a plain synchronous reply");
      assert.equal(missing.status, 404);
      assert.deepEqual(JSON.parse(missing.body), { error: "Not found." });
      assert.equal(missing.body.includes("/tmp/secret"), false);

      const failingStore = wrapSnapshot(inner, () => {
        throw new Error("boom at /tmp/workspace.json\n  at store.ts:1");
      });
      const failing = runOperation(failingStore, () => new Date(), Buffer.from(LIST_CLIENTS));
      assert.ok(!("then" in failing), "the dispatch is a plain synchronous reply");
      assert.equal(failing.status, 500);
      assert.deepEqual(JSON.parse(failing.body), { error: "An unexpected error occurred." });
      assert.equal(failing.body.includes("workspace.json"), false);

      const server = await startServer({ store: failingStore, port: 0, routes: registerRoutes(failingStore) });
      try {
        const reply = await postOps(server.origin, LIST_CLIENTS);
        assert.equal(reply.status, 500);
        assert.equal(reply.headers["content-type"], "application/json; charset=utf-8");
        assert.equal(reply.headers["cache-control"], "no-store");
        assert.deepEqual(JSON.parse(reply.body), { error: "An unexpected error occurred." });
        assert.equal(reply.body.includes("boom"), false);
      } finally {
        await server.close();
      }
    } finally {
      await inner.close();
    }
  });
});

async function startServerFor(store: Store) {
  return startServer({ store, port: 0, routes: registerRoutes(store) });
}
