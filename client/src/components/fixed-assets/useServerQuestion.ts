import { useState } from 'react';
import { isAnswered, NO_ANSWER, type Answer, type QuestionCode } from './acquisition';
import { apiError, apiErrorCode } from './errors';

/**
 * What the server answered to the request described by `about`: a question the user can answer, or a plain
 * refusal. `answerable` = the questions the form has fields for; any other code is a refusal. Both are dropped as soon as `about` changes, so an answer never travels with other figures.
 */
export function useServerQuestion(about: string, answerable: readonly QuestionCode[]) {
  const [question, setQuestion] = useState<{ about: string; code: QuestionCode; message: string; answer: Answer } | null>(null);
  const [refusal, setRefusal] = useState<{ about: string; message: string } | null>(null);
  const asked = question?.about === about ? question : null;
  const answer = asked?.answer ?? NO_ANSWER;
  return {
    code: asked?.code,
    message: asked?.message ?? '',
    answer,
    setAnswer: (patch: Partial<Answer>) => setQuestion((q) => q && { ...q, answer: { ...q.answer, ...patch } }),
    answered: isAnswered(asked?.code, answer),
    error: refusal?.about === about ? refusal.message : '',
    clearError: () => setRefusal(null),
    /** For a form that is opened again. */
    reset: () => {
      setQuestion(null);
      setRefusal(null);
    },
    onError: (err: unknown, fallback: string) => {
      const received = apiErrorCode(err);
      const code = answerable.find((c) => c === received);
      const message = apiError(err, fallback);
      if (code && code !== asked?.code) setQuestion({ about, code, message, answer: NO_ANSWER });
      else setRefusal({ about, message });
    },
  };
}
export type ServerQuestion = ReturnType<typeof useServerQuestion>;
