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
    const first = await startChildServer({ directory: dir });
    let second: ChildServer | null = null;
    try {
      const firstOrigin = await first.waitReady();
      assert.match(first.stdout(), /^Listening on http:\/\/127\.0\.0\.1:\d+$/m);
      second = await startChildServer({ directory: alias });
      const refusedExit = await second.waitExit();
      assert.equal(refusedExit.code, 1, second.stderr());
      assert.equal(second.origin(), null, "the symlink contender never listens");
      assert.match(second.stderr(), /Error: This workspace is already open\./);
      assert.equal(existsSync(join(dir, "workspace.lock")), false, "the winner creates no lock file");
      assert.equal(existsSync(join(alias, "workspace.lock")), false, "the loser creates no lock file");
      assert.equal((await get(firstOrigin, "/health")).status, 200, "the winner serves health");
      await second.cleanup();
      second = null;

      // The holder exits; its socket name is released for an ordinary bind.
      await first.kill();
      const successor = await startChildServer({ directory: alias });
      try {
        const successorOrigin = await successor.waitReady();
        assert.equal((await get(successorOrigin, "/health")).status, 200);
        const contender = await startChildServer({ directory: dir });
        try {
          const exit = await contender.waitExit();
          assert.equal(exit.code, 1, contender.stderr());
          assert.match(contender.stderr(), /Error: This workspace is already open\./);
        } finally {
          await contender.cleanup();
        }
      } finally {
        await successor.cleanup();
      }
    } finally {
      await second?.cleanup();
      await first.cleanup();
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
      const secondRequest = submit(origin, "/clients/new", form, { name: "Second save" }).then(
        (reply) => reply,
        (error: unknown) => error,
      );
      await waitForText(writer, "PAUSED");
      await writer.kill();
      await secondRequest;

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

      const launched = performance.now();
      restarted = await startChildServer({ directory: dir });
      const readyOrigin = await restarted.waitReady(5_000);
      const elapsed = performance.now() - launched;
      assert.ok(elapsed < 5_000, `restart health took ${elapsed.toFixed(0)} ms`);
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
      const form = parseForm((await get(origin, "/clients/new")).body);
      const secondRequest = submit(origin, "/clients/new", form, { name: "Second save" }).then(
        (reply) => reply,
        (error: unknown) => error,
      );
      await waitForText(writer, "PAUSED");
      await writer.kill();
      await secondRequest;

      const committedBytes = readFileSync(workspacePath(dir));
      assert.notDeepEqual(committedBytes, firstBytes, "the second save has replaced the workspace file");
      const committed = JSON.parse(committedBytes.toString("utf8"));
      const secondClient = committed.clients.find((client: { name: string }) => client.name === "Second save");
      assert.ok(secondClient !== undefined, "the second transaction is in the file");
      assert.equal(committed.transcripts.length, 1);
      assert.equal(committed.transcripts[0].sources[0].originalSha256, seeded.sha256);

      const launched = performance.now();
      restarted = await startChildServer({ directory: dir });
      const readyOrigin = await restarted.waitReady(5_000);
      const elapsed = performance.now() - launched;
      assert.ok(elapsed < 5_000, `restart health took ${elapsed.toFixed(0)} ms`);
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
});
