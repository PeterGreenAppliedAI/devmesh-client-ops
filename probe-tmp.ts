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
  if (method === "POST") {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers.origin = base;
  }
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
  return m[1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
function fieldReason(body: string, field: string): string {
  const re = new RegExp(`data-field-error="${field}"[^>]*>(.*?)</p>`, "s");
  const m = re.exec(body);
  return m === null ? "<none>" : m[1]!.replace(/\s+/g, " ").trim();
}
function selectedLabel(body: string, key: string): string {
  const sel = new RegExp(`<select[^>]*data-placement-select="${key}"[^>]*>(.*?)</select>`, "s").exec(body)?.[1] ?? "";
  const m = /<option[^>]*selected[^>]*>(.*?)<\/option>/s.exec(sel);
  return m === null ? "<none>" : m[1]!.replace(/\s+/g, " ").trim();
}
const dir = mkdtempSync(join(tmpdir(), "probe-"));
const now = () => new Date("2026-12-18T09:00:00.000Z");
const store = await openStore(dir, { now });
await store.createClient({ name: "Northwind Advisory" });
await store.createEngagement({ clientId: "client-1", name: "Spring Planning Review", hourlyRate: 100, roundingRule: "quarter_hour" });
await store.createProject({ engagementId: "engagement-1", name: "Website Refresh" });
await store.createProject({ engagementId: "engagement-1", name: "Review" });
await store.createEngagement({ clientId: "client-1", name: "Annual Advisory Retainer", hourlyRate: 200, roundingRule: "half_hour" });
await store.createProject({ engagementId: "engagement-2", name: "Retainer Review" });
const server = await startServer({ store, port: 0, routes: registerRoutes(store, { now }), now });
const base = server.origin;
const form = (extra: Record<string, string>) => ({
  clientId: "client-1", engagementId: "engagement-2", projectId: "project-1",
  date: "2026-12-18", minutes: "0", kind: "prep", type: "billable", description: "", action: "confirm", ...extra,
});
let r = await send(base, { method: "POST", path: "/new/time-entry", form: form({}) });
console.log("STEP1 status", r.status, "alert:", alertOf(r.body));
console.log("  projectReason:", fieldReason(r.body, "projectId"));
console.log("  minutesReason:", fieldReason(r.body, "minutes"));
console.log("  projectLabel:", selectedLabel(r.body, "project"));
r = await send(base, { method: "POST", path: "/new/time-entry", form: form({ minutes: "30", description: "Planning" }) });
console.log("STEP2 status", r.status, "alert:", alertOf(r.body));
console.log("  projectReason:", fieldReason(r.body, "projectId"));
await store.setArchived("project", "project-1", true);
r = await send(base, { method: "POST", path: "/new/time-entry", form: form({ minutes: "30", description: "Planning" }) });
console.log("STEP3 status", r.status, "alert:", alertOf(r.body));
console.log("  projectReason:", fieldReason(r.body, "projectId"));
console.log("  projectLabel:", selectedLabel(r.body, "project"));
r = await send(base, { method: "POST", path: "/new/time-entry", form: form({ minutes: "30", description: "Planning", projectId: "project-3" }) });
console.log("STEP4 status", r.status, "location:", r.headers.location, "entries:", store.snapshot().timeEntries?.length);
await store.setArchived("project", "project-1", false);
r = await send(base, { method: "POST", path: "/new/time-entry", form: form({ projectId: "project-99", minutes: "30", description: "Planning" }) });
console.log("UNKNOWN status", r.status, "alert:", alertOf(r.body), "| reason:", fieldReason(r.body, "projectId"), "| label:", selectedLabel(r.body, "project"));
r = await send(base, { method: "POST", path: "/new/time-entry", form: form({ projectId: "project-1", engagementId: "engagement-1", minutes: "30", description: "Planning", clientId: "client-9" }) });
console.log("UNKNOWN-CLIENT status", r.status, "alert:", alertOf(r.body), "| clientReason:", fieldReason(r.body, "clientId"));
await server.close();
await store.close();
