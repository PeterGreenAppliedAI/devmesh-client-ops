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
import { readForm, type FormPage } from "./form-page.ts";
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
  summarizeEngagement,
  summarizeInvoicePreview,
  summarizeTimer,
  withReviewBrowser,
  openReviewServer,
  openReviewWorkspace,
  REVIEW_IDS,
  REVIEW_INSTANT,
  reviewNow,
  seedClientOnly,
  seedComplete,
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
