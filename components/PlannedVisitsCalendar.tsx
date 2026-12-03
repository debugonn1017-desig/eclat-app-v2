'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useJstToday } from '@/hooks/useJstToday'
import { C } from '@/lib/colors'
import type { PlannedVisitCalendarItem } from '@/lib/plannedVisitCalendar'
import styles from './PlannedVisitsCalendar.module.css'

type Props = {
  month: string
  onChangeMonth: (delta: number) => void
  onOpenCustomer: (customerId: string) => void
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

export default function PlannedVisitsCalendar({ month, onChangeMonth, onOpenCustomer, revision }: Props) {
  const today = useJstToday()
  const dayPanel = useRef<HTMLElement>(null)
  const [selectedDates, setSelectedDates] = useState<Record<string, string>>({})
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

  const plans = snapshot?.scope === scope ? snapshot.plans : undefined
  const loading = snapshot?.requestKey !== requestKey
  const error = snapshot?.requestKey === requestKey ? snapshot.error : undefined
  const [year, monthNumber] = month.split('-').map(Number)
  const firstWeekday = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay()
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
  const selectedDate = selectedDates[month] ?? (today?.startsWith(`${month}-`) ? today : `${month}-01`)
  const selectedDay = Number(selectedDate.slice(-2))
  const selectedWeekday = WEEKDAYS[(firstWeekday + selectedDay - 1) % 7]

  const plansByDate = useMemo(() => {
    const byDate = new Map<string, PlannedVisitCalendarItem[]>()
    for (const plan of plans ?? NO_PLANS) {
      const day = byDate.get(plan.planned_date) ?? []
      day.push(plan)
      byDate.set(plan.planned_date, day)
    }
    for (const day of byDate.values()) {
      day.sort((left, right) =>
        (clockTime(left.planned_time) ?? '99:99').localeCompare(clockTime(right.planned_time) ?? '99:99')
        || left.cast_name.localeCompare(right.cast_name, 'ja')
        || left.id - right.id)
    }
    return byDate
  }, [plans])
  const selectedPlans = plansByDate.get(selectedDate) ?? NO_PLANS

  const selectDate = (date: string) => {
    setSelectedDates(previous => ({ ...previous, [month]: date }))
    if (window.matchMedia('(max-width: 767px)').matches) {
      dayPanel.current?.scrollIntoView({ block: 'nearest' })
    }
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
            全キャスト
            {plans && <span className={styles.monthTotal}> · {plans.length}件</span>}
          </span>
          <button type="button" className={styles.refreshButton} onClick={reload} disabled={loading}>再取得</button>
        </div>
      </header>

      {error && <p className={styles.error} role="alert">{error}。{plans && '前回の取得内容を表示しています。'}</p>}
      {loading && <p className={styles.status} role="status">{plans ? '来店予定を更新中…' : '来店予定を取得中…'}</p>}

      <div className={styles.layout}>
        <div className={styles.monthGrid}>
          {WEEKDAYS.map(day => <span key={day} className={styles.weekday}>{day}</span>)}
          {Array.from({ length: firstWeekday }, (_, index) => <span key={`blank-${index}`} aria-hidden="true" />)}
          {Array.from({ length: daysInMonth }, (_, index) => {
            const day = index + 1
            const date = `${month}-${String(day).padStart(2, '0')}`
            const count = plansByDate.get(date)?.length ?? 0
            return (
              <button
                key={date}
                type="button"
                className={styles.day}
                aria-label={`${monthNumber}月${day}日${plans ? `、来店予定${count}件` : ''}`}
                aria-current={date === today ? 'date' : undefined}
                aria-pressed={date === selectedDate}
                onClick={() => selectDate(date)}
              >
                <span className={styles.dayNumber}>{day}</span>
                {count > 0 && <span className={styles.count}>{count}件</span>}
              </button>
            )
          })}
        </div>

        <section ref={dayPanel} className={styles.dayPanel} aria-label={`${monthNumber}月${selectedDay}日の来店予定`}>
          <div className={styles.dayHeading}>
            <h3>{monthNumber}月{selectedDay}日（{selectedWeekday}）</h3>
            {plans && <span className={styles.dayTotal}>{selectedPlans.length}件</span>}
          </div>
          {plans && (selectedPlans.length === 0 ? <p className={styles.empty}>
            {plans.length === 0 ? 'この月の来店予定はありません' : 'この日の来店予定はありません'}
          </p> : (
            <ul className={styles.planList}>
              {selectedPlans.map(plan => {
                const time = clockTime(plan.planned_time)
                return (
                  <li key={plan.id} className={styles.plan} data-planned-visit-id={plan.id}>
                    {time
                      ? <time className={styles.time} dateTime={`${plan.planned_date}T${time}`}>{time}</time>
                      : <span className={styles.unknownTime}>時刻未定</span>}
                    <div className={styles.planDetails}>
                      <button type="button" className={styles.customer} onClick={() => onOpenCustomer(plan.customer_id)}>
                        {plan.customer_name || '名前未登録'}
                      </button>
                      <div className={styles.meta}>
                        <span>{plan.cast_name || '担当未設定'}</span>
                        <span>{plan.party_size == null ? '人数未定' : `${plan.party_size}名`}</span>
                        {plan.has_douhan && <span className={styles.douhan}>同伴</span>}
                      </div>
                      {plan.memo?.trim() && <p className={styles.memo}>{plan.memo}</p>}
                    </div>
                  </li>
                )
              })}
            </ul>
          ))}
        </section>
      </div>
    </section>
  )
}
