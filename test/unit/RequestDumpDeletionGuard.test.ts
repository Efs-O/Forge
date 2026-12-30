import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

describe('request dump deletion wiring', () => {
  it('deletes a conversation’s request dumps from the permanent-delete owner', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src', 'sidebar', 'conversation', 'ConversationTabs.ts'),
      'utf8',
    );

    expect(source).toContain("import { deleteRequestDumps } from '../../sessions/requestDump';");
    const methodStart = source.indexOf('async deleteConversation');
    const methodEnd = source.indexOf('capBlockers(', methodStart);
    const method = source.slice(methodStart, methodEnd);
    expect(method).toContain('await deleteRequestDumps(id);');
    expect(method.indexOf('stopStreamingIfNeeded')).toBeLessThan(
      method.indexOf('await deleteRequestDumps(id);'),
    );
  });

  it('prunes at activation whether or not a workspace config loads', () => {
    const extension = fs.readFileSync(path.join(process.cwd(), 'src', 'extension.ts'), 'utf8');
    const bootstrap = fs.readFileSync(
      path.join(process.cwd(), 'src', 'vscode', 'configBootstrap.ts'),
      'utf8',
    );

    // activate hands the prune to bootstrapAndStart as its once-per-activation hook...
    expect(extension).toMatch(/bootstrapAndStart\([\s\S]*?pruneRequestDumpsAtActivation,?\s*\);/u);
    // ...and the started callback no longer prunes, so a held config that loads later
    // does not prune a second time.
    expect(extension).not.toMatch(/pruneRequestDumpsAtActivation\(bootstrapped/u);
    // The hook runs before the held branch and before start, on every path.
    const hookAt = bootstrap.indexOf('onActivation?.(activated?.config);');
    expect(hookAt).toBeGreaterThan(0);
    expect(hookAt).toBeLessThan(bootstrap.indexOf('enterHeldMode(context, statusBar, outcome'));
    expect(hookAt).toBeLessThan(bootstrap.indexOf('await start(outcome);'));
  });
});
