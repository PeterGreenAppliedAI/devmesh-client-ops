/**
 * Presentation labels for meetings: two helpers that qualify otherwise
 * identical meetings with the stable meeting number a visitor needs to tell
 * them apart before opening or editing one.
 *
 * `meetingLabels` is the dated list label: it treats two meetings as identical
 * only when their stored title and stored date both match, and appends the
 * parent (`Project #M` or `Engagement #M`) the list row would otherwise omit.
 * `meetingHeadings` is the compact page heading: it compares the exact stored
 * title across the whole visible workspace, ignoring the date, because Home's
 * activity timestamp is not a calendar date and a direct detail GET has no list
 * to compare against.
 *
 * The helper stores nothing and mutates nothing: it reads the caller's already
 * visible meetings in their existing order plus the request's snapshot, and
 * returns plain text for each supplied meeting id. A singleton keeps its title
 * unchanged; a colliding meeting reads `Title (Meeting #N) · Parent (Kind #M)`,
 * where the parent is the meeting's own project, or its engagement when the
 * meeting has no project. Escaping, ordering and visibility belong to the
 * callers; this module only words the label.
 */
import type { Meeting, Snapshot } from "./store.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";

/**
 * The compact page heading of every meeting in one visible workspace
 * collection, keyed by its stored id, in the order the caller supplied. Two
 * meetings collide when their exact, case-sensitive stored titles match,
 * whatever their dates: a singleton maps to its own stored title and a
 * colliding meeting to `Title (Meeting #N)`. The result is plain text, with no
 * parent context and no markup, so the callers' existing escaping boundaries
 * carry it into a link or a heading. Visibility belongs to the caller: pass the
 * collection the page actually shows.
 */
export function meetingHeadings(meetings: readonly Meeting[]): ReadonlyMap<string, string> {
  const collisions = collisionIds(meetings.map(({ id, title }) => ({ id, name: title })));
  const headings = new Map<string, string>();
  for (const meeting of meetings) {
    headings.set(
      meeting.id,
      collisions.has(meeting.id) ? numberedLabel("Meeting", meeting.id, meeting.title) : meeting.title,
    );
  }
  return headings;
}

/**
 * The display label of every meeting in one displayed collection, keyed by its
 * stored id, in the order the caller supplied. Collisions are decided on the
 * collection the caller hands in — the visible list or the client's visible
 * history — so a hidden namesake never qualifies a visible meeting. The parent
 * lookup uses request-local maps built from the same snapshot.
 */
export function meetingLabels(meetings: readonly Meeting[], snapshot: Snapshot): ReadonlyMap<string, string> {
  const collisions = collisionIds(meetings.map(({ id, title, date }) => ({ id, name: title, date })));
  const engagements = new Map<string, string>();
  for (const engagement of snapshot.engagements) engagements.set(engagement.id, engagement.name);
  const projects = new Map<string, string>();
  for (const project of snapshot.projects) projects.set(project.id, project.name);
  const labels = new Map<string, string>();
  for (const meeting of meetings) {
    if (!collisions.has(meeting.id)) {
      labels.set(meeting.id, meeting.title);
      continue;
    }
    const meetingLabel = numberedLabel("Meeting", meeting.id, meeting.title);
    const projectName = meeting.projectId === undefined ? undefined : projects.get(meeting.projectId);
    const parent =
      projectName === undefined
        ? numberedLabel("Engagement", meeting.engagementId, engagements.get(meeting.engagementId) ?? "")
        : numberedLabel("Project", meeting.projectId!, projectName);
    labels.set(meeting.id, `${meetingLabel} · ${parent}`);
  }
  return labels;
}
