import type {
  ModelManagerModelView,
  OrphanGguf,
  ScanCandidateView,
} from '../../../src/sidebar/modelManager/messages';
import type { GroupConfig } from '../../../src/config/types';

export type SortKey = 'name' | 'size' | 'lastUsed';

export interface ModelManagerState {
  models: ModelManagerModelView[];
  groups: Record<string, GroupConfig>;
  orphans: OrphanGguf[];
  totalDiskBytes: number;
  activeModel: string | null;
  modelDirs: string[];
  loaded: boolean;

  selected: string[];
  focused: string | null;
  filter: string;
  sortKey: SortKey;
  sortDesc: boolean;
  unusedOnly: boolean;

  drawerOpen: boolean;
  scanCandidates: ScanCandidateView[] | null;
  groupsEditorOpen: boolean;

  error: string | null;
  errorField: string | null;
  loadingNames: string[];
}

export const initialState: ModelManagerState = {
  models: [],
  groups: {},
  orphans: [],
  totalDiskBytes: 0,
  activeModel: null,
  modelDirs: [],
  loaded: false,
  selected: [],
  focused: null,
  filter: '',
  sortKey: 'name',
  sortDesc: false,
  unusedOnly: false,
  drawerOpen: false,
  scanCandidates: null,
  groupsEditorOpen: false,
  error: null,
  errorField: null,
  loadingNames: [],
};

export type Action =
  | {
      type: 'STATE';
      models: ModelManagerModelView[];
      groups: Record<string, GroupConfig>;
      orphans: OrphanGguf[];
      totalDiskBytes: number;
      activeModel: string | null;
      modelDirs: string[];
    }
  | { type: 'SCAN_RESULT'; candidates: ScanCandidateView[] }
  | { type: 'LOAD_RESULT'; modelName: string; ok: boolean; message?: string }
  | { type: 'ERROR'; message: string; field?: string }
  | { type: 'CLEAR_ERROR' }
  | { type: 'SET_FILTER'; value: string }
  | { type: 'SET_SORT'; key: SortKey }
  | { type: 'TOGGLE_UNUSED_ONLY' }
  | { type: 'SET_FOCUS'; name: string | null }
  | { type: 'TOGGLE_SELECT'; name: string }
  | { type: 'SELECT_ONLY'; name: string | null }
  | { type: 'OPEN_DRAWER' }
  | { type: 'CLOSE_DRAWER' }
  | { type: 'OPEN_SCAN_DIALOG' }
  | { type: 'CLOSE_SCAN_DIALOG' }
  | { type: 'OPEN_GROUPS_EDITOR' }
  | { type: 'CLOSE_GROUPS_EDITOR' }
  | { type: 'START_LOADING'; name: string };

type ActionOf<T extends Action['type']> = Extract<Action, { type: T }>;

function handleState(state: ModelManagerState, action: ActionOf<'STATE'>): ModelManagerState {
  const stillExists = new Set(action.models.map((model) => model.name));
  return {
    ...state,
    models: action.models,
    groups: action.groups,
    orphans: action.orphans,
    totalDiskBytes: action.totalDiskBytes,
    activeModel: action.activeModel,
    modelDirs: action.modelDirs,
    loaded: true,
    selected: state.selected.filter((name) => stillExists.has(name)),
    focused: state.focused && stillExists.has(state.focused) ? state.focused : null,
    drawerOpen: state.drawerOpen && Boolean(state.focused && stillExists.has(state.focused)),
  };
}

function handleScanResult(
  state: ModelManagerState,
  action: ActionOf<'SCAN_RESULT'>,
): ModelManagerState {
  return { ...state, scanCandidates: action.candidates };
}

function handleLoadResult(
  state: ModelManagerState,
  action: ActionOf<'LOAD_RESULT'>,
): ModelManagerState {
  return {
    ...state,
    loadingNames: state.loadingNames.filter((name) => name !== action.modelName),
    error: action.ok ? state.error : (action.message ?? 'load failed'),
    errorField: action.ok ? state.errorField : null,
  };
}

function handleError(state: ModelManagerState, action: ActionOf<'ERROR'>): ModelManagerState {
  return { ...state, error: action.message, errorField: action.field ?? null };
}

function handleClearError(state: ModelManagerState): ModelManagerState {
  return { ...state, error: null, errorField: null };
}

function handleSetFilter(
  state: ModelManagerState,
  action: ActionOf<'SET_FILTER'>,
): ModelManagerState {
  return { ...state, filter: action.value };
}

function handleSetSort(state: ModelManagerState, action: ActionOf<'SET_SORT'>): ModelManagerState {
  return state.sortKey === action.key
    ? { ...state, sortDesc: !state.sortDesc }
    : { ...state, sortKey: action.key, sortDesc: false };
}

function handleToggleUnusedOnly(state: ModelManagerState): ModelManagerState {
  return { ...state, unusedOnly: !state.unusedOnly };
}

function handleSetFocus(
  state: ModelManagerState,
  action: ActionOf<'SET_FOCUS'>,
): ModelManagerState {
  return { ...state, focused: action.name };
}

function handleToggleSelect(
  state: ModelManagerState,
  action: ActionOf<'TOGGLE_SELECT'>,
): ModelManagerState {
  const selected = state.selected.includes(action.name)
    ? state.selected.filter((name) => name !== action.name)
    : [...state.selected, action.name];
  return { ...state, selected, focused: action.name };
}

function handleSelectOnly(
  state: ModelManagerState,
  action: ActionOf<'SELECT_ONLY'>,
): ModelManagerState {
  return { ...state, selected: action.name ? [action.name] : [], focused: action.name };
}

function handleOpenDrawer(state: ModelManagerState): ModelManagerState {
  return { ...state, drawerOpen: true };
}

function handleCloseDrawer(state: ModelManagerState): ModelManagerState {
  return { ...state, drawerOpen: false };
}

function handleOpenScanDialog(state: ModelManagerState): ModelManagerState {
  return { ...state, scanCandidates: [] };
}

function handleCloseScanDialog(state: ModelManagerState): ModelManagerState {
  return { ...state, scanCandidates: null };
}

function handleOpenGroupsEditor(state: ModelManagerState): ModelManagerState {
  return { ...state, groupsEditorOpen: true };
}

function handleCloseGroupsEditor(state: ModelManagerState): ModelManagerState {
  return { ...state, groupsEditorOpen: false };
}

function handleStartLoading(
  state: ModelManagerState,
  action: ActionOf<'START_LOADING'>,
): ModelManagerState {
  return { ...state, loadingNames: [...state.loadingNames, action.name] };
}

function reduceModelData(state: ModelManagerState, action: Action): ModelManagerState | undefined {
  switch (action.type) {
    case 'STATE':
      return handleState(state, action);
    case 'SCAN_RESULT':
      return handleScanResult(state, action);
    case 'LOAD_RESULT':
      return handleLoadResult(state, action);
    case 'ERROR':
      return handleError(state, action);
    case 'CLEAR_ERROR':
      return handleClearError(state);
    default:
      return undefined;
  }
}

function reduceFilterActions(
  state: ModelManagerState,
  action: Action,
): ModelManagerState | undefined {
  switch (action.type) {
    case 'SET_FILTER':
      return handleSetFilter(state, action);
    case 'SET_SORT':
      return handleSetSort(state, action);
    case 'TOGGLE_UNUSED_ONLY':
      return handleToggleUnusedOnly(state);
    default:
      return undefined;
  }
}

function reduceSelectionActions(
  state: ModelManagerState,
  action: Action,
): ModelManagerState | undefined {
  switch (action.type) {
    case 'SET_FOCUS':
      return handleSetFocus(state, action);
    case 'TOGGLE_SELECT': {
      return handleToggleSelect(state, action);
    }
    case 'SELECT_ONLY':
      return handleSelectOnly(state, action);
    default:
      return undefined;
  }
}

function reducePanelActions(
  state: ModelManagerState,
  action: Action,
): ModelManagerState | undefined {
  switch (action.type) {
    case 'OPEN_DRAWER':
      return handleOpenDrawer(state);
    case 'CLOSE_DRAWER':
      return handleCloseDrawer(state);
    case 'OPEN_SCAN_DIALOG':
      return handleOpenScanDialog(state);
    case 'CLOSE_SCAN_DIALOG':
      return handleCloseScanDialog(state);
    case 'OPEN_GROUPS_EDITOR':
      return handleOpenGroupsEditor(state);
    case 'CLOSE_GROUPS_EDITOR':
      return handleCloseGroupsEditor(state);
    case 'START_LOADING':
      return handleStartLoading(state, action);
    default:
      return undefined;
  }
}

export function reducer(state: ModelManagerState, action: Action): ModelManagerState {
  return (
    reduceModelData(state, action) ??
    reduceFilterActions(state, action) ??
    reduceSelectionActions(state, action) ??
    reducePanelActions(state, action) ??
    state
  );
}

export function visibleModels(state: ModelManagerState): ModelManagerModelView[] {
  const q = state.filter.trim().toLowerCase();
  let list = state.models;
  if (q) {
    list = list.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        (m.raw.short_name ?? '').toLowerCase().includes(q) ||
        (m.raw.category ?? '').toLowerCase().includes(q) ||
        (m.raw.group ?? '').toLowerCase().includes(q),
    );
  }
  if (state.unusedOnly) {
    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
    list = list.filter((m) => {
      if (!m.lastUsed) return true;
      return Date.now() - new Date(m.lastUsed).getTime() > THIRTY_DAYS_MS;
    });
  }
  const dir = state.sortDesc ? -1 : 1;
  return [...list].sort((a, b) => {
    if (state.sortKey === 'size') return dir * ((a.sizeBytes ?? 0) - (b.sizeBytes ?? 0));
    if (state.sortKey === 'lastUsed') {
      const at = a.lastUsed ? new Date(a.lastUsed).getTime() : 0;
      const bt = b.lastUsed ? new Date(b.lastUsed).getTime() : 0;
      return dir * (at - bt);
    }
    return dir * a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}
