/**
 * Time and billing review: one executable, repeatable starting point that drives
 * the existing engagement and timer forms through Chromium and records the
 * actual requests, redirects, visible outcomes and committed state through one
 * shared diagnostic path, using independent cases that distinguish fixture,
 * reviewer and application failures.
 *
 * Focused command:
 *   node --experimental-strip-types --test --test-reporter=tap test/time-billing-review.test.ts
 *
 * Fixture recipe:
 *   - A fresh temporary directory per case, opened with openStore(directory, { now }).
 *   - The fixed instant 2026-12-18T09:00:00.000Z shared by the store, registerRoutes
 *     and startServer({ store, routes, port: 0, now }), always using the actual
 *     StartedServer.origin.
 *   - Client-only seed for W1: North (client-1) with no engagement, project,
 *     entry or running timer.
 *   - Complete seed for W10 and the bound-origin W9 reading: North (client-1),
 *     active Build (engagement-1, $100, quarter_hour), Launch (project-1 under
 *     Build), invoice_prefix DEMO, an idle stopwatch and the one confirmed
 *     billable unbilled manual entry time-1 dated 2026-12-14, 45 minutes, prep,
 *     "North planning", inheriting $100.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import {
  openReviewWorkspace,
  REVIEW_INSTANT,
  reviewNow,
  seedClientOnly,
} from "./fixtures/time-billing-review.ts";

describe("time and billing review fixture", () => {
  it("starts a client-only workspace with North as client-1 and no downstream records", async () => {
    assert.equal(reviewNow().toISOString(), REVIEW_INSTANT, "the fixture clock fixes the review instant");
    const workspace = await openReviewWorkspace();
    let directory = "";
    try {
      directory = workspace.directory;
      await seedClientOnly(workspace.store);
      const snapshot = workspace.store.snapshot();
      assert.deepEqual(
        snapshot.clients.map((client) => ({ id: client.id, name: client.name })),
        [{ id: "client-1", name: "North" }],
        "North is the sole client and carries client-1",
      );
      assert.deepEqual(snapshot.engagements, [], "the client-only seed creates no engagement");
      assert.deepEqual(snapshot.projects, [], "the client-only seed creates no project");
      assert.equal((snapshot.timeEntries ?? []).length, 0, "the client-only seed creates no time entry");
      assert.equal(snapshot.runningTimer ?? null, null, "the client-only seed starts no running timer");
    } finally {
      await workspace.close();
    }
    assert.equal(existsSync(directory), false, "closing the workspace removes its temporary directory");
  });
});
