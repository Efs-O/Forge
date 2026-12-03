/** Shared explanation appended when a key is absent from SecretStorage.
 * VS Code remote windows read the client machine's keychain, so the hint must
 * identify where the key is stored without telling users to move it.
 */
export const PER_COMPUTER_SECRET_HINT =
  'Keys are stored per computer: a VS Code tunnel or SSH window reads the keychain of the computer you are typing on, not the one it is connected to.';
