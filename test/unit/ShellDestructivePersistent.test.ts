import { describe, expect, it } from 'vitest';
import { classifyShellCommand, type ShellSecretCheck } from '../../src/tools/shellPolicy';

/**
 * Item 4 of the 2026-12-30 security audit: destructive and persistent commands that
 * ran with no card. A `dangerous` classification is the card. Every "stays" row is
 * the same table, so a rule that matches a substring instead of a whole token, or a
 * read form of a write command, fails here.
 */
const ctx = (shell: 'bash' | 'pwsh'): ShellSecretCheck =>
  shell === 'bash'
    ? { home: '/home/someone', cwd: '/work/repo', platform: 'linux' }
    : { home: 'C:/Users/someone', cwd: 'C:/work/repo', platform: 'win32' };

const classOf = (command: string, shell: 'bash' | 'pwsh') =>
  classifyShellCommand(command, shell, ctx(shell)).classification;

describe('destructive and persistent commands are dangerous (a card)', () => {
  const dangerousRows: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    // find: a delete, or an exec that runs rm on what find matched.
    ['find . -name "*.log" -delete', 'bash'],
    ['find . -name "*.log" -exec rm {} \\;', 'bash'],
    ['find . -exec rm -rf {} +', 'bash'],
    ['find . -execdir rm {} \\;', 'bash'],
    // Disks and filesystems.
    ['Format-Volume -DriveLetter D', 'pwsh'],
    ['Clear-Disk 1', 'pwsh'],
    ['Initialize-Disk 1', 'pwsh'],
    ['Remove-Partition -DiskNumber 1', 'pwsh'],
    ['mkfs.ext4 /dev/sdb1', 'bash'],
    ['dd if=x of=/dev/sda', 'bash'],
    // .NET deletes, called from PowerShell.
    ['[IO.Directory]::Delete("C:\\x", $true)', 'pwsh'],
    ['[System.IO.Directory]::Delete("C:\\x")', 'pwsh'],
    ['[IO.File]::Delete("C:\\x")', 'pwsh'],
    // Shell startup files: any shell write (redirect, tee, Set-/Add-Content, Out-File).
    ['echo "x" >> ~/.bashrc', 'bash'],
    ['echo x > ~/.zshrc', 'bash'],
    ['echo x >> ~/.profile', 'bash'],
    ['echo x >> ~/.bash_profile', 'bash'],
    ['echo x >> ~/.zprofile', 'bash'],
    ['echo x >> ~/.config/fish/config.fish', 'bash'],
    ['tee -a ~/.bashrc', 'bash'],
    ['Add-Content $PROFILE "x"', 'pwsh'],
    ['Set-Content $PROFILE "x"', 'pwsh'],
    ['"x" | Out-File $PROFILE', 'pwsh'],
    // Git hooks and git/ssh config that run code later.
    ['echo x > .git/hooks/pre-commit', 'bash'],
    ['echo x > .git\\hooks\\pre-commit', 'pwsh'],
    ['cp x .git/hooks/post-checkout', 'bash'],
    ['Copy-Item x .git\\hooks\\post-checkout', 'pwsh'],
    ['echo x >> ~/.gitconfig', 'bash'],
    ['echo key >> ~/.ssh/authorized_keys', 'bash'],
    ['git config core.hooksPath /tmp/h', 'bash'],
    ['git config --local core.hooksPath h', 'bash'],
    ['git config --global core.hooksPath h', 'pwsh'],
    ['git config core.fsmonitor ./x', 'bash'],
    ['git config core.sshCommand "ssh -i k"', 'bash'],
    // Scheduled jobs.
    ['crontab -e', 'bash'],
    ['crontab -r', 'bash'],
    ['crontab file.txt', 'bash'],
    ['schtasks /create /tn x /tr y /sc daily', 'pwsh'],
    ['Register-ScheduledTask -TaskName x -Action $a', 'pwsh'],
  ];

  it.each(dangerousRows)('%s (%s) asks', (command, shell) => {
    expect(classOf(command, shell)).toBe('dangerous');
  });
});

describe('read forms and ordinary writes stay free of a card', () => {
  const freeRows: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['find . -name "*.ts"', 'bash'],
    ['find . -type f -print', 'bash'],
    ['git config --get user.name', 'bash'],
    ['git config --get core.hooksPath', 'bash'],
    ['git config --list', 'bash'],
    ['git config user.name', 'bash'],
    ['git config core.hooksPath', 'bash'],
    ['crontab -l', 'bash'],
    ['schtasks /query /tn x', 'pwsh'],
    ['cat ~/.bashrc', 'bash'],
    ['cat ~/.bashrc > out.txt', 'bash'],
    ['ls .git/hooks', 'bash'],
    ['Get-Content $PROFILE', 'pwsh'],
    ['Remove-Item foo.txt', 'pwsh'],
    ['echo x > out.txt', 'bash'],
  ];

  it.each(freeRows)('%s (%s) is not dangerous', (command, shell) => {
    expect(classOf(command, shell)).not.toBe('dangerous');
  });

  it('pins the two read-only forms the acceptance criteria name', () => {
    expect(classOf('find . -name "*.ts"', 'bash')).toBe('read_only');
    expect(classOf('git config --get user.name', 'bash')).toBe('read_only');
  });
});

describe('Select-Object does not hide a recursive delete (regression, no code change)', () => {
  it('a recursive Remove-Item inside a Select-Object block is dangerous', () => {
    expect(
      classOf('Get-ChildItem | Select-Object { Remove-Item $_ -Recurse -Force }', 'pwsh'),
    ).toBe('dangerous');
  });

  it('a non-recursive Remove-Item inside a Select-Object block is normal, like plain Remove-Item', () => {
    expect(classOf('Get-ChildItem | Select-Object { Remove-Item $_ }', 'pwsh')).toBe('normal');
    expect(classOf('Remove-Item foo.txt', 'pwsh')).toBe('normal');
  });
});
