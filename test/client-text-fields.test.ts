/**
 * The six client profile text fields share one allowlist across the create and
 * edit handlers, characterized through the registered form routes and a real
 * on-disk store: creation, partial edit, explicit empty optional text with a
 * cleared rate, and the no-JavaScript correction flow.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { registerRoutes } from "../src/index.ts";
import { startServer } from "../src/server.ts";
import { openStore, type Store } from "../src/store.ts";
import { runOperation } from "../src/ops-api.ts";
import { readForm } from "./form-page.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-text-fields-"));
  roots.push(dir);
  return dir;
}

interface Running {
  readonly origin: string;
  readonly store: Store;
  close(): Promise<void>;
}

/** Start a server over a real on-disk store on an ephemeral port. */
async function running(): Promise<Running> {
  const store = await openStore(tempDir());
  const server = await startServer({ store, port: 0, routes: registerRoutes(store) });
  return {
    origin: server.origin,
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

/** Post a url-encoded form to the running server and report its answer. */
function post(origin: string, path: string, form: Readonly<Record<string, string>>): Promise<Reply> {
  const url = new URL(origin);
  const body = new URLSearchParams(form).toString();
  const headers: Record<string, string | number> = {
    host: url.host,
    "content-length": Buffer.byteLength(body),
    "content-type": "application/x-www-form-urlencoded",
    origin,
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: Number(url.port), method: "POST", path, headers, agent: false },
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

function redirectTarget(reply: Reply): string {
  assert.equal(reply.status, 303);
  const location = String(reply.headers.location ?? "");
  assert.ok(location.startsWith("/"), `redirect location must be internal, got ${location}`);
  return location;
}

/** The client detail from `get_client`, parsed from its JSON body. */
function clientOf(store: Store, id: string): Record<string, unknown> {
  const bytes = new TextEncoder().encode(JSON.stringify({ operation: "get_client", arguments: { clientId: id } }));
  const reply = runOperation(store, () => new Date("2026-12-18T12:00:00.000Z"), bytes);
  assert.ok(!("then" in reply), "get_client is a synchronous reply");
  assert.equal(reply.status, 200, reply.body);
  return (JSON.parse(reply.body) as { result: { client: Record<string, unknown> } }).result.client;
}

const CREATED = {
  name: "North",
  background: "History",
  contacts: "Ada",
  stakeholders: "Board",
  requirements: "Audit",
  objectives: "Launch",
} as const;

describe("the shared client profile text fields", () => {
  it("D1: creates a client with the six text fields and a decimal rate", async () => {
    const server = await running();
    try {
      const created = await post(server.origin, "/clients/new", { ...CREATED, hourlyRate: "85.50" });
      assert.equal(redirectTarget(created), "/clients/client-1");
      const stored = server.store.snapshot().clients[0]!;
      assert.equal(stored.name, "North");
      assert.equal(stored.background, "History");
      assert.equal(stored.contacts, "Ada");
      assert.equal(stored.stakeholders, "Board");
      assert.equal(stored.requirements, "Audit");
      assert.equal(stored.objectives, "Launch");
      assert.equal(stored.hourlyRate, 85.5);
    } finally {
      await server.close();
    }
  });

  it("D2: edits all six text fields and keeps an omitted rate", async () => {
    const server = await running();
    try {
      const created = await post(server.origin, "/clients/new", { ...CREATED, hourlyRate: "85.50" });
      assert.equal(redirectTarget(created), "/clients/client-1");
      const edited = await post(server.origin, "/clients/client-1/edit", {
        name: "North West",
        background: "Revised",
        contacts: "Sam",
        stakeholders: "Team",
        requirements: "Review",
        objectives: "Ship",
      });
      assert.equal(redirectTarget(edited), "/clients/client-1");
      const stored = server.store.snapshot().clients[0]!;
      assert.equal(stored.id, "client-1");
      assert.equal(stored.name, "North West");
      assert.equal(stored.background, "Revised");
      assert.equal(stored.contacts, "Sam");
      assert.equal(stored.stakeholders, "Team");
      assert.equal(stored.requirements, "Review");
      assert.equal(stored.objectives, "Ship");
      assert.equal(stored.hourlyRate, 85.5);
    } finally {
      await server.close();
    }
  });

  it("D3: an edit of empty contacts and a cleared rate keeps the other text", async () => {
    const server = await running();
    try {
      const client = await server.store.createClient({
        name: "North",
        background: "History",
        contacts: "Ada",
        hourlyRate: 85.5,
      });
      const reply = await post(server.origin, `/clients/${client.id}/edit`, { contacts: "", hourlyRate: "" });
      assert.equal(redirectTarget(reply), `/clients/${client.id}`);
      const stored = server.store.snapshot().clients[0]!;
      assert.equal(stored.contacts, "");
      assert.equal(stored.name, "North");
      assert.equal(stored.background, "History");
      assert.equal(stored.hourlyRate, undefined);
      assert.equal(clientOf(server.store, client.id).hourlyRate, null);
    } finally {
      await server.close();
    }
  });

  it("D4: corrects a blank name and a negative rate without JavaScript", async () => {
    const server = await running();
    try {
      const blankName = await post(server.origin, "/clients/new", { name: "", contacts: "Ada" });
      assert.equal(blankName.status, 400);
      const blankForm = readForm(blankName.body);
      assert.equal(blankForm.control("name")!.value, "");
      assert.equal(blankForm.control("contacts")!.value, "Ada");
      assert.ok(blankForm.inlineErrorsFor("name").includes("Name is required"));
      assert.equal(server.store.snapshot().clients.length, 0, "the blank-name refusal committed no client");

      const negative = await post(server.origin, blankForm.action, {
        ...blankForm.values,
        name: "North",
        hourlyRate: "-1",
      });
      assert.equal(negative.status, 400);
      const rateForm = readForm(negative.body);
      assert.ok(
        rateForm.inlineErrorsFor("hourlyRate").includes(
          "Hourly rate ($) must be a nonnegative dollar amount with at most two decimal places",
        ),
      );
      assert.equal(rateForm.control("name")!.value, "North");
      assert.equal(rateForm.control("contacts")!.value, "Ada");
      assert.equal(server.store.snapshot().clients.length, 0, "the rate refusal committed no client");

      const saved = await post(server.origin, rateForm.action, { ...rateForm.values, hourlyRate: "90" });
      assert.equal(redirectTarget(saved), "/clients/client-1");
      const clients = server.store.snapshot().clients;
      assert.equal(clients.length, 1);
      assert.equal(clients[0]!.name, "North");
      assert.equal(clients[0]!.contacts, "Ada");
      assert.equal(clients[0]!.hourlyRate, 90);
    } finally {
      await server.close();
    }
  });
});
