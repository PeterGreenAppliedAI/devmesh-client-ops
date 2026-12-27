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
function reasonOf(body: string, field: string): string {
  const m = new RegExp(`data-field-error="${field}"[^>]*>(.*?)</p>`, "s").exec(body);
  return m === null ? "<none>" : m[1]!.replace(/\s+/g, " ").trim();
}
const dir = mkdtempSync(join(tmpdir(), "probe-"));
const now = () => new Date("2026-12-18T09:00:00.000Z");
const store = await openStore(dir, { now });
await store.createClient({ name: "North" });
await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100, roundingRule: "quarter_hour" });
await store.createProject({ engagementId: "engagement-1", name: "Rollout" });
await store.createClient({ name: "South" });
await store.createEngagement({ clientId: "client-2", name: "Advisory", hourlyRate: 120, roundingRule: "quarter_hour" });
await store.createEngagement({ clientId: "client-2", name: "Support", hourlyRate: 200, roundingRule: "half_hour" });
await store.createProject({ engagementId: "engagement-3", name: "Pilot" });
const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now }), now });
const base = server.origin;
const baseForm = (extra: Record<string,string>) => ({ clientId:"client-1", engagementId:"engagement-1", projectId:"", date:"2026-12-18", minutes:"30", kind:"prep", type:"billable", description:"Planning", action:"confirm", ...extra });
let r;
r = await send(base, { method:"POST", path:"/new/time-entry", form: baseForm({ clientId:"client-2", engagementId:"engagement-1", projectId:"" }) });
console.log("FOREIGN ENG (raw parent mismatch):", r.status, "alert:", alertOf(r.body), "| engReason:", reasonOf(r.body,"engagementId"));
r = await send(base, { method:"POST", path:"/new/time-entry", form: baseForm({ clientId:"client-1", engagementId:"engagement-2", projectId:"" }) });
console.log("FOREIGN ENG other client:", r.status, "alert:", alertOf(r.body), "| engReason:", reasonOf(r.body,"engagementId"));
r = await send(base, { method:"POST", path:"/new/time-entry", form: baseForm({ clientId:"client-1", engagementId:"engagement-9", projectId:"" }) });
console.log("UNKNOWN ENG:", r.status, "alert:", alertOf(r.body), "| engReason:", reasonOf(r.body,"engagementId"));
r = await send(base, { method:"POST", path:"/new/time-entry", form: baseForm({ clientId:"client-9", engagementId:"", projectId:"" }) });
console.log("UNKNOWN CLIENT:", r.status, "alert:", alertOf(r.body), "| clientReason:", reasonOf(r.body,"clientId"));
r = await send(base, { method:"POST", path:"/new/time-entry", form: baseForm({ clientId:"client-1", engagementId:"engagement-1", projectId:"project-9" }) });
console.log("UNKNOWN PROJ:", r.status, "alert:", alertOf(r.body), "| projReason:", reasonOf(r.body,"projectId"));
r = await send(base, { method:"POST", path:"/new/time-entry", form: baseForm({ clientId:"client-1", engagementId:"engagement-2", projectId:"project-1" }) });
console.log("MISMATCH PROJ:", r.status, "alert:", alertOf(r.body), "| projReason:", reasonOf(r.body,"projectId"));
await server.close(); await store.close();
