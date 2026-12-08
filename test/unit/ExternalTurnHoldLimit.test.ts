import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExternalTurnHolds, type ExternalTurnHold } from '../../src/backend/ExternalTurnHolds';
import {
  EXTERNAL_HOLD_CANCELLED,
  MODEL_LOAD_CONVERSATION_ID,
  type ExternalTurnWaitNotice,
} from '../../src/backend/ExternalTurnHoldLimit';
import { waitingForPlaceMessage } from '../../src/sidebar/turn/providerQuestionWait';

vi.mock('vscode', () => ({
  window: {
    showWarningMessage: () => Promise.resolve(undefined),
    createOutputChannel: () => ({ appendLine: () => {}, clear: () => {}, show: () => {} }),
  },
}));

/** A process that is no longer running: its hold must not count. */
const DEAD_PID = 888888;
/** A process that is running: holds written by "another window" use it. */
const OTHER_PID = 999999;

const sameModelOnly = (other: string): boolean => other === 'strata';
const noShares = (): boolean => false;

let dir: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-turn-limit-'));
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The holds of this machine, read by a window whose only dead process is DEAD_PID. */
function holds(): ExternalTurnHolds {
  return new ExternalTurnHolds(
    dir,
    (pid) => pid !== DEAD_PID,
    () => Date.now(),
  );
}

/** Write a hold record the way another window would, and return its path. */
function writeHold(
  hold: Pick<ExternalTurnHold, 'id' | 'model' | 'conversationId' | 'title'> & { pid?: number },
): string {
  const holdsDir = path.join(dir, 'external-turn-holds');
  fs.mkdirSync(holdsDir, { recursive: true });
  const file = path.join(holdsDir, `${hold.id}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: hold.id,
      model: hold.model,
      pid: hold.pid ?? OTHER_PID,
      conversationId: hold.conversationId,
      title: hold.title,
      expiresAt: Date.now() + 60_000,
    }),
  );
  return file;
}

function conversationsHeld(h: ExternalTurnHolds): string[] {
  return h
    .externalTurnHolders()
    .map((hold) => hold.conversationId)
    .sort();
}

describe('turn hold with a places limit', () => {
  it('takes a hold with no limit, even with other chats on the server', async () => {
    const h = holds();
    writeHold({ id: 'a', model: 'strata', conversationId: 'chat-1', title: 'Alpha' });
    writeHold({ id: 'b', model: 'strata', conversationId: 'chat-2', title: 'Beta' });
    const lease = await h.acquireExternalTurnHold('strata', 'chat-3', 'Gamma', noShares);
    expect(conversationsHeld(h)).toEqual(['chat-1', 'chat-2', 'chat-3']);
    lease.release();
  });

  it('makes a third chat wait on a 2-place server, then start when a place frees', async () => {
    const h = holds();
    const alpha = writeHold({ id: 'a', model: 'strata', conversationId: 'chat-1', title: 'Alpha' });
    writeHold({ id: 'b', model: 'strata', conversationId: 'chat-2', title: 'Beta' });
    const notices: ExternalTurnWaitNotice[] = [];
    let granted = false;
    const pending = h
      .acquireExternalTurnHold('strata', 'chat-3', 'Gamma', noShares, {
        places: 2,
        sameServer: sameModelOnly,
        onBlocked: (notice) => notices.push(notice),
      })
      .then((lease) => {
        granted = true;
        return lease;
      });

    await vi.advanceTimersByTimeAsync(3_000);
    expect(granted).toBe(false);
    // The waiting chat holds nothing while it waits.
    expect(conversationsHeld(h)).toEqual(['chat-1', 'chat-2']);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.places).toBe(2);
    expect(notices[0]?.running.map((hold) => hold.title)).toEqual(['Alpha', 'Beta']);

    fs.rmSync(alpha);
    await vi.advanceTimersByTimeAsync(1_000);
    const lease = await pending;
    expect(granted).toBe(true);
    expect(conversationsHeld(h)).toEqual(['chat-2', 'chat-3']);
    lease.release();
  });

  it('does not count the asking chat against itself', async () => {
    const h = holds();
    writeHold({ id: 'a', model: 'strata', conversationId: 'chat-1', title: 'Alpha' });
    const lease = await h.acquireExternalTurnHold('strata', 'chat-1', 'Alpha', noShares, {
      places: 1,
      sameServer: sameModelOnly,
    });
    lease.release();
  });

  it('counts a hold on a sibling entry of the same server', async () => {
    const h = holds();
    writeHold({ id: 'a', model: 'strata-b', conversationId: 'chat-1', title: 'Sibling' });
    const sameServer = (other: string): boolean => other === 'strata-b';
    const controller = new AbortController();
    const pending = h.acquireExternalTurnHold('strata-a', 'chat-2', 'Mine', noShares, {
      places: 1,
      sameServer,
      signal: controller.signal,
    });
    // The sibling's hold fills the one place, so the asking chat is still waiting.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(conversationsHeld(h)).toEqual(['chat-1']);
    // Cancelled so the test leaves no waiting turn behind.
    controller.abort();
    await expect(pending).rejects.toThrow(EXTERNAL_HOLD_CANCELLED);
  });

  it('does not count a hold on a different server', async () => {
    const h = holds();
    writeHold({ id: 'a', model: 'other-server', conversationId: 'chat-1', title: 'Elsewhere' });
    const lease = await h.acquireExternalTurnHold('strata', 'chat-2', 'Mine', noShares, {
      places: 1,
      sameServer: sameModelOnly,
    });
    expect(conversationsHeld(h)).toEqual(['chat-1', 'chat-2']);
    lease.release();
  });

  it('does not count a hold whose process is dead', async () => {
    const h = holds();
    writeHold({ id: 'a', model: 'strata', conversationId: 'chat-1', title: 'Gone', pid: DEAD_PID });
    const lease = await h.acquireExternalTurnHold('strata', 'chat-2', 'Mine', noShares, {
      places: 1,
      sameServer: sameModelOnly,
    });
    lease.release();
  });

  it('does not count a model-load claim as a chat', async () => {
    const h = holds();
    writeHold({
      id: 'a',
      model: 'strata',
      conversationId: MODEL_LOAD_CONVERSATION_ID,
      title: 'Loading',
    });
    const lease = await h.acquireExternalTurnHold('strata', 'chat-1', 'Alpha', noShares, {
      places: 1,
      sameServer: sameModelOnly,
    });
    lease.release();
  });

  it('ends the wait at once when cancelled, and leaves no hold behind', async () => {
    const h = holds();
    writeHold({ id: 'a', model: 'strata', conversationId: 'chat-1', title: 'Alpha' });
    const controller = new AbortController();
    const pending = h.acquireExternalTurnHold('strata', 'chat-2', 'Beta', noShares, {
      places: 1,
      sameServer: sameModelOnly,
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    controller.abort();
    await expect(pending).rejects.toThrow(EXTERNAL_HOLD_CANCELLED);
    expect(conversationsHeld(h)).toEqual(['chat-1']);
  });
});

describe('waitingForPlaceMessage', () => {
  const hold = (title: string): ExternalTurnHold => ({
    id: title,
    model: 'strata',
    pid: OTHER_PID,
    conversationId: `conv-${title}`,
    title,
    expiresAt: 0,
  });

  it('names one running chat', () => {
    expect(waitingForPlaceMessage('Strata', [hold('Alpha')], 2)).toBe(
      "Waiting for a free place on Strata: 'Alpha' is running (the server has 2 places).",
    );
  });

  it('names two running chats joined by "and"', () => {
    expect(waitingForPlaceMessage('Strata', [hold('Alpha'), hold('Beta')], 2)).toBe(
      "Waiting for a free place on Strata: 'Alpha' and 'Beta' are running (the server has 2 places).",
    );
  });

  it('names three running chats with a list and "and"', () => {
    expect(waitingForPlaceMessage('Strata', [hold('Alpha'), hold('Beta'), hold('Gamma')], 3)).toBe(
      "Waiting for a free place on Strata: 'Alpha', 'Beta' and 'Gamma' are running (the server has 3 places).",
    );
  });

  it('uses the singular for one place', () => {
    expect(waitingForPlaceMessage('Strata', [hold('Alpha')], 1)).toBe(
      "Waiting for a free place on Strata: 'Alpha' is running (the server has 1 place).",
    );
  });
});
