import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentLink } from '../../src/agentMesh/links/chatAgentLinks';
import {
  describeLinkedSessionLiveness,
  LINKED_SESSION_STALE_MS,
} from '../../src/agentMesh/links/linkedSessionLiveness';

/**
 * The line a chat reads before it asks whether its linked session is live:
 * answered from the Claude registry (`~/.claude/sessions`) and the transcript
 * store (`~/.claude/projects`), never from a disk search the chat runs itself.
 * Every case uses a home path with a space in it and an injected `now`, so no
 * test sleeps and no test depends on the developer's real `~/.claude`.
 */

const SESSION_ID = '68d4145b-1b40-4bd8-a7c7-c8218d6f2eb8';
const MINUTE_MS = 60_000;

let root = '';

function claudeLink(sessionId: string = SESSION_ID): AgentLink {
  return {
    kind: 'claude',
    sessionId,
    cwd: 'N:\\vs code apps\\Forge',
    title: 'Teacher chat session',
    linkedAt: 1,
    lastUsedAt: 2,
    origin: 'user-set',
  };
}

/** A home whose path contains a space: the lookups must not assume a clean path. */
function makeHome(): string {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-liveness-'));
  const home = path.join(root, 'home with space');
  fs.mkdirSync(home);
  return home;
}

/** A project folder named like the slug of a lower-case drive directory. */
function writeTranscript(home: string, sessionId: string, mtimeMs: number): void {
  const dir = path.join(home, '.claude', 'projects', 'n--vs code apps-forge');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({ cwd: 'N:\\vs code apps\\Forge', type: 'user', message: { content: 'hi' } })}\n`,
  );
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
}

/** A registry entry whose pid is this test process, so `pidAlive` is true. */
function writeRegistryEntry(home: string, sessionId: string): void {
  const dir = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId, cwd: 'N:\\vs code apps\\Forge', startedAt: 1 }),
  );
}

beforeEach(() => {
  root = '';
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('linked-session liveness', () => {
  it('reports live with the last write when the session process is registered', async () => {
    const home = makeHome();
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    writeRegistryEntry(home, SESSION_ID);
    writeTranscript(home, SESSION_ID, now - 3 * MINUTE_MS);
    const result = await describeLinkedSessionLiveness('claude', claudeLink(), { home, now });
    expect(result.state).toBe('live');
    expect(result.line).toBe('live: session process running; transcript written 3 min ago');
  });

  it('reports live from a fresh transcript with no process, naming the headless resume', async () => {
    const home = makeHome();
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    writeTranscript(home, SESSION_ID, now - 5 * MINUTE_MS);
    const result = await describeLinkedSessionLiveness('claude', claudeLink(), { home, now });
    expect(result.state).toBe('live');
    expect(result.line).toContain('transcript written 5 min ago');
    expect(result.line).toContain('resumes it headlessly');
  });

  it('reports live when the process runs but the transcript has not landed yet', async () => {
    const home = makeHome();
    writeRegistryEntry(home, SESSION_ID);
    const result = await describeLinkedSessionLiveness('claude', claudeLink(), {
      home,
      now: Date.UTC(2026, 11, 19, 12, 0, 0),
    });
    expect(result.state).toBe('live');
    expect(result.line).toContain('no transcript found under ~/.claude/projects');
  });

  it('reports stale past the threshold with the last-written date and the do-nothing-next line', async () => {
    const home = makeHome();
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    writeTranscript(home, SESSION_ID, now - 2 * 60 * MINUTE_MS);
    const result = await describeLinkedSessionLiveness('claude', claudeLink(), { home, now });
    expect(result.state).toBe('stale');
    expect(result.line).toContain('last written 2 h ago');
    expect(result.line).toContain('resumes it headlessly');
    expect(result.line).toContain('do not search the filesystem');
  });

  it('reports missing when this machine never ran the session, and says what to do', async () => {
    const home = makeHome();
    const result = await describeLinkedSessionLiveness('claude', claudeLink(), {
      home,
      now: Date.UTC(2026, 11, 19, 12, 0, 0),
    });
    expect(result.state).toBe('missing');
    expect(result.line).toContain('never ran it');
    expect(result.line).toContain('ask the owner to re-link');
    expect(result.line).toContain('do not search the filesystem');
  });

  it('treats a transcript just inside the threshold as live and just past it as stale', async () => {
    const home = makeHome();
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    // Margins of whole minutes, never 1 ms: a filesystem clock must not move
    // the verdict across the boundary.
    writeTranscript(home, SESSION_ID, now - (LINKED_SESSION_STALE_MS - 2 * MINUTE_MS));
    const inside = await describeLinkedSessionLiveness('claude', claudeLink(), { home, now });
    expect(inside.state).toBe('live');

    writeTranscript(
      home,
      '11111111-1111-4111-8111-111111111111',
      now - (LINKED_SESSION_STALE_MS + 2 * MINUTE_MS),
    );
    const outside = await describeLinkedSessionLiveness(
      'claude',
      claudeLink('11111111-1111-4111-8111-111111111111'),
      { home, now },
    );
    expect(outside.state).toBe('stale');
  });

  it('reads a transcript stamped ahead of the clock as just now, never a negative age', async () => {
    const home = makeHome();
    const now = Date.UTC(2026, 11, 19, 12, 0, 0);
    writeTranscript(home, SESSION_ID, now + MINUTE_MS);
    const result = await describeLinkedSessionLiveness('claude', claudeLink(), { home, now });
    expect(result.state).toBe('live');
    expect(result.line).toContain('just now');
  });

  it('answers unknown for every agent without a local store, and never guesses', async () => {
    const home = makeHome();
    // A transcript that exists for the very id: if the lookup ran for codex it
    // would find it, so `unknown` proves the short-circuit, not an empty store.
    const codexLink: AgentLink = { ...claudeLink(), kind: 'codex', sessionId: '019b-codex-thread' };
    writeTranscript(home, codexLink.sessionId, Date.UTC(2026, 11, 19, 11, 57, 0));
    const result = await describeLinkedSessionLiveness('codex', codexLink, {
      home,
      now: Date.UTC(2026, 11, 19, 12, 0, 0),
    });
    expect(result.state).toBe('unknown');
    expect(result.line).toContain('liveness unknown');
    expect(result.line).toContain('do not search the disk for it');
  });
});
