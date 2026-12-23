/**
 * Shared fixed-clock review fixture for the time and billing review: one fresh
 * temporary workspace per case, opened with the fixed instant
 * 2026-12-18T09:00:00.000Z that the store, the registered routes and the server
 * all share. The client-only seed builds North (client-1) with no downstream
 * records; the complete seed builds the engagement, project, settings and
 * confirmed entry downstream journeys depend on.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Browser, BrowserContext, Locator, Response as BrowserResponse } from "playwright-core";
import { registerRoutes } from "../../src/index.ts";
import { startServer, type Routes, type StartedServer } from "../../src/server.ts";
import { openStore, type Snapshot, type Store } from "../../src/store.ts";
import {
  VIEWPORT_HEIGHT,
  launchChromium,
  type BrowserPage,
  type Theme,
} from "../browser-styles.ts";
import { Page, visibleText } from "../page-reader.ts";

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
  supportEngagementId: "engagement-2",
  projectId: "project-1",
  entryId: "time-1",
  savedEntryId: "time-2",
  clientName: "North",
  engagementName: "Build",
  supportEngagementName: "Support",
  supportHourlyRate: 80,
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
 * The complete seed plus one active Support engagement, engagement-2 under
 * North at $80 an hour with quarter_hour rounding, so a scriptless selection
 * between two engagements of one client can be exercised. Build, Launch, the
 * DEMO prefix and the sole time-1 entry stay exactly as the complete seed left
 * them.
 */
export async function seedSelection(store: Store): Promise<void> {
  await seedComplete(store);
  await store.createEngagement({
    clientId: REVIEW_IDS.clientId,
    name: REVIEW_IDS.supportEngagementName,
    status: "active",
    hourlyRate: REVIEW_IDS.supportHourlyRate,
    roundingRule: "quarter_hour",
  });
}

/**
 * Every prerequisite the selection fixture must hold: the complete seed's own
 * problems, the second engagement Support under North with its active status,
 * $80 rate and quarter_hour rounding, the unchanged Build terms and the still
 * sole time-1 entry.
 */
export function selectionSeedProblems(snapshot: Snapshot): readonly string[] {
  const problems: string[] = [...completeSeedProblems(snapshot)];
  if (snapshot.engagements.length !== 2) {
    problems.push(`expected 2 engagements, found ${snapshot.engagements.length}`);
  }
  const support = snapshot.engagements.find((record) => record.id === REVIEW_IDS.supportEngagementId);
  if (support === undefined) problems.push(`engagement ${REVIEW_IDS.supportEngagementId} is missing`);
  else {
    if (support.clientId !== REVIEW_IDS.clientId) problems.push(`Support parent is ${support.clientId}`);
    if (support.name !== REVIEW_IDS.supportEngagementName) problems.push(`Support engagement is named ${support.name}`);
    if (support.status !== "active") problems.push(`Support status is ${support.status}`);
    if (support.hourlyRate !== REVIEW_IDS.supportHourlyRate) problems.push(`Support rate is ${String(support.hourlyRate)}`);
    if ((support.roundingRule ?? "quarter_hour") !== "quarter_hour") {
      problems.push(`Support rounding rule is ${String(support.roundingRule)}`);
    }
  }
  const entries = snapshot.timeEntries ?? [];
  if (entries.length !== 1 || entries[0]?.id !== REVIEW_IDS.entryId) {
    problems.push(`expected the sole time-1 entry, found ${entries.map((entry) => entry.id).join(",") || "none"}`);
  }
  return problems;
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

  const prefix = snapshot.settings?.invoice_prefix ?? "";
  if (prefix === "") problems.push("invoice_prefix missing");
  else if (prefix !== REVIEW_IDS.invoicePrefix) {
    problems.push(`invoice prefix is ${JSON.stringify(prefix)}`);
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

// ---------------------------------------------------------------------------
// Shared case recorder and outcome classification
// ---------------------------------------------------------------------------

/** The five shared result categories every review case is classified into. */
export type OutcomeClass = "pass" | "fixture" | "review-run" | "validation" | "application";

/** Which seed a case's fixture holds. */
export type FixtureKind = "client-only" | "complete" | "selection";

/** The browser configuration a case ran under. */
export interface BrowserSettings {
  readonly width: number;
  readonly theme: Theme;
  readonly javaScriptEnabled: boolean;
}

/** A compact snapshot-derived summary of the stored engagements a case names. */
export interface EngagementSummary {
  /** How many engagements the snapshot holds. */
  readonly count: number;
  /** The identity of engagement-1, or null when it is missing. */
  readonly identity: { readonly id: string; readonly name: string } | null;
  /** The stored parent client of engagement-1, or null when it is missing. */
  readonly parent: string | null;
  /** The stored terms of engagement-1, or null when it is missing. */
  readonly terms: {
    readonly status: string;
    readonly objectives: string;
    readonly hourlyRate: number | null;
    readonly roundingRule: string | null;
  } | null;
}

/** A compact snapshot-derived running session together with its ledger entry IDs. */
export interface TimerSummary {
  readonly runningTimer: {
    readonly placement: {
      readonly clientId: string;
      readonly engagementId: string;
      readonly projectId: string | null;
    };
    readonly startedAt: string;
    readonly kind: string;
    readonly note: string;
    readonly paused: boolean;
  } | null;
  readonly ledgerEntryIds: readonly string[];
}

/**
 * The compact snapshot-derived invoice preview summary: the active invoice
 * prefix and time-1's identity, date, state, billing type, minutes, effective
 * rate and invoice assignment, with room for the observed post-request
 * assignment and the observed preview POST count. One copy is taken before a
 * preview and another after it, so a read-only preview compares equal.
 */
export interface InvoicePreviewSummary {
  /** The configured workspace invoice prefix, "" when unset. */
  readonly invoicePrefix: string;
  /** The eligible entry's stored identity, period, state, type, assignment, minutes and rate. */
  readonly entry: {
    readonly id: string;
    readonly date: string;
    readonly state: string;
    readonly type: string;
    readonly invoiceNumber: string;
    readonly minutes: number;
    readonly rate: number | null;
  } | null;
  /** The observed preview POST count recorded beside the summary. */
  previewPostCount: number;
}

/**
 * One projected saved entry: its stored identity, placement, worked values and
 * the effective pricing the store derives for it.
 */
export interface SavedEntrySummary {
  readonly id: string;
  readonly date: string;
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId: string | null;
  readonly minutes: number;
  readonly kind: string;
  readonly type: string;
  readonly state: string;
  readonly source: string;
  readonly description: string;
  readonly invoiceNumber: string;
  readonly roundingRule: string;
  readonly rate: number | null;
  readonly rateInherited: boolean;
  readonly hours: number;
  readonly amount: number | null;
}

/** The committed ledger: its entry IDs in stored order and each projected entry. */
export interface LedgerSummary {
  readonly ledgerEntryIds: readonly string[];
  readonly entries: readonly SavedEntrySummary[];
}

/** The summary a recorded case keeps beside its committed-state problems. */
export type SnapshotSummary = EngagementSummary | TimerSummary | InvoicePreviewSummary | LedgerSummary;

/** Read the ledger IDs and every projected saved entry straight from the snapshot. */
export function summarizeLedger(snapshot: Snapshot): LedgerSummary {
  const entries = snapshot.timeEntries ?? [];
  return {
    ledgerEntryIds: entries.map((entry) => entry.id),
    entries: entries.map((entry) => ({
      id: entry.id,
      date: entry.date,
      clientId: entry.clientId,
      engagementId: entry.engagementId,
      projectId: entry.projectId ?? null,
      minutes: entry.minutes,
      kind: entry.kind,
      type: entry.type,
      state: entry.state,
      source: entry.source,
      description: entry.description,
      invoiceNumber: entry.invoiceNumber,
      roundingRule: entry.roundingRule,
      rate: entry.rate ?? null,
      rateInherited: entry.rateInherited === true,
      hours: entry.hours,
      amount: entry.amount ?? null,
    })),
  };
}

/** Read the stored engagement summary straight from the committed snapshot. */
export function summarizeEngagement(snapshot: Snapshot): EngagementSummary {
  const engagement = snapshot.engagements.find((record) => record.id === REVIEW_IDS.engagementId) ?? null;
  return {
    count: snapshot.engagements.length,
    identity: engagement === null ? null : { id: engagement.id, name: engagement.name },
    parent: engagement === null ? null : engagement.clientId,
    terms: engagement === null
      ? null
      : {
          status: engagement.status,
          objectives: engagement.objectives,
          hourlyRate: engagement.hourlyRate ?? null,
          roundingRule: engagement.roundingRule ?? null,
        },
  };
}

/** Read the running session and the ledger entry IDs straight from the committed snapshot. */
export function summarizeTimer(snapshot: Snapshot): TimerSummary {
  const timer = snapshot.runningTimer ?? null;
  return {
    runningTimer: timer === null
      ? null
      : {
          placement: {
            clientId: timer.clientId,
            engagementId: timer.engagementId,
            projectId: timer.projectId ?? null,
          },
          startedAt: timer.startedAt,
          kind: timer.kind,
          note: timer.note,
          paused: timer.pausedAt !== undefined,
        },
    ledgerEntryIds: (snapshot.timeEntries ?? []).map((entry) => entry.id),
  };
}

/** Read the invoice preview summary straight from the committed snapshot. */
export function summarizeInvoicePreview(snapshot: Snapshot): InvoicePreviewSummary {
  const entry = (snapshot.timeEntries ?? []).find((candidate) => candidate.id === REVIEW_IDS.entryId);
  return {
    invoicePrefix: snapshot.settings?.invoice_prefix ?? "",
    entry: entry === undefined
      ? null
      : {
          id: entry.id,
          date: entry.date,
          state: entry.state,
          type: entry.type,
          invoiceNumber: entry.invoiceNumber,
          minutes: entry.minutes,
          rate: entry.rate ?? null,
        },
    previewPostCount: 0,
  };
}

/** One observed HTTP response: its status and Location header. */
export interface ObservedResponse {
  readonly status: number;
  readonly location: string;
}

/** The browser's own follow-up navigation: method, final URL and status. */
export interface ObservedNavigation {
  readonly method: string;
  readonly url: string;
  readonly status: number;
}

/** The requested method, path, base and resolved address, retained even when absent. */
export interface ObservedRequest {
  readonly method: string;
  readonly path: string;
  readonly base: string | null;
  readonly address: string | null;
}

/** One recorded exception: its origin, stage, name, message and first frame. */
export interface ObservedException {
  readonly source: "page" | "review";
  readonly stage: string;
  readonly name: string;
  readonly message: string;
  readonly frame: string;
}

/**
 * The compact opening evidence one served reading keeps before interacting: the
 * requested GET, the document response it received, the final address, the
 * viewport dimensions, the theme and script mode it ran under, and any
 * exception already recorded. It stays independent of the recorder's current
 * exchange so later submissions never overwrite it.
 */
export interface OpeningEvidence {
  readonly requested: ObservedRequest | null;
  readonly response: ObservedResponse | null;
  readonly address: string;
  readonly viewport: { readonly width: number; readonly height: number } | null;
  readonly theme: Theme;
  readonly javaScriptEnabled: boolean;
  readonly exception: ObservedException | null;
}

/** The compact record one case emits through the test context's diagnostic method. */
export interface ReviewDiagnostic {
  readonly case: string;
  readonly workflow: string;
  readonly fixture: {
    readonly kind: FixtureKind;
    readonly verified: boolean;
    readonly problems: readonly string[];
  };
  readonly browser: BrowserSettings | null;
  readonly stage: string;
  readonly opening: OpeningEvidence | null;
  readonly request: ObservedRequest | null;
  readonly submitted: Readonly<Record<string, string>> | null;
  readonly response: ObservedResponse | null;
  readonly navigation: ObservedNavigation | null;
  readonly visible: string | null;
  readonly state: {
    readonly checked: boolean;
    readonly problems: readonly string[];
    readonly summary: SnapshotSummary | null;
  };
  readonly exception: ObservedException | null;
  readonly outcome: OutcomeClass;
  readonly reason: string;
}

/** The first stack frame outside Node's own internals, the originating review frame. */
export function originatingFrame(error: unknown): string {
  const stack = error instanceof Error ? (error.stack ?? "") : "";
  for (const line of stack.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("at ")) continue;
    if (trimmed.includes("node:")) continue;
    return trimmed;
  }
  return "";
}

/** One message carried by an unknown thrown value. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One recorded review case: its label, its workflow ID, the fixture it was
 * verified against, the browser it ran in, its current stage and every observed
 * request, submission, response, navigation, visible outcome and exception. The
 * record retains an absent response explicitly, so a fixture failure that stops
 * before any request is told apart from a journey whose response never came.
 */
export class ReviewCase {
  readonly label: string;
  readonly workflow: string;
  readonly fixtureKind: FixtureKind;
  readonly browser: BrowserSettings | null;
  stage = "setup";
  opening: OpeningEvidence | null = null;
  request: ObservedRequest | null = null;
  submitted: Readonly<Record<string, string>> | null = null;
  response: ObservedResponse | null = null;
  navigation: ObservedNavigation | null = null;
  visible: string | null = null;
  exception: ObservedException | null = null;
  stateChecked = false;
  stateProblems_: readonly string[] = [];
  stateSummary: SnapshotSummary | null = null;
  fixtureVerified = false;
  fixtureProblems: readonly string[] = [];
  finished = false;

  constructor(label: string, workflow: string, fixtureKind: FixtureKind, browser: BrowserSettings | null = null) {
    this.label = label;
    this.workflow = workflow;
    this.fixtureKind = fixtureKind;
    this.browser = browser;
  }

  /** Move the case to a new stage, named in every later exception. */
  at(stage: string): void {
    this.stage = stage;
  }

  /** Record the fixture verification result: no problems means verified. */
  setFixture(problems: readonly string[]): void {
    this.fixtureProblems = [...problems];
    this.fixtureVerified = problems.length === 0;
  }

  /** Record the requested method, path and base, keeping the address absent until resolved. */
  recordRequest(method: string, path: string, base: string | null): void {
    this.request = { method, path, base, address: null };
  }

  /** Record the resolved address the request targets. */
  recordAddress(address: string): void {
    if (this.request === null) {
      this.request = { method: "", path: "", base: null, address };
      return;
    }
    this.request = { ...this.request, address };
  }

  /** Record the actual submitted form fields, empty values kept. */
  recordSubmitted(fields: Readonly<Record<string, string>>): void {
    this.submitted = { ...fields };
  }

  /** Record one observed HTTP response. */
  recordResponse(status: number, location: string): void {
    this.response = { status, location };
  }

  /** Record the browser's own follow-up navigation. */
  recordNavigation(method: string, url: string, status: number): void {
    this.navigation = { method, url, status };
  }

  /** Record the compact opening evidence of a served reading, kept apart from later exchanges. */
  recordOpening(evidence: OpeningEvidence): void {
    this.opening = evidence;
  }

  /** Record the visible refusal reason or verified visible outcome. */
  recordVisible(text: string): void {
    this.visible = text;
  }

  /** Record the committed-state check result and its snapshot-derived summary. */
  recordState(problems: readonly string[], summary: SnapshotSummary | null = null): void {
    this.stateChecked = true;
    this.stateProblems_ = [...problems];
    this.stateSummary = summary;
  }

  /** Record the first exception of the case; a page error is marked as the page's own. */
  recordException(error: unknown, source: "page" | "review", stage: string = this.stage): void {
    if (this.exception !== null) return;
    const name = error instanceof Error ? error.name : typeof error;
    this.exception = {
      source,
      stage,
      name,
      message: messageOf(error),
      frame: originatingFrame(error),
    };
  }

  /** The diagnostic record with its classification. */
  report(outcome: OutcomeClass, reason: string): ReviewDiagnostic {
    return {
      case: this.label,
      workflow: this.workflow,
      fixture: {
        kind: this.fixtureKind,
        verified: this.fixtureVerified,
        problems: this.fixtureProblems,
      },
      browser: this.browser,
      stage: this.stage,
      opening: this.opening,
      request: this.request,
      submitted: this.submitted,
      response: this.response,
      navigation: this.navigation,
      visible: this.visible,
      state: { checked: this.stateChecked, problems: this.stateProblems_, summary: this.stateSummary },
      exception: this.exception,
      outcome,
      reason,
    };
  }

  /** Emit one compact JSON diagnostic line through the test context and return the record. */
  emit(context: Pick<TestContext, "diagnostic">, outcome: OutcomeClass, reason: string): ReviewDiagnostic {
    const diagnostic = this.report(outcome, reason);
    context.diagnostic(JSON.stringify(diagnostic));
    return diagnostic;
  }

  /** Mark the case evaluated so a later assertion is not mistaken for a new failure. */
  markFinished(): void {
    this.finished = true;
  }
}

/** What a case declares its verified result must be. */
export interface CaseExpectations {
  /** A journey expects a verified pass; a refusal expects its documented refusal. */
  readonly kind?: "journey" | "refusal";
  /** The category the caller asserts, defaulting to pass (journey) or validation (refusal). */
  readonly expected?: OutcomeClass;
  /** The exact POST response the case expects. */
  readonly response?: { readonly status: number; readonly location?: string };
  /** The browser's follow-up navigation the case expects. */
  readonly navigation?: { readonly path?: string; readonly status?: number };
  /** Visible words the page or ledger must show. */
  readonly visible?: readonly string[];
  /** The documented refusal a deliberate invalid submission must produce. */
  readonly refusal?: { readonly status: number; readonly reason: string };
  /** The opening GET evidence a served reading must retain: an absent opening is an application failure. */
  readonly opening?: { readonly address?: string; readonly status?: number };
}

/** The evaluator's verdict: its category, why and every mismatch found. */
export interface Evaluation {
  readonly outcome: OutcomeClass;
  readonly reason: string;
  readonly problems: readonly string[];
}

/** The path of a recorded navigation URL, or the raw value when it is not a URL. */
function navigationPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * Compare a recorded case's observed evidence with its declared expectations and
 * classify it. Missing prerequisites are a fixture failure; a malformed reviewer
 * address or a failed browser launch is a review-run failure; a deliberate
 * invalid submission with its documented visible refusal is validation; and a
 * verified valid journey whose response, navigation, visible outcome or
 * committed state differs from the declaration is an application failure. A
 * verified journey that matches everything exactly is a pass.
 */
export function evaluate(recorder: ReviewCase, expectations: CaseExpectations = {}): Evaluation {
  if (recorder.fixtureProblems.length > 0) {
    return {
      outcome: "fixture",
      reason: `missing prerequisite: ${recorder.fixtureProblems.join("; ")}`,
      problems: [...recorder.fixtureProblems],
    };
  }
  if (!recorder.fixtureVerified) {
    return {
      outcome: "fixture",
      reason: "fixture prerequisites were never verified",
      problems: ["fixture prerequisites were never verified"],
    };
  }
  const exception = recorder.exception;
  if (exception !== null) {
    const summary = `${exception.source} exception at ${exception.stage}: ${exception.name}: ${exception.message}`;
    if (exception.source === "review" && (exception.stage === "url" || exception.stage === "launch")) {
      return { outcome: "review-run", reason: summary, problems: [] };
    }
    return { outcome: "application", reason: summary, problems: [`${exception.name}: ${exception.message}`] };
  }
  if (expectations.opening !== undefined) {
    const observed = recorder.opening;
    const openingProblems: string[] = [];
    if (observed === null) openingProblems.push("the opening evidence is missing");
    else {
      if (expectations.opening.address !== undefined && observed.address !== expectations.opening.address) {
        openingProblems.push(
          `expected opening address ${expectations.opening.address}, observed ${JSON.stringify(observed.address)}`,
        );
      }
      if (
        expectations.opening.status !== undefined &&
        observed.response?.status !== expectations.opening.status
      ) {
        openingProblems.push(
          `expected opening status ${expectations.opening.status}, observed ${String(observed.response?.status ?? null)}`,
        );
      }
    }
    if (openingProblems.length > 0) {
      return { outcome: "application", reason: openingProblems.join("; "), problems: openingProblems };
    }
  }
  if (expectations.kind === "refusal") {
    const refusal = expectations.refusal;
    if (refusal === undefined) {
      return {
        outcome: "application",
        reason: "a refusal case declared no documented refusal",
        problems: ["the refusal expectation is missing"],
      };
    }
    const problems: string[] = [];
    const response = recorder.response;
    if (response === null) problems.push("no HTTP response was observed");
    else if (response.status !== refusal.status) {
      problems.push(`expected refusal status ${refusal.status}, observed ${response.status}`);
    }
    const visible = recorder.visible ?? "";
    if (!visible.includes(refusal.reason)) {
      problems.push(`expected visible refusal ${JSON.stringify(refusal.reason)}, observed ${JSON.stringify(recordedOrAbsent(recorder.visible))}`);
    }
    if (problems.length > 0) {
      return { outcome: "application", reason: problems.join("; "), problems };
    }
    return {
      outcome: "validation",
      reason: `documented refusal ${refusal.status}: ${refusal.reason}`,
      problems: [],
    };
  }
  const problems: string[] = [];
  if (expectations.response !== undefined) {
    const response = recorder.response;
    if (response === null) {
      problems.push("no HTTP response was observed");
    } else {
      if (response.status !== expectations.response.status) {
        problems.push(`expected status ${expectations.response.status}, observed ${response.status}`);
        // An unexpected 400 keeps the refusal the person actually saw beside
        // the status, so a journey failure names the application's own words.
        if (response.status === 400) {
          problems.push(`unexpected 400 refusal: ${JSON.stringify(recordedOrAbsent(recorder.visible))}`);
        }
      }
      if (
        expectations.response.location !== undefined &&
        response.location !== expectations.response.location
      ) {
        problems.push(
          `expected Location ${JSON.stringify(expectations.response.location)}, observed ${JSON.stringify(response.location)}`,
        );
      }
    }
  }
  if (expectations.navigation !== undefined) {
    const navigation = recorder.navigation;
    if (navigation === null) {
      problems.push("no browser navigation was observed");
    } else {
      if (
        expectations.navigation.path !== undefined &&
        navigationPath(navigation.url) !== expectations.navigation.path
      ) {
        problems.push(
          `expected navigation to ${expectations.navigation.path}, observed ${navigation.url}`,
        );
      }
      if (expectations.navigation.status !== undefined && navigation.status !== expectations.navigation.status) {
        problems.push(
          `expected navigation status ${expectations.navigation.status}, observed ${navigation.status}`,
        );
      }
    }
  }
  if (expectations.visible !== undefined) {
    const visible = recorder.visible ?? "";
    for (const word of expectations.visible) {
      if (!visible.includes(word)) problems.push(`visible outcome is missing ${JSON.stringify(word)}`);
    }
  }
  for (const problem of recorder.stateProblems_) {
    problems.push(`committed state: ${problem}`);
  }
  if (problems.length > 0) {
    return { outcome: "application", reason: problems.join("; "), problems };
  }
  return {
    outcome: "pass",
    reason: "the observed responses, visible outcome and committed state match the declared expectations",
    problems: [],
  };
}

/** A recorded string, or the explicit absence when none was recorded. */
function recordedOrAbsent(value: string | null): string | null {
  return value === null ? null : value;
}

/**
 * Classify one finished case, emit its compact JSON diagnostic through the test
 * context and assert that its category is the one the case declares.
 */
export function finishCase(
  context: Pick<TestContext, "diagnostic">,
  recorder: ReviewCase,
  expectations: CaseExpectations = {},
): ReviewDiagnostic {
  const result = evaluate(recorder, expectations);
  const diagnostic = recorder.emit(context, result.outcome, result.reason);
  recorder.markFinished();
  const wanted = expectations.expected ?? (expectations.kind === "refusal" ? "validation" : "pass");
  assert.equal(
    result.outcome,
    wanted,
    `${recorder.label}: expected ${wanted} but the evaluator classified ${result.outcome}: ${result.reason}`,
  );
  return diagnostic;
}

// ---------------------------------------------------------------------------
// Address resolution and the live review server
// ---------------------------------------------------------------------------

/**
 * Resolve one path against a base inside the recorded URL construction stage.
 * The attempted method, path and base are recorded first, so a malformed
 * reviewer base leaves the attempted address and an absent response in the
 * diagnostic with the originating review frame and its stage.
 */
export function resolveReviewAddress(
  recorder: ReviewCase,
  method: string,
  path: string,
  base: string,
): string {
  recorder.at("url");
  recorder.recordRequest(method, path, base);
  try {
    const address = new URL(path, base).href;
    recorder.recordAddress(address);
    return address;
  } catch (error) {
    recorder.recordException(error, "review", "url");
    throw error;
  }
}

/** One live review workspace: its fresh directory, store, registered server and bound origin. */
export interface ReviewServer {
  readonly directory: string;
  readonly store: Store;
  readonly server: StartedServer;
  readonly origin: string;
  close(): Promise<void>;
}

/**
 * Open one fresh temporary workspace with one store, the registered routes and
 * one server on port 0, all sharing the fixed review clock, and expose the
 * actual StartedServer.origin. A partial setup releases whatever was created,
 * and a close releases the server, the store and then the directory in nested
 * finally paths, whatever fails on the way.
 */
export async function openReviewServer(prefix = "time-billing-review-"): Promise<ReviewServer> {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  let store: Store | undefined;
  let server: StartedServer | undefined;
  try {
    store = await openStore(directory, { now: reviewNow });
    const routes: Routes = registerRoutes(store, { now: reviewNow });
    server = await startServer({ store, port: 0, routes, now: reviewNow });
  } catch (error) {
    try {
      if (server !== undefined) await server.close().catch(() => undefined);
    } finally {
      try {
        if (store !== undefined) await store.close().catch(() => undefined);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
    throw error;
  }
  const openedStore = store;
  const startedServer = server;
  let closed = false;
  return {
    directory,
    store: openedStore,
    server: startedServer,
    origin: startedServer.origin,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await startedServer.close();
      } finally {
        try {
          await openedStore.close();
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Browser harness, navigation and native submission observers
// ---------------------------------------------------------------------------

/** Read the visible words of every alert element in one rendered document. */
export function alertText(html: string): string {
  const page = new Page(html);
  return page
    .withAttr("role")
    .filter((element) => element.attrs.some((entry) => entry.name === "role" && entry.value === "alert"))
    .map((element) => visibleText(element))
    .join(" ")
    .trim();
}

/** Read one rendered document's sole h1, the served record heading. */
export function headingOf(html: string): string {
  const page = new Page(html);
  const headings = page.elements.filter((element) => element.tag === "h1");
  return headings.length === 0 ? "" : visibleText(headings[0]);
}

/**
 * Run one live browser case of its own width, colour scheme and script setting:
 * a fresh Chromium launch and a fresh context, a pageerror listener registered
 * before any navigation and the browser, context, listener and store released in
 * nested finally paths whatever fails on the way. A failed launch or a failure
 * of the review's own code is recorded as a review exception; a page error is
 * recorded as the page's own exception.
 */
export async function withReviewBrowser(
  recorder: ReviewCase,
  settings: BrowserSettings,
  run: (page: BrowserPage, context: BrowserContext) => Promise<void>,
): Promise<void> {
  recorder.at("launch");
  let browser: Browser | undefined;
  try {
    browser = await launchChromium();
  } catch (error) {
    recorder.recordException(error, "review", "launch");
    return;
  }
  let context: BrowserContext | undefined;
  try {
    recorder.at("context");
    context = await browser.newContext({
      viewport: { width: settings.width, height: VIEWPORT_HEIGHT },
      colorScheme: settings.theme,
      javaScriptEnabled: settings.javaScriptEnabled,
    });
    const page = await context.newPage();
    const onPageError = (error: Error): void => {
      recorder.recordException(error, "page", recorder.stage);
    };
    page.on("pageerror", onPageError);
    try {
      await run(page, context);
    } catch (error) {
      recorder.recordException(error, "review", recorder.stage);
    } finally {
      page.off("pageerror", onPageError);
    }
  } catch (error) {
    recorder.recordException(error, "review", recorder.stage);
  } finally {
    try {
      if (context !== undefined) await context.close().catch(() => undefined);
    } finally {
      await browser.close().catch(() => undefined);
    }
  }
}

/** One observed GET navigation: its status, addresses and rendered document. */
export interface NavigationObservation {
  readonly status: number;
  /** The final address the browser sits at after the response loaded. */
  readonly url: string;
  /** The address the response itself answered, which a redirect may differ from. */
  readonly responseUrl: string;
  /** The requested address resolved against the bound origin. */
  readonly requestedUrl: string;
  readonly html: string;
}

/**
 * Resolve one path against the bound origin and either navigate to it directly
 * or click a real link that emitted it, then record the actual returned status,
 * the response address, the final page address and the rendered document. The
 * document response and navigation waits are registered before the click, the
 * requested address stays distinct from the observed ones, and a response that
 * arrived is kept even when reading its body afterwards fails.
 */
export async function observeNavigation(
  recorder: ReviewCase,
  page: BrowserPage,
  path: string,
  origin: string,
  link?: Locator,
): Promise<NavigationObservation | null> {
  let address: string;
  try {
    address = resolveReviewAddress(recorder, "GET", path, origin);
  } catch {
    return null;
  }
  recorder.at("navigate");
  let reply: BrowserResponse;
  try {
    const waiting = page.waitForResponse(
      (candidate) => candidate.url() === address && candidate.request().method() === "GET",
      { timeout: 15000 },
    );
    let arrived: BrowserResponse | null = null;
    if (link === undefined) {
      const response = await page.goto(address, { waitUntil: "load" });
      if (response === null) return null;
      reply = await waiting.catch(() => response);
    } else {
      const navigation = page.waitForNavigation({ waitUntil: "load", timeout: 15000 });
      navigation.catch(() => undefined);
      await link.click();
      reply = await waiting;
      arrived = await navigation.catch(() => null);
      if (arrived === null) return null;
    }
    recorder.recordResponse(reply.status(), "");
  } catch (error) {
    recorder.recordException(error, "review", "navigate");
    return null;
  }
  const status = reply.status();
  const responseUrl = reply.url();
  let html = "";
  try {
    html = await reply.text();
  } catch (error) {
    // The response that already arrived stays recorded even when inspecting it fails.
    recorder.recordException(error, "review", "navigate");
  }
  const finalUrl = page.url();
  recorder.recordNavigation("GET", finalUrl, status);
  return { status, url: finalUrl, responseUrl, requestedUrl: address, html };
}

/** One observed native submission: the POST reply apart from the browser's own follow-up GET. */
export interface SubmissionObservation {
  readonly requestUrl: string;
  readonly status: number;
  readonly location: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly body: string;
  readonly finalMethod: string;
  readonly finalUrl: string;
  readonly finalStatus: number;
  readonly finalHtml: string;
}

/** Decode one native url-encoded form body, retaining every supplied empty value. */
export function decodeFormBody(raw: string): Readonly<Record<string, string>> {
  const fields: Record<string, string> = {};
  for (const [name, value] of new URLSearchParams(raw)) fields[name] = value;
  return fields;
}

/**
 * Click the real submitter of one native form and observe the actual exchange:
 * the emitted form action resolved against the bound origin, the POST response's
 * original status and Location captured separately from the browser's own
 * follow-up navigation method, URL and status, and the decoded request body
 * with its empty values and hidden controls retained. The response and
 * navigation waits are registered before the click.
 */
export async function observeSubmission(
  recorder: ReviewCase,
  page: BrowserPage,
  submitter: Locator,
  action: string,
  origin: string,
): Promise<SubmissionObservation | null> {
  let address: string;
  try {
    address = resolveReviewAddress(recorder, "POST", action, origin);
  } catch {
    return null;
  }
  recorder.at("submit");
  try {
    const responsePromise = page.waitForResponse(
      (candidate) => candidate.url() === address && candidate.request().method() === "POST",
      { timeout: 15000 },
    );
    const navigation = page.waitForNavigation({ waitUntil: "load", timeout: 15000 });
    navigation.catch(() => undefined);
    await submitter.click();
    const response = await responsePromise;
    const status = response.status();
    const location = response.headers()["location"] ?? "";
    const fields = decodeFormBody(response.request().postData() ?? "");
    recorder.recordSubmitted(fields);
    recorder.recordResponse(status, location);
    let body = "";
    let finalMethod = "GET";
    let finalUrl = page.url();
    let finalStatus = 0;
    let finalHtml = "";
    if (status >= 300 && status < 400) {
      const arrived = await navigation;
      if (arrived !== null) {
        finalMethod = arrived.request().method();
        finalStatus = arrived.status();
        finalUrl = page.url();
        finalHtml = await arrived.text().catch(() => "");
      }
    } else {
      // A refused document response is still the browser's own navigation, so
      // the already registered navigation wait settles on the loaded correction
      // page before its rendered content is inspected.
      const arrived = await navigation.catch(() => null);
      finalMethod = arrived === null ? response.request().method() : arrived.request().method();
      finalStatus = arrived === null ? status : arrived.status();
      finalUrl = page.url();
      finalHtml = await page.content().catch(() => "");
      body = await response.text().catch(() => "");
    }
    recorder.recordNavigation(finalMethod, finalUrl, finalStatus);
    return { requestUrl: address, status, location, fields, body, finalMethod, finalUrl, finalStatus, finalHtml };
  } catch (error) {
    recorder.recordException(error, "review", "submit");
    return null;
  }
}
