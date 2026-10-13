// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QuizPanel } from "./QuizPanel";
import type { Question, QuizState } from "../types";

afterEach(cleanup);

const CS = "cs-1";
const QS: Question[] = [
  { id: "q-cs", type: "q1", target: { type: "changeset" }, prompt: "What does it do?", expectedAnswer: "a" },
  { id: "q-a", type: "q1", target: { type: "file", file: "a.ts" }, prompt: "Why a?", expectedAnswer: "b" },
];
const noop = () => {};

function quiz(overrides: Partial<QuizState> = {}): QuizState {
  return {
    questions: { [CS]: { planId: "p-1", questions: QS } },
    answers: {},
    active: null,
    asked: [],
    ...overrides,
  };
}

const HINT = /mark a file \(Shift\+M\) or the changeset \(Shift\+S\)/;

describe("QuizPanel — how questions get asked", () => {
  it("says when questions appear while some are still pending and none is up", () => {
    render(<QuizPanel changesetId={CS} quiz={quiz()} onSubmit={noop} onDismiss={noop} onSelfEval={noop} />);
    expect(screen.getByText(HINT)).toBeTruthy();
  });

  it("drops the hint while a question is up", () => {
    render(
      <QuizPanel
        changesetId={CS}
        quiz={quiz({ active: { questionId: "q-cs", mode: "single" } })}
        onSubmit={noop}
        onDismiss={noop}
        onSelfEval={noop}
      />,
    );
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.getByText("What does it do?")).toBeTruthy();
  });

  it("drops the hint once every question has been answered", () => {
    render(
      <QuizPanel
        changesetId={CS}
        quiz={quiz({
          answers: {
            "p-1:q-cs": { answer: "x", submittedAt: 1, selfEval: "got_it" },
            "p-1:q-a": { answer: "y", submittedAt: 2, selfEval: null },
          },
        })}
        onSubmit={noop}
        onDismiss={noop}
        onSelfEval={noop}
      />,
    );
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.getByText("2 / 2")).toBeTruthy();
  });
});
