import { addDays, type Day, weekday, weekStart } from './dates.ts'
import type { AppState, ConsistencyGoal, ExerciseGoal, Goal, Plan, Program, Unit, VolumeGoal, Work } from './types.ts'

/** Smallest amount worth asking for or changing, per unit. */
export const STEP: Record<Unit, number> = { reps: 1, km: 0.1, min: 1 }

const EPS = 1e-6
const MAX_GAP_DAYS = 60
const FORECAST_DAYS = 365 * 5

export function roundTo(value: number, unit: Unit): number {
  const inv = Math.round(1 / STEP[unit])
  return Math.max(STEP[unit], Math.round(value * inv + EPS) / inv)
}

/** Tidy float noise from adding amounts such as 0.1 + 0.2. */
export const tidy = (n: number) => Math.round(n * 100) / 100

/** The most a target may climb from one active day to the next. */
function climb(level: number, unit: Unit, push: boolean): number {
  return Math.max(level * 0.02, STEP[unit] / 4) * (push ? 2 : 1)
}

function ease(level: number, from: number, unit: Unit): number {
  const floor = Math.max(STEP[unit], from / 2)
  return Math.max(Math.min(level, floor), level - Math.max(level * 0.07, STEP[unit]))
}

export function doneOn(state: AppState, day: Day, exerciseId: string): number {
  let sum = 0
  for (const l of state.logs) if (l.day === day && l.exerciseId === exerciseId) sum += l.amount
  return tidy(sum)
}

/** Total logged from `from` up to but not including `before`. */
export function totalBetween(state: AppState, exerciseId: string, from: Day, before: Day): number {
  let sum = 0
  for (const l of state.logs) {
    if (l.exerciseId === exerciseId && l.day >= from && l.day < before) sum += l.amount
  }
  return tidy(sum)
}

export function bestDay(state: AppState, exerciseId: string, from: Day): number {
  const byDay = new Map<Day, number>()
  for (const l of state.logs) {
    if (l.exerciseId === exerciseId && l.day >= from) byDay.set(l.day, (byDay.get(l.day) ?? 0) + l.amount)
  }
  return tidy(Math.max(0, ...byDay.values()))
}

const unitOf = (state: AppState, id: string): Unit => state.exercises.find((e) => e.id === id)?.unit ?? 'reps'

const isActive = (state: AppState, day: Day) => state.activeDays[weekday(day)]

/** Active days from `from` to `to`, both included; never less than 1. */
export function activeDaysLeft(state: AppState, from: Day, to: Day): number {
  let n = 0
  for (let d = from; d <= to; d = addDays(d, 1)) if (isActive(state, d)) n++
  return Math.max(1, n)
}

export function goalExercises(goal: Goal): Record<string, number> {
  return goal.type === 'exercise' || goal.type === 'volume' ? { [goal.exerciseId]: goal.from } : goal.exercises
}

export const trackKey = (goal: Goal, exerciseId: string) => `${goal.id}:${exerciseId}`

function lastTrack(state: AppState, key: string, before: Day): { day: Day; level: number } | null {
  let found: Day | null = null
  for (const d of Object.keys(state.plans)) {
    if (d < before && key in state.plans[d].tracks && (!found || d > found)) found = d
  }
  return found === null ? null : { day: found, level: state.plans[found].tracks[key] }
}

/** A week counts a day once any one of the goal's exercises met its minimum. */
export function consistencyDays(state: AppState, goal: Goal, monday: Day, before: Day): number {
  let n = 0
  for (let d = monday; d < before && d < addDays(monday, 7); d = addDays(d, 1)) {
    const plan = state.plans[d]
    const met = (id: string, level: number | undefined) => {
      const done = doneOn(state, d, id)
      const asked = level === undefined ? 0 : Math.min(roundTo(level, unitOf(state, id)), plan?.targets[id] ?? Infinity)
      return done > 0 && done >= asked - EPS
    }
    // With a training plan from a PDF, its exercises count. The goal's own ones still do, from its first target up.
    const training = plan?.training
    const won =
      Object.entries(goalExercises(goal)).some(([id, start]) => met(id, plan?.tracks[trackKey(goal, id)] ?? (training && start / 2))) ||
      Object.entries(training?.levels ?? {}).some(([id, level]) => met(id, level))
    if (won) n++
  }
  return n
}

const activeCount = (state: AppState) => state.activeDays.filter(Boolean).length

/** Whether a habit goal asks for more days a week than are active, so it can never be reached. */
export function needsMoreDays(state: AppState, goal: Goal): goal is ConsistencyGoal {
  const count = activeCount(state)
  return goal.type === 'consistency' && count > 0 && goal.daysPerWeek > count
}

/** Lower one habit goal to the number of active days. */
export function lowerToActiveDays(state: AppState, goalId: string, today: Day): AppState {
  const goals = state.goals.map((g) => (g.id === goalId && needsMoreDays(state, g) ? { ...g, daysPerWeek: activeCount(state) } : g))
  return replan({ ...state, goals }, today)
}

/** This goal's level for one exercise on `day`, or null when it asks for nothing. */
function nextLevel(state: AppState, goal: Goal, exerciseId: string, unit: Unit, day: Day): number | null {
  const start = goalExercises(goal)[exerciseId]
  const from = goal.type === 'consistency' ? start / 2 : start
  const prev = lastTrack(state, trackKey(goal, exerciseId), day)
  const push = (goal.type === 'exercise' || goal.type === 'volume') && goal.push

  let level = from
  let up = false
  let bonus = 0
  if (prev) {
    const asked = roundTo(prev.level, unit)
    const done = doneOn(state, prev.day, exerciseId)
    if (done >= asked - EPS) {
      level = prev.level
      up = true
      if (done >= asked * 1.2 - EPS) bonus = climb(level, unit, push)
    } else if (goal.type === 'consistency' || done >= asked / 2) {
      level = prev.level
    } else {
      level = ease(prev.level, from, unit)
    }
  }
  const step = climb(level, unit, push)

  switch (goal.type) {
    case 'exercise': {
      if (up) level += Math.min(step, Math.max(0, goal.target - level) / activeDaysLeft(state, day, goal.by)) + bonus
      return Math.min(level, goal.target)
    }
    case 'volume': {
      const left = goal.target - totalBetween(state, exerciseId, goal.start, day)
      if (left <= EPS) return null
      return Math.min(left / activeDaysLeft(state, day, goal.by), up ? level + step + bonus : level)
    }
    case 'consistency': {
      const monday = weekStart(day)
      if (consistencyDays(state, goal, monday, day) >= goal.daysPerWeek) return null
      // An unused day is optional. Judge the whole week once, at the first target of the next one.
      if (prev && prev.day < monday && consistencyDays(state, goal, weekStart(prev.day), monday) < goal.daysPerWeek) {
        return ease(prev.level, from, unit)
      }
      return up ? Math.min(Math.max(from, level), level + step) : level
    }
    case 'body':
      return up ? Math.min(Math.max(from * 2, level), level + step / 2) : level
  }
}

/** All sets together, at the low and at the high end of what the PDF asks for. */
export function workRange(work: Work[]): { low: number; high: number } {
  const sum = (end: 'low' | 'high') => work.reduce((s, w) => s + w.sets * w[end], 0)
  return { low: sum('low'), high: sum('high') }
}

/** Rounding must not ask for more than the PDF does, unless the owner pushes harder. */
function trainingTarget(level: number, work: Work[], unit: Unit, push: boolean): number {
  return push ? roundTo(level, unit) : Math.min(roundTo(level, unit), Math.max(0.01, tidy(workRange(work).high)))
}

/** The exercises of a training day that are asked for. */
function trainingItems(state: AppState, program: Program, index: number) {
  return program.days[index].items.filter((i) => !program.off.includes(i.exerciseId) && state.exercises.some((e) => e.id === i.exerciseId && !e.removed))
}

/** The training day for `day`. One that was not touched comes again, so nothing is skipped and nothing piles up. */
export function trainingIndex(state: AppState, day: Day): number | null {
  const { program } = state
  if (!program) return null
  let index = program.from.index
  let last: Day = ''
  for (const d of Object.keys(state.plans)) {
    if (d >= program.from.day && d < day && d > last && state.plans[d].training?.program === program.id) last = d
  }
  if (last) {
    const { index: was, levels } = state.plans[last].training!
    index = was + (Object.keys(levels).some((id) => totalBetween(state, id, last, day) > 0) ? 1 : 0)
  }
  for (let i = 0; i < program.days.length; i++) {
    const next = (index + i) % program.days.length
    if (trainingItems(state, program, next).length) return next
  }
  return null
}

/** This exercise's level on a training day: from the low end of the PDF's range up to its high end. */
function trainingLevel(state: AppState, program: Program, exerciseId: string, work: Work[], day: Day): number {
  const unit = unitOf(state, exerciseId)
  const { low, high } = workRange(work)
  const asked = Object.keys(state.plans)
    .filter((d) => d < day && state.plans[d].training?.program === program.id && exerciseId in state.plans[d].training!.levels)
    .sort()
    .map((d) => {
      const { index, levels } = state.plans[d].training!
      return { day: d, level: levels[exerciseId], work: program.days[index]?.items.find((i) => i.exerciseId === exerciseId)?.work ?? work }
    })
  const after = (i: number) => {
    const { day: d, level, work: then } = asked[i]
    const want = trainingTarget(level, then, unit, program.push)
    // What was done late, on a rest day, still counts.
    const done = totalBetween(state, exerciseId, d, asked[i + 1]?.day ?? day)
    const step = Math.max(level * 0.02, STEP[unit])
    if (done >= want * 1.2 - EPS) return level + 2 * step
    if (done >= want - EPS) return level + step
    return done >= want / 2 ? level : ease(level, workRange(then).low, unit)
  }
  if (!asked.length) return low
  const same = asked.findLastIndex((a) => JSON.stringify(a.work) === JSON.stringify(work))
  // New sets or reps start at their low end, or below it after some missed days.
  const level = same >= 0 ? after(same) : low * Math.min(1, after(asked.length - 1) / workRange(asked.at(-1)!.work).low)
  return program.push ? level : Math.min(level, high)
}

/** Habits and body weights are worked on with the training plan while there is one. */
export const followsProgram = (state: AppState, goal: Goal) => !!state.program && (goal.type === 'consistency' || goal.type === 'body')

export function buildPlan(state: AppState, day: Day): Plan {
  const plan: Plan = { rest: !isActive(state, day), tracks: {}, targets: {} }
  if (plan.rest) return plan
  const { program } = state
  // Like a goal, a training plan asks for nothing on a day before it was started.
  const index = program && program.from.day <= day ? trainingIndex(state, day) : null
  if (program && index !== null) {
    const levels: Record<string, number> = {}
    for (const { exerciseId: id, work } of trainingItems(state, program, index)) {
      levels[id] = trainingLevel(state, program, id, work, day)
      plan.targets[id] = trainingTarget(levels[id], work, unitOf(state, id), program.push)
    }
    plan.training = { program: program.id, index, levels }
  }
  for (const goal of state.goals) {
    if (goal.start > day || (plan.training && followsProgram(state, goal))) continue
    for (const id of Object.keys(goalExercises(goal))) {
      const ex = state.exercises.find((e) => e.id === id)
      if (!ex || ex.removed) continue
      const level = nextLevel(state, goal, id, ex.unit, day)
      if (level === null) continue
      plan.tracks[trackKey(goal, id)] = level
      let target = roundTo(level, ex.unit)
      if (goal.type === 'volume') {
        // Round the last stretch up, so the total is really reached.
        const left = goal.target - totalBetween(state, id, goal.start, day)
        if (left - target < STEP[ex.unit] - EPS) target = tidy(left)
      }
      // One activity counts for every goal that uses it, so ask for the largest only.
      plan.targets[id] = Math.max(plan.targets[id] ?? 0, target)
    }
  }
  return plan
}

/** Make sure every day up to today has its plan, oldest first, so missed days ease the next ones. */
export function ensurePlans(state: AppState, today: Day): AppState {
  if (!state.ready) return state
  // Plans after today were made while the date was wrong. With an entry after today, today is the wrong date, and those days were real.
  const early = Object.keys(state.plans).some((d) => d > today) && ![...state.logs, ...state.weights].some((e) => e.day > today)
  const current = early ? { ...state, plans: Object.fromEntries(Object.entries(state.plans).filter(([d]) => d <= today)) } : state
  if (current.plans[today]) return current
  const last = Object.keys(current.plans).reduce((a, b) => (b > a ? b : a), '')
  let day = last && last < today ? addDays(last, 1) : today
  if (day < addDays(today, -MAX_GAP_DAYS)) day = addDays(today, -MAX_GAP_DAYS)
  let next = current
  for (; day <= today; day = addDays(day, 1)) {
    next = { ...next, plans: { ...next.plans, [day]: buildPlan(next, day) } }
  }
  return next
}

/** Work today's targets out again after goals, exercises or yesterday's log change. */
export function replan(state: AppState, today: Day): AppState {
  const plans = { ...state.plans }
  delete plans[today]
  return ensurePlans({ ...state, plans }, today)
}

function consistencyDayDone(state: AppState, goal: ConsistencyGoal, day: Day, plan: Plan): boolean {
  return Object.entries(goalExercises(goal)).some(([id]) => {
    const level = plan.tracks[trackKey(goal, id)]
    if (level === undefined) return false
    const asked = Math.min(roundTo(level, unitOf(state, id)), plan.targets[id] ?? Infinity)
    return doneOn(state, day, id) >= asked - EPS
  })
}

/** Share of today's targets that is done, 0 to 1; null when nothing is asked. */
export function dayProgress(state: AppState, day: Day): number | null {
  const plan = state.plans[day]
  const targets = Object.entries(plan?.targets ?? {})
  if (!targets.length || !plan) return null
  const owners = (id: string) => state.goals.filter((goal) => trackKey(goal, id) in plan.tracks)
  const regular = targets.filter(([id]) => owners(id).some((goal) => goal.type !== 'consistency') || owners(id).length === 0)
  const habits = state.goals.filter(
    (goal): goal is ConsistencyGoal => goal.type === 'consistency' && Object.keys(goalExercises(goal)).some((id) => trackKey(goal, id) in plan.tracks),
  )
  const done = regular.reduce((s, [id, target]) => s + Math.min(1, doneOn(state, day, id) / target), 0) + habits.filter((goal) => consistencyDayDone(state, goal, day, plan)).length
  const total = regular.length + habits.length
  return done >= total - EPS ? 1 : done / total
}

export function stagesDone(state: AppState): number {
  return Object.keys(state.plans).filter((d) => dayProgress(state, d) === 1).length
}

export function goalReached(state: AppState, goal: Goal, today: Day): boolean {
  switch (goal.type) {
    case 'exercise':
      return bestDay(state, goal.exerciseId, goal.start) >= goal.target - EPS
    case 'volume':
      return totalBetween(state, goal.exerciseId, goal.start, addDays(today, 1)) >= goal.target - EPS
    case 'consistency':
      return consistencyDays(state, goal, weekStart(today), addDays(today, 1)) >= goal.daysPerWeek
    case 'body': {
      const kg = latestWeight(state, goal.start) ?? goal.startKg
      return goal.targetKg <= goal.startKg ? kg <= goal.targetKg : kg >= goal.targetKg
    }
  }
}

export function latestWeight(state: AppState, from: Day = ''): number | null {
  let found: { day: Day; kg: number } | null = null
  for (const w of state.weights) if (w.day >= from && (!found || w.day > found.day)) found = w
  return found?.kg ?? null
}

/** The day this goal is reached if every coming target is met; null if out of sight. */
export function forecast(state: AppState, goal: ExerciseGoal | VolumeGoal, today: Day): Day | null {
  const unit = unitOf(state, goal.exerciseId)
  const planned = state.plans[today]?.tracks[trackKey(goal, goal.exerciseId)]
  let level =
    planned ??
    nextLevel(state, goal, goal.exerciseId, unit, today) ??
    lastTrack(state, trackKey(goal, goal.exerciseId), today)?.level ??
    goal.from
  let left = goal.target - totalBetween(state, goal.exerciseId, goal.start, today)
  let days = activeDaysLeft(state, today, goal.by)
  let first = true
  for (let i = 0, d = today; i < FORECAST_DAYS; i++, d = addDays(d, 1)) {
    if (!isActive(state, d)) continue
    if (!first) {
      const step = climb(level, unit, goal.push)
      level =
        goal.type === 'exercise'
          ? level + Math.min(step, Math.max(0, goal.target - level) / days)
          : Math.min(left / days, level + step)
    }
    if (goal.type === 'exercise') {
      if (roundTo(level, unit) >= goal.target - EPS) return d
    } else {
      const done = i === 0 ? doneOn(state, today, goal.exerciseId) : 0
      left -= Math.max(done, roundTo(level, unit))
      if (left < STEP[unit] - EPS) return d
    }
    first = false
    days = Math.max(1, days - 1)
  }
  return null
}

/** Quick-add amounts that suit the size of the target, or one set when the PDF asks for sets. */
export function quickAdds(unit: Unit, size: number, work?: Work[]): [number, number] {
  if (unit === 'reps' && work && work[0].high > 1) return work[0].low < work[0].high ? [work[0].low, work[0].high] : [1, work[0].high]
  if (unit === 'km' || (unit === 'min' && work && size < 5)) return [0.5, 1]
  return size < 10 ? [1, 5] : [5, 10]
}

export function remaining(state: AppState, day: Day, exerciseId: string): number {
  return tidy(Math.max(0, (state.plans[day]?.targets[exerciseId] ?? 0) - doneOn(state, day, exerciseId)))
}
