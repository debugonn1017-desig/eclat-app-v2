'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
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
  '--calendar-vip-ink': C.vipRoomInk,
  '--calendar-vip-badge': C.vipRoomBg,
  '--calendar-vip-wash': C.vipRoomWash,
} as CSSProperties

function clockTime(value: string | null): string | null {
  const time = value?.trim() ?? ''
  const match = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/.exec(time)
  if (!match || Number(match[1]) > 23) return null
  return `${match[1].padStart(2, '0')}:${match[2]}`
}

function isDouhan(plan: PlannedVisitCalendarItem) {
  return plan.group?.members.some(member => member.has_douhan) ?? Boolean(plan.has_douhan)
}

function isVipRoom(plan: PlannedVisitCalendarItem) {
  return plan.group?.members.some(member => member.has_vip_room) ?? Boolean(plan.has_vip_room)
}

function priority(plan: PlannedVisitCalendarItem) {
  return Number(isDouhan(plan)) + Number(isVipRoom(plan))
}

export default function PlannedVisitsCalendar({ month, onChangeMonth, castFilter, onOpenCustomer, onAddPlan, onEditPlan, focusDate, revision }: Props) {
  const today = useJstToday()
  const businessDate = today ? businessDateJST() : null
  const [selectedDates, setSelectedDates] = useState<Record<string, string>>({})
  const [lastFocusDate, setLastFocusDate] = useState<string>()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [refresh, setRefresh] = useState(0)
  const dayPanel = useRef<HTMLElement>(null)
  const revealOnSelection = useRef(false)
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
    if (!fetchedPlans) return undefined
    const seenGroups = new Set<string>()
    return fetchedPlans.filter(plan => {
      if (castFilter && plan.cast_name !== castFilter) return false
      if (!plan.group) return true
      if (seenGroups.has(plan.group.id)) return false
      seenGroups.add(plan.group.id)
      return true
    })
  }, [castFilter, fetchedPlans])
  const loading = snapshot?.requestKey !== requestKey
  const error = snapshot?.requestKey === requestKey ? snapshot.error : undefined
  const [year, monthNumber] = month.split('-').map(Number)
  const firstWeekday = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay()
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
  if (focusDate !== lastFocusDate && (!focusDate || focusDate.startsWith(`${month}-`))) {
    setLastFocusDate(focusDate)
    const focusDay = Number(focusDate?.slice(-2))
    if (focusDate && focusDay >= 1 && focusDay <= daysInMonth) {
      setSelectedDates(previous => ({ ...previous, [month]: focusDate }))
    }
  }
  const selectedDate = selectedDates[month]

  const plansByDate = useMemo(() => {
    const byDate = new Map<string, PlannedVisitCalendarItem[]>()
    for (const plan of plans ?? NO_PLANS) {
      const day = byDate.get(plan.planned_date) ?? []
      day.push(plan)
      byDate.set(plan.planned_date, day)
    }
    for (const day of byDate.values()) {
      day.sort((left, right) =>
        priority(right) - priority(left)
        || (clockTime(left.planned_time) ?? '99:99').localeCompare(clockTime(right.planned_time) ?? '99:99')
        || left.cast_name.localeCompare(right.cast_name, 'ja')
        || left.id - right.id)
    }
    return byDate
  }, [plans])

  const revealDayPanel = useCallback(() => {
    const panel = dayPanel.current
    if (!panel?.getClientRects().length) return
    const top = panel.getBoundingClientRect().top
    const visibleBottom = Math.min(window.innerHeight, window.visualViewport?.height ?? window.innerHeight)
    const scrollDistance = Math.ceil(top - visibleBottom + 190)
    if (scrollDistance > 0) window.scrollBy(0, scrollDistance)
  }, [])

  useEffect(() => {
    if (selectedDate && revealOnSelection.current) {
      revealOnSelection.current = false
      revealDayPanel()
    }
  }, [revealDayPanel, selectedDate])

  const chooseDate = (date: string) => {
    if (date === selectedDate) {
      revealDayPanel()
    } else {
      revealOnSelection.current = true
      setSelectedDates(previous => ({ ...previous, [month]: date }))
    }
  }

  const renderDay = (date: string, day: number, isDayPanel = false) => {
    const dayPlans = plansByDate.get(date) ?? NO_PLANS
    const weekday = WEEKDAYS[(firstWeekday + day - 1) % 7]
    const canChangePlan = businessDate && date >= businessDate
    return <>
      <header className={styles.dayHeading}>
        <h3>
          <time dateTime={date} aria-current={today === date ? 'date' : undefined}>
            {isDayPanel && `${monthNumber}月`}{day}日<span className={styles.dayWeekday}>（{weekday}）</span>
          </time>
        </h3>
        {(dayPlans.length > 0 || (isDayPanel && plans)) && <span className={styles.dayTotal}>{dayPlans.length}件</span>}
        {onAddPlan && canChangePlan && (
          <button
            type="button"
            className={styles.addButton}
            aria-label={`${monthNumber}月${day}日の来店予定を追加`}
            onClick={() => { if (date >= businessDateJST()) onAddPlan(date) }}
          >
            <span aria-hidden="true">+</span>{isDayPanel && '予定を追加'}
          </button>
        )}
      </header>
      {isDayPanel && plans && dayPlans.length === 0 && <p className={styles.empty}>この日の来店予定はありません</p>}
      {dayPlans.length > 0 && <ul className={styles.planList}>
        {dayPlans.map(plan => {
          const time = clockTime(plan.planned_time)
          const customerName = plan.customer_name || '名前未登録'
          const group = plan.group
          const douhan = isDouhan(plan)
          const vipRoom = isVipRoom(plan)
          return (
            <li key={group?.id ?? plan.id} className={styles.plan} data-planned-visit-id={plan.id} data-planned-visit-group={group?.id} data-douhan={douhan} data-vip-room={vipRoom}>
              <div className={styles.planLabels}>
                {time
                  ? <time className={styles.time} dateTime={`${date}T${time}`}>{time}</time>
                  : <span className={styles.unknownTime}>時刻未定</span>}
                {douhan && <span className={styles.douhan}>同伴</span>}
                {vipRoom && <span className={styles.vipRoom}>VIPルーム</span>}
              </div>
              <div className={styles.planDetails}>
                {group ? <>
                  <div className={styles.groupTotal}>
                    <span>同じ組</span>
                    <strong>{group.party_size == null ? '合計人数未定' : `合計${group.party_size}名`}</strong>
                  </div>
                  <ul className={styles.groupMembers}>
                    {group.members.map(member => (
                      <li key={member.id}>
                        <button type="button" className={styles.customer} onClick={() => onOpenCustomer(member.customer_id)}>
                          {member.customer_name || '名前未登録'}
                        </button>
                        {member.has_vip_room && <span className={styles.vipRoom}>VIPルーム</span>}
                        <div className={styles.meta}>{member.cast_name || '担当未設定'}</div>
                        {member.memo?.trim() && <p className={styles.memo}>{member.memo}</p>}
                      </li>
                    ))}
                  </ul>
                </> : <>
                  <button type="button" className={styles.customer} onClick={() => onOpenCustomer(plan.customer_id)}>
                    {customerName}
                  </button>
                  <div className={styles.meta}>
                    <span>{plan.cast_name || '担当未設定'}</span>
                    <span>{plan.party_size == null ? '人数未定' : `${plan.party_size}名`}</span>
                  </div>
                  {plan.memo?.trim() && <p className={styles.memo}>{plan.memo}</p>}
                </>}
              </div>
              {onEditPlan && canChangePlan && (
                <button
                  type="button"
                  className={styles.editButton}
                  aria-label={group ? `${customerName}と同じ組の来店予定を編集` : `${customerName}の来店予定を編集`}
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
    </>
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

      <div className={styles.monthGrid}>
        {WEEKDAYS.map(day => <span key={day} className={styles.weekday}>{day}</span>)}
        {Array.from({ length: firstWeekday }, (_, index) => <span key={`blank-${index}`} className={styles.blankDay} aria-hidden="true" />)}
        {Array.from({ length: daysInMonth }, (_, index) => {
          const day = index + 1
          const date = `${month}-${String(day).padStart(2, '0')}`
          const count = plansByDate.get(date)?.length ?? 0
          const weekday = WEEKDAYS[(firstWeekday + index) % 7]
          return (
            <div key={date} className={styles.day} data-planned-date={date}>
              <button
                type="button"
                className={styles.dayButton}
                aria-label={`${monthNumber}月${day}日（${weekday}）${plans ? `、来店予定${count}件` : ''}`}
                aria-current={today === date ? 'date' : undefined}
                aria-pressed={date === selectedDate}
                onClick={() => chooseDate(date)}
              >
                <span className={styles.dayNumber}>{day}</span>
                {count > 0 && <span className={styles.dayCount}>{count}件</span>}
              </button>
              <section className={styles.desktopDay} aria-label={`${monthNumber}月${day}日の来店予定`}>
                {renderDay(date, day)}
              </section>
            </div>
          )
        })}
      </div>
      {selectedDate ? (
        <section ref={dayPanel} className={styles.dayPanel} aria-label={`${monthNumber}月${Number(selectedDate.slice(-2))}日の来店予定`}>
          {renderDay(selectedDate, Number(selectedDate.slice(-2)), true)}
        </section>
      ) : <p className={styles.dayHint}>日付をタップして来店予定を表示</p>}
    </section>
  )
}
