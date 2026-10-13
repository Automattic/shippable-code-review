import { useState } from "react";
import "./QuizPanel.css";
import { quizKey } from "../quiz";
import type { Question, QuizAnswer, QuizSelfEval, QuizState } from "../types";

interface Props {
  changesetId: string;
  quiz: QuizState;
  onSubmit: (questionId: string, answer: string) => void;
  onDismiss: () => void;
  onSelfEval: (questionId: string, selfEval: QuizSelfEval) => void;
}

export function QuizPanel({ changesetId, quiz, onSubmit, onDismiss, onSelfEval }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [viewingId, setViewingId] = useState<string | null>(null);

  const plan = quiz.questions[changesetId];
  if (!plan || plan.questions.length === 0) return null;
  const { questions } = plan;
  const answerFor = (q: Question): QuizAnswer | null =>
    quiz.answers[quizKey(plan.planId, q.id)] ?? null;
  const answered = questions.filter((q) => answerFor(q)?.submittedAt).length;
  const active = quiz.active
    ? questions.find((q) => q.id === quiz.active!.questionId) ?? null
    : null;
  const activeAnswer = active ? answerFor(active) : null;
  const showActive = !!active;
  const inSequence = !!quiz.active && quiz.active.mode === "sequence";
  const sequencePosition = inSequence
    ? `Question ${answered + 1} of ${questions.length}`
    : null;

  const viewing = viewingId ? questions.find((q) => q.id === viewingId) ?? null : null;
  const viewingAnswer = viewing ? answerFor(viewing) : null;

  return (
    <section className="panel quiz-panel">
      <header className="panel__h quiz-panel__header">
        {showActive ? (
          <>
            <span>Comprehension</span>
            <span className="quiz-panel__count">{answered} / {questions.length}</span>
          </>
        ) : (
          <button
            type="button"
            className="quiz-panel__toggle"
            aria-expanded={expanded}
            onClick={() => {
              setExpanded((v) => !v);
              setViewingId(null);
            }}
          >
            <span className="quiz-panel__chevron" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
            <span>Comprehension</span>
            <span className="quiz-panel__count">{answered} / {questions.length}</span>
          </button>
        )}
      </header>

      {!showActive && answered < questions.length && (
        <div className="quiz-panel__hint">
          Asked when you mark a file (Shift+M) or the changeset (Shift+S) as reviewed.
        </div>
      )}

      {showActive && active && (
        <>
          {sequencePosition && (
            <div className="quiz-panel__sequence">{sequencePosition}</div>
          )}
          {activeAnswer
            ? <Reveal q={active} answer={activeAnswer} onSelfEval={onSelfEval} />
            : <Active q={active} onSubmit={onSubmit} onDismiss={onDismiss} />}
        </>
      )}

      {!showActive && expanded && !viewing && (
        <QuestionList
          questions={questions}
          answerFor={answerFor}
          onPick={setViewingId}
        />
      )}

      {!showActive && expanded && viewing && viewingAnswer && (
        <Reveal
          q={viewing}
          answer={viewingAnswer}
          onSelfEval={onSelfEval}
          onBack={() => setViewingId(null)}
        />
      )}
    </section>
  );
}

function targetLabel(q: Question): string {
  const t = q.target;
  switch (t.type) {
    case "changeset": return "About: this changeset";
    case "file": return `About: ${t.file}`;
    case "block":
      return t.lo === t.hi
        ? `About: ${t.file}:${t.lo}`
        : `About: ${t.file}:${t.lo}-${t.hi}`;
    case "symbol": return `About: ${t.symbol} (${t.file})`;
  }
}

function selfEvalGlyph(e: QuizSelfEval | null | undefined): string {
  switch (e) {
    case "got_it": return "✓";
    case "expected_wrong": return "≈";
    case "missed": return "✗";
    default: return "•";
  }
}

function QuestionList({
  questions,
  answerFor,
  onPick,
}: {
  questions: Question[];
  answerFor: (q: Question) => QuizAnswer | null;
  onPick: (id: string) => void;
}) {
  return (
    <ul className="quiz-panel__list">
      {questions.map((q) => {
        const a = answerFor(q);
        const isAnswered = !!a?.submittedAt;
        return (
          <li key={q.id}>
            {isAnswered ? (
              <button
                type="button"
                className="quiz-panel__list-row quiz-panel__list-row--answered"
                onClick={() => onPick(q.id)}
              >
                <span className="quiz-panel__list-mark" aria-hidden="true">{selfEvalGlyph(a.selfEval)}</span>
                <span className="quiz-panel__list-target">{targetLabel(q)}</span>
              </button>
            ) : (
              <div className="quiz-panel__list-row quiz-panel__list-row--pending">
                <span className="quiz-panel__list-mark" aria-hidden="true">○</span>
                <span className="quiz-panel__list-target">{targetLabel(q)}</span>
                <span className="quiz-panel__list-note">not yet</span>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Active({ q, onSubmit, onDismiss }: {
  q: Question;
  onSubmit: (id: string, answer: string) => void;
  onDismiss: () => void;
}) {
  const [draft, setDraft] = useState("");
  const canSubmit = draft.trim().length > 0;
  return (
    <div className="quiz-panel__body">
      <div className="quiz-panel__target">{targetLabel(q)}</div>
      <div className="quiz-panel__prompt">{q.prompt}</div>
      <textarea
        className="quiz-panel__textarea"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={4}
        autoFocus
      />
      <div className="quiz-panel__actions">
        <button disabled={!canSubmit} onClick={() => onSubmit(q.id, draft.trim())}>Submit</button>
        <button onClick={onDismiss}>Skip</button>
      </div>
    </div>
  );
}

function Reveal({ q, answer, onSelfEval, onBack }: {
  q: Question;
  answer: { answer: string; selfEval: QuizSelfEval | null };
  onSelfEval: (id: string, e: QuizSelfEval) => void;
  onBack?: () => void;
}) {
  return (
    <div className="quiz-panel__body">
      {onBack && (
        <button type="button" className="quiz-panel__back" onClick={onBack}>← back</button>
      )}
      <div className="quiz-panel__target">{targetLabel(q)}</div>
      <div className="quiz-panel__prompt">{q.prompt}</div>
      <div className="quiz-panel__reveal-label">Your answer:</div>
      <blockquote className="quiz-panel__quote">{answer.answer}</blockquote>
      <div className="quiz-panel__reveal-label">Expected answer:</div>
      <blockquote className="quiz-panel__quote">{q.expectedAnswer}</blockquote>
      <div className="quiz-panel__reveal-label">How did you do?</div>
      <div className="quiz-panel__actions">
        <button
          aria-pressed={answer.selfEval === "got_it"}
          onClick={() => onSelfEval(q.id, "got_it")}
        >Got it</button>
        <button
          aria-pressed={answer.selfEval === "expected_wrong"}
          onClick={() => onSelfEval(q.id, "expected_wrong")}
        >Expected answer's off</button>
        <button
          aria-pressed={answer.selfEval === "missed"}
          onClick={() => onSelfEval(q.id, "missed")}
        >Missed it</button>
      </div>
    </div>
  );
}
