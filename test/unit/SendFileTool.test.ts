import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { expectText } from '../support/toolResult';

const { mockedHome } = vi.hoisted(() => ({ mockedHome: vi.fn<() => string>() }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: mockedHome };
});
vi.mock('vscode', () => ({ workspace: { workspaceFolders: undefined } }));

import {
  FILE_DELIVERY_TURN_LIMIT,
  UserNotificationService,
} from '../../src/sidebar/UserNotificationService';
import { makeSendFileTool } from '../../src/tools/sendFileTool';
import type { ToolHandlerContext } from '../../src/tools/ToolRegistry';
import type { ForgeConfig } from '../../src/config/types';

let root: string;
let home: string;
let notifications: UserNotificationService;
let temporaryHome: string;

function setWorkspace(folder: string): void {
  (
    vscode.workspace as unknown as {
      workspaceFolders: Array<{ uri: { fsPath: string } }> | undefined;
    }
  ).workspaceFolders = [{ uri: { fsPath: folder } }];
}

function context(conversationId?: string): ToolHandlerContext {
  return {
    beforeMutate: () => undefined,
    ...(conversationId ? { conversationId } : {}),
  };
}

async function writeFile(filePath: string, contents = 'file contents'): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents);
  return filePath;
}

async function screenshotPath(conversationId: string, name: string): Promise<string> {
  return writeFile(path.join(home, '.forge', 'screenshots', conversationId, name));
}

function makeTool(
  deliverFile: UserNotificationService['deliverFile'] = vi.fn<
    UserNotificationService['deliverFile']
  >(async () => ({ kind: 'queued' as const, chats: 0 })),
  extra: {
    extraRoots?: () => readonly string[];
    getConfig?: () => ForgeConfig;
  } = {},
) {
  const service = { deliverFile } as unknown as UserNotificationService;
  return {
    tool: makeSendFileTool({
      notifications: service,
      ...(extra.extraRoots ? { extraRoots: extra.extraRoots } : {}),
      ...(extra.getConfig ? { getConfig: extra.getConfig } : {}),
    }),
    service,
  };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-send-file-'));
  temporaryHome = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-send-file-home-'));
  home = path.join(temporaryHome, 'home');
  await fs.mkdir(home, { recursive: true });
  mockedHome.mockReturnValue(home);
  setWorkspace(root);
  notifications = new UserNotificationService();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(temporaryHome, { recursive: true, force: true });
});

describe('send_file', () => {
  it('resolves and queues a workspace-relative path', async () => {
    const file = await writeFile(path.join(root, 'reports', 'summary.pdf'));
    const deliverFile = vi.fn<UserNotificationService['deliverFile']>(async () => ({
      kind: 'queued' as const,
      chats: 1,
    }));
    const { tool } = makeTool(deliverFile);

    const result = await tool.handler({ path: 'reports/summary.pdf' }, context('conv-a'));

    expect(result).toBe('Queued summary.pdf for 1 remote chat(s).');
    expect(deliverFile).toHaveBeenCalledWith({
      conversationId: 'conv-a',
      text: '',
      imagePath: await fs.realpath(file),
    });
  });

  it('allows a path in this conversation screenshot directory', async () => {
    const file = await screenshotPath('conv-a', 'capture.png');
    const deliverFile = vi.fn<UserNotificationService['deliverFile']>(async () => ({
      kind: 'queued' as const,
      chats: 1,
    }));
    const { tool } = makeTool(deliverFile);

    const result = await tool.handler({ path: file }, context('conv-a'));

    expect(result).toContain('Queued capture.png');
    expect(deliverFile).toHaveBeenCalledWith(
      expect.objectContaining({ imagePath: await fs.realpath(file) }),
    );
  });

  it('handles a home-directory junction and refuses screenshot symlinks that escape', async () => {
    const homeAlias = path.join(root, 'home-alias');
    await fs.symlink(home, homeAlias, 'junction');
    mockedHome.mockReturnValue(homeAlias);
    const file = await screenshotPath('conv-a', 'capture.png');
    const deliverFile = vi.fn<UserNotificationService['deliverFile']>(async () => ({
      kind: 'queued' as const,
      chats: 1,
    }));
    const { tool } = makeTool(deliverFile);
    expect(await tool.handler({ path: file }, context('conv-a'))).toContain('Queued capture.png');

    const outside = path.join(root, 'outside');
    await writeFile(path.join(outside, 'stolen.txt'));
    const screenshotDir = path.join(home, '.forge', 'screenshots', 'conv-a');
    await fs.symlink(outside, path.join(screenshotDir, 'escape'), 'junction');
    const escaped = await tool.handler(
      { path: path.join(screenshotDir, 'escape', 'stolen.txt') },
      context('conv-a'),
    );
    expect(escaped).toContain('path must be in the workspace');
  });

  it('refuses a conversation directory that is a junction to another conversation', async () => {
    // "This conversation only" has to survive an alias AT the conversation
    // directory itself. realpath(conv-a) landing inside the screenshot base is
    // not enough: containment would then hand conv-b's files to conv-a.
    const fileB = await screenshotPath('conv-b', 'capture.png');
    const dirB = path.join(home, '.forge', 'screenshots', 'conv-b');
    const dirA = path.join(home, '.forge', 'screenshots', 'conv-a');
    await fs.rm(dirA, { recursive: true, force: true });
    await fs.symlink(dirB, dirA, 'junction');
    const { tool } = makeTool();

    const result = await tool.handler({ path: fileB }, context('conv-a'));

    expect(result).toContain('path must be in the workspace');
  });

  it.each(['Default', 'DEFAULT'])(
    'refuses the shared screenshot directory when conversationId is %j',
    async (conversationId) => {
      // The filesystem is case-insensitive on Windows and macOS, so a
      // differently-cased spelling is the same shared directory.
      const file = await screenshotPath(conversationId, 'capture.png');
      const { tool } = makeTool();
      const result = await tool.handler({ path: file }, context(conversationId));
      expect(result).toContain('path must be in the workspace');
    },
  );

  it('refuses a workspace child junction that escapes the workspace', async () => {
    // send_file resolves the workspace arm through the realpath resolver, so a
    // junction inside the workspace must not become a read of anything it
    // points at. Pinning this here (not only in the resolver's own tests) means
    // a future switch to the lexical resolver fails this suite.
    const outside = path.join(root, '..', 'forge-send-file-outside');
    await fs.mkdir(outside, { recursive: true });
    try {
      await writeFile(path.join(outside, 'stolen.txt'));
      await fs.symlink(outside, path.join(root, 'link'), 'junction');
      const { tool } = makeTool();

      const result = await tool.handler({ path: 'link/stolen.txt' }, context('conv-a'));

      expect(result).toContain('path must be in the workspace');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses paths outside every root and names the way forward', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-outside-'));
    const file = await writeFile(path.join(outside, 'secret.txt'));
    const { tool } = makeTool();
    try {
      const result = await tool.handler({ path: file }, context('conv-a'));
      expect(result).toBe(
        'Error: path must be in the workspace, a folder listed in extra_file_roots, or this ' +
          "conversation's screenshot directory. To send a file from elsewhere, copy it into the " +
          'workspace first (for example with the shell tool) and send the copy, or ask the user to ' +
          'add its folder to extra_file_roots.',
      );
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('sends a file from an extra_file_roots folder', async () => {
    // The seven refusals this fixes: a Blender chat had just written its renders
    // under `N:/vs code apps/Blender/renders/...`, a folder the owner has in
    // `extra_file_roots` and every file tool reaches, and send_file refused all
    // seven of them.
    const renders = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-send-extra-'));
    const file = path.join(renders, 'pagoda_look', 'corner.png');
    try {
      await writeFile(file);
      const deliverFile = vi.fn(async () => ({ kind: 'queued' as const, chats: 1 }));
      const { tool } = makeTool(deliverFile, { extraRoots: () => [renders] });

      const result = await tool.handler({ path: file }, context('conv-a'));

      expect(result).toBe('Queued corner.png for 1 remote chat(s).');
      expect(deliverFile).toHaveBeenCalledWith(
        expect.objectContaining({ imagePath: await fs.realpath(file) }),
      );
    } finally {
      await fs.rm(renders, { recursive: true, force: true });
    }
  });

  it("refuses a secret under an extra_file_roots folder, with the workspace's own text", async () => {
    // `extra_file_roots` here is `N:/vs code apps`, which holds every other
    // project, so B1's widening also widened what could leave the machine:
    // `send_file` warned about credentials in its description and checked
    // nothing. One guard, one text, whichever root the file came from.
    const extra = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-send-secret-'));
    try {
      const inExtra = path.join(extra, 'other-project', '.env');
      const inWorkspace = path.join(root, 'sub', '.env');
      await writeFile(inExtra, 'API_TOKEN=secret');
      await writeFile(inWorkspace, 'API_TOKEN=secret');
      const deliverFile = vi.fn(async () => ({ kind: 'queued' as const, chats: 1 }));
      const { tool } = makeTool(deliverFile, { extraRoots: () => [extra] });

      const extraRefusal = await tool.handler({ path: inExtra }, context('conv-a'));
      const workspaceRefusal = await tool.handler({ path: inWorkspace }, context('conv-a'));

      const tail =
        ' matched the secret-path pattern `**/.env`. The copy persists on the remote server, ' +
        'so ask the owner to add this exact file to permissions.secret_paths_allow in ' +
        'config.yaml if it must be sent.';
      expect(extraRefusal).toContain(tail);
      expect(workspaceRefusal).toContain(tail);
      // Same words after the path: the roots do not change the refusal.
      expect((extraRefusal as string).slice((extraRefusal as string).indexOf(' matched'))).toBe(
        (workspaceRefusal as string).slice((workspaceRefusal as string).indexOf(' matched')),
      );
      expect(deliverFile).not.toHaveBeenCalled();
    } finally {
      await fs.rm(extra, { recursive: true, force: true });
    }
  });

  it('sends a secret the owner put in permissions.secret_paths_allow', async () => {
    const inWorkspace = path.join(root, 'deploy', '.env');
    await writeFile(inWorkspace, 'API_TOKEN=secret');
    const allowed = await fs.realpath(inWorkspace);
    const deliverFile = vi.fn<UserNotificationService['deliverFile']>(async () => ({
      kind: 'queued' as const,
      chats: 1,
    }));
    const { tool } = makeTool(deliverFile, {
      getConfig: () =>
        ({ permissions: { secret_paths_allow: [allowed] } }) as unknown as ForgeConfig,
    });

    expect(await tool.handler({ path: inWorkspace }, context('conv-a'))).toBe(
      'Queued .env for 1 remote chat(s).',
    );
  });

  it('still refuses a junction inside an extra root that points past every root', async () => {
    // The extra root widens where a file may come from; it does not widen what
    // that folder can reach through a link. Same guard as the workspace arm.
    const renders = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-send-extra-'));
    const escaped = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-send-escaped-'));
    try {
      await writeFile(path.join(escaped, 'stolen.txt'));
      await fs.symlink(escaped, path.join(renders, 'link'), 'junction');
      const { tool } = makeTool(vi.fn(), { extraRoots: () => [renders] });

      const result = await tool.handler(
        { path: path.join(renders, 'link', 'stolen.txt') },
        context('conv-a'),
      );

      expect(result).toContain('path must be in the workspace');
    } finally {
      await fs.rm(renders, { recursive: true, force: true });
      await fs.rm(escaped, { recursive: true, force: true });
    }
  });

  it('names a missing file in an extra root by its real path, not a ../ path', async () => {
    const renders = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-send-extra-'));
    try {
      const { tool } = makeTool(vi.fn(), { extraRoots: () => [renders] });

      const result = await tool.handler(
        { path: path.join(renders, 'gone.png') },
        context('conv-a'),
      );

      expect(result).toBe(`Error: no file at ${path.join(await fs.realpath(renders), 'gone.png')}`);
    } finally {
      await fs.rm(renders, { recursive: true, force: true });
    }
  });

  it('keeps the plain refusal, with no copy hint, for an empty path', async () => {
    const { tool } = makeTool();
    for (const pathArg of ['', '   ']) {
      expect(await tool.handler({ path: pathArg }, context('conv-a'))).toBe(
        "Error: path must be in the workspace or this conversation's screenshot directory.",
      );
    }
  });

  it('refuses another conversation screenshot directory', async () => {
    const file = await screenshotPath('conv-b', 'capture.png');
    const { tool } = makeTool();
    const result = await tool.handler({ path: file }, context('conv-a'));
    expect(result).toContain('path must be in the workspace');
  });

  it.each(['../../x', 'other/conv', 'default'])(
    'refuses screenshot paths when conversationId is %j',
    async (conversationId) => {
      const file = await screenshotPath(conversationId, 'capture.png');
      const { tool } = makeTool();
      const result = await tool.handler({ path: file }, context(conversationId));
      expect(result).toContain('path must be in the workspace');
    },
  );

  it('does not fall back to the shared default screenshot directory without a conversation', async () => {
    const file = await screenshotPath('default', 'capture.png');
    const { tool } = makeTool();
    const result = await tool.handler({ path: file });
    expect(result).toContain('path must be in the workspace');
  });

  it('names a missing workspace file and still refuses directories', async () => {
    const { tool } = makeTool();
    const missing = await tool.handler({ path: 'missing.txt' }, context('conv-a'));
    const directory = await tool.handler({ path: '.' }, context('conv-a'));
    expect(missing).toBe('Error: no file at missing.txt');
    expect(directory).toContain('path must be in the workspace');
  });

  it('suggests the matching file in generated-images', async () => {
    await writeFile(path.join(root, 'generated-images', 'preview.png'));
    const { tool } = makeTool();

    const result = await tool.handler({ path: 'preview.png' }, context('conv-a'));

    expect(result).toBe(
      'Error: no file at preview.png (did you mean generated-images/preview.png?)',
    );
  });

  it('suggests from the configured image output_dir, not the default folder', async () => {
    await writeFile(path.join(root, 'art', 'out', 'preview.png'));
    await writeFile(path.join(root, 'generated-images', 'preview.png'));
    const service = {
      deliverFile: vi.fn(async () => ({ kind: 'queued' as const, chats: 0 })),
    } as unknown as UserNotificationService;
    const tool = makeSendFileTool({
      notifications: service,
      getConfig: () => ({ image_generation: { output_dir: 'art\\out' } }) as unknown as ForgeConfig,
    });

    const result = await tool.handler({ path: 'preview.png' }, context('conv-a'));

    expect(result).toBe('Error: no file at preview.png (did you mean art/out/preview.png?)');
  });

  it('suggests the matching file in this conversation screenshot directory', async () => {
    const screenshot = await fs.realpath(await screenshotPath('conv-a', 'capture.png'));
    const { tool } = makeTool(vi.fn(async () => ({ kind: 'queued' as const, chats: 1 })));

    const result = await tool.handler({ path: 'reports/capture.png' }, context('conv-a'));

    expect(result).toBe(`Error: no file at reports/capture.png (did you mean ${screenshot}?)`);
  });

  it('refuses files over 50 MB and reports their actual size', async () => {
    const file = path.join(root, 'large.bin');
    await fs.writeFile(file, '');
    const actualSize = 50 * 1024 * 1024 + 1;
    await fs.truncate(file, actualSize);
    const { tool } = makeTool();

    const result = await tool.handler({ path: 'large.bin' }, context('conv-a'));

    expect(expectText(result).replace(/[,.]/g, '')).toContain(String(actualSize));
    expect(expectText(result).replace(/[,.]/g, '')).toContain(String(50 * 1024 * 1024));
  });

  it('accepts a file exactly 50 MB', async () => {
    const file = path.join(root, 'limit.bin');
    await fs.writeFile(file, '');
    await fs.truncate(file, 50 * 1024 * 1024);
    const deliverFile = vi.fn(async () => ({ kind: 'queued' as const, chats: 1 }));
    const { tool } = makeTool(deliverFile);

    const result = await tool.handler({ path: 'limit.bin' }, context('conv-a'));

    expect(result).toBe('Queued limit.bin for 1 remote chat(s).');
    expect(deliverFile).toHaveBeenCalledTimes(1);
  });

  it('refuses a zero-byte file', async () => {
    await writeFile(path.join(root, 'empty.txt'), '');
    const { tool } = makeTool();
    const result = await tool.handler({ path: 'empty.txt' }, context('conv-a'));
    expect(result).toContain('empty file');
  });

  it('reports queued rather than sent when a chat is watching', async () => {
    await writeFile(path.join(root, 'report.md'));
    const { tool } = makeTool(vi.fn(async () => ({ kind: 'queued' as const, chats: 1 })));
    const result = await tool.handler({ path: 'report.md' }, context('conv-a'));
    expect(result).toBe('Queued report.md for 1 remote chat(s).');
    expect(result).not.toContain('Sent');
  });

  it('reports when no remote chat is watching, and names where the file went', async () => {
    await writeFile(path.join(root, 'report.md'));
    const { tool } = makeTool(vi.fn(async () => ({ kind: 'queued' as const, chats: 0 })));
    const result = await tool.handler({ path: 'report.md' }, context('conv-a'));
    expect(result).toContain(
      'No remote chat is watching this turn, so report.md was not queued to a phone.',
    );
    // The whole point of the shared wording: the refusal leaves a path the model
    // can name to the user instead of an empty sentence — and it is the same
    // workspace-relative form the rest of the tool prints.
    expect(result).toContain('It is still on disk at report.md — give the user that path');
  });

  it('keeps the absolute path for a file outside the workspace', async () => {
    // A screenshot lives outside the workspace folder, so `displayPath` would
    // have turned it into `../../../…` and lost the folder it is in.
    const shot = await screenshotPath('conv-a', 'shot.png');
    const { tool } = makeTool(vi.fn(async () => ({ kind: 'queued' as const, chats: 0 })));
    const result = await tool.handler({ path: shot }, context('conv-a'));
    // Absolute — a drive letter on Windows, a root slash on Linux/macOS —
    // naming the screenshot folder, not the `../../../…` a relative form
    // would have produced.
    expect(result).toMatch(
      /It is still on disk at (?:[A-Z]:\\|\/).+screenshots[\\/]conv-a[\\/]shot\.png — give the user that path/u,
    );
  });

  it('passes captions through and sends an empty caption when omitted', async () => {
    await writeFile(path.join(root, 'report.md'));
    const deliverFile = vi.fn<UserNotificationService['deliverFile']>(async () => ({
      kind: 'queued' as const,
      chats: 1,
    }));
    const { tool } = makeTool(deliverFile);
    await tool.handler({ path: 'report.md', caption: 'Review this report.' }, context('conv-a'));
    await tool.handler({ path: 'report.md' }, context('conv-a'));
    expect(deliverFile.mock.calls[0]?.[0]).toMatchObject({ text: 'Review this report.' });
    expect(deliverFile.mock.calls[1]?.[0]).toMatchObject({ text: '' });
  });

  it('refuses a caption over 1024 code points but accepts one of 1024 emoji', async () => {
    // The schema's maxLength and Telegram's caption limit both mean characters.
    // Measuring an emoji-heavy caption in UTF-16 code units would refuse text
    // that fits, and the sender's trim could cut a surrogate pair.
    await writeFile(path.join(root, 'report.md'));
    const deliverFile = vi.fn(async () => ({ kind: 'queued' as const, chats: 1 }));
    const { tool } = makeTool(deliverFile);

    const fits = '🖼'.repeat(1024);
    expect(fits.length).toBe(2048);
    expect(await tool.handler({ path: 'report.md', caption: fits }, context('conv-a'))).toContain(
      'Queued',
    );

    const tooLong = await tool.handler(
      { path: 'report.md', caption: '🖼'.repeat(1025) },
      context('conv-a'),
    );
    expect(tooLong).toContain('caption must be text no longer than 1024 characters');
    expect(deliverFile).toHaveBeenCalledTimes(1);
  });

  it('includes the safety routing text in the definition', () => {
    const { tool } = makeTool();
    expect(tool.definition.function.description).toContain(
      'Send only files you created or the user asked for',
    );
  });

  it('says in the schema which roots a path may come from', () => {
    const { tool } = makeTool();
    expect(tool.definition.function.description).toContain(
      'from a folder listed in `extra_file_roots`',
    );
    const properties = tool.definition.function.parameters['properties'] as Record<
      string,
      { description?: string }
    >;
    expect(properties['path']?.description).toContain('an absolute path inside the workspace');
  });

  it('uses fetch permission without additional permissions', () => {
    const { tool } = makeTool();
    expect(tool.permission).toBe('fetch');
    expect(tool.additionalPermissions).toBeUndefined();
    expect(tool.approval).toBeUndefined();
    expect(tool.definition.function.parameters['required']).toEqual(['path']);
    expect(
      (tool.definition.function.parameters['properties'] as Record<string, { maxLength?: number }>)[
        'caption'
      ]?.maxLength,
    ).toBe(1024);
    expect(tool.definition.function.parameters['additionalProperties']).toBe(false);
    expect(tool.requiresVision).toBeUndefined();
    expect(tool.advertise).toBeUndefined();
    expect(tool.mutation).toBeUndefined();
  });

  it('refuses the delivery past the per-turn limit using the shared service budget', async () => {
    await writeFile(path.join(root, 'report.md'));
    const { tool } = makeTool(notifications.deliverFile.bind(notifications));
    const sink = vi.fn(async () => 1);
    notifications.addSink(sink);

    for (let index = 0; index < FILE_DELIVERY_TURN_LIMIT; index += 1) {
      expect(await tool.handler({ path: 'report.md' }, context('conv-a'))).toContain('Queued');
    }
    const overLimit = await tool.handler({ path: 'report.md' }, context('conv-a'));

    expect(overLimit).toContain(
      `File delivery limit reached: ${FILE_DELIVERY_TURN_LIMIT} of ${FILE_DELIVERY_TURN_LIMIT}`,
    );
    expect(sink).toHaveBeenCalledTimes(FILE_DELIVERY_TURN_LIMIT);
  });

  it('resets the shared file budget for the next turn', async () => {
    await writeFile(path.join(root, 'report.md'));
    const { tool } = makeTool(notifications.deliverFile.bind(notifications));
    notifications.addSink(async () => 1);
    for (let index = 0; index < FILE_DELIVERY_TURN_LIMIT; index += 1) {
      await tool.handler({ path: 'report.md' }, context('conv-a'));
    }
    expect(await tool.handler({ path: 'report.md' }, context('conv-a'))).toContain(
      'File delivery limit reached',
    );

    notifications.resetTurn('conv-a');

    expect(await tool.handler({ path: 'report.md' }, context('conv-a'))).toContain('Queued');
  });
});
