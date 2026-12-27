import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { registerRoutes } from "./src/index.ts";
import { startServer } from "./src/server.ts";
import { openStore } from "./src/store.ts";
function send(base: string, options: { method?: string; path?: string; form?: Record<string, string> } = {}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const url = new URL(base);
  const method = options.method ?? "GET";
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string | number> = { host: url.host, "content-length": Buffer.byteLength(body) };
  if (method === "POST") { headers["content-type"] = "application/x-www-form-urlencoded"; headers.origin = base; }
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: url.hostname, port: Number(url.port), method, path: options.path ?? "/", headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers as Record<string, string>, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
function alertOf(body: string): string {
  const m = /<div role="alert">(.*?)<\/div>/s.exec(body);
  if (m === null) return "<none>";
  return m[1]!.replace(/<\/li>/g," | ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
const dir = mkdtempSync(join(tmpdir(), "probe-"));
const now = () => new Date("2026-12-18T09:00:00.000Z");
const store = await openStore(dir, { now });
await store.createClient({ name: "North" });
await store.createEngagement({ clientId: "client-1", name: "Build", status: "active" });
await store.createProject({ engagementId: "engagement-1", name: "Rollout", status: "active" });
await store.createClient({ name: "South" });
await store.createEngagement({ clientId: "client-2", name: "Support", status: "active" });
await store.createProject({ engagementId: "engagement-2", name: "Pilot", status: "active" });
await store.createEngagement({ clientId: "client-2", name: "Sales", status: "active" });
const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now }), now });
const base = server.origin;
// bad kind with a valid placement
let r = await send(base, { method: "POST", path: "/time/timer/start", form: { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1", kind: "bogus", note: "", startedAt: "" } });
console.log("BAD KIND:", r.status, alertOf(r.body));
// unknown project
r = await send(base, { method: "POST", path: "/time/timer/start", form: { clientId: "client-1", engagementId: "engagement-1", projectId: "project-9", kind: "prep", note: "Planning", startedAt: "" } });
console.log("UNKNOWN PROJECT:", r.status, alertOf(r.body));
// mismatched parent: project-1 under engagement-2/client-2
r = await send(base, { method: "POST", path: "/time/timer/start", form: { clientId: "client-2", engagementId: "engagement-2", projectId: "project-1", kind: "prep", note: "Planning", startedAt: "" } });
console.log("MISMATCH:", r.status, alertOf(r.body));
// foreign engagement: client-1 with engagement-2
r = await send(base, { method: "POST", path: "/time/timer/start", form: { clientId: "client-1", engagementId: "engagement-2", projectId: "", kind: "prep", note: "Planning", startedAt: "" } });
console.log("FOREIGN ENG:", r.status, alertOf(r.body));
// unknown engagement
r = await send(base, { method: "POST", path: "/time/timer/start", form: { clientId: "client-1", engagementId: "engagement-9", projectId: "", kind: "prep", note: "Planning", startedAt: "" } });
console.log("UNKNOWN ENG:", r.status, alertOf(r.body));
// unknown client
r = await send(base, { method: "POST", path: "/time/timer/start", form: { clientId: "client-9", engagementId: "", projectId: "", kind: "prep", note: "Planning", startedAt: "" } });
console.log("UNKNOWN CLIENT:", r.status, alertOf(r.body));
await server.close(); await store.close();
