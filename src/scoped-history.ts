/**
 * Reusable scoped-list assembly for one hierarchy scope's Tasks or Work items:
 * the remembered preference switch, the active rows in their stored order and
 * the expandable finished history revealed by the switch.
 *
 * The caller hands the complete eligible record selection it already owns —
 * archive eligibility, scope and ordering stay with the caller — together with
 * one reference day, the decoded preferences, the canonical destination the
 * switch returns to and the accessible scope text. The helper partitions that
 * selection, counts the finished side before any preference is applied and
 * renders the shared history controls, adapting each populated list through the
 * existing row renderers. It reads no store, no clock and no snapshot, and
 * `src/work-pages.ts` stays independent of it, so the row renderers never
 * depend on this module.
 */
import type { HistoryPreferences, HistoryPreferenceKind } from "./history-preferences.ts";
import { historySections, historySwitch } from "./history-controls.ts";
import { groupFinished, type FinishedGroup } from "./finished-history.ts";
import type { Task, WorkItem } from "./store.ts";
import { itemEntries, taskEntries, workList, type WorkEntry } from "./work-pages.ts";

/** The finished-record fields the grouping module reads on either family. */
interface Groupable {
  readonly id: string;
  readonly finishedOn?: string;
}

type ScopedRecord = Task | WorkItem;

/** One family's complete eligible records for the scope being drawn. */
export type ScopedHistoryInput =
  | ({
      readonly family: "task";
      readonly records: readonly Task[];
    } & ScopedHistorySettings)
  | ({
      readonly family: "work-item";
      readonly records: readonly WorkItem[];
    } & ScopedHistorySettings);

/** The settings both families share: day, preferences, destination and row options. */
export interface ScopedHistorySettings {
  /** The scope's one reference calendar day, from the page's single clock read. */
  readonly today: string;
  /** The browser's remembered visibility choices, both off when absent. */
  readonly preferences: HistoryPreferences;
  /** The canonical destination the switch returns to after storing the choice. */
  readonly returnTo: string;
  /** Plain-text accessible scope naming where the switch applies, when needed. */
  readonly scope?: string;
  /** The project task presentation: date and urgency in one deadline wrapper. */
  readonly projectTasks?: boolean;
  /** The client page's named Edit control, built from the record's escaped title. */
  readonly editName?: boolean;
  /**
   * An optional presentation of the ordered open entries, when the scope
   * groups them by category instead of one flat list. A caller that supplies
   * one owns the active markup; the finished partition, count, preference
   * check, grouping and revealed history stay here. The callback is called
   * only when the family has at least one open record.
   */
  readonly renderActive?: (open: readonly WorkEntry[]) => string;
}

/** The three separate pieces a caller places beside its own heading and layout. */
export interface ScopedHistory {
  /** The counted preference switch, rendered unconditionally for a present family. */
  readonly switch: string;
  /** The active rows in stored order, or "" when the family has no active record. */
  readonly active: string;
  /** The enabled history markup, or "" while the choice is off or nothing is finished. */
  readonly history: string;
  /** How many finished records the switch counts, before any visibility filter. */
  readonly count: number;
}

/**
 * Assemble one scope's list from its complete eligible records. Tasks are
 * active unless `status === "done"`; work items are active unless
 * `state === "closed"`. Active rows keep the supplied order, the finished
 * partition is counted before the preference is applied, and history groups are
 * computed only when the remembered choice is on. Each populated list is
 * adapted through `taskEntries` or `itemEntries` and rendered by `workList` —
 * or by the caller's optional `renderActive` for a grouped presentation — and
 * an empty active list renders nothing rather than an empty row container.
 */
export function scopedHistory(input: ScopedHistoryInput): ScopedHistory {
  const kind: HistoryPreferenceKind = input.family === "task" ? "done" : "closed";
  const base = input.family === "task" ? "/tasks" : "/items";
  const enabled = kind === "done" ? input.preferences.showDone : input.preferences.showClosed;
  const rowOptions = {
    today: input.today,
    clientRow: true,
    ...(input.projectTasks === true ? { projectTasks: true } : {}),
    ...(input.editName === true ? { editName: true } : {}),
  } as const;
  const entriesOf = (records: readonly ScopedRecord[]): readonly WorkEntry[] =>
    input.family === "task"
      ? taskEntries(records as readonly Task[])
      : itemEntries(records as readonly WorkItem[]);
  const finished: readonly ScopedRecord[] =
    input.family === "task"
      ? input.records.filter((task) => task.status === "done")
      : input.records.filter((item) => item.state === "closed");
  const open: readonly ScopedRecord[] =
    input.family === "task"
      ? input.records.filter((task) => task.status !== "done")
      : input.records.filter((item) => item.state !== "closed");
  const toggle = historySwitch({
    kind,
    enabled,
    count: finished.length,
    returnTo: input.returnTo,
    ...(input.scope === undefined || input.scope === "" ? {} : { scope: input.scope }),
  });
  const activeEntries = entriesOf(open);
  const active =
    activeEntries.length === 0
      ? ""
      : input.renderActive === undefined
        ? workList(base, activeEntries, rowOptions)
        : input.renderActive(activeEntries);
  let history = "";
  if (enabled && finished.length > 0) {
    const groups: readonly FinishedGroup<ScopedRecord>[] = groupFinished(
      finished as readonly (ScopedRecord & Groupable)[],
      input.today,
    );
    history = historySections<ScopedRecord>({
      kind,
      today: input.today,
      groups,
      row: (group) =>
        workList(base, entriesOf(group.rows), { ...rowOptions, finished: kind }),
    });
  }
  return { switch: toggle, active, history, count: finished.length };
}
