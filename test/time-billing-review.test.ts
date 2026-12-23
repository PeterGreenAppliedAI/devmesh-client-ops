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
import { FormPage, readForm } from "./form-page.ts";
import type { BrowserPage, Theme } from "./browser-styles.ts";
import { LAYOUT_EPSILON, focusedStyle, renderedBox } from "./browser-styles.ts";
import type { Locator } from "playwright-core";
import { Page, attrOf, exactText, visibleText } from "./page-reader.ts";
import {
  ReviewCase,
  alertText,
  clientOnlyProblems,
  completeSeedProblems,
  evaluate,
  finishCase,
  headingOf,
  observeNavigation,
  decodeFormBody,
  observeSubmission,
  resolveReviewAddress,
  selectionSeedProblems,
  seedSelection,
  summarizeEngagement,
  summarizeInvoicePreview,
  summarizeLedger,
  summarizeTimer,
  withReviewBrowser,
  openReviewServer,
  openReviewWorkspace,
  REVIEW_IDS,
  REVIEW_INSTANT,
  reviewNow,
  seedClientOnly,
  seedComplete,
  type NavigationObservation,
  type SubmissionObservation,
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
      assert.deepEqual(clientOnlyProblems(snapshot), [], "the client-only verifier accepts the fresh seed");
    } finally {
      await workspace.close();
    }
    assert.equal(existsSync(directory), false, "closing the workspace removes its temporary directory");
  });

  it("seeds the complete fixture and rejects an incomplete setup as complete", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await seedComplete(workspace.store);
      const snapshot = workspace.store.snapshot();
      assert.deepEqual(completeSeedProblems(snapshot), [], "the complete verifier accepts the complete seed");

      const north = snapshot.clients.find((client) => client.id === REVIEW_IDS.clientId);
      assert.equal(north?.name, "North", "North keeps client-1");
      const engagement = snapshot.engagements.find((record) => record.id === REVIEW_IDS.engagementId);
      assert.equal(engagement?.clientId, REVIEW_IDS.clientId, "Build belongs to North");
      assert.equal(engagement?.name, "Build");
      assert.equal(engagement?.status, "active", "Build is active");
      assert.equal(engagement?.hourlyRate, 100, "Build bills $100 an hour");
      assert.equal(engagement?.roundingRule, "quarter_hour", "Build rounds to the quarter hour");
      const project = snapshot.projects.find((record) => record.id === REVIEW_IDS.projectId);
      assert.equal(project?.engagementId, REVIEW_IDS.engagementId, "Launch belongs to Build");
      assert.equal(project?.name, "Launch");
      assert.equal(snapshot.settings?.invoice_prefix, "DEMO", "the invoice prefix is DEMO");
      assert.equal(snapshot.runningTimer ?? null, null, "the stopwatch is idle");
      const entries = snapshot.timeEntries ?? [];
      assert.equal(entries.length, 1, "the complete fixture holds exactly one entry");
      const [entry] = entries;
      assert.equal(entry?.id, "time-1", "the sole entry is time-1");
      assert.equal(entry?.date, "2026-12-14");
      assert.equal(entry?.clientId, "client-1");
      assert.equal(entry?.engagementId, "engagement-1");
      assert.equal(entry?.projectId, undefined, "the entry names no project");
      assert.equal(entry?.minutes, 45);
      assert.equal(entry?.kind, "prep");
      assert.equal(entry?.type, "billable");
      assert.equal(entry?.state, "confirmed");
      assert.equal(entry?.source, "manual");
      assert.equal(entry?.description, "North planning");
      assert.equal(entry?.invoiceNumber, "", "the entry carries an empty invoice number");
      assert.equal(entry?.rate, 100, "the entry inherits the $100 rate");
      assert.equal(entry?.rateInherited, true, "the inherited rate is marked inherited");

      // The verifier rejects a complete-shaped snapshot with one prerequisite
      // missing, so an incomplete setup can never be reported as complete.
      const partial = await openReviewWorkspace();
      try {
        await seedClientOnly(partial.store);
        const incomplete = completeSeedProblems(partial.store.snapshot());
        assert.ok(incomplete.length > 0, "a client-only snapshot is not a complete fixture");
        assert.ok(
          incomplete.some((problem) => problem.includes("engagement engagement-1 is missing")),
          "the verifier names the missing engagement",
        );
        assert.ok(
          incomplete.some((problem) => problem.includes("entry time-1 is missing")),
          "the verifier names the missing entry",
        );
      } finally {
        await partial.close();
      }
    } finally {
      await workspace.close();
    }
  });

  it("seeds the selection fixture with Build and Support under North and keeps the sole time-1 entry", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await seedSelection(workspace.store);
      const snapshot = workspace.store.snapshot();
      assert.deepEqual(selectionSeedProblems(snapshot), [], "the selection verifier accepts the selection seed");
      assert.deepEqual(
        snapshot.engagements.map((record) => ({ id: record.id, name: record.name, clientId: record.clientId })),
        [
          { id: "engagement-1", name: "Build", clientId: "client-1" },
          { id: "engagement-2", name: "Support", clientId: "client-1" },
        ],
        "Support is engagement-2 under North beside Build",
      );
      const support = snapshot.engagements.find((record) => record.id === "engagement-2");
      assert.equal(support?.status, "active", "Support is active");
      assert.equal(support?.hourlyRate, 80, "Support bills $80 an hour");
      assert.equal(support?.roundingRule, "quarter_hour", "Support rounds to the quarter hour");
      const build = snapshot.engagements.find((record) => record.id === "engagement-1");
      assert.equal(build?.hourlyRate, 100, "Build keeps its $100 rate");
      assert.equal(build?.roundingRule, "quarter_hour", "Build keeps quarter-hour rounding");
      assert.equal(build?.status, "active", "Build stays active");
      const entries = snapshot.timeEntries ?? [];
      assert.equal(entries.length, 1, "the selection fixture holds exactly one entry");
      assert.equal(entries[0]?.id, "time-1", "the original sole entry is time-1");
      assert.equal(entries[0]?.engagementId, "engagement-1", "time-1 stays under Build");
      assert.equal(entries[0]?.rate, 100, "time-1 keeps its inherited $100 rate");
    } finally {
      await workspace.close();
    }
  });

  it("reports an absent invoice prefix as the sole missing prerequisite", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await seedComplete(workspace.store);
      await workspace.store.updateTimeSettings({ invoice_prefix: "" });
      const problems = completeSeedProblems(workspace.store.snapshot());
      assert.deepEqual(problems, ["invoice_prefix missing"], "clearing only invoice_prefix leaves that sole problem");
    } finally {
      await workspace.close();
    }
  });

  it("summarizes the active prefix and time-1 for the invoice preview", async () => {
    const workspace = await openReviewWorkspace();
    try {
      await seedComplete(workspace.store);
      const recorder = new ReviewCase("preview-summary", "W10", "complete", {
        width: 1366,
        theme: "light",
        javaScriptEnabled: true,
      });
      const summary = summarizeInvoicePreview(workspace.store.snapshot());
      recorder.recordState([], summary);
      const emitted = recorder.report("pass", "summary check");
      assert.deepEqual(emitted.state.summary, {
        invoicePrefix: "DEMO",
        entry: {
          id: "time-1",
          date: "2026-12-14",
          state: "confirmed",
          type: "billable",
          invoiceNumber: "",
          minutes: 45,
          rate: 100,
        },
        previewPostCount: 0,
      }, "the preview summary records the prefix and time-1 with an empty assignment");
    } finally {
      await workspace.close();
    }
  });
});

describe("time and billing review diagnostics", () => {
  it("classifies a missing prerequisite as fixture without HTTP results and runs an independent setup afterwards", async (t) => {
    const recorder = new ReviewCase("fixture-missing", "W10", "complete", {
      width: 1366,
      theme: "light",
      javaScriptEnabled: true,
    });
    const workspace = await openReviewServer();
    try {
      await seedClientOnly(workspace.store);
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      assert.ok(recorder.fixtureVerified === false, "a client-only workspace is not a complete fixture");
      recorder.at("fixture-check");
      // A fixture failure stops the case before any dependent request is made.
      if (recorder.fixtureVerified) {
        recorder.recordRequest("GET", "/time", workspace.origin);
      }
      const diagnostic = recorder.emit(t, evaluate(recorder).outcome, evaluate(recorder).reason);
      assert.equal(diagnostic.outcome, "fixture", "a missing prerequisite is a fixture failure");
      assert.equal(diagnostic.request, null, "no HTTP request is attempted once the prerequisite is missing");
      assert.equal(diagnostic.response, null, "the fixture failure has no HTTP response to report");
      assert.equal(diagnostic.navigation, null, "no navigation was observed");
      assert.equal(diagnostic.fixture.verified, false, "the fixture is recorded as unverified");
      assert.ok(diagnostic.fixture.problems.length > 0, "the missing prerequisites are named");
      assert.equal(JSON.stringify(JSON.parse(JSON.stringify(diagnostic))).includes('"response":null'), true,
        "the absent response is retained explicitly in the emitted JSON");
    } finally {
      await workspace.close();
    }

    // The same independent setup runs its own fixture afterwards, unaffected by
    // the fixture failure of the earlier case.
    const independent = await openReviewServer();
    try {
      await seedComplete(independent.store);
      const recorder2 = new ReviewCase("independent-complete", "W10", "complete", {
        width: 1366,
        theme: "light",
        javaScriptEnabled: true,
      });
      recorder2.setFixture(completeSeedProblems(independent.store.snapshot()));
      assert.equal(recorder2.fixtureVerified, true, "the independent setup is a complete fixture");
      assert.equal(evaluate(recorder2).outcome, "pass", "the independent case is classified on its own verified fixture");
    } finally {
      await independent.close();
    }
  });
});

describe("time and billing review W9 readings", () => {
  it("D3: given /time as the invalid base, reports review-run, TypeError, Invalid URL, the review frame and an absent response", async (t) => {
    const recorder = new ReviewCase("W9-invalid-base", "W9", "client-only", {
      width: 390,
      theme: "light",
      javaScriptEnabled: true,
    });
    const workspace = await openReviewWorkspace();
    try {
      await seedClientOnly(workspace.store);
      recorder.setFixture(clientOnlyProblems(workspace.store.snapshot()));
      assert.equal(recorder.fixtureVerified, true, "the client-only fixture is verified");
      let thrown: unknown;
      try {
        resolveReviewAddress(recorder, "GET", "/new/time-entry", "/time");
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof TypeError, "a malformed reviewer base throws a TypeError");
      assert.equal((thrown as TypeError).message, "Invalid URL", "the TypeError names Invalid URL");
      assert.equal(recorder.exception?.source, "review", "the malformed address is the reviewer's own failure");
      assert.equal(recorder.exception?.stage, "url", "the failure is recorded in the URL construction stage");
      assert.equal(recorder.exception?.name, "TypeError");
      assert.equal(recorder.exception?.message, "Invalid URL");
      assert.match(recorder.exception?.frame ?? "", /^at .*time-billing-review\.ts:/, "the originating review frame is kept");
      assert.equal(recorder.request?.method, "GET");
      assert.equal(recorder.request?.path, "/new/time-entry");
      assert.equal(recorder.request?.base, "/time", "the attempted base is retained");
      assert.equal(recorder.request?.address, null, "no address is resolved from a malformed base");
      assert.equal(recorder.response, null, "no HTTP response is observed for the malformed address");
      const diagnostic = finishCase(t, recorder, { expected: "review-run" });
      assert.equal(diagnostic.outcome, "review-run");
      assert.equal(diagnostic.stage, "url");
      assert.equal(diagnostic.exception?.name, "TypeError");
      assert.equal(diagnostic.exception?.message, "Invalid URL");
      assert.match(diagnostic.exception?.frame ?? "", /time-billing-review\.ts:/);
      assert.equal(diagnostic.response, null, "the absent HTTP response is retained explicitly");
      assert.equal(diagnostic.request?.address, null);
      assert.deepEqual(diagnostic.browser, { width: 390, theme: "light", javaScriptEnabled: true });
    } finally {
      await workspace.close();
    }
  });

  it("D3: using the bound server origin reaches the manual editor and records the returned status", async (t) => {
    const recorder = new ReviewCase("W9-bound-origin", "W9", "complete", {
      width: 390,
      theme: "light",
      javaScriptEnabled: true,
    });
    const workspace = await openReviewServer();
    try {
      await seedComplete(workspace.store);
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      assert.equal(recorder.fixtureVerified, true, "the complete fixture is verified");
      let observedStatus = 0;
      let editorVisible = false;
      await withReviewBrowser(recorder, { width: 390, theme: "light", javaScriptEnabled: true }, async (page) => {
        const observed = await observeNavigation(recorder, page, "/new/time-entry", workspace.origin);
        if (observed === null) return;
        observedStatus = observed.status;
        recorder.at("visible");
        const editor = page.locator('[data-time-editor][data-mode="manual"]');
        editorVisible = (await editor.count()) === 1 && (await editor.first().isVisible());
        const heading = headingOf(observed.html);
        assert.equal(observed.url, new URL("/new/time-entry", workspace.origin).href, "the bound origin resolves the address");
        recorder.recordVisible(heading);
      });
      assert.equal(observedStatus, 200, "the bound server answers the Log time page with 200");
      assert.equal(editorVisible, true, "the registered page shows its visible manual editor");
      assert.equal(recorder.request?.address, new URL("/new/time-entry", workspace.origin).href);
      assert.equal(recorder.response?.status, 200);
      assert.equal(recorder.navigation?.url, new URL("/new/time-entry", workspace.origin).href);
      const diagnostic = finishCase(t, recorder, {
        response: { status: 200 },
        navigation: { path: "/new/time-entry", status: 200 },
        visible: ["Log time"],
      });
      assert.equal(diagnostic.outcome, "pass");
      assert.equal(diagnostic.response?.status, 200);
    } finally {
      await workspace.close();
    }
  });
});

describe("time and billing review outcome evaluator", () => {
  /** A recorded case whose fixture is verified and whose evidence the caller sets. */
  function verifiedCase(label: string): ReviewCase {
    const recorder = new ReviewCase(label, "W1", "client-only", {
      width: 1366,
      theme: "light",
      javaScriptEnabled: true,
    });
    recorder.setFixture([]);
    return recorder;
  }

  it("classifies a verified valid request with a wrong response as application, keeping the underlying evidence", () => {
    const recorder = verifiedCase("valid-request-mismatch");
    recorder.at("submit");
    recorder.recordRequest("POST", "/engagements/new", "http://127.0.0.1:1234");
    recorder.recordAddress("http://127.0.0.1:1234/engagements/new");
    recorder.recordSubmitted({ clientId: "client-1", name: "Build" });
    recorder.recordResponse(200, "");
    recorder.recordNavigation("GET", "http://127.0.0.1:1234/engagements/new", 200);
    recorder.recordVisible("Add engagement");
    const result = evaluate(recorder, {
      response: { status: 303, location: "/engagements/engagement-1" },
      navigation: { path: "/engagements/engagement-1", status: 200 },
    });
    assert.equal(result.outcome, "application", "a valid request with a wrong response is the application's failure");
    assert.ok(result.problems.some((problem) => problem.includes("expected status 303, observed 200")));
    assert.ok(result.problems.some((problem) => problem.includes('expected Location "/engagements/engagement-1"')),
      "the missing redirect target is named beside the wrong status");
    assert.equal(recorder.response?.status, 200, "the underlying response evidence is kept");
    assert.equal(recorder.submitted?.name, "Build", "the submitted evidence is kept");

    const wrongLocation = verifiedCase("wrong-location");
    wrongLocation.setFixture([]);
    wrongLocation.recordResponse(303, "/somewhere-else");
    const locationVerdict = evaluate(wrongLocation, { response: { status: 303, location: "/engagements/engagement-1" } });
    assert.equal(locationVerdict.outcome, "application", "a wrong redirect target is an application failure");
    assert.match(locationVerdict.reason, /expected Location/);
    assert.equal(wrongLocation.response?.location, "/somewhere-else", "the wrong Location is preserved as evidence");
  });

  it("classifies a deliberate invalid submission with its documented refusal as validation", () => {
    const recorder = verifiedCase("documented-refusal");
    recorder.at("submit");
    recorder.recordRequest("POST", "/engagements/new", "http://127.0.0.1:1234");
    recorder.recordAddress("http://127.0.0.1:1234/engagements/new");
    recorder.recordSubmitted({ clientId: "client-1", name: "", status: "planned" });
    recorder.recordResponse(400, "");
    recorder.recordNavigation("POST", "http://127.0.0.1:1234/engagements/new", 400);
    recorder.recordVisible("Add engagement Name is required.");
    const refusal = { kind: "refusal" as const, refusal: { status: 400, reason: "Name is required." } };
    const result = evaluate(recorder, refusal);
    assert.equal(result.outcome, "validation", "a documented refusal is validation, not application");
    assert.equal(result.problems.length, 0);
    assert.equal(recorder.response?.status, 400, "the refusal response stays in the evidence");
    assert.ok((recorder.visible ?? "").includes("Name is required."), "the visible reason stays in the evidence");

    // The same evidence without a documented refusal is an application failure,
    // so the classification cannot be a constant.
    const undocumented = evaluate({ ...recorder, visible: "Add engagement" } as ReviewCase, refusal);
    assert.equal(undocumented.outcome, "application", "a refusal without its documented reason is an application failure");
    assert.match(undocumented.reason, /Name is required\./);

    // A refusal case with a different category than validation also fails.
    const mismatched = evaluate(recorder, { ...refusal, expected: "pass" });
    assert.equal(mismatched.outcome, "validation", "the evaluator still classifies the documented refusal as validation");
    assert.notEqual(mismatched.outcome, "pass");
  });

  it("keeps an ordinary journey that fails uncertain evidence as application and passes only on exact results", () => {
    const recorder = verifiedCase("uncertain-journey");
    recorder.recordResponse(303, "/engagements/engagement-1");
    const uncertain = evaluate(recorder, { response: { status: 303, location: "/engagements/engagement-1" }, navigation: { path: "/engagements/engagement-1", status: 200 } });
    assert.equal(uncertain.outcome, "application", "a journey with no observed navigation fails");
    assert.match(uncertain.reason, /no browser navigation was observed/);

    const complete = verifiedCase("exact-journey");
    complete.recordResponse(303, "/engagements/engagement-1");
    complete.recordNavigation("GET", "http://127.0.0.1:1234/engagements/engagement-1", 200);
    complete.recordVisible("Build");
    complete.recordState([]);
    const exact = evaluate(complete, {
      response: { status: 303, location: "/engagements/engagement-1" },
      navigation: { path: "/engagements/engagement-1", status: 200 },
      visible: ["Build"],
    });
    assert.equal(exact.outcome, "pass", "an exact ordinary journey passes");
    assert.deepEqual(exact.problems, []);

    const missingVisible = evaluate(complete, { visible: ["Launch"] });
    assert.equal(missingVisible.outcome, "application", "a journey missing declared visible words fails as application");

    const wrongState = evaluate(complete, {});
    assert.equal(wrongState.outcome, "pass");
    complete.recordState(["expected one Build engagement, found two"]);
    const stateVerdict = evaluate(complete, { visible: ["Build"] });
    assert.equal(stateVerdict.outcome, "application", "a wrong committed outcome is an application failure");
    assert.match(stateVerdict.reason, /expected one Build engagement, found two/);
  });

  it("keeps a page exception apart from a review exception and decodes empty submitted values", () => {
    const pageFailure = verifiedCase("page-exception");
    pageFailure.at("visible");
    pageFailure.recordException(new TypeError("Cannot read properties of null"), "page");
    const pageVerdict = evaluate(pageFailure);
    assert.equal(pageVerdict.outcome, "application", "a page exception in a verified journey is an application failure");
    assert.equal(pageFailure.exception?.source, "page", "the page error is marked as the page's own");

    const reviewFailure = verifiedCase("review-exception");
    reviewFailure.recordException(new Error("review code threw"), "review", "submit");
    const reviewVerdict = evaluate(reviewFailure);
    assert.equal(reviewVerdict.outcome, "application", "a review exception during submission is preserved, not hidden");
    assert.equal(reviewFailure.exception?.source, "review");

    const launchFailure = verifiedCase("launch-failure");
    launchFailure.recordException(new Error("browser launch failed"), "review", "launch");
    assert.equal(evaluate(launchFailure).outcome, "review-run", "a failed browser launch is a review-run failure");

    assert.deepEqual(
      decodeFormBody("clientId=client-1&name=Build&objectives=Launch+preparation&startedAt="),
      { clientId: "client-1", name: "Build", objectives: "Launch preparation", startedAt: "" },
      "the decoded native body keeps empty values and hidden controls",
    );
  });
});

describe("time and billing review outcome evaluator: unexpected preview refusal", () => {
  it("classifies a verified valid preview whose POST answers 400 as application and keeps the fields, status and refusal", () => {
    const recorder = new ReviewCase("preview-unexpected-400", "W10/W11", "complete", {
      width: 1366,
      theme: "light",
      javaScriptEnabled: true,
    });
    recorder.setFixture([]);
    recorder.at("submit");
    recorder.recordRequest("POST", "/time/invoice-memo/preview", "http://127.0.0.1:1234");
    recorder.recordAddress("http://127.0.0.1:1234/time/invoice-memo/preview");
    recorder.recordSubmitted({ suffix: "12", from: "2026-12-14", to: "2026-12-18" });
    recorder.recordResponse(400, "");
    recorder.recordNavigation("POST", "http://127.0.0.1:1234/time/invoice-memo/preview", 400);
    recorder.recordVisible("invoice suffix must be nonblank");
    recorder.recordState([], null);

    // The ordinary journey expectation is 200, so the simulated 400 is a
    // failing application result, never a pass or a validation.
    const expectations = {
      response: { status: 200 },
      visible: ["Invoice total"],
    };
    const verdict = evaluate(recorder, expectations);
    assert.equal(verdict.outcome, "application", "a 400 on the documented valid submission is an application failure");
    assert.ok(verdict.problems.some((problem) => problem.includes("expected status 200, observed 400")));
    assert.ok(
      verdict.reason.includes("invoice suffix must be nonblank"),
      "the reason keeps the visible refusal the person actually saw",
    );
    assert.equal(recorder.submitted?.suffix, "12", "the submitted fields stay in the evidence");

    // finishCase emits the failing diagnostic and asserts the unwated
    // classification, so a controlled mismatch is visible as a failing check.
    let emitted: unknown = null;
    const context = {
      diagnostic: (message: string): void => {
        emitted = JSON.parse(message);
      },
    };
    assert.throws(
      () => finishCase(context, recorder, expectations),
      /expected pass but the evaluator classified application: .*expected status 200, observed 400/,
      "finishCase fails on the unexpected refusal",
    );
    const diagnostic = emitted as {
      outcome: string;
      submitted: Record<string, string> | null;
      response: { status: number } | null;
      reason: string;
    };
    assert.equal(diagnostic.outcome, "application");
    assert.deepEqual(diagnostic.submitted, { suffix: "12", from: "2026-12-14", to: "2026-12-18" });
    assert.equal(diagnostic.response?.status, 400);
    assert.ok(diagnostic.reason.includes("invoice suffix must be nonblank"), "the diagnostic keeps the refusal");
  });
});

describe("time and billing review W1 engagement creation", () => {
  it("D1: presents the Add engagement form, populates Build's terms and submits it natively", async (t) => {
    const settings = { width: 1366, theme: "light", javaScriptEnabled: true } as const;
    const recorder = new ReviewCase("W1-engagement-create", "W1", "client-only", settings);
    const workspace = await openReviewServer();
    try {
      await seedClientOnly(workspace.store);
      recorder.setFixture(clientOnlyProblems(workspace.store.snapshot()));
      let formPage: FormPage | null = null;
      let observedHtml = "";
      await withReviewBrowser(recorder, settings, async (page) => {
        const observed = await observeNavigation(recorder, page, "/clients/client-1/engagements/new", workspace.origin);
        if (observed === null) return;
        assert.equal(observed.status, 200, "the Add engagement form answers 200");
        observedHtml = observed.html;
        formPage = readForm(observed.html);
        assert.equal(formPage.action, "/engagements/new", "the form posts to the collection's new endpoint");
        assert.equal(formPage.method, "post", "the form posts natively");
        assert.equal(formPage.control("clientId")?.value, "client-1", "the parent client travels as a hidden control");
        assert.equal(formPage.control("clientId")?.hidden, true, "the hidden parent is retained");
        assert.equal(formPage.submitLabel, "Add engagement", "the one filled button reads Add engagement");
        recorder.at("fill");
        const form = page.locator("form[data-engagement-form]");
        assert.equal(await form.count(), 1, "the rendered page shows one engagement form");
        await form.locator('[name="name"]').fill("Build");
        await form.locator('[name="objectives"]').fill("Launch preparation");
        await form.locator('[name="status"]').selectOption("active");
        await form.locator('[name="hourlyRate"]').fill("100");
        await form.locator('[name="roundingRule"]').selectOption("quarter_hour");
        // The populated form and its retained hidden parent are checked before
        // the case extends to submit.
        assert.equal(await form.locator('[name="name"]').inputValue(), "Build");
        assert.equal(await form.locator('[name="objectives"]').inputValue(), "Launch preparation");
        assert.equal(await form.locator('[name="status"]').inputValue(), "active");
        assert.equal(await form.locator('[name="hourlyRate"]').inputValue(), "100");
        assert.equal(await form.locator('[name="roundingRule"]').inputValue(), "quarter_hour");
        assert.equal(await form.locator('input[name="clientId"]').inputValue(), "client-1", "the hidden parent stays client-1");
        assert.equal(await form.locator('[name="name"]').isVisible(), true, "the populated Name control is visible");
        assert.equal(await form.locator('button[type="submit"]').innerText(), "Add engagement", "the real submitter reads Add engagement");

        // Resolve the emitted form action against the bound origin, register the
        // POST response and navigation waits before clicking the real submitter,
        // and capture the decoded native body, its status and Location apart from
        // the browser's own follow-up GET.
        const submission = await observeSubmission(
          recorder,
          page,
          form.locator('button[type="submit"]'),
          "/engagements/new",
          workspace.origin,
        );
        if (submission === null) return;
        assert.equal(submission.requestUrl, new URL("/engagements/new", workspace.origin).href, "the emitted action resolves on the bound origin");
        const fields = submission.fields;
        for (const [name, value] of Object.entries({
          clientId: "client-1",
          name: "Build",
          objectives: "Launch preparation",
          status: "active",
          hourlyRate: "100",
          roundingRule: "quarter_hour",
        })) {
          assert.equal(fields[name], value, `the submitted ${name} is ${value}`);
        }
        assert.equal(Object.keys(fields).length, 6, "exactly the six D1 fields are submitted");
        assert.equal(submission.status, 303, "the engagement creation redirects with 303");
        assert.equal(submission.location, "/engagements/engagement-1", "the redirect names engagement-1");
        assert.equal(submission.finalMethod, "GET", "the browser follows the redirect with GET");
        assert.equal(submission.finalStatus, 200, "the detail page answers 200");
        assert.equal(new URL(submission.finalUrl).pathname, "/engagements/engagement-1", "the browser lands on the engagement detail page");
        assert.equal(headingOf(submission.finalHtml), "Build", "the detail page shows Build as its visible record heading");
        recorder.recordVisible(headingOf(submission.finalHtml));

        // Committed state: one matching Build engagement under North with those terms.
        const snapshot = workspace.store.snapshot();
        const engagements = snapshot.engagements;
        const problems: string[] = [];
        if (engagements.length !== 1) problems.push(`expected one engagement, found ${engagements.length}`);
        const made = engagements.find((record) => record.id === "engagement-1");
        if (made === undefined) problems.push("engagement-1 is missing");
        else {
          if (made.clientId !== "client-1") problems.push(`engagement parent is ${made.clientId}`);
          if (made.name !== "Build") problems.push(`engagement name is ${made.name}`);
          if (made.objectives !== "Launch preparation") problems.push(`engagement objectives are ${JSON.stringify(made.objectives)}`);
          if (made.status !== "active") problems.push(`engagement status is ${made.status}`);
          if (made.hourlyRate !== 100) problems.push(`engagement rate is ${String(made.hourlyRate)}`);
          if (made.roundingRule !== "quarter_hour") problems.push(`engagement rounding rule is ${String(made.roundingRule)}`);
        }
        recorder.recordState(problems, summarizeEngagement(snapshot));
        assert.deepEqual(problems, [], "exactly one matching engagement-1 is committed under North with those terms");
      });
      assert.ok(formPage !== null, "the Add engagement form was read");
      assert.ok(observedHtml.length > 0);
      const diagnostic = finishCase(t, recorder, {
        response: { status: 303, location: "/engagements/engagement-1" },
        navigation: { path: "/engagements/engagement-1", status: 200 },
        visible: ["Build"],
      });
      assert.equal(diagnostic.outcome, "pass");
      assert.equal(diagnostic.submitted?.clientId, "client-1", "the diagnostic keeps the observed request's hidden parent");
      assert.equal(diagnostic.response?.status, 303);
      assert.equal(diagnostic.response?.location, "/engagements/engagement-1");
      assert.equal(diagnostic.navigation?.status, 200);
      // The emitted diagnostic carries the snapshot-derived engagement summary.
      assert.deepEqual(diagnostic.state.summary, {
        count: 1,
        identity: { id: "engagement-1", name: "Build" },
        parent: "client-1",
        terms: { status: "active", objectives: "Launch preparation", hourlyRate: 100, roundingRule: "quarter_hour" },
      }, "the emitted W1 diagnostic summarises the one stored Build engagement under North with those terms");
      assert.equal(JSON.stringify(diagnostic).includes("Launch preparation"), true, "the diagnostic retains the committed terms");
    } finally {
      await workspace.close();
    }
  });
});

describe("time and billing review W10 timer start", () => {
  it("D2: starts a Launch timer from the Time dialog and records the running session against the sole time-1 ledger", async (t) => {
    const settings = { width: 1366, theme: "light", javaScriptEnabled: true } as const;
    const recorder = new ReviewCase("W10-timer-start", "W10", "complete", settings);
    const workspace = await openReviewServer();
    try {
      await seedComplete(workspace.store);
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      await withReviewBrowser(recorder, settings, async (page) => {
        const opened = await observeNavigation(recorder, page, "/time", workspace.origin);
        if (opened === null) return;
        assert.equal(opened.status, 200, "the Time ledger answers 200");

        recorder.at("dialog");
        const trigger = page.locator('[data-start-timer-trigger="time"]');
        assert.equal(await trigger.count(), 1, "the Time ledger offers one Start timer trigger");
        await trigger.click();
        const dialog = page.locator('[data-start-timer-dialog="time"]');
        assert.equal(await dialog.isVisible(), true, "the Start timer dialog opens");
        // Scope every placement select, kind, note, hidden identity and submitter
        // to the opened dialog.
        const client = dialog.locator('[data-placement-select="client"]');
        const engagement = dialog.locator('[data-placement-select="engagement"]');
        const project = dialog.locator('[data-placement-select="project"]');
        const kind = dialog.locator('[data-field="kind"]');
        const note = dialog.locator('[data-field="note"]');
        const startedAt = dialog.locator('input[name="startedAt"]');
        const submitter = dialog.locator('button[type="submit"]');
        await client.selectOption("client-1");
        await engagement.selectOption("engagement-1");
        await project.selectOption("project-1");
        await kind.selectOption("build");
        await note.fill("Project preparation");
        assert.equal(await client.inputValue(), "client-1", "North is selected");
        assert.equal(await engagement.inputValue(), "engagement-1", "Build is selected");
        assert.equal(await project.inputValue(), "project-1", "Launch is selected");
        assert.equal(await kind.inputValue(), "build", "Build kind is selected");
        assert.equal(await note.inputValue(), "Project preparation", "the note is entered");
        assert.equal(await startedAt.inputValue(), "", "the hidden session identity is empty for a new start");
        assert.equal(await startedAt.isHidden(), true, "the session identity stays hidden");
        assert.equal((await submitter.innerText()).trim(), "Start timer", "the real submitter reads Start timer");

        const submission = await observeSubmission(
          recorder,
          page,
          submitter,
          "/time/timer/start",
          workspace.origin,
        );
        if (submission === null) return;
        assert.equal(submission.requestUrl, new URL("/time/timer/start", workspace.origin).href, "the dialog action resolves on the bound origin");
        assert.deepEqual(
          Object.keys(submission.fields).sort(),
          ["clientId", "engagementId", "kind", "note", "projectId", "startedAt"],
          "exactly the six allowed timer-start fields are submitted",
        );
        assert.equal(submission.fields.clientId, "client-1");
        assert.equal(submission.fields.engagementId, "engagement-1");
        assert.equal(submission.fields.projectId, "project-1");
        assert.equal(submission.fields.kind, "build");
        assert.equal(submission.fields.note, "Project preparation");
        assert.equal(submission.fields.startedAt, "", "the submitted startedAt is empty");
        assert.equal(submission.status, 303, "the timer start redirects with 303");
        assert.equal(submission.location, "/time", "the redirect returns to the Time ledger");
        assert.equal(submission.finalMethod, "GET", "the browser follows the redirect with GET");
        assert.equal(submission.finalStatus, 200, "the ledger answers 200");
        assert.equal(new URL(submission.finalUrl).pathname, "/time", "the browser returns to /time");

        recorder.at("visible");
        const pause = page.locator('[data-timer="1"] [data-timer-action="pause"] button[type="submit"]');
        const stop = page.locator('[data-timer="1"] [data-timer-action="stop"] button[type="submit"]');
        assert.equal(await pause.count(), 1, "the active timer shows one Pause timer control");
        assert.equal(await pause.getAttribute("aria-label"), "Pause timer", "the active timer offers Pause timer");
        assert.equal(await stop.count(), 1, "the active timer shows one Stop timer control");
        assert.equal(await stop.getAttribute("aria-label"), "Stop timer and review draft", "the active timer offers Stop timer and review draft");
        assert.equal(new URL(page.url()).pathname, "/time", "the visible ledger is the redirected page");
        assert.equal(await page.locator("[data-ledger]").isVisible(), true, "the redirect renders the visible Ledger");
        const unbilledRows = page.locator('[data-unbilled-entry="time-1"]');
        assert.equal(await unbilledRows.count(), 1, "the ledger's sole unbilled row is time-1");
        assert.equal(await page.locator("[data-unbilled-entry]").count(), 1, "the ledger holds no other unbilled row");
        recorder.recordVisible(`${await pause.getAttribute("aria-label")} ${await stop.getAttribute("aria-label")}`);

        recorder.at("state");
        const snapshot = workspace.store.snapshot();
        const problems: string[] = [];
        const running = snapshot.runningTimer ?? null;
        if (running === null) problems.push("no running timer is committed");
        else {
          if (running.clientId !== "client-1") problems.push(`running timer client is ${running.clientId}`);
          if (running.engagementId !== "engagement-1") problems.push(`running timer engagement is ${running.engagementId}`);
          if (running.projectId !== "project-1") problems.push(`running timer project is ${String(running.projectId)}`);
          if (running.startedAt !== REVIEW_INSTANT) problems.push(`running timer started at ${running.startedAt}`);
          if (running.kind !== "build") problems.push(`running timer kind is ${running.kind}`);
          if (running.note !== "Project preparation") problems.push(`running timer note is ${JSON.stringify(running.note)}`);
          if (running.pausedAt !== undefined) problems.push("the running timer is paused");
        }
        const entries = snapshot.timeEntries ?? [];
        if (entries.length !== 1 || entries[0]?.id !== "time-1") {
          problems.push(`expected the unchanged sole time-1 ledger, found ${entries.map((entry) => entry.id).join(",") || "none"}`);
        }
        recorder.recordState(problems, summarizeTimer(snapshot));
        assert.deepEqual(problems, [], "the snapshot holds one unpaused Launch session starting at the fixed instant and the unchanged time-1 entry");
      });
      const diagnostic = finishCase(t, recorder, {
        response: { status: 303, location: "/time" },
        navigation: { path: "/time", status: 200 },
        visible: ["Pause timer", "Stop timer and review draft"],
      });
      assert.equal(diagnostic.outcome, "pass");
      assert.equal(diagnostic.submitted?.startedAt, "", "the diagnostic retains the empty submitted startedAt");
      assert.equal(diagnostic.submitted?.projectId, "project-1");
      assert.equal(diagnostic.response?.location, "/time");
      // The emitted diagnostic carries the snapshot-derived running session and ledger IDs.
      assert.deepEqual(diagnostic.state.summary, {
        runningTimer: {
          placement: { clientId: "client-1", engagementId: "engagement-1", projectId: "project-1" },
          startedAt: REVIEW_INSTANT,
          kind: "build",
          note: "Project preparation",
          paused: false,
        },
        ledgerEntryIds: ["time-1"],
      }, "the emitted W10 diagnostic records the running Launch session and the unchanged time-1 ledger");
      assert.equal(JSON.stringify(diagnostic).includes(REVIEW_INSTANT), true, "the diagnostic retains the fixed start instant");
    } finally {
      await workspace.close();
    }
  });
});

describe("time and billing review W10/W11 invoice preview", () => {
  const settings = { width: 1366, theme: "light", javaScriptEnabled: true } as const;
  const MEMO_LINES = [
    "Invoice DEMO-12, period 12/14 to 12/18",
    "12/14 North: North planning, 0.75 hrs $100 $75",
    "North: 0.75 hrs $75",
    "Total: 0.75 hrs $75",
  ];
  const MEMO = MEMO_LINES.join("\n");

  /** Read the memo panel and the total headline out of one rendered document. */
  function readMemoAndTotal(html: string): { readonly memo: string; readonly total: string; readonly alert: string } {
    const parsed = new Page(html);
    const memoText = exactText(parsed.withAttr("data-invoice-memo-text")[0]);
    const total = visibleText(parsed.within(parsed.withAttr("data-invoice-total")[0], "data-invoice-amount")[0]);
    return { memo: memoText, total, alert: alertText(html) };
  }

  /**
   * The verified configured opening of the preview page: navigate to
   * /time/invoice-memo and read the period form, the displayed DEMO- prefix,
   * the empty suffix and the enabled Update preview button without clicking it.
   */
  async function openConfiguredPreview(
    recorder: ReviewCase,
    page: BrowserPage,
    origin: string,
  ): Promise<{ readonly html: string; readonly form: FormPage } | null> {
    const opened = await observeNavigation(recorder, page, "/time/invoice-memo", origin);
    if (opened === null) return null;
    assert.equal(opened.status, 200, "the Invoice memo page answers 200");
    const parsed = new Page(opened.html);
    const form = new FormPage(parsed, parsed.withAttr("data-invoice-period")[0]);
    assert.equal(form.action, "/time/invoice-memo/preview", "the period form posts to the preview target");
    assert.equal(form.method, "post", "the period form posts natively");
    assert.equal(form.submitLabel, "Update preview", "the one submitter reads Update preview");
    assert.equal(visibleText(parsed.withAttr("data-invoice-prefix")[0]), "DEMO-", "the form shows the configured DEMO- prefix");
    assert.equal(form.value("suffix"), "", "the initial suffix is empty");
    assert.equal(form.control("suffix")?.enabled, true, "the suffix control is enabled");
    const submitter = page.locator('form[data-invoice-period] button[type="submit"]');
    assert.equal(await submitter.count(), 1, "the period form renders one Update preview control");
    assert.equal(await submitter.isEnabled(), true, "Update preview is enabled with a configured prefix");
    return { html: opened.html, form };
  }

  /** Fill the suffix and the inclusive period of the scope's period form. */
  async function fillPeriod(
    page: BrowserPage,
    suffix: string,
  ): Promise<Locator> {
    const form = page.locator("form[data-invoice-period]");
    assert.equal(await form.count(), 1, "the page shows one period form");
    await form.locator('[name="suffix"]').fill(suffix);
    await form.locator('[name="from"]').fill("2026-12-14");
    await form.locator('[name="to"]').fill("2026-12-18");
    return form.locator('button[type="submit"]');
  }

  it("D1: with DEMO configured, Update preview posts the suffix and D1 dates and shows the memo, total and unchanged assignment", async (t) => {
    const recorder = new ReviewCase("W10/W11-invoice-preview", "W10/W11", "complete", settings);
    const workspace = await openReviewServer();
    try {
      await seedComplete(workspace.store);
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      const baseline = JSON.stringify(workspace.store.snapshot());
      const preSummary = summarizeInvoicePreview(workspace.store.snapshot());
      assert.equal(preSummary.entry?.invoiceNumber, "", "time-1 starts with an empty invoice number");
      assert.equal(
        workspace.store.snapshot().timeEntries?.some((entry) => entry.invoiceNumber === "DEMO-12") ?? false,
        false,
        "the DEMO-12 number has not been assigned to an invoice",
      );
      recorder.recordState([], preSummary);
      let previewPosts = 0;
      await withReviewBrowser(recorder, settings, async (page) => {
        page.on("request", (request) => {
          if (request.method() === "POST" && new URL(request.url()).pathname === "/time/invoice-memo/preview") {
            previewPosts += 1;
          }
        });
        const opened = await openConfiguredPreview(recorder, page, workspace.origin);
        if (opened === null) return;

        recorder.at("fill");
        const submitter = await fillPeriod(page, "12");
        const form = page.locator("form[data-invoice-period]");
        assert.equal(await form.locator('[name="suffix"]').inputValue(), "12");
        assert.equal(await form.locator('[name="from"]').inputValue(), "2026-12-14");
        assert.equal(await form.locator('[name="to"]').inputValue(), "2026-12-18");

        const submission = await observeSubmission(
          recorder,
          page,
          submitter,
          "/time/invoice-memo/preview",
          workspace.origin,
        );
        if (submission === null) return;
        assert.deepEqual(
          submission.fields,
          { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
          "exactly suffix, from and to are submitted with the D1 values",
        );
        assert.equal(submission.status, 200, "the preview answers 200");
        assert.equal(submission.finalStatus, 200, "the rendered review page answers 200");
        const refusal = alertText(submission.body);
        assert.equal(refusal, "", `the preview shows no refusal, observed ${JSON.stringify(refusal)}`);
        const { memo, total } = readMemoAndTotal(submission.body);
        recorder.recordVisible(memo + "\n" + total);
        assert.equal(memo, MEMO, "the memo shows the four D1 lines in order");
        assert.equal(total, "$75", "the Invoice total headline shows $75");

        recorder.at("state");
        const snapshot = workspace.store.snapshot();
        assert.equal(JSON.stringify(snapshot), baseline, "the read-only preview leaves the stored workspace unchanged");
        const stored = snapshot.timeEntries?.find((entry) => entry.id === "time-1");
        assert.equal(stored?.invoiceNumber, "", "time-1 retains an empty invoice number");
        const problems: string[] = [];
        if (previewPosts !== 1) problems.push(`expected one preview POST, observed ${previewPosts}`);
        recorder.recordState(problems, { ...summarizeInvoicePreview(snapshot), previewPostCount: previewPosts });
        assert.deepEqual(problems, [], "exactly one preview POST was observed");
      });
      const diagnostic = finishCase(t, recorder, {
        response: { status: 200 },
        navigation: { status: 200 },
        visible: MEMO_LINES,
      });
      assert.equal(diagnostic.outcome, "pass");
      assert.deepEqual(diagnostic.submitted, { suffix: "12", from: "2026-12-14", to: "2026-12-18" });
      assert.equal(diagnostic.response?.status, 200);
      assert.deepEqual(diagnostic.state.summary, {
        invoicePrefix: "DEMO",
        entry: {
          id: "time-1",
          date: "2026-12-14",
          state: "confirmed",
          type: "billable",
          invoiceNumber: "",
          minutes: 45,
          rate: 100,
        },
        previewPostCount: 1,
      }, "the emitted W10/W11 diagnostic records the prefix, time-1's unchanged assignment and the one preview POST");
      assert.equal((diagnostic.visible ?? "").includes("Total: 0.75 hrs $75"), true, "the diagnostic keeps the total line");
      assert.equal((diagnostic.visible ?? "").indexOf("Invoice DEMO-12"), 0, "the diagnostic keeps the memo's line order");
    } finally {
      await workspace.close();
    }
  });

  it("D2: with an empty invoice prefix the memo page refuses setup before any preview submission", async (t) => {
    const recorder = new ReviewCase("W10/W11-missing-prefix", "W10/W11", "complete", settings);
    const workspace = await openReviewServer();
    try {
      await seedComplete(workspace.store);
      await workspace.store.updateTimeSettings({ invoice_prefix: "" });
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      let previewPosts = 0;
      let served = "";
      let failed = false;
      await withReviewBrowser(recorder, settings, async (page) => {
        page.on("request", (request) => {
          if (request.method() === "POST" && new URL(request.url()).pathname === "/time/invoice-memo/preview") {
            previewPosts += 1;
          }
        });
        page.on("pageerror", () => {
          failed = true;
        });
        const opened = await observeNavigation(recorder, page, "/time/invoice-memo", workspace.origin);
        if (opened === null) return;
        served = opened.html;
        const parsed = new Page(served);
        const prerequisite = parsed.withAttr("data-invoice-prefix-missing")[0];
        const sentence = visibleText(prerequisite);
        const links = parsed.links(prerequisite).map((anchor) => ({
          href: anchor.href ?? "",
          label: visibleText(anchor),
        }));
        const submitter = page.locator('form[data-invoice-period] button[type="submit"]');
        const disabled = (await submitter.count()) === 1 && (await submitter.isDisabled());
        recorder.at("visible");
        recorder.recordVisible(sentence);
        recorder.recordState([], { ...summarizeInvoicePreview(workspace.store.snapshot()), previewPostCount: previewPosts });
        const diagnostic = finishCase(t, recorder, { expected: "fixture" });
        assert.equal(diagnostic.outcome, "fixture", "a missing prefix is an incomplete fixture, not a failed preview");
        assert.equal(opened.status, 200, "the Invoice memo page answers 200");
        assert.equal(
          sentence,
          "Set an invoice prefix in Time settings before numbering and previewing invoices. Time settings",
          "the prerequisite states the missing prefix and offers Time settings",
        );
        assert.deepEqual(links, [{ href: "/time#settings", label: "Time settings" }],
          "the prerequisite links to Time settings");
        assert.equal(disabled, true, "Update preview is disabled without clicking it");
        assert.equal(await submitter.innerText(), "Update preview");
        assert.equal(previewPosts, 0, "no preview POST is attempted");
        assert.equal(failed, false, "the page raises no browser exception");
        assert.ok(diagnostic.fixture.problems.includes("invoice_prefix missing"),
          "the diagnostic names invoice_prefix missing");
        assert.equal(recorder.response?.status, 200);
      });
      assert.ok(served.length > 0, "the memo page was read");
    } finally {
      await workspace.close();
    }
  });
});

describe("time and billing review W10/W11 invoice preview refusal and correction", () => {
  const settings = { width: 1366, theme: "light", javaScriptEnabled: true } as const;
  const REFUSAL = "invoice suffix must be nonblank";
  const MEMO_HEADING = "Invoice DEMO-12, period 12/14 to 12/18";
  const TOTAL_LINE = "Total: 0.75 hrs $75";

  it("D3: refuses an empty suffix with 400, retains both dates and the unchanged workspace, then retries the corrected suffix", async (t) => {
    const recorder = new ReviewCase("W10/W11-invoice-preview-refusal", "W10/W11", "complete", settings);
    const workspace = await openReviewServer();
    try {
      await seedComplete(workspace.store);
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      const baseline = JSON.stringify(workspace.store.snapshot());
      recorder.recordState([], summarizeInvoicePreview(workspace.store.snapshot()));
      let firstDiagnostic: ReturnType<ReviewCase["report"]> | null = null;
      await withReviewBrowser(recorder, settings, async (page) => {
        const opened = await observeNavigation(recorder, page, "/time/invoice-memo", workspace.origin);
        if (opened === null) return;
        assert.equal(opened.status, 200, "the configured Invoice memo page answers 200");

        // Submit the empty suffix over the D1 dates: the served form refuses it.
        recorder.at("fill");
        const form = page.locator("form[data-invoice-period]");
        assert.equal(await form.count(), 1, "the page shows one period form");
        await form.locator('[name="suffix"]').fill("");
        await form.locator('[name="from"]').fill("2026-12-14");
        await form.locator('[name="to"]').fill("2026-12-18");
        const refused = await observeSubmission(
          recorder,
          page,
          form.locator('button[type="submit"]'),
          "/time/invoice-memo/preview",
          workspace.origin,
        );
        if (refused === null) return;
        assert.deepEqual(refused.fields, { suffix: "", from: "2026-12-14", to: "2026-12-18" },
          "the decoded body keeps the empty suffix and both D1 dates");
        assert.equal(refused.status, 400, "the empty suffix is refused with 400");
        const refusalAlert = alertText(refused.body);
        recorder.recordVisible(refusalAlert);
        assert.equal(refusalAlert.includes(REFUSAL), true, `the visible refusal names the blank suffix, observed ${JSON.stringify(refusalAlert)}`);
        const refusedPage = new Page(refused.body);
        const correctedForm = new FormPage(refusedPage, refusedPage.withAttr("data-invoice-period")[0]);
        assert.equal(correctedForm.value("suffix"), "", "the blank suffix is restored blank");
        assert.equal(correctedForm.value("from"), "2026-12-14", "the From date is retained");
        assert.equal(correctedForm.value("to"), "2026-12-18", "the To date is retained");
        assert.equal(await form.locator('[name="from"]').inputValue(), "2026-12-14", "the browser keeps the From date");
        assert.equal(await form.locator('[name="to"]').inputValue(), "2026-12-18", "the browser keeps the To date");

        // The refusal branch of evaluate returns before checking state, so the
        // committed workspace is compared with its baseline explicitly.
        const afterRefusal = JSON.stringify(workspace.store.snapshot());
        assert.equal(afterRefusal, baseline, "the refused preview leaves the stored workspace unchanged");
        const refusalVerdict = evaluate(recorder, { kind: "refusal", refusal: { status: 400, reason: REFUSAL } });
        assert.equal(refusalVerdict.outcome, "validation", "the documented refusal is classified as validation");
        firstDiagnostic = recorder.emit(t, refusalVerdict.outcome, refusalVerdict.reason);
        assert.equal(firstDiagnostic.outcome, "validation");
        assert.deepEqual(firstDiagnostic.submitted, { suffix: "", from: "2026-12-14", to: "2026-12-18" });
        assert.equal(firstDiagnostic.response?.status, 400);
        assert.ok((firstDiagnostic.visible ?? "").includes(REFUSAL), "the validation diagnostic keeps the refusal");

        // Retry on the same correction page with only the suffix corrected.
        recorder.at("fill");
        const retryForm = page.locator("form[data-invoice-period]");
        await retryForm.locator('[name="suffix"]').fill("12");
        assert.equal(await retryForm.locator('[name="from"]').inputValue(), "2026-12-14", "the retry keeps the retained From date");
        assert.equal(await retryForm.locator('[name="to"]').inputValue(), "2026-12-18", "the retry keeps the retained To date");
        const retried = await observeSubmission(
          recorder,
          page,
          retryForm.locator('button[type="submit"]'),
          "/time/invoice-memo/preview",
          workspace.origin,
        );
        if (retried === null) return;
        assert.deepEqual(retried.fields, { suffix: "12", from: "2026-12-14", to: "2026-12-18" },
          "the retry resubmits the corrected suffix over the retained D1 dates");
        assert.equal(retried.status, 200, "the corrected preview answers 200");
        const retriedPage = new Page(retried.body);
        const memo = exactText(retriedPage.withAttr("data-invoice-memo-text")[0]);
        const total = visibleText(retriedPage.within(retriedPage.withAttr("data-invoice-total")[0], "data-invoice-amount")[0]);
        recorder.recordVisible(memo + "\n" + total);
        assert.equal(memo.split("\n")[0], MEMO_HEADING, "the corrected preview shows the DEMO-12 memo heading");
        assert.equal(memo.includes(TOTAL_LINE), true, "the corrected preview shows the total line");
        assert.equal(total, "$75", "the Invoice total shows $75");
        assert.equal(JSON.stringify(workspace.store.snapshot()), baseline,
          "the stored workspace is unchanged across both preview requests");
        assert.equal(workspace.store.snapshot().timeEntries?.find((entry) => entry.id === "time-1")?.invoiceNumber, "",
          "time-1 still carries an empty invoice number after the retry");
        recorder.recordState([], summarizeInvoicePreview(workspace.store.snapshot()));
      });
      assert.ok(firstDiagnostic !== null, "the validation diagnostic was preserved");
      const diagnostic = finishCase(t, recorder, {
        response: { status: 200 },
        visible: [MEMO_HEADING, TOTAL_LINE],
      });
      assert.equal(diagnostic.outcome, "pass", "the corrected retry is the ordinary verified journey");
      assert.deepEqual(diagnostic.submitted, { suffix: "12", from: "2026-12-14", to: "2026-12-18" });
      assert.equal(diagnostic.response?.status, 200);
      assert.equal(JSON.stringify(diagnostic.state.summary).includes('"invoiceNumber":""'), true,
        "the retry keeps the empty assignment");
      assert.notEqual(firstDiagnostic, diagnostic, "the refusal and the retry are separate records");
    } finally {
      await workspace.close();
    }
  });
});

describe("time and billing review W9 served diagnostics: captured page exception and 404", () => {
  const settings = { width: 1366, theme: "dark", javaScriptEnabled: true } as const;

  it("D3: records a deliberate uncaught exception in the loaded editor as the page's own failure while the GET survives", async (t) => {
    const recorder = new ReviewCase("W9-page-exception", "W9", "complete", settings);
    const workspace = await openReviewServer();
    try {
      await seedComplete(workspace.store);
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      let observed: NavigationObservation | null = null;
      await withReviewBrowser(recorder, settings, async (page) => {
        observed = await observeNavigation(recorder, page, "/new/time-entry", workspace.origin);
        if (observed === null) return;
        recorder.recordOpening({
          requested: recorder.request,
          response: recorder.response,
          address: page.url(),
          viewport: page.viewportSize(),
          theme: settings.theme,
          javaScriptEnabled: settings.javaScriptEnabled,
          exception: recorder.exception,
        });
        const pending = page.waitForEvent("pageerror");
        await page.evaluate(() => {
          setTimeout(() => {
            (null as unknown as { boom: () => void }).boom();
          }, 0);
        });
        const error = await pending;
        recorder.recordException(error, "page", recorder.stage);
        recorder.recordVisible(headingOf(observed.html));
      });
      assert.ok(observed !== null, "the served Log time page answered");
      const opened = observed as NavigationObservation;
      assert.equal(opened.status, 200, "the served Log time page answers 200");
      assert.equal(opened.requestedUrl, new URL("/new/time-entry", workspace.origin).href);
      assert.equal(opened.url, new URL("/new/time-entry", workspace.origin).href, "the final address survives the exception");
      assert.equal(recorder.response?.status, 200, "the document response survives the exception");
      assert.equal(recorder.exception?.source, "page", "the uncaught editor exception is the page's own");
      assert.equal(recorder.exception?.stage, "navigate", "the recorded stage names when it happened");
      assert.equal(recorder.exception?.name, "TypeError");
      assert.match(recorder.exception?.message ?? "", /boom/, "the exception keeps its message");
      assert.ok((recorder.exception?.frame ?? "").length > 0, "the exception keeps its originating frame");
      assert.equal(recorder.opening?.response?.status, 200, "the opening evidence keeps the 200 GET before the exception");
      assert.equal(recorder.opening?.exception, null, "the opening evidence predates the deliberate exception");
      const verdict = evaluate(recorder, {
        opening: { address: new URL("/new/time-entry", workspace.origin).href, status: 200 },
      });
      assert.equal(verdict.outcome, "application", "a controlled page exception is classified as application");
      const diagnostic = finishCase(t, recorder, {
        expected: "application",
        opening: { address: new URL("/new/time-entry", workspace.origin).href, status: 200 },
      });
      assert.equal(diagnostic.exception?.source, "page");
      assert.equal(diagnostic.opening?.response?.status, 200, "the diagnostic keeps the opening GET beside the exception");
      assert.deepEqual(diagnostic.opening?.viewport, { width: 1366, height: 900 });
      assert.equal(diagnostic.opening?.theme, "dark");
      assert.equal(diagnostic.opening?.javaScriptEnabled, true);
    } finally {
      await workspace.close();
    }
  });

  it("D3: a served unknown route keeps its 404 response and is classified as application without a URL exception", async (t) => {
    const recorder = new ReviewCase("W9-served-404", "W9", "complete", settings);
    const workspace = await openReviewServer();
    try {
      await seedComplete(workspace.store);
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      let observed: NavigationObservation | null = null;
      await withReviewBrowser(recorder, settings, async (page) => {
        observed = await observeNavigation(recorder, page, "/unknown", workspace.origin);
      });
      assert.ok(observed !== null, "the served unknown route answered");
      const opened = observed as NavigationObservation;
      assert.equal(opened.status, 404, "the served unknown route answers 404");
      assert.equal(opened.requestedUrl, new URL("/unknown", workspace.origin).href, "the requested address is distinct from the response address");
      assert.equal(opened.responseUrl, new URL("/unknown", workspace.origin).href);
      assert.equal(recorder.response?.status, 404, "the HTTP evidence is retained");
      assert.equal(recorder.exception, null, "no URL-construction exception is recorded for the served 404");
      // An ordinary journey expects 200, so the served 404 is the mismatch the
      // evaluator reports, never mistaken for a reviewer URL failure.
      const mismatched = evaluate(recorder, { response: { status: 200 } });
      assert.equal(mismatched.outcome, "application", "a served 404 on a declared 200 journey is the application's failure");
      assert.ok(mismatched.problems.some((problem) => problem.includes("expected status 200, observed 404")), "the verdict names the observed 404");
      const diagnostic = recorder.emit(t, mismatched.outcome, mismatched.reason);
      assert.equal(diagnostic.outcome, "application", "the diagnostic keeps the application classification");
      assert.equal(diagnostic.response?.status, 404);
      assert.equal(diagnostic.exception, null);
    } finally {
      await workspace.close();
    }
  });

  it("D3: follows the emitted Log time link from /time and keeps the ledger GET apart from the editor GET", async (t) => {
    const recorder = new ReviewCase("W9-ledger-link", "W9", "complete", {
      width: 390,
      theme: "light",
      javaScriptEnabled: true,
    });
    const workspace = await openReviewServer();
    try {
      await seedComplete(workspace.store);
      recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
      let ledgerStatus = 0;
      let editor: NavigationObservation | null = null;
      await withReviewBrowser(recorder, { width: 390, theme: "light", javaScriptEnabled: true }, async (page) => {
        const ledger = await observeNavigation(recorder, page, "/time", workspace.origin);
        if (ledger === null) return;
        ledgerStatus = ledger.status;
        assert.equal(ledger.status, 200, "the Time ledger answers 200");
        recorder.at("link");
        const link = page.locator("[data-ledger-log-time]");
        assert.equal(await link.count(), 1, "the Time ledger offers one Log time link");
        assert.equal(await link.getAttribute("href"), "/new/time-entry", "the Log time link emits /new/time-entry");
        editor = await observeNavigation(recorder, page, "/new/time-entry", workspace.origin, link.first());
        if (editor !== null) {
          recorder.recordVisible(headingOf(editor.html));
          recorder.recordOpening({
            requested: recorder.request,
            response: recorder.response,
            address: page.url(),
            viewport: page.viewportSize(),
            theme: "light",
            javaScriptEnabled: true,
            exception: recorder.exception,
          });
        }
      });
      assert.equal(ledgerStatus, 200, "the ledger page answered before the link was followed");
      assert.ok(editor !== null, "clicking the emitted link answered");
      const opened = editor as NavigationObservation;
      assert.equal(opened.status, 200, "the followed editor answers 200");
      assert.equal(
        opened.responseUrl,
        new URL("/new/time-entry", workspace.origin).href,
        "the editor GET is answered at the bound origin's /new/time-entry",
      );
      assert.equal(opened.url, new URL("/new/time-entry", workspace.origin).href);
      assert.equal(recorder.request?.method, "GET");
      assert.equal(recorder.request?.path, "/new/time-entry");
      assert.equal(recorder.request?.address, new URL("/new/time-entry", workspace.origin).href);
      assert.equal(recorder.response?.status, 200);
      assert.equal(recorder.navigation?.url, new URL("/new/time-entry", workspace.origin).href);
      const diagnostic = finishCase(t, recorder, {
        response: { status: 200 },
        navigation: { path: "/new/time-entry", status: 200 },
        visible: ["Log time"],
        opening: { address: new URL("/new/time-entry", workspace.origin).href, status: 200 },
      });
      assert.equal(diagnostic.outcome, "pass");
      assert.equal(diagnostic.opening?.response?.status, 200, "the opening evidence keeps its own 200 GET");
    } finally {
      await workspace.close();
    }
  });
});

describe("time and billing review W9 Log time journeys", () => {
  const REFUSAL_MINUTES = "minutes must be a whole number of at least 1.";
  const REFUSAL_DESCRIPTION = "time entry.description must be nonblank on a confirmed entry";
  const REFUSAL_ENGAGEMENT = "Choose an engagement for this client.";
  const NEW_ENTRY = "/new/time-entry";
  const NORMAL_FIELDS = {
    clientId: "client-1",
    engagementId: "engagement-1",
    projectId: "",
    date: "2026-12-18",
    minutes: "30",
    kind: "prep",
    type: "billable",
    description: "Review planning",
    rate: "",
    action: "confirm",
  } as const;

  /** The one manual editor of the served Log time page. */
  function manualEditor(page: BrowserPage): Locator {
    return page.locator('form[data-time-editor][data-mode="manual"]');
  }

  /** Keep the opening request, GET response and address apart from later exchanges. */
  async function keepOpening(
    recorder: ReviewCase,
    page: BrowserPage,
    settings: { readonly width: number; readonly theme: Theme; readonly javaScriptEnabled: boolean },
  ): Promise<void> {
    recorder.recordOpening({
      requested: recorder.request,
      response: recorder.response,
      address: page.url(),
      viewport: page.viewportSize(),
      theme: settings.theme,
      javaScriptEnabled: settings.javaScriptEnabled,
      exception: recorder.exception,
    });
  }

  /** The manual editor's own Confirm entry or Save draft submitter. */
  function commitButton(page: BrowserPage, kind: "confirm" | "draft"): Locator {
    return manualEditor(page).locator(`button[name="action"][value="${kind}"]`);
  }

  /**
   * Check the served Log time editor the way a person meets it: the live
   * heading and manual editor, its placement and work fields, both save
   * controls, the editor's edges against the actual viewport and keyboard Tab
   * reaching both save controls without submitting.
   */
  async function checkServedEditor(page: BrowserPage, html: string): Promise<void> {
    assert.equal(headingOf(html), "Log time", "the served page heading reads Log time");
    const editor = manualEditor(page);
    assert.equal(await editor.count(), 1, "the served page shows one manual editor");
    assert.equal(await editor.isVisible(), true, "the manual editor is visible");
    const client = editor.locator('[data-placement-select="client"]');
    const engagement = editor.locator('[data-placement-select="engagement"]');
    const minutes = editor.locator('[data-field="minutes"]');
    const confirm = commitButton(page, "confirm");
    const draft = commitButton(page, "draft");
    for (const [name, control] of [["Client", client], ["Engagement", engagement], ["Minutes", minutes], ["Confirm entry", confirm], ["Save draft", draft]] as const) {
      assert.equal(await control.count(), 1, `the editor offers one ${name} control`);
      assert.equal(await control.isVisible(), true, `the ${name} control is visible`);
    }
    assert.equal((await confirm.innerText()).trim(), "Confirm entry", "the real submitter reads Confirm entry");
    assert.equal((await draft.innerText()).trim(), "Save draft", "the secondary submitter reads Save draft");
    assert.equal(await confirm.isEnabled(), true, "Confirm entry is enabled");
    assert.equal(await draft.isEnabled(), true, "Save draft is enabled");

    // Viewport fit: the document does not scroll sideways and every control
    // stays inside the actual viewport width within the shared tolerance.
    const viewport = page.viewportSize();
    assert.ok(viewport !== null, "the context reports its viewport");
    const width = (viewport as { width: number }).width;
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= LAYOUT_EPSILON, `the page stays within the ${width}px viewport, overflow ${overflow}px`);
    for (const [name, control] of [["editor", editor], ["Client", client], ["Engagement", engagement], ["Minutes", minutes], ["Confirm entry", confirm], ["Save draft", draft]] as const) {
      const box = await renderedBox(control, name);
      assert.ok(
        box.left >= -LAYOUT_EPSILON && box.right <= width + LAYOUT_EPSILON,
        `${name} stays within the ${width}px viewport, observed ${box.left}..${box.right}`,
      );
    }

    // Keyboard: Tab reaches both save controls with a visible focus ring and
    // neither press submits the form.
    const confirmFocus = await focusedStyle(page, confirm, ["outline-style"], "Confirm entry");
    assert.notEqual(confirmFocus["outline-style"], "none", "Tab gives Confirm entry a visible focus outline");
    const draftFocus = await focusedStyle(page, draft, ["outline-style"], "Save draft");
    assert.notEqual(draftFocus["outline-style"], "none", "Tab gives Save draft a visible focus outline");
    assert.equal(new URL(page.url()).pathname, NEW_ENTRY, "Tab reaching the save controls does not submit the form");
  }

  /** Fill the manual editor's placement and work controls and check each value. */
  async function fillManual(
    page: BrowserPage,
    values: Partial<Record<"clientId" | "engagementId" | "projectId" | "date" | "minutes" | "kind" | "type" | "description" | "rate", string>>,
  ): Promise<Locator> {
    const editor = manualEditor(page);
    assert.equal(await editor.count(), 1, "the page shows one manual editor");
    const selects: readonly [string, string][] = [
      ["clientId", '[data-placement-select="client"]'],
      ["engagementId", '[data-placement-select="engagement"]'],
      ["projectId", '[data-placement-select="project"]'],
      ["date", '[data-field="date"]'],
      ["minutes", '[data-field="minutes"]'],
      ["kind", '[data-field="kind"]'],
      ["type", '[data-field="type"]'],
      ["description", '[data-field="description"]'],
      ["rate", '[data-field="rate"]'],
    ];
    for (const [name, selector] of selects) {
      const value = values[name as keyof typeof values];
      if (value === undefined) continue;
      const control = editor.locator(selector);
      if (name === "clientId" || name === "engagementId" || name === "projectId" || name === "kind" || name === "type") {
        await control.selectOption(value);
      } else {
        await control.fill(value);
      }
      assert.equal(await control.inputValue(), value, `the ${name} control holds ${JSON.stringify(value)}`);
    }
    return editor;
  }

  /** Click the editor's own Confirm entry and resolve its emitted action on the bound origin. */
  async function confirm(page: BrowserPage, recorder: ReviewCase, origin: string): Promise<SubmissionObservation | null> {
    const action = await manualEditor(page).getAttribute("action");
    assert.equal(action, NEW_ENTRY, "the manual editor posts to its own emitted action");
    return await observeSubmission(recorder, page, commitButton(page, "confirm"), action ?? "", origin);
  }

  /** Check the committed ledger against the baseline and the declared saved entry. */
  function checkSavedLedger(
    store: { snapshot(): { timeEntries?: readonly unknown[] } },
    expected: { readonly engagementId: string; readonly rate: number; readonly amount: number; readonly baseline: unknown },
  ): { problems: string[]; ledger: ReturnType<typeof summarizeLedger> } {
    const ledger = summarizeLedger(store.snapshot() as never);
    const problems: string[] = [];
    if (ledger.ledgerEntryIds.join(",") !== "time-1,time-2") {
      problems.push(`expected the ledger time-1 and one new time-2, found ${ledger.ledgerEntryIds.join(",") || "none"}`);
    }
    const first = ledger.entries.find((entry) => entry.id === "time-1");
    if (first === undefined) problems.push("time-1 is missing from the ledger");
    else if (JSON.stringify(first) !== JSON.stringify(expected.baseline)) {
      problems.push(`time-1 changed from its baseline, observed ${JSON.stringify(first)}`);
    }
    const saved = ledger.entries.find((entry) => entry.id === "time-2");
    if (saved === undefined) problems.push("the new confirmed time-2 entry is missing");
    else {
      if (saved.state !== "confirmed") problems.push(`time-2 state is ${saved.state}`);
      if (saved.source !== "manual") problems.push(`time-2 source is ${saved.source}`);
      if (saved.clientId !== "client-1") problems.push(`time-2 client is ${saved.clientId}`);
      if (saved.engagementId !== expected.engagementId) problems.push(`time-2 engagement is ${saved.engagementId}`);
      if (saved.projectId !== null) problems.push(`time-2 project is ${String(saved.projectId)}`);
      if (saved.date !== "2026-12-18") problems.push(`time-2 date is ${saved.date}`);
      if (saved.minutes !== 30) problems.push(`time-2 minutes are ${saved.minutes}`);
      if (saved.kind !== "prep") problems.push(`time-2 kind is ${saved.kind}`);
      if (saved.type !== "billable") problems.push(`time-2 type is ${saved.type}`);
      if (saved.description !== "Review planning") problems.push(`time-2 description is ${JSON.stringify(saved.description)}`);
      if (saved.invoiceNumber !== "") problems.push(`time-2 invoice number is ${JSON.stringify(saved.invoiceNumber)}`);
      if (saved.roundingRule !== "quarter_hour") problems.push(`time-2 rounding rule is ${saved.roundingRule}`);
      if (saved.rate !== expected.rate) problems.push(`time-2 rate is ${String(saved.rate)}, expected ${expected.rate}`);
      if (saved.rateInherited !== true) problems.push("time-2 rate is not inherited");
      if (saved.amount !== expected.amount) problems.push(`time-2 amount is ${String(saved.amount)}, expected ${expected.amount}`);
      if (saved.hours !== 0.5) problems.push(`time-2 hours are ${saved.hours}`);
    }
    return { problems, ledger };
  }

  it("D3: at 390 px light with JavaScript disabled selects Build, Support, Build and Support before confirming the normal entry", async (t) => {
    const settings = { width: 390, theme: "light", javaScriptEnabled: false } as const;
    const recorder = new ReviewCase("W9-log-time-scriptless-selection", "W9", "selection", settings);
    const workspace = await openReviewServer();
    try {
      await seedSelection(workspace.store);
      recorder.setFixture(selectionSeedProblems(workspace.store.snapshot()));
      assert.equal(recorder.fixtureVerified, true, "the selection fixture is verified");
      const baseline = summarizeLedger(workspace.store.snapshot()).entries.find((entry) => entry.id === "time-1");
      assert.ok(baseline !== undefined, "the baseline holds the original sole time-1 entry");

      await withReviewBrowser(recorder, settings, async (page) => {
        const opened = await observeNavigation(recorder, page, NEW_ENTRY, workspace.origin);
        if (opened === null) return;
        assert.equal(opened.status, 200, "the served Log time page answers 200");
        assert.equal(opened.requestedUrl, new URL(NEW_ENTRY, workspace.origin).href);
        await keepOpening(recorder, page, settings);
        recorder.at("visible");
        assert.equal(headingOf(opened.html), "Log time", "the served heading reads Log time");
        const editor = manualEditor(page);
        assert.equal(await editor.count(), 1, "the scriptless page shows its one manual editor");
        assert.equal(await editor.isVisible(), true, "the manual editor is visible without scripts");

        recorder.at("fill");
        await fillManual(page, { clientId: "client-1" });
        const engagement = manualEditor(page).locator('[data-placement-select="engagement"]');
        assert.deepEqual(
          (await engagement.locator("option").allInnerTexts()).map((text) => text.trim()),
          ["Choose an engagement", "Build", "Support"],
          "the scriptless Engagement selector offers Build and Support under North",
        );
        for (const value of ["engagement-1", "engagement-2", "engagement-1", "engagement-2"]) {
          await engagement.selectOption(value);
          assert.equal(await engagement.inputValue(), value, `Engagement holds ${value}`);
        }
        await fillManual(page, {
          date: "2026-12-18",
          minutes: "30",
          kind: "prep",
          type: "billable",
          description: "Review planning",
        });
        assert.equal(await manualEditor(page).locator('[data-placement-select="project"]').inputValue(), "", "the project stays empty");
        assert.equal(await manualEditor(page).locator('[data-field="rate"]').inputValue(), "", "the rate override stays empty");

        const submission = await confirm(page, recorder, workspace.origin);
        if (submission === null) return;
        assert.equal(submission.requestUrl, new URL(NEW_ENTRY, workspace.origin).href, "the emitted action resolves on the bound origin");
        assert.deepEqual({ ...submission.fields }, { ...NORMAL_FIELDS, engagementId: "engagement-2" }, "the decoded fields carry action=confirm and Support");
        assert.equal(submission.status, 303, "the confirmed entry redirects with 303");
        assert.equal(submission.location, "/time", "the redirect returns to /time");
        assert.equal(submission.finalMethod, "GET", "the browser follows the redirect with GET");
        assert.equal(submission.finalStatus, 200, "the following /time answers 200");
        assert.equal(new URL(submission.finalUrl).pathname, "/time", "the browser lands on /time");
        recorder.recordVisible(headingOf(submission.finalHtml));

        recorder.at("state");
        const { problems, ledger } = checkSavedLedger(workspace.store, {
          engagementId: "engagement-2",
          rate: 80,
          amount: 40,
          baseline,
        });
        recorder.recordState(problems, ledger);
        assert.deepEqual(problems, [], "the ledger holds the unchanged time-1 and one confirmed Support time-2 at $80 and $40");
      });

      const diagnostic = finishCase(t, recorder, {
        opening: { address: new URL(NEW_ENTRY, workspace.origin).href, status: 200 },
        response: { status: 303, location: "/time" },
        navigation: { path: "/time", status: 200 },
        visible: ["Time"],
      });
      assert.equal(diagnostic.outcome, "pass");
      assert.equal(diagnostic.opening?.response?.status, 200, "the diagnostic keeps the opening GET");
      assert.equal(diagnostic.submitted?.engagementId, "engagement-2");
      assert.equal(diagnostic.submitted?.action, "confirm");
      const state = diagnostic.state.summary as ReturnType<typeof summarizeLedger> | null;
      assert.deepEqual(state?.ledgerEntryIds, ["time-1", "time-2"]);

      // The finished case fails whenever the opening evidence is missing or a
      // page exception was captured, so neither is treated as a pass.
      const withoutOpening = new ReviewCase("W9-no-opening", "W9", "selection", settings);
      withoutOpening.setFixture([]);
      withoutOpening.recordResponse(303, "/time");
      withoutOpening.recordNavigation("GET", new URL("/time", workspace.origin).href, 200);
      const missing = evaluate(withoutOpening, {
        opening: { address: new URL(NEW_ENTRY, workspace.origin).href, status: 200 },
      });
      assert.equal(missing.outcome, "application", "missing opening evidence fails the case");
      assert.match(missing.reason, /opening evidence is missing/);

      const withException = new ReviewCase("W9-page-exception-journey", "W9", "selection", settings);
      withException.setFixture([]);
      withException.recordOpening({
        requested: { method: "GET", path: NEW_ENTRY, base: workspace.origin, address: new URL(NEW_ENTRY, workspace.origin).href },
        response: { status: 200, location: "" },
        address: new URL(NEW_ENTRY, workspace.origin).href,
        viewport: { width: 390, height: 900 },
        theme: "light",
        javaScriptEnabled: false,
        exception: null,
      });
      withException.recordException(new TypeError("Cannot read properties of null"), "page", "visible");
      const failed = evaluate(withException, {
        opening: { address: new URL(NEW_ENTRY, workspace.origin).href, status: 200 },
      });
      assert.equal(failed.outcome, "application", "a captured page exception fails the case even with complete opening evidence");
    } finally {
      await workspace.close();
    }
  });

  for (const theme of ["light", "dark"] as const) {
    it(`D1: ${theme} serves /new/time-entry with a usable editor, refuses Minutes 0 and a blank description, then saves the corrected entry`, async (t) => {
      const settings = { width: 1366, theme, javaScriptEnabled: true } as const;
      const recorder = new ReviewCase(`W9-log-time-direct-${theme}`, "W9", "complete", settings);
      const workspace = await openReviewServer();
      try {
        await seedComplete(workspace.store);
        recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
        assert.equal(recorder.fixtureVerified, true, "the complete fixture is verified");
        const baseline = summarizeLedger(workspace.store.snapshot()).entries.find((entry) => entry.id === "time-1");
        assert.ok(baseline !== undefined, "the baseline holds the original sole time-1 entry");
        const refusals: ReturnType<ReviewCase["report"]>[] = [];

        await withReviewBrowser(recorder, settings, async (page) => {
          const opened = await observeNavigation(recorder, page, NEW_ENTRY, workspace.origin);
          if (opened === null) return;
          assert.equal(opened.status, 200, "the served Log time page answers 200");
          assert.equal(opened.requestedUrl, new URL(NEW_ENTRY, workspace.origin).href, "the requested address is the bound origin's /new/time-entry");
          assert.equal(opened.responseUrl, new URL(NEW_ENTRY, workspace.origin).href);
          await keepOpening(recorder, page, settings);
          await checkServedEditor(page, opened.html);

          // Minutes 0 and an empty description: only Minutes is refused first.
          recorder.at("fill");
          await fillManual(page, { ...NORMAL_FIELDS, minutes: "0", description: "" });
          const first = await confirm(page, recorder, workspace.origin);
          if (first === null) return;
          assert.equal(first.fields.action, "confirm", "the confirmed submission carries action=confirm");
          assert.equal(first.fields.minutes, "0");
          assert.equal(first.fields.description, "");
          assert.equal(first.status, 400, "Minutes 0 is refused with 400");
          const minutesAlert = alertText(first.body);
          recorder.recordVisible(minutesAlert);
          assert.ok(minutesAlert.includes(REFUSAL_MINUTES), `the refusal names Minutes, observed ${JSON.stringify(minutesAlert)}`);
          assert.equal(new URL(page.url()).pathname, NEW_ENTRY, "the refusal stays on /new/time-entry");
          assert.equal(await manualEditor(page).locator('[data-field="minutes"]').inputValue(), "0", "the refused Minutes value is retained");
          assert.equal(await manualEditor(page).locator('[data-placement-select="client"]').inputValue(), "client-1", "North is retained after the refusal");
          assert.equal(await manualEditor(page).locator('[data-placement-select="engagement"]').inputValue(), "engagement-1", "Build is retained after the refusal");
          assert.equal(
            JSON.stringify(summarizeLedger(workspace.store.snapshot()).ledgerEntryIds),
            JSON.stringify(["time-1"]),
            "a refused submission creates no entry",
          );
          const minutesVerdict = evaluate(recorder, {
            kind: "refusal",
            refusal: { status: 400, reason: REFUSAL_MINUTES },
          });
          assert.equal(minutesVerdict.outcome, "validation", "the documented Minutes refusal is validation");
          refusals.push(recorder.emit(t, minutesVerdict.outcome, minutesVerdict.reason));

          // Change only Minutes to 30: Description is now refused.
          recorder.at("fill");
          await fillManual(page, { minutes: "30" });
          const second = await confirm(page, recorder, workspace.origin);
          if (second === null) return;
          assert.equal(second.fields.minutes, "30");
          assert.equal(second.fields.description, "");
          assert.equal(second.status, 400, "the blank description is refused with 400");
          const descriptionAlert = alertText(second.body);
          recorder.recordVisible(descriptionAlert);
          assert.ok(
            descriptionAlert.includes(REFUSAL_DESCRIPTION),
            `the refusal names the confirmed description, observed ${JSON.stringify(descriptionAlert)}`,
          );
          assert.equal(await manualEditor(page).locator('[data-placement-select="client"]').inputValue(), "client-1", "North is retained");
          assert.equal(await manualEditor(page).locator('[data-placement-select="engagement"]').inputValue(), "engagement-1", "Build is retained");
          assert.equal(await manualEditor(page).locator('[data-field="minutes"]').inputValue(), "30", "Minutes 30 is retained");
          assert.equal(
            JSON.stringify(summarizeLedger(workspace.store.snapshot()).ledgerEntryIds),
            JSON.stringify(["time-1"]),
            "the second refusal creates no entry",
          );
          const descriptionVerdict = evaluate(recorder, {
            kind: "refusal",
            refusal: { status: 400, reason: REFUSAL_DESCRIPTION },
          });
          assert.equal(descriptionVerdict.outcome, "validation", "the documented Description refusal is validation");
          refusals.push(recorder.emit(t, descriptionVerdict.outcome, descriptionVerdict.reason));

          // Change only Description to Review planning: the entry is saved.
          recorder.at("fill");
          await fillManual(page, { description: "Review planning" });
          const saved = await confirm(page, recorder, workspace.origin);
          if (saved === null) return;
          assert.deepEqual({ ...saved.fields }, { ...NORMAL_FIELDS }, "the decoded POST carries every normal field and action=confirm");
          assert.equal(saved.status, 303, "the corrected entry redirects with 303");
          assert.equal(saved.location, "/time", "the redirect returns to /time");
          assert.equal(saved.finalMethod, "GET", "the browser follows with GET");
          assert.equal(saved.finalStatus, 200, "the following /time answers 200");
          assert.equal(new URL(saved.finalUrl).pathname, "/time", "the browser lands on /time");
          recorder.recordVisible(headingOf(saved.finalHtml));

          recorder.at("state");
          const { problems, ledger } = checkSavedLedger(workspace.store, {
            engagementId: "engagement-1",
            rate: 100,
            amount: 50,
            baseline,
          });
          recorder.recordState(problems, ledger);
          assert.deepEqual(problems, [], "the ledger holds the unchanged time-1 and one confirmed Build time-2 at $100 and $50");
        });

        const diagnostic = finishCase(t, recorder, {
          opening: { address: new URL(NEW_ENTRY, workspace.origin).href, status: 200 },
          response: { status: 303, location: "/time" },
          navigation: { path: "/time", status: 200 },
          visible: ["Time"],
        });
        assert.equal(diagnostic.outcome, "pass");
        assert.equal(diagnostic.opening?.response?.status, 200, "the opening GET survives the journey");
        assert.equal(diagnostic.opening?.address, new URL(NEW_ENTRY, workspace.origin).href);
        assert.deepEqual(diagnostic.opening?.viewport, { width: 1366, height: 900 });
        assert.equal(diagnostic.opening?.theme, theme);
        assert.equal(diagnostic.opening?.javaScriptEnabled, true);
        assert.equal(diagnostic.exception, null, "the journey raised no exception");
        assert.equal(refusals.length, 2, "both refusals emitted their own diagnostics");
        assert.equal(refusals[0]?.outcome, "validation");
        assert.equal(refusals[1]?.outcome, "validation");
        assert.notEqual(refusals[0], refusals[1], "the two refusals stay separate records");
        assert.deepEqual(refusals[0]?.submitted, { ...NORMAL_FIELDS, minutes: "0", description: "" });
        assert.deepEqual(refusals[1]?.submitted, { ...NORMAL_FIELDS, description: "" });
      } finally {
        await workspace.close();
      }
    });

    it(`D2: ${theme} follows Log time from /time, refuses an empty Engagement twice and saves the Build entry`, async (t) => {
      const settings = { width: 390, theme, javaScriptEnabled: true } as const;
      const recorder = new ReviewCase(`W9-log-time-ledger-${theme}`, "W9", "complete", settings);
      const workspace = await openReviewServer();
      try {
        await seedComplete(workspace.store);
        recorder.setFixture(completeSeedProblems(workspace.store.snapshot()));
        const baseline = summarizeLedger(workspace.store.snapshot()).entries.find((entry) => entry.id === "time-1");
        assert.ok(baseline !== undefined, "the baseline holds the original sole time-1 entry");
        let ledgerStatus = 0;
        const validations: ReturnType<ReviewCase["report"]>[] = [];

        await withReviewBrowser(recorder, settings, async (page) => {
          const ledgerPage = await observeNavigation(recorder, page, "/time", workspace.origin);
          if (ledgerPage === null) return;
          ledgerStatus = ledgerPage.status;
          assert.equal(ledgerPage.status, 200, "the Time ledger answers 200");
          recorder.at("link");
          const link = page.locator("[data-ledger-log-time]");
          assert.equal(await link.count(), 1, "the Time ledger offers one Log time link");
          assert.equal(await link.getAttribute("href"), NEW_ENTRY, "the Log time link emits /new/time-entry");
          const opened = await observeNavigation(recorder, page, NEW_ENTRY, workspace.origin, link.first());
          if (opened === null) return;
          assert.equal(opened.status, 200, "the followed editor answers 200");
          assert.equal(opened.responseUrl, new URL(NEW_ENTRY, workspace.origin).href, "the editor GET is answered at the bound origin's /new/time-entry");
          await keepOpening(recorder, page, settings);
          await checkServedEditor(page, opened.html);

          recorder.at("fill");
          await fillManual(page, { ...NORMAL_FIELDS, engagementId: "" });
          const refused = await confirm(page, recorder, workspace.origin);
          if (refused === null) return;
          assert.deepEqual({ ...refused.fields }, { ...NORMAL_FIELDS, engagementId: "" }, "the decoded body keeps the empty engagement");
          assert.equal(refused.status, 400, "the empty Engagement is refused with 400");
          const refusalAlert = alertText(refused.body);
          recorder.recordVisible(refusalAlert);
          assert.ok(refusalAlert.includes(REFUSAL_ENGAGEMENT), `the refusal names the engagement, observed ${JSON.stringify(refusalAlert)}`);
          assert.equal(await manualEditor(page).locator('[data-placement-select="engagement"]').inputValue(), "", "the empty Engagement is retained");
          assert.equal(await manualEditor(page).locator('[data-placement-select="client"]').inputValue(), "client-1", "North is retained");
          assert.equal(await manualEditor(page).locator('[data-field="minutes"]').inputValue(), "30", "Minutes 30 is retained");
          assert.equal(
            JSON.stringify(summarizeLedger(workspace.store.snapshot()).ledgerEntryIds),
            JSON.stringify(["time-1"]),
            "the refusal leaves just time-1",
          );
          const refusalVerdict = evaluate(recorder, {
            kind: "refusal",
            refusal: { status: 400, reason: REFUSAL_ENGAGEMENT },
          });
          assert.equal(refusalVerdict.outcome, "validation", "the documented Engagement refusal is validation");
          validations.push(recorder.emit(t, refusalVerdict.outcome, refusalVerdict.reason));

          // Retry unchanged: the same refusal and the same submitted fields.
          recorder.at("submit");
          const retried = await confirm(page, recorder, workspace.origin);
          if (retried === null) return;
          assert.deepEqual({ ...retried.fields }, { ...refused.fields }, "the unchanged retry submits the same fields");
          assert.equal(retried.status, 400, "the unchanged retry is refused with 400 again");
          const retryAlert = alertText(retried.body);
          recorder.recordVisible(retryAlert);
          assert.equal(retryAlert, refusalAlert, "the unchanged retry shows the same refusal reason");
          assert.equal(
            JSON.stringify(summarizeLedger(workspace.store.snapshot()).ledgerEntryIds),
            JSON.stringify(["time-1"]),
            "neither refusal creates an entry",
          );
          const retryVerdict = evaluate(recorder, {
            kind: "refusal",
            refusal: { status: 400, reason: REFUSAL_ENGAGEMENT },
          });
          assert.equal(retryVerdict.outcome, "validation");
          const retryDiagnostic = recorder.emit(t, retryVerdict.outcome, retryVerdict.reason);
          validations.push(retryDiagnostic);
          assert.deepEqual(retryDiagnostic.submitted, validations[0]?.submitted, "both validation diagnostics carry the same submitted fields");

          // Choose Build and confirm: the entry is saved.
          recorder.at("fill");
          await fillManual(page, { engagementId: "engagement-1" });
          const saved = await confirm(page, recorder, workspace.origin);
          if (saved === null) return;
          assert.deepEqual({ ...saved.fields }, { ...NORMAL_FIELDS }, "the saved entry posts every normal field and action=confirm");
          assert.equal(saved.status, 303, "the confirmed entry redirects with 303");
          assert.equal(saved.location, "/time", "the redirect returns to /time");
          assert.equal(saved.finalMethod, "GET");
          assert.equal(saved.finalStatus, 200);
          assert.equal(new URL(saved.finalUrl).pathname, "/time", "the browser lands on /time");
          recorder.recordVisible(headingOf(saved.finalHtml));

          recorder.at("state");
          const { problems, ledger } = checkSavedLedger(workspace.store, {
            engagementId: "engagement-1",
            rate: 100,
            amount: 50,
            baseline,
          });
          recorder.recordState(problems, ledger);
          assert.deepEqual(problems, [], "the ledger holds the unchanged time-1 and one confirmed Build time-2");
        });

        assert.equal(ledgerStatus, 200, "the ledger GET answered before the editor GET");
        const diagnostic = finishCase(t, recorder, {
          opening: { address: new URL(NEW_ENTRY, workspace.origin).href, status: 200 },
          response: { status: 303, location: "/time" },
          navigation: { path: "/time", status: 200 },
          visible: ["Time"],
        });
        assert.equal(diagnostic.outcome, "pass");
        assert.equal(diagnostic.opening?.response?.status, 200, "the opening keeps the editor GET apart from the ledger GET");
        assert.deepEqual(diagnostic.opening?.viewport, { width: 390, height: 900 });
        assert.equal(diagnostic.opening?.theme, theme);
        assert.equal(validations.length, 2, "the first refusal diagnostic was kept");
        assert.equal(validations[0]?.outcome, "validation");
        assert.deepEqual(validations[0]?.submitted, { ...NORMAL_FIELDS, engagementId: "" });
      } finally {
        await workspace.close();
      }
    });
  }
});
