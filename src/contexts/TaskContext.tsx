import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { Task, TaskCompletion, Subtask, DIFFICULTY_MULTIPLIERS, DOWNFALL_MISS_RUN } from '@/types/task';
import { supabase } from '@/integrations/supabase/client';
import { format } from 'date-fns';
import { useAuth } from './AuthContext';
import { getStreakCycleLength, computeCurrentStreak, computeAtLeastRawStreak, computeMissStreak } from '@/lib/streakUtils';
import { periodUnitFor, successesInPeriod } from '@/lib/periodUtils';
import { isTaskDueOn, isPausedOn, pausedDatesIn, normalizeFrequency, PauseRange, getAtLeastConfig, OPEN_END, pausesForTask } from '@/lib/schedule';
import {
  TraitId, TRAITS, isTraitId, baseXpForEffort, baseXpForCompletion,
} from '@/lib/xpUtils';

/**
 * Postgres TIME columns round-trip as "HH:MM:SS", but every scheduled-time
 * consumer in this app -- TimePicker's own parsing, the native reminder
 * scheduler, subtask sort order -- validates against a strict "HH:MM" shape
 * with no seconds. A trailing ":00" silently failed that check everywhere at
 * once: the value was genuinely saved, but every read of it looked invalid,
 * so the picker showed its empty-state placeholder for a task that had a
 * real time all along. Stripped once here, at the one boundary where a raw
 * Postgres string enters the app, so nothing downstream needs to know
 * Postgres appends seconds.
 */
function normalizeTime(v: string | null | undefined): string | null {
  if (!v) return null;
  return v.slice(0, 5);
}

function normalizeTraits(...sources: unknown[]): TraitId[] {
  for (const s of sources) {
    if (Array.isArray(s)) {
      const arr = s.filter((x): x is TraitId => isTraitId(x));
      if (arr.length > 0) return Array.from(new Set(arr));
    } else if (typeof s === 'string' && isTraitId(s)) {
      return [s];
    }
  }
  return ['discipline'];
}

export type XpReason = 'completion' | 'streak_bonus' | 'mastery_bonus' | 'failure_penalty' | 'downfall' | 'penalty_reversal';

export interface XpEvent {
  id: string;
  trait: TraitId;
  taskId: string | null;
  date: string; // yyyy-MM-dd
  amount: number;
  reason: XpReason;
  createdAt: string;
}


interface TraitTotals { trait: TraitId; totalXp: number }

interface TaskContextType {
  tasks: Task[];
  wallet: number;
  loading: boolean;
  dayOffSet: Set<string>;
  pauseRanges: PauseRange[];
  addPause: (start: string, end: string, label?: string) => void;
  removePause: (id: string) => void;
  isPausedDate: (date: Date) => boolean;
  /** Pauses that apply to a single task only (see pausesFor). */
  taskPauses: PauseRange[];
  /** Whole-app vacations plus this task's own pauses. */
  pausesFor: (taskId: string) => PauseRange[];
  /** Pause one task from `start`; `end` null = until resumed. */
  pauseTask: (taskId: string, start: string, end: string | null) => Promise<void>;
  /** End the task's current pause so it's active again from today. */
  resumeTask: (taskId: string) => Promise<void>;
  traitXp: Record<TraitId, number>;
  xpEvents: XpEvent[];
  addTask: (task: Omit<Task, 'id' | 'createdAt' | 'completions' | 'currentStreak' | 'streaksCompleted' | 'streakBrokenThisWeek'>) => Promise<void>;
  updateTask: (
    taskId: string,
    updates: Partial<Pick<Task,
      'name' | 'frequencyType' | 'frequencyValue' | 'baseAmount' | 'difficulty' | 'effortWeight' |
      'scheduledTime' | 'traits' | 'isHourly' | 'perMinuteRate'
    >> & { subtasks?: { id?: string; name: string; scheduledTime: string }[] }
  ) => Promise<void>;
  completeTask: (taskId: string, date: Date, minutesWorked?: number) => Promise<void>;
  cancelTask: (taskId: string, date: Date) => Promise<void>;
  undoComplete: (taskId: string, date: Date) => Promise<void>;
  undoSkip: (taskId: string, date: Date) => Promise<void>;
  skipDay: (taskId: string, date: Date) => void;
  undoSkipDay: (taskId: string, date: Date) => void;
  isDayOff: (taskId: string, date: Date) => boolean;
  /** Straight fails so far toward the next downfall (0..DOWNFALL_MISS_RUN-1). */
  getMissStreak: (taskId: string) => number;
  deleteTask: (taskId: string) => Promise<void>;
  getTasksForDate: (date: Date) => Task[];
  getAllTasksForDate: (date: Date) => Task[];
  isTaskCompletedOnDate: (taskId: string, date: Date) => boolean;
  isTaskSkippedOnDate: (taskId: string, date: Date) => boolean;
  withdrawFromWallet: (amount: number) => Promise<boolean>;
  toggleSubtask: (subtaskId: string) => Promise<void>;
  isSubtaskCompletedOnDate: (subtaskId: string, date: Date) => boolean;
  isSubtaskMissed: (subtaskId: string, date: Date) => boolean;
  markSubtaskMissed: (subtaskId: string, date: Date) => void;
  undoMissSubtask: (subtaskId: string, date: Date) => void;
  toggleSubtaskOnDate: (subtaskId: string, date: Date, onTaskComplete?: (amount: number, element?: HTMLElement) => void, element?: HTMLElement) => Promise<void>;
  getSubtaskProgress: (taskId: string, date: Date) => { done: number; total: number; missed: number };
  toggleParentSubtasks: (taskId: string, date: Date, onTaskComplete?: (amount: number, element?: HTMLElement) => void, element?: HTMLElement) => Promise<void>;
}


const TaskContext = createContext<TaskContextType | undefined>(undefined);

const EMPTY_TRAIT_XP: Record<TraitId, number> = TRAITS.reduce((m, t) => { m[t.id] = 0; return m; }, {} as Record<TraitId, number>);

/**
 * Skip days, missed subtasks and pause windows live in Postgres, not in the
 * browser: the same login is used on phone and laptop, and per-device storage
 * meant the two silently disagreed about which days were streak-neutral.
 *
 * These are plain fetch helpers rather than state so `loadData` can await the
 * current server values in the same pass that repairs streaks.
 */
async function fetchSkipSet(deviceId: string): Promise<Set<string>> {
  if (!deviceId) return new Set();
  const { data, error } = await supabase
    .from('task_skips')
    .select('task_id, skip_date')
    .eq('device_id', deviceId);
  if (error || !data) return new Set();
  return new Set(data.map((r) => `${r.task_id}|${r.skip_date}`));
}

async function fetchMissedSet(deviceId: string): Promise<Set<string>> {
  if (!deviceId) return new Set();
  const { data, error } = await supabase
    .from('subtask_missed')
    .select('subtask_id, missed_date')
    .eq('device_id', deviceId);
  if (error || !data) return new Set();
  return new Set(data.map((r) => `${r.subtask_id}|${r.missed_date}`));
}

const toPauseRange = (r: { id: string; start_date: string; end_date: string | null; label: string | null; task_id?: string | null }): PauseRange => ({
  id: r.id,
  start: r.start_date,
  end: r.end_date ?? OPEN_END,
  label: r.label ?? undefined,
  taskId: r.task_id ?? undefined,
});

/** Whole-app vacations and single-task pauses, split. */
async function fetchPauseRanges(deviceId: string): Promise<{ vacations: PauseRange[]; taskPauses: PauseRange[] }> {
  if (!deviceId) return { vacations: [], taskPauses: [] };
  const { data, error } = await supabase
    .from('pause_ranges')
    .select('id, start_date, end_date, label, task_id')
    .eq('device_id', deviceId)
    .order('start_date', { ascending: true });
  if (error || !data) return { vacations: [], taskPauses: [] };
  const all = data.map(toPauseRange);
  return {
    vacations: all.filter((r) => !r.taskId),
    taskPauses: all.filter((r) => r.taskId),
  };
}

/**
 * Pay after granting (+1) or taking back (-1) one cycle raise. Fixed pay is
 * rebuilt from the base amount rather than multiplied/divided in place, so it
 * can never drift away from base x multiplier^raises.
 *
 * A downfall is the same step downward, so `streaksCompleted` is the NET
 * level (raises minus downfalls) and can go negative: -1 = base / multiplier.
 */
function raiseStep(task: Task, delta: 1 | -1) {
  const streaksCompleted = task.streaksCompleted + delta;
  if (task.isHourly) {
    return {
      amount: task.amount,
      perMinuteRate: Math.max(0, task.perMinuteRate + 0.5 * delta),
      streaksCompleted,
    };
  }
  const multiplier = DIFFICULTY_MULTIPLIERS[task.difficulty] || 1;
  return {
    amount: task.baseAmount * Math.pow(multiplier, streaksCompleted),
    perMinuteRate: task.perMinuteRate,
    streaksCompleted,
  };
}


export function TaskProvider({ children }: { children: ReactNode }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [wallet, setWallet] = useState(0);
  const [loading, setLoading] = useState(true);
  // Per-date subtask completion set. Key: `${subtaskId}|${yyyy-MM-dd}`
  const [subtaskDoneSet, setSubtaskDoneSet] = useState<Set<string>>(new Set());
  // Per-date "day off" set for at-least-weekly tasks. Key: `${taskId}|${yyyy-MM-dd}`
  const [dayOffSet, setDayOffSet] = useState<Set<string>>(new Set());
  // Per-date "subtask missed" set. Key: `${subtaskId}|${yyyy-MM-dd}`.
  // Streak-neutral, no penalty — the subtask just can't be completed that day.
  const [subtaskMissedSet, setSubtaskMissedSet] = useState<Set<string>>(new Set());
  // Vacation / pause windows. Every task is off the hook inside these, so a
  // paused day neither breaks a streak nor demands a completion.
  const [pauseRanges, setPauseRanges] = useState<PauseRange[]>([]);
  // Pauses on single tasks (eggs during a festival, gym for a month). Same
  // rules as a vacation, but only for that one task.
  const [taskPauses, setTaskPauses] = useState<PauseRange[]>([]);
  // XP totals per trait + audit event log
  const [traitXp, setTraitXp] = useState<Record<TraitId, number>>({ ...EMPTY_TRAIT_XP });
  const [xpEvents, setXpEvents] = useState<XpEvent[]>([]);
  const { user } = useAuth();


  const deviceId = user?.device_id || '';

  const addPause = async (start: string, end: string, label?: string) => {
    if (!deviceId) return;
    const range = start <= end ? { start, end } : { start: end, end: start };
    const { data, error } = await supabase
      .from('pause_ranges')
      .insert({ device_id: deviceId, start_date: range.start, end_date: range.end, label: label || null })
      .select('id, start_date, end_date, label')
      .single();
    if (error || !data) return;
    setPauseRanges((prev) =>
      [...prev, { id: data.id, start: data.start_date, end: data.end_date, label: data.label ?? undefined }]
        .sort((a, b) => a.start.localeCompare(b.start)),
    );
  };

  const removePause = async (id: string) => {
    const removedTaskId = taskPauses.find((r) => r.id === id)?.taskId;
    setPauseRanges((prev) => prev.filter((r) => r.id !== id));
    const nextTaskPauses = taskPauses.filter((r) => r.id !== id);
    setTaskPauses(nextTaskPauses);
    await supabase.from('pause_ranges').delete().eq('id', id);
    if (removedTaskId) refreshStreakAfterPauseChange(removedTaskId, nextTaskPauses);
  };

  const isPausedDate = (date: Date) => isPausedOn(pauseRanges, format(date, 'yyyy-MM-dd'));

  const pausesFor = (taskId: string, own: PauseRange[] = taskPauses) =>
    pausesForTask(pauseRanges, own, taskId);

  /**
   * Re-derive one task's streak after its pauses changed. Nothing else needs
   * touching: a pause never writes completions, pay or XP, so the task comes
   * back exactly as it was -- this only matters when a pause now covers (or
   * no longer covers) a day that was left unticked.
   */
  const refreshStreakAfterPauseChange = (taskId: string, nextTaskPauses: PauseRange[]) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    const pauses = pausesFor(taskId, nextTaskPauses);
    const streak = computeCurrentStreak(
      task,
      task.completions,
      format(new Date(), 'yyyy-MM-dd'),
      excludedDatesFor(task, undefined, pauses),
      pauses,
    );
    if (streak === task.currentStreak) return;
    setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, currentStreak: streak } : t)));
    supabase.from('tasks').update({ current_streak: streak }).eq('id', taskId)
      .then(({ error }) => { if (error) console.error('Error updating streak after pause:', error); });
  };

  const pauseTask = async (taskId: string, start: string, end: string | null) => {
    if (!deviceId) return;
    const { data, error } = await supabase
      .from('pause_ranges')
      .insert({ device_id: deviceId, task_id: taskId, start_date: start, end_date: end })
      .select('id, start_date, end_date, label, task_id')
      .single();
    if (error || !data) {
      console.error('Error pausing task:', error);
      return;
    }
    const next = [...taskPauses, toPauseRange(data)].sort((a, b) => a.start.localeCompare(b.start));
    setTaskPauses(next);
    refreshStreakAfterPauseChange(taskId, next);
  };

  const resumeTask = async (taskId: string) => {
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    const active = taskPauses.find((r) => r.taskId === taskId && todayStr >= r.start && todayStr <= r.end);
    if (!active) return;
    // Paused from today (or later): nothing was ever paused, so drop it.
    // Otherwise close it yesterday so today is a normal day again.
    if (active.start >= todayStr) {
      await removePause(active.id);
      return;
    }
    const yesterday = format(new Date(Date.now() - 24 * 60 * 60 * 1000), 'yyyy-MM-dd');
    const next = taskPauses.map((r) => (r.id === active.id ? { ...r, end: yesterday } : r));
    setTaskPauses(next);
    const { error } = await supabase.from('pause_ranges').update({ end_date: yesterday }).eq('id', active.id);
    if (error) console.error('Error resuming task:', error);
    refreshStreakAfterPauseChange(taskId, next);
  };

  /**
   * Every date that is streak-neutral for `task`: explicit days off, dates
   * where a subtask was marked missed, and any day inside a vacation window.
   *
   * A date only counts as neutral if the task was NOT completed for money on
   * it — otherwise a skip taken before a later completion would erase the
   * completion from the run. Every recompute path must go through here; three
   * of them previously omitted exclusions entirely, so a streak silently
   * changed value depending on whether it was recomputed on load, on
   * completion, or on undo.
   */
  const excludedDatesFor = (
    task: Task,
    completions?: { date: string; earnedAmount: number }[],
    pauses: PauseRange[] = pausesFor(task.id),
  ): Set<string> => {
    const source = completions ?? task.completions;
    const earned = new Set(source.filter((c) => c.earnedAmount > 0).map((c) => c.date));
    const out = new Set<string>();
    const addIfNeutral = (d: string) => { if (!earned.has(d)) out.add(d); };

    for (const key of dayOffSet) {
      const [tid, d] = key.split('|');
      if (tid === task.id) addIfNeutral(d);
    }
    const subtaskIds = new Set(task.subtasks.map((st) => st.id));
    for (const key of subtaskMissedSet) {
      const [sid, d] = key.split('|');
      if (subtaskIds.has(sid)) addIfNeutral(d);
    }
    if (pauses.length > 0) {
      const dates = source.map((c) => c.date).concat(task.startDate);
      const from = dates.reduce((a, b) => (a < b ? a : b), task.startDate);
      for (const d of pausedDatesIn(pauses, from, format(new Date(), 'yyyy-MM-dd'))) addIfNeutral(d);
    }
    return out;
  };


  const dayOffKey = (taskId: string, date: Date) => `${taskId}|${format(date, 'yyyy-MM-dd')}`;

  const isDayOff = (taskId: string, date: Date): boolean =>
    dayOffSet.has(dayOffKey(taskId, date));

  // Optimistic locally, durable on the server, so the other device sees it.
  const skipDay = (taskId: string, date: Date) => {
    const dateStr = format(date, 'yyyy-MM-dd');
    setDayOffSet((prev) => new Set(prev).add(`${taskId}|${dateStr}`));
    if (!deviceId) return;
    supabase
      .from('task_skips')
      .upsert({ device_id: deviceId, task_id: taskId, skip_date: dateStr }, { onConflict: 'task_id,skip_date' })
      .then(({ error }) => { if (error) console.error('skipDay:', error); });
  };

  const undoSkipDay = (taskId: string, date: Date) => {
    const dateStr = format(date, 'yyyy-MM-dd');
    setDayOffSet((prev) => { const n = new Set(prev); n.delete(`${taskId}|${dateStr}`); return n; });
    supabase
      .from('task_skips')
      .delete()
      .eq('task_id', taskId)
      .eq('skip_date', dateStr)
      .then(({ error }) => { if (error) console.error('undoSkipDay:', error); });
  };



  useEffect(() => {
    if (deviceId) {
      loadData();
    } else {
      setTasks([]);
      setWallet(0);
      setLoading(false);
    }
  }, [deviceId]);

  const loadData = async () => {
    if (!deviceId) return;
    
    setLoading(true);
    try {
      const { data: walletData } = await supabase
        .from('wallets')
        .select('balance')
        .eq('device_id', deviceId)
        .maybeSingle();

      if (walletData) {
        setWallet(Number(walletData.balance));
      } else {
        await supabase.from('wallets').insert({ device_id: deviceId, balance: 0 });
        setWallet(0);
      }

      const { data: tasksData } = await supabase
        .from('tasks')
        .select('*')
        .eq('device_id', deviceId);

      // Fetch ALL completions – default Supabase limit is 1000 which
      // silently drops rows and corrupts streak calculations.
      let completionsData: any[] = [];
      let completionsPage = 0;
      const PAGE_SIZE = 1000;
      while (true) {
        const { data: page } = await supabase
          .from('task_completions')
          .select('*')
          .eq('device_id', deviceId)
          .order('completed_date', { ascending: false })
          .range(completionsPage * PAGE_SIZE, (completionsPage + 1) * PAGE_SIZE - 1);
        if (!page || page.length === 0) break;
        completionsData = completionsData.concat(page);
        if (page.length < PAGE_SIZE) break;
        completionsPage++;
      }

      const { data: subtasksData } = await supabase
        .from('subtasks')
        .select('*')
        .eq('device_id', deviceId);

      const { data: subtaskCompletionsData } = await supabase
        .from('subtask_completions')
        .select('*')
        .eq('device_id', deviceId);

      const nextDoneSet = new Set<string>();
      (subtaskCompletionsData || []).forEach((row: any) => {
        nextDoneSet.add(`${row.subtask_id}|${row.completed_date}`);
      });
      setSubtaskDoneSet(nextDoneSet);

      if (tasksData) {
        const tasksWithCompletions: Task[] = tasksData.map((t: any) => ({
          id: t.id,
          name: t.name,
          // Legacy `specific-day` rows are folded into `weekly` on read.
          ...normalizeFrequency(t.frequency_type as Task['frequencyType'], t.frequency_value),
          amount: Number(t.amount),
          baseAmount: Number(t.base_amount) || Number(t.amount),
          difficulty: t.difficulty as Task['difficulty'],
          // Rows written before effort_weight existed fall back to difficulty,
          // which is exactly the XP they earned under the old shared dial.
          effortWeight: (t.effort_weight ?? t.difficulty) as Task['effortWeight'],
          createdAt: t.created_at || new Date().toISOString(),
          startDate: t.start_date || format(new Date(), 'yyyy-MM-dd'),
          scheduledTime: normalizeTime(t.scheduled_time),
          currentStreak: t.current_streak || 0,
          streaksCompleted: t.streaks_completed || 0,
          streakBrokenThisWeek: false,
          isHourly: t.is_hourly || false,
          perMinuteRate: Number(t.per_minute_rate) || 0,
          traits: normalizeTraits((t as any).traits, (t as any).trait),
          completions: (completionsData || [])
            .filter((c) => c.task_id === t.id)
            .map((c) => ({
              date: c.completed_date,
              earnedAmount: Number(c.amount_earned),
              wasStreakBonus: c.streak_bonus || false,
              raiseGranted: c.raise_granted || false,
              downfallApplied: (c as any).downfall_applied || false,
              penaltyAmount: c.penalty_amount === null || c.penalty_amount === undefined
                ? undefined
                : Number(c.penalty_amount),
            })),
          subtasks: (subtasksData || [])
            .filter((s: any) => s.task_id === t.id)
            .map((s: any) => ({
              id: s.id,
              taskId: s.task_id,
              name: s.name,
              isCompleted: s.is_completed,
              scheduledTime: normalizeTime(s.scheduled_time) || '',
            })),
        }));

        const today = new Date();
        const todayStr = format(today, 'yyyy-MM-dd');

        // Build per-task excluded-date sets (day-off + any-subtask-missed dates
        // where the task wasn't fully completed) so streak recalc treats them
        // as streak-neutral.
        // Fetched rather than read from state: the hydrating effects have not
        // committed by the time this runs, so state would still be empty here
        // and the on-load streak repair would ignore every skip.
        const [storedDayOff, storedMissed, { vacations: storedPauses, taskPauses: storedTaskPauses }] = await Promise.all([
          fetchSkipSet(deviceId),
          fetchMissedSet(deviceId),
          fetchPauseRanges(deviceId),
        ]);
        setDayOffSet(storedDayOff);
        setSubtaskMissedSet(storedMissed);
        setPauseRanges(storedPauses);
        setTaskPauses(storedTaskPauses);

        const excludedByTask = new Map<string, Set<string>>();
        const pausedDays = storedPauses.length
          ? pausedDatesIn(storedPauses, '0000-01-01', todayStr)
          : new Set<string>();
        for (const key of storedDayOff) {
          const [tid, d] = key.split('|');
          if (!excludedByTask.has(tid)) excludedByTask.set(tid, new Set());
          excludedByTask.get(tid)!.add(d);
        }
        const subtaskToTask = new Map<string, string>();
        tasksWithCompletions.forEach((t) => t.subtasks.forEach((s) => subtaskToTask.set(s.id, t.id)));
        for (const key of storedMissed) {
          const [sid, d] = key.split('|');
          const tid = subtaskToTask.get(sid);
          if (!tid) continue;
          if (!excludedByTask.has(tid)) excludedByTask.set(tid, new Set());
          excludedByTask.get(tid)!.add(d);
        }

        const recalculated = tasksWithCompletions.map((task) => {
          const excluded = excludedByTask.get(task.id) || new Set<string>();
          // A date is only streak-neutral if there's no full completion on it.
          const successDates = new Set(task.completions.filter((c) => c.earnedAmount > 0).map((c) => c.date));
          const cleanExcluded = new Set<string>();
          for (const d of excluded) if (!successDates.has(d)) cleanExcluded.add(d);
          for (const d of pausedDays) if (!successDates.has(d)) cleanExcluded.add(d);
          const taskPausesForThis = pausesForTask(storedPauses, storedTaskPauses, task.id);
          if (taskPausesForThis !== storedPauses) {
            const own = storedTaskPauses.filter((r) => r.taskId === task.id);
            for (const d of pausedDatesIn(own, '0000-01-01', todayStr)) if (!successDates.has(d)) cleanExcluded.add(d);
          }
          const correctStreak = computeCurrentStreak(task, task.completions, todayStr, cleanExcluded, taskPausesForThis);
          if (correctStreak !== task.currentStreak) {
            console.log(`Fixing streak for "${task.name}": ${task.currentStreak} → ${correctStreak}`);
            supabase.from('tasks').update({ current_streak: correctStreak }).eq('id', task.id);
          }
          return { ...task, currentStreak: correctStreak };
        });

        setTasks(recalculated);
      }

      // Load trait XP totals + recent events
      const [{ data: traitXpRows }, { data: xpEventRows }] = await Promise.all([
        supabase.from('trait_xp').select('*').eq('device_id', deviceId),
        supabase.from('xp_events').select('*').eq('device_id', deviceId)
          .order('created_at', { ascending: false })
          .limit(500),
      ]);
      const nextXp: Record<TraitId, number> = { ...EMPTY_TRAIT_XP };
      (traitXpRows || []).forEach((r: any) => {
        if (isTraitId(r.trait)) nextXp[r.trait as TraitId] = Number(r.total_xp) || 0;
      });
      setTraitXp(nextXp);
      setXpEvents(
        (xpEventRows || [])
          .filter((r: any) => isTraitId(r.trait))
          .map((r: any) => ({
            id: r.id,
            trait: r.trait as TraitId,
            taskId: r.task_id,
            date: r.event_date,
            amount: Number(r.amount) || 0,
            reason: r.reason as XpReason,
            createdAt: r.created_at,
          }))
      );
    } catch (error) {
      console.error('Error loading data:', error);
    } finally {
      setLoading(false);
    }
  };

  // ---------- XP helpers ----------
  /**
   * Put back the XP a failure took off, using the exact per-trait deltas that
   * were recorded at the time rather than recomputing them.
   *
   * Undo refunded the money but never the XP, so failing and undoing left the
   * traits permanently down — and repeating it drained them for free while the
   * wallet came back whole every time. Reversal events are themselves logged,
   * which is also how a second undo is stopped from paying out twice.
   */
  const reverseFailureXp = (taskId: string, dateStr: string) => {
    // Net per trait rather than "has it been reversed before": the same task
    // can be failed and undone repeatedly on one date, and a plain
    // already-reversed flag would swallow every reversal after the first.
    // Summing penalties against reversals leaves exactly what is still owed.
    const outstanding = new Map<TraitId, number>();
    for (const e of xpEvents) {
      if (e.taskId !== taskId || e.date !== dateStr) continue;
      if (e.reason !== 'failure_penalty' && e.reason !== 'downfall' && e.reason !== 'penalty_reversal') continue;
      outstanding.set(e.trait, (outstanding.get(e.trait) ?? 0) + e.amount);
    }
    for (const [trait, net] of outstanding) {
      if (net < 0) applyXp(trait, taskId, dateStr, -net, 'penalty_reversal');
    }
  };

  const applyXp = (trait: TraitId, taskId: string | null, date: string, amount: number, reason: XpReason) => {
    if (!deviceId || amount === 0) return;
    // Optimistic UI update
    const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setTraitXp((prev) => ({ ...prev, [trait]: (prev[trait] || 0) + amount }));
    setXpEvents((prev) => [
      { id: localId, trait, taskId, date, amount, reason, createdAt: new Date().toISOString() },
      ...prev,
    ]);
    // Persist upsert of totals + insert event
    (async () => {
      const { data: existing } = await supabase
        .from('trait_xp')
        .select('id, total_xp')
        .eq('device_id', deviceId)
        .eq('trait', trait)
        .maybeSingle();
      const newTotal = (existing?.total_xp ?? 0) + amount;
      if (existing) {
        await supabase.from('trait_xp')
          .update({ total_xp: newTotal, updated_at: new Date().toISOString() })
          .eq('id', existing.id);
      } else {
        await supabase.from('trait_xp').insert({ device_id: deviceId, trait, total_xp: newTotal });
      }
      await supabase.from('xp_events').insert({
        device_id: deviceId,
        trait,
        task_id: taskId,
        event_date: date,
        amount,
        reason,
      });
    })().catch((e) => console.error('applyXp sync', e));
  };

  // Reverse all xp events for a task on a specific date (used on undoComplete/etc)
  const reverseXpForTaskDate = async (taskId: string, dateStr: string) => {
    if (!deviceId) return;
    const affected = xpEvents.filter((e) => e.taskId === taskId && e.date === dateStr);
    if (affected.length === 0) return;
    const perTrait: Record<string, number> = {};
    for (const e of affected) perTrait[e.trait] = (perTrait[e.trait] || 0) + e.amount;

    // Optimistic
    setTraitXp((prev) => {
      const next = { ...prev };
      for (const [tr, amt] of Object.entries(perTrait)) {
        next[tr as TraitId] = (next[tr as TraitId] || 0) - amt;
      }
      return next;
    });
    setXpEvents((prev) => prev.filter((e) => !(e.taskId === taskId && e.date === dateStr)));

    // Persist: delete events + adjust totals per trait
    (async () => {
      await supabase.from('xp_events').delete()
        .eq('device_id', deviceId).eq('task_id', taskId).eq('event_date', dateStr);
      for (const [tr, amt] of Object.entries(perTrait)) {
        const { data: existing } = await supabase
          .from('trait_xp').select('id, total_xp')
          .eq('device_id', deviceId).eq('trait', tr).maybeSingle();
        if (existing) {
          await supabase.from('trait_xp')
            .update({ total_xp: (existing.total_xp ?? 0) - amt, updated_at: new Date().toISOString() })
            .eq('id', existing.id);
        }
      }
    })().catch((e) => console.error('reverseXpForTaskDate sync', e));
  };



  const dateKey = (d: Date) => format(d, 'yyyy-MM-dd');

  /** Due by the task's own schedule, and not inside a vacation window. */
  const isTaskDueOnDate = (task: Task, date: Date) => {
    if (isPausedOn(pausesFor(task.id), dateKey(date))) return false;
    return isTaskDueOn(task, date);
  };

  const addTask = async (taskData: Omit<Task, 'id' | 'createdAt' | 'completions' | 'currentStreak' | 'streaksCompleted' | 'streakBrokenThisWeek'>) => {
    if (!deviceId) return;
    
    const { data, error } = await supabase
      .from('tasks')
      .insert({
        device_id: deviceId,
        name: taskData.name,
        frequency_type: taskData.frequencyType,
        frequency_value: taskData.frequencyValue as any,
        amount: taskData.amount,
        base_amount: taskData.baseAmount,
        difficulty: taskData.difficulty,
        effort_weight: taskData.effortWeight ?? taskData.difficulty,
        start_date: taskData.startDate,
        scheduled_time: taskData.scheduledTime || null,
        current_streak: 0,
        streaks_completed: 0,
        is_hourly: taskData.isHourly,
        per_minute_rate: taskData.perMinuteRate,
        traits: (taskData.traits && taskData.traits.length > 0 ? taskData.traits : ['discipline']) as any,
        trait: (taskData.traits && taskData.traits[0]) || 'discipline',
      })
      .select()
      .single();

    if (error) {
      console.error('Error adding task:', error);
      return;
    }

    if (data) {
      // Insert subtasks if any
      let insertedSubtasks: Subtask[] = [];
      if (taskData.subtasks && taskData.subtasks.length > 0) {
        const { data: subtasksResult } = await supabase
          .from('subtasks')
          .insert(
            taskData.subtasks.map((s) => ({
              task_id: data.id,
              device_id: deviceId,
              name: s.name,
              is_completed: false,
              scheduled_time: s.scheduledTime || null,
            })) as any
          )
          .select();
        
        if (subtasksResult) {
          insertedSubtasks = subtasksResult.map((s: any) => ({
            id: s.id,
            taskId: s.task_id,
            name: s.name,
            isCompleted: s.is_completed,
            scheduledTime: normalizeTime(s.scheduled_time) || '',
          }));
        }
      }

      const newTask: Task = {
        id: data.id,
        name: data.name,
        ...normalizeFrequency(data.frequency_type as Task['frequencyType'], data.frequency_value),
        amount: Number(data.amount),
        baseAmount: Number((data as any).base_amount) || Number(data.amount),
        difficulty: data.difficulty as Task['difficulty'],
        effortWeight: ((data as any).effort_weight ?? data.difficulty) as Task['effortWeight'],
        createdAt: data.created_at || new Date().toISOString(),
        startDate: (data as any).start_date || format(new Date(), 'yyyy-MM-dd'),
        scheduledTime: normalizeTime((data as any).scheduled_time),
        currentStreak: 0,
        streaksCompleted: 0,
        streakBrokenThisWeek: false,
        isHourly: (data as any).is_hourly || false,
        perMinuteRate: Number((data as any).per_minute_rate) || 0,
        traits: normalizeTraits((data as any).traits, (data as any).trait, taskData.traits),
        completions: [],
        subtasks: insertedSubtasks,
      };
      setTasks((prev) => [...prev, newTask]);
    }
  };

  // ---------- Negative streaks (downfall) ----------
  /** Straight misses ending at `dateStr`, from the given history. */
  const missRunAt = (task: Task, dateStr: string, completions: { date: string; earnedAmount: number }[]) =>
    computeMissStreak(
      task,
      completions,
      dateStr,
      format(new Date(), 'yyyy-MM-dd'),
      excludedDatesFor(task, completions),
      pausesFor(task.id),
    );

  /** Does the fail on `dateStr` close a run of DOWNFALL_MISS_RUN straight misses? */
  const closesDownfall = (task: Task, dateStr: string, completionsWithFail: { date: string; earnedAmount: number }[]) => {
    const run = missRunAt(task, dateStr, completionsWithFail);
    return run > 0 && run % DOWNFALL_MISS_RUN === 0;
  };

  /** The mirror of the mastery bonus: take baseXp x (multiplier - 1) off each trait. */
  const applyDownfallXp = (task: Task, dateStr: string) => {
    const baseXp = baseXpForEffort(task.effortWeight);
    const xpMult = DIFFICULTY_MULTIPLIERS[task.difficulty] || 1;
    const loss = Math.round(baseXp * (xpMult - 1));
    if (loss <= 0) return;
    for (const tr of task.traits) applyXp(tr, task.id, dateStr, -loss, 'downfall');
  };

  const payColumns = (p: ReturnType<typeof raiseStep>) => ({
    amount: p.amount,
    per_minute_rate: p.perMinuteRate,
    streaks_completed: p.streaksCompleted,
  });

  /** Straight fails so far toward the next downfall, as of today. */
  const getMissStreak = (taskId: string) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return 0;
    return missRunAt(task, format(new Date(), 'yyyy-MM-dd'), task.completions) % DOWNFALL_MISS_RUN;
  };

  const completeTask = async (taskId: string, date: Date, minutesWorked?: number) => {
    if (!deviceId) return;
    
    const dateStr = format(date, 'yyyy-MM-dd');
    const task = tasks.find((t) => t.id === taskId);

    if (!task || task.completions.some((c) => c.date === dateStr)) return;

    const cycleLength = getStreakCycleLength(task);
    let baseStreak: number;

    if (task.frequencyType === 'at-least-weekly' || task.frequencyType === 'at-least-monthly') {
      // Period-aware base: this new completion's period accepts any prior
      // successes in the same period, and each fully-elapsed prior period
      // only carries over if it met its quota. Exclude the current dateStr
      // from the history since we're computing the PRE-increment base.
      const unit: 'week' | 'month' =
        task.frequencyType === 'at-least-weekly' ? 'week' : 'month';
      const priorSuccessDates = task.completions
        .filter((c) => c.earnedAmount > 0 && c.date !== dateStr)
        .map((c) => c.date);
      const rawBase = computeAtLeastRawStreak(task, priorSuccessDates, dateStr, unit, pausesFor(task.id));
      baseStreak = Number.isFinite(cycleLength) && cycleLength > 0
        ? rawBase % cycleLength
        : rawBase;
    } else {
      // Fixed-schedule tasks: rebuild the run that ends just before this date
      // from history. The stored `currentStreak` can't be trusted here: when
      // yesterday is still unticked, the on-load repair has already dropped
      // it to 0, so ticking yesterday the next morning restarted the streak
      // at 1 (Dinner went 7 days straight and showed 1).
      const prior = task.completions.filter((c) => c.date < dateStr);
      baseStreak = computeCurrentStreak(task, prior, dateStr, excludedDatesFor(task, prior), pausesFor(task.id));
    }

    const newStreak = baseStreak + 1;
    const isWeeklyStreakComplete = newStreak === cycleLength;

    // Every closed 7-cycle raises the pay by the task's own difficulty setting.
    const grantsRaise = isWeeklyStreakComplete;

    let earnedAmount: number;
    let newTaskAmount = task.amount;
    let newPerMinuteRate = task.perMinuteRate;
    let newStreaksCompleted = task.streaksCompleted;

    if (task.isHourly) {
      // Hourly task: earn based on minutes worked
      earnedAmount = (minutesWorked || 0) * task.perMinuteRate;

      if (grantsRaise) {
        newPerMinuteRate = task.perMinuteRate + 0.5;
        newStreaksCompleted = task.streaksCompleted + 1;
      }
    } else {
      // Regular task: fixed amount with difficulty multiplier
      const multiplier = DIFFICULTY_MULTIPLIERS[task.difficulty];
      earnedAmount = task.amount;

      if (grantsRaise) {
        newStreaksCompleted = task.streaksCompleted + 1;
        newTaskAmount = task.baseAmount * Math.pow(multiplier, newStreaksCompleted);
      }
    }

    const finalStreak = isWeeklyStreakComplete ? 0 : newStreak;

    // Optimistic UI update first
    const newWalletBalance = wallet + earnedAmount;
    setWallet(newWalletBalance);
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== taskId) return t;
        return {
          ...t,
          amount: newTaskAmount,
          perMinuteRate: newPerMinuteRate,
          currentStreak: finalStreak,
          streaksCompleted: newStreaksCompleted,
          completions: [
            ...t.completions,
            { date: dateStr, earnedAmount, wasStreakBonus: isWeeklyStreakComplete, raiseGranted: grantsRaise },
          ],
          subtasks: t.subtasks.map((s) => ({ ...s, isCompleted: false })),
        };
      })
    );

    // Fire all DB writes in parallel (background)
    Promise.all([
      supabase.from('task_completions').insert({
        task_id: taskId,
        device_id: deviceId,
        completed_date: dateStr,
        amount_earned: earnedAmount,
        streak_bonus: isWeeklyStreakComplete,
        raise_granted: grantsRaise,
      }),
      supabase.from('tasks').update({
        current_streak: finalStreak,
        amount: newTaskAmount,
        streaks_completed: newStreaksCompleted,
        per_minute_rate: newPerMinuteRate,
      }).eq('id', taskId),
      supabase.from('wallets').update({
        balance: newWalletBalance,
        updated_at: new Date().toISOString(),
      }).eq('device_id', deviceId),
      ...(task.subtasks && task.subtasks.length > 0
        ? [supabase.from('subtasks').update({ is_completed: false }).eq('task_id', taskId)]
        : []),
    ]).catch((err) => console.error('Error syncing task completion:', err));

    // Award XP: base + consistency bonus (or mastery bonus on cycle completion) — full amount to each tagged trait
    const baseXp = baseXpForCompletion(task.effortWeight, task.isHourly, task.perMinuteRate, minutesWorked || 0);
    for (const tr of task.traits) {
      applyXp(tr, taskId, dateStr, baseXp, 'completion');
      if (isWeeklyStreakComplete) {
        const xpMult = DIFFICULTY_MULTIPLIERS[task.difficulty] || 1;
        const masteryBonus = Math.round(baseXp * (xpMult - 1));
        if (masteryBonus > 0) {
          applyXp(tr, taskId, dateStr, masteryBonus, 'mastery_bonus');
        }
      } else if (baseStreak > 0) {
        const consistency = Math.round(baseXp * 0.03 * baseStreak);
        if (consistency > 0) {
          applyXp(tr, taskId, dateStr, consistency, 'streak_bonus');
        }
      }
    }
  };


  const undoComplete = async (taskId: string, date: Date) => {
    if (!deviceId) return;
    const dateStr = format(date, 'yyyy-MM-dd');
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    const completion = task.completions.find((c) => c.date === dateStr);
    if (!completion) return;

    // Take the raise back only if this completion actually got one. Closing a
    // cycle without clearing the day grants nothing, and dividing anyway made
    // every tick/undo on day 7 shrink the pay (200 -> 133 -> 89 -> 59).
    let revertedAmount = task.amount;
    let revertedPerMinuteRate = task.perMinuteRate;
    let revertedStreaksCompleted = task.streaksCompleted;
    if (completion.wasStreakBonus && completion.raiseGranted) {
      ({
        amount: revertedAmount,
        perMinuteRate: revertedPerMinuteRate,
        streaksCompleted: revertedStreaksCompleted,
      } = raiseStep(task, -1));
    }

    const remainingCompletions = task.completions.filter((c) => c.date !== dateStr);
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    const newStreak = computeCurrentStreak(
      { ...task, completions: remainingCompletions } as Task,
      remainingCompletions,
      todayStr,
      excludedDatesFor(task, remainingCompletions),
      pausesFor(task.id),
    );

    const newWalletBalance = wallet - completion.earnedAmount;

    // Optimistic update
    setWallet(newWalletBalance);
    setTasks((prev) =>
      prev.map((t) =>
        t.id !== taskId
          ? t
          : {
              ...t,
              amount: revertedAmount,
              perMinuteRate: revertedPerMinuteRate,
              currentStreak: newStreak,
              streaksCompleted: revertedStreaksCompleted,
              completions: remainingCompletions,
            },
      ),
    );

    // Also clear per-date subtask completion/missed state so the parent
    // reverts visibly to "not started" for subtask-based tasks.
    const hasSubs = task.subtasks && task.subtasks.length > 0;
    if (hasSubs) {
      const subIds = new Set(task.subtasks.map((s) => s.id));
      setSubtaskDoneSet((prev) => {
        const next = new Set(prev);
        for (const id of subIds) next.delete(`${id}|${dateStr}`);
        return next;
      });
      setSubtaskMissedSet((prev) => {
        const next = new Set(prev);
        for (const id of subIds) next.delete(`${id}|${dateStr}`);
        return next;
      });
    }

    Promise.all([
      supabase.from('task_completions').delete().eq('task_id', taskId).eq('completed_date', dateStr),
      supabase.from('tasks').update({
        current_streak: newStreak,
        amount: revertedAmount,
        streaks_completed: revertedStreaksCompleted,
        per_minute_rate: revertedPerMinuteRate,
      }).eq('id', taskId),
      supabase.from('wallets').update({
        balance: newWalletBalance,
        updated_at: new Date().toISOString(),
      }).eq('device_id', deviceId),
      ...(hasSubs
        ? [supabase.from('subtask_completions').delete().eq('task_id', taskId).eq('completed_date', dateStr)]
        : []),
    ]).catch((err) => console.error('Error undoing task completion:', err));

    reverseXpForTaskDate(taskId, dateStr);
  };


  const withdrawFromWallet = async (amount: number) => {
    if (!deviceId) return false;
    if (!Number.isFinite(amount) || amount <= 0) return false;
    // Failures can drive the wallet negative on purpose, but a withdrawal is
    // taking real money out — it can never exceed what's actually there.
    if (amount > wallet) return false;

    const newBalance = wallet - amount;
    const { error } = await supabase
      .from('wallets')
      .update({ balance: newBalance, updated_at: new Date().toISOString() })
      .eq('device_id', deviceId);

    if (error) {
      console.error('Error withdrawing:', error);
      return false;
    }

    setWallet(newBalance);
    return true;
  };

  const deleteTask = async (taskId: string) => {
    if (!deviceId) return;
    const { error } = await supabase
      .from('tasks')
      .delete()
      .eq('id', taskId)
      .eq('device_id', deviceId);

    if (error) {
      console.error('Error deleting task:', error);
      return;
    }

    setTasks((prev) => prev.filter((t) => t.id !== taskId));
  };

  const cancelTask = async (taskId: string, date: Date) => {
    if (!deviceId) return;
    
    const dateStr = format(date, 'yyyy-MM-dd');
    const task = tasks.find((t) => t.id === taskId);

    if (!task || task.completions.some((c) => c.date === dateStr)) return;

    // Calculate penalty amount
    let penaltyAmount: number;
    if (task.isHourly) {
      // For hourly tasks: 200 * perMinuteRate
      penaltyAmount = 200 * task.perMinuteRate;
    } else {
      // For normal tasks: current pay amount
      penaltyAmount = task.amount;
    }

    // Deduct from wallet (can go negative - borrowed money)
    const newWalletBalance = wallet - penaltyAmount;

    // Skipping always breaks the streak
    const shouldResetStreak = task.currentStreak !== 0;

    // Negative streak: does this fail close a run of straight misses? The fail
    // itself is charged at today's pay; the cut applies from the next day on,
    // just as a raise does on day 7.
    const downfall = closesDownfall(task, dateStr, [
      ...task.completions,
      { date: dateStr, earnedAmount: 0, wasStreakBonus: false },
    ]);
    const after = downfall ? raiseStep(task, -1) : null;

    // Optimistic UI update first
    setWallet(newWalletBalance);
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== taskId) return t;
        return {
          ...t,
          ...(after ?? {}),
          currentStreak: shouldResetStreak ? 0 : t.currentStreak,
          completions: [
            ...t.completions,
            { date: dateStr, earnedAmount: 0, wasStreakBonus: false, penaltyAmount, downfallApplied: downfall },
          ],
        };
      })
    );

    // Fire all DB writes in parallel (background)
    Promise.all([
      supabase.from('task_completions').insert({
        task_id: taskId,
        device_id: deviceId,
        completed_date: dateStr,
        amount_earned: 0,
        streak_bonus: false,
        penalty_amount: penaltyAmount,
        downfall_applied: downfall,
      }),
      supabase.from('wallets').update({
        balance: newWalletBalance,
        updated_at: new Date().toISOString(),
      }).eq('device_id', deviceId),
      ...(shouldResetStreak || after
        ? [supabase.from('tasks').update({
            ...(shouldResetStreak ? { current_streak: 0 } : {}),
            ...(after ? payColumns(after) : {}),
          }).eq('id', taskId)]
        : []),
    ]).catch((err) => console.error('Error syncing task cancel:', err));

    // XP penalty: -60% base XP for the difficulty
    const baseXp = baseXpForEffort(task.effortWeight);
    const penalty = Math.round(baseXp * 0.6);
    for (const tr of task.traits) applyXp(tr, taskId, dateStr, -penalty, 'failure_penalty');
    if (downfall) applyDownfallXp(task, dateStr);
  };


  const undoSkip = async (taskId: string, date: Date) => {
    if (!deviceId) return;

    const dateStr = format(date, 'yyyy-MM-dd');
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;

    // Check if this task was actually skipped on this date
    const skippedCompletion = task.completions.find((c) => c.date === dateStr && c.earnedAmount === 0);
    if (!skippedCompletion) return;

    // Refund exactly what was charged. Recomputing from the task's amount
    // TODAY would over-refund whenever a streak raise landed in between --
    // amounts compound, so that gap can be as large as the difficulty
    // multiplier. Rows written before penalty_amount existed have no record,
    // so those fall back to the old behaviour rather than guessing.
    const penaltyAmount = skippedCompletion.penaltyAmount ?? (
      task.isHourly ? 200 * task.perMinuteRate : task.amount
    );

    const newWalletBalance = wallet + penaltyAmount;
    reverseFailureXp(taskId, dateStr);

    // Recompute the streak from full history (minus the undone skip), using
    // the same cycle-aware logic as the on-load repair pass.
    const completionsWithoutSkip = task.completions.filter(
      (c) => !(c.date === dateStr && c.earnedAmount === 0)
    );
    const restoredStreak = computeCurrentStreak(
      task,
      completionsWithoutSkip,
      format(new Date(), 'yyyy-MM-dd'),
      excludedDatesFor(task, completionsWithoutSkip),
      pausesFor(task.id),
    );

    // Hand back the pay a downfall took, if this fail triggered one.
    const restored = skippedCompletion.downfallApplied ? raiseStep(task, 1) : null;

    // Optimistic UI update
    setWallet(newWalletBalance);
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== taskId) return t;
        return {
          ...t,
          ...(restored ?? {}),
          currentStreak: restoredStreak,
          completions: completionsWithoutSkip,
        };
      })
    );

    // DB: delete the skip record, refund wallet, and restore streak
    Promise.all([
      supabase.from('task_completions')
        .delete()
        .eq('task_id', taskId)
        .eq('device_id', deviceId)
        .eq('completed_date', dateStr)
        .eq('amount_earned', 0),
      supabase.from('wallets').update({
        balance: newWalletBalance,
        updated_at: new Date().toISOString(),
      }).eq('device_id', deviceId),
      supabase.from('tasks').update({
        current_streak: restoredStreak,
        ...(restored ? payColumns(restored) : {}),
      }).eq('id', taskId),
    ]).catch((err) => console.error('Error undoing skip:', err));

    reverseXpForTaskDate(taskId, dateStr);
  };


  const updateTask = async (
    taskId: string,
    updates: Partial<Pick<Task,
      'name' | 'frequencyType' | 'frequencyValue' | 'baseAmount' | 'difficulty' | 'effortWeight' |
      'scheduledTime' | 'traits' | 'isHourly' | 'perMinuteRate'
    >> & {
      /** `id` present = an existing subtask to keep (and rename/retime if
       *  changed); absent = a new one to insert. Any existing subtask whose id
       *  is not present here is deleted. Omit the field entirely to leave
       *  subtasks untouched -- only an explicit array (including []) syncs them. */
      subtasks?: { id?: string; name: string; scheduledTime: string }[];
    }
  ) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;

    // An hourly task carries no fixed amount and its difficulty/effort are
    // fixed rather than user-set -- its raise is a flat +₹0.50/min, not a
    // difficulty-scaled multiplier -- so none of the fixed-task compounding
    // below applies to it. This mirrors the rules CreateTaskDialog already
    // enforces at creation time.
    const newIsHourly = updates.isHourly ?? task.isHourly;
    const newDifficulty = newIsHourly ? 1 : (updates.difficulty ?? task.difficulty);
    const newEffortWeight = newIsHourly ? 3 : (updates.effortWeight ?? task.effortWeight);

    let newBaseAmount = task.baseAmount;
    let newAmount = task.amount;
    let newPerMinuteRate = task.perMinuteRate;
    if (newIsHourly) {
      newBaseAmount = 0;
      newAmount = 0;
      newPerMinuteRate = updates.perMinuteRate ?? task.perMinuteRate;
    } else {
      newBaseAmount = updates.baseAmount ?? task.baseAmount;
      const multiplier = DIFFICULTY_MULTIPLIERS[newDifficulty];
      newAmount = task.streaksCompleted !== 0
        ? newBaseAmount * Math.pow(multiplier, task.streaksCompleted)
        : newBaseAmount;
      newPerMinuteRate = 0;
    }

    const newTraits = (updates.traits && updates.traits.length > 0 ? updates.traits : task.traits) as TraitId[];
    const { error } = await supabase
      .from('tasks')
      .update({
        name: updates.name ?? task.name,
        frequency_type: updates.frequencyType ?? task.frequencyType,
        frequency_value: (updates.frequencyValue ?? task.frequencyValue) as any,
        base_amount: newBaseAmount,
        amount: newAmount,
        difficulty: newDifficulty,
        effort_weight: newEffortWeight,
        is_hourly: newIsHourly,
        per_minute_rate: newPerMinuteRate,
        scheduled_time: updates.scheduledTime !== undefined ? updates.scheduledTime : (task.scheduledTime || null),
        traits: newTraits as any,
        trait: newTraits[0] || 'discipline',
      } as any)
      .eq('id', taskId);

    if (error) {
      console.error('Error updating task:', error);
      return;
    }

    // Sync subtasks against the desired list: delete anything dropped,
    // rename/retime anything kept, insert anything new. Only runs when the
    // caller actually passed a list -- an omitted field leaves subtasks alone
    // entirely, so nothing else that calls updateTask can accidentally wipe
    // them.
    let newSubtasks = task.subtasks;
    if (updates.subtasks) {
      const desired = updates.subtasks;
      const existingById = new Map(task.subtasks.map((s) => [s.id, s] as const));
      const keptIds = new Set(desired.filter((d) => d.id).map((d) => d.id!));
      const toDelete = task.subtasks.filter((s) => !keptIds.has(s.id));
      const toUpdate = desired.filter((d) => d.id && existingById.has(d.id));
      const toInsert = desired.filter((d) => !d.id);

      const jobs: PromiseLike<unknown>[] = [];
      if (toDelete.length > 0) {
        jobs.push(supabase.from('subtasks').delete().in('id', toDelete.map((s) => s.id)));
      }
      for (const d of toUpdate) {
        jobs.push(
          supabase.from('subtasks')
            .update({ name: d.name, scheduled_time: d.scheduledTime || null })
            .eq('id', d.id!),
        );
      }

      let insertedRows: { id: string }[] = [];
      if (toInsert.length > 0 && deviceId) {
        const { data } = await supabase
          .from('subtasks')
          .insert(
            toInsert.map((d) => ({
              task_id: taskId,
              device_id: deviceId,
              name: d.name,
              is_completed: false,
              scheduled_time: d.scheduledTime || null,
            })) as any,
          )
          .select();
        insertedRows = (data ?? []) as { id: string }[];
      }
      await Promise.all(jobs).catch((e) => console.error('Error syncing subtasks:', e));

      let insertCursor = 0;
      newSubtasks = desired.map((d) => {
        if (d.id) {
          const existing = existingById.get(d.id)!;
          return { ...existing, name: d.name, scheduledTime: d.scheduledTime };
        }
        const row = insertedRows[insertCursor++];
        return {
          id: row?.id ?? `local-${Date.now()}-${insertCursor}`,
          taskId,
          name: d.name,
          isCompleted: false,
          scheduledTime: d.scheduledTime,
        };
      });
    }

    setTasks((prev) =>
      prev.map((t) =>
        t.id === taskId
          ? {
              ...t,
              name: updates.name ?? t.name,
              frequencyType: updates.frequencyType ?? t.frequencyType,
              frequencyValue: updates.frequencyValue ?? t.frequencyValue,
              baseAmount: newBaseAmount,
              amount: newAmount,
              difficulty: newDifficulty,
              effortWeight: newEffortWeight,
              isHourly: newIsHourly,
              perMinuteRate: newPerMinuteRate,
              scheduledTime: updates.scheduledTime !== undefined ? updates.scheduledTime : t.scheduledTime,
              traits: newTraits,
              subtasks: newSubtasks,
            }
          : t
      )
    );
  };


  /**
   * Is this task on the schedule for `date`, ignoring completion state?
   * For flexible ("at least N per period") tasks this means the period quota
   * has not been met yet.
   */
  const isScheduledOn = (task: Task, date: Date, dateStr: string): boolean => {
    // Paused days (a vacation, or this task paused) show nothing and demand nothing.
    if (isPausedOn(pausesFor(task.id), dateStr)) return false;
    // A flexible task that has already met its quota for the period drops off
    // the list for the rest of that period rather than nagging every day.
    if (task.frequencyType === 'at-least-weekly' || task.frequencyType === 'at-least-monthly') {
      const { quota, excludedDays } = getAtLeastConfig(task.frequencyValue);
      // An excluded day was never expected at all -- it shouldn't show up
      // asking to be done just because the quota isn't met yet.
      if (excludedDays.includes(date.getDay())) return false;
      const unit = periodUnitFor(task)!;
      return successesInPeriod(task, dateStr, unit) < quota;
    }
    return isTaskDueOn(task, date);
  };

  const getTasksForDate = (date: Date): Task[] => {
    const dateStr = format(date, 'yyyy-MM-dd');

    return tasks.filter((task) => {
      if (task.startDate > dateStr) return false;

      const completion = task.completions.find((c) => c.date === dateStr);
      // Completed for money — nothing left to do today.
      if (completion && completion.earnedAmount > 0) return false;
      // Failed/skipped — keep it visible so the user can undo it.
      if (completion) return true;

      return isScheduledOn(task, date, dateStr);
    });
  };

  const getAllTasksForDate = (date: Date): Task[] => {
    const dateStr = format(date, 'yyyy-MM-dd');

    return tasks.filter((task) => {
      if (task.startDate > dateStr) return false;
      // Unlike getTasksForDate, anything with a record for the day stays on
      // screen — the timeline shows completed rows too.
      if (task.completions.some((c) => c.date === dateStr)) return true;

      return isScheduledOn(task, date, dateStr);
    });
  };

  const isTaskSkippedOnDate = (taskId: string, date: Date): boolean => {
    const dateStr = format(date, 'yyyy-MM-dd');
    const task = tasks.find((t) => t.id === taskId);
    return task?.completions.some((c) => c.date === dateStr && c.earnedAmount === 0) || false;
  };

  const isTaskCompletedOnDate = (taskId: string, date: Date): boolean => {
    const dateStr = format(date, 'yyyy-MM-dd');
    const task = tasks.find((t) => t.id === taskId);
    // Only return true for genuinely completed tasks (earnedAmount > 0), not skipped ones
    return task?.completions.some((c) => c.date === dateStr && c.earnedAmount > 0) || false;
  };

  const toggleSubtask = async (subtaskId: string) => {
    // Find the subtask and its parent task
    let parentTask: Task | undefined;
    let subtask: Subtask | undefined;
    
    for (const task of tasks) {
      const found = task.subtasks.find((s) => s.id === subtaskId);
      if (found) {
        parentTask = task;
        subtask = found;
        break;
      }
    }

    if (!subtask || !parentTask) return;

    const newCompletedState = !subtask.isCompleted;

    const { error } = await supabase
      .from('subtasks')
      .update({ is_completed: newCompletedState })
      .eq('id', subtaskId);

    if (error) {
      console.error('Error toggling subtask:', error);
      return;
    }

    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== parentTask!.id) return t;
        return {
          ...t,
          subtasks: t.subtasks.map((s) =>
            s.id === subtaskId ? { ...s, isCompleted: newCompletedState } : s
          ),
        };
      })
    );
  };

  // ---------- Per-date subtask helpers ----------
  const subKey = (subtaskId: string, date: Date) => `${subtaskId}|${format(date, 'yyyy-MM-dd')}`;

  const isSubtaskCompletedOnDate = (subtaskId: string, date: Date): boolean => {
    return subtaskDoneSet.has(subKey(subtaskId, date));
  };

  const isSubtaskMissed = (subtaskId: string, date: Date): boolean => {
    return subtaskMissedSet.has(subKey(subtaskId, date));
  };

  const markSubtaskMissed = (subtaskId: string, date: Date) => {
    if (!deviceId) return;
    const k = subKey(subtaskId, date);
    const dateStr = format(date, 'yyyy-MM-dd');

    // Find parent task + subtask
    const parentTask = tasks.find((t) => t.subtasks.some((s) => s.id === subtaskId));
    if (!parentTask) return;
    const total = parentTask.subtasks.length;

    // Compute per-subtask share to deduct (skip for hourly tasks)
    const share = parentTask.isHourly ? 0 : parentTask.amount / total;

    // Also unmark it as done if it happened to be flagged done
    const doneNext = new Set(subtaskDoneSet);
    if (doneNext.has(k)) {
      doneNext.delete(k);
      setSubtaskDoneSet(doneNext);
      supabase.from('subtask_completions')
        .delete()
        .eq('subtask_id', subtaskId)
        .eq('completed_date', dateStr)
        .then(({ error }) => { if (error) console.error('clear subtask on miss:', error); });
    }
    const next = new Set(subtaskMissedSet);
    next.add(k);
    setSubtaskMissedSet(next);
    if (deviceId) {
      supabase
        .from('subtask_missed')
        .upsert(
          { device_id: deviceId, task_id: parentTask.id, subtask_id: subtaskId, missed_date: dateStr },
          { onConflict: 'subtask_id,missed_date' },
        )
        .then(({ error }) => { if (error) console.error('markSubtaskMissed:', error); });
    }

    // Deduct this subtask's share from wallet
    const newWallet = wallet - share;

    // If ALL subtasks are now missed → treat as full-task failure:
    // record a zero-earning completion + reset streak. Wallet already
    // reflects the full task amount (sum of shares), so no extra penalty.
    const missedCountAfter = parentTask.subtasks.filter((s) =>
      next.has(subKey(s.id, date))
    ).length;
    const alreadyHasCompletion = parentTask.completions.some((c) => c.date === dateStr);
    const triggerFailure = missedCountAfter === total && !alreadyHasCompletion;
    const downfall = triggerFailure && closesDownfall(parentTask, dateStr, [
      ...parentTask.completions,
      { date: dateStr, earnedAmount: 0, wasStreakBonus: false },
    ]);
    const after = downfall ? raiseStep(parentTask, -1) : null;

    setWallet(newWallet);
    if (triggerFailure) {
      setTasks((prev) =>
        prev.map((t) =>
          t.id === parentTask.id
            ? {
                ...t,
                ...(after ?? {}),
                currentStreak: 0,
                completions: [
                  ...t.completions,
                  { date: dateStr, earnedAmount: 0, wasStreakBonus: false, downfallApplied: downfall },
                ],
              }
            : t
        )
      );
    }

    // Background sync
    const jobs: any[] = [
      supabase.from('wallets').update({
        balance: newWallet,
        updated_at: new Date().toISOString(),
      }).eq('device_id', deviceId),
    ];
    if (triggerFailure) {
      jobs.push(
        supabase.from('task_completions').insert({
          task_id: parentTask.id,
          device_id: deviceId,
          completed_date: dateStr,
          amount_earned: 0,
          streak_bonus: false,
          downfall_applied: downfall,
        }),
        supabase.from('tasks').update({
          current_streak: 0,
          ...(after ? payColumns(after) : {}),
        }).eq('id', parentTask.id),
      );
    }
    Promise.all(jobs).catch((err) => console.error('markSubtaskMissed sync:', err));

    if (triggerFailure) {
      const baseXp = baseXpForEffort(parentTask.effortWeight);
      const penalty = Math.round(baseXp * 0.6);
      for (const tr of parentTask.traits) applyXp(tr, parentTask.id, dateStr, -penalty, 'failure_penalty');
      if (downfall) applyDownfallXp(parentTask, dateStr);
    }
  };


  const undoMissSubtask = (subtaskId: string, date: Date) => {
    if (!deviceId) return;
    const k = subKey(subtaskId, date);
    if (!subtaskMissedSet.has(k)) return;
    const dateStr = format(date, 'yyyy-MM-dd');

    const parentTask = tasks.find((t) => t.subtasks.some((s) => s.id === subtaskId));
    if (!parentTask) return;
    const total = parentTask.subtasks.length;
    const share = parentTask.isHourly ? 0 : parentTask.amount / total;

    const wasAllMissed = parentTask.subtasks.every((s) => subtaskMissedSet.has(subKey(s.id, date)));

    const next = new Set(subtaskMissedSet);
    next.delete(k);
    setSubtaskMissedSet(next);
    supabase
      .from('subtask_missed')
      .delete()
      .eq('subtask_id', subtaskId)
      .eq('missed_date', dateStr)
      .then(({ error }) => { if (error) console.error('undoSubtaskMissed:', error); });

    // Refund the share
    const newWallet = wallet + share;
    setWallet(newWallet);

    // If undoing the last-missed that had triggered a full failure,
    // remove that zero-earning completion + recompute streak.
    let removedFailureCompletion = false;
    let restoredPay: ReturnType<typeof raiseStep> | null = null;
    if (wasAllMissed) {
      const failure = parentTask.completions.find((c) => c.date === dateStr && c.earnedAmount === 0);
      if (failure) {
        removedFailureCompletion = true;
        // The all-subtasks-missed path applies a failure_penalty to every
        // trait; undoing it has to hand that XP back too, or the traits stay
        // down while the wallet is made whole.
        reverseFailureXp(parentTask.id, dateStr);
        const remaining = parentTask.completions.filter((c) => !(c.date === dateStr && c.earnedAmount === 0));
        const restoredStreak = computeCurrentStreak(
          parentTask,
          remaining,
          format(new Date(), 'yyyy-MM-dd'),
          excludedDatesFor(parentTask, remaining),
          pausesFor(parentTask.id),
        );
        restoredPay = failure.downfallApplied ? raiseStep(parentTask, 1) : null;
        const pay = restoredPay;
        setTasks((prev) =>
          prev.map((t) =>
            t.id === parentTask.id
              ? { ...t, ...(pay ?? {}), completions: remaining, currentStreak: restoredStreak }
              : t
          )
        );
      }
    }

    const jobs: any[] = [
      supabase.from('wallets').update({
        balance: newWallet,
        updated_at: new Date().toISOString(),
      }).eq('device_id', deviceId),
    ];
    if (removedFailureCompletion) {
      jobs.push(
        supabase.from('task_completions').delete()
          .eq('task_id', parentTask.id)
          .eq('device_id', deviceId)
          .eq('completed_date', dateStr)
          .eq('amount_earned', 0),
      );
      if (restoredPay) {
        jobs.push(supabase.from('tasks').update(payColumns(restoredPay)).eq('id', parentTask.id));
      }
    }
    Promise.all(jobs).catch((err) => console.error('undoMissSubtask sync:', err));

    // If undoing the miss removed a full-task failure record, also reverse
    // any failure XP that was applied for that parent task on this date.
    if (removedFailureCompletion) {
      reverseXpForTaskDate(parentTask.id, dateStr);
    }
  };


  const getSubtaskProgress = (taskId: string, date: Date) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task || !task.subtasks || task.subtasks.length === 0) return { done: 0, total: 0, missed: 0 };
    const total = task.subtasks.length;
    const done = task.subtasks.filter((s) => subtaskDoneSet.has(subKey(s.id, date))).length;
    const missed = task.subtasks.filter((s) => subtaskMissedSet.has(subKey(s.id, date))).length;
    return { done, total, missed };
  };

  const toggleSubtaskOnDate = async (
    subtaskId: string,
    date: Date,
    onTaskComplete?: (amount: number, element?: HTMLElement) => void,
    element?: HTMLElement,
  ) => {
    if (!deviceId) return;
    const dateStr = format(date, 'yyyy-MM-dd');
    const key = `${subtaskId}|${dateStr}`;

    let parentTask: Task | undefined;
    for (const t of tasks) {
      if (t.subtasks.find((s) => s.id === subtaskId)) { parentTask = t; break; }
    }
    if (!parentTask) return;

    // Don't allow toggling if parent already completed/skipped for that date
    const parentCompletion = parentTask.completions.find((c) => c.date === dateStr);
    if (parentCompletion) return;

    // Don't allow toggling if this subtask has been marked missed for the date
    if (subtaskMissedSet.has(key)) return;

    const currentlyDone = subtaskDoneSet.has(key);
    const next = new Set(subtaskDoneSet);
    if (currentlyDone) {
      next.delete(key);
    } else {
      next.add(key);
    }
    setSubtaskDoneSet(next);

    if (currentlyDone) {
      supabase.from('subtask_completions')
        .delete()
        .eq('subtask_id', subtaskId)
        .eq('completed_date', dateStr)
        .then(({ error }) => { if (error) console.error('undo subtask:', error); });
    } else {
      supabase.from('subtask_completions').insert({
        subtask_id: subtaskId,
        task_id: parentTask.id,
        device_id: deviceId,
        completed_date: dateStr,
      }).then(({ error }) => { if (error) console.error('mark subtask:', error); });
    }

    // Auto-complete parent task only if ALL subtasks are done AND none missed
    if (!currentlyDone) {
      const anyMissed = parentTask.subtasks.some((s) => subtaskMissedSet.has(`${s.id}|${dateStr}`));
      const allDone = parentTask.subtasks.every((s) => next.has(`${s.id}|${dateStr}`));
      if (allDone && !anyMissed && !parentTask.completions.some((c) => c.date === dateStr)) {
        const earned = parentTask.isHourly ? 0 : parentTask.amount;
        await completeTask(parentTask.id, date);
        if (onTaskComplete && earned > 0) onTaskComplete(earned, element);
      }
    }
  };

  const toggleParentSubtasks = async (
    taskId: string,
    date: Date,
    onTaskComplete?: (amount: number, element?: HTMLElement) => void,
    element?: HTMLElement,
  ) => {
    if (!deviceId) return;
    const task = tasks.find((t) => t.id === taskId);
    if (!task || task.subtasks.length === 0) return;
    const dateStr = format(date, 'yyyy-MM-dd');

    // If parent already completed/skipped, do nothing
    if (task.completions.some((c) => c.date === dateStr)) return;

    const anyMissed = task.subtasks.some((s) => subtaskMissedSet.has(`${s.id}|${dateStr}`));
    const { done, total } = getSubtaskProgress(taskId, date);
    const markAll = done < total; // if not all done → mark all; if all done → clear all

    const next = new Set(subtaskDoneSet);
    if (markAll) {
      // Skip missed subtasks — they can't be marked done
      task.subtasks.forEach((s) => {
        if (!subtaskMissedSet.has(`${s.id}|${dateStr}`)) next.add(`${s.id}|${dateStr}`);
      });
    } else {
      task.subtasks.forEach((s) => next.delete(`${s.id}|${dateStr}`));
    }
    setSubtaskDoneSet(next);

    if (markAll) {
      const rows = task.subtasks
        .filter((s) => !subtaskDoneSet.has(`${s.id}|${dateStr}`) && !subtaskMissedSet.has(`${s.id}|${dateStr}`))
        .map((s) => ({
          subtask_id: s.id,
          task_id: taskId,
          device_id: deviceId,
          completed_date: dateStr,
        }));
      if (rows.length > 0) {
        supabase.from('subtask_completions').insert(rows)
          .then(({ error }) => { if (error) console.error('mark all subtasks:', error); });
      }
      // Only auto-complete the parent if no subtask is missed for this date
      if (!anyMissed) {
        const earned = task.isHourly ? 0 : task.amount;
        await completeTask(taskId, date);
        if (onTaskComplete && earned > 0) onTaskComplete(earned, element);
      }
    } else {
      supabase.from('subtask_completions')
        .delete()
        .eq('task_id', taskId)
        .eq('completed_date', dateStr)
        .then(({ error }) => { if (error) console.error('clear subtasks:', error); });
    }
  };

  return (
    <TaskContext.Provider
      value={{
        tasks,
        wallet,
        loading,
        dayOffSet,
        pauseRanges,
        addPause,
        removePause,
        isPausedDate,
        taskPauses,
        pausesFor,
        pauseTask,
        resumeTask,
        traitXp,
        xpEvents,

        addTask,
        updateTask,
        completeTask,
        cancelTask,
        undoComplete,
        undoSkip,
        deleteTask,
        getTasksForDate,
        getAllTasksForDate,
        isTaskCompletedOnDate,
        isTaskSkippedOnDate,
        withdrawFromWallet,
        toggleSubtask,
        isSubtaskCompletedOnDate,
        isSubtaskMissed,
        markSubtaskMissed,
        undoMissSubtask,
        toggleSubtaskOnDate,
        getSubtaskProgress,
        toggleParentSubtasks,
        skipDay,
        undoSkipDay,
        isDayOff,
        getMissStreak,
      }}
    >
      {children}
    </TaskContext.Provider>
  );
}

export function useTasks() {
  const context = useContext(TaskContext);
  if (!context) {
    throw new Error('useTasks must be used within a TaskProvider');
  }
  return context;
}
