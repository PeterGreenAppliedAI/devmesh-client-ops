/**
 * D2: the shared duration limit through the MCP bridge over a 25-hour active
 * session. A replacement start refuses, the original session is kept, the
 * default stop reports the 1 to 1440 minute range with earlier-end guidance,
 * and the retry with an explicit timezone-qualified endedAt (endedAt) saves
 * time-1 with 60 minutes and clears the timer.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { McpHarness } from "./mcp-harness.ts";
import { startHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0]!;
  assert.equal(block.type, "text");
  return block.text ?? "";
}

const opened: McpHarness[] = [];
after(async () => {
  for (const harness of opened) await harness.close();
});

describe("duration limits through the MCP stopwatch tools", () => {
  it("D2: refuses an overlong replacement and stop, then saves time-1 with 60 minutes at the earlier end", async () => {
    let instant = Date.parse("2026-12-21T09:00:00.000Z");
    const clock = () => new Date(instant);
    const harness = await startHarness({ now: clock, storeNow: clock });
    opened.push(harness);
    await harness.store.createClient({ name: "North" });
    await harness.store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100 });
    await harness.store.createEngagement({ clientId: "client-1", name: "Support", hourlyRate: 100 });

    const started = await harness.client.callTool({
      name: "start_timer",
      arguments: { engagementId: "engagement-1", kind: "research", note: "" },
    });
    assert.notEqual(started.isError, true, "the first start succeeds");

    instant = Date.parse("2026-12-22T10:00:00.000Z");
    const replaced = await harness.client.callTool({
      name: "start_timer",
      arguments: { engagementId: "engagement-2" },
    });
    assert.equal(replaced.isError, true, "the overlong replacement is refused");
    const replacementText = singleText(replaced);
    assert.equal(replacementText.includes("Enter 1 to 1440 whole minutes (24 hours maximum)."), true);
    assert.equal(replacementText.includes("earlier end time"), true);

    const running = await harness.client.callTool({ name: "get_running_timer", arguments: {} });
    assert.notEqual(running.isError, true);
    const timer = (JSON.parse(singleText(running)) as { timer: Json }).timer;
    assert.equal(timer["engagementId"], "engagement-1", "the original session is kept");
    assert.equal(timer["startedAt"], "2026-12-21T09:00:00.000Z", "with its original start");

    const ledger = await harness.client.callTool({ name: "list_time_entries", arguments: {} });
    assert.notEqual(ledger.isError, true);
    const listed = JSON.parse(singleText(ledger)) as { entries?: unknown[] };
    assert.equal((listed.entries ?? []).length, 0, "the ledger stays empty");

    const refused = await harness.client.callTool({ name: "stop_timer", arguments: {} });
    assert.equal(refused.isError, true, "the default stop is refused");
    assert.equal(
      singleText(refused),
      "Enter 1 to 1440 whole minutes (24 hours maximum). Choose an earlier end time to stop this timer.",
      "the MCP error carries the range and earlier-end guidance",
    );

    const saved = await harness.client.callTool({
      name: "stop_timer",
      arguments: { endedAt: "2026-12-21T10:00:00Z" },
    });
    assert.notEqual(saved.isError, true, "the earlier end succeeds");
    const entry = (JSON.parse(singleText(saved)) as { timeEntry: Json }).timeEntry;
    assert.equal(entry["id"], "time-1", "the original next id is consumed");
    assert.equal(entry["minutes"], 60, "60 active minutes are saved");

    const cleared = await harness.client.callTool({ name: "get_running_timer", arguments: {} });
    assert.equal((JSON.parse(singleText(cleared)) as { timer: unknown }).timer, null, "the timer is cleared");
    const stored = JSON.parse(readFileSync(join(harness.directory, "workspace.json"), "utf8")) as { timeEntries: Json[] };
    assert.equal(stored.timeEntries.length, 1, "one timer draft is stored");
    assert.equal(stored.timeEntries[0]?.["minutes"], 60);

    const tools = await harness.client.listTools();
    const byName = new Map(tools.tools.map((tool) => [tool.name, tool.description ?? ""]));
    const startDescription = byName.get("start_timer") ?? "";
    const stopDescription = byName.get("stop_timer") ?? "";
    for (const text of [startDescription, stopDescription]) {
      assert.equal(text.includes("1440"), true, "the description states the 1440-minute limit");
    }
    assert.equal(stopDescription.includes("endedAt"), true, "the stop explains the endedAt recovery");
    assert.equal(stopDescription.includes("engagement or client rate"), true, "the stop explains the price recovery");
  });
});
