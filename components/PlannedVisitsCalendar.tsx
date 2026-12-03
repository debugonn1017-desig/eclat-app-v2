'use client'

import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import { useJstToday } from '@/hooks/useJstToday'
import { C } from '@/lib/colors'
import { businessDateJST } from '@/lib/dateUtils'
import type { PlannedVisitCalendarItem } from '@/lib/plannedVisitCalendar'
import styles from './PlannedVisitsCalendar.module.css'

type Props = {
  month: string
  onChangeMonth: (delta: number) => void
  castFilter: string
  onOpenCustomer: (customerId: string) => void
  onAddPlan?: (date: string) => void
  onEditPlan?: (plan: PlannedVisitCalendarItem) => void
  focusDate?: string
  revision: number
}

type Snapshot = {
  scope: string
  requestKey: string
  plans?: PlannedVisitCalendarItem[]
  error?: string
}

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']
const NO_PLANS: PlannedVisitCalendarItem[] = []
const colors = {
  '--calendar-ink': C.dark,
  '--calendar-muted': C.dark2,
  '--calendar-accent': C.goalAccent,
  '--calendar-accent-light': C.tagBg2,
  '--calendar-border': C.border,
  '--calendar-surface': C.white,
  '--calendar-wash': C.bgPale,
  '--calendar-error': C.dangerDeep,
} as CSSProperties

function clockTime(value: string | null): string | null {
  const time = value?.trim() ?? ''
  const match = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/.exec(time)
  if (!match || Number(match[1]) > 23) return null
  return `${match[1].padStart(2, '0')}:${match[2]}`
}

function monthLayout(month: string) {
  const [year, monthNumber] = month.split('-').map(Number)
  const firstWeekday = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay()
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
  const lastWeek = Math.floor((firstWeekday + daysInMonth - 1) / 7)
  return { year, monthNumber, firstWeekday, daysInMonth, lastWeek }
}

export default function PlannedVisitsCalendar({ month, onChangeMonth, castFilter, onOpenCustomer, onAddPlan, onEditPlan, focusDate, revision }: Props) {
  const today = useJstToday()
  const businessDate = today ? businessDateJST() : null
  const [selectedWeeks, setSelectedWeeks] = useState<Record<string, number>>({})
  const [lastFocusDate, setLastFocusDate] = useState<string>()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [refresh, setRefresh] = useState(0)
  const scope = month
  const requestKey = `${scope}:${revision}:${refresh}`
  const reload = useCallback(() => setRefresh(value => value + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(`/api/planned-visits?calendar=1&month=${encodeURIComponent(month)}`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        const data: unknown = await response.json().catch(() => null)
        if (!response.ok || !Array.isArray(data)) throw new Error('来店予定を取得できませんでした')
        if (!controller.signal.aborted) setSnapshot({ scope, requestKey, plans: data as PlannedVisitCalendarItem[] })
      } catch {
        if (controller.signal.aborted) return
        setSnapshot(previous => ({
          scope,
          requestKey,
          plans: previous?.scope === scope ? previous.plans : undefined,
          error: '来店予定を取得できませんでした',
        }))
      }
    }
    void load()
    return () => controller.abort()
  }, [month, requestKey, scope])

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') reload()
    }
    window.addEventListener('focus', reload)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', reload)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [reload])

  const fetchedPlans = snapshot?.scope === scope ? snapshot.plans : undefined
  const plans = useMemo(() => {
    return castFilter ? fetchedPlans?.filter(plan => plan.cast_name === castFilter) : fetchedPlans
  }, [castFilter, fetchedPlans])
  const loading = snapshot?.requestKey !== requestKey
  const error = snapshot?.requestKey === requestKey ? snapshot.error : undefined
  const { year, monthNumber, firstWeekday, daysInMonth, lastWeek } = monthLayout(month)
  if (focusDate !== lastFocusDate && (!focusDate || focusDate.startsWith(`${month}-`))) {
    setLastFocusDate(focusDate)
    const focusDay = Number(focusDate?.slice(-2))
    if (focusDay >= 1 && focusDay <= daysInMonth) {
      setSelectedWeeks(previous => ({ ...previous, [month]: Math.floor((firstWeekday + focusDay - 1) / 7) }))
    }
  }
  const defaultDay = businessDate?.startsWith(`${month}-`) ? Number(businessDate.slice(-2)) : 1
  const week = selectedWeeks[month] ?? Math.floor((firstWeekday + defaultDay - 1) / 7)
  const weekStart = Math.max(1, week * 7 - firstWeekday + 1)
  const weekEnd = Math.min(daysInMonth, (week + 1) * 7 - firstWeekday)

  const plansByDate = useMemo(() => {
    const byDate = new Map<string, PlannedVisitCalendarItem[]>()
    for (const plan of plans ?? NO_PLANS) {
      const day = byDate.get(plan.planned_date) ?? []
      day.push(plan)
      byDate.set(plan.planned_date, day)
    }
    for (const day of byDate.values()) {
      day.sort((left, right) =>
        Number(Boolean(right.has_douhan)) - Number(Boolean(left.has_douhan))
        || (clockTime(left.planned_time) ?? '99:99').localeCompare(clockTime(right.planned_time) ?? '99:99')
        || left.cast_name.localeCompare(right.cast_name, 'ja')
        || left.id - right.id)
    }
    return byDate
  }, [plans])

  const changeWeek = (delta: -1 | 1) => {
    const nextWeek = week + delta
    if (nextWeek >= 0 && nextWeek <= lastWeek) {
      setSelectedWeeks(previous => ({ ...previous, [month]: nextWeek }))
      return
    }
    const nextMonth = new Date(Date.UTC(year, monthNumber - 1 + delta, 1)).toISOString().slice(0, 7)
    setSelectedWeeks(previous => ({ ...previous, [nextMonth]: delta < 0 ? monthLayout(nextMonth).lastWeek : 0 }))
    onChangeMonth(delta)
  }

  return (
    <section className={styles.calendar} style={colors} aria-label="来店予定カレンダー">
      <header className={styles.toolbar}>
        <div className={styles.monthNavigation}>
          <button type="button" className={styles.monthButton} onClick={() => onChangeMonth(-1)} aria-label="前の月">
            <span aria-hidden="true">‹</span>
          </button>
          <h2 aria-live="polite">{year}年{monthNumber}月</h2>
          <button type="button" className={styles.monthButton} onClick={() => onChangeMonth(1)} aria-label="次の月">
            <span aria-hidden="true">›</span>
          </button>
        </div>
        <div className={styles.scope}>
          <span>
            {castFilter || '全キャスト'}
            {plans && <span className={styles.monthTotal}> · {plans.length}件</span>}
          </span>
          <button type="button" className={styles.refreshButton} onClick={reload} disabled={loading}>再取得</button>
        </div>
      </header>

      {error && <p className={styles.error} role="alert">{error}。{plans && '前回の取得内容を表示しています。'}</p>}
      {loading && <p className={styles.status} role="status">{plans ? '来店予定を更新中…' : '来店予定を取得中…'}</p>}
      {plans?.length === 0 && <p className={styles.empty}>この月の来店予定はありません</p>}

      <div className={styles.weekNavigation} aria-label="表示する週">
        <button type="button" className={styles.monthButton} onClick={() => changeWeek(-1)} aria-label="前の週">
          <span aria-hidden="true">‹</span>
        </button>
        <span aria-live="polite">{monthNumber}月{weekStart}日{weekEnd !== weekStart && `〜${weekEnd}日`}</span>
        <button type="button" className={styles.monthButton} onClick={() => changeWeek(1)} aria-label="次の週">
          <span aria-hidden="true">›</span>
        </button>
      </div>

      <div className={styles.monthGrid}>
        {WEEKDAYS.map(day => <span key={day} className={styles.weekday}>{day}</span>)}
        {Array.from({ length: firstWeekday }, (_, index) => <span key={`blank-${index}`} className={styles.blankDay} aria-hidden="true" />)}
        {Array.from({ length: daysInMonth }, (_, index) => {
          const day = index + 1
          const date = `${month}-${String(day).padStart(2, '0')}`
          const dayPlans = plansByDate.get(date) ?? NO_PLANS
          const weekday = WEEKDAYS[(firstWeekday + index) % 7]
          return (
            <section
              key={date}
              className={styles.day}
              data-planned-date={date}
              data-current-week={day >= weekStart && day <= weekEnd}
              aria-label={`${monthNumber}月${day}日の来店予定`}
            >
              <header className={styles.dayHeading}>
                <h3>
                  <time dateTime={date} aria-current={today === date ? 'date' : undefined}>
                    {day}日<span className={styles.dayWeekday}>（{weekday}）</span>
                  </time>
                </h3>
                {dayPlans.length > 0 && <span className={styles.dayTotal}>{dayPlans.length}件</span>}
                {onAddPlan && businessDate && date >= businessDate && (
                  <button
                    type="button"
                    className={styles.addButton}
                    aria-label={`${monthNumber}月${day}日の来店予定を追加`}
                    onClick={() => { if (date >= businessDateJST()) onAddPlan(date) }}
                  >
                    <span aria-hidden="true">+</span>
                  </button>
                )}
              </header>
              {dayPlans.length > 0 && <ul className={styles.planList}>
                {dayPlans.map(plan => {
                  const time = clockTime(plan.planned_time)
                  const customerName = plan.customer_name || '名前未登録'
                  return (
                    <li key={plan.id} className={styles.plan} data-planned-visit-id={plan.id} data-douhan={Boolean(plan.has_douhan)}>
                      <div className={styles.planLabels}>
                        {time
                          ? <time className={styles.time} dateTime={`${date}T${time}`}>{time}</time>
                          : <span className={styles.unknownTime}>時刻未定</span>}
                        {plan.has_douhan && <span className={styles.douhan}>同伴</span>}
                      </div>
                      <div className={styles.planDetails}>
                        <button type="button" className={styles.customer} onClick={() => onOpenCustomer(plan.customer_id)}>
                          {customerName}
                        </button>
                        <div className={styles.meta}>
                          <span>{plan.cast_name || '担当未設定'}</span>
                          <span>{plan.party_size == null ? '人数未定' : `${plan.party_size}名`}</span>
                        </div>
                        {plan.memo?.trim() && <p className={styles.memo}>{plan.memo}</p>}
                      </div>
                      {onEditPlan && businessDate && date >= businessDate && (
                        <button
                          type="button"
                          className={styles.editButton}
                          aria-label={`${customerName}の来店予定を編集`}
                          onClick={() => {
                            if (date >= businessDateJST()) onEditPlan(plan)
                            else reload()
                          }}
                        >編集</button>
                      )}
                    </li>
                  )
                })}
              </ul>}
            </section>
          )
        })}
      </div>
    </section>
  )
}
