import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  TTL_MS,
  busPaths,
  clearExchange,
  ensureBus,
  newBusId,
  sweepStale,
  waitForReply,
  withdrawQuestion,
  writeQuestion,
  writeReply,
  type BusPaths,
} from '../../src/agentMesh/bus/agentBus';
import {
  BUS_README,
  CLIENT_SCRIPT,
  MCP_SERVER_SCRIPT,
  claudeQuestion,
  forgeInboundPrompt,
} from '../../src/agentMesh/bus/busContent';
import { codexMessage } from '../../src/agentMesh/bus/codexDelivery';
import { TEST_BASH } from '../support/bash';

let home: string;
let paths: BusPaths;

beforeEach(async () => {
  home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-agent-bus-'));
  paths = busPaths(home);
});

afterEach(async () => {
  await fs.promises.rm(home, { recursive: true, force: true });
});

function setAge(file: string, ageMs: number): void {
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(file, t, t);
}

/**
 * The lines `usage()` prints: the leading comment block of the client (after the
 * shebang, up to the first non-# line). Mirrors the awk in `usage()` so a change
 * to either is caught here, not only by a bash-gated client run.
 */
function usageLines(script: string): string[] {
  const lines = script.split('\n');
  const out: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].startsWith('#')) out.push(lines[i]);
    else break;
  }
  return out;
}

describe('CLIENT_SCRIPT usage block', () => {
  it('covers every verb and the text-source note (a new verb cannot truncate it)', () => {
    const usage = usageLines(CLIENT_SCRIPT).join('\n');
    // Every verb the client accepts must be documented in the usage block.
    for (const verb of [
      'reply',
      'say',
      'send',
      'send-file',
      'read-verdict',
      'ack-verdict',
      'steer',
      'stop',
      'reload',
      'cancel',
      'who',
      'status',
      'view',
      'wait',
    ]) {
      expect(usage).toContain(`forge.sh ${verb}`);
    }
    // The note that was silently cut off when `who` pushed it past the old
    // `sed -n '2,7p'` range: a fixed range is exactly the bug this guards.
    expect(usage).toContain('The text comes from the file, or from stdin');
    expect(usage).toContain('--to <chat id or name>|--to-running');
    expect(usage).toContain('--folder <path>');
    expect(usage).toContain('forge.sh steer <your-name> <to> [--to <chat id or name>] [file]');
    expect(usage).toContain('forge.sh stop <your-name> [--to <chat id or name>]');
    expect(usage).toContain(
      'forge.sh reload <your-name> --to <chat id or name> [--force] [--reopen-claude <sessionId>]',
    );
    expect(usageLines(CLIENT_SCRIPT).find((line) => line.includes('forge.sh reload'))).toBe(
      '#   forge.sh reload <your-name> --to <chat id or name> [--force] [--reopen-claude <sessionId>]  reload the window holding that chat; --force allows a running turn to be cut off; --reopen-claude reopens an idle Claude Code session',
    );
    expect(BUS_README).toContain('say <name> --to-running');
    expect(BUS_README).toContain('read-verdict <name> <exchangeId>');
    expect(BUS_README).toContain('forge.sh stop <name> [--to <chat id or name>]');
    expect(BUS_README).toContain('say --new --folder <worktree>');
    expect(BUS_README).toContain('Queued messages are not withdrawn');
    // The bus README has to tell the truth about what `status` answers before a
    // sender's first turn starts (audit F3): it now reports the queue rather
    // than refusing the request, and that is the line `wait` keeps polling.
    expect(BUS_README).toContain('State: queued');
    // The README has to tell an agent that an answer only lands while Forge is
    // still waiting (audit F7): `reply` now says so instead of promising
    // delivery, and the README says which answer means which.
    expect(BUS_README).toContain('"live":false');
    // Audit F8: the README told callers to relay to an agent only when that
    // agent was already linked, but Forge starts its own link when the chat
    // has none, and the caller cannot choose which instance answers.
    expect(BUS_README).toContain('Forge starts its own');
    expect(BUS_README).toContain('cannot pick which instance');
    // The audited machine had no Git for Windows, so the client could not run
    // and the README said nothing about that. It now names how to find the
    // bash that ships with Git, and what to do when there is none.
    expect(BUS_README).toContain('Get-Command git.exe');
    expect(BUS_README).toContain('winget install --id Git.Git -e');
    // Implementation comments below the block are for maintainers, not users.
    expect(usage).not.toContain('usage prints');
  });
});

describe('forge.sh source usage block', () => {
  it('resolves --folder and refuses it unless --new is set', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/agentMesh/bus/forge.sh'),
      'utf8',
    );
    expect(source).toContain('forge.sh: --folder requires --new');
    expect(source).toContain('cygpath -w');
    expect(source).toContain('resolve_existing_folder "$WORK_FOLDER"');
    expect(source).toContain('cd "$mapped" 2>/dev/null && pwd -P');
    expect(source).toContain('folder=$(urlencode "$WORK_FOLDER")');
  });

  it('percent-encodes --model so a name with a space, &, # and + reaches the endpoint intact', (ctx) => {
    if (!TEST_BASH) return ctx.skip();
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/agentMesh/bus/forge.sh'),
      'utf8',
    );
    expect(source).toContain('QUERY="$QUERY&model=$(urlencode "$MODEL")"');
    const fn = source.split(/\r?\n/).find((line) => line.startsWith('urlencode() {'));
    expect(fn).toBeDefined();
    const model = String.raw`strata multi df2 & q#1 + c=d?x:y\z 100%`;
    // Script on stdin and the name in the environment: Windows argv parsing would mangle backslashes.
    const run = spawnSync(TEST_BASH, ['-s'], {
      input: `${fn}\nurlencode "$FORGE_TEST_MODEL"\n`,
      env: { ...process.env, FORGE_TEST_MODEL: model },
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    const query = `from=claude&model=${run.stdout}&new_chat=true`;
    const params = new URLSearchParams(query);
    expect(params.get('model')).toBe(model);
    expect(params.get('new_chat')).toBe('true');
  });
  it('sends optional session identity on status, view, and wait reads', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/agentMesh/bus/forge.sh'),
      'utf8',
    );
    expect(source).toContain('set_optional_sender_identity "$NAME"');
    expect(source).toContain('QUERY="$QUERY&kind=$SENDER_KIND&sessionId=$SENDER_ID"');
    expect(source).toContain('--data-urlencode "sessionId=$SENDER_ID"');
    expect(source).toContain('"$URL/agent/status")');
    expect(source).toContain('"$URL/agent/view"');
  });

  it('says a verdict wakes the sending Forge chat when it is open', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/agentMesh/bus/forge.sh'),
      'utf8',
    );
    const sendLine = source.split(/\r?\n/).find((line) => line.includes('forge.sh send '));
    expect(sendLine).toContain('verdict wakes the sending Forge chat when it is open');
  });
});

describe('ensureBus', () => {
  it('creates the folders and the shipped files in an empty home', () => {
    ensureBus(paths);
    expect(fs.existsSync(paths.inbox)).toBe(true);
    expect(fs.existsSync(paths.outbox)).toBe(true);
    expect(fs.readFileSync(path.join(paths.root, 'README.md'), 'utf8')).toBe(BUS_README);
    expect(fs.readFileSync(paths.script, 'utf8')).toBe(CLIENT_SCRIPT);
    expect(fs.readFileSync(path.join(paths.root, 'forge-mesh-mcp.mjs'), 'utf8')).toBe(
      MCP_SERVER_SCRIPT,
    );
  });

  it('rewrites a stale client so the disk never drifts from the code', () => {
    ensureBus(paths);
    fs.writeFileSync(paths.script, 'old hand-written client');
    ensureBus(paths);
    expect(fs.readFileSync(paths.script, 'utf8')).toBe(CLIENT_SCRIPT);
  });

  it.skipIf(process.platform === 'win32')(
    'writes the client executable so a POSIX shell can run forge.sh',
    () => {
      ensureBus(paths);
      expect(fs.statSync(paths.script).mode & 0o111).not.toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fixes a 0644 client left by an older Forge, even when the text matches',
    () => {
      // `writeIfChanged` skips the write when the content already matches, so
      // the mode fix must not live inside it.
      fs.mkdirSync(paths.root, { recursive: true });
      fs.writeFileSync(paths.script, CLIENT_SCRIPT, { mode: 0o644 });
      expect(fs.statSync(paths.script).mode & 0o111).toBe(0);
      ensureBus(paths);
      expect(fs.statSync(paths.script).mode & 0o111).not.toBe(0);
    },
  );

  it('deletes what the watcher design left behind', () => {
    ensureBus(paths);
    fs.writeFileSync(path.join(paths.root, 'watch.sh'), '');
    fs.writeFileSync(path.join(paths.root, 'listening'), '');
    fs.writeFileSync(path.join(paths.inbox, 'fg1-a-forge.md.notified'), '');
    ensureBus(paths);
    expect(fs.readdirSync(paths.root).sort()).toEqual([
      'README.md',
      'forge-mesh-mcp.mjs',
      'forge.sh',
      'inbox',
      'outbox',
    ]);
    expect(fs.readdirSync(paths.inbox)).toEqual([]);
  });

  it('ships the real forge.sh verbatim, LF-only, as valid bash', (ctx) => {
    // The script is a file bundled as text (MESH_RUN_1_FINDINGS F1), so bash
    // syntax such as `${1:-}` survives and a CRLF checkout cannot break it.
    expect(CLIENT_SCRIPT.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(CLIENT_SCRIPT).toContain('"Authorization: Bearer $TOKEN" \\\n');
    expect(CLIENT_SCRIPT).toContain('VERB="${1:-}"');
    expect(CLIENT_SCRIPT).not.toContain('\r');
    // Only a bash that runs can judge syntax; on Windows that is Git Bash, never
    // the WSL launcher (see test/support/bash.ts).
    if (!TEST_BASH) return ctx.skip();
    // Script on stdin: no Windows path for a bash to translate.
    const check = spawnSync(TEST_BASH, ['-n'], { input: CLIENT_SCRIPT, encoding: 'utf8' });
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
  });

  it('refuses the removed say --unattended flag with the exact reason', (ctx) => {
    if (!TEST_BASH) return ctx.skip();
    const run = spawnSync(TEST_BASH, ['-s', 'say', 'claude', '--unattended'], {
      input: CLIENT_SCRIPT,
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
    });
    expect(run.stderr).toBe(
      'forge.sh: --unattended was removed. A chat you start with say --new runs in Clanker mode, which still asks the owner before destructive actions, Forge guard files, skill writes, and a secret read followed by egress.\n',
    );
    expect(run.status).toBe(2);
  });

  it('validates ANTIGRAVITY_CONVERSATION_ID for antigravity sender and keeps remote-notify restricted', (ctx) => {
    if (!TEST_BASH) return ctx.skip();
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete baseEnv.ANTIGRAVITY_CONVERSATION_ID;

    const unset = spawnSync(TEST_BASH, ['-s', 'say', 'antigravity'], {
      input: CLIENT_SCRIPT,
      encoding: 'utf8',
      env: baseEnv,
    });
    expect(unset.status).toBe(2);
    expect(unset.stderr).toContain(
      'forge.sh: ANTIGRAVITY_CONVERSATION_ID is not set; refusing to send as antigravity',
    );

    const invalid = spawnSync(TEST_BASH, ['-s', 'say', 'antigravity'], {
      input: CLIENT_SCRIPT,
      encoding: 'utf8',
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: 'not-a-uuid' },
    });
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('forge.sh: invalid ANTIGRAVITY_CONVERSATION_ID session id');

    const valid = spawnSync(TEST_BASH, ['-s', 'say', 'antigravity', '/dev/null'], {
      input: CLIENT_SCRIPT,
      encoding: 'utf8',
      env: {
        ...baseEnv,
        ANTIGRAVITY_CONVERSATION_ID: 'aa579f7d-5118-4e03-be95-4e53b37f3fb5',
      },
    });
    // Identity passed validation; fails later because no Forge endpoint exists in the temp home.
    expect(valid.status).toBe(1);
    expect(valid.stderr).toContain('Forge is not reachable');

    const remoteNotify = spawnSync(
      TEST_BASH,
      ['-s', 'remote-notify', 'antigravity', '00000000-0000-4000-8000-000000000001'],
      {
        input: CLIENT_SCRIPT,
        encoding: 'utf8',
        env: {
          ...baseEnv,
          ANTIGRAVITY_CONVERSATION_ID: 'aa579f7d-5118-4e03-be95-4e53b37f3fb5',
        },
      },
    );
    expect(remoteNotify.status).toBe(2);
    expect(remoteNotify.stderr).toContain('forge.sh: expected claude, codex or copilot');
  });

  it('ships a README with the size limit filled in', () => {
    expect(BUS_README).toContain('at most\n16000 characters');
  });
});

describe('ids', () => {
  it('two calls in the same millisecond get distinct ids', () => {
    const now = 1_700_000_000_000;
    expect(newBusId(now)).not.toBe(newBusId(now));
  });

  it('are prefixed so orphan detection only claims its own', () => {
    expect(newBusId()).toMatch(/^fg\d+-[0-9a-f]{8}$/);
  });
});

describe('exchange', () => {
  beforeEach(() => ensureBus(paths));

  it('writes the question atomically, with no .tmp left behind', () => {
    writeQuestion(paths, 'fg1-a', 'subj', 'body');
    // Never `.md`: a leftover 0.16.4 watcher globs inbox/*.md.
    expect(fs.readdirSync(paths.inbox)).toEqual(['fg1-a-forge.pending']);
    const text = fs.readFileSync(path.join(paths.inbox, 'fg1-a-forge.pending'), 'utf8');
    expect(text.startsWith('Subject: subj\n')).toBe(true);
    expect(text).toContain('outbox/fg1-a-reply.md');
  });

  it('returns a reply that lands during the wait', async () => {
    writeQuestion(paths, 'fg1-a', 's', 'q');
    setTimeout(() => writeReply(paths, 'fg1-a', 'the answer'), 50);
    await expect(waitForReply(paths, 'fg1-a', 5_000, undefined, 10)).resolves.toBe('the answer');
  });

  it('never returns a reply that exists only as .tmp', async () => {
    fs.writeFileSync(path.join(paths.outbox, 'fg1-a-reply.md.tmp'), 'half an ans');
    await expect(waitForReply(paths, 'fg1-a', 60, undefined, 10)).resolves.toBeUndefined();
  });

  it('returns promptly when aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 30);
    await expect(
      waitForReply(paths, 'fg1-a', 60_000, controller.signal, 10_000),
    ).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('a finished exchange leaves nothing behind in either folder', async () => {
    writeQuestion(paths, 'fg1-a', 's', 'q');
    writeReply(paths, 'fg1-a', 'answer');
    await waitForReply(paths, 'fg1-a', 1_000, undefined, 10);
    clearExchange(paths, 'fg1-a');
    expect(fs.readdirSync(paths.inbox)).toEqual([]);
    expect(fs.readdirSync(paths.outbox)).toEqual([]);
  });
});

describe('writeReply', () => {
  it('lands atomically where waitForReply looks', async () => {
    writeReply(paths, 'fg1-a', 'routed answer');
    expect(fs.readdirSync(paths.outbox)).toEqual(['fg1-a-reply.md']);
    await expect(waitForReply(paths, 'fg1-a', 100, undefined, 10)).resolves.toBe('routed answer');
  });

  it('refuses an id that could name another file', () => {
    expect(() => writeReply(paths, '../evil', 'x')).toThrow(/not a bus id/);
    expect(() => writeReply(paths, '', 'x')).toThrow(/not a bus id/);
  });
});

describe('sweepStale', () => {
  it('removes files older than the TTL from any asker and keeps newer ones', () => {
    ensureBus(paths);
    const old = path.join(paths.inbox, 'sh1-x-ask.md');
    const fresh = path.join(paths.outbox, 'fg2-y-reply.md');
    fs.writeFileSync(old, '');
    fs.writeFileSync(fresh, '');
    setAge(old, TTL_MS + 60_000);
    sweepStale(paths);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('runs with every ensureBus, so a late reply does not stay forever (C-04)', () => {
    ensureBus(paths);
    writeQuestion(paths, 'fg1-a', 's', 'q');
    withdrawQuestion(paths, 'fg1-a');
    writeReply(paths, 'fg1-a', 'late');
    const late = path.join(paths.outbox, 'fg1-a-reply.md');
    setAge(late, TTL_MS + 60_000);
    ensureBus(paths);
    expect(fs.existsSync(late)).toBe(false);
  });
});

describe('messages', () => {
  it('a Claude question without owner origin keeps the whole Forge message', () => {
    const msg = claudeQuestion(
      'C:\\Users\\me\\.forge\\agent-bus\\forge.sh',
      'fg1-a',
      'subj',
      'body',
    );
    expect(msg).toBe(
      `[Forge asks, question fg1-a] subj\n\nbody\n\n` +
        "Forge's agent is blocked until you answer. Show your user this question and your\n" +
        'answer, then send the answer with:\n\n' +
        `bash "C:/Users/me/.forge/agent-bus/forge.sh" reply fg1-a <<'FORGE_REPLY'\n` +
        '<your answer>\nFORGE_REPLY\n\n' +
        `(Or write it to a file and run: bash "C:/Users/me/.forge/agent-bus/forge.sh" reply fg1-a <file>.) Not SendMessage: Forge\n` +
        'is not a Claude session.',
    );
  });

  it('a Claude owner Telegram question carries the exact owner message', () => {
    const msg = claudeQuestion(
      'C:\\Users\\me\\.forge\\agent-bus\\forge.sh',
      'fg1-a',
      'subj',
      'body',
      { kind: 'owner', channel: 'telegram' },
    );
    expect(msg).toBe(
      `[Owner message via Telegram, question fg1-a] subj\n\nbody\n\n` +
        'The owner is waiting on Telegram for your answer. Show your user this message and your\n' +
        'answer, then send the answer with:\n\n' +
        `bash "C:/Users/me/.forge/agent-bus/forge.sh" reply fg1-a <<'FORGE_REPLY'\n` +
        '<your answer>\nFORGE_REPLY\n\n' +
        `(Or write it to a file and run: bash "C:/Users/me/.forge/agent-bus/forge.sh" reply fg1-a <file>.) Not SendMessage: Forge\n` +
        'is not a Claude session.',
    );
  });

  it('an inbound message names its sender, with linked-session metadata as a footer', () => {
    const prompt = forgeInboundPrompt('forge-dd', '  hi  ');
    expect(prompt).toBe('**forge-dd says:**\n\nhi');
    const linked = forgeInboundPrompt('codex', 'hi', {
      kind: 'codex',
      sessionId: '00000000-0000-4000-8000-000000000081',
      title: 'Build review',
    });
    expect(linked).toContain(
      'From Codex session "Build review". Your final answer is delivered to it automatically, ' +
        'and so is the answer you write after a background job you started here finishes.',
    );
  });

  // An unnamed inbound link is titled `Claude session ae960211`, which the
  // footer used to quote whole: `From Claude session "Claude session ae960211"`.
  it('a default link title does not repeat the sender label in the footer', () => {
    const sender = {
      kind: 'claude' as const,
      sessionId: 'ae960211-d668-4d44-84ad-ac15d4a16b5c',
      title: 'Claude session ae960211',
    };
    expect(forgeInboundPrompt('claude', 'hi', sender)).toBe(
      '**Claude says:**\n\nhi\n\n' +
        'From Claude session "ae960211". Your final answer is delivered to it automatically, ' +
        'and so is the answer you write after a background job you started here finishes.',
    );
  });

  // Finding 7 (2026-11-17 laptop fresh-install test): a sender whose session is
  // on another machine cannot be handed Forge's answer, and the footer used to
  // promise that it would be. The whole text is pinned because it is what the
  // agent reads and decides what to do with.
  it('a sender that cannot receive the answer is pointed at read-verdict instead', () => {
    const sender = {
      kind: 'claude' as const,
      sessionId: '00000000-0000-4000-8000-000000000001',
      title: 'Lane "A" comms',
    };
    expect(forgeInboundPrompt('claude', 'Review the patch.', sender, false)).toBe(
      '**Claude says:**\n\nReview the patch.\n\n' +
        'From Claude session "Lane \\"A\\" comms". That session is not running on this machine, ' +
        'so your final answer is kept for it to read later (forge.sh read-verdict).',
    );
    // Same title, same escaping, on the promise the live sender does get.
    expect(forgeInboundPrompt('claude', 'Review the patch.', sender)).toBe(
      '**Claude says:**\n\nReview the patch.\n\n' +
        'From Claude session "Lane \\"A\\" comms". Your final answer is delivered to it ' +
        'automatically, and so is the answer you write after a background job you started ' +
        'here finishes.',
    );
  });

  it('a Codex question carries the reply contract with a forward-slash path', () => {
    const msg = codexMessage('C:\\bus\\outbox\\fg1-a-reply.md', 'fg1-a', 'subj', 'body');
    expect(msg).toContain('C:/bus/outbox/fg1-a-reply.md.tmp');
    expect(msg).toContain('body');
    expect(msg).toContain('Codex says:');
    expect(msg).not.toContain('\\');
  });
});
