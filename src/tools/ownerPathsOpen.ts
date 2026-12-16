import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { realPathOfNearestAncestor } from '../util/realPath';
import { pathApiFor } from '../util/drivePath';
import { POLICY_FILENAME } from '../config/PolicyLoader';
import { normalizePathForMatch } from './secretPaths';
import type { OwnerOnlySet } from './ownerPaths';

/** Built-in file-tool roots that the owner may edit without a config entry. */
export function openForgeFileRoots(home: string = os.homedir()): readonly string[] {
  return [path.join(home, '.forge', 'memories'), path.join(home, '.forge', 'skills')];
}

/** One line, in the owner's words, saying why a skill write is on a card. It goes
 *  on the card as its reason and into an unattended refusal unchanged, so the
 *  owner reads the same sentence on both surfaces. */
export const SKILL_WRITE_REASON =
  'This writes a Forge skill file under ~/.forge/skills. CLI agents later run skill scripts with full permissions, so every skill write needs your approval, also in Clanker mode.';

/** One line, in the owner's words, saying why a policy write is on a card. It goes
 *  on the card as its reason and into an unattended refusal unchanged, so the
 *  owner reads the same sentence on both surfaces. */
export const POLICY_WRITE_REASON =
  "This writes ~/.forge/policy.yaml, which holds the agent's own guards (permissions, language, servers). Every policy write needs your approval, also in Clanker mode.";

/** The rule the model gets when the owner REJECTS a policy edit, word for word.
 *  It also rides in `ownerOnlyInstruction()` and the owner-only refusal for the
 *  file, so every surface that touches `policy.yaml` names the sanctioned route. */
export const POLICY_EDIT_RULE =
  "Change policy.yaml only with edit_file; the owner approves every edit. Never write it through a script, the shell or any other tool. If the owner rejects the edit, stop and ask; don't look for another way.";

/** Which of the two open areas a target sits in, if either. */
type OpenForgeArea = 'memories' | 'skills';

/** Whether a ~/.forge target is one of the two owner-approved editable areas. */
export function isOpenForgeWriteTarget(target: string, set: OwnerOnlySet): boolean {
  return openForgeAreaOf(target, set) !== undefined;
}

/** Whether this target belongs to the skills area alone. Skills stay open to the
 *  file tools (the owner edits them without a config entry), but each write is
 *  asked for on a card in every mode: a skill's own scripts are later run by CLI
 *  agents with full permissions, so the owner is the only thing that should
 *  decide a skill changed. */
export function isForgeSkillsWriteTarget(target: string, set: OwnerOnlySet): boolean {
  return openForgeAreaOf(target, set) === 'skills';
}

/** Whether `target` IS the policy file itself — the one sanctioned EXACT-FILE
 *  exception beside the two open folders, deliberately not in `openForgeFileRoots`
 *  (that lists folders). Only the file-tool edit guard and the policy card ask
 *  this, and only for `edit_file`: create, delete and a whole-file `write_file`
 *  stay refused, because `config.yaml`'s openness keys on this file's existence, so
 *  an agent that could create or delete it could also reopen or re-close
 *  `config.yaml` itself. Matches the supplied spelling AND the real path, and
 *  only when the file exists. */
export function isPolicyEditTarget(target: string, set: OwnerOnlySet): boolean {
  const policy = policyPathFor(set);
  if (!policy) return false;
  const normalizedTarget = normalizePathForMatch(target, set.platform);
  // Fixture paths model another OS and have no meaningful disk identity here.
  if (set.platform !== process.platform) {
    return normalizedTarget === policy && fs.existsSync(policy);
  }
  // The text answer first: the supplied spelling may BE the policy file.
  if (normalizedTarget === policy) return fs.existsSync(policy);
  // Then the disk answer: `resolveWorkspacePath` realpaths a path before it
  // reaches containment, and an 8.3 short name (`C:/Users/EFSOOF~1/...`) against
  // the long form (`C:/Users/efso office/...`) fails a bare string compare — the
  // same file, two spellings. Realpath BOTH sides so the containment check and
  // the wall agree on which file the call names.
  if (!fs.existsSync(policy)) return false;
  try {
    const realPolicy = realSpellingOf(policy, set.platform);
    const realTarget = realSpellingOf(target, set.platform);
    return Boolean(realPolicy && realTarget && realPolicy === realTarget);
  } catch {
    return false;
  }
}

/** The same question asked of the process's own home, with no roots — for the
 *  containment check, which has no owner set of its own. The open areas are
 *  built in, not configured, so the policy file is too. */
export function isPolicyFileOnDisk(target: string): boolean {
  return isPolicyEditTarget(target, {
    roots: [],
    home: os.homedir(),
    platform: process.platform,
  });
}

/** The policy path this set names, resolved for matching. */
function policyPathFor(set: OwnerOnlySet): string | undefined {
  const api = pathApiFor(set.platform);
  const resolved = set.policyPath ?? path.join(set.home, '.forge', POLICY_FILENAME);
  return normalizePathForMatch(api.resolve(resolved), set.platform);
}

/** One path real-pathed and normalized, the same way `openForgeAreaOf` does it. */
function realSpellingOf(value: string, platform: NodeJS.Platform): string | undefined {
  let real = realPathOfNearestAncestor(path.resolve(value));
  if (real.startsWith('\\\\?\\UNC\\')) real = `\\\\${real.slice(8)}`;
  else if (real.startsWith('\\\\?\\')) real = real.slice(4);
  return normalizePathForMatch(real, platform);
}

/** The area test, run once on the supplied spelling and again on the real path. */
function openForgeAreaOf(target: string, set: OwnerOnlySet): OpenForgeArea | undefined {
  const api = pathApiFor(set.platform);
  const forge = normalizePathForMatch(api.join(set.home, '.forge'), set.platform);
  if (!forge || !isWithin(target, forge)) return undefined;
  const memories = `${forge}/memories`;
  const skills = `${forge}/skills`;
  const area = openTextAreaOf(target, memories, skills);
  if (area === undefined) return undefined;

  // Fixture paths model another OS and have no meaningful disk identity here.
  if (set.platform !== process.platform) return area;
  try {
    let real = realPathOfNearestAncestor(path.resolve(target));
    if (real.startsWith('\\\\?\\UNC\\')) real = `\\\\${real.slice(8)}`;
    else if (real.startsWith('\\\\?\\')) real = real.slice(4);
    const normalizedReal = normalizePathForMatch(real, set.platform);
    const realForge = realPathOfNearestAncestor(path.resolve(forge));
    const normalizedForge = normalizePathForMatch(realForge, set.platform);
    if (!normalizedReal || !normalizedForge || !isWithin(normalizedReal, normalizedForge))
      return undefined;
    return openTextAreaOf(
      normalizedReal,
      `${normalizedForge}/memories`,
      `${normalizedForge}/skills`,
    );
  } catch {
    return undefined;
  }
}

function openTextAreaOf(
  target: string,
  memories: string,
  skills: string,
): OpenForgeArea | undefined {
  if (isWithin(target, skills) && target !== skills) return 'skills';
  if (!isWithin(target, memories)) return undefined;
  const relative = target.slice(memories.length).replace(/^\//u, '');
  const segments = relative.split('/');
  const isMemoryFile =
    segments.length === 2 && Boolean(segments[0]) && segments[1].toLowerCase().endsWith('.md');
  return isMemoryFile ? 'memories' : undefined;
}

function isWithin(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}/`);
}
