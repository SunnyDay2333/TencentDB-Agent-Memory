/**
 * Cross-package spelling contract for the composite knowledge asset.
 *
 * These four strings cross HTTP/database/package boundaries and cannot be inferred
 * by TypeScript across the monorepo. A spelling drift otherwise passes each package's
 * isolated tests and only breaks at runtime in Proxy injection.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('Project Collection cross-module contract', () => {
  it('keeps asset type, knowledge type, id prefix and injection mode aligned', () => {
    expect(read('MemoryCore/src/metadata/types.ts')).toContain('"project_collection"');
    expect(read('MemoryCore/src/core/store/types.ts')).toContain('"project-collection"');
    expect(read('MemoryCore/src/metadata/utils/external-asset-id.ts')).toContain('project_collection: "pc"');

    const panelCommon = read('MemoryPanel/src/panel/http/routes/knowledge/common.ts');
    expect(panelCommon).toContain("ASSET_TYPE_PROJECT_COLLECTION = 'project_collection'");
    const allocate = read('MemoryPanel/src/panel/http/routes/knowledge/allocate-routes.ts');
    expect(allocate).toContain("injection_mode: 'tool'");

    const proxyClient = read('MemoryProxy/src/knowledge/core-client.ts');
    expect(proxyClient).toContain('it.asset_type === "project_collection"');
    const proxyRenderer = read('MemoryProxy/src/injection/injectors/knowledge-tools-injector.ts');
    expect(proxyRenderer).toContain('r.type === "project-collection"');

    const tools = read('MemoryKnowledge/src/routes/tools.ts');
    expect(tools).toContain('name: "search_wikis"');
  });
});
