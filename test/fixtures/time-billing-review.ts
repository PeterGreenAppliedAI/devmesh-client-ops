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
import { openStore, type Snapshot, type Store } from "../../src/store.ts";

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

/** The fixed identities the complete seed and the review cases name. */
export const REVIEW_IDS = Object.freeze({
  clientId: "client-1",
  engagementId: "engagement-1",
  projectId: "project-1",
  entryId: "time-1",
  clientName: "North",
  engagementName: "Build",
  projectName: "Launch",
  entryDescription: "North planning",
  entryDate: "2026-12-14",
  entryMinutes: 45,
  hourlyRate: 100,
  roundingRule: "quarter_hour",
  invoicePrefix: "DEMO",
});

/**
 * The complete seed for independent downstream journeys: North, the active
 * Build engagement priced at $100 under quarter_hour, Launch under Build, the
 * DEMO invoice prefix, an idle stopwatch and the one confirmed billable unbilled
 * manual entry time-1 under Build inheriting $100. Every record is created
 * through the existing Store methods; nothing is written around them.
 */
export async function seedComplete(store: Store): Promise<void> {
  await store.createClient({ name: REVIEW_IDS.clientName });
  await store.createEngagement({
    clientId: REVIEW_IDS.clientId,
    name: REVIEW_IDS.engagementName,
    status: "active",
    hourlyRate: REVIEW_IDS.hourlyRate,
    roundingRule: "quarter_hour",
  });
  await store.createProject({ engagementId: REVIEW_IDS.engagementId, name: REVIEW_IDS.projectName });
  await store.updateTimeSettings({ invoice_prefix: REVIEW_IDS.invoicePrefix });
  await store.createTimeEntry({
    clientId: REVIEW_IDS.clientId,
    engagementId: REVIEW_IDS.engagementId,
    date: REVIEW_IDS.entryDate,
    minutes: REVIEW_IDS.entryMinutes,
    kind: "prep",
    type: "billable",
    state: "confirmed",
    source: "manual",
    description: REVIEW_IDS.entryDescription,
  });
}

/**
 * Every prerequisite a client-only fixture must hold, read from the committed
 * snapshot: North alone as client-1, with no engagement, project, entry or
 * running timer behind it. A problem list is returned rather than thrown so the
 * caller can record it as fixture evidence before failing the case.
 */
export function clientOnlyProblems(snapshot: Snapshot): readonly string[] {
  const problems: string[] = [];
  if (snapshot.clients.length !== 1) problems.push(`expected 1 client, found ${snapshot.clients.length}`);
  const north = snapshot.clients.find((client) => client.id === REVIEW_IDS.clientId);
  if (north === undefined) problems.push(`client ${REVIEW_IDS.clientId} is missing`);
  else if (north.name !== REVIEW_IDS.clientName) problems.push(`client ${REVIEW_IDS.clientId} is named ${north.name}`);
  if (snapshot.engagements.length !== 0) problems.push(`client-only seed holds ${snapshot.engagements.length} engagement(s)`);
  if (snapshot.projects.length !== 0) problems.push(`client-only seed holds ${snapshot.projects.length} project(s)`);
  const entries = snapshot.timeEntries ?? [];
  if (entries.length !== 0) problems.push(`client-only seed holds ${entries.length} time entr${entries.length === 1 ? "y" : "ies"}`);
  if ((snapshot.runningTimer ?? null) !== null) problems.push("client-only seed holds a running timer");
  return problems;
}

/**
 * Every prerequisite the complete fixture must hold, read from the committed
 * snapshot before any case reports it as complete: the exact identities and
 * parent links, the engagement terms, the invoice prefix, the idle stopwatch
 * and the sole time-1 entry with its empty invoice number, inherited $100 rate
 * and quarter-hour rounding.
 */
export function completeSeedProblems(snapshot: Snapshot): readonly string[] {
  const problems: string[] = [];
  const north = snapshot.clients.find((client) => client.id === REVIEW_IDS.clientId);
  if (north === undefined) problems.push(`client ${REVIEW_IDS.clientId} is missing`);
  else if (north.name !== REVIEW_IDS.clientName) problems.push(`client ${REVIEW_IDS.clientId} is named ${north.name}`);

  const engagement = snapshot.engagements.find((record) => record.id === REVIEW_IDS.engagementId);
  if (engagement === undefined) problems.push(`engagement ${REVIEW_IDS.engagementId} is missing`);
  else {
    if (engagement.clientId !== REVIEW_IDS.clientId) problems.push(`engagement parent is ${engagement.clientId}`);
    if (engagement.name !== REVIEW_IDS.engagementName) problems.push(`engagement is named ${engagement.name}`);
    if (engagement.status !== "active") problems.push(`engagement status is ${engagement.status}`);
    if (engagement.hourlyRate !== REVIEW_IDS.hourlyRate) problems.push(`engagement rate is ${String(engagement.hourlyRate)}`);
    if ((engagement.roundingRule ?? "quarter_hour") !== REVIEW_IDS.roundingRule) {
      problems.push(`engagement rounding rule is ${String(engagement.roundingRule)}`);
    }
  }

  const project = snapshot.projects.find((record) => record.id === REVIEW_IDS.projectId);
  if (project === undefined) problems.push(`project ${REVIEW_IDS.projectId} is missing`);
  else {
    if (project.engagementId !== REVIEW_IDS.engagementId) problems.push(`project parent is ${project.engagementId}`);
    if (project.name !== REVIEW_IDS.projectName) problems.push(`project is named ${project.name}`);
  }

  if (snapshot.settings?.invoice_prefix !== REVIEW_IDS.invoicePrefix) {
    problems.push(`invoice prefix is ${JSON.stringify(snapshot.settings?.invoice_prefix ?? "")}`);
  }
  if ((snapshot.runningTimer ?? null) !== null) problems.push("the complete fixture's stopwatch is not idle");

  const entries = snapshot.timeEntries ?? [];
  if (entries.length !== 1) problems.push(`expected the sole entry time-1, found ${entries.length} entr${entries.length === 1 ? "y" : "ies"}`);
  const entry = entries.find((candidate) => candidate.id === REVIEW_IDS.entryId);
  if (entry === undefined) problems.push(`entry ${REVIEW_IDS.entryId} is missing`);
  else {
    if (entry.date !== REVIEW_IDS.entryDate) problems.push(`entry date is ${entry.date}`);
    if (entry.clientId !== REVIEW_IDS.clientId) problems.push(`entry client is ${entry.clientId}`);
    if (entry.engagementId !== REVIEW_IDS.engagementId) problems.push(`entry engagement is ${entry.engagementId}`);
    if (entry.projectId !== undefined) problems.push(`entry project is ${entry.projectId}`);
    if (entry.minutes !== REVIEW_IDS.entryMinutes) problems.push(`entry minutes are ${entry.minutes}`);
    if (entry.kind !== "prep") problems.push(`entry kind is ${entry.kind}`);
    if (entry.type !== "billable") problems.push(`entry type is ${entry.type}`);
    if (entry.state !== "confirmed") problems.push(`entry state is ${entry.state}`);
    if (entry.source !== "manual") problems.push(`entry source is ${entry.source}`);
    if (entry.description !== REVIEW_IDS.entryDescription) problems.push(`entry description is ${JSON.stringify(entry.description)}`);
    if (entry.invoiceNumber !== "") problems.push(`entry invoice number is ${JSON.stringify(entry.invoiceNumber)}`);
    if (entry.rate !== REVIEW_IDS.hourlyRate) problems.push(`entry rate is ${String(entry.rate)}`);
    if (entry.rateInherited !== true) problems.push("entry rate is not inherited");
    if (entry.roundingRule !== "quarter_hour") problems.push(`entry rounding rule is ${entry.roundingRule}`);
  }
  return problems;
}
