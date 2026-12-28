/**
 * The webview → host message boundary (audit re-score fix 1).
 *
 * Every `onDidReceiveMessage` handler now parses before it dispatches, so the
 * two things this file pins are: every message `webview-ui/src` really posts
 * passes its panel's schema (a schema that rejects a real message would drop a
 * working feature), and a malformed one is dropped with exactly one warning
 * line naming the panel, the `type` it looked like and where the schema
 * objected — without throwing and without posting anything back.
 *
 * Samples are written from the `postMessage` call sites, not from the types:
 * what the webview sends is the contract the host has to keep accepting.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { getLogger } from '../../src/util/logger';
import { parseWebviewMessage } from '../../src/util/webviewMessageBoundary';
import { webviewToHostSchema } from '../../src/sidebar/webviewMessageSchema';
import { setupPlaceholderToHostSchema } from '../../src/sidebar/setupMessages';
import { modelManagerPanelToHostSchema } from '../../src/sidebar/modelManager/modelManagerMessagesSchema';
import { agentBoardPanelToHostSchema } from '../../src/agentMesh/board/agentBoardPanelMessagesSchema';
import { monitorPanelToHostSchema } from '../../src/monitor/monitorMessagesSchema';
import type { AgentBoardPanelToHost } from '../../src/agentMesh/board/AgentBoardPanelMessages';
import type { MonitorPanelToHost } from '../../src/monitor/monitorTypes';
import type { ModelManagerPanelToHost } from '../../src/sidebar/modelManager/messages';
import type { SetupPlaceholderToHost } from '../../src/sidebar/setupMessages';
import type { WebviewToHost } from '../../src/sidebar/messageBridge';

/** One image attachment, as `useAttachments.ts` builds it for a `send`. */
const ATTACHMENT = {
  name: 'screenshot.png',
  mediaType: 'image/png',
  data: 'cG5nLWJ5dGVz',
};

/** What `WebviewDiagnostics.ts` puts in `summary` on every heartbeat. */
const DIAGNOSTIC_SUMMARY = {
  uptimeMs: 4_312,
  hostMessages: 18,
  messageTypes: { token: 1_540, done: 12 },
  renders: 96,
  inputChanges: 7,
  activeConversationId: 'c-1',
  displayedMessages: 24,
  renderedMessages: 24,
  heapUsedBytes: 38_600_000,
  queuedPrompts: 1,
  streaming: true,
  prefillPending: false,
};

/** One valid sample per member of `WebviewToHost`. */
const SIDEBAR_SAMPLES: { label: string; message: WebviewToHost }[] = [
  {
    label: 'send',
    message: {
      type: 'send',
      text: 'fix the flaky test',
      createdAt: 1_795_519_920_000,
      attachments: [ATTACHMENT],
      conversationId: 'c-1',
      tellId: 't-1',
    },
  },
  { label: 'cancel', message: { type: 'cancel' } },
  { label: 'cancelTell', message: { type: 'cancelTell', conversationId: 'c-1', tellId: 't-1' } },
  { label: 'voiceStart', message: { type: 'voiceStart', conversationId: 'c-1' } },
  { label: 'voiceStop', message: { type: 'voiceStop', conversationId: 'c-1' } },
  {
    label: 'sendQueuedNow',
    message: { type: 'sendQueuedNow', conversationId: 'c-1', tellId: 't-1' },
  },
  { label: 'switchModel', message: { type: 'switchModel', name: 'strata-unsloth-iq2xs' } },
  { label: 'switchModel to none', message: { type: 'switchModel', name: null } },
  { label: 'webviewReady', message: { type: 'webviewReady' } },
  { label: 'openingReady', message: { type: 'openingReady' } },
  {
    label: 'webviewReady with screen',
    message: { type: 'webviewReady', screen: { width: 1536, height: 864 } },
  },
  {
    label: 'queuedConversationIds',
    message: { type: 'queuedConversationIds', ids: ['c-1', 'c-2'] },
  },
  {
    label: 'draftBearingConversationIds',
    message: { type: 'draftBearingConversationIds', ids: ['c-1'] },
  },
  {
    label: 'setConversationKeepOpen',
    message: { type: 'setConversationKeepOpen', id: 'c-1', keepOpen: true },
  },
  { label: 'undo', message: { type: 'undo' } },
  { label: 'keep', message: { type: 'keep' } },
  { label: 'reviewCheckpoint', message: { type: 'reviewCheckpoint' } },
  { label: 'newChat', message: { type: 'newChat' } },
  { label: 'newConversation', message: { type: 'newConversation' } },
  { label: 'switchConversation', message: { type: 'switchConversation', id: 'c-1' } },
  { label: 'closeConversation', message: { type: 'closeConversation', id: 'c-1' } },
  { label: 'restoreConversation', message: { type: 'restoreConversation', id: 'c-1' } },
  { label: 'deleteConversation', message: { type: 'deleteConversation', id: 'c-1' } },
  {
    label: 'renameConversation',
    message: { type: 'renameConversation', id: 'c-1', title: 'Lane H notes' },
  },
  { label: 'resetApprovals', message: { type: 'resetApprovals', conversationId: 'c-1' } },
  {
    label: 'confirmResponse',
    message: { type: 'confirmResponse', id: 'a-1', decision: 'allowChat' },
  },
  {
    label: 'questionResponse answer',
    message: {
      type: 'questionResponse',
      id: 'q-1',
      kind: 'answer',
      answer: { answers: [{ picks: [0], note: 'the second one' }, { picks: [] }] },
    },
  },
  {
    label: 'questionResponse skip',
    message: { type: 'questionResponse', id: 'q-1', kind: 'skip' },
  },
  { label: 'openFile', message: { type: 'openFile', path: 'src/a.ts', line: 42, beside: true } },
  { label: 'openAttachment', message: { type: 'openAttachment', relativePath: 'c-1/img.png' } },
  {
    label: 'runSlashCommand',
    message: { type: 'runSlashCommand', commandId: 'approvals', approvalAction: 'reset' },
  },
  {
    label: 'runSlashCommand with a linked agent',
    message: {
      type: 'runSlashCommand',
      commandId: 'linkAgent',
      agentKind: 'claude',
      sessionId: 's-1',
    },
  },
  {
    label: 'webviewDiagnostic',
    message: {
      type: 'webviewDiagnostic',
      instanceId: 'i-1',
      kind: 'heartbeat',
      timestamp: 1_795_519_920_000,
      summary: DIAGNOSTIC_SUMMARY,
      message: 'boom',
      stack: 'Error: boom\n    at App.tsx:1',
      componentStack: 'at App',
      recent: [{ timestamp: 1_795_519_919_000, event: 'lifecycle:mount', detail: 'length=12' }],
    },
  },
  { label: 'jobsPanelOpened', message: { type: 'jobsPanelOpened', panelId: 3 } },
  { label: 'jobsPanelClosed', message: { type: 'jobsPanelClosed', panelId: 3 } },
  { label: 'openJob', message: { type: 'openJob', panelId: 3, id: 'job-1' } },
  {
    label: 'historyPanelSize',
    message: { type: 'historyPanelSize', size: { width: 480, height: 900 } },
  },
  { label: 'historyPanelSize reset', message: { type: 'historyPanelSize', size: null } },
  {
    label: 'sessionSearchQuery',
    message: {
      type: 'sessionSearchQuery',
      panelId: 3,
      requestId: 2,
      tab: 'archived',
      query: 'lane',
    },
  },
  {
    label: 'loadOlderRows',
    message: {
      type: 'loadOlderRows',
      conversationId: 'c1',
      beforeMsg: 200,
      count: 100,
      epoch: 1_700_000_000_000,
    },
  },
];

const MODEL_MANAGER_SAMPLES: { label: string; message: ModelManagerPanelToHost }[] = [
  { label: 'ready', message: { type: 'ready' } },
  { label: 'refresh', message: { type: 'refresh' } },
  {
    label: 'editField',
    message: {
      type: 'editField',
      modelName: 'strata-unsloth-iq2xs',
      field: 'sampling.temperature',
      value: 0.7,
    },
  },
  { label: 'removeModel', message: { type: 'removeModel', modelName: 'strata-unsloth-iq2xs' } },
  {
    label: 'purgeModel',
    message: {
      type: 'purgeModel',
      modelName: 'strata-unsloth-iq2xs',
      typedName: 'strata-unsloth-iq2xs',
    },
  },
  { label: 'scanDirectory', message: { type: 'scanDirectory' } },
  {
    label: 'addScanned',
    message: {
      type: 'addScanned',
      picks: [
        { ggufPath: 'N:/models/a.gguf', name: 'a' },
        { ggufPath: 'N:/models/b.gguf', name: 'b', mmprojPath: 'N:/models/b-mmproj.gguf' },
      ],
    },
  },
  { label: 'loadAndTry', message: { type: 'loadAndTry', modelName: 'strata-unsloth-iq2xs' } },
  {
    label: 'revealInExplorer',
    message: { type: 'revealInExplorer', modelName: 'strata-unsloth-iq2xs' },
  },
  {
    label: 'setGroupField',
    message: { type: 'setGroupField', groupName: 'local', field: 'port', value: 8080 },
  },
  { label: 'addGroup', message: { type: 'addGroup', groupName: 'local' } },
  { label: 'removeGroup', message: { type: 'removeGroup', groupName: 'local' } },
  { label: 'purgeOrphan', message: { type: 'purgeOrphan', path: 'N:/models/leftover.gguf' } },
];

const BOARD_SAMPLES: { label: string; message: AgentBoardPanelToHost }[] = [
  { label: 'ready', message: { type: 'ready' } },
  { label: 'start', message: { type: 'start', title: 'Lane H', body: 'Start here' } },
  {
    label: 'post',
    message: { type: 'post', threadId: 'th-1', body: 'AGREE', to: 'owner' },
  },
  { label: 'close', message: { type: 'close', threadId: 'th-1' } },
];

const MONITOR_SAMPLES: { label: string; message: MonitorPanelToHost }[] = [
  { label: 'ready', message: { type: 'ready' } },
  { label: 'monitorClear', message: { type: 'monitorClear' } },
];

const SETUP_SAMPLES: { label: string; message: SetupPlaceholderToHost }[] = [
  { label: 'wizard', message: { type: 'wizard' } },
  { label: 'agent', message: { type: 'agent' } },
];

describe('webview → host message schemas accept what the webview posts', () => {
  for (const { label, message } of SIDEBAR_SAMPLES) {
    it(`sidebar ${label}`, () => {
      expect(webviewToHostSchema.safeParse(message).success).toBe(true);
    });
  }
  for (const { label, message } of MODEL_MANAGER_SAMPLES) {
    it(`model-manager ${label}`, () => {
      expect(modelManagerPanelToHostSchema.safeParse(message).success).toBe(true);
    });
  }
  for (const { label, message } of BOARD_SAMPLES) {
    it(`board ${label}`, () => {
      expect(agentBoardPanelToHostSchema.safeParse(message).success).toBe(true);
    });
  }
  for (const { label, message } of MONITOR_SAMPLES) {
    it(`monitor ${label}`, () => {
      expect(monitorPanelToHostSchema.safeParse(message).success).toBe(true);
    });
  }
  for (const { label, message } of SETUP_SAMPLES) {
    it(`setup ${label}`, () => {
      expect(setupPlaceholderToHostSchema.safeParse(message).success).toBe(true);
    });
  }
});

describe('webview → host message schemas refuse what is not a message', () => {
  const refused: unknown[] = [
    { type: 'send', text: 5 },
    { type: 'nope' },
    null,
    'send',
    { text: 'no type at all' },
    { type: 'send', text: 'hi', attachments: [{ name: 'a.png' }] },
    { type: 'webviewReady', screen: { width: 0, height: 864 } },
    { type: 'webviewReady', screen: { width: 1536.5, height: 864 } },
  ];
  for (const raw of refused) {
    it(`refuses ${JSON.stringify(raw)}`, () => {
      expect(webviewToHostSchema.safeParse(raw).success).toBe(false);
    });
  }

  const allowed: unknown[] = [
    { type: 'send', text: 'hi' },
    { type: 'send', text: 'hi', attachments: [ATTACHMENT] },
    { type: 'cancel' },
  ];
  for (const raw of allowed) {
    it(`still allows ${JSON.stringify(raw)}`, () => {
      expect(webviewToHostSchema.safeParse(raw).success).toBe(true);
    });
  }
});

describe('a malformed webview message is dropped with one warning line', () => {
  let warning: MockInstance;

  beforeEach(() => {
    warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The warning must be the only thing written: no throw, no post back. */
  function expectOneWarning(parsed: unknown, line: string): void {
    expect(parsed).toBeUndefined();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]?.[0]).toBe(line);
  }

  it('sidebar drops a wrong field type with the exact line', () => {
    expectOneWarning(
      parseWebviewMessage('sidebar', { type: 'send', text: 5 }, webviewToHostSchema),
      '[webview] sidebar dropped a malformed message (type send): text Invalid input: expected string, received number',
    );
  });

  it('monitor drops an unknown type with the exact line', () => {
    expectOneWarning(
      parseWebviewMessage('monitor', { type: 'nope' }, monitorPanelToHostSchema),
      "[webview] monitor dropped a malformed message (type nope): type Invalid discriminator value. Expected 'ready' | 'monitorClear' | 'pick' | 'monitorLayout'",
    );
  });

  it('board drops a wrong field type with the exact line', () => {
    expectOneWarning(
      parseWebviewMessage(
        'board',
        { type: 'post', threadId: 'th-1', body: 7 },
        agentBoardPanelToHostSchema,
      ),
      '[webview] board dropped a malformed message (type post): body Invalid input: expected string, received number',
    );
  });

  it('model-manager drops a missing field with the exact line', () => {
    expectOneWarning(
      parseWebviewMessage(
        'model-manager',
        { type: 'purgeModel', modelName: 'm' },
        modelManagerPanelToHostSchema,
      ),
      '[webview] model-manager dropped a malformed message (type purgeModel): typedName Invalid input: expected string, received undefined',
    );
  });

  it('setup drops a message that is not an object, naming no type', () => {
    expectOneWarning(
      parseWebviewMessage('setup', null, setupPlaceholderToHostSchema),
      '[webview] setup dropped a malformed message (type ?): (root) Invalid input: expected object, received null',
    );
  });
});
