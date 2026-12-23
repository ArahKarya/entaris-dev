import { useState } from 'react';
import { isAnswered, NO_ANSWER, OPENING_REMAINING_MONTHS_REQUIRED, type Answer, type QuestionCode } from './acquisition';
import { apiError, apiErrorCode } from './errors';

interface Asked {
  about: string;
  /** In the order they were asked. */
  questions: readonly { code: QuestionCode; message: string }[];
  answer: Answer;
}

/**
 * The months left are asked for because of what the closed months were said to have charged; another answer
 * there withdraws that question, and the server asks it again if it still applies.
 */
function withAnswer(asked: Asked, patch: Partial<Answer>): Asked {
  const answer = { ...asked.answer, ...patch };
  const isWithdrawn =
    ('closedMonths' in patch || 'accumulated' in patch) && asked.questions.some((q) => q.code === OPENING_REMAINING_MONTHS_REQUIRED);
  if (!isWithdrawn) return { ...asked, answer };
  return { ...asked, questions: asked.questions.filter((q) => q.code !== OPENING_REMAINING_MONTHS_REQUIRED), answer: { ...answer, months: '' } };
}

/**
 * What the server answered to the request described by `about`: questions the user can answer, or a plain
 * refusal. `answerable` = the questions the form has fields for; any other code is a refusal. A question that
 * follows on the answer to an earlier one joins it, and all answers are sent together. Everything is dropped
 * as soon as `about` changes, so an answer never travels with other figures.
 */
export function useServerQuestion(about: string, answerable: readonly QuestionCode[]) {
  const [state, setState] = useState<Asked | null>(null);
  const [refusal, setRefusal] = useState<{ about: string; message: string } | null>(null);
  const asked: Asked = state?.about === about ? state : { about, questions: [], answer: NO_ANSWER };
  const { questions, answer } = asked;
  return {
    questions,
    codes: questions.map((q) => q.code),
    answer,
    setAnswer: (patch: Partial<Answer>) => setState((s) => s && withAnswer(s, patch)),
    answered: questions.every((q) => isAnswered(q.code, answer)),
    error: refusal?.about === about ? refusal.message : '',
    clearError: () => setRefusal(null),
    /** For a form that is opened again. */
    reset: () => {
      setState(null);
      setRefusal(null);
    },
    onError: (err: unknown, fallback: string) => {
      const received = apiErrorCode(err);
      const code = answerable.find((c) => c === received);
      const message = apiError(err, fallback);
      if (code && !questions.some((q) => q.code === code)) setState({ ...asked, questions: [...questions, { code, message }] });
      else setRefusal({ about, message });
    },
  };
}
export type ServerQuestion = ReturnType<typeof useServerQuestion>;
