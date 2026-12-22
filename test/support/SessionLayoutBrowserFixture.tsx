import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentKind, AgentLink, AgentLinks } from '../../src/agentMesh/links/chatAgentLinks';
import type {
  ModelEntry,
  SessionHistoryMeta,
  SessionTabMeta,
} from '../../src/sidebar/messageBridge';
import { Header } from '../../webview-ui/src/components/Header';
import { ChatHeader, ChatHeaderControls } from '../../webview-ui/src/components/ChatHeader';
import { HistoryList } from '../../webview-ui/src/components/HistoryList';
import { InputRow } from '../../webview-ui/src/components/InputRow';
import { SLASH_COMMANDS } from '../../webview-ui/src/slashCommands';

type LinkCase = 'default' | 'many' | 'one';

declare global {
  interface Window {
    setSessionLayoutTheme(theme: 'dark' | 'light' | 'high-contrast'): void;
    /** Swaps the top bar's link set for the wrap tests: the pair, many, or one chip. */
    setSessionLayoutLinks(value: LinkCase): void;
    sessionLayoutActions: string[];
  }
}

function agentLink(kind: AgentKind, sessionId: string, title: string): AgentLink {
  return {
    kind,
    sessionId,
    cwd: 'C:/repo',
    title,
    linkedAt: 1,
    lastUsedAt: 1,
    origin: 'forge-created',
  };
}

const defaultLinks: AgentLinks = {
  codex: agentLink('codex', '22222222-2222-4222-8222-222222222222', 'Codex layout review'),
  claude: agentLink('claude', '11111111-1111-4111-8111-111111111111', 'Claude layout review'),
};

// The many-links case: four agent links plus seven Forge chats (six chips and
// the +1 overflow), enough to force the strip onto a wrapped second row.
const manyLinks: AgentLinks = {
  ...defaultLinks,
  copilot: agentLink('copilot', '33333333-3333-4333-8333-333333333333', 'Copilot layout review'),
  antigravity: agentLink(
    'antigravity',
    '44444444-4444-4444-8444-444444444444',
    'Antigravity layout review',
  ),
};

// One chip stays on row 1 above 360px; at 360px and below the strip still
// takes the full-width second row. Codex only, so the later Unlink click finds it.
const oneLinks: AgentLinks = { codex: defaultLinks.codex };

const manyChats: { id: string; title: string }[] = Array.from({ length: 7 }, (_unused, index) => ({
  id: `chat-${index}`,
  title: `Chat number ${index + 1}`,
}));

// A model name long enough to squeeze the lane's side columns at narrow widths.
const LONG_MODEL: ModelEntry = {
  name: 'strata-qwen4-ista-iq3xxs-multi-longest-name',
  provider: 'local',
};

const openItems: SessionTabMeta[] = [
  {
    id: 'open-codex',
    title: 'A title long enough to exercise the flexible session column',
    createdAt: 1,
    updatedAt: 1,
    messageCount: 8,
    title_source: 'prompt',
    origin_agent: 'Codex',
    keep_open: true,
  },
  {
    id: 'open-you',
    title: 'A second conversation title',
    createdAt: 1,
    updatedAt: 1,
    messageCount: 3,
  },
];

const archived: SessionHistoryMeta[] = openItems.map((item) => ({
  id: `closed-${item.id}`,
  title: item.title,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt,
  messageCount: item.messageCount,
  title_source: item.title_source,
  origin_agent: item.origin_agent,
}));

const noop = (): void => {
  // InputRow's fire-and-forget callbacks: the layout tests never invoke them.
};

function Fixture(): React.ReactElement {
  const [expanded, setExpanded] = useState(true);
  const [title, setTitle] = useState('A long active session title for responsive layout');
  const [open, setOpen] = useState(openItems);
  const [linkCase, setLinkCase] = useState<LinkCase>('default');
  window.sessionLayoutActions ??= [];
  const record = (action: string): void => {
    window.sessionLayoutActions.push(action);
  };
  window.setSessionLayoutTheme = (theme) => {
    document.body.className =
      theme === 'light'
        ? 'vscode-light'
        : theme === 'high-contrast'
          ? 'vscode-high-contrast'
          : 'vscode-dark';
  };
  window.setSessionLayoutLinks = (value) => setLinkCase(value);
  const links = linkCase === 'many' ? manyLinks : linkCase === 'one' ? oneLinks : defaultLinks;
  return (
    <div id="forge-root">
      <Header
        workspace={{
          name: 'Forge',
          path: 'C:/repo',
          extraRoots: 0,
          stale: false,
          forgeIconUri:
            'data:image/svg+xml,' +
            encodeURIComponent(
              '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
                '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor"/>' +
                '<rect x="9" y="4" width="1.5" height="3" rx="0.5" fill="currentColor"/>' +
                '<rect x="13.5" y="4" width="1.5" height="3" rx="0.5" fill="currentColor"/>' +
                '<rect x="9" y="17" width="1.5" height="3" rx="0.5" fill="currentColor"/>' +
                '<rect x="13.5" y="17" width="1.5" height="3" rx="0.5" fill="currentColor"/>' +
                '<rect x="4" y="9" width="3" height="1.5" rx="0.5" fill="currentColor"/>' +
                '<rect x="4" y="13.5" width="3" height="1.5" rx="0.5" fill="currentColor"/>' +
                '<rect x="17" y="9" width="3" height="1.5" rx="0.5" fill="currentColor"/>' +
                '<rect x="17" y="13.5" width="3" height="1.5" rx="0.5" fill="currentColor"/>' +
                '</svg>',
            ),
        }}
        controls={
          <ChatHeaderControls
            historyExpanded={expanded}
            agentLinks={links}
            messagedChats={linkCase === 'many' ? manyChats : []}
            onUnlinkAgent={(kind) => record(`unlink:${kind}`)}
            onNew={() => {
              record('new');
              setTitle('Untitled chat');
            }}
            onToggleHistory={() => setExpanded((value) => !value)}
          />
        }
      />
      <div id="forge-chat-card">
        <aside id="chats-panel" aria-label="Forge sessions">
          <ChatHeader title={title} onRename={setTitle} />
          <HistoryList
            items={[]}
            archived={archived}
            openItems={open}
            activeId="open-codex"
            jobs={[
              {
                id: 'job-check',
                name: 'Engine update',
                enabled: true,
                schedule: 'daily at 08:00',
                description: 'Engine update job',
                lastOutcomeLabel: 'ok',
                consecutiveFailures: 0,
                lastRun: null,
                runningConversationId: null,
              },
            ]}
            onOpenJob={(id) => record(`job:${id}`)}
            expanded={expanded}
            onDismiss={() => setExpanded(false)}
            onResetApprovals={(id) => record(`reset-approvals:${id}`)}
            onRestore={(id) => record(`restore:${id}`)}
            onDelete={(id) => record(`delete:${id}`)}
            onRename={(id, value) => record(`rename:${id}:${value}`)}
            onClose={(id) => {
              record(`close:${id}`);
              setOpen((items) => items.filter((item) => item.id !== id));
            }}
            onSetKeepOpen={(id, keep) => {
              record(`pin:${id}:${keep}`);
              setOpen((items) =>
                items.map((item) => (item.id === id ? { ...item, keep_open: keep } : item)),
              );
            }}
            onSwitchOpen={(id) => record(`switch:${id}`)}
          />
        </aside>
        <div id="transcript-slot" style={{ flex: 1 }}>
          <div className="messages-pane" id="messages-pane" />
        </div>
        <div id="composer-area">
          <InputRow
            onSend={() => record('send')}
            onCancel={noop}
            streaming={false}
            backendReady
            voiceEnabled
            prefillText={null}
            onPrefillConsumed={noop}
            clankerMode={false}
            onRunSlashCommand={noop}
            slashCommands={SLASH_COMMANDS}
            models={[LONG_MODEL]}
            activeModel={LONG_MODEL.name}
            onModelChange={noop}
            modelPickerDisabled={false}
            remote={{ transports: ['Telegram'], paired: true }}
            activeConversationId="open-codex"
            retentionReady
            openConversationIds={new Set(['open-codex'])}
            onDraftBearingConversationIds={noop}
            nextSuggestion={undefined}
            onNextSuggestionCleared={noop}
            budget={{ tokenUsed: 129_000, tokenMax: 262_144 }}
          />
        </div>
      </div>
    </div>
  );
}

const mount = document.getElementById('root');
if (!mount) throw new Error('session layout fixture root was not found');
createRoot(mount).render(<Fixture />);
