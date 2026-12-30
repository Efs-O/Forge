import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTACT_WORKSPACE_COPY_IGNORED,
  ContactInstructionsLoader,
} from '../../src/remote/ContactInstructionsLoader';

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

async function harness(): Promise<{ workspace: string; home: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-contact-instructions-'));
  directories.push(root);
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  await fs.mkdir(path.join(workspace, '.forge'), { recursive: true });
  await fs.mkdir(path.join(home, '.forge'), { recursive: true });
  return { workspace, home };
}

describe('ContactInstructionsLoader', () => {
  it('reads the home copy and never the workspace copy', async () => {
    const { workspace, home } = await harness();
    await fs.writeFile(path.join(home, '.forge', 'contact-instructions.md'), 'home words', 'utf8');
    await fs.writeFile(
      path.join(workspace, '.forge', 'contact-instructions.md'),
      'workspace words',
      'utf8',
    );
    expect(new ContactInstructionsLoader(workspace, home).load()).toBe('home words');
  });

  it('tells the owner once that a workspace copy is ignored', async () => {
    const { workspace, home } = await harness();
    await fs.writeFile(
      path.join(workspace, '.forge', 'contact-instructions.md'),
      'workspace words',
      'utf8',
    );
    const loader = new ContactInstructionsLoader(workspace, home);
    expect(loader.load()).toBeUndefined();
    expect(loader.takeWorkspaceCopyNotice()).toBe(CONTACT_WORKSPACE_COPY_IGNORED);
    // Once per window: a second read hands out nothing.
    expect(loader.load()).toBeUndefined();
    expect(loader.takeWorkspaceCopyNotice()).toBeUndefined();
  });

  it('says nothing when there is no workspace copy to ignore', async () => {
    const { workspace, home } = await harness();
    const loader = new ContactInstructionsLoader(workspace, home);
    expect(loader.load()).toBeUndefined();
    expect(loader.takeWorkspaceCopyNotice()).toBeUndefined();
  });

  it('refuses a home copy over the byte cap', async () => {
    const { workspace, home } = await harness();
    await fs.writeFile(
      path.join(home, '.forge', 'contact-instructions.md'),
      'a'.repeat(20_001),
      'utf8',
    );
    expect(() => new ContactInstructionsLoader(workspace, home).load()).toThrow(
      /exceed 20000 bytes/,
    );
  });
});
