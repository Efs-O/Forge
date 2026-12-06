import React, { useState, useEffect, useRef } from 'react';
import { splitModelProfile } from '../../../src/config/ConfigResolver';
import type { ModelEntry, ModelResidency } from '../../../src/sidebar/messageBridge';
import { groupModels } from '../modelGroups';

const RESIDENCY_TITLE: Record<ModelResidency, string> = {
  ready: 'Loaded and ready — this send starts immediately',
  loading: 'Loading — the backend is still starting up',
  cold: 'Not loaded — the next send loads this model first',
};

/**
 * Local backend state. Rendered only when the host sent a residency: remote
 * models hold no VRAM here, and a "cold" dot on one would imply a load cost
 * that does not exist.
 */
function ResidencyDot({
  residency,
}: {
  residency?: ModelResidency | undefined;
}): React.ReactElement | null {
  if (!residency) return null;
  return (
    <span
      className={`ms-dot ms-dot--${residency}`}
      title={RESIDENCY_TITLE[residency]}
      aria-label={RESIDENCY_TITLE[residency]}
      role="img"
    />
  );
}

const ROLE_SUFFIXES = ['-coding', '-vision', '-worker'] as const;

function ProfileName({ profile }: { profile?: string | undefined }): React.ReactElement | null {
  return profile ? <span className="ms-profile">@{profile}</span> : null;
}

function ModelName({ name }: { name: string }): React.ReactElement {
  for (const suffix of ROLE_SUFFIXES) {
    if (name.endsWith(suffix)) {
      return (
        <>
          {name.slice(0, -suffix.length)}
          <span className="ms-role">{suffix}</span>
        </>
      );
    }
  }
  return <>{name}</>;
}

interface SelectorProps {
  models: ModelEntry[];
  activeModel: string | null;
  onModelChange: (name: string | null) => void;
  disabled: boolean;
}

function ModelSelectorTrigger({
  activeModel,
  activeModelEntry,
  activeSelection,
  triggerTitle,
  open,
  disabled,
  onToggle,
}: {
  activeModel: string | null;
  activeModelEntry: ModelEntry | undefined;
  activeSelection: ReturnType<typeof splitModelProfile> | undefined;
  triggerTitle: string;
  open: boolean;
  disabled: boolean;
  onToggle: () => void;
}): React.ReactElement {
  return (
    <button
      className="ms-trigger"
      onClick={onToggle}
      disabled={disabled}
      title={triggerTitle}
      aria-haspopup="listbox"
      aria-expanded={open}
    >
      <span className="ms-trigger-name" title={triggerTitle}>
        {activeModel ? (
          <>
            <ResidencyDot residency={activeModelEntry?.residency} />
            <ModelName
              name={activeModelEntry?.displayName ?? activeSelection?.base ?? activeModel}
            />
            <ProfileName profile={activeSelection?.profile} />
          </>
        ) : (
          <span className="ms-placeholder">No model selected</span>
        )}
      </span>
      <span className="ms-chevron" aria-hidden="true">
        ▾
      </span>
    </button>
  );
}

function ProfileModelOptions({
  model,
  activeModel,
  onModelChange,
  close,
  setProfileModel,
}: {
  model: ModelEntry;
  activeModel: string | null;
  onModelChange: SelectorProps['onModelChange'];
  close: () => void;
  setProfileModel: (model: ModelEntry | null) => void;
}): React.ReactElement {
  return (
    <>
      <div className="ms-group-header" aria-hidden="true">
        {model.displayName ?? model.name} — profile
      </div>
      <div
        className="ms-item"
        role="option"
        title="All models"
        aria-selected={false}
        onClick={() => setProfileModel(null)}
      >
        ← All models
      </div>
      <div
        className={`ms-item${activeModel === model.name ? ' ms-item--active' : ''}`}
        role="option"
        title={model.displayName ?? model.name}
        aria-selected={activeModel === model.name}
        onClick={() => {
          onModelChange(model.name);
          close();
        }}
      >
        <span className="ms-placeholder">No profile</span>
      </div>
      {(model.profiles ?? []).map((profile) => {
        const selection = `${model.name}@${profile}`;
        return (
          <div
            key={selection}
            className={`ms-item${activeModel === selection ? ' ms-item--active' : ''}`}
            title={`${model.displayName ?? model.name}@${profile}`}
            role="option"
            aria-selected={activeModel === selection}
            onClick={() => {
              onModelChange(selection);
              close();
            }}
          >
            @{profile}
          </div>
        );
      })}
    </>
  );
}

function ModelGroupOptions({
  groups,
  activeModel,
  onModelChange,
  close,
  setProfileModel,
}: {
  groups: ReturnType<typeof groupModels>;
  activeModel: string | null;
  onModelChange: SelectorProps['onModelChange'];
  close: () => void;
  setProfileModel: (model: ModelEntry | null) => void;
}): React.ReactElement {
  return (
    <>
      <div
        className={`ms-item${!activeModel ? ' ms-item--active' : ''}`}
        role="option"
        title="No model selected"
        aria-selected={!activeModel}
        onClick={() => {
          onModelChange(null);
          close();
        }}
      >
        <span className="ms-placeholder">No model selected</span>
      </div>
      {groups.map(({ label, entries }) => (
        <div key={label} className="ms-group">
          <div className="ms-group-header" aria-hidden="true">
            {label}
          </div>
          {entries.map((model) => (
            <div
              key={model.name}
              className={`ms-item${model.name === activeModel ? ' ms-item--active' : ''}`}
              role="option"
              title={model.displayName ? `${model.displayName}\n${model.name}` : model.name}
              aria-selected={model.name === activeModel}
              onClick={() => {
                if (model.profiles && model.profiles.length > 0) {
                  setProfileModel(model);
                  return;
                }
                onModelChange(model.name);
                close();
              }}
            >
              <ResidencyDot residency={model.residency} />
              <ModelName name={model.displayName ?? model.name} />
              {model.provider === 'cli' && (
                <span className="ms-profile-hint"> · no Forge Undo</span>
              )}
              {model.profiles && model.profiles.length > 0 && (
                <span className="ms-profile-hint"> + profile</span>
              )}
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

export function ModelSelector({
  models,
  activeModel,
  onModelChange,
  disabled,
}: SelectorProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [profileModel, setProfileModel] = useState<ModelEntry | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (rootRef.current && e.target instanceof Node && !rootRef.current.contains(e.target)) {
        setOpen(false);
        setProfileModel(null);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false);
        setProfileModel(null);
      }
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const groups = groupModels(models);
  const activeSelection = activeModel ? splitModelProfile(activeModel) : undefined;
  const activeModelEntry = activeSelection
    ? models.find((model) => model.name === activeSelection.base)
    : undefined;
  const activeDisplayName =
    activeModelEntry?.displayName ?? activeSelection?.base ?? activeModel ?? 'No model selected';
  const triggerTitle = activeSelection?.profile
    ? `${activeDisplayName}@${activeSelection.profile}`
    : activeDisplayName;
  const close = () => {
    setOpen(false);
    setProfileModel(null);
  };

  return (
    <div className="ms-root" ref={rootRef}>
      <ModelSelectorTrigger
        activeModel={activeModel}
        activeModelEntry={activeModelEntry}
        activeSelection={activeSelection}
        triggerTitle={triggerTitle}
        open={open}
        disabled={disabled}
        onToggle={() => {
          if (!disabled) setOpen((current) => !current);
        }}
      />
      {open && (
        <div className="ms-panel" role="listbox" aria-label="Select model">
          {profileModel ? (
            <ProfileModelOptions
              model={profileModel}
              activeModel={activeModel}
              onModelChange={onModelChange}
              close={close}
              setProfileModel={setProfileModel}
            />
          ) : (
            <ModelGroupOptions
              groups={groups}
              activeModel={activeModel}
              onModelChange={onModelChange}
              close={close}
              setProfileModel={setProfileModel}
            />
          )}
        </div>
      )}
    </div>
  );
}
