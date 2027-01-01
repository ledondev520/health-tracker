import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addDays, dayOf, isDay, weekday, weekStart } from '../src/lib/dates.ts'
import {
  bestDay,
  consistencyDays,
  dayProgress,
  ensurePlans,
  forecast,
  goalReached,
  lowerToActiveDays,
  needsMoreDays,
  quickAdds,
  replan,
  stagesDone,
} from '../src/lib/engine.ts'
import { emptyState, parseState } from '../src/lib/storage.ts'
import type { AppState, Goal } from '../src/lib/types.ts'

const MON = '2026-01-05'
let n = 0
const base = (goals: Goal[]): AppState => ({
  ...emptyState(),
  ready: true,
  activeDays: Array(7).fill(true),
  exercises: [
    { id: 'push', name: 'Push-ups', unit: 'reps', level: 20, removed: false },
    { id: 'pull', name: 'Pull-ups', unit: 'reps', level: 3, removed: false },
    { id: 'walk', name: 'Walking', unit: 'km', level: 2, removed: false },
  ],
  goals,
})
const log = (s: AppState, day: string, exerciseId: string, amount: number): AppState => ({
  ...s,
  logs: [...s.logs, { id: `l${n++}`, day, exerciseId, amount, at: n }],
})
const reach = (over = {}): Goal => ({ id: 'g', type: 'exercise', exerciseId: 'push', from: 20, target: 50, start: MON, by: '2026-06-30', push: false, ...over })
const volume = (over = {}): Goal => ({ id: 'v', type: 'volume', exerciseId: 'walk', from: 2, target: 30, start: MON, by: addDays(MON, 29), push: false, ...over })
const habit: Goal = { id: 'c', type: 'consistency', daysPerWeek: 3, exercises: { push: 20, walk: 2 }, start: MON }

/** Follow a plan for some days; `share` of each target gets done. */
function live(s: AppState, days: number, share: number | ((i: number) => number)): { state: AppState; asked: Record<string, number>[] } {
  const asked: Record<string, number>[] = []
  for (let i = 0; i < days; i++) {
    const day = addDays(MON, i)
    s = ensurePlans(s, day)
    asked.push(s.plans[day].targets)
    const k = typeof share === 'number' ? share : share(i)
    for (const [id, t] of Object.entries(s.plans[day].targets)) if (k > 0) s = log(s, day, id, t * k)
  }
  return { state: s, asked }
}

test('dates', () => {
  assert.equal(weekday(MON), 0)
  assert.equal(weekStart('2026-01-11'), MON)
  assert.equal(addDays('2026-02-28', 1), '2026-03-01')
  assert.equal(dayOf(new Date(2026, 0, 5, 23, 59)), MON)
  assert.ok(!isDay('2026-02-30'))
})

test('a goal starts at what the person can do now and climbs steadily to it', () => {
  const { state, asked } = live(base([reach()]), 120, 1)
  const a = asked.map((t) => t.push)
  assert.equal(a[0], 20)
  a.forEach((v, i) => i && assert.ok(v >= a[i - 1] && v - a[i - 1] <= 2, `${a[i - 1]} to ${v}`))
  assert.ok(Math.max(...a) <= 50)
  const f = forecast(ensurePlans(base([reach()]), MON), reach() as never, MON)!
  assert.ok(f <= '2026-06-30')
  assert.ok(!goalReached(state, reach(), addDays(MON, 119)) || bestDay(state, 'push', MON) === 50)
})

test('missed days ease targets, never pile up, and stop at half the start', () => {
  const { asked } = live(base([reach(), volume({ target: 60 })]), 60, 0)
  for (const id of ['push', 'walk']) {
    const a = asked.map((t) => t[id])
    assert.ok(a[1] < a[0])
    a.forEach((v, i) => i && assert.ok(v <= a[i - 1]))
  }
  assert.equal(asked.at(-1)!.push, 10)
})

test('volume targets share out what is left and finish exactly on time', () => {
  const { state, asked } = live(base([volume()]), 30, 1)
  assert.equal(asked[0].walk, 1)
  assert.ok(goalReached(state, volume(), addDays(MON, 29)))
  assert.equal(ensurePlans(state, addDays(MON, 30)).plans[addDays(MON, 30)].targets.walk, undefined)
})

test('an odd total still gets finished', () => {
  const v = volume({ target: 7.35, by: addDays(MON, 6) })
  const { state } = live(base([v]), 7, 1)
  assert.ok(goalReached(state, v, addDays(MON, 6)))
})

test('a partly done day holds, a big day raises faster than a met one', () => {
  const at = (share: number) => live(base([reach({ from: 40, target: 100 })]), 2, share).state.plans[addDays(MON, 1)].tracks['g:push']
  assert.equal(at(0.6), 40)
  assert.ok(at(1) > 40)
  assert.ok(at(1.5) > at(1))
})

test('opening the app after a gap counts missed active days but not rest days', () => {
  let s = { ...base([reach()]), activeDays: [true, false, false, false, false, false, false] }
  s = log(ensurePlans(s, MON), MON, 'push', 20)
  s = ensurePlans(s, addDays(MON, 6))
  assert.ok(s.plans[addDays(MON, 3)].rest)
  assert.ok(ensurePlans(s, addDays(MON, 7)).plans[addDays(MON, 7)].tracks['g:push'] > 20)
})

test('two goals on one exercise ask for the larger amount once', () => {
  const s = ensurePlans(base([reach(), habit]), MON)
  assert.deepEqual(s.plans[MON].targets, { push: 20, walk: 1 })
})

test('plans created after a mistaken future date are discarded on return to today', () => {
  const future = addDays(MON, 21)
  const openedAhead = ensurePlans(base([reach()]), future)
  const corrected = ensurePlans(openedAhead, MON)
  const expected = ensurePlans(base([reach()]), MON)

  assert.deepEqual(corrected.plans, expected.plans)
})

test('a date in the past for a moment leaves every real day as it was', () => {
  const today = addDays(MON, 150)
  // The last ten days were missed.
  const { state } = live(base([reach(), habit]), 150, (i) => (i < 140 ? 1 : 0))
  for (const wrong of ['2020-01-01', addDays(MON, 60), addDays(MON, 135)]) {
    const back = ensurePlans(ensurePlans(state, wrong), today)
    for (const day of Object.keys(state.plans)) assert.deepEqual(back.plans[day], state.plans[day], `${day}, opened on ${wrong}`)
    assert.deepEqual(back.plans[today], ensurePlans(state, today).plans[today])
    assert.equal(stagesDone(back), stagesDone(state))
  }
})

test('a weight alone also shows that the date is in the past', () => {
  const { state } = live({ ...base([habit]), weights: [{ day: addDays(MON, 20), kg: 80 }] }, 21, 0)
  const back = ensurePlans(ensurePlans(state, '2020-01-01'), addDays(MON, 20))
  for (const day of Object.keys(state.plans)) assert.deepEqual(back.plans[day], state.plans[day])
})

test('a consistency week stops asking once it is won, then starts again', () => {
  const { state } = live(base([habit]), 3, 1)
  assert.equal(consistencyDays(state, habit, MON, addDays(MON, 7)), 3)
  const s = ensurePlans(state, addDays(MON, 7))
  assert.deepEqual(s.plans[addDays(MON, 3)].targets, {})
  assert.deepEqual(s.plans[addDays(MON, 7)].targets, { push: 10, walk: 1 })
})

test('forecast matches what happens when every target is met, and pushing is sooner', () => {
  for (const goal of [reach({ by: addDays(MON, 20) }), volume({ target: 200 })] as const) {
    const s = ensurePlans(base([goal]), MON)
    const f = forecast(s, goal as never, MON)!
    const days = 400
    const lived = live(base([goal]), days, 1).state
    let real = ''
    for (let i = 0; i < days && !real; i++) {
      const d = addDays(MON, i)
      if (goalReached({ ...lived, logs: lived.logs.filter((l) => l.day <= d) }, goal, d)) real = d
    }
    assert.ok(f > addDays(MON, 20))
    assert.ok(Math.abs(Date.parse(f) - Date.parse(real)) <= 2 * 86_400_000, `${f} vs ${real}`)
    assert.ok(forecast(s, { ...goal, push: true } as never, MON)! < f)
  }
})

test('small numbers move in whole, small steps', () => {
  const { asked } = live(base([reach({ exerciseId: 'pull', from: 3, target: 10 })]), 40, 1)
  const a = asked.map((t) => t.pull)
  a.forEach((v, i) => i && assert.ok(v - a[i - 1] <= 1))
  assert.deepEqual(quickAdds('reps', 3), [1, 5])
})

test('removing an exercise drops its target and keeps its history', () => {
  let s = log(ensurePlans(base([reach()]), MON), MON, 'push', 20)
  s = replan({ ...s, exercises: s.exercises.map((e) => ({ ...e, removed: e.id === 'push' })) }, MON)
  assert.deepEqual(s.plans[MON].targets, {})
  assert.equal(s.logs.length, 1)
})

test('stages count only fully finished days', () => {
  const { state } = live(base([reach()]), 4, (i) => (i === 1 ? 0.5 : 1))
  assert.equal(stagesDone(state), 3)
  assert.equal(dayProgress(state, addDays(MON, 1)), 0.5)
})

test('a habit day is finished by any one of its targets', () => {
  const planned = ensurePlans(base([habit]), MON)
  const state = log(planned, MON, 'walk', planned.plans[MON].targets.walk)
  assert.equal(dayProgress(state, MON), 1)
})

test('a habit day still counts a separate goal target', () => {
  const planned = ensurePlans(base([habit, reach()]), MON)
  const state = log(planned, MON, 'walk', planned.plans[MON].targets.walk)
  assert.equal(dayProgress(state, MON), 0.5)
  assert.equal(dayProgress(log(state, MON, 'push', planned.plans[MON].targets.push), MON), 1)
})

test('a backup round-trips and a broken one is refused', () => {
  const { state } = live(base([reach(), volume(), habit]), 5, 1)
  assert.deepEqual(parseState(JSON.stringify(state)), state)
  assert.equal(parseState('nope'), null)
  assert.equal(parseState(JSON.stringify({ ...state, logs: [{ id: 'x' }] })), null)
  assert.equal(parseState(JSON.stringify({ ...state, activeDays: Array(7).fill(false) })), null)
})

const days = (count: number) => Array.from({ length: 7 }, (_, i) => i < count)

test('after the offered lowering, a habit goal is reached by meeting every target', () => {
  for (let active = 1; active <= 7; active++) {
    for (let wanted = 1; wanted <= 7; wanted++) {
      const goal: Goal = { ...habit, daysPerWeek: wanted }
      let state: AppState = { ...base([goal]), activeDays: days(active) }
      assert.equal(needsMoreDays(state, goal), wanted > active, `${wanted} of ${active}`)
      if (needsMoreDays(state, goal)) state = lowerToActiveDays(state, goal.id, MON)
      assert.ok(goalReached(live(state, 7, 1).state, state.goals[0], addDays(MON, 6)), `${wanted} of ${active}`)
    }
  }
})

test('lowering one habit goal leaves the other goals and past days alone', () => {
  const five: Goal = { ...habit, daysPerWeek: 5 }
  const six: Goal = { ...habit, id: 'd', daysPerWeek: 6 }
  const before = { ...live(base([five, six, reach()]), 3, 1).state, activeDays: days(2) }
  const after = lowerToActiveDays(before, 'c', addDays(MON, 3))
  assert.deepEqual(after.goals, [{ ...five, daysPerWeek: 2 }, six, reach()])
  for (const d of [MON, addDays(MON, 1), addDays(MON, 2)]) assert.deepEqual(after.plans[d], before.plans[d])
  assert.equal(before.goals[0], five)
})

test('only a habit goal can need more active days, and none does without any', () => {
  const state = { ...base([]), activeDays: days(2) }
  assert.equal(needsMoreDays(state, reach()), false)
  assert.equal(needsMoreDays(state, volume()), false)
  assert.equal(needsMoreDays({ ...state, activeDays: days(0) }, habit), false)
})

test('every three-day pattern in a five-day week keeps a met habit steady', () => {
  const state = { ...base([habit]), activeDays: [true, true, true, true, true, false, false] }
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 4; b++) {
      for (let c = b + 1; c < 5; c++) {
        const days = [a, b, c]
        const { asked } = live(state, 8 * 7, (i) => (days.includes(i % 7) ? 1 : 0))
        for (let week = 0; week < 8; week++) {
          for (const day of days) assert.equal(asked[week * 7 + day].push, 10, `week ${week + 1}, days ${days}`)
        }
      }
    }
  }
})

test('a missed habit week eases once, when the next week begins', () => {
  const { asked } = live(base([habit]), 9, 0)
  assert.deepEqual(asked.map((day) => day.push), [10, 10, 10, 10, 10, 10, 10, 9, 9])
})
