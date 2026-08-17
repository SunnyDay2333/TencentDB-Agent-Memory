import { describe, it, expect } from "vitest";

import {
  genWikiId,
  genCodeGraphId,
  genProjectCollectionId,
  genKnowledgeProjectId,
  isWikiId,
  isCodeGraphId,
  isProjectCollectionId,
  isKnowledgeProjectId,
} from "./ids.js";
import { isValidIdSegment } from "../api-helpers.js";

describe("composite asset id generation", () => {
  it("generates pc- / proj- ids in the documented shape", () => {
    expect(genProjectCollectionId()).toMatch(/^pc-[0-9a-z]{8}$/);
    expect(genKnowledgeProjectId()).toMatch(/^proj-[0-9a-z]{8}$/);
  });

  it("round-trips through its own validator", () => {
    for (let i = 0; i < 50; i++) {
      expect(isProjectCollectionId(genProjectCollectionId())).toBe(true);
      expect(isKnowledgeProjectId(genKnowledgeProjectId())).toBe(true);
    }
  });

  it("keeps the four id namespaces mutually exclusive", () => {
    const pc = genProjectCollectionId();
    const proj = genKnowledgeProjectId();
    const wiki = genWikiId();
    const cg = genCodeGraphId();

    expect(isProjectCollectionId(proj)).toBe(false);
    expect(isProjectCollectionId(wiki)).toBe(false);
    expect(isProjectCollectionId(cg)).toBe(false);
    expect(isKnowledgeProjectId(pc)).toBe(false);
    expect(isWikiId(pc)).toBe(false);
    expect(isWikiId(proj)).toBe(false);
    expect(isCodeGraphId(pc)).toBe(false);
    expect(isCodeGraphId(proj)).toBe(false);
  });

  it("rejects malformed ids", () => {
    for (const bad of ["", "pc-", "pc-1234567", "pc-123456789", "pc-ABCDEFGH", "pc_12345678", "proj-!2345678"]) {
      expect(isProjectCollectionId(bad)).toBe(false);
    }
    expect(isKnowledgeProjectId("proj-1234567")).toBe(false);
  });

  it("produces ids that are safe path/route segments", () => {
    // pc-/proj- ids travel through `knowledge_id` route params; they must pass the
    // same whitelist wiki-/cg- ids do.
    expect(isValidIdSegment(genProjectCollectionId())).toBe(true);
    expect(isValidIdSegment(genKnowledgeProjectId())).toBe(true);
  });

  it("does not collide across a large sample", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(genProjectCollectionId());
    expect(seen.size).toBe(2000);
  });
});
