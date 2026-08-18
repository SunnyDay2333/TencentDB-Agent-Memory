import { describe, it, expect } from "vitest";

import {
  genWikiId,
  genCodeGraphId,
  genWorkspaceId,
  genWorkspaceRepositoryId,
  isWikiId,
  isCodeGraphId,
  isWorkspaceId,
  isWorkspaceRepositoryId,
} from "./ids.js";
import { isValidIdSegment } from "../api-helpers.js";

describe("composite asset id generation", () => {
  it("generates ws- / repo- ids in the documented shape", () => {
    expect(genWorkspaceId()).toMatch(/^ws-[0-9a-z]{8}$/);
    expect(genWorkspaceRepositoryId()).toMatch(/^repo-[0-9a-z]{8}$/);
  });

  it("round-trips through its own validator", () => {
    for (let i = 0; i < 50; i++) {
      expect(isWorkspaceId(genWorkspaceId())).toBe(true);
      expect(isWorkspaceRepositoryId(genWorkspaceRepositoryId())).toBe(true);
    }
  });

  it("keeps the four id namespaces mutually exclusive", () => {
    const pc = genWorkspaceId();
    const proj = genWorkspaceRepositoryId();
    const wiki = genWikiId();
    const cg = genCodeGraphId();

    expect(isWorkspaceId(proj)).toBe(false);
    expect(isWorkspaceId(wiki)).toBe(false);
    expect(isWorkspaceId(cg)).toBe(false);
    expect(isWorkspaceRepositoryId(pc)).toBe(false);
    expect(isWikiId(pc)).toBe(false);
    expect(isWikiId(proj)).toBe(false);
    expect(isCodeGraphId(pc)).toBe(false);
    expect(isCodeGraphId(proj)).toBe(false);
  });

  it("rejects malformed ids", () => {
    for (const bad of ["", "ws-", "ws-1234567", "ws-123456789", "ws-ABCDEFGH", "pc_12345678", "repo-!2345678"]) {
      expect(isWorkspaceId(bad)).toBe(false);
    }
    expect(isWorkspaceRepositoryId("repo-1234567")).toBe(false);
  });

  it("produces ids that are safe path/route segments", () => {
    // ws-/repo- ids travel through `knowledge_id` route params; they must pass the
    // same whitelist wiki-/cg- ids do.
    expect(isValidIdSegment(genWorkspaceId())).toBe(true);
    expect(isValidIdSegment(genWorkspaceRepositoryId())).toBe(true);
  });

  it("does not collide across a large sample", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(genWorkspaceId());
    expect(seen.size).toBe(2000);
  });
});
