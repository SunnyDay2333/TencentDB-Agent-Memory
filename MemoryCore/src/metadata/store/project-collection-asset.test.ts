/**
 * `project_collection` as a first-class meta asset.
 *
 * Registering a new AssetType is not a one-line enum change: the id-prefix map, the
 * asset CRUD, ACL, the agent fixed-asset binding and the per-type counters all have
 * to accept it, and none of the existing types may regress. These tests pin that.
 *
 * Store layer runs against the real SQLite adapter on a temp file; access decisions
 * (visibility / ACL / accessible listing) live in MetadataService, so they are
 * exercised through the service rather than reimplemented here.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SqliteMetadataStore } from "./sqlite-adapter.js";
import type { IMetadataStore } from "./interface.js";
import { MetadataService } from "../service/metadata-service.js";
import { EXTERNAL_ASSET_ID_PREFIX, newExternalAssetId } from "../utils/external-asset-id.js";
import type { AssetType, AssetVisibility } from "../types.js";

const PC: AssetType = "project_collection";
const PAGE = { limit: 100, offset: 0 };

let dir: string;
let store: IMetadataStore;
let service: MetadataService;
let ownerId: string;
let memberId: string;
let outsiderId: string;
let teamId: string;
let agentId: string;

let seq = 0;
async function newUser(): Promise<string> {
  seq += 1;
  const u = await store.createUser({
    auth_provider: "local",
    external_id: `ext-pc-${seq}-${Date.now()}`,
    username: `pcuser${seq}-${Date.now()}`,
  });
  return u.user_id;
}

async function createCollectionAsset(
  over: Partial<{ asset_id: string; visibility: AssetVisibility; name: string }> = {},
) {
  return store.createAsset({
    asset_id: over.asset_id ?? newExternalAssetId(PC),
    team_id: teamId,
    asset_type: PC,
    name: over.name ?? "RAG Related Work",
    description: "ten related works",
    owner_user_id: ownerId,
    source_type: "manual",
    visibility: over.visibility,
    content_ref: "http://127.0.0.1:8421/v3",
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "core-pc-"));
  store = new SqliteMetadataStore(join(dir, "meta.db"));
  await store.init();
  service = new MetadataService(store);

  ownerId = await newUser();
  memberId = await newUser();
  outsiderId = await newUser();

  const team = await store.createTeam({ name: "SummerProject", owner_user_id: ownerId });
  teamId = team.team_id;
  await store.addTeamMember({ team_id: teamId, user_id: memberId, role: "member" });

  const agent = await store.createAgent({
    team_id: teamId,
    name: "DeepSeek Harness Developer",
    owner_user_id: ownerId,
  });
  agentId = agent.agent_id;
});

afterEach(async () => {
  await store.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("external asset id prefix", () => {
  it("maps project_collection to the `pc-` namespace used by the knowledge service", () => {
    expect(EXTERNAL_ASSET_ID_PREFIX.project_collection).toBe("pc");
    expect(newExternalAssetId(PC)).toMatch(/^pc-/);
  });

  it("leaves the existing prefixes untouched", () => {
    expect(EXTERNAL_ASSET_ID_PREFIX.skill).toBe("skl");
    expect(EXTERNAL_ASSET_ID_PREFIX.llm_wiki).toBe("wiki");
    expect(EXTERNAL_ASSET_ID_PREFIX.code_graph).toBe("cg");
    expect(EXTERNAL_ASSET_ID_PREFIX.chat_memory).toBe("mem");
  });
});

describe("asset CRUD accepts project_collection", () => {
  it("creates, reads back and updates a pc- asset", async () => {
    const created = await createCollectionAsset();
    expect(created.asset_type).toBe(PC);
    expect(created.asset_id).toMatch(/^pc-/);
    expect(created.visibility).toBe("team");
    expect(created.content_ref).toBe("http://127.0.0.1:8421/v3");

    const got = await store.getAssetById(created.asset_id);
    expect(got?.asset_type).toBe(PC);
    expect(got?.name).toBe("RAG Related Work");

    const updated = await store.updateAsset(created.asset_id, { name: "Renamed", visibility: "private" });
    expect(updated?.name).toBe("Renamed");
    expect(updated?.visibility).toBe("private");
  });

  it("accepts the id the knowledge service generated verbatim", async () => {
    // asset_id == collection_id: the Panel registers the KS-generated id as-is, so
    // the two systems never need a translation table.
    const created = await createCollectionAsset({ asset_id: "pc-4a7b2c31" });
    expect(created.asset_id).toBe("pc-4a7b2c31");
    expect((await store.getAssetById("pc-4a7b2c31"))?.asset_type).toBe(PC);
  });

  it("filters listAssetsByTeam on the new type without disturbing other types", async () => {
    await createCollectionAsset({ name: "C1" });
    await createCollectionAsset({ name: "C2" });
    await store.createAsset({
      asset_id: newExternalAssetId("llm_wiki"),
      team_id: teamId,
      asset_type: "llm_wiki",
      name: "W",
      owner_user_id: ownerId,
      source_type: "manual",
    });

    const collections = await store.listAssetsByTeam(teamId, PAGE, { asset_type: PC });
    expect(collections.items).toHaveLength(2);
    expect(collections.items.every((a) => a.asset_type === PC)).toBe(true);

    const wikis = await store.listAssetsByTeam(teamId, PAGE, { asset_type: "llm_wiki" });
    expect(wikis.items).toHaveLength(1);
    expect(wikis.items[0].asset_type).toBe("llm_wiki");
  });

  it("deletes a pc- asset", async () => {
    const created = await createCollectionAsset();
    const result = await store.deleteAssets([created.asset_id]);
    expect(result.deleted_ids).toContain(created.asset_id);
    expect(await store.getAssetById(created.asset_id)).toBeNull();
  });

  it("supports every visibility value on a pc- asset", async () => {
    const values: AssetVisibility[] = ["private", "team", "restricted", "agent", "task"];
    for (const visibility of values) {
      const a = await createCollectionAsset({ name: `C-${visibility}`, visibility });
      expect(a.visibility, visibility).toBe(visibility);
    }
  });
});

describe("access control through MetadataService", () => {
  it("lists a team-visible collection for a member and hides a private one", async () => {
    const teamVisible = await createCollectionAsset({ name: "Shared", visibility: "team" });
    const privateOne = await createCollectionAsset({ name: "Mine", visibility: "private" });

    const forMember = await service.listAccessibleAssets({
      user_id: memberId, team_id: teamId, asset_type: PC, action: "read", ...PAGE,
    });
    const ids = forMember.items.map((a) => a.asset_id);
    expect(ids).toContain(teamVisible.asset_id);
    expect(ids).not.toContain(privateOne.asset_id);
  });

  it("returns the owner's own private collection to the owner", async () => {
    const privateOne = await createCollectionAsset({ name: "Mine", visibility: "private" });
    const forOwner = await service.listAccessibleAssets({
      user_id: ownerId, team_id: teamId, asset_type: PC, action: "read", ...PAGE,
    });
    expect(forOwner.items.map((a) => a.asset_id)).toContain(privateOne.asset_id);
  });

  it("hides a team collection from a non-member", async () => {
    const asset = await createCollectionAsset({ visibility: "team" });
    const forOutsider = await service.listAccessibleAssets({
      user_id: outsiderId, team_id: teamId, asset_type: PC, action: "read", ...PAGE,
    });
    expect(forOutsider.items.map((a) => a.asset_id)).not.toContain(asset.asset_id);
  });

  it("honours the visibility whitelist the team-assets tab uses", async () => {
    const teamOne = await createCollectionAsset({ name: "Shared", visibility: "team" });
    await createCollectionAsset({ name: "Mine", visibility: "private" });

    const teamTab = await service.listAccessibleAssets({
      user_id: ownerId, team_id: teamId, asset_type: PC, action: "read", visibility: "team", ...PAGE,
    });
    expect(teamTab.items.map((a) => a.asset_id)).toEqual([teamOne.asset_id]);
  });

  it("applies the same restricted-visibility decision a wiki would get", async () => {
    // A collection must not get its own permission semantics. Assert that a
    // `restricted` pc- asset and a `restricted` llm_wiki asset resolve identically
    // for the same member — whatever the shared rule happens to be.
    const collection = await createCollectionAsset({ visibility: "restricted" });
    const wiki = await store.createAsset({
      asset_id: newExternalAssetId("llm_wiki"),
      team_id: teamId,
      asset_type: "llm_wiki",
      name: "Restricted wiki",
      owner_user_id: ownerId,
      source_type: "manual",
      visibility: "restricted",
    });

    const forCollection = await service.checkAssetPermission({
      user_id: memberId, asset_id: collection.asset_id, action: "read",
    });
    const forWiki = await service.checkAssetPermission({
      user_id: memberId, asset_id: wiki.asset_id, action: "read",
    });
    expect(forCollection.allowed).toBe(forWiki.allowed);
    expect(forCollection.reason).toBe(forWiki.reason);
  });

  it("stores and lists ACL rows against a pc- asset", async () => {
    const asset = await createCollectionAsset({ visibility: "restricted" });
    const acl = await store.grantAcl({
      asset_id: asset.asset_id,
      subject_type: "user",
      subject_id: memberId,
      permission: "read",
      granted_by: ownerId,
    });

    const listed = await store.listAclByAsset(asset.asset_id, PAGE);
    expect(listed.items.map((a) => a.id)).toContain(acl.id);

    await store.revokeAcl(acl.id);
    const after = await store.listAclByAsset(asset.asset_id, PAGE);
    expect(after.items.map((a) => a.id)).not.toContain(acl.id);
  });

  it("keeps a private pc- asset owner-only, ACL notwithstanding", async () => {
    const asset = await createCollectionAsset({ visibility: "private" });
    expect((await service.checkAssetPermission({ user_id: ownerId, asset_id: asset.asset_id, action: "read" })).allowed).toBe(true);
    expect((await service.checkAssetPermission({ user_id: memberId, asset_id: asset.asset_id, action: "read" })).allowed).toBe(false);
  });

  it("lets a team member read a team-visible pc- asset", async () => {
    const asset = await createCollectionAsset({ visibility: "team" });
    const check = await service.checkAssetPermission({
      user_id: memberId, asset_id: asset.asset_id, action: "read",
    });
    expect(check.allowed).toBe(true);
  });

  it("refuses a non-member outright, ACL or not", async () => {
    const asset = await createCollectionAsset({ visibility: "team" });
    const check = await service.checkAssetPermission({
      user_id: outsiderId, asset_id: asset.asset_id, action: "read",
    });
    expect(check.allowed).toBe(false);
  });
});

describe("agent fixed-asset binding", () => {
  it("binds a collection to an agent with injection_mode=tool", async () => {
    const asset = await createCollectionAsset();
    await store.setAgentFixedAssets(agentId, [
      { asset_id: asset.asset_id, asset_type: PC, injection_mode: "tool", priority: 50, created_by: ownerId },
    ]);

    const bindings = await store.listAgentFixedAssets(agentId, PAGE);
    expect(bindings.items).toHaveLength(1);
    expect(bindings.items[0].asset_type).toBe(PC);
    expect(bindings.items[0].asset_id).toBe(asset.asset_id);
    expect(bindings.items[0].injection_mode).toBe("tool");
  });

  it("returns the collection from list-with-detail so the Proxy can render it", async () => {
    const asset = await createCollectionAsset();
    await store.setAgentFixedAssets(agentId, [
      { asset_id: asset.asset_id, asset_type: PC, injection_mode: "tool", priority: 50, created_by: ownerId },
    ]);

    const detailed = await service.listAgentFixedAssetsWithDetail({ agent_id: agentId, ...PAGE });
    const hit = detailed.items.find((d) => d.asset_id === asset.asset_id);
    expect(hit).toBeDefined();
    expect(hit!.asset_type).toBe(PC);
    expect(hit!.name).toBe("RAG Related Work");
  });

  it("coexists with a wiki binding on the same agent", async () => {
    const collection = await createCollectionAsset();
    const wiki = await store.createAsset({
      asset_id: newExternalAssetId("llm_wiki"),
      team_id: teamId,
      asset_type: "llm_wiki",
      name: "W",
      owner_user_id: ownerId,
      source_type: "manual",
    });
    await store.setAgentFixedAssets(agentId, [
      { asset_id: collection.asset_id, asset_type: PC, injection_mode: "tool", priority: 50, created_by: ownerId },
      { asset_id: wiki.asset_id, asset_type: "llm_wiki", injection_mode: "tool", priority: 50, created_by: ownerId },
    ]);

    const bindings = await store.listAgentFixedAssets(agentId, PAGE);
    expect(bindings.items.map((b) => b.asset_type).sort()).toEqual(["llm_wiki", PC].sort());
  });

  it("appends a collection binding without dropping existing ones", async () => {
    const wiki = await store.createAsset({
      asset_id: newExternalAssetId("llm_wiki"),
      team_id: teamId,
      asset_type: "llm_wiki",
      name: "W",
      owner_user_id: ownerId,
      source_type: "manual",
    });
    await store.setAgentFixedAssets(agentId, [
      { asset_id: wiki.asset_id, asset_type: "llm_wiki", injection_mode: "tool", priority: 50, created_by: ownerId },
    ]);

    const collection = await createCollectionAsset();
    await store.addAgentFixedAsset(agentId, {
      asset_id: collection.asset_id, asset_type: PC, injection_mode: "tool", priority: 50, created_by: ownerId,
    });

    const bindings = await store.listAgentFixedAssets(agentId, PAGE);
    expect(bindings.items).toHaveLength(2);
  });

  it("counts project_collection separately in the per-type summary", async () => {
    const collection = await createCollectionAsset();
    await store.setAgentFixedAssets(agentId, [
      { asset_id: collection.asset_id, asset_type: PC, injection_mode: "tool", priority: 50, created_by: ownerId },
    ]);

    const rows = await store.summarizeAgentFixedAssetsByAgents([agentId], {});
    expect(rows.find((r) => r.asset_type === PC)?.cnt).toBe(1);

    // And the service-level summary zero-fills the new type rather than omitting it.
    const summary = await service.summarizeAgentFixedAssetsByAgents({ agent_ids: [agentId] });
    expect(summary.items[0].counts.project_collection).toBe(1);
    expect(summary.items[0].counts.llm_wiki).toBe(0);
  });

  it("drops the binding when the asset is deleted", async () => {
    const asset = await createCollectionAsset();
    await store.setAgentFixedAssets(agentId, [
      { asset_id: asset.asset_id, asset_type: PC, injection_mode: "tool", priority: 50, created_by: ownerId },
    ]);
    await store.deleteAssets([asset.asset_id]);

    const detailed = await service.listAgentFixedAssetsWithDetail({ agent_id: agentId, ...PAGE });
    expect(detailed.items.find((d) => d.asset_id === asset.asset_id)).toBeUndefined();
  });
});
