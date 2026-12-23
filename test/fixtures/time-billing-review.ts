/**
 * Shared fixed-clock review fixture for the time and billing review: one fresh
 * temporary workspace per case, opened with the fixed instant
 * 2026-12-18T09:00:00.000Z that the store, the registered routes and the server
 * all share. The client-only seed builds North (client-1) with no downstream
 * records; the complete seed builds the engagement, project, settings and
 * confirmed entry downstream journeys depend on.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../../src/store.ts";

/** The fixed instant the whole review shares. */
export const REVIEW_INSTANT = "2026-12-18T09:00:00.000Z";

/** The fixed clock callback the store and the registered server share. */
export function reviewNow(): Date {
  return new Date(REVIEW_INSTANT);
}

/** One opened review workspace: its fresh temporary directory and its store. */
export interface ReviewWorkspace {
  readonly directory: string;
  readonly store: Store;
  close(): Promise<void>;
}

/**
 * Open a fresh temporary workspace the review owns. A failure to open the store
 * removes the directory it was given, and a successful close releases the store
 * and removes the directory even when the store's own close fails, so a partial
 * setup never leaves a workspace behind.
 */
export async function openReviewWorkspace(prefix = "time-billing-review-"): Promise<ReviewWorkspace> {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  let store: Store;
  try {
    store = await openStore(directory, { now: reviewNow });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  let closed = false;
  return {
    directory,
    store,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await store.close();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

/** The client-only seed: one client North and nothing downstream of it. */
export async function seedClientOnly(store: Store): Promise<void> {
  await store.createClient({ name: "North" });
}
