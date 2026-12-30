/**
 * Regression contract for desktopDriver.ps1's teardown path. A bare synthetic
 * RIGHTUP at the current cursor can open an Electron context menu even when no
 * desktop_click tool ran, so cleanup must release only inputs that are down.
 */
import { describe, expect, it } from 'vitest';
import driverScript from '../../src/tools/desktop/desktopDriver.ps1';

function functionBody(name: string): string {
  const match = driverScript.match(new RegExp(`function ${name} \\{([\\s\\S]*?)\\r?\\n\\}`));
  if (!match?.[1]) throw new Error(`missing PowerShell function ${name}`);
  return match[1];
}

describe('desktop driver release safety', () => {
  it('checks Windows input state before emitting mouse-button releases', () => {
    expect(driverScript).toContain('GetAsyncKeyState(int vKey)');
    const releaseAll = functionBody('Send-ReleaseAll');

    expect(releaseAll).toMatch(/if \(Test-InputDown 0x01\).*0x0004/);
    expect(releaseAll).toMatch(/if \(Test-InputDown 0x02\).*0x0010/);
    expect(releaseAll).toMatch(/if \(Test-InputDown 0x04\).*0x0040/);
  });

  it('does not call SendInput when teardown has nothing to release', () => {
    const releaseAll = functionBody('Send-ReleaseAll');
    const emptyGuard = releaseAll.indexOf('if ($ups.Count -eq 0) { return }');
    const send = releaseAll.indexOf('Send-Inputs $ups');

    expect(emptyGuard).toBeGreaterThanOrEqual(0);
    expect(send).toBeGreaterThan(emptyGuard);
  });

  it('a failed release is reported, never answered ok (U18-04)', () => {
    const releaseAll = functionBody('Send-ReleaseAll');
    expect(releaseAll).not.toMatch(/catch \{\s*\}/);
    expect(releaseAll).toMatch(/catch \{ throw "could not release held keys\/buttons/);
    // The one-shot and the end-of-script cleanup exit non-zero on failure.
    expect(driverScript).toMatch(
      /-ReleaseAll'\) \{\r?\n {2}try \{ Send-ReleaseAll \} catch \{[^\n]*exit 5 \}/,
    );
    expect(driverScript).toMatch(/try \{ Send-ReleaseAll \} catch \{\r?\n[^\n]*\r?\n {2}exit 5/);
  });
});

describe('desktop driver held-input tracking (R4)', () => {
  /** One switch-case body; the indent is the closing brace's (8 inside the
   * inner switch, 4 for the cases above the gate since Neon fix 5). */
  function caseBody(name: string, indent: number): string {
    const match = driverScript.match(new RegExp(`'${name}' \\{([\\s\\S]*?)\\r?\\n {${indent}}\\}`));
    if (!match?.[1]) throw new Error(`missing op case '${name}'`);
    return match[1];
  }

  it('Send-ReleaseAll releases the tracked button and keys before the OS sweep', () => {
    const releaseAll = functionBody('Send-ReleaseAll');
    expect(releaseAll).toMatch(/if \(\$script:heldButton -ne ''\) \{/);
    expect(releaseAll).toMatch(/New-MouseInput 0 0 \$upFlag 0/);
    expect(releaseAll).toMatch(/\$script:heldButton = ''/);
    expect(releaseAll).toMatch(/for \(\$i = \$script:heldKeys\.Count - 1; \$i -ge 0; \$i--\) \{/);
    expect(releaseAll).toMatch(/New-DescriptorInput \$script:heldKeys\[\$i\] \$true/);
    expect(releaseAll).toMatch(/\$script:heldKeys\.Clear\(\)/);
  });

  it('the modifier sweep includes 0xA5 (VK_RMENU / AltGr)', () => {
    const releaseAll = functionBody('Send-ReleaseAll');
    expect(releaseAll).toMatch(
      /foreach \(\$vk in @\(0x11, 0xA2, 0xA3, 0x10, 0xA0, 0xA1, 0x12, 0xA4, 0xA5, 0x5B, 0x5C\)\)/,
    );
  });

  it('key_down tracks non-modifier keys only; the mouse ops track the button', () => {
    const keyDown = caseBody('key_down', 8);
    expect(keyDown).toMatch(/\$MODIFIER_VKS -notcontains \$vk/);
    expect(keyDown).toMatch(/\$script:heldKeys\.Add\(\$d\)/);
    const mouseDown = caseBody('mouse_down', 8);
    expect(mouseDown).toMatch(/\$script:heldButton = \$btn/);
    // Neon fix 5: mouse_up moved above the Test-Target gate — releasing the
    // button is a safety release, not new input injection.
    const mouseUp = caseBody('mouse_up', 4);
    expect(mouseUp).toMatch(/if \(\$script:heldButton -eq \$btn\) \{ \$script:heldButton = '' \}/);
    expect(mouseUp).not.toMatch(/Test-Target/);
  });

  it('the one-shot child receives the held key names via -HeldKeys', () => {
    // A scan-only key (wVk=0) has no VK the OS sweep can query in a dead
    // process, so the transport names the held keys on the one-shot args.
    expect(driverScript).toMatch(/\$hkIndex = \[array\]::IndexOf\(\$args, '-HeldKeys'\)/);
    expect(driverScript).toMatch(/Send-Inputs @\(\(New-KeyInput \$n \$true\)\)/);
  });
});
