/**
 * The task, work-item and meeting record forms use the structured diagnostic of
 * a refusal to choose the control it names. A record-field refusal belongs to
 * its exact field identity, an unknown project selection to the visible
 * project select, and identity or parent conflicts stay summary-only. Wording
 * is never searched for a field.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FormError,
  recordFormFieldErrors,
  renderFormError,
} from "../src/html.ts";
import {
  MissingRecordError,
  TASK_STATUSES,
  ValidationError,
} from "../src/model.ts";
import { readForm } from "./form-page.ts";

describe("work forms: structured diagnostics", () => {
  const fields = [
    { name: "title", label: "Title", required: true },
    { name: "status", label: "Status", type: "select" as const },
    { name: "projectId", label: "Project", type: "select" as const, optional: true },
  ];

  it("associates a record-field refusal by its exact field identity", () => {
    const required = new ValidationError("task.title must be nonblank", {
      kind: "record_field",
      family: "task",
      field: "title",
      reason: "required",
    });
    assert.deepEqual(recordFormFieldErrors(required, "task", { title: "" }, fields), [
      { field: "title", message: "task.title must be nonblank", value: "" },
    ]);
    assert.deepEqual(recordFormFieldErrors(required, "work item", { title: "" }, fields), []);
    const missing = new MissingRecordError('No project with id "project-99"', undefined, {
      kind: "missing_record",
      family: "project",
      id: "project-99",
    });
    assert.deepEqual(
      recordFormFieldErrors(missing, "task", { projectId: "project-99" }, fields, "project-99"),
      [{ field: "projectId", message: 'No project with id "project-99"', value: "project-99" }],
    );
    assert.deepEqual(recordFormFieldErrors(missing, "task", { projectId: "project-2" }, fields, "project-2"), []);
    assert.deepEqual(recordFormFieldErrors(missing, "task", { projectId: "" }, fields, ""), []);
    assert.deepEqual(recordFormFieldErrors(missing, "task", { projectId: "project-99" }, fields, undefined), []);
    const other = new MissingRecordError('No engagement with id "project-99"', undefined, {
      kind: "missing_record",
      family: "engagement",
      id: "project-99",
    });
    assert.deepEqual(recordFormFieldErrors(other, "task", { projectId: "project-99" }, fields, "project-99"), []);
    const conflict = new ValidationError('projectId "p" does not belong to engagementId "e"', {
      kind: "placement",
      reason: "conflicting_parents",
      selector: "projectId",
    });
    assert.deepEqual(recordFormFieldErrors(conflict, "task", { projectId: "p" }, fields, "p"), []);
    assert.deepEqual(
      recordFormFieldErrors(
        missing,
        "task",
        { projectId: "project-99" },
        [{ name: "projectId", label: "Project", hidden: true, value: "project-1" }],
        "project-99",
      ),
      [],
    );
    assert.deepEqual(recordFormFieldErrors(new ValidationError("unrelated"), "task", { projectId: "p" }, fields, "p"), []);
  });

  it("renders matching and mismatched choice vocabularies, explicit text and an independent error", () => {
    const selectFields = [
      {
        name: "status",
        label: "Status",
        type: "select" as const,
        options: TASK_STATUSES.map((status) => ({ value: status, label: status })),
      },
      { name: "title", label: "Title", required: true },
    ];
    const render = (error: FormError) => readForm(renderFormError(error.withPresentation({ submitLabel: "Save task" })));
    const matching = render(
      new FormError(
        "Please revise.",
        { status: "paused" },
        [{ field: "status", message: "Please revise." }],
        selectFields,
        "/tasks/task-1/edit",
        { kind: "record_field", family: "task", field: "status", reason: "invalid_choice", allowed: [...TASK_STATUSES] },
      ),
    );
    assert.deepEqual(matching.alertItems, ["Choose a valid status"]);
    assert.deepEqual(matching.control("status")?.messages, ["Choose a valid status"]);

    const mismatched = render(
      new FormError(
        "Please revise.",
        { status: "paused" },
        [{ field: "status", message: "Please revise." }],
        selectFields,
        "/tasks/task-1/edit",
        { kind: "record_field", family: "task", field: "status", reason: "invalid_choice", allowed: ["open", "done"] },
      ),
    );
    assert.deepEqual(mismatched.alertItems, ["Please revise."]);
    assert.doesNotMatch(mismatched.alertItems.join(" "), /Choose a valid/);

    const explicit = render(
      new FormError(
        "raw",
        { status: "paused" },
        [{ field: "status", message: "raw", display: "Shown as given" }],
        selectFields,
        "/tasks/task-1/edit",
        { kind: "record_field", family: "task", field: "status", reason: "required" },
      ),
    );
    assert.deepEqual(explicit.control("status")?.messages, ["Shown as given"]);

    const independent = render(
      new FormError(
        "Title is required",
        { title: "" },
        [{ field: "title", message: "task.title must be nonblank" }],
        selectFields,
        "/tasks/task-1/edit",
        { kind: "record_field", family: "task", field: "status", reason: "required" },
      ),
    );
    assert.deepEqual(independent.control("title")?.messages, ["Title is required"]);
  });
});
