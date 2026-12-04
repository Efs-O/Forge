import { describe, expect, it } from 'vitest';
import { getBuiltinDenyList } from '../../src/tools/DenyList';
import { describeDeletedTrackedFile } from '../../src/tools/gitTrackedStatus';
import {
  ownerOnlyInstruction,
  ownerOnlyToolRefusal,
  type OwnerOnlyHit,
} from '../../src/tools/ownerPaths';
import { formatPathMiss } from '../../src/tools/pathMissText';
import { refuseOversize } from '../../src/tools/readFileGuards';
import { makeEditFileTool } from '../../src/tools/editFileTool';
import { makeApplyLineEditsTool } from '../../src/tools/structuredEditTool';

/**
 * Every refusal that points at a tool the default offer no longer holds has to
 * name a route the model can actually take.
 *
 * Hidden tools are dropped from the request (`src/sidebar/turn/turnToolDefinitions.ts`), so
 * after phase 1 moved `move_file`, `restore_file`, `apply_line_edits`, `list_directory`,
 * `find_files` and `grep_search` into the `files` group, a refusal that says only "use
 * find_files" sends the model to a tool it cannot call. Each such text must either name
 * the shell route (`rg`, `git`, `ls`) or say `load_tool_group` with `"files"` first.
 *
 * The texts are built here through their real builders, not copied: a reword that drops
 * the route fails this test rather than shipping.
 */

const HIDDEN_TOOLS = [
  'move_file',
  'restore_file',
  'apply_line_edits',
  'list_directory',
  'find_files',
  'grep_search',
] as const;

/** The shell commands that answer the same question the hidden tool would. `git
 * checkout -- <path>` is NOT one: the deny list's "git checkout/restore discarding
 * work" rule refuses it, so a refusal naming it would send the model into a second
 * refusal (caught in review, 2026-11-28). */
const SHELL_ROUTES = ['rg', 'ls'];
const REFUSED_ROUTES = ['git checkout', 'git restore'];

function assertHasAnActableRoute(text: string, label: string): void {
  const named = HIDDEN_TOOLS.filter((tool) => text.includes(tool));
  if (named.length === 0) return;
  const namesTheGroup = /load_tool_group.{0,60}"files"/.test(text);
  const namesTheShell = SHELL_ROUTES.some((route) => text.includes(route));
  for (const refused of REFUSED_ROUTES)
    expect(text.includes(refused), `${label} names the refused route ${refused}: ${text}`).toBe(
      false,
    );
  expect(
    namesTheGroup || namesTheShell,
    `${label} names ${named.join(', ')} and neither the shell route nor load_tool_group "files": ${text}`,
  ).toBe(true);
}

const OWNER_HIT: OwnerOnlyHit = {
  supplied: '~/.forge/policy.yaml',
  target: '/home/user/.forge/policy.yaml',
  root: '~/.forge',
};

async function thrownText(run: () => unknown | Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('the call that was expected to refuse succeeded instead');
}

describe('a refusal never points at a tool the default offer hides (phase 1 task 7)', () => {
  it('every deny-list alternative that names a hidden tool names a route', () => {
    const rules = getBuiltinDenyList();
    expect(rules.length).toBeGreaterThan(0);
    const namingHidden = rules.filter((rule) =>
      HIDDEN_TOOLS.some((tool) => rule.alternative.includes(tool)),
    );
    // At least the checkout and reset rules name `restore_file`, so the check has
    // something to look at; if it drops to zero the deny list changed shape.
    expect(namingHidden.length).toBeGreaterThan(0);
    for (const rule of namingHidden)
      assertHasAnActableRoute(rule.alternative, `deny rule "${rule.description}"`);
  });

  it('the git-checkout refusal names a route back to the committed tree', () => {
    const checkout = getBuiltinDenyList().find(
      (rule) => rule.description === 'git checkout/restore discarding work',
    );
    expect(checkout?.alternative).toBeDefined();
    assertHasAnActableRoute(checkout!.alternative, 'the git-checkout refusal');
    // The delete result that tells the model a tracked file was lost is the other
    // git-awareness text of the same family.
    assertHasAnActableRoute(
      describeDeletedTrackedFile('tracked', 'src/lost.ts'),
      'the deleted-tracked-file note',
    );
    // An untracked file carries no warning, so nothing to check.
    expect(describeDeletedTrackedFile('untracked', 'src/lost.ts')).toBe('');
  });

  it('the owner-only refusals name a way to read the file', async () => {
    assertHasAnActableRoute(ownerOnlyInstruction(), 'the shell owner-only instruction');
    assertHasAnActableRoute(
      ownerOnlyToolRefusal('write_file', OWNER_HIT),
      'the file-tool owner-only refusal',
    );
  });

  it('the read_file oversize refusal names a route that works on the file', async () => {
    const text = await thrownText(() =>
      refuseOversize('/work/big.bin', 60 * 1024 * 1024 + 1, '.bin', 1024),
    );
    assertHasAnActableRoute(text, 'the oversize read refusal');
  });

  it('the shared path-miss refusals name a way to find the file', async () => {
    const missing = await thrownText(async () => {
      throw new Error(
        formatPathMiss('read_file', 'src/gone.ts', new Error('ENOENT: no such file'), '/work'),
      );
    });
    assertHasAnActableRoute(missing, 'the missing-path refusal');
    const directory = formatPathMiss(
      'read_file',
      'src',
      new Error('EISDIR: illegal operation on a directory, read'),
      '/work',
    );
    assertHasAnActableRoute(directory, 'the is-a-directory refusal');
  });

  it('edit_file and apply_line_edits name a way to find the file they could not open', async () => {
    const edit = await thrownText(() =>
      makeEditFileTool().handler({
        file_path: 'definitely-not-here-4a17.txt',
        old_string: 'a',
        new_string: 'b',
      }),
    );
    assertHasAnActableRoute(edit, 'the edit_file missing-file refusal');
    const lineEdits = await thrownText(() =>
      makeApplyLineEditsTool().handler({
        path: 'definitely-not-here-4a17.txt',
        operations: [{ start_line: 1, end_line: 1, expected_text: 'a', replacement_text: 'b' }],
      }),
    );
    assertHasAnActableRoute(lineEdits, 'the apply_line_edits missing-file refusal');
  });
});
