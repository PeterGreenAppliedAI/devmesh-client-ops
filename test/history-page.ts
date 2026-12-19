/**
 * Reading a page's remembered history controls the way a person does: the
 * switch's visible wording, its checked state and the fields one activation
 * submits, then each revealed period's summary, open state, count, row ids and
 * closing dates. Every value comes through a `data-history-*` hook or a
 * semantic `time[datetime]`, never from a class name or a page position.
 */
import assert from "node:assert/strict";
import { attrOf, Page, readDisclosure, visibleText, type PageElement } from "./page-reader.ts";
export type { CollectionRow } from "./collection-page.ts";
import { CollectionPage, CollectionRow } from "./collection-page.ts";

/** One history switch as a person meets it and as one activation submits it. */
export interface HistorySwitchReading {
  readonly element: PageElement;
  readonly button: PageElement;
  /** The visible wording, whitespace collapsed, such as `Show closed 5`. */
  readonly label: string;
  /** The switch's `aria-checked` state as a boolean. */
  readonly enabled: boolean;
  readonly count: string;
  readonly formAction: string;
  readonly formMethod: string;
  /** The hidden fields the form submits, by name. */
  readonly fields: Readonly<Record<string, string>>;
}

/** One revealed period disclosure inside a collection's history panel. */
export interface HistoryPeriodReading<T = CollectionRow> {
  readonly element: PageElement;
  readonly period: string;
  readonly kind: string;
  readonly count: string;
  readonly summary: string;
  readonly open: boolean;
  readonly rows: readonly T[];
}

/**
 * The one switch of that kind on the page, with its state and submitted fields.
 * A missing or duplicated switch fails here rather than reading a lookalike.
 */
export function readHistorySwitch(page: Page, kind: string, view?: string): HistorySwitchReading {
  const candidates = page
    .withAttr("data-history-switch")
    .filter((one) => attrOf(one, "data-history-switch") === kind);
  // A composed Tasks document draws one switch form per view inside its own
  // `data-history-switch-view` marker, so a caller reading one panel names its
  // view; a standalone page carries one unwrapped form and falls back to it.
  const scoped =
    view === undefined
      ? candidates
      : candidates.filter((one) =>
          one.ancestors.some((ancestor) => attrOf(ancestor, "data-history-switch-view") === view),
        );
  const found = scoped.length > 0 ? scoped : candidates;
  assert.equal(found.length, 1, `exactly one ${kind} switch is drawn for ${view ?? "the page"}`);
  const form = found[0]!;
  const button = page.descendants(form).find((one) => attrOf(one, "role") === "switch");
  assert.ok(button !== undefined, `the ${kind} switch exposes the switch role`);
  const fields: Record<string, string> = {};
  for (const input of page.descendants(form)) {
    const name = attrOf(input, "name");
    if (name !== "") fields[name] = attrOf(input, "value");
  }
  return {
    element: form,
    button,
    label: visibleText(button).replace(/\s+/g, " ").trim(),
    enabled: attrOf(button, "aria-checked") === "true",
    count: attrOf(form, "data-history-count"),
    formAction: attrOf(form, "action"),
    formMethod: attrOf(form, "method").toLowerCase(),
    fields,
  };
}

/**
 * One switch of that kind inside a named page boundary, such as one family's
 * group on a project or engagement page where several switches of the same
 * kind may be drawn. The boundary is the element the caller's own reader found
 * for that scope, and a missing or duplicated switch inside it fails here
 * rather than borrowing another scope's switch.
 */
export function readScopedHistorySwitch(
  page: Page,
  boundary: PageElement | undefined,
  kind: string,
): HistorySwitchReading {
  assert.ok(boundary !== undefined, `the ${kind} switch's scope is drawn`);
  const candidates = page
    .within(boundary, "data-history-switch")
    .filter((one) => attrOf(one, "data-history-switch") === kind);
  // The boundary itself may be the form when a caller hands the switch's own
  // wrapper, so a form carrying the marker counts as its own candidate.
  if (attrOf(boundary, "data-history-switch") === kind) candidates.unshift(boundary);
  assert.equal(candidates.length, 1, `exactly one ${kind} switch is drawn in this scope`);
  const form = candidates[0]!;
  const button = page.descendants(form).find((one) => attrOf(one, "role") === "switch");
  assert.ok(button !== undefined, `the ${kind} switch exposes the switch role`);
  const fields: Record<string, string> = {};
  for (const input of page.descendants(form)) {
    const name = attrOf(input, "name");
    if (name !== "") fields[name] = attrOf(input, "value");
  }
  return {
    element: form,
    button,
    label: visibleText(button).replace(/\s+/g, " ").trim(),
    enabled: attrOf(button, "aria-checked") === "true",
    count: attrOf(form, "data-history-count"),
    formAction: attrOf(form, "action"),
    formMethod: attrOf(form, "method").toLowerCase(),
    fields,
  };
}

/**
 * Every period disclosure under one page boundary, each read with a caller's own
 * row mapper. The boundary is the page element a collection or a board panel
 * owns, and the mapper turns one revealed row element into the caller's reading
 * of that record, so a collection, a board or any other caller shares this one
 * period reader.
 */
export function readHistoryPeriodsIn<T>(
  page: Page,
  boundary: PageElement | undefined,
  row: (element: PageElement) => T,
): readonly HistoryPeriodReading<T>[] {
  const root = boundary ?? page.elements[0];
  return page.within(root, "data-history-period").map((element) => {
    const reading = readDisclosure(page, element);
    return {
      element,
      period: attrOf(element, "data-history-period"),
      kind: attrOf(element, "data-history-kind"),
      count: attrOf(element, "data-history-count"),
      summary: reading?.summary ?? "",
      open: reading?.open ?? false,
      rows: (reading?.rows ?? []).map(row),
    };
  });
}

/** Every period disclosure the collection draws, in document order. */
export function readHistoryPeriods(collection: CollectionPage): readonly HistoryPeriodReading[] {
  const page = collection.page;
  const main = page.elements.find((element) => element.tag === "main") ?? page.elements[0];
  return readHistoryPeriodsIn(page, main, (element) => new CollectionRow(page, element));
}

/** One period by its key, such as `this-week`, `2026-11` or `earlier`. */
export function periodOf(
  collection: CollectionPage,
  period: string,
): HistoryPeriodReading | undefined {
  const found = readHistoryPeriods(collection).filter((one) => one.period === period);
  return found.length === 1 ? found[0] : undefined;
}

/** The closing-date line a revealed row states, or "" when it states none. */
export function closingDateOf(row: CollectionRow): {
  readonly text: string;
  readonly day: string;
} {
  const time = row.page.within(row.element, "data-history-date")[0];
  if (time === undefined) return { text: "", day: "" };
  // The date line is the innermost ancestor of its own `time` that carries no
  // record, so the wording beside the semantic day is read whole: `Closed on`
  // or `Finished on` together with the readable date.
  const carrier = [...time.ancestors].reverse().find((one) => attrOf(one, "data-record-id") === "");
  const line = carrier ?? time;
  return {
    text: visibleText(line).replace(/\s+/g, " ").trim(),
    day: attrOf(time, "datetime"),
  };
}
