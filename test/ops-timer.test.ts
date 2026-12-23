/**
 * The five stopwatch operations of the loopback JSON endpoint and the shared
 * MCP catalogue: `start_timer`, `pause_timer`, `resume_timer`,
 * `get_running_timer` and `stop_timer`.
 *
 * Every scenario drives the real `runOperation` dispatch and the real MCP
 * bridge over one temporary workspace, with one mutable fixed-UTC clock handed
 * to the harness's route clock, the store's own commit clock and the direct
 * dispatch, so the stopwatch transitions, the elapsed calculation and the
 * committed projections are compared against the store snapshot straight away.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOperation, type OpsReply } from "../src/ops-api.ts";
import type { Store } from "../src/store.ts";
import type { McpHarness } from "./mcp-harness.ts";
import { startHarness } from "./mcp-harness.ts";

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value as Json;
}

function singleText(result: unknown): string {
  const content = (result as { readonly content?: readonly { readonly type?: string; readonly text?: string }[] }).content;
  assert.ok(Array.isArray(content), "the reply carries a content array");
  assert.equal(content.length, 1, "the reply carries exactly one content block");
  const block = content[0];
  assert.equal(block.type, "text", "the single content block is text");
  return block.text ?? "";
}

interface FixedClock {
  readonly now: () => Date;
  /** Set the fixed instant to the given UTC date and time on 2026-12-21. */
  readonly at: (hour: number, minute?: number) => void;
}

function fixedClock(startHour = 9, startMinute = 0): FixedClock {
  let instant = Date.UTC(2026, 11, 21, startHour, startMinute);
  return {
    now: () => new Date(instant),
    at: (hour, minute = 0) => {
      instant = Date.UTC(2026, 11, 21, hour, minute);
    },
  };
}

const opened: McpHarness[] = [];
after(async () => {
  for (const owned of opened) await owned.close();
});

async function withClockHarness(run: (started: McpHarness, clock: FixedClock) => Promise<void>): Promise<void> {
  const clock = fixedClock();
  const started = await startHarness({ now: clock.now, storeNow: clock.now });
  opened.push(started);
  try {
    await run(started, clock);
  } finally {
    await started.close();
  }
}

/** Seed North with Build (engagement-1) plus project-1 and a second engagement. */
async function seed(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
  await store.createEngagement({ clientId: "client-1", name: "Build", hourlyRate: 100 });
  await store.createProject({ engagementId: "engagement-1", name: "Launch" });
  await store.createEngagement({ clientId: "client-1", name: "Support", hourlyRate: 100 });
}

function bytes(operation: string, args: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ operation, arguments: args }));
}

function dispatch(harness: McpHarness, clock: FixedClock, operation: string, args: Record<string, unknown> = {}): OpsReply {
  return runOperation(harness.store, clock.now, bytes(operation, args));
}

async function settled(reply: OpsReply): Promise<OpsReply> {
  return Promise.resolve(reply as OpsReply & PromiseLike<OpsReply>);
}

async function callJson(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<Json> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.notEqual(outcome.isError, true, `${name} succeeds`);
  return obj(JSON.parse(singleText(outcome)));
}

async function callError(harness: McpHarness, name: string, args: Record<string, unknown>): Promise<string> {
  const outcome = await harness.client.callTool({ name, arguments: args });
  assert.equal(outcome.isError, true, `${name} is refused`);
  return singleText(outcome);
}

/** One settled write through the real dispatch, parsed from its JSON reply. */
async function write(
  harness: McpHarness,
  clock: FixedClock,
  operation: string,
  args: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly result: Json; readonly body: string }> {
  const outcome = await settled(dispatch(harness, clock, operation, args));
  const parsed = JSON.parse(outcome.body) as Json;
  if (outcome.status !== 200) {
    return { status: outcome.status, result: parsed, body: outcome.body };
  }
  return {
    status: outcome.status,
    result: obj(parsed["result"]),
    body: outcome.body,
  };
}

function read(harness: McpHarness, clock: FixedClock, operation: string, args: Record<string, unknown> = {}): { readonly status: number; readonly result: Json; readonly body: string } {
  const reply = dispatch(harness, clock, operation, args);
  assert.equal(typeof (reply as unknown as { then?: unknown }).then, "undefined", "a timer read is a plain synchronous reply");
  const parsed = JSON.parse(reply.body) as Json;
  return {
    status: reply.status,
    result: reply.status === 200 ? obj(parsed["result"]) : parsed,
    body: reply.body,
  };
}

function committed(harness: McpHarness): Json {
  return obj(JSON.parse(readFileSync(join(harness.directory, "workspace.json"), "utf8")));
}

const SCOPE_PROJECT = {
  client: { id: "client-1", name: "North" },
  engagement: { id: "engagement-1", name: "Build" },
  project: { id: "project-1", name: "Launch" },
};

describe("operations: stopwatch discovery", () => {
  it("advertises the five tools with closed schemas, vocabulary and descriptions", async () => {
    await withClockHarness(async (started) => {
      const listed = await started.client.listTools();
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
      type Property = { readonly type: string; readonly description: string };
      type Schema = {
        readonly type: string;
        readonly properties: Record<string, Property>;
        readonly required: readonly string[];
        readonly additionalProperties: boolean;
      };
      const schemaOf = (name: string): { readonly tool: (typeof listed.tools)[number]; readonly schema: Schema } => {
        const tool = byName.get(name);
        assert.ok(tool !== undefined, `${name} is advertised`);
        return { tool, schema: tool.inputSchema as unknown as Schema };
      };

      const start = schemaOf("start_timer");
      assert.deepEqual(Object.keys(start.schema.properties), ["clientId", "engagementId", "projectId", "kind", "note"]);
      assert.deepEqual([...start.schema.required], []);
      assert.equal(start.schema.additionalProperties, false);
      assert.equal(start.schema.properties.kind.type, "string");
      const startText = JSON.stringify(start.tool);
      for (const word of ["research", "meeting", "build", "prep", "admin", "single-line", "atomically", "replaced"]) {
        assert.ok(startText.includes(word), `start_timer discovery names ${word}`);
      }

      for (const name of ["pause_timer", "resume_timer", "get_running_timer"]) {
        const { schema, tool } = schemaOf(name);
        assert.deepEqual(Object.keys(schema.properties), [], `${name} takes no arguments`);
        assert.deepEqual([...schema.required], []);
        assert.equal(schema.additionalProperties, false);
        assert.ok(JSON.stringify(tool).includes("timer"), `${name} describes its timer result`);
      }

      const stop = schemaOf("stop_timer");
      assert.deepEqual(Object.keys(stop.schema.properties), ["description", "endedAt"]);
      assert.deepEqual([...stop.schema.required], []);
      assert.equal(stop.schema.additionalProperties, false);
      const stopText = JSON.stringify(stop.tool);
      for (const word of ["timezone", "UTC", "over12Hours", "description", "note", "endedAt"]) {
        assert.ok(stopText.includes(word), `stop_timer discovery names ${word}`);
      }

      assert.equal(listed.tools.length, 31, "the catalogue now advertises 31 tools");
    });
  });
});

describe("operations: stopwatch D1, D2 and D3", () => {
  it("runs one session from start through pause, resume, replacement and an explicit-UTC stop", async () => {
    await withClockHarness(async (started, clock) => {
      await seed(started.store);

      // D1: start at 09:00 for project-1, read at 09:12.
      clock.at(9, 0);
      const startedReply = await write(started, clock, "start_timer", {
        projectId: "project-1",
        kind: "research",
        note: "Read the brief",
      });
      assert.equal(startedReply.status, 200, startedReply.body);
      const timer = obj(startedReply.result["timer"]);
      assert.equal(timer["clientId"], "client-1");
      assert.equal(timer["engagementId"], "engagement-1");
      assert.equal(timer["projectId"], "project-1");
      assert.equal(timer["startedAt"], "2026-12-21T09:00:00.000Z");
      assert.equal(timer["kind"], "research");
      assert.equal(timer["note"], "Read the brief");
      assert.equal(timer["pausedMs"], 0);
      assert.equal(timer["paused"], false);
      assert.equal(timer["elapsedMinutes"], 0);
      assert.deepEqual(timer["scope"], SCOPE_PROJECT);

      clock.at(9, 12);
      const readAt0912 = read(started, clock, "get_running_timer");
      assert.equal(readAt0912.status, 200);
      const at0912 = obj(readAt0912.result["timer"]);
      assert.equal(at0912["kind"], "research");
      assert.equal(at0912["projectId"], "project-1");
      assert.equal(at0912["elapsedMinutes"], 12);
      assert.equal(at0912["paused"], false);

      // Pause at 09:12, resume at 09:22: ten closed minutes, fifteen active at 09:25.
      const paused = obj((await write(started, clock, "pause_timer")).result["timer"]);
      assert.equal(paused["paused"], true);
      assert.equal(paused["pausedMs"], 0);
      assert.equal(paused["elapsedMinutes"], 12);

      clock.at(9, 22);
      const resumed = obj((await write(started, clock, "resume_timer")).result["timer"]);
      assert.equal(resumed["paused"], false);
      assert.equal(resumed["pausedMs"], 600_000);

      clock.at(9, 25);
      const at0925 = obj(read(started, clock, "get_running_timer").result["timer"]);
      assert.equal(at0925["elapsedMinutes"], 15);
      assert.equal(at0925["pausedMs"], 600_000);
      for (const privateKey of ["pausedAt", "pauses", "elapsedMs"]) {
        assert.equal(Object.prototype.hasOwnProperty.call(at0925, privateKey), false, `the timer omits ${privateKey}`);
      }

      // D2: a build timer for engagement-2 at 09:25 replaces the session,
      // saving the previous fifteen minutes as a visible draft.
      const replacement = await write(started, clock, "start_timer", {
        engagementId: "engagement-2",
        kind: "build",
      });
      assert.equal(replacement.status, 200, replacement.body);
      const second = obj(replacement.result["timer"]);
      assert.equal(second["engagementId"], "engagement-2");
      assert.equal(second["kind"], "build");
      assert.equal(second["note"], "");
      assert.equal(second["elapsedMinutes"], 0);
      assert.equal(Object.prototype.hasOwnProperty.call(second, "projectId"), false);
      assert.deepEqual(second["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-2", name: "Support" },
        project: null,
      });

      const listed = obj((await callJson(started, "list_time_entries", { projectId: "project-1" })) as Json);
      const entries = listed["entries"] as readonly Json[];
      assert.equal(entries.length, 1, "the replaced session is saved as one draft");
      const draft = entries[0];
      assert.equal(draft["id"], "time-1");
      assert.equal(draft["minutes"], 15);
      assert.equal(draft["kind"], "research");
      assert.equal(draft["source"], "timer");
      assert.equal(draft["state"], "draft");
      assert.equal(draft["type"], "billable");
      assert.equal(draft["description"], "Read the brief");
      assert.equal(draft["startedAt"], "2026-12-21T09:00:00.000Z");
      assert.equal(draft["endedAt"], "2026-12-21T09:25:00.000Z");

      const at0925Second = obj(read(started, clock, "get_running_timer").result["timer"]);
      assert.equal(at0925Second["engagementId"], "engagement-2");
      assert.equal(at0925Second["elapsedMinutes"], 0);

      // D3: stop at 10:00 with an explicit 09:45 UTC end and a description.
      clock.at(10, 0);
      const stopped = await write(started, clock, "stop_timer", {
        endedAt: "2026-12-21T09:45:00Z",
        description: "Build layout",
      });
      assert.equal(stopped.status, 200, stopped.body);
      const stoppedEntry = obj(stopped.result["timeEntry"]);
      assert.equal(stoppedEntry["id"], "time-2");
      assert.equal(stoppedEntry["minutes"], 20);
      assert.equal(stoppedEntry["kind"], "build");
      assert.equal(stoppedEntry["description"], "Build layout");
      assert.equal(stoppedEntry["endedAt"], "2026-12-21T09:45:00.000Z");
      assert.equal(stoppedEntry["startedAt"], "2026-12-21T09:25:00.000Z");
      // Quarter-hour rounding keeps 20 minutes at 15 billed minutes: 0.25 h at $100/h.
      assert.equal(stoppedEntry["hours"], 0.25);
      assert.equal(stoppedEntry["amount"], 25);
      assert.equal(stoppedEntry["source"], "timer");
      assert.equal(stoppedEntry["state"], "draft");
      assert.equal(stoppedEntry["over12Hours"], false);
      assert.deepEqual(stoppedEntry["scope"], {
        client: { id: "client-1", name: "North" },
        engagement: { id: "engagement-2", name: "Support" },
        project: null,
      });
      for (const privateKey of ["pauseHistory", "originalEndedAt", "pauseEvidence"]) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(stoppedEntry, privateKey),
          false,
          `the stopped entry omits ${privateKey}`,
        );
      }

      assert.deepEqual(read(started, clock, "get_running_timer").result, { timer: null });
      assert.equal(committed(started)["runningTimer"], null, "the session is cleared on disk");
      assert.equal(committed(started)["timeEntries"] instanceof Array, true);
    });
  });
});

describe("operations: stopwatch refusals and normalization", () => {
  it("refuses a stop before any session and then stops a valid session in the same workspace", async () => {
    await withClockHarness(async (started, clock) => {
      await seed(started.store);

      clock.at(9, 0);
      const beforeStart = await write(started, clock, "stop_timer");
      assert.equal(beforeStart.status, 400);
      assert.equal(beforeStart.result["error"], "There is no running timer to stop");

      const pauseBefore = await write(started, clock, "pause_timer");
      assert.equal(pauseBefore.status, 400);
      assert.equal(pauseBefore.result["error"], "There is no running timer to pause");

      const resumeBefore = await write(started, clock, "resume_timer");
      assert.equal(resumeBefore.status, 400);
      assert.equal(resumeBefore.result["error"], "There is no running timer to resume");

      assert.deepEqual(read(started, clock, "get_running_timer").result, { timer: null });

      const startedOk = await write(started, clock, "start_timer", { projectId: "project-1", note: "Notes" });
      assert.equal(startedOk.status, 200, startedOk.body);

      const alreadyPaused = await write(started, clock, "resume_timer");
      assert.equal(alreadyPaused.status, 400);
      assert.equal(alreadyPaused.result["error"], "The running timer is not paused");

      clock.at(9, 5);
      assert.equal((await write(started, clock, "pause_timer")).status, 200);
      const secondPause = await write(started, clock, "pause_timer");
      assert.equal(secondPause.status, 400);
      assert.equal(secondPause.result["error"], "The running timer is already paused");

      clock.at(9, 20);
      const resumed = await write(started, clock, "resume_timer");
      assert.equal(resumed.status, 200, resumed.body);
      assert.equal(obj(resumed.result["timer"])["pausedMs"], 900_000);

      clock.at(10, 0);
      const stop = await write(started, clock, "stop_timer", {});
      assert.equal(stop.status, 200, stop.body);
      const entry = obj(stop.result["timeEntry"]);
      // Sixty minutes elapsed less the fifteen paused minutes leaves 45 active.
      assert.equal(entry["minutes"], 45);
      assert.equal(entry["hours"], 0.75);
      assert.equal(entry["description"], "Notes", "an omitted description falls back to the session note");
      assert.equal(entry["endedAt"], "2026-12-21T10:00:00.000Z", "an omitted endedAt uses the commit instant");
      assert.equal(entry["over12Hours"], false);
      assert.deepEqual(read(started, clock, "get_running_timer").result, { timer: null });

      const secondStop = await write(started, clock, "stop_timer");
      assert.equal(secondStop.status, 400);
      assert.equal(secondStop.result["error"], "There is no running timer to stop");
    });
  });

  it("normalizes numeric offsets to canonical UTC and refuses impossible or zoneless instants", async () => {
    await withClockHarness(async (started, clock) => {
      await seed(started.store);

      clock.at(9, 0);
      await write(started, clock, "start_timer", { projectId: "project-1" });

      clock.at(10, 0);
      const refusals: readonly (readonly [string, string, string])[] = [
        ["2026-12-21T09:45:00", "timer stop.endedAt must be an ISO timestamp with an explicit timezone", "a missing timezone"],
        ["2026-12-21", "timer stop.endedAt must be an ISO timestamp with an explicit timezone", "a date with no time"],
        ["2026-12-21T09:45:00.000", "timer stop.endedAt must be an ISO timestamp with an explicit timezone", "milliseconds without a zone"],
        ["2026-02-30T09:45:00Z", "timer stop.endedAt must be a real calendar date", "an impossible calendar day"],
        ["2026-12-21T24:00:00Z", "timer stop.endedAt must be a real time of day", "an impossible hour"],
        ["2026-12-21T09:60:00Z", "timer stop.endedAt must be a real time of day", "an impossible minute"],
        ["2026-12-21T09:45:00+25:00", "timer stop.endedAt must carry a valid timezone offset", "an out-of-range offset"],
        ["2026-12-21T09:45:00+02:99", "timer stop.endedAt must carry a valid timezone offset", "an out-of-range offset minute"],
      ];
      for (const [endedAt, reason, label] of refusals) {
        const refused = await write(started, clock, "stop_timer", { endedAt });
        assert.equal(refused.status, 400, label);
        assert.equal(refused.result["error"], reason, label);
      }
      // Every refusal left the session running.
      assert.equal(obj(read(started, clock, "get_running_timer").result["timer"])["engagementId"], "engagement-1");

      const beforeStart = await write(started, clock, "stop_timer", { endedAt: "2026-12-21T08:59:00Z" });
      assert.equal(beforeStart.status, 400);
      assert.equal(beforeStart.result["error"], "end must not precede start");

      const afterNow = await write(started, clock, "stop_timer", { endedAt: "2026-12-21T10:01:00Z" });
      assert.equal(afterNow.status, 400);
      assert.equal(afterNow.result["error"], "end must not be after now");

      // 11:45+02:00 is 09:45 UTC: the canonical end is stored in UTC.
      const stopped = await write(started, clock, "stop_timer", {
        endedAt: "2026-12-21T11:45:00+02:00",
        description: "  Trimmed layout  ",
      });
      assert.equal(stopped.status, 200, stopped.body);
      const entry = obj(stopped.result["timeEntry"]);
      assert.equal(entry["startedAt"], "2026-12-21T09:00:00.000Z");
      assert.equal(entry["endedAt"], "2026-12-21T09:45:00.000Z");
      assert.equal(entry["minutes"], 45);
      assert.equal(entry["description"], "Trimmed layout");
    });
  });

  it("refuses transitions without a session, closed schemas, mistyped and multi-line text", async () => {
    await withClockHarness(async (started, clock) => {
      await seed(started.store);

      clock.at(9, 0);
      const unknownArgument = await write(started, clock, "start_timer", { projectId: "project-1", archive: true });
      assert.equal(unknownArgument.status, 400);
      assert.equal(unknownArgument.result["error"], "Unknown argument: archive.");

      const extraOnPause = await write(started, clock, "pause_timer", { at: "2026-12-21T09:00:00Z" });
      assert.equal(extraOnPause.status, 400);
      assert.equal(extraOnPause.result["error"], "Unknown argument: at.");

      const extraOnRead = read(started, clock, "get_running_timer", { verbose: true });
      assert.equal(extraOnRead.status, 400);
      assert.equal(extraOnRead.result["error"], "Unknown argument: verbose.");

      const wrongType = await write(started, clock, "start_timer", { projectId: 7 });
      assert.equal(wrongType.status, 400);
      assert.equal(wrongType.result["error"], "Argument projectId must be a string.");

      const invalidKind = await write(started, clock, "start_timer", { projectId: "project-1", kind: "lunch" });
      assert.equal(invalidKind.status, 400);
      assert.equal(invalidKind.result["error"], "Argument kind must be one of meeting, build, prep, research, admin.");

      const multiLine = await write(started, clock, "start_timer", { projectId: "project-1", note: "one\ntwo" });
      assert.equal(multiLine.status, 400);
      assert.equal(multiLine.result["error"], "timer.note must be single-line text");

      const missingPlacement = await write(started, clock, "start_timer", {});
      assert.equal(missingPlacement.status, 400);
      assert.equal(
        missingPlacement.result["error"],
        "Choose a client, engagement or project.",
      );

      const ambiguous = await write(started, clock, "start_timer", { clientId: "client-1" });
      assert.equal(ambiguous.status, 400);
      assert.equal(
        ambiguous.result["error"],
        "Choose an engagement for North (client-1) from Build (engagement-1), Support (engagement-2).",
      );

      const unknownProject = await write(started, clock, "start_timer", { projectId: "project-99" });
      assert.equal(unknownProject.status, 404);
      assert.equal(unknownProject.result["error"], "Unknown project project-99.");

      // Omitted defaults: kind defaults to research and the note to empty text.
      const defaults = await write(started, clock, "start_timer", { engagementId: "engagement-1" });
      assert.equal(defaults.status, 200, defaults.body);
      const timer = obj(defaults.result["timer"]);
      assert.equal(timer["kind"], "research");
      assert.equal(timer["note"], "");

      clock.at(9, 30);
      const multiLineStop = await write(started, clock, "stop_timer", { description: "one\ntwo" });
      assert.equal(multiLineStop.status, 400);
      assert.equal(multiLineStop.result["error"], "timer stop.description must be single-line text");

      const extraStop = await write(started, clock, "stop_timer", { minutes: 5 });
      assert.equal(extraStop.status, 400);
      assert.equal(extraStop.result["error"], "Unknown argument: minutes.");

      const blankDescription = await write(started, clock, "stop_timer", { description: "   " });
      assert.equal(blankDescription.status, 200, blankDescription.body);
      const blankEntry = obj(blankDescription.result["timeEntry"]);
      assert.equal(blankEntry["description"], "", "a blank description falls back through the empty session note");
    });
  });

  it("reports the twelve-hour review flag for a session active past twelve hours", async () => {
    await withClockHarness(async (started, clock) => {
      await seed(started.store);

      clock.at(8, 0);
      await write(started, clock, "start_timer", { projectId: "project-1", note: "Long session" });

      // Thirteen active hours later the store's own commit instant stamps the stop.
      clock.at(21, 0);
      const stop = await write(started, clock, "stop_timer", {});
      assert.equal(stop.status, 200, stop.body);
      const entry = obj(stop.result["timeEntry"]);
      assert.equal(entry["minutes"], 780);
      assert.equal(entry["endedAt"], "2026-12-21T21:00:00.000Z");
      assert.equal(entry["over12Hours"], true);
      assert.equal(entry["description"], "Long session", "an omitted description falls back to the note");
    });
  });
});

describe("operations: stopwatch through MCP", () => {
  it("forwards all five tools and returns the same projections as the direct dispatch", async () => {
    await withClockHarness(async (started, clock) => {
      await seed(started.store);

      clock.at(9, 0);
      const mcpStarted = obj((await callJson(started, "start_timer", { projectId: "project-1", note: "Brief" }))["timer"]);
      assert.equal(mcpStarted["startedAt"], "2026-12-21T09:00:00.000Z");
      assert.deepEqual(mcpStarted["scope"], SCOPE_PROJECT);

      clock.at(9, 12);
      const mcpRead = obj((await callJson(started, "get_running_timer", {}))["timer"]);
      assert.equal(mcpRead["elapsedMinutes"], 12);

      const mcpPaused = obj((await callJson(started, "pause_timer", {}))["timer"]);
      assert.equal(mcpPaused["paused"], true);

      clock.at(9, 22);
      const mcpResumed = obj((await callJson(started, "resume_timer", {}))["timer"]);
      assert.equal(mcpResumed["pausedMs"], 600_000);

      clock.at(9, 25);
      const direct = read(started, clock, "get_running_timer").result;
      assert.deepEqual(obj((await callJson(started, "get_running_timer", {}))["timer"]), obj(direct["timer"]));

      clock.at(10, 0);
      const mcpStop = obj(
        (await callJson(started, "stop_timer", {
          endedAt: "2026-12-21T09:45:00Z",
          description: "Build layout",
        }))["timeEntry"],
      );
      // 09:00 to 09:45 less the ten paused minutes leaves 35 active minutes.
      assert.equal(mcpStop["minutes"], 35);
      assert.equal(mcpStop["endedAt"], "2026-12-21T09:45:00.000Z");
      assert.equal(mcpStop["over12Hours"], false);
      assert.deepEqual(await callJson(started, "get_running_timer", {}), { timer: null });

      assert.equal(await callError(started, "stop_timer", {}), "There is no running timer to stop");
      assert.equal(
        await callError(started, "start_timer", { projectId: "project-1", kind: "lunch" }),
        "Argument kind must be one of meeting, build, prep, research, admin.",
      );
      assert.equal(
        await callError(started, "stop_timer", { endedAt: "2026-12-21T09:45:00" }),
        "timer stop.endedAt must be an ISO timestamp with an explicit timezone",
      );
    });
  });
});
