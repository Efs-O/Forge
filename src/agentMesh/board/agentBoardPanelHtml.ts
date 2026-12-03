import * as vscode from 'vscode';
import { getNonce } from '../../util/webviewNonce';

export function buildAgentBoardHtml(extensionUri: vscode.Uri, webview: vscode.Webview): string {
  const jsUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'agentBoard.js'),
  );
  const cssUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'agentBoard.css'),
  );
  const nonce = getNonce();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource} 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Forge: Agent Board</title>
  <link rel="stylesheet" href="${cssUri}">
</head>
<body><div id="app"></div><script nonce="${nonce}" src="${jsUri}"></script></body>
</html>`;
}
