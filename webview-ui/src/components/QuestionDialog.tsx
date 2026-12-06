import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { StructuredAnswer } from '../../../src/util/questionAnswers';
import { isAnswered, togglePick } from '../../../src/util/questionPicks';
import type { AgentQuestion, QuestionDraft } from '../useAgentDialogs';
import { QuestionBody } from './QuestionBody';
import { QuestionReview } from './QuestionReview';
import { QuestionCardHeader, QuestionMinimizedButton, tabLabel } from './questionDialogParts';

interface Props {
  question: AgentQuestion;
  draft: QuestionDraft;
  autoFocus: boolean;
  onDraftChange: (draft: QuestionDraft) => void;
  onAnswer: (answer: StructuredAnswer) => void;
  onSkip: () => void;
}

function handleEscapeKey(
  event: React.KeyboardEvent<HTMLDivElement>,
  target: EventTarget,
  panelRef: React.RefObject<HTMLDivElement | null>,
): boolean {
  if (event.key !== 'Escape') return false;
  event.preventDefault();
  if (target instanceof HTMLTextAreaElement) {
    target.blur();
    panelRef.current?.focus();
  }
  return true;
}

function handleTabArrowKey(
  event: React.KeyboardEvent<HTMLDivElement>,
  target: EventTarget,
  tab: number,
  specsLength: number,
  updateTab: (tab: number) => void,
  panelRef: React.RefObject<HTMLDivElement | null>,
): boolean {
  if (
    (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') ||
    !(target instanceof HTMLElement) ||
    !target.closest('[role="tablist"]')
  ) {
    return false;
  }
  event.preventDefault();
  const delta = event.key === 'ArrowRight' ? 1 : -1;
  const count = specsLength + 1;
  const nextTab = (tab + delta + count) % count;
  updateTab(nextTab);
  panelRef.current?.querySelector<HTMLButtonElement>(`[data-question-tab="${nextTab}"]`)?.focus();
  return true;
}

function handleEnterKey(
  event: React.KeyboardEvent<HTMLDivElement>,
  target: EventTarget,
  primaryAction: () => void,
): boolean {
  if (event.key !== 'Enter') return false;
  if (target instanceof HTMLTextAreaElement) {
    if (event.shiftKey) return true;
    event.preventDefault();
    primaryAction();
    return true;
  }
  if (target instanceof HTMLButtonElement) return false;
  event.preventDefault();
  primaryAction();
  return true;
}

function handleOptionDigit(
  event: React.KeyboardEvent<HTMLDivElement>,
  target: EventTarget,
  tab: number,
  specs: AgentQuestion['specs'],
  toggleOption: (optionIndex: number) => void,
): void {
  if (tab >= specs.length || !/^[1-9]$/u.test(event.key)) return;
  if (
    target instanceof HTMLElement &&
    target.closest('textarea, input, [contenteditable="true"]')
  ) {
    return;
  }
  const optionIndex = Number(event.key) - 1;
  if (!specs[tab]?.options[optionIndex]) return;
  event.preventDefault();
  toggleOption(optionIndex);
}

function useQuestionPanelKeyDown(
  panelRef: React.RefObject<HTMLDivElement | null>,
  specs: AgentQuestion['specs'],
  tab: number,
  updateTab: (tab: number) => void,
  primaryAction: () => void,
  toggleOption: (optionIndex: number) => void,
) {
  return useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const { target } = event;
      if (handleEscapeKey(event, target, panelRef)) return;
      if (handleTabArrowKey(event, target, tab, specs.length, updateTab, panelRef)) return;
      if (handleEnterKey(event, target, primaryAction)) return;
      handleOptionDigit(event, target, tab, specs, toggleOption);
    },
    [panelRef, primaryAction, specs, tab, toggleOption, updateTab],
  );
}

function questionDialogSummary(
  question: AgentQuestion,
  specs: AgentQuestion['specs'],
  tab: number,
  hasTabs: boolean,
  reviewTab: number,
  answeredCount: number,
  allAnswered: boolean,
) {
  const currentSpec = tab < specs.length ? specs[tab] : undefined;
  const preamble = specs.some((spec) => spec.prompt.trim() === question.prompt.trim())
    ? ''
    : question.prompt.trim();
  const showAnswer = !hasTabs || tab === reviewTab;
  return {
    currentSpec,
    preamble,
    showAnswer,
    primaryLabel: showAnswer ? 'Answer' : 'Next',
    primaryDisabled: showAnswer && !allAnswered,
    foldedLabel: `Forge asks - ${specs.length} questions, ${answeredCount} answered`,
  };
}

function useQuestionDialogController({
  question,
  draft,
  autoFocus,
  onDraftChange,
  onAnswer,
}: Pick<Props, 'question' | 'draft' | 'autoFocus' | 'onDraftChange' | 'onAnswer'>) {
  const panelRef = useRef<HTMLDivElement>(null);
  const minimiseRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLButtonElement>(null);
  const wasMinimised = useRef(false);
  const [minimised, setMinimised] = useState(false);
  const specs = question.specs;
  const hasTabs = specs.length > 1;
  const reviewTab = specs.length;
  const tab = Math.max(0, Math.min(draft.tab, hasTabs ? reviewTab : 0));
  const answeredCount = specs.reduce(
    (count, _spec, index) =>
      count + (isAnswered(draft.picks[index] ?? [], draft.notes[index]) ? 1 : 0),
    0,
  );
  const allAnswered = answeredCount === specs.length;

  useEffect(() => {
    if (autoFocus) panelRef.current?.focus();
  }, [autoFocus, question.id]);
  useEffect(() => {
    if (minimised) restoreRef.current?.focus();
    else if (wasMinimised.current) minimiseRef.current?.focus();
    wasMinimised.current = minimised;
  }, [minimised]);

  const updateTab = useCallback(
    (nextTab: number) => onDraftChange({ ...draft, tab: nextTab }),
    [draft, onDraftChange],
  );
  const answer = useCallback(() => {
    if (!allAnswered) return;
    const result: StructuredAnswer = {
      answers: specs.map((_spec, index) => {
        const note = draft.notes[index] ?? '';
        return {
          picks: [...(draft.picks[index] ?? [])],
          ...(note.trim() ? { note } : {}),
        };
      }),
    };
    onAnswer(result);
  }, [allAnswered, draft, onAnswer, specs]);
  const primaryAction = useCallback(() => {
    if (!hasTabs || tab === reviewTab) answer();
    else updateTab(tab + 1);
  }, [answer, hasTabs, reviewTab, tab, updateTab]);
  const toggleOption = useCallback(
    (optionIndex: number) => {
      const spec = specs[tab];
      if (!spec) return;
      const picks = togglePick(spec, draft.picks[tab] ?? [], optionIndex);
      onDraftChange({
        ...draft,
        picks: draft.picks.map((current, index) => (index === tab ? picks : current)),
      });
    },
    [draft, onDraftChange, specs, tab],
  );
  const onPanelKeyDown = useQuestionPanelKeyDown(
    panelRef,
    specs,
    tab,
    updateTab,
    primaryAction,
    toggleOption,
  );
  const summary = questionDialogSummary(
    question,
    specs,
    tab,
    hasTabs,
    reviewTab,
    answeredCount,
    allAnswered,
  );
  return {
    panelRef,
    minimiseRef,
    restoreRef,
    minimised,
    setMinimised,
    specs,
    hasTabs,
    reviewTab,
    tab,
    answeredCount,
    updateTab,
    primaryAction,
    toggleOption,
    onPanelKeyDown,
    ...summary,
  };
}

function QuestionTabs({
  specs,
  draft,
  tab,
  reviewTab,
  onSelect,
}: {
  specs: AgentQuestion['specs'];
  draft: QuestionDraft;
  tab: number;
  reviewTab: number;
  onSelect: (tab: number) => void;
}): React.ReactElement {
  return (
    <div className="question-tabs" role="tablist" aria-label="Question steps">
      {specs.map((spec, index) => {
        const complete = isAnswered(draft.picks[index] ?? [], draft.notes[index]);
        return (
          <button
            key={`${index}-${spec.header ?? spec.prompt}`}
            id={`question-tab-${index}`}
            data-question-tab={index}
            type="button"
            role="tab"
            aria-selected={tab === index}
            aria-controls="question-panel-content"
            className={`question-tab${tab === index ? ' is-active' : ''}`}
            onClick={() => onSelect(index)}
          >
            {complete && (
              <span className="question-tab-check" aria-hidden="true">
                ✓
              </span>
            )}
            {tabLabel(spec.header, spec.prompt, index)}
          </button>
        );
      })}
      <button
        id="question-tab-review"
        data-question-tab={reviewTab}
        type="button"
        role="tab"
        aria-selected={tab === reviewTab}
        aria-controls="question-panel-content"
        className={`question-tab${tab === reviewTab ? ' is-active' : ''}`}
        onClick={() => onSelect(reviewTab)}
      >
        Review
      </button>
    </div>
  );
}

function QuestionContent({
  question,
  draft,
  tab,
  specs,
  preamble,
  currentSpec,
  onToggle,
  onDraftChange,
  onSelect,
}: {
  question: AgentQuestion;
  draft: QuestionDraft;
  tab: number;
  specs: AgentQuestion['specs'];
  preamble: string;
  currentSpec: AgentQuestion['specs'][number] | undefined;
  onToggle: (optionIndex: number) => void;
  onDraftChange: (draft: QuestionDraft) => void;
  onSelect: (tab: number) => void;
}): React.ReactElement {
  return (
    <div id="question-panel-content" className="question-card-content">
      {specs.length > 1 && preamble && <p className="question-preamble">{preamble}</p>}
      {currentSpec ? (
        <QuestionBody
          key={tab}
          spec={currentSpec}
          questionIndex={tab}
          picks={draft.picks[tab] ?? []}
          note={draft.notes[tab] ?? ''}
          placeholder={question.placeholder}
          onToggle={onToggle}
          onNoteChange={(note) =>
            onDraftChange({
              ...draft,
              notes: draft.notes.map((current, index) => (index === tab ? note : current)),
            })
          }
        />
      ) : (
        <QuestionReview specs={specs} picks={draft.picks} notes={draft.notes} onJump={onSelect} />
      )}
    </div>
  );
}

function QuestionFooter({
  showAnswer,
  primaryLabel,
  primaryDisabled,
  onSkip,
  onPrimary,
}: {
  showAnswer: boolean;
  primaryLabel: string;
  primaryDisabled: boolean;
  onSkip: () => void;
  onPrimary: () => void;
}): React.ReactElement {
  return (
    <footer className="question-footer">
      <span className="question-key-hint">
        1–9 to choose · Enter {showAnswer ? 'to send' : 'for next'}
      </span>
      <div className="question-actions">
        <button className="question-skip" type="button" onClick={onSkip}>
          Skip
        </button>
        <button
          className="question-answer"
          type="button"
          disabled={primaryDisabled}
          onClick={onPrimary}
        >
          {primaryLabel}
        </button>
      </div>
    </footer>
  );
}

export function QuestionDialog(props: Props): React.ReactElement {
  const { question, draft, onDraftChange, onSkip } = props;
  const {
    panelRef,
    minimiseRef,
    restoreRef,
    minimised,
    setMinimised,
    specs,
    hasTabs,
    reviewTab,
    tab,
    answeredCount,
    updateTab,
    primaryAction,
    toggleOption,
    onPanelKeyDown,
    currentSpec,
    preamble,
    showAnswer,
    primaryLabel,
    primaryDisabled,
    foldedLabel,
  } = useQuestionDialogController(props);
  return (
    <div
      ref={panelRef}
      className={`docked-dialog-panel question-docked-panel${minimised ? ' is-minimised' : ''}`}
      role="dialog"
      aria-labelledby={minimised ? undefined : 'question-dialog-title'}
      aria-label={minimised ? foldedLabel : undefined}
      tabIndex={-1}
      onKeyDown={onPanelKeyDown}
    >
      {minimised && (
        <QuestionMinimizedButton
          restoreRef={restoreRef}
          foldedLabel={foldedLabel}
          onRestore={() => setMinimised(false)}
        />
      )}
      <section id="question-card" className="question-card" hidden={minimised}>
        <QuestionCardHeader
          minimiseRef={minimiseRef}
          answeredCount={answeredCount}
          questionCount={specs.length}
          minimised={minimised}
          onMinimise={() => setMinimised(true)}
        />

        {hasTabs && (
          <QuestionTabs
            specs={specs}
            draft={draft}
            tab={tab}
            reviewTab={reviewTab}
            onSelect={updateTab}
          />
        )}

        <QuestionContent
          question={question}
          draft={draft}
          tab={tab}
          specs={specs}
          preamble={preamble}
          currentSpec={currentSpec}
          onToggle={toggleOption}
          onDraftChange={onDraftChange}
          onSelect={updateTab}
        />
        <QuestionFooter
          showAnswer={showAnswer}
          primaryLabel={primaryLabel}
          primaryDisabled={primaryDisabled}
          onSkip={onSkip}
          onPrimary={primaryAction}
        />
      </section>
    </div>
  );
}
