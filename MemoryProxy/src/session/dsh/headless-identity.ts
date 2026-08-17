import type { MetadataClient } from "../../meta/client.js";
import type { AgentDetail, SessionInfo, TaskDetail } from "../types.js";

export interface HeadlessIdentityResult {
  sessionInfo: SessionInfo;
  agentDetail: AgentDetail;
  taskDetail: TaskDetail | null;
  source: "headers" | "unique-candidate";
}

export type HeadlessIdentityResolution =
  | { resolved: true; value: HeadlessIdentityResult }
  | { resolved: false; reason: string };

interface ResolveHeadlessIdentityInput {
  metadataClient: Pick<MetadataClient, "listTeams" | "listAgents" | "listTasks">;
  headers: Record<string, string>;
  userId: string;
  userKey?: string;
  sessionId: string;
  spaceId: string;
  teamHeader?: string;
  agentHeader?: string;
  taskHeader?: string;
}

/**
 * Resolve a non-interactive DSH session without trusting caller-provided IDs.
 *
 * Explicit IDs are checked against the authenticated user's teams and owned
 * agents. Without headers, auto-selection is allowed only when the complete
 * candidate set contains exactly one team and one owned agent. This keeps the
 * headless path deterministic and prevents accidental cross-team injection.
 */
export async function resolveDshHeadlessIdentity(
  input: ResolveHeadlessIdentityInput,
): Promise<HeadlessIdentityResolution> {
  if (!input.userId) return { resolved: false, reason: "authenticated user_id is missing" };

  const teamHeader = (input.teamHeader || "x-team-id").toLowerCase();
  const agentHeader = (input.agentHeader || "x-agent-id").toLowerCase();
  const taskHeader = (input.taskHeader || "x-task-id").toLowerCase();
  const requestedTeamId = (input.headers[teamHeader] || "").trim();
  const requestedAgentId = (input.headers[agentHeader] || "").trim();
  const requestedTaskId = (input.headers[taskHeader] || "").trim();
  const hasExplicitIdentity = Boolean(requestedTeamId || requestedAgentId || requestedTaskId);

  if (hasExplicitIdentity && (!requestedTeamId || !requestedAgentId)) {
    return { resolved: false, reason: "explicit identity requires both team and agent headers" };
  }

  const teams = await input.metadataClient.listTeams(input.userId);
  const candidateTeams = requestedTeamId
    ? teams.filter((team) => team.team_id === requestedTeamId)
    : teams;
  if (candidateTeams.length !== 1) {
    return {
      resolved: false,
      reason: requestedTeamId
        ? "requested team is not accessible"
        : `headless auto-selection requires exactly one team (found ${candidateTeams.length})`,
    };
  }

  const team = candidateTeams[0];
  // Match the interactive session-init rule: a user can run only an Agent they own.
  const agents = await input.metadataClient.listAgents(team.team_id, input.userId);
  const candidateAgents = requestedAgentId
    ? agents.filter((agent) => agent.agent_id === requestedAgentId)
    : agents;
  if (candidateAgents.length !== 1) {
    return {
      resolved: false,
      reason: requestedAgentId
        ? "requested agent is not an accessible owned agent in the team"
        : `headless auto-selection requires exactly one owned agent (found ${candidateAgents.length})`,
    };
  }

  const agent = candidateAgents[0];
  let taskDetail: TaskDetail | null = null;
  if (requestedTaskId) {
    const tasks = await input.metadataClient.listTasks(team.team_id);
    const task = tasks.find((item) => item.task_id === requestedTaskId);
    if (!task) return { resolved: false, reason: "requested task is not accessible in the team" };
    taskDetail = {
      id: task.task_id,
      name: task.title,
      description: task.description ?? undefined,
    };
  }

  return {
    resolved: true,
    value: {
      source: hasExplicitIdentity ? "headers" : "unique-candidate",
      sessionInfo: {
        session_id: input.sessionId,
        team_id: team.team_id,
        agent_id: agent.agent_id,
        user_id: input.userId,
        task_id: taskDetail?.id,
        user_key: input.userKey,
        space_id: input.spaceId,
        created_at: new Date().toISOString(),
        identity_verified: true,
      },
      agentDetail: {
        id: agent.agent_id,
        name: agent.name,
        description: agent.description ?? undefined,
        prompt: agent.prompt ?? undefined,
      },
      taskDetail,
    },
  };
}
