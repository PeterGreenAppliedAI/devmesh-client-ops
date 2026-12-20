/**
 * The one shared placement vocabulary of a snapshot: the effectively visible
 * clients, engagements (whose client is visible) and projects (whose engagement
 * is visible), each labelled with the shared numbered collision label and
 * carrying its stored parent ids, hourly rate and rounding rule. Read-only and
 * side-effect free, so the manual editor and the manual-entry correction route
 * offer exactly the same choices from one implementation.
 */
import { isEffectivelyArchived } from "./archive.ts";
import { type RoundingRule } from "./model.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import type { Snapshot } from "./store.ts";

/** The fallback rule when an engagement has none; the store uses the same. */
const DEFAULT_ROUNDING_RULE: RoundingRule = "quarter_hour";

/** One visible client option, its display name resolved once. */
interface ClientOption {
  readonly id: string;
  readonly name: string;
  readonly label: string;
}

/** One visible engagement option with its stored parent and pricing. */
interface EngagementOption {
  readonly id: string;
  readonly clientId: string;
  readonly name: string;
  readonly label: string;
  readonly hourlyRate: number | null;
  readonly roundingRule: RoundingRule;
}

/** One visible project option with its stored engagement and client. */
interface ProjectOption {
  readonly id: string;
  readonly engagementId: string;
  readonly clientId: string;
  readonly name: string;
  readonly label: string;
}

/** The complete, effectively visible placement vocabulary of one snapshot. */
interface PlacementOptions {
  readonly clients: readonly ClientOption[];
  readonly engagements: readonly EngagementOption[];
  readonly projects: readonly ProjectOption[];
}

/**
 * The effectively visible hierarchy choices: clients, engagements (whose
 * client is visible) and projects (whose engagement is visible), each labelled
 * with the shared numbered collision label so a duplicate name reads as the
 * records do everywhere else.
 */
export function placementOptions(snapshot: Snapshot): PlacementOptions {
  const visibleClients = snapshot.clients.filter((client) => !isEffectivelyArchived(snapshot, client));
  const clientCollisions = collisionIds(visibleClients);
  const clients: ClientOption[] = visibleClients.map((client) => ({
    id: client.id,
    name: client.name,
    label: clientCollisions.has(client.id) ? numberedLabel("Client", client.id, client.name) : client.name,
  }));
  const clientIds = new Set(clients.map((client) => client.id));
  const visibleEngagements = snapshot.engagements.filter(
    (engagement) => clientIds.has(engagement.clientId) && !isEffectivelyArchived(snapshot, engagement),
  );
  const engagementCollisions = collisionIds(visibleEngagements);
  const engagements: EngagementOption[] = visibleEngagements.map((engagement) => ({
    id: engagement.id,
    clientId: engagement.clientId,
    name: engagement.name,
    label: engagementCollisions.has(engagement.id)
      ? numberedLabel("Engagement", engagement.id, engagement.name)
      : engagement.name,
    hourlyRate: engagement.hourlyRate ?? null,
    roundingRule: engagement.roundingRule ?? DEFAULT_ROUNDING_RULE,
  }));
  const engagementIds = new Set(engagements.map((engagement) => engagement.id));
  const visibleProjects = snapshot.projects.filter(
    (project) => engagementIds.has(project.engagementId) && !isEffectivelyArchived(snapshot, project),
  );
  const projectCollisions = collisionIds(visibleProjects);
  const projects: ProjectOption[] = visibleProjects.map((project) => {
    const engagement = engagements.find((candidate) => candidate.id === project.engagementId)!;
    return {
      id: project.id,
      engagementId: project.engagementId,
      clientId: engagement.clientId,
      name: project.name,
      label: projectCollisions.has(project.id)
        ? numberedLabel("Project", project.id, project.name)
        : project.name,
    };
  });
  return { clients, engagements, projects };
}
