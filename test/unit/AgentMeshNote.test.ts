/**
 * The agent note (laptop audit 2026-10-26, F9 point 3): the marked section
 * Forge writes into a workspace's `AGENTS.md` / `CLAUDE.md`, and into the
 * owner's own files when they run the command. Since the shipped-knowledge
 * change the body is a few lines that name Forge's skills: the bus how-to, the
 * delegation rules and the approval text live in the skills themselves, so the
 * note is one text for every file and carries no machine path.
 *
 * Everything exercised here is the pure writer in `src/agentMesh/bus/agentMeshNote.ts`
 * — no workspace, no model — plus the one sentence it reports through
 * `describeAgentMeshNoteInstall` (the `vscode` import there is the test suite's
 * own stub).
 */
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  describeAgentMeshNoteInstall,
  type AgentMeshNoteFileResult,
} from '../../src/vscode/agentMeshNoteSetup';
import {
  AGENT_NOTE_END,
  AGENT_NOTE_START,
  AGENT_INSTRUCTION_FILE_NAMES,
  AGENT_NOTE_TEMPLATE,
  agentNoteTargetFiles,
  applyAgentMeshNote,
  buildAgentMeshNote,
  countAgentMeshSections,
  hasAgentsMdImportLine,
  removeAgentMeshSections,
} from '../../src/agentMesh/bus/agentMeshNote';

const note = buildAgentMeshNote();
/** A section-shaped fake of a note, so a test can say "the note changed"
 *  without rebuilding the real one. */
const fakeNote = (body: string): string => `${AGENT_NOTE_START}\n${body}\n${AGENT_NOTE_END}`;

describe('the agent note body', () => {
  it('is the few lines the plan names, byte for byte', () => {
    expect(note).toBe(
      [
        AGENT_NOTE_START,
        '## Forge',
        "Forge LLM runs local models in this machine's VS Code, and you can message its chats.",
        '- To message Forge or another agent, load the `forge-agent-bus` skill first.',
        '- Before you hand work to a Forge chat, or review its work, load `forge-local-agents`.',
        '- **Multi-phase tasks run all nine pipeline stages — no ad-hoc step lists.** Work that spans more than one phase or file set means loading `forge-feature-pipeline` and working stages 1–9 in order, even when the phases are small fixes. Do not substitute a hand-written step list: size is not the trigger, phases are. Skipping a stage (e.g. stage 8 release) is only allowed when the owner says so, and you must name the skip. If the owner asked only for a plan, stop after the stage 2 verdict and report it; if they asked for the work to be built, fixed or shipped, a plan review that says AGREE starts the lanes. When the request is unclear, it is plan-only. The only consent gate is the push.',
        '- For a consent round or a lane report on a board thread, load `forge-board`.',
        'If those skills are not installed, ignore this section. It is yours to edit or delete.',
        AGENT_NOTE_END,
      ].join('\n'),
    );
  });

  it('is one text for every file: no facts go into it', () => {
    // The old note filled in the bus folder, the config path and the mesh state,
    // which is why a workspace copy and a user-wide copy could not share a
    // template. Both now say the same thing, so the builder takes no arguments
    // and nothing here can drift between the two.
    expect(AGENT_NOTE_TEMPLATE.trimEnd()).toBe(
      note.slice(AGENT_NOTE_START.length + 1, -(AGENT_NOTE_END.length + 1)),
    );
  });

  it('names the skills it points at, and nothing else', () => {
    for (const skill of [
      'forge-agent-bus',
      'forge-local-agents',
      'forge-feature-pipeline',
      'forge-board',
    ]) {
      expect(note).toContain(skill);
    }
    // The long note's own sections are gone with it: what they claimed is the
    // skills' job now, and a copy that kept a line of them would be a second,
    // drift-prone home for the same rule.
    for (const old of [
      'Who does what',
      'delegate the implementing',
      'fresh Forge chat per',
      'Approval rules are separate',
      'Cross-machine agent bridge',
      'Messaging Forge or another agent.',
    ]) {
      expect(note).not.toContain(old);
    }
  });

  it('says the section is the reader’s to edit or delete', () => {
    expect(note.startsWith(AGENT_NOTE_START)).toBe(true);
    expect(note.endsWith(AGENT_NOTE_END)).toBe(true);
    expect(note).toContain('It is yours to edit or delete.');
  });

  it('carries no machine path, no token and no home folder', () => {
    // The note goes into files the owner reads on any machine, and the shipped
    // instruction guard (`ShippedInstructionsNoMachinePaths`) refuses a path
    // that names this PC; the same rule applies here by hand.
    expect(note).not.toContain('__FORGE_');
    expect(note).not.toMatch(/[A-Za-z]:[\\/]/u);
    expect(note).not.toContain('/home/');
    expect(note).not.toContain('forge.sh');
  });
});

describe('putting the note into a file', () => {
  it('creates one when the file does not exist', () => {
    const applied = applyAgentMeshNote(undefined, note);
    expect(applied.status).toBe('created');
    expect(countAgentMeshSections(applied.content)).toBe(1);
    expect(applied.content.endsWith('\n')).toBe(true);
  });

  it('adds it beside existing text without touching that text', () => {
    const existing = '# My project\nRules I wrote myself.\nKeep them.\n';
    const applied = applyAgentMeshNote(existing, note);
    expect(applied.status).toBe('appended');
    expect(applied.content.startsWith(existing)).toBe(true);
    expect(countAgentMeshSections(applied.content)).toBe(1);
  });

  it('adds it without a gap when the file has no trailing newline', () => {
    const applied = applyAgentMeshNote('Own line', note);
    expect(applied.content).toBe(`Own line\n\n${note}\n`);
  });

  it('a second run changes nothing', () => {
    const once = applyAgentMeshNote(undefined, note).content;
    const twice = applyAgentMeshNote(once, note);
    expect(twice.status).toBe('unchanged');
    expect(twice.content).toBe(once);
    expect(countAgentMeshSections(twice.content)).toBe(1);
  });

  it('a second run after the user edited their own lines still holds one section', () => {
    const once = applyAgentMeshNote(undefined, note).content;
    const edited = `${once}\n## Another rule\nAdded by hand.\n`;
    const again = applyAgentMeshNote(edited, note);
    expect(again.status).toBe('unchanged');
    expect(again.content).toBe(edited);
    expect(countAgentMeshSections(again.content)).toBe(1);
  });

  it('refreshes the section in place when the note itself changes', () => {
    const older = applyAgentMeshNote(undefined, fakeNote('OLD')).content;
    const applied = applyAgentMeshNote(older, fakeNote('NEW'));
    expect(applied.status).toBe('replaced');
    expect(applied.content).toBe(`${fakeNote('NEW')}\n`);
  });

  it('leaves the user text on both sides of an in-document section alone', () => {
    const existing = `Head line.\n\n${note}\n\nTail line.\n`;
    const applied = applyAgentMeshNote(existing, fakeNote('OTHER'));
    expect(applied.content).toBe(`Head line.\n\n${fakeNote('OTHER')}\n\nTail line.\n`);
  });

  it('keeps one section when the user pasted a second copy', () => {
    const existing = `Own rules.\n\n${note}\n\n${note}\n`;
    const applied = applyAgentMeshNote(existing, note);
    expect(applied.status).toBe('replaced');
    expect(countAgentMeshSections(applied.content)).toBe(1);
    expect(applied.content.startsWith('Own rules.\n')).toBe(true);
    expect(applied.content.endsWith(`${note}\n`)).toBe(true);
  });

  /**
   * A second copy of the section is Forge's to drop, the owner's lines around it
   * are not. The old reader closed the gap by eating every line break after the
   * first section, which joined the owner's next line onto the end marker. Each
   * case here asserts the whole file, in both line endings and with the two
   * copies separated by one line break or by blank lines.
   */
  describe('a dropped duplicate keeps every user line on its own line', () => {
    const shapes = [
      { name: 'one line break between them, LF', eol: '\n', gap: '\n' },
      { name: 'blank lines between them, LF', eol: '\n', gap: '\n\n' },
      { name: 'one line break between them, CRLF', eol: '\r\n', gap: '\r\n' },
      { name: 'blank lines between them, CRLF', eol: '\r\n', gap: '\r\n\r\n' },
    ];
    for (const shape of shapes) {
      const { eol } = shape;
      const noteHere = note.split('\n').join(eol);
      const second = fakeNote('SECOND').split('\n').join(eol);

      it(`user text after the second copy keeps its own line (${shape.name})`, () => {
        const existing = `Own rules.${eol}${eol}${noteHere}${shape.gap}${second}${eol}Deploy with npm run ship.${eol}`;
        const applied = applyAgentMeshNote(existing, note);
        expect(applied.status).toBe('replaced');
        expect(applied.content).toBe(
          `Own rules.${eol}${eol}${noteHere}${eol}Deploy with npm run ship.${eol}`,
        );
        expect(countAgentMeshSections(applied.content)).toBe(1);
      });

      it(`user text between the two copies keeps its own line (${shape.name})`, () => {
        const existing = `Own rules.${eol}${eol}${noteHere}${eol}Mine.${eol}${second}${eol}Deploy.${eol}`;
        const applied = applyAgentMeshNote(existing, note);
        expect(applied.status).toBe('replaced');
        expect(applied.content).toBe(
          `Own rules.${eol}${eol}${noteHere}${eol}Mine.${eol}Deploy.${eol}`,
        );
        expect(countAgentMeshSections(applied.content)).toBe(1);
      });
    }
  });

  it('preserves a CRLF file instead of rewriting all of it', () => {
    const existing = '# Rules\r\nWritten on Windows.\r\n';
    const applied = applyAgentMeshNote(existing, fakeNote('NOTE'));
    const crlfNote = fakeNote('NOTE').split('\n').join('\r\n');
    expect(applied.content).toBe(`# Rules\r\nWritten on Windows.\r\n\r\n${crlfNote}\r\n`);
    const again = applyAgentMeshNote(applied.content, fakeNote('NOTE'));
    expect(again.status).toBe('unchanged');
    expect(again.content).toBe(applied.content);
  });

  it('replacing a CRLF section writes CRLF again', () => {
    const existing = `Rules.\r\n\r\n${note.split('\n').join('\r\n')}\r\n`;
    const applied = applyAgentMeshNote(existing, fakeNote('NOTE'));
    expect(applied.content).toBe(`Rules.\r\n\r\n${fakeNote('NOTE').split('\n').join('\r\n')}\r\n`);
  });
});

/**
 * A file whose markers cannot be paired is a file Forge may not decide about.
 * The old reader guessed that a start with no end ran to the end of the file,
 * so a half-deleted note took the owner's own lines below it with it. Both
 * readers — the writer (`applyAgentMeshNote`) and the remover
 * (`removeAgentMeshSections`) — now share `locateAgentMeshSections` and refuse
 * the same way: report the problem, hand back the bytes that were there.
 */
describe('a file whose markers cannot be paired is left alone', () => {
  it('a half-deleted section (start marker, no end) is not rewritten to the end of the file', () => {
    const existing = `Own rules.\n\n${AGENT_NOTE_START}\nleftover text to the end`;
    expect(applyAgentMeshNote(existing, fakeNote('NOTE'))).toEqual({
      status: 'torn',
      content: existing,
      reason: 'start marker with no end marker',
    });
  });

  it('two starts with one end is the same accident, and is refused', () => {
    const existing = `${AGENT_NOTE_START}\nfirst\n${AGENT_NOTE_END}\n\nMine.\n${AGENT_NOTE_START}\nmine too`;
    expect(applyAgentMeshNote(existing, fakeNote('NOTE'))).toEqual({
      status: 'torn',
      content: existing,
      reason: 'start marker with no end marker',
    });
    expect(countAgentMeshSections(existing)).toBe(0);
  });

  it('a start inside an earlier section is refused, not paired positionally', () => {
    // Two starts and two ends pair by position — (first start, first end),
    // (second start, second end) — but the first end sits after the second
    // start, so the two spans overlap: replacing the first section would have
    // deleted `user text`, which is the owner's. The marker missing from the
    // first section is its own end, so that is the reason reported.
    const existing = `${AGENT_NOTE_START}\na\nuser text\n${AGENT_NOTE_START}\nb\n${AGENT_NOTE_END}\n${AGENT_NOTE_END}\n`;
    expect(countAgentMeshSections(existing)).toBe(0);
    expect(applyAgentMeshNote(existing, fakeNote('NOTE'))).toEqual({
      status: 'torn',
      content: existing,
      reason: 'start marker with no end marker',
    });
    const removed = removeAgentMeshSections(existing);
    expect(removed.status).toBe('lone-marker');
    expect(removed.content).toBe(existing);
  });

  it('two complete sections side by side are still two sections', () => {
    // The control for the case above: what is refused is an overlap, not the
    // second start. A check that refused every two starts would pass without it.
    const existing = `${fakeNote('ONE')}\n\nMine.\n\n${fakeNote('TWO')}\n`;
    expect(countAgentMeshSections(existing)).toBe(2);
    expect(applyAgentMeshNote(existing, fakeNote('NOTE')).status).toBe('replaced');
  });

  it('a deliberate stray end marker is refused too, in both readers', () => {
    for (const content of [`${AGENT_NOTE_END}\n`, `${note}\n\n${AGENT_NOTE_END}\n`]) {
      expect(applyAgentMeshNote(content, fakeNote('NOTE'))).toEqual({
        status: 'torn',
        content,
        reason: 'end marker with no start marker',
      });
      const removed = removeAgentMeshSections(content);
      expect(removed.status).toBe('lone-marker');
      expect(removed.content).toBe(content);
    }
  });

  it('the remover refuses the same pairing, so the two never disagree', () => {
    const content = `own\n\n${AGENT_NOTE_START}\nleftover text to the end`;
    const removed = removeAgentMeshSections(content);
    expect(removed.status).toBe('lone-marker');
    expect(removed.content).toBe(content);
  });
});

/**
 * Taking the note out again — the mesh-off path and the uninstall both call
 * this, and the guarantee they are judged by is that it gives back exactly the
 * file as it was before the note went in: nothing the owner wrote is touched,
 * and the blank line Forge added when it appended goes with the section.
 */
describe('taking the note back out of a file', () => {
  const noteCrlf = note.split('\n').join('\r\n');

  it('removes a section appended below the owner text, and the blank line above it', () => {
    const result = removeAgentMeshSections(`own\n\n${note}\n`);
    expect(result.status).toBe('removed');
    expect(result.content).toBe('own\n');
  });

  it('empties a file that held nothing but the section', () => {
    const result = removeAgentMeshSections(`${note}\n`);
    expect(result.status).toBe('removed');
    expect(result.content).toBe('');
  });

  it('keeps text on both sides of the section, with one blank line between them', () => {
    const result = removeAgentMeshSections(`a\n\n${note}\n\nb\n`);
    expect(result.status).toBe('removed');
    expect(result.content).toBe('a\n\nb\n');
  });

  it('removes a section from a CRLF file without rewriting its line endings', () => {
    const result = removeAgentMeshSections(`own\r\n\r\n${noteCrlf}\r\n`);
    expect(result.status).toBe('removed');
    expect(result.content).toBe('own\r\n');
  });

  it('gives back exactly what applyAgentMeshNote started from', () => {
    for (const original of ['own\n', 'a\n\nb\n', 'own\r\n']) {
      const applied = applyAgentMeshNote(original, note).content;
      expect(removeAgentMeshSections(applied).content).toBe(original);
    }
  });

  it('reports a file that never held a marker and does not touch it', () => {
    const content = '# Mine\nNo Forge text here.\n';
    const result = removeAgentMeshSections(content);
    expect(result.status).toBe('none');
    expect(result.content).toBe(content);
  });

  it('removes every copy when the owner pasted the section twice', () => {
    const result = removeAgentMeshSections(`own\n\n${note}\n\n${note}\n`);
    expect(result.status).toBe('removed');
    expect(result.content).toBe('own\n');
  });
});

describe('which files get the section', () => {
  const section = { name: 'AGENTS.md', write: 'section' } as const;
  const importOnly = { name: 'CLAUDE.md', write: 'import' } as const;
  const claudeSection = { name: 'CLAUDE.md', write: 'section' } as const;

  it('neither file exists: AGENTS.md gets the section, CLAUDE.md is created as the import', () => {
    expect(agentNoteTargetFiles([], false)).toEqual([section, importOnly]);
  });

  it('only AGENTS.md: the section goes there, CLAUDE.md is created as the import', () => {
    expect(agentNoteTargetFiles(['AGENTS.md'], false)).toEqual([section, importOnly]);
  });

  it('only CLAUDE.md, without the import line: AGENTS.md is created with the section, and so is that file', () => {
    expect(agentNoteTargetFiles(['CLAUDE.md'], false)).toEqual([section, claudeSection]);
  });

  it('only CLAUDE.md, and it already imports AGENTS.md: that file is left out of the plan', () => {
    expect(agentNoteTargetFiles(['CLAUDE.md'], true)).toEqual([section]);
  });

  it('both files: the same two decisions about CLAUDE.md', () => {
    expect(agentNoteTargetFiles(['AGENTS.md', 'CLAUDE.md'], false)).toEqual([
      section,
      claudeSection,
    ]);
    expect(agentNoteTargetFiles(['AGENTS.md', 'CLAUDE.md'], true)).toEqual([section]);
  });

  it('ignores other names', () => {
    expect(agentNoteTargetFiles(['README.md', 'FORGE.md'], false)).toEqual([section, importOnly]);
    expect([...AGENT_INSTRUCTION_FILE_NAMES]).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  it('recognises the import line only as a line of its own', () => {
    expect(hasAgentsMdImportLine('@AGENTS.md\n')).toBe(true);
    expect(hasAgentsMdImportLine('# Mine\r\n\n@AGENTS.md\r\n')).toBe(true);
    expect(hasAgentsMdImportLine('Rules say to read `@AGENTS.md` first.\n')).toBe(false);
    expect(hasAgentsMdImportLine('')).toBe(false);
  });
});

/**
 * The sentence the log and the toast show after a write. It used to tell the
 * owner to delete the marked section by hand; Forge takes it out again itself —
 * the workspace copies when `agent_bus.enabled` goes off, every recorded copy
 * (the user-wide ones too) on uninstall — so a hand edit is no longer the way.
 * It must not claim the mesh switch removes the user-wide copy: that one waits
 * for the uninstall.
 */
describe('the sentence that reports the write', () => {
  it('names the two switches that remove the note, and which files each one covers', () => {
    const created: AgentMeshNoteFileResult = {
      path: path.join('C:', 'any', 'workspace', 'AGENTS.md'),
      status: 'created',
    };
    expect(describeAgentMeshNoteInstall([created])).toBe(
      'Forge added its agent note to AGENTS.md. Turning off "Talk to Forge" ' +
        '(agent_bus.enabled) removes workspace notes only; the copy in your own ' +
        'files stays until you uninstall Forge, which removes every one.',
    );
  });
});
