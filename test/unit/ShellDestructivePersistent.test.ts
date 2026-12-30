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

describe('dd writes to a real device only (follow-up)', () => {
  const ddAsks: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['dd if=x of=/dev/sdb1', 'bash'],
    ['dd if=x of=/dev/nvme0n1', 'bash'],
    ['dd if=x of=/dev/disk2', 'bash'],
    ['dd if=x of=/dev/mmcblk0', 'bash'],
    ['dd if=x of=/dev/hda', 'bash'],
    ['dd if=x of=/dev/vda', 'bash'],
    ['dd if=x of=\\\\.\\PhysicalDrive1', 'pwsh'],
  ];
  it.each(ddAsks)('%s (%s) asks', (command, shell) => {
    expect(classOf(command, shell)).toBe('dangerous');
  });

  const ddFree: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['dd if=x of=/dev/null', 'bash'],
    ['dd if=x of=/dev/zero', 'bash'],
    ['dd if=/dev/zero of=/dev/stdout', 'bash'],
    ['dd if=x of=/dev/stderr', 'bash'],
    ['dd if=x of=/dev/fd/1', 'bash'],
    ['dd if=x of=out.bin', 'bash'],
    ['dd if=x of=/tmp/out.img', 'bash'],
  ];
  it.each(ddFree)('%s (%s) is not dangerous', (command, shell) => {
    expect(classOf(command, shell)).not.toBe('dangerous');
  });
});

describe('startup files, the PowerShell profile and the Startup folder are persistent (follow-up)', () => {
  const persistAsks: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['echo x >> ~/.bash_login', 'bash'],
    ['echo x > ~/.zshenv', 'bash'],
    ['echo x >> ~/.zlogin', 'bash'],
    ['echo x >> ~/.config/fish/conf.d/evil.fish', 'bash'],
    ['echo x | tee -a ~/.zshenv', 'bash'],
    ['cp x ~/.zlogin', 'bash'],
    ['cp x.fish ~/.config/fish/conf.d/evil.fish', 'bash'],
    ['echo x >> C:\\Users\\someone\\Documents\\PowerShell\\profile.ps1', 'pwsh'],
    [
      'Add-Content "C:\\Users\\someone\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1" "x"',
      'pwsh',
    ],
    ['Copy-Item x.ps1 C:\\Users\\someone\\Documents\\PowerShell\\profile.ps1', 'pwsh'],
    [
      'echo x > "C:\\Users\\someone\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\run.bat"',
      'pwsh',
    ],
    [
      'Copy-Item x.bat "C:\\Users\\someone\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\"',
      'pwsh',
    ],
  ];
  it.each(persistAsks)('%s (%s) asks', (command, shell) => {
    expect(classOf(command, shell)).toBe('dangerous');
  });

  const persistFree: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['cat ~/.zshenv', 'bash'],
    ['cat ~/.bash_login', 'bash'],
    ['cat ~/.zlogin > out.txt', 'bash'],
    ['ls ~/.config/fish/conf.d/', 'bash'],
    ['cp ~/.zshenv /tmp/backup', 'bash'],
    ['Get-Content $PROFILE', 'pwsh'],
    ['Get-Content "C:\\Users\\someone\\Documents\\PowerShell\\profile.ps1"', 'pwsh'],
    [
      'Get-ChildItem "C:\\Users\\someone\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup"',
      'pwsh',
    ],
    [
      'Copy-Item "C:\\Users\\someone\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\run.bat" C:\\Users\\someone\\Desktop\\',
      'pwsh',
    ],
  ];
  it.each(persistFree)('%s (%s) is not dangerous', (command, shell) => {
    expect(classOf(command, shell)).not.toBe('dangerous');
  });
});

describe('git -c keys that run code are the same stop as the config write (follow-up)', () => {
  const gitAsks: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['git -c core.hooksPath=/tmp/evil commit -m x', 'bash'],
    ['git -c core.fsmonitor=/tmp/x status', 'bash'],
    ['git -c core.sshCommand=evil fetch', 'bash'],
    ['git -c Core.HooksPath=/tmp/x status', 'bash'],
    ['git -c core.hooksPath=C:/evil status', 'pwsh'],
  ];
  it.each(gitAsks)('%s (%s) asks', (command, shell) => {
    expect(classOf(command, shell)).toBe('dangerous');
  });

  const gitFree: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['git -c user.name=x commit -m y', 'bash'],
    ['git -c user.name=x status', 'pwsh'],
  ];
  it.each(gitFree)('%s (%s) is not dangerous', (command, shell) => {
    expect(classOf(command, shell)).not.toBe('dangerous');
  });
});

describe('review bypasses: git global config forms, colon-bound PowerShell params, find running a shell (follow-up 2)', () => {
  const bypassAsks: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['git --config-env=core.hooksPath=X status', 'bash'],
    ['git --config-env core.hooksPath=X status', 'bash'],
    ['git -ccore.hooksPath=x status', 'bash'],
    ['git --config-env=Core.HooksPath=X log', 'bash'],
    ['git -ccore.fsmonitor=x status', 'bash'],
    ['Set-Content -Path:$PROFILE "x"', 'pwsh'],
    ['Out-File -FilePath:$PROFILE -Append', 'pwsh'],
    ['Copy-Item a -Destination:$HOME/.bashrc', 'pwsh'],
    ['Add-Content -Path:"C:\\Users\\someone\\Documents\\PowerShell\\profile.ps1" x', 'pwsh'],
    ['find . -exec sh -c "rm {}" \\;', 'bash'],
    ['find . -exec bash -c "rm {}" \\;', 'bash'],
    ['find . -exec zsh -c "rm {}" \\;', 'bash'],
    ['find . -exec dash -c "rm {}" \\;', 'bash'],
    ['find . -exec pwsh -c "rm {}" \\;', 'bash'],
    ['find . -execdir sh -c "rm {}" \\;', 'bash'],
    ['find . -exec sh -c "rm {}" +', 'bash'],
    ['find . -exec sh -c "echo ok && unlink {}" \\;', 'bash'],
    ['find . -exec sh -c "ls; shred {}" \\;', 'bash'],
    ['find . -exec /bin/rm -f {} +', 'bash'],
  ];
  it.each(bypassAsks)('%s (%s) asks', (command, shell) => {
    expect(classOf(command, shell)).toBe('dangerous');
  });

  const bypassFree: Array<[command: string, shell: 'bash' | 'pwsh']> = [
    ['git --config-env=user.name=X log', 'bash'],
    ['git -cuser.name=x log', 'bash'],
    ['Set-Content -Path:notes.txt x', 'pwsh'],
    ['Out-File -FilePath:out.txt -Append', 'pwsh'],
    ['find . -exec sh -c "echo {}" \\;', 'bash'],
    ['find . -exec grep -l rm {} +', 'bash'],
    ['find . -exec sh -c "rmdir {}" \\;', 'bash'],
    ['find . -exec sh -c "cat {} | grep rm" \\;', 'bash'],
    ['find . -name "*.rm" -print', 'bash'],
  ];
  it.each(bypassFree)('%s (%s) is not dangerous', (command, shell) => {
    expect(classOf(command, shell)).not.toBe('dangerous');
  });
});
