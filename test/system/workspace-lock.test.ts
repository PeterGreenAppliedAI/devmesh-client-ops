/**
 * System checks for workspace ownership.
 *
 * Every child is the real application entry over a disposable synthetic
 * directory. Contenders are started on different ports, a symlink spelling of
 * the same folder is included, and a save child pauses at the real workspace
 * rename so the kill is synchronised with that operation. Originals are
 * synthetic text and no client data is involved.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openStore } from "../../src/store.ts";
import { sourceHref } from "../../src/transcript-source-pages.ts";
import { openTranscriptStore } from "../../src/transcript-store.ts";
import { get, parseForm, submit } from "../fixtures/transcript-http.ts";
import { startChildServer, type ChildServer } from "./harness.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SAVE_CHILD = join(HERE, "save-child.ts");
const ORIGINAL_TEXT = "Alice: A seeded synthetic original.\n\nBob: It stays through restarts.";
const ORIGINAL_BYTES = new TextEncoder().encode(ORIGINAL_TEXT);

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "workspace-lock-"));
  roots.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function workspacePath(dir: string): string {
  return join(dir, "workspace.json");
}

interface FileSnapshot {
  readonly name: string;
  readonly bytes: Buffer;
}

/** Every regular file below the directory, by relative name and exact bytes. */
function fileSnapshot(directory: string): FileSnapshot[] {
  const files: FileSnapshot[] = [];
  const walk = (relative: string): void => {
    const here = join(directory, relative);
    for (const entry of readdirSync(here, { withFileTypes: true })) {
      const name = relative === "" ? entry.name : join(relative, entry.name);
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile()) files.push({ name, bytes: readFileSync(join(directory, name)) });
    }
  };
  walk("");
  return files.sort((left, right) => left.name.localeCompare(right.name));
}

async function waitForText(child: ChildServer, text: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.stdout().includes(text)) return;
    const exit = child.exitInfo();
    if (exit !== null) {
      throw new Error(`child exited before ${JSON.stringify(text)}: ${JSON.stringify(exit)}\n${child.stderr()}`);
    }
    await delay(20);
  }
  throw new Error(`child did not print ${JSON.stringify(text)} within ${timeoutMs} ms\n${child.stdout()}${child.stderr()}`);
}

async function postClient(origin: string, name: string): Promise<void> {
  const form = parseForm((await get(origin, "/clients/new")).body);
  const reply = await submit(origin, "/clients/new", form, { name });
  assert.equal(reply.status, 303, `client creation is acknowledged: ${reply.body.slice(0, 200)}`);
}

interface SeededOriginal {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceId: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

/** Seed one file original and its transcript through the real transcript store. */
async function seedOriginal(directory: string): Promise<SeededOriginal> {
  const ts = await openTranscriptStore(directory);
  try {
    const client = await ts.store.createClient({ name: "Seeded client" });
    const engagement = await ts.store.createEngagement({
      clientId: client.id,
      name: "Seeded engagement",
    });
    const result = await ts.importTranscript(
      { kind: "file", bytes: ORIGINAL_BYTES, filename: "seed.txt" },
      {
        create: {
          clientId: client.id,
          engagementId: engagement.id,
          title: "Seed meeting",
          date: "2026-01-01",
        },
      },
    );
    const saved = JSON.parse(readFileSync(workspacePath(directory), "utf8"));
    const transcript = saved.transcripts[0];
    const source = transcript.sources[0];
    assert.equal(source.originalSha256, result.transcript.sources[0].originalSha256);
    assert.deepEqual(
      new Uint8Array(readFileSync(join(directory, "originals", source.originalSha256))),
      ORIGINAL_BYTES,
      "the seeded original is stored by its hash",
    );
    return {
      meetingId: transcript.meetingId,
      transcriptId: transcript.id,
      sourceId: source.id,
      sha256: source.originalSha256,
      bytes: ORIGINAL_BYTES,
    };
  } finally {
    await ts.close();
  }
}

describe("system workspace ownership", () => {
  it("row 1: a held folder socket refuses a second startup while the owner keeps serving", async () => {
    const dir = tempDir();
    const owner = await startChildServer({ directory: dir });
    let contender: ChildServer | null = null;
    try {
      const origin = await owner.waitReady();
      await postClient(origin, "Owner client");
      const before = fileSnapshot(dir);
      contender = await startChildServer({ directory: dir });
      const exit = await contender.waitExit();
      assert.equal(exit.code, 1, contender.stderr());
      assert.equal(contender.origin(), null, "the refused contender never listens");
      assert.equal(contender.stdout().includes("Listening on"), false);
      assert.match(contender.stderr(), /Error: This workspace is already open\./);
      assert.deepEqual(fileSnapshot(dir), before, "existing files survive byte for byte");
      assert.equal(existsSync(join(dir, "workspace.lock")), false, "no lock file is created");
      assert.equal((await get(origin, "/health")).status, 200, "the owner continues serving");
    } finally {
      await contender?.cleanup();
      await owner.cleanup();
    }
  });

  it("row 1: a legacy workspace.lock entry refuses startup and is left byte for byte", async () => {
    const dir = tempDir();
    const setup = await openStore(dir);
    try {
      await setup.createClient({ name: "Existing client" });
    } finally {
      await setup.close();
    }
    const legacy = join(dir, "workspace.lock");
    writeFileSync(legacy, "a stale file lock from the previous version\n", "utf8");
    const before = fileSnapshot(dir);
    const refused = await startChildServer({ directory: dir });
    try {
      const exit = await refused.waitExit();
      assert.equal(exit.code, 1, refused.stderr());
      assert.equal(refused.origin(), null, "the refused startup never listens");
      assert.equal(refused.stdout().includes("Listening on"), false);
      assert.match(refused.stderr(), /legacy workspace\.lock entry/);
      assert.deepEqual(fileSnapshot(dir), before, "the legacy entry and workspace data are untouched");
    } finally {
      await refused.cleanup();
    }
    // Removing the legacy entry lets a new holder open the folder.
    rmSync(legacy, { force: true });
    const holder = await startChildServer({ directory: dir });
    try {
      const origin = await holder.waitReady();
      assert.equal((await get(origin, "/health")).status, 200);
    } finally {
      await holder.cleanup();
    }
  });

  it("row 2: exactly one contender owns the folder, including a symlink and after the holder exits", async () => {
    const root = tempDir();
    const dir = join(root, "data");
    mkdirSync(dir, { recursive: true });
    const alias = join(root, "alias");
    symlinkSync(dir, alias);

    // Both contenders are spawned on distinct ports before either result is
    // awaited; either one may win, and the other must refuse ownership.
    const contend = async (): Promise<{ winner: ChildServer; loser: ChildServer; origin: string }> => {
      let first: ChildServer | null = null;
      let second: ChildServer | null = null;
      try {
        first = await startChildServer({ directory: dir });
        second = await startChildServer({ directory: alias });
        const [firstReady, secondReady] = await Promise.allSettled([
          first.waitReady(),
          second.waitReady(),
        ]);
        const winners: ChildServer[] = [];
        if (firstReady.status === "fulfilled") winners.push(first);
        if (secondReady.status === "fulfilled") winners.push(second);
        assert.equal(
          winners.length,
          1,
          `exactly one contender owns the folder; first=${firstReady.status} second=${secondReady.status}\n${first.stdout()}${first.stderr()}\n${second.stdout()}${second.stderr()}`,
        );
        const winner = winners[0]!;
        const loser = winner === first ? second : first;
        const origin = firstReady.status === "fulfilled"
          ? firstReady.value
          : secondReady.status === "fulfilled"
            ? secondReady.value
            : "";
        assert.match(winner.stdout(), /^Listening on http:\/\/127\.0\.0\.1:\d+$/m, "the winner announces its URL");
        assert.equal((await get(origin, "/health")).status, 200, "the winner serves health");
        const refusedExit = await loser.waitExit();
        assert.equal(refusedExit.code, 1, loser.stderr());
        assert.equal(loser.origin(), null, "the loser never announces an origin");
        assert.equal(loser.stdout().includes("Listening on"), false, "the loser prints no listening URL");
        assert.match(loser.stderr(), /Error: This workspace is already open\./);
        assert.equal(existsSync(join(dir, "workspace.lock")), false, "the winner creates no lock file");
        assert.equal(existsSync(join(alias, "workspace.lock")), false, "the loser creates no lock file");
        return { winner, loser, origin };
      } catch (error) {
        const started = [first, second].filter(
          (handle): handle is ChildServer => handle !== null,
        );
        const cleanupResults = await Promise.allSettled(started.map((handle) => handle.cleanup()));
        const cleanupFailures = cleanupResults.filter(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (cleanupFailures.length === 0) throw error;
        const original = error instanceof Error ? error.message : String(error);
        const cleanup = cleanupFailures
          .map((failure) => failure.reason instanceof Error ? failure.reason.message : String(failure.reason))
          .join("; ");
        throw new Error(`contender setup failed (${original}); cleanup also failed: ${cleanup}`, {
          cause: error,
        });
      }
    };

    const firstRound = await contend();
    try {
      assert.equal((await get(firstRound.origin, "/health")).status, 200);
      // Reaping the winner releases the socket name for an ordinary bind.
      const killed = await firstRound.winner.kill();
      assert.equal(killed.signal, "SIGKILL");
    } finally {
      await firstRound.winner.cleanup();
      await firstRound.loser.cleanup();
    }

    const secondRound = await contend();
    try {
      assert.equal((await get(secondRound.origin, "/health")).status, 200);
    } finally {
      await secondRound.winner.cleanup();
      await secondRound.loser.cleanup();
    }
  });

  it("row 3: SIGKILL before the second workspace rename leaves the first save intact", async () => {
    const dir = tempDir();
    const seeded = await seedOriginal(dir);
    const writer = await startChildServer({
      directory: dir,
      entry: SAVE_CHILD,
      args: ["--pause", "before"],
    });
    let restarted: ChildServer | null = null;
    try {
      const origin = await writer.waitReady();
      await postClient(origin, "First save");
      const firstBytes = readFileSync(workspacePath(dir));
      const firstSaved = JSON.parse(firstBytes.toString("utf8"));
      const form = parseForm((await get(origin, "/clients/new")).body);
      const secondOutcome = submit(origin, "/clients/new", form, { name: "Second save" }).then(
        (reply) => ({ reply }),
        (error: unknown) => ({ error }),
      );
      await waitForText(writer, "PAUSED");
      const killed = await writer.kill();
      assert.equal(killed.signal, "SIGKILL", "the paused writer was killed");
      const outcome = await secondOutcome;
      assert.equal("reply" in outcome, false, "the killed writer never acknowledged the second save");

      assert.deepEqual(readFileSync(workspacePath(dir)), firstBytes, "the unrenamed second save leaves the file untouched");
      assert.equal(firstSaved.clients.length, 2, "the seeded client and the first save are present");
      assert.equal(firstSaved.clients.some((client: { name: string }) => client.name === "Second save"), false);
      assert.equal(firstSaved.transcripts.length, 1, "the seeded transcript reference is present");
      assert.equal(firstSaved.transcripts[0].sources[0].originalSha256, seeded.sha256);
      assert.deepEqual(
        new Uint8Array(readFileSync(join(dir, "originals", seeded.sha256))),
        seeded.bytes,
        "the referenced original is intact",
      );

      restarted = await startChildServer({ directory: dir });
      const readyOrigin = await restarted.waitReady(5_000);
      const elapsed = restarted.startupMs();
      assert.ok(elapsed !== null && elapsed < 5_000, `restart health took ${elapsed?.toFixed(0) ?? "an unknown time"} ms`);
      assert.equal((await get(readyOrigin, "/health")).status, 200);
      assert.deepEqual(readFileSync(workspacePath(dir)), firstBytes, "restart leaves the first save unchanged");
      assert.deepEqual(JSON.parse(readFileSync(workspacePath(dir), "utf8")), firstSaved);
      const firstClient = firstSaved.clients.find((client: { name: string }) => client.name === "First save");
      assert.ok(firstClient !== undefined);
      const page = await get(readyOrigin, `/clients/${encodeURIComponent(firstClient.id)}`);
      assert.equal(page.status, 200);
      assert.match(page.body, /First save/);
      assert.doesNotMatch(restarted.stderr(), /recover|cleanup|stale|temporary/i, "restart emits no recovery message");
      assert.equal(existsSync(join(dir, "workspace.lock")), false);
    } finally {
      await restarted?.cleanup();
      await writer.cleanup();
    }
  });

  it("row 4: SIGKILL after the second rename preserves the whole second transaction and originals", async () => {
    const dir = tempDir();
    const seeded = await seedOriginal(dir);
    const writer = await startChildServer({
      directory: dir,
      entry: SAVE_CHILD,
      args: ["--pause", "after"],
    });
    let restarted: ChildServer | null = null;
    try {
      const origin = await writer.waitReady();
      await postClient(origin, "First save");
      const firstBytes = readFileSync(workspacePath(dir));
      const firstSaved = JSON.parse(firstBytes.toString("utf8"));
      const form = parseForm((await get(origin, "/clients/new")).body);
      const secondOutcome = submit(origin, "/clients/new", form, { name: "Second save" }).then(
        (reply) => ({ reply }),
        (error: unknown) => ({ error }),
      );
      await waitForText(writer, "PAUSED");
      const killed = await writer.kill();
      assert.equal(killed.signal, "SIGKILL", "the writer was killed after the second rename");
      const outcome = await secondOutcome;
      assert.equal("reply" in outcome, false, "the killed writer never acknowledged the second save");

      const committedBytes = readFileSync(workspacePath(dir));
      assert.notDeepEqual(committedBytes, firstBytes, "the second save has replaced the workspace file");
      const committed = JSON.parse(committedBytes.toString("utf8"));
      const secondClient = committed.clients.find((client: { name: string }) => client.name === "Second save");
      assert.ok(secondClient !== undefined, "the second transaction is in the file");
      assert.equal(committed.clients.length, firstSaved.clients.length + 1, "exactly one record was added");
      for (const client of firstSaved.clients) {
        const kept = committed.clients.find((candidate: { id: string }) => candidate.id === client.id);
        assert.deepEqual(kept, client, "previously committed records are unchanged");
      }
      assert.deepEqual(committed.transcripts, firstSaved.transcripts, "transcript metadata is unchanged");
      assert.equal(committed.nextIds.clients, firstSaved.nextIds.clients + 1, "the client counter advanced once");
      assert.equal(committed.nextActivityId, firstSaved.nextActivityId + 1, "the journal counter advanced once");
      assert.equal(committed.activity.length, firstSaved.activity.length + 1, "exactly one event was added");
      const secondEvent = committed.activity.at(-1);
      assert.equal(secondEvent.id, firstSaved.nextActivityId, "the second event used the next journal id");
      assert.equal(secondEvent.action, "create");
      assert.equal(secondEvent.targetKind, "client");
      assert.equal(secondEvent.targetId, secondClient.id);
      assert.equal(committed.transcripts.length, 1);
      assert.equal(committed.transcripts[0].sources[0].originalSha256, seeded.sha256);
      // The whole saved document must be the first-save baseline plus exactly
      // the new client, its create event and the two counter increments.
      const expected = JSON.parse(JSON.stringify(firstSaved));
      expected.clients.push(secondClient);
      expected.activity.push(secondEvent);
      expected.nextIds.clients = firstSaved.nextIds.clients + 1;
      expected.nextActivityId = firstSaved.nextActivityId + 1;
      assert.deepEqual(committed, expected, "the second save changes nothing already committed");

      restarted = await startChildServer({ directory: dir });
      const readyOrigin = await restarted.waitReady(5_000);
      const elapsed = restarted.startupMs();
      assert.ok(elapsed !== null && elapsed < 5_000, `restart health took ${elapsed?.toFixed(0) ?? "an unknown time"} ms`);
      assert.equal((await get(readyOrigin, "/health")).status, 200);
      assert.deepEqual(readFileSync(workspacePath(dir)), committedBytes, "restart reads without rewriting");
      const page = await get(readyOrigin, `/clients/${encodeURIComponent(secondClient.id)}`);
      assert.equal(page.status, 200);
      assert.match(page.body, /Second save/);
      assert.match(page.body, /First save/);
      const transcript = committed.transcripts[0];
      const source = transcript.sources[0];
      const originalPath = sourceHref(transcript.meetingId, transcript.id, source.id, "original");
      const original = await get(readyOrigin, originalPath);
      assert.equal(original.status, 200);
      assert.deepEqual(original.bytes, Buffer.from(seeded.bytes), "the referenced original is readable after restart");
      assert.doesNotMatch(restarted.stderr(), /recover|cleanup|stale|temporary/i, "restart emits no recovery message");
      assert.equal(existsSync(join(dir, "workspace.lock")), false);
    } finally {
      await restarted?.cleanup();
      await writer.cleanup();
    }
  });

  it("row 6: a rejected document refuses startup without a listener, then a corrected fixture opens", async () => {
    const dir = tempDir();
    const content = "{ this is not json";
    writeFileSync(workspacePath(dir), content, "utf8");
    const refused = await startChildServer({ directory: dir });
    try {
      const exit = await refused.waitExit();
      assert.equal(exit.code, 1, refused.stderr());
      assert.equal(refused.origin(), null, "a refused document never reaches a listener");
      assert.equal(refused.stdout().includes("Listening on"), false);
      assert.match(refused.stderr(), /Cannot open the workspace store/);
      assert.equal(readFileSync(workspacePath(dir), "utf8"), content, "the refused document is untouched");
    } finally {
      await refused.cleanup();
    }
    writeFileSync(
      workspacePath(dir),
      JSON.stringify({ schemaVersion: 1, clients: [], engagements: [], projects: [], nextIds: {} }),
      "utf8",
    );
    const held = await startChildServer({ directory: dir });
    try {
      const origin = await held.waitReady();
      assert.equal((await get(origin, "/health")).status, 200);
    } finally {
      await held.cleanup();
    }
  });

  it("row 6: injected directory, path and bind failures refuse startup and clear on retry", async () => {
    const dir = tempDir();
    const setup = await openStore(dir);
    try {
      await setup.createClient({ name: "Existing client" });
    } finally {
      await setup.close();
    }
    const before = fileSnapshot(dir);
    for (const fault of ["mkdir", "realpath", "bind"] as const) {
      const refused = await startChildServer({
        directory: dir,
        entry: SAVE_CHILD,
        args: ["--fault", fault],
      });
      try {
        const exit = await refused.waitExit();
        assert.equal(exit.code, 1, `${fault}: ${refused.stderr()}`);
        assert.equal(refused.origin(), null, `${fault}: the refused startup never listens`);
        assert.equal(refused.stdout().includes("Listening on"), false, `${fault}: no listening URL is printed`);
        assert.match(refused.stderr(), /Cannot open the workspace store/, `${fault}: startup reports the failure`);
        assert.deepEqual(fileSnapshot(dir), before, `${fault}: existing data survives byte for byte`);
      } finally {
        await refused.cleanup();
      }

      const holder = await startChildServer({ directory: dir, entry: SAVE_CHILD });
      try {
        const origin = await holder.waitReady();
        assert.equal((await get(origin, "/health")).status, 200, `${fault}: the cleared fault opens the same folder`);
      } finally {
        await holder.cleanup();
      }
    }
  });
});
