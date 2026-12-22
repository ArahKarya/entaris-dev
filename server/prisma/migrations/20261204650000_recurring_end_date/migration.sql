-- E8-R6 (plan step 10 §2.6, PR-10.R1b): the last day a recurring template may be due (NULL = no end).
-- The run that posts the last due day on or before it switches the template off. DDL only; existing
-- templates keep running without an end.
ALTER TABLE "recurring_templates" ADD COLUMN IF NOT EXISTS "end_date" DATE;
