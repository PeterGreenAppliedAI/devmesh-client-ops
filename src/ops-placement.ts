/**
 * Placement resolution for chat-created work: the one pure, synchronous rule
 * that turns the hierarchy IDs a create request supplies into the stored
 * client, engagement and optional project chain the record will carry.
 *
 * The resolver follows the snapshot's stored links from the most specific
 * supplied target and checks effective archive visibility on the way, so a
 * hidden target is reported exactly like an absent one. A client supplied on
 * its own resolves only to that client's sole effectively visible engagement;
 * zero or several choices are refused with the message a caller shows the
 * person. The snapshot and the input are never mutated, and nothing here
 * writes, pages, reads files or touches the store: final validation of the
 * chain and the record fields stays inside the store's write queue.
 */
import { isEffectivelyArchived } from "./archive.ts";
import { MissingRecordError, ValidationError, type RecordFamily } from "./model.ts";
import type { Snapshot } from "./store.ts";

/** The hierarchy portion of a snapshot the resolver reads. */
export type PlacementHierarchy = Pick<
  Snapshot,
  "clients" | "engagements" | "projects"
>;

/** The placement scope a create request supplies; every level is optional. */
export interface PlacementInput {
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
}

/** The authoritative stored chain the placement resolves to. */
export interface Placement {
  readonly clientId: string;
  readonly engagementId: string;
  /** Present only when a project was resolved. */
  readonly projectId?: string;
}

/** Refuse a supplied client or engagement ID that is blank. */
function requireSuppliedId(argument: string, value: string | undefined): void {
  if (value === undefined) return;
  if (value.trim() === "") {
    throw new ValidationError(`Argument ${argument} must not be blank.`, {
      kind: "placement",
      reason: "blank_selector",
      selector: argument,
      id: value,
    });
  }
}

/** A missing or effectively hidden placement target: family plus exact id. */
function missingTarget(family: RecordFamily, id: string, message: string): MissingRecordError {
  return new MissingRecordError(message, undefined, { kind: "missing_record", family, id });
}

/**
 * Resolve the stored placement chain for a create request.
 *
 * The most specific supplied target is authoritative: a project resolves its
 * stored engagement and that engagement's owning client, an engagement its
 * owning client, and a client alone its sole effectively visible engagement.
 * Supplied higher-level IDs must agree with the stored chain. Neither the
 * snapshot nor the input is modified.
 */
export function resolvePlacement(
  snapshot: PlacementHierarchy,
  input: PlacementInput,
): Placement {
  const suppliedClientId = input.clientId;
  const suppliedEngagementId = input.engagementId;
  // The empty project is the form selector's meaning of "unassigned"; only a
  // whitespace-only project ID is invalid. Detection trims, matching stays exact.
  const suppliedProjectId =
    input.projectId === "" ? undefined : input.projectId;
  requireSuppliedId("clientId", suppliedClientId);
  requireSuppliedId("engagementId", suppliedEngagementId);
  requireSuppliedId("projectId", suppliedProjectId);
  if (suppliedProjectId !== undefined) {
    return resolveProject(
      snapshot,
      suppliedProjectId,
      suppliedClientId,
      suppliedEngagementId,
    );
  }
  if (suppliedEngagementId !== undefined) {
    return resolveEngagement(snapshot, suppliedEngagementId, suppliedClientId);
  }
  if (suppliedClientId === undefined) {
    throw new ValidationError("Choose a client, engagement or project.", {
      kind: "placement",
      reason: "missing_placement",
    });
  }
  return resolveClient(snapshot, suppliedClientId);
}

/** Resolve a supplied project through its stored engagement and client. */
function resolveProject(
  snapshot: PlacementHierarchy,
  projectId: string,
  suppliedClientId: string | undefined,
  suppliedEngagementId: string | undefined,
): Placement {
  const project = snapshot.projects.find((item) => item.id === projectId);
  const projectMessage = `Unknown project ${projectId}.`;
  if (project === undefined || isEffectivelyArchived(snapshot, project)) {
    throw missingTarget("project", projectId, projectMessage);
  }
  const engagement = snapshot.engagements.find(
    (item) => item.id === project.engagementId,
  );
  if (engagement === undefined) {
    throw missingTarget("project", projectId, projectMessage);
  }
  const client = snapshot.clients.find((item) => item.id === engagement.clientId);
  if (client === undefined) {
    throw missingTarget("project", projectId, projectMessage);
  }
  if (suppliedEngagementId !== undefined && suppliedEngagementId !== engagement.id) {
    throw new ValidationError("The supplied parent IDs do not match.", {
      kind: "placement",
      reason: "conflicting_parents",
      selector: "projectId",
      family: "project",
      id: projectId,
      links: [suppliedEngagementId, engagement.id],
    });
  }
  if (suppliedClientId !== undefined && suppliedClientId !== client.id) {
    throw new ValidationError("The supplied parent IDs do not match.", {
      kind: "placement",
      reason: "conflicting_parents",
      selector: "projectId",
      family: "project",
      id: projectId,
      links: [suppliedClientId, client.id],
    });
  }
  return { clientId: client.id, engagementId: engagement.id, projectId: project.id };
}

/** Resolve a supplied engagement through its owning client. */
function resolveEngagement(
  snapshot: PlacementHierarchy,
  engagementId: string,
  suppliedClientId: string | undefined,
): Placement {
  const engagement = snapshot.engagements.find((item) => item.id === engagementId);
  const engagementMessage = `Unknown engagement ${engagementId}.`;
  if (engagement === undefined || isEffectivelyArchived(snapshot, engagement)) {
    throw missingTarget("engagement", engagementId, engagementMessage);
  }
  const client = snapshot.clients.find((item) => item.id === engagement.clientId);
  if (client === undefined) {
    throw missingTarget("engagement", engagementId, engagementMessage);
  }
  if (suppliedClientId !== undefined && suppliedClientId !== client.id) {
    throw new ValidationError("The supplied parent IDs do not match.", {
      kind: "placement",
      reason: "conflicting_parents",
      selector: "engagementId",
      family: "engagement",
      id: engagementId,
      links: [suppliedClientId, client.id],
    });
  }
  return { clientId: client.id, engagementId: engagement.id };
}

/**
 * Resolve a client supplied on its own to that client's sole effectively
 * visible engagement, or explain the choice the person has to make.
 */
function resolveClient(snapshot: PlacementHierarchy, clientId: string): Placement {
  const client = snapshot.clients.find((item) => item.id === clientId);
  if (client === undefined || isEffectivelyArchived(snapshot, client)) {
    throw missingTarget("client", clientId, `Unknown client ${clientId}.`);
  }
  // Choices keep stored order and every matching visible engagement, whatever
  // its status, and are never sorted, deduplicated, capped or truncated.
  const choices = snapshot.engagements.filter(
    (item) => item.clientId === client.id && !isEffectivelyArchived(snapshot, item),
  );
  if (choices.length === 0) {
    throw new ValidationError("Add an engagement before adding work.", {
      kind: "placement",
      reason: "zero_eligible_engagements",
      selector: "engagementId",
      family: "engagement",
      id: clientId,
      clientId: client.id,
    });
  }
  if (choices.length === 1) {
    return { clientId: client.id, engagementId: choices[0].id };
  }
  const listed = choices.map((item) => `${item.name} (${item.id})`).join(", ");
  throw new ValidationError(
    `Choose an engagement for ${client.name} (${client.id}) from ${listed}.`,
    {
      kind: "placement",
      reason: "ambiguous_client",
      selector: "engagementId",
      family: "engagement",
      id: clientId,
      clientId: client.id,
      links: choices.map((item) => item.id),
    },
  );
}
