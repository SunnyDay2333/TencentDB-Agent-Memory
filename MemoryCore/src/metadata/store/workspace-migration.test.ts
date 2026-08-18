/**
 * ProjectCollection prototype → Workspace migration, MemoryCore side.
 *
 * MemoryCore stores the composite asset in four places that all have to move
 * together, or an Agent's binding silently points at an id nobody serves any more:
 *
 *   meta_assets              asset_type + asset_id
 *   meta_agent_fixed_assets  asset_type + asset_id   (the Agent binding)
 *   meta_asset_acl           asset_id                (per-subject grants)
 *   meta_config_params       param_name              (the capability flag)
 *
 * The id rewrite must match MemoryKnowledge's (`pc-<suffix>` → `ws-<suffix>`) so
 * `asset_id == workspace_id` still holds after the upgrade.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SqliteMetadataStore } from "./sqlite-adapter.js";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "core-ws-migration-"));
  dbPath = join(dir, "meta.db");
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

/**
 * Open the adapter (which creates the schema and runs the migration), then write
 * prototype rows straight through the underlying handle and re-open so the
 * migration sees them exactly as an upgrade would.
 */
function seedPrototypeRows(): void {
  const store = new SqliteMetadataStore(dbPath);
  store.init();
  const raw = (store as unknown as { db: { exec(sql: string): void } }).db;
  raw.exec(`
    INSERT INTO meta_assets
      (asset_id, team_id, asset_type, name, description, owner_user_id, source_type,
       source_ref, visibility, status, version, created_at, updated_at)
    VALUES
      ('pc-4a7b2c31', 'team-a', 'project_collection', 'Payments', 'ten services',
       'usr-1', 'manual', NULL, 'team', 'approved', 1, '2026-01-01', '2026-01-01');

    INSERT INTO meta_agent_fixed_assets
      (id, agent_id, asset_id, asset_type, injection_mode, priority, created_by, created_at)
    VALUES ('rel-1', 'agt-1', 'pc-4a7b2c31', 'project_collection', 'tool', 0, 'usr-1', '2026-01-01');

    INSERT INTO meta_asset_acl
      (id, asset_id, subject_type, subject_id, permission, effect, granted_by, created_at, updated_at)
    VALUES ('acl-1', 'pc-4a7b2c31', 'user', 'usr-2', 'read', 'allow', 'usr-1', '2026-01-01', '2026-01-01');

    INSERT INTO meta_config_params
      (scope, user_id, module, param_name, param_value, description, created_at, updated_at)
    VALUES ('global', NULL, 'asset', 'project_collection.enabled', '1',
            '是否允许使用 Project Collection（项目知识集）类资产', '2026-01-01', '2026-01-01');
  `);
  store.close();
}

function query<T>(sql: string): T[] {
  const store = new SqliteMetadataStore(dbPath);
  store.init();
  const raw = store as unknown as { all<R>(s: string, ...p: unknown[]): R[] };
  const rows = raw.all<T>(sql);
  store.close();
  return rows;
}

describe("MemoryCore ProjectCollection → Workspace migration", () => {
  it("rewrites asset_type and asset_id on meta_assets", () => {
    seedPrototypeRows();
    // Re-opening runs createSchema() → migrateProjectCollectionToWorkspace().
    const rows = query<{ asset_id: string; asset_type: string; name: string }>(
      "SELECT asset_id, asset_type, name FROM meta_assets",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].asset_type).toBe("workspace");
    expect(rows[0].asset_id).toBe("ws-4a7b2c31");
    expect(rows[0].name).toBe("Payments");
  });

  it("keeps the Agent fixed-asset binding pointing at the same asset", () => {
    seedPrototypeRows();
    const rows = query<{ asset_id: string; asset_type: string; injection_mode: string }>(
      "SELECT asset_id, asset_type, injection_mode FROM meta_agent_fixed_assets",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].asset_type).toBe("workspace");
    expect(rows[0].asset_id).toBe("ws-4a7b2c31");
    expect(rows[0].injection_mode).toBe("tool");
  });

  it("moves ACL grants with the asset id", () => {
    seedPrototypeRows();
    const rows = query<{ asset_id: string; subject_id: string }>(
      "SELECT asset_id, subject_id FROM meta_asset_acl",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].asset_id).toBe("ws-4a7b2c31");
    expect(rows[0].subject_id).toBe("usr-2");
  });

  it("renames the capability flag without duplicating it", () => {
    seedPrototypeRows();
    const rows = query<{ param_name: string; param_value: string }>(
      "SELECT param_name, param_value FROM meta_config_params WHERE param_name LIKE '%enabled'",
    );
    const names = rows.map((r) => r.param_name);
    expect(names).toContain("workspace.enabled");
    expect(names).not.toContain("project_collection.enabled");
    expect(names.filter((n) => n === "workspace.enabled")).toHaveLength(1);
  });

  it("is idempotent across repeated boots and leaves other asset types alone", () => {
    seedPrototypeRows();
    // A wiki asset must survive untouched, including a name that starts with "pc".
    const seedOther = new SqliteMetadataStore(dbPath);
    seedOther.init();
    (seedOther as unknown as { db: { exec(sql: string): void } }).db.exec(`
      INSERT INTO meta_assets
        (asset_id, team_id, asset_type, name, description, owner_user_id, source_type,
         source_ref, visibility, status, version, created_at, updated_at)
      VALUES ('wiki-11111111', 'team-a', 'llm_wiki', 'pcdocs', NULL, 'usr-1', 'manual',
              NULL, 'team', 'approved', 1, '2026-01-01', '2026-01-01');
    `);
    seedOther.close();

    for (let i = 0; i < 3; i++) {
      const s = new SqliteMetadataStore(dbPath);
      s.init();
      s.close();
    }

    const rows = query<{ asset_id: string; asset_type: string }>(
      "SELECT asset_id, asset_type FROM meta_assets ORDER BY asset_id",
    );
    expect(rows).toEqual([
      { asset_id: "wiki-11111111", asset_type: "llm_wiki" },
      { asset_id: "ws-4a7b2c31", asset_type: "workspace" },
    ]);
  });
});
