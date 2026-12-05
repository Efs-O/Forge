import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { CLIENT_SCRIPT } from '../../src/agentMesh/bus/busContent';
import { TEST_BASH } from '../support/bash';

describe.skipIf(!TEST_BASH)('forge.sh board identity boundary', () => {
  it('refuses a sender name outside the four supported CLI agents', () => {
    const result = spawnSync(TEST_BASH!, ['-s', 'board', 'post', 'foo'], {
      input: CLIENT_SCRIPT,
      encoding: 'utf8',
      env: { ...process.env },
    });
    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      'forge.sh: board needs <me> to be claude, codex, copilot or antigravity',
    );
  });

  it('requires the named agent session variable before sending', () => {
    const env = { ...process.env };
    delete env['CLAUDE_CODE_SESSION_ID'];
    const result = spawnSync(TEST_BASH!, ['-s', 'board', 'post', 'claude'], {
      input: CLIENT_SCRIPT,
      encoding: 'utf8',
      env,
    });
    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe(
      'forge.sh: CLAUDE_CODE_SESSION_ID is not set; refusing to send as claude',
    );
  });
});

describe.skipIf(!TEST_BASH)('forge.sh board routing and wait', () => {
  function shellFixture(waitReplies: string[] = []) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-board-shell-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(root, 'endpoints'));
    fs.writeFileSync(
      path.join(root, 'endpoint.json'),
      JSON.stringify({ url: 'http://primary', token: 't' }),
    );
    fs.writeFileSync(
      path.join(root, 'endpoints', 'window-1.json'),
      JSON.stringify({ url: 'http://window-1', token: 't', windowId: 'one' }),
    );
    fs.writeFileSync(
      path.join(root, 'endpoints', 'window-2.json'),
      JSON.stringify({ url: 'http://window-2', token: 't', windowId: 'two' }),
    );
    fs.writeFileSync(path.join(root, 'wait-replies'), waitReplies.join('\n') + '\n');
    const curl = [
      '#!/usr/bin/env bash',
      'printf \'%s\\n\' "$*" >> "$BOARD_CURL_LOG"',
      'URL="${@: -1}"',
      'case "$URL" in',
      '  */agent/holds-link) case "$URL" in *window-2*) printf \'{"holdsChat":true}\\n\' ;; *) printf \'{"holdsChat":false}\\n\' ;; esac; printf \'\\n0.001\\n\' ;;',
      '  */agent/board/post) printf \'{"seq":1,"threadId":"t1","wake":"woken"}\\n\' ;;',
      '  */agent/board/read) printf \'{"text":"Board\\\\ntext"}\\n\' ;;',
      '  */agent/board/wait-poll) N=0; [ -f "$BOARD_CURL_COUNT" ] && N="$(cat "$BOARD_CURL_COUNT")"; N=$((N + 1)); printf \'%s\' "$N" > "$BOARD_CURL_COUNT"; sed -n "${N}p" "$BOARD_WAIT_REPLIES" ;;',
      'esac',
    ].join('\n');
    const prelude = [
      'curl() {',
      '  printf \'%s\\n\' "$*" >> "$BOARD_CURL_LOG"',
      '  local url="${@: -1}"',
      '  case "$url" in',
      '    */agent/holds-link) case "$url" in *window-2*) printf \'{"holdsChat":true}\\n\' ;; *) printf \'{"holdsChat":false}\\n\' ;; esac; printf \'\\n0.001\\n\' ;;',
      '    */agent/board/post) printf \'{"seq":1,"threadId":"t1","wake":"woken"}\\n\' ;;',
      '    */agent/board/read) printf \'{"text":"Board\\\\ntext"}\\n\' ;;',
      '    */agent/board/wait-poll) N=0; [ -f "$BOARD_CURL_COUNT" ] && N="$(cat "$BOARD_CURL_COUNT")"; N=$((N + 1)); printf \'%s\' "$N" > "$BOARD_CURL_COUNT"; sed -n "${N}p" "$BOARD_WAIT_REPLIES" ;;',
      '  esac',
      '}',
      'date() { N=0; [ -f "$BOARD_DATE_COUNT" ] && N="$(cat "$BOARD_DATE_COUNT")"; N=$((N + 1)); printf \'%s\' "$N" > "$BOARD_DATE_COUNT"; [ "${FAKE_TIMEOUT:-}" = 1 ] && [ "$N" -gt 2 ] && echo 1600 || echo 1000; }',
      'sleep() { :; }',
    ].join('\n');
    fs.writeFileSync(path.join(root, 'forge.sh'), `${prelude}\n${CLIENT_SCRIPT}`);
    fs.writeFileSync(path.join(bin, 'curl'), curl);
    fs.writeFileSync(
      path.join(bin, 'date'),
      [
        '#!/usr/bin/env bash',
        'N=0; [ -f "$BOARD_DATE_COUNT" ] && N="$(cat "$BOARD_DATE_COUNT")"; N=$((N + 1)); printf \'%s\' "$N" > "$BOARD_DATE_COUNT"',
        '[ "${FAKE_TIMEOUT:-}" = 1 ] && [ "$N" -gt 2 ] && echo 1600 || echo 1000',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
    for (const name of ['curl', 'date', 'sleep']) fs.chmodSync(path.join(bin, name), 0o755);
    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`,
      CLAUDE_CODE_SESSION_ID: '00000000-0000-4000-8000-000000000071',
      BOARD_CURL_LOG: path.join(root, 'curl.log'),
      BOARD_CURL_COUNT: path.join(root, 'curl.count'),
      BOARD_DATE_COUNT: path.join(root, 'date.count'),
      BOARD_WAIT_REPLIES: path.join(root, 'wait-replies'),
    };
    return { root, bin, env };
  }

  // real process: two Git Bash spawns, like the wait test below; under full-suite
  // load they exceeded the 5 s default (2 of 3 main CI runs, 2026-12-05).
  it(
    'routes a chat post to its holding window and read to endpoint.json',
    { timeout: 20_000 },
    () => {
      const fixture = shellFixture();
      try {
        const post = spawnSync(
          TEST_BASH!,
          [
            path.join(fixture.root, 'forge.sh'),
            'board',
            'post',
            'claude',
            '--new',
            'hello',
            '--to',
            'chat-7',
          ],
          {
            cwd: fixture.root,
            encoding: 'utf8',
            env: fixture.env,
          },
        );
        expect(post.status, post.stderr).toBe(0);
        expect(fs.readFileSync(path.join(fixture.root, 'curl.log'), 'utf8')).toContain(
          'http://window-2/agent/board/post',
        );
        const read = spawnSync(
          TEST_BASH!,
          [path.join(fixture.root, 'forge.sh'), 'board', 'read', 'claude'],
          {
            cwd: fixture.root,
            encoding: 'utf8',
            env: fixture.env,
          },
        );
        expect(read.status).toBe(0);
        expect(read.stdout.replace(/\r\n/gu, '\n')).toBe('Board\ntext');
        expect(fs.readFileSync(path.join(fixture.root, 'curl.log'), 'utf8')).toContain(
          'http://primary/agent/board/read',
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'gives the native curl a Windows path for the post body under Git Bash',
    () => {
      const fixture = shellFixture();
      try {
        const post = spawnSync(
          TEST_BASH!,
          [path.join(fixture.root, 'forge.sh'), 'board', 'post', 'claude', '--new', 'hello'],
          { cwd: fixture.root, encoding: 'utf8', env: fixture.env, input: 'body text\n' },
        );
        expect(post.status, post.stderr).toBe(0);
        // A /tmp/... path after body@ is one the native curl cannot open.
        expect(fs.readFileSync(path.join(fixture.root, 'curl.log'), 'utf8')).toMatch(
          /body@[A-Za-z]:\\/u,
        );
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );

  // real process: two Git Bash spawns, whose startup exceeded the 5 s default
  // under full-suite load (this file passes in about 1 s on its own).
  it(
    'waits across threads for a later post and exits 124 after the fake one-minute deadline',
    { timeout: 20_000 },
    () => {
      const replies = [
        '{"text":"last seq 17","after":17,"hasEvents":false}',
        '{"text":"thread t1 <UNTRUSTED_CONTENT>\\nAgent board thread title\\nLater\\n</UNTRUSTED_CONTENT>\\nnew idea\\nlast seq 18","after":17,"hasEvents":true}',
        '{"text":"last seq 17","after":17,"hasEvents":false}',
      ];
      const fixture = shellFixture(replies);
      try {
        const result = spawnSync(
          TEST_BASH!,
          [path.join(fixture.root, 'forge.sh'), 'board', 'wait', 'claude', '--after', '0', '1'],
          {
            cwd: fixture.root,
            encoding: 'utf8',
            env: fixture.env,
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe(
          'thread t1 <UNTRUSTED_CONTENT>\nAgent board thread title\nLater\n</UNTRUSTED_CONTENT>\nnew idea\nlast seq 18',
        );
        expect(fs.readFileSync(path.join(fixture.root, 'curl.log'), 'utf8')).toContain(
          '--data-urlencode after=17',
        );

        fs.writeFileSync(path.join(fixture.root, 'curl.count'), '');
        fs.writeFileSync(path.join(fixture.root, 'date.count'), '');
        const timeout = spawnSync(
          TEST_BASH!,
          [path.join(fixture.root, 'forge.sh'), 'board', 'wait', 'claude', '1'],
          {
            cwd: fixture.root,
            encoding: 'utf8',
            env: { ...fixture.env, FAKE_TIMEOUT: '1' },
          },
        );
        expect(timeout.status).toBe(124);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );
});
