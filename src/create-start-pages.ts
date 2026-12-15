/**
 * The workspace Add destinations: one fixed, GET-only chooser per work family
 * (`/new/task`, `/new/work-item`, `/new/meeting`), plus the shared
 * `createStartHref` helper every offered link is built from.
 *
 * A chooser is a read-only first step. It reads one snapshot, keeps the
 * existing `isEffectivelyArchived` policy, and offers one direct link per
 * eligible engagement to that engagement's own creation form. The form the
 * link names performs the only write, so nothing here creates a record, guesses
 * a parent or renders a form of its own.
 *
 * Choices are in stored client order, then stored engagement order. A supplied
 * nonempty `client` query value restricts every choice and prerequisite to that
 * one client; an unknown or effectively archived client is a missing record.
 * An empty or absent value means every active client, exactly as the other
 * fixed workspace GETs read their query.
 */
import { isEffectivelyArchived } from "./archive.ts";
import { escapeHtml, renderPage, secondaryLink, type Page } from "./html.ts";
import { icon } from "./ui-icons.ts";
import { layoutContextFor } from "./layout.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import { MissingRecordError, type Client, type Engagement, type Snapshot } from "./store.ts";
import { link, titleLink } from "./work-pages.ts";

/** The three work families a workspace Add destination starts. */
export type CreateStartFamily = "task" | "work-item" | "meeting";

/** One family's page title and the collection its creation form lives under. */
interface FamilySpec {
  readonly title: string;
  readonly collection: "tasks" | "items" | "meetings";
}

/** The fixed family table; the singular URL slug is the helper's own value. */
const FAMILIES: Readonly<Record<CreateStartFamily, FamilySpec>> = Object.freeze({
  task: { title: "Add task", collection: "tasks" },
  "work-item": { title: "Add work item", collection: "items" },
  meeting: { title: "Add meeting", collection: "meetings" },
});

/**
 * An authoritative parent a caller already holds. The tag names which kind of
 * record the id identifies, so a caller cannot pass an ambiguous bare id and
 * silently get another record's form.
 */
export type CreateStartScope =
  | { readonly kind: "project"; readonly id: string }
  | { readonly kind: "engagement"; readonly id: string }
  | { readonly kind: "client"; readonly id: string };

/** The sentence shown when eligible clients exist but none has an engagement. */
export const NO_ENGAGEMENT_SENTENCE = "Add an engagement before adding work.";

/** The sentence shown when no active client exists at all. */
export const NO_CLIENT_SENTENCE = "Add a client and an engagement before adding work.";

/** The heading above the offered engagement choices. */
export const CHOOSE_ENGAGEMENT = "Choose an engagement";

/** The label of the one client prerequisite action. */
export const ADD_CLIENT_LABEL = "Add client";

/**
 * The exact scoped creation-form URL for one family and an optional
 * authoritative parent. Each raw id is encoded once, as one URL segment (or one
 * query value for a client), so a space, slash, ampersand or literal percent
 * sign in a stored id names the same record the caller meant. Without a scope
 * the caller reaches the family's own chooser.
 */
export function createStartHref(
  family: CreateStartFamily,
  scope?: CreateStartScope,
): string {
  const { collection } = FAMILIES[family];
  if (scope === undefined) return `/new/${family}`;
  const id = encodeURIComponent(scope.id);
  if (scope.kind === "project") return `/projects/${id}/${collection}/new`;
  if (scope.kind === "engagement") return `/engagements/${id}/${collection}/new`;
  return `/new/${family}?client=${id}`;
}

/** One client's eligible engagements, both already filtered by archival. */
interface ClientChoices {
  readonly client: Client;
  readonly engagements: readonly Engagement[];
}

/**
 * The whole active workspace, prepared once before the requested client filter
 * narrows it: every effectively active client in stored order with its
 * effectively active engagements, plus the client and engagement ids whose
 * stored names collide inside their own family. Collisions are detected over
 * the full eligible workspace, so a filter keeps the numbers a name earns.
 */
interface PreparedChooser {
  readonly groups: readonly ClientChoices[];
  readonly clientCollisions: ReadonlySet<string>;
  readonly engagementCollisions: ReadonlySet<string>;
}

/**
 * Group every active engagement of the eligible clients by its client id in one
 * pass over the stored engagements, keeping stored order both between clients
 * and inside one client's group, and mark the ids whose names collide.
 */
function choicesFor(snapshot: Snapshot): PreparedChooser {
  const clients = snapshot.clients.filter((client) => !isEffectivelyArchived(snapshot, client));
  const eligible = new Set(clients.map((client) => client.id));
  const grouped = new Map<string, Engagement[]>();
  for (const engagement of snapshot.engagements) {
    if (!eligible.has(engagement.clientId)) continue;
    if (isEffectivelyArchived(snapshot, engagement)) continue;
    const group = grouped.get(engagement.clientId);
    if (group === undefined) grouped.set(engagement.clientId, [engagement]);
    else group.push(engagement);
  }
  const groups = clients.map((client) => ({
    client,
    engagements: grouped.get(client.id) ?? [],
  }));
  return {
    groups,
    clientCollisions: collisionIds(clients),
    engagementCollisions: collisionIds(groups.flatMap((group) => group.engagements)),
  };
}

/**
 * The prepared groups narrowed to one requested client when the query names a
 * nonempty id. A requested id that names no active client is a missing record,
 * answered as 404 by the shell.
 */
function eligibleClients(
  prepared: PreparedChooser,
  requestedId: string,
): readonly ClientChoices[] {
  if (requestedId === "") return prepared.groups;
  const matched = prepared.groups.find((group) => group.client.id === requestedId);
  if (matched === undefined) {
    throw new MissingRecordError(`client: ${JSON.stringify(requestedId)} is not an active client`);
  }
  return [matched];
}

/**
 * The label of one choice: both names, so the anchor reads on its own. A pair
 * of coinciding names, or a name that repeats inside its own family anywhere in
 * the eligible workspace, numbers both members with their own stable suffix;
 * every other pair keeps the plain `Client name — Engagement name`.
 */
function choiceLabel(client: Client, engagement: Engagement, prepared: PreparedChooser): string {
  const numbered =
    client.name === engagement.name ||
    prepared.clientCollisions.has(client.id) ||
    prepared.engagementCollisions.has(engagement.id);
  if (!numbered) return `${client.name} — ${engagement.name}`;
  return `${numberedLabel("Client", client.id, client.name)} — ${numberedLabel("Engagement", engagement.id, engagement.name)}`;
}

/** The chooser's page body for one family, snapshot and decoded client filter. */
function chooserBody(
  family: CreateStartFamily,
  snapshot: Snapshot,
  requestedId: string,
): string {
  const prepared = choicesFor(snapshot);
  const choices = eligibleClients(prepared, requestedId);
  if (choices.length === 0) {
    // The prerequisite paragraph is marked once, so a test reader can tell this
    // next-step link from the shell's own navigation.
    return [
      `<p class="chooser-prerequisite" data-chooser-prerequisite>${escapeHtml(NO_CLIENT_SENTENCE)}</p>`,
      `<p class="chooser-prerequisite" data-chooser-prerequisite>${titleLink("/clients/new", ADD_CLIENT_LABEL)}</p>`,
    ].join("\n");
  }
  const rows = choices.flatMap((entry) =>
    entry.engagements.map(
      (engagement) =>
        `<li class="row chooser-choice" data-chooser-choice>${secondaryLink(
          createStartHref(family, { kind: "engagement", id: engagement.id }),
          choiceLabel(entry.client, engagement, prepared),
          true,
        )}</li>`,
    ),
  );
  if (rows.length === 0) {
    return [
      `<p class="chooser-prerequisite" data-chooser-prerequisite>${escapeHtml(NO_ENGAGEMENT_SENTENCE)}</p>`,
      ...choices.map((entry) =>
        `<p class="chooser-prerequisite" data-chooser-prerequisite>${titleLink(
          `/clients/${encodeURIComponent(entry.client.id)}/engagements/new`,
          `Add an engagement for ${entry.client.name}`,
        )}</p>`,
      ),
    ].join("\n");
  }
  // One panel whose header bar names the choice, and one full-row selection
  // control per engagement: the whole row is the link, so the name is a single
  // tab stop at a full 44 px target and a long client/engagement pair wraps
  // inside the row rather than pushing the page sideways.
  return [
    `<section class="panel chooser-panel">`,
    `<div class="panelhead"><h2>${icon("grid")}<span>${escapeHtml(CHOOSE_ENGAGEMENT)}</span></h2></div>`,
    `<ul class="rows chooser-choices" data-chooser-choices>`,
    ...rows,
    `</ul>`,
    `</section>`,
  ].join("\n");
}

/**
 * Render one family's chooser from one snapshot and the request's decoded
 * query. The first `client` value is read exactly as decoded; an empty or
 * absent value means every active client. The shell's layout is built from the
 * same snapshot and the chooser's own path, so the page has one snapshot read
 * and the shell supplies the family title as the h1.
 */
export function renderCreateStartPage(
  family: CreateStartFamily,
  snapshot: Snapshot,
  query?: URLSearchParams,
): Page {
  const requestedId = query?.get("client") ?? "";
  const path = createStartHref(family);
  const layout = layoutContextFor(path, snapshot);
  return renderPage(FAMILIES[family].title, chooserBody(family, snapshot, requestedId), layout);
}
