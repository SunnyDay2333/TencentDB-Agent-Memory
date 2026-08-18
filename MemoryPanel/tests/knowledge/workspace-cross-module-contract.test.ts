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

describe('Workspace cross-module contract', () => {
  it('keeps asset type, knowledge type, id prefix and injection mode aligned', () => {
    expect(read('MemoryCore/src/metadata/types.ts')).toContain('"workspace"');
    expect(read('MemoryCore/src/core/store/types.ts')).toContain('"workspace"');
    expect(read('MemoryCore/src/metadata/utils/external-asset-id.ts')).toContain('workspace: "ws"');

    const panelCommon = read('MemoryPanel/src/panel/http/routes/knowledge/common.ts');
    expect(panelCommon).toContain("ASSET_TYPE_WORKSPACE = 'workspace'");
    const allocate = read('MemoryPanel/src/panel/http/routes/knowledge/allocate-routes.ts');
    expect(allocate).toContain("injection_mode: 'tool'");

    const proxyClient = read('MemoryProxy/src/knowledge/core-client.ts');
    expect(proxyClient).toContain('it.asset_type === "workspace"');
    const proxyRenderer = read('MemoryProxy/src/injection/injectors/knowledge-tools-injector.ts');
    expect(proxyRenderer).toContain('r.type === "workspace"');

    const tools = read('MemoryKnowledge/src/routes/tools.ts');
    expect(tools).toContain('name: "search_wikis"');
    expect(tools).toContain('name: "list_repositories"');

    // The retired prototype vocabulary must not survive anywhere on the chain.
    for (const path of [
      'MemoryCore/src/metadata/types.ts',
      'MemoryCore/src/core/store/types.ts',
      'MemoryCore/src/metadata/utils/external-asset-id.ts',
      'MemoryPanel/src/panel/http/routes/knowledge/common.ts',
      'MemoryProxy/src/knowledge/core-client.ts',
      'MemoryProxy/src/injection/injectors/knowledge-tools-injector.ts',
      'MemoryKnowledge/src/routes/tools.ts',
      'MemoryKnowledge/src/store/ids.ts',
    ]) {
      const source = read(path);
      for (const retired of ['project_collection', 'project-collection', 'ProjectCollection', 'KnowledgeProject']) {
        expect(source, `${path} still mentions ${retired}`).not.toContain(retired);
      }
    }
  });
});
