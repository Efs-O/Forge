/** Recovery command available when config loading stops activation. It runs the
 * migration against the exact config path that failed, then asks for a reload;
 * it cannot apply the migrated config in the current window. The healthy path
 * registers the same command, so keep registration paths mutually exclusive.
 */
import * as vscode from 'vscode';
import { runPolicyMigration } from '../config/policyMigration';
import type { ConfigTrustSource } from '../config/workspaceConfigTrustRecord';
import { errorMessage } from '../util/describeError';

export function registerPolicyMigrationRecovery(
  configPath: string,
  trust: ConfigTrustSource,
): vscode.Disposable {
  return vscode.commands.registerCommand('forge.movePolicy', async () => {
    try {
      const result = runPolicyMigration(configPath, { trust });
      const moved =
        result.movedKeys.length > 0
          ? `moved ${result.movedKeys.length} policy key(s) into ${result.policyPath}`
          : `found no policy key in ${configPath} to move`;
      const untouched = result.policyWritten
        ? ''
        : '\npolicy.yaml already held exactly this content, so it was left untouched; ' +
          'the config side of the move is now finished.';
      const picked = await vscode.window.showInformationMessage(
        `Forge: ${moved}. Backup: ${result.backupPath}.${untouched}` +
          '\nThis window has no config loaded, so reload it to read the result.',
        'Reload now',
      );
      if (picked === 'Reload now')
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (err) {
      void vscode.window.showErrorMessage(`Forge: ${errorMessage(err)}`);
    }
  });
}
