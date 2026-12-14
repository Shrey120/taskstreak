-- Negative streaks: 5 straight fails on a task trigger a "downfall" -- the
-- mirror of a 7-cycle raise. Pay drops by the task's multiplier (fixed tasks)
-- or -₹0.50/min (hourly), and the XP mastery bonus is taken off instead of
-- given. `downfall_applied` marks the fail row that triggered it, so undoing
-- that fail can hand the pay back exactly once.
ALTER TABLE public.task_completions
  ADD COLUMN IF NOT EXISTS downfall_applied BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.task_completions.downfall_applied IS
  'True when this failure closed a 5-miss run and cut the task''s pay. '
  'Only meaningful when amount_earned = 0.';
