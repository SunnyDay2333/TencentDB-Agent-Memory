import { describe, expect, it, vi } from "vitest";

import { resolveDshHeadlessIdentity } from "../headless-identity.js";

function client(overrides: Record<string, unknown> = {}) {
  return {
    listTeams: vi.fn(async () => [{ team_id: "team-1", name: "Team" }]),
    listAgents: vi.fn(async () => [{ agent_id: "agent-1", team_id: "team-1", name: "Agent" }]),
    listTasks: vi.fn(async () => [{ task_id: "task-1", team_id: "team-1", title: "Task" }]),
    ...overrides,
  } as never;
}

function input(metadataClient: ReturnType<typeof client>, headers: Record<string, string> = {}) {
  return {
    metadataClient,
    headers,
    userId: "user-1",
    userKey: "secret-not-logged",
    sessionId: "session-1",
    spaceId: "mem-1",
  };
}

describe("resolveDshHeadlessIdentity", () => {
  it("auto-selects only a unique team and owned agent", async () => {
    const result = await resolveDshHeadlessIdentity(input(client()));
    expect(result.resolved).toBe(true);
    if (!result.resolved) return;
    expect(result.value.source).toBe("unique-candidate");
    expect(result.value.sessionInfo).toMatchObject({
      team_id: "team-1",
      agent_id: "agent-1",
      user_id: "user-1",
      space_id: "mem-1",
      identity_verified: true,
    });
  });

  it("validates explicit team, agent and optional task headers", async () => {
    const listAgents = vi.fn(async () => [{ agent_id: "agent-1", team_id: "team-1", name: "Agent" }]);
    const metadataClient = client({ listAgents });
    const result = await resolveDshHeadlessIdentity(input(metadataClient, {
      "x-team-id": "team-1",
      "x-agent-id": "agent-1",
      "x-task-id": "task-1",
    }));
    expect(result.resolved).toBe(true);
    if (!result.resolved) return;
    expect(result.value.source).toBe("headers");
    expect(result.value.sessionInfo.task_id).toBe("task-1");
    expect(listAgents).toHaveBeenCalledWith("team-1", "user-1");
  });

  it("does not make an unsafe choice between multiple teams", async () => {
    const result = await resolveDshHeadlessIdentity(input(client({
      listTeams: vi.fn(async () => [
        { team_id: "team-1", name: "One" },
        { team_id: "team-2", name: "Two" },
      ]),
    })));
    expect(result).toEqual({
      resolved: false,
      reason: "headless auto-selection requires exactly one team (found 2)",
    });
  });

  it("does not make an unsafe choice between multiple owned agents", async () => {
    const result = await resolveDshHeadlessIdentity(input(client({
      listAgents: vi.fn(async () => [
        { agent_id: "agent-1", team_id: "team-1", name: "One" },
        { agent_id: "agent-2", team_id: "team-1", name: "Two" },
      ]),
    })));
    expect(result.resolved).toBe(false);
    if (result.resolved) return;
    expect(result.reason).toContain("exactly one owned agent");
  });

  it("rejects forged header IDs instead of trusting them", async () => {
    const result = await resolveDshHeadlessIdentity(input(client(), {
      "x-team-id": "team-other",
      "x-agent-id": "agent-other",
    }));
    expect(result).toEqual({ resolved: false, reason: "requested team is not accessible" });
  });

  it("requires team and agent headers as an atomic identity", async () => {
    const result = await resolveDshHeadlessIdentity(input(client(), {
      "x-team-id": "team-1",
    }));
    expect(result.resolved).toBe(false);
  });
});
