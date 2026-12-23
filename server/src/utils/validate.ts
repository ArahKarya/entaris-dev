import { z } from 'zod';
import { Response } from 'express';

/** Answers 400 with the first issue, worded by `messageOf` (default: its own message), when the body does not fit. */
export function validateBody<T>(
  schema: z.ZodSchema<T>,
  body: unknown,
  res: Response,
  messageOf: (issue: z.core.$ZodIssue) => string = (issue) => issue.message,
): T | null {
  const result = schema.safeParse(body);
  if (!result.success) {
    res.status(400).json({ error: messageOf(result.error.issues[0]) });
    return null;
  }
  return result.data;
}
