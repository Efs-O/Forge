import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ReplyCohorts,
  assertReplyCohort,
  REPLY_COHORT_VERSION,
} from '../../src/agentMesh/links/replyCohorts';
import type { PendingAgentReply } from '../../src/agentMesh/links/pendingAgentReplies';

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const idA = '00000000-0000-4000-8000-00000000000a';
const idB = '00000000-0000-4000-8000-00000000000b';

function record(exchangeId: string, change: Partial<PendingAgentReply> = {}): PendingAgentReply {
  return {
    exchangeId,
    sender: { kind: 'claude', sessionId: '00000000-0000-4000-8000-000000000101', title: 'Lane' },
    conversationId: 'chat-1',
    workspace: '/workspace',
    ownerPid: 90_001,
    createdAt: 10_000,
    state: 'admitted',
    ...change,
  };
}

function store(root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-reply-cohorts-'))) {
  temporaryRoots.push(root);
  return { root, cohorts: new ReplyCohorts(root, () => 10_000, 90_001) };
}

const end = { kind: 'completed' as const, finalText: 'an answer' };

describe('the reply-cohort store', () => {
  it('writes one whole snapshot per settlement and reads it back unchanged', () => {
    const { root, cohorts } = store();
    const members = [record(idA), record(idB)];

    const cohort = cohorts.create({ members, chatTitle: 'Review chat', end });

    expect(cohort.version).toBe(REPLY_COHORT_VERSION);
    expect(cohort.phase).toBe('expanding');
    expect(cohort.ownerPid).toBe(90_001);
    expect(cohort.workspace).toBe('/workspace');
    expect(cohort.conversationId).toBe('chat-1');
    expect(fs.readdirSync(path.join(root, 'reply-cohorts'))).toEqual([`${cohort.cohortId}.json`]);
    expect(cohorts.list()).toEqual([cohort]);
    // The member snapshots are the records themselves, not a summary of them.
    expect(cohort.members.map((member) => member.pending)).toEqual(members);
  });

  it('gives separate settlements separate ids even when the members and answer match', () => {
    const { cohorts } = store();
    const members = [record(idA), record(idB)];

    const first = cohorts.create({ members, chatTitle: 'Review chat', end });
    const second = cohorts.create({ members, chatTitle: 'Review chat', end });

    expect(second.cohortId).not.toBe(first.cohortId);
    expect(
      cohorts
        .list()
        .map((cohort) => cohort.cohortId)
        .sort(),
    ).toEqual([first.cohortId, second.cohortId].sort());
  });

  it('refuses a settlement that mixes chats, sender sessions or workspaces', () => {
    const { cohorts } = store();
    expect(() =>
      cohorts.create({
        members: [record(idA), record(idB, { conversationId: 'chat-2' })],
        chatTitle: 'Review chat',
        end,
      }),
    ).toThrow('mixes chats or sender sessions');
    expect(() =>
      cohorts.create({
        members: [
          record(idA),
          record(idB, {
            sender: {
              kind: 'claude',
              sessionId: '00000000-0000-4000-8000-000000000202',
              title: 'Other',
            },
          }),
        ],
        chatTitle: 'Review chat',
        end,
      }),
    ).toThrow('mixes chats or sender sessions');
    expect(() =>
      cohorts.create({
        members: [record(idA), record(idB, { workspace: '/other' })],
        chatTitle: 'Review chat',
        end,
      }),
    ).toThrow('mixes chats or sender sessions');
    expect(cohorts.list()).toEqual([]);
  });

  it('refuses a settlement with no members', () => {
    const { cohorts } = store();
    expect(() => cohorts.create({ members: [], chatTitle: 'Review chat', end })).toThrow(
      'at least one member',
    );
  });

  it('refuses a snapshot whose filename is not its cohort id', () => {
    const { root, cohorts } = store();
    const cohort = cohorts.create({ members: [record(idA)], chatTitle: 'Review chat', end });
    fs.renameSync(
      path.join(root, 'reply-cohorts', `${cohort.cohortId}.json`),
      path.join(root, 'reply-cohorts', '00000000-0000-4000-8000-00000000000c.json'),
    );

    expect(() => cohorts.list()).toThrow('filename does not match cohort');
  });

  it('refuses a member whose record names another exchange', () => {
    const { root, cohorts } = store();
    const cohort = cohorts.create({ members: [record(idA)], chatTitle: 'Review chat', end });
    const file = path.join(root, 'reply-cohorts', `${cohort.cohortId}.json`);
    const broken = JSON.parse(fs.readFileSync(file, 'utf8'));
    broken.members[0].pending.exchangeId = idB;
    fs.writeFileSync(file, `${JSON.stringify(broken)}\n`);

    expect(() => cohorts.list()).toThrow('carries exchange');
  });

  it('refuses a snapshot that lists the same member twice', () => {
    const { root, cohorts } = store();
    const cohort = cohorts.create({ members: [record(idA)], chatTitle: 'Review chat', end });
    const file = path.join(root, 'reply-cohorts', `${cohort.cohortId}.json`);
    const duplicated = JSON.parse(fs.readFileSync(file, 'utf8'));
    duplicated.members.push(duplicated.members[0]);
    fs.writeFileSync(file, `${JSON.stringify(duplicated)}\n`);

    expect(() => cohorts.list()).toThrow('lists member');
  });

  it.each([
    { name: 'version', change: { version: 2 } },
    { name: 'phase', change: { phase: 'settled' } },
    { name: 'chat title', change: { chatTitle: '' } },
    { name: 'turn end kind', change: { end: { kind: 'timed-out' } } },
    { name: 'unknown field', change: { extra: true } },
  ])('refuses a snapshot with a bad $name field', ({ change }) => {
    const value = {
      version: REPLY_COHORT_VERSION,
      cohortId: '00000000-0000-4000-8000-00000000000d',
      ownerPid: 90_001,
      createdAt: 10_000,
      workspace: '/workspace',
      conversationId: 'chat-1',
      chatTitle: 'Review chat',
      end,
      phase: 'expanding',
      members: [{ exchangeId: idA, pending: record(idA) }],
      ...change,
    };
    expect(() => assertReplyCohort(value)).toThrow();
  });

  it('rewrites a snapshot with its new phase and refuses to change its identity', () => {
    const { cohorts } = store();
    const cohort = cohorts.create({ members: [record(idA)], chatTitle: 'Review chat', end });

    const updated = cohorts.update(cohort, { phase: 'expanded' });

    expect(updated.phase).toBe('expanded');
    expect(updated.cohortId).toBe(cohort.cohortId);
    expect(cohorts.list()).toEqual([updated]);
    const invalidPhase: unknown = 'not-a-phase';
    expect(() => assertReplyCohort({ ...updated, phase: invalidPhase })).toThrow();
  });

  it('removes a cohort, and a missing one is not an error', () => {
    const { cohorts } = store();
    const cohort = cohorts.create({ members: [record(idA)], chatTitle: 'Review chat', end });

    cohorts.remove(cohort.cohortId);
    cohorts.remove(cohort.cohortId);

    expect(cohorts.list()).toEqual([]);
  });
});
