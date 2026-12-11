/**
 * The store page must not tell a reader that Forge leaves their instruction
 * files alone, and must not promise more than it does.
 *
 * Phase A row C2: `README.md` said "Nothing needs to go into Claude's memory or
 * a user's `AGENTS.md` … Forge never edits either file" and called the agent
 * note an optional paragraph a user may add. It was not optional, and Forge did
 * edit those files. Since the shipped-knowledge change the note is a few lines
 * that name Forge's skills, and nothing writes one at startup: the AI setup
 * agent asks first (`AI_SETUP.md` question 13), and the two palette commands —
 * `Forge: Set Up Agent Note` (a workspace) and `Forge: Add Agent Note to My
 * User Files` (the owner's own files) — are what write it. A start only
 * refreshes a section that is already inside its markers
 * (`src/vscode/agentMeshNoteSetup.ts` `planNoteInstall`, `refreshAgentMeshNote`).
 *
 * This is a pin, not a general doc checker: `DocClaimsDrift.test.ts` already
 * compares README's slash table, its tool names and its `forge.*` keys against
 * code. The point here is that the ownership claim cannot quietly flip back,
 * in either direction.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_NOTE_END,
  AGENT_NOTE_START,
  buildAgentMeshNote,
} from '../../src/agentMesh/bus/agentMeshNote';

const readme = fs.readFileSync(path.join(__dirname, '..', '..', 'README.md'), 'utf8');
/** Prose claims are matched against this so a re-wrapped sentence cannot break
 *  a pin, or let a claim hide behind a line break. */
const flat = readme.replace(/\s+/gu, ' ');

describe('the store page tells the truth about the agent note', () => {
  it('names the marked section Forge writes', () => {
    expect(readme).toContain(AGENT_NOTE_START);
    expect(readme).toContain(AGENT_NOTE_END);
    expect(flat).toMatch(/Forge's note goes into a marked section/);
    // The refresh is part of the same claim: a reader told the section is kept
    // current must also learn it is only kept current once it is there.
    expect(flat).toMatch(/a Forge start keeps the text inside those two comment lines current/);
  });

  it('quotes the note exactly as Forge writes it', () => {
    // The old page quoted the long note that shipped before this change, which
    // is the kind of stale text nothing caught. The quote is compared against
    // what the builder really renders, markers included.
    const quoted = buildAgentMeshNote()
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    expect(readme).toContain(quoted);
  });

  it('points at the commands that write the note', () => {
    expect(flat).toContain('Set Up Agent Note');
    expect(flat).toContain('Add Agent Note to My User Files');
  });

  it('does not claim a start writes the note', () => {
    // The sentence this replaces said the first start in a workspace with
    // `agent_bus` on installs the section. A start now refreshes only what is
    // already there, so that claim must not come back.
    expect(flat).not.toMatch(/first start in a workspace/u);
    expect(flat).not.toMatch(/start[^.]{0,60}(installs|writes) (the note|it) /u);
  });

  it('does not claim Forge never edits AGENTS.md or CLAUDE.md', () => {
    expect(readme).not.toMatch(/Forge never edits (either file|`?AGENTS\.md`?|`?CLAUDE\.md`?)/);
    // The section is not "optional": the owner who says yes gets it, so the word
    // "optional" must not sit next to the note either.
    expect(readme).not.toMatch(/add this optional note/);
  });
});
