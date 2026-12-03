import * as esbuild from 'esbuild';
import { mkdirSync } from 'fs';

/** Build the standalone node ESM bundle that Forge installs under ~/.forge. */
export async function buildAgentMeshMcp() {
  mkdirSync('.forge/tmp', { recursive: true });
  await esbuild.build({
    entryPoints: ['src/agentMesh/mcp/forgeMeshMcp.ts'],
    outfile: '.forge/tmp/forge-mesh-mcp.mjs.txt',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: false,
  });
}
