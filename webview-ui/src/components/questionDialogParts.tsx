import React from 'react';

export function tabLabel(header: string | undefined, prompt: string, index: number): string {
  const label = (header || prompt || `Question ${index + 1}`).trim();
  return label.length > 22 ? `${label.slice(0, 21)}…` : label;
}

export function QuestionMinimizedButton({
  restoreRef,
  foldedLabel,
  onRestore,
}: {
  restoreRef: React.RefObject<HTMLButtonElement | null>;
  foldedLabel: string;
  onRestore: () => void;
}): React.ReactElement {
  return (
    <button
      ref={restoreRef}
      className="question-card-minimised"
      type="button"
      aria-label="Expand question card"
      aria-expanded={false}
      aria-controls="question-card"
      onClick={onRestore}
    >
      {foldedLabel}
    </button>
  );
}

export function QuestionCardHeader({
  minimiseRef,
  answeredCount,
  questionCount,
  minimised,
  onMinimise,
}: {
  minimiseRef: React.RefObject<HTMLButtonElement | null>;
  answeredCount: number;
  questionCount: number;
  minimised: boolean;
  onMinimise: () => void;
}): React.ReactElement {
  return (
    <header className="question-card-header">
      <div className="question-card-title">
        <span id="question-dialog-title">Forge asks</span>
        <span className="question-progress">
          {answeredCount} of {questionCount} answered
        </span>
      </div>
      <div className="question-card-tools">
        <span className="question-card-mark" aria-hidden="true">
          ?
        </span>
        <button
          ref={minimiseRef}
          className="question-card-minimise"
          type="button"
          aria-label="Minimise question card"
          aria-expanded={!minimised}
          aria-controls="question-card"
          onClick={onMinimise}
        >
          −
        </button>
      </div>
    </header>
  );
}
