/**
 * Shared projections for the loopback JSON operations: one identity shape, one
 * hierarchy scope shape and the client list entry built from them.
 *
 * Nothing here reads the store or writes anything: each projection takes the
 * committed snapshot it was handed and returns plain JSON values composed from
 * stored ids and names alone, so no record object, journal or transcript
 * collection is ever serialized.
 */
import { isEffectivelyArchived } from "./archive.ts";
import type { Client } from "./model.ts";
import type { Snapshot } from "./store.ts";

/** The stored identity of one record, as the operations return it. */
export interface OpsIdentity {
  readonly id: string;
  readonly name: string;
}

/** One client list entry: its identity and its own scope. */
export interface OpsClientEntry extends OpsIdentity {
  readonly scope: OpsScope;
}

/**
 * The hierarchy a record sits in. Each applicable level carries its own stored
 * identity, including the record itself for a hierarchy record, and an
 * inapplicable level is JSON `null`.
 */
export interface OpsScope {
  readonly client: OpsIdentity | null;
  readonly engagement: OpsIdentity | null;
  readonly project: OpsIdentity | null;
}

/** The identity of a stored client: its own id and name, nothing else. */
export function clientIdentity(client: Pick<Client, "id" | "name">): OpsIdentity {
  return { id: client.id, name: client.name };
}

/**
 * Project one stored client. The client is its own scope level; it has no
 * engagement or project level, so both are `null`.
 */
export function clientEntry(client: Pick<Client, "id" | "name">): OpsClientEntry {
  const identity = clientIdentity(client);
  return {
    id: identity.id,
    name: identity.name,
    scope: { client: identity, engagement: null, project: null },
  };
}

/**
 * Every effectively active client of the snapshot, in stored order, projected
 * from one committed snapshot. A client hidden by its own flag or by any
 * archived ancestor is excluded by the shared archive test.
 */
export function listClientEntries(
  snapshot: Pick<Snapshot, "clients" | "engagements" | "projects">,
): readonly OpsClientEntry[] {
  return snapshot.clients
    .filter((client) => !isEffectivelyArchived(snapshot, client))
    .map((client) => clientEntry(client));
}
