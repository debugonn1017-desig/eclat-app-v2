'use client'

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { Customer, PlannedVisit } from '@/types'
import { compareCustomerGoalManagementRows, customerGoalManagementRegion, customerGoalManagementTargets, GOAL_MANAGEMENT_GAP_COLORS, GOAL_MANAGEMENT_REGIONS, type CustomerGoalManagementRow, type GoalManagementRegion, type GoalManagementVisit } from '@/lib/customerGoalManagement'
import { goalDifference, validGoalMonth, type CustomerGoalInput } from '@/lib/starCustomerGoals'
import { getMonthEndDateJST, todayJST } from '@/lib/dateUtils'
import { useCustomerCardGesture } from '@/hooks/useCustomerCardGesture'
import CustomerGoalsOverlay from './CustomerGoalsOverlay'
import { GoalAndPlansEditor, PlanEditor, VisitDetails } from './CustomerGoalManagementEditors'
import { actualSales, monthLabel, nameOf, shortDate, timeLabel, visitsLabel, yen } from './CustomerGoalManagementFormat'
import styles from './CustomerGoalManagement.module.css'

export type ManagementPlanInput = {
  planned_date: string
  planned_time: string | null
  party_size: number | null
  has_douhan: boolean
  has_vip_room: boolean
  memo: string | null
}

export type CustomerGoalManagementProps = {
  castId: string
  castName: string
  month: string
  setMonth: (month: string) => void
  today?: string | null
  rows: readonly CustomerGoalManagementRow[]
  defaultTargetSales?: number | null
  periodStart?: string
  periodEnd?: string
  closedRegions: ReadonlySet<GoalManagementRegion>
  onToggleRegion: (region: GoalManagementRegion) => void
  canEdit: boolean
  canManage: boolean
  busy: boolean
  loading: boolean
  error?: string | null
  plans?: readonly PlannedVisit[]
  plansError?: string | null
  onReload: () => void
  onSaveGoal: (input: CustomerGoalInput) => Promise<unknown>
  onSavePlan: (customerId: string, input: ManagementPlanInput, plan?: PlannedVisit) => Promise<unknown>
  onCancelPlan: (plan: PlannedVisit) => Promise<unknown>
  onEventEligible: (customerId: string, value: boolean) => Promise<unknown>
  onInfo: (customer: Customer) => void
  onRank: (customer: Customer) => void
  onStar: (customer: Customer) => Promise<unknown>
  onSever: (customer: Customer) => Promise<unknown>
  onLog: (customer: Customer) => void
  onBusyChange: (busy: boolean) => void
  exportActions?: ReactNode
}

type Zoom = 70 | 75 | 80 | 85 | 90 | 100 | 110 | 120
const zooms: readonly Zoom[] = [70, 75, 80, 85, 90, 100, 110, 120]
const zoomKey = 'eclat:customer-goal-management:zoom'
const emptyPlans: readonly PlannedVisit[] = []
const slotIndexes = [0, 1, 2, 3, 4] as const
const widths = [82, 154, 72, 92, 84, 88, 48, 88, 48, 92, 55, 20, 76, 84, 76, 84, 76, 84, 76, 84, 76, 84, 82, 158]
const sheetWidth = widths.reduce((total, width) => total + width, 0)

const msg = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback

function sortedPlans(plans: readonly PlannedVisit[]) {
  return plans.filter(plan => plan.status === '予定').sort((a, b) =>
    a.planned_date.localeCompare(b.planned_date) || (a.planned_time || '').localeCompare(b.planned_time || '') || a.id - b.id)
}

function checkedZoom(value: unknown): Zoom {
  return zooms.includes(value as Zoom) ? value as Zoom : 100
}

type PopupKind = 'manage' | 'actions' | 'actual' | 'plan'
type Popup = { kind: PopupKind; row: CustomerGoalManagementRow; visit?: GoalManagementVisit; plan?: PlannedVisit }

type RowControls = {
  disabled: boolean
  mayEdit: boolean
  mayEditPlans: boolean
  mayAddPlan: boolean
  targets: ReturnType<typeof customerGoalManagementTargets>
  onOpen: (kind: PopupKind, row: CustomerGoalManagementRow, item?: {visit?: GoalManagementVisit; plan?: PlannedVisit}) => void
  onInfo: () => void
  eventChecked: boolean
  eventPending: boolean
  onEvent: (checked: boolean) => void
}

function Gap({ target, actual, format, showRemainingPrefix = false }: {
  target?: number | null
  actual: number
  format: (n: number) => string
  showRemainingPrefix?: boolean
}) {
  const { remaining, exceeded, achieved } = goalDifference(target, actual)
  if (remaining === null) return <span className={styles.muted}>—</span>
  if (achieved) return <b className={styles.achieved}>{exceeded > 0 ? `+${format(exceeded)}` : '達成'}</b>
  return <span className={styles.shortfall}>{showRemainingPrefix && 'あと '}{format(remaining)}</span>
}

function CustomerHeading({ row, controls, mobile = false }: { row: CustomerGoalManagementRow; controls: RowControls; mobile?: boolean }) {
  const customer = row.customer
  const name = nameOf(customer)
  return <>
    <div className={styles.identity}>
      <button type="button" className={styles.name} disabled={controls.disabled} onClick={controls.onInfo}>
        {customer.is_starred && <span className={styles.star} aria-label="⭐️登録済み">★ </span>}{name}
      </button>
      <button type="button" className={styles.menu} aria-label={`${name}の操作`} disabled={controls.disabled} onClick={() => controls.onOpen('actions', row)}>⋯</button>
    </div>
    <div className={styles.muted}>
      {customer.nomination_status} · {customer.customer_rank || 'ランク未設定'}
      {mobile && <> · {customer.region || 'お住まい未設定'}<span className={styles.lastVisit}>最終 {shortDate(row.lastVisit)}</span></>}
    </div>
  </>
}

function EventInput({ row, controls, label = false }: {row: CustomerGoalManagementRow; controls: RowControls; label?:boolean}) {
  const visibleName = 'イベント案内可'
  return <label className={styles.eventLabel}>
    <input type="checkbox" aria-label={`${nameOf(row.customer)}の${visibleName}`} disabled={controls.disabled || !controls.mayEdit || controls.eventPending}
      checked={controls.eventChecked} onChange={e => controls.onEvent(e.target.checked)} />
    {label && visibleName}
  </label>
}

function MobileCard({ row, plans, controls }: { row: CustomerGoalManagementRow; plans: readonly PlannedVisit[]; controls: RowControls }) {
  const next = plans[0]
  const gesture = useCustomerCardGesture({
    disabled: controls.disabled, longPress: true, canSwipe: true,
    onLongPress: controls.onInfo, onSwipe: () => controls.onOpen('actions', row),
  })
  return <div className={styles.card} data-event-eligible={controls.eventChecked} data-customer-id={row.customer.id} data-customer-swipe
    onTouchStart={gesture.onTouchStart} onTouchMove={gesture.onTouchMove} onTouchEnd={gesture.onTouchEnd} onTouchCancel={gesture.onTouchCancel}
    onContextMenu={e => e.preventDefault()}>
    <CustomerHeading row={row} controls={controls} mobile />
    <div className={styles.metrics}>
      {([
        ['売上', controls.targets.target_sales, actualSales(row), yen],
        ['来店', controls.targets.target_visits, row.visits.length, visitsLabel],
      ] as const).map(([label, target, actual, format]) => <div key={label}>
        <span className={styles.muted}>{label}目標{!row.goal && label === '売上' ? '（初期値）' : ''} / 実績</span>
        <p><b>{target == null ? '未設定' : format(target)}</b><span className={styles.muted}> / {format(actual)}</span></p>
        {target != null && <span className={styles.muted}><Gap target={target} actual={actual} format={format} showRemainingPrefix/></span>}
      </div>)}
    </div>
    {row.goal?.note && <p className={styles.mobileNote} title={row.goal.note}><span className={styles.muted}>備考</span> {row.goal.note}</p>}
    <div className={styles.cardFoot}>
      <span className={next ? `${styles.nextPlan} ${styles.planStatus}` : undefined}>次回 <b>{next ? `${shortDate(next.planned_date)} ${timeLabel(next.planned_time)}` : '未定'}</b></span>
      <EventInput row={row} controls={controls} label/>
      <button type="button" className={styles.textButton} aria-label={`${nameOf(row.customer)}の目標・予定`} disabled={controls.disabled} onClick={() => controls.onOpen('manage', row)}>目標・予定</button>
    </div>
  </div>
}

function SheetRow({ row, plans, controls }: {row: CustomerGoalManagementRow; plans: readonly PlannedVisit[]; controls: RowControls}) {
  const name = nameOf(row.customer)
  const occupiedSlots = row.visits.length + plans.length
  const { target_sales: targetSales, target_visits: goalVisits } = controls.targets
  const targetVisits = goalVisits ?? 0
  const showMoreSlots = Math.max(targetVisits, occupiedSlots) > slotIndexes.length
    || (controls.mayAddPlan && occupiedSlots === slotIndexes.length)
  return <tr className={styles.sheetRow} data-customer-id={row.customer.id} data-event-eligible={controls.eventChecked}>
    <td className={styles.fixedRegion}>{row.customer.region || '未設定'}</td>
    <td className={styles.fixedName}><CustomerHeading row={row} controls={controls}/></td>
    <td>{shortDate(row.lastVisit)}</td>
    <td className={styles.right}>{yen(row.totalSales)}</td>
    <td className={styles.right}>{yen(row.averageSale)}</td>
    <td className={styles.right}><button type="button" className={styles.cellButton} disabled={controls.disabled} aria-label={`${name}の目標売上・予定`} onClick={() => controls.onOpen('manage', row)}><b>{targetSales == null ? '未設定' : yen(targetSales)}</b>{!row.goal && <span className={styles.slotSub}>初期値</span>}</button></td>
    <td><button type="button" className={styles.cellButton} disabled={controls.disabled} aria-label={`${name}の目標回数・予定`} onClick={() => controls.onOpen('manage', row)}><b>{goalVisits == null ? '—' : visitsLabel(goalVisits)}</b></button></td>
    <td className={styles.right}><button type="button" className={styles.cellButton} disabled={controls.disabled} aria-label={`${name}の売上実績`} onClick={() => controls.onOpen('actual', row)}>{yen(actualSales(row))}</button></td>
    <td><button type="button" className={styles.cellButton} disabled={controls.disabled} aria-label={`${name}の来店実績`} onClick={() => controls.onOpen('actual', row)}>{visitsLabel(row.visits.length)}</button></td>
    <td className={styles.right}><Gap target={targetSales} actual={actualSales(row)} format={yen}/></td>
    <td><Gap target={goalVisits} actual={row.visits.length} format={visitsLabel}/></td>
    <td className={styles.gutter} aria-hidden="true"/>
    {slotIndexes.map(index => {
      const visit = row.visits[index]
      const plan = index >= row.visits.length ? plans[index - row.visits.length] : undefined
      const withinTarget = index < targetVisits
      const mayAddInSlot = controls.mayAddPlan && (withinTarget || index === occupiedSlots)
      if (visit) return <Fragment key={index}><td className={styles.actualStatus}><button className={styles.cellButton} type="button" disabled={controls.disabled}
        aria-label={`${name} ${index + 1}回目の来店実績`} onClick={() => controls.onOpen('actual', row, { visit })}>
        {shortDate(visit.visit_date)}<span className={styles.slotSub}>来店済み</span>
      </button></td><td className={`${styles.right} ${styles.actualStatus}`}>{yen(Number(visit.amount_spent || 0))}</td></Fragment>
      if (plan) return <Fragment key={index}><td className={styles.planStatus}>
        {controls.mayEditPlans ? <button className={styles.cellButton} type="button" disabled={controls.disabled}
          aria-label={`${name} ${index + 1}回目の来店予定を編集`} onClick={() => controls.onOpen('plan', row, { plan })}>
          {shortDate(plan.planned_date)}<span className={styles.slotSub}>{timeLabel(plan.planned_time) || '予定'}</span>
        </button> : <>{shortDate(plan.planned_date)}<span className={styles.slotSub}>{timeLabel(plan.planned_time) || '予定'}</span></>}
      </td><td className={`${styles.right} ${styles.planStatus}`}>—</td></Fragment>
      return <Fragment key={index}><td className={withinTarget ? undefined : styles.outside}>
        {mayAddInSlot ? <button className={styles.cellButton} type="button" disabled={controls.disabled}
          aria-label={`${name} ${index + 1}回目の来店予定を登録`} onClick={() => controls.onOpen('plan', row)}>＋ 日程</button> : '—'}
      </td><td className={`${styles.right} ${withinTarget ? '' : styles.outside}`}>—</td></Fragment>
    })}
    <td><EventInput row={row} controls={controls}/></td>
    <td className={styles.note}>{row.goal?.note || '—'}
      {showMoreSlots && <button type="button" className={styles.textButton} disabled={controls.disabled}
        onClick={() => controls.onOpen('manage', row)}>6回目以降</button>}</td>
  </tr>
}

export default function CustomerGoalManagement(p: CustomerGoalManagementProps) {
  const rootRef = useRef<HTMLElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const groupId = useId()
  const [desktop, setDesktop] = useState(false)
  const [zoom, setZoom] = useState<{desktop:Zoom; mobile:Zoom}>({desktop:100, mobile:100})
  const [popup, setPopup] = useState<Popup | null>(null)
  const [saving, setSaving] = useState(false)
  const [eventDraft, setEventDraft] = useState<{ id:string; value:boolean } | null>(null)
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const scrollKey = `eclat:customer-goal-management:scroll:${p.castId}`
  const device = desktop ? 'desktop' : 'mobile'
  const activeZoom = zoom[device]
  const disabled = p.busy || saving
  const mayEdit = p.canManage && p.canEdit
  const mayEditPlans = mayEdit && !p.plansError && p.plans !== undefined
  const today = p.today || todayJST()
  const planProps = p.plans ?? emptyPlans
  const end = getMonthEndDateJST(p.month)
  const planStart = today.startsWith(p.month) || today > end ? today : `${p.month}-01`
  const mayAddPlan = mayEditPlans && planStart <= end
  const groups = useMemo(() => GOAL_MANAGEMENT_REGIONS.map(region => ({
    region, rows: p.rows.filter(row => customerGoalManagementRegion(row.customer) === region).sort(compareCustomerGoalManagementRows),
  })), [p.rows])
  const planByCustomer = useMemo(() => {
    const map = new Map<string, PlannedVisit[]>()
    for (const plan of sortedPlans(planProps)) {
      if (!plan.planned_date.startsWith(`${p.month}-`)) continue
      const id = String(plan.customer_id)
      const current = map.get(id)
      if (current) current.push(plan)
      else map.set(id, [plan])
    }
    return map
  }, [planProps, p.month])
  const onBusyChange = p.onBusyChange
  const modalBusy = !!popup || saving || !!eventDraft
  useEffect(() => { onBusyChange(modalBusy); return () => onBusyChange(false) }, [modalBusy, onBusyChange])
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setDesktop(entry.contentRect.width >= 650)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      try {
        const settings = JSON.parse(localStorage.getItem(zoomKey) || '{}')
        setZoom({desktop:checkedZoom(settings?.desktop), mobile:checkedZoom(settings?.mobile)})
      } catch { /* Storage can be unavailable in some browsers. */ }
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  const bindSheet = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    sheetRef.current = el
    let left = 0
    try { left = Number(sessionStorage.getItem(scrollKey)) || 0 } catch { /* optional preference */ }
    const remember = () => { left = el.scrollLeft }
    const frame = requestAnimationFrame(() => {
      el.scrollLeft = left
      el.addEventListener('scroll', remember, {passive:true})
    })
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('scroll', remember)
      try { sessionStorage.setItem(scrollKey, String(left)) } catch { /* optional preference */ }
      sheetRef.current = null
    }
  }, [scrollKey])

  function changeZoom(value: Zoom) {
    const el = sheetRef.current
    const previous = el?.scrollLeft ?? 0
    const next = {...zoom, [device]:value}
    setZoom(next)
    try { localStorage.setItem(zoomKey, JSON.stringify(next)) } catch { /* optional preference */ }
    if (el) requestAnimationFrame(() => { if (el.isConnected) el.scrollLeft = previous * value / activeZoom })
  }

  function jump(to: 'start' | 'visits' | 'event') {
    const el = sheetRef.current
    if (!el) return
    if (to === 'start') { el.scrollLeft = 0; return }
    const target = el.querySelector<HTMLElement>(`[data-management-jump="${to}"]`)
    const fixed = el.querySelector<HTMLElement>('[data-management-fixed]')
    if (target && fixed) el.scrollLeft += target.getBoundingClientRect().left - el.getBoundingClientRect().left - fixed.getBoundingClientRect().width
  }

  function open(kind: PopupKind, row: CustomerGoalManagementRow, item?: {visit?:GoalManagementVisit; plan?:PlannedVisit}) {
    if (disabled || (kind === 'plan' && (!mayEditPlans || (!item?.plan && !mayAddPlan)))) return
    setActionError('')
    setPopup({ kind, row, ...item })
  }

  async function updateEvent(row: CustomerGoalManagementRow, value: boolean) {
    if (!mayEdit || disabled || eventDraft) return
    const id = String(row.customer.id)
    setNotice('')
    setEventDraft({id, value})
    try { await p.onEventEligible(id, value) }
    catch (error) { setNotice(msg(error, 'イベント案内を保存できませんでした。')) }
    finally { setEventDraft(null) }
  }

  async function customerAction(action: 'star' | 'sever', customer: Customer) {
    if (disabled || !p.canManage) return
    setSaving(true)
    setActionError('')
    try {
      const result = await (action === 'star' ? p.onStar(customer) : p.onSever(customer))
      if (result === false) return
      setPopup(null)
    } catch (error) { setActionError(msg(error, '変更を保存できませんでした。')) }
    finally { setSaving(false) }
  }

  const controlsFor = (row: CustomerGoalManagementRow): RowControls => {
    const draft = eventDraft?.id === String(row.customer.id) ? eventDraft : null
    return {
      disabled, mayEdit, mayEditPlans, mayAddPlan,
      targets: customerGoalManagementTargets(row.goal, p.defaultTargetSales),
      onOpen: open, onInfo: () => p.onInfo(row.customer),
      eventChecked: draft?.value ?? row.eventEligible, eventPending: !!eventDraft,
      onEvent: checked => { void updateEvent(row, checked) },
    }
  }
  const activeRow = popup && (p.rows.find(row => row.customer.id === popup.row.customer.id) ?? popup.row)
  const actionName = activeRow ? nameOf(activeRow.customer) : ''
  const inputs = { start:planStart, end, mayEditPlans, saving, setSaving, onSavePlan:p.onSavePlan, onCancelPlan:p.onCancelPlan }
  const period = [p.periodStart, p.periodEnd].filter(Boolean).map(shortDate).join('〜')

  return <section ref={rootRef} className={styles.root} data-customer-goal-management data-display={device}
    style={{
      '--mg-scale': activeZoom / 100,
      '--mg-sheet-width': `${sheetWidth}px`,
      '--mg-region-width': `${widths[0]}px`,
      '--mg-gap-shortfall': GOAL_MANAGEMENT_GAP_COLORS.shortfall,
      '--mg-gap-achieved': GOAL_MANAGEMENT_GAP_COLORS.achieved,
    } as CSSProperties}>
    <div className={styles.heading}>
      <div><h2>{p.castName}の目標・実績管理</h2><p>{period ? `抽出期間 ${period}の実来店` : '当月・先月・先々月の実来店'} · ⭐️付きの本指名は期間外も表示 · {p.rows.length}名</p></div>
      <div className={styles.controls}>
        <label>対象月 <input type="month" aria-label="目標・実績管理の対象月" value={p.month} min="2000-01" max="2199-12"
          disabled={disabled || modalBusy} onChange={e => { if (validGoalMonth(e.target.value)) p.setMonth(e.target.value) }}/></label>
        <label>表示倍率 <select aria-label="表示倍率" value={activeZoom} onChange={e => changeZoom(checkedZoom(Number(e.target.value)))}>
          {zooms.map(value => <option key={value} value={value}>{value}%</option>)}
        </select></label>
        {p.exportActions}
        {!!p.rows.length && p.loading && <span className={styles.muted} role="status">更新中…</span>}
      </div>
    </div>
    {notice && <p role="alert" className={styles.error}>{notice}</p>}
    {(p.error || p.plansError) && <div className={styles.error} role="alert">{[p.error, p.plansError].filter(Boolean).join(' · ')} <button type="button" disabled={disabled || p.loading} onClick={p.onReload}>再取得</button></div>}
    {p.loading && !p.rows.length && <p className={styles.muted} role="status">目標・実績を取得中…</p>}
    {!p.loading && !p.error && !p.rows.length && <p className={styles.empty}>抽出期間内に対象のお客様はいません</p>}
    {!!p.rows.length && (desktop ? <>
      <div className={styles.sheetTools}><span className={styles.muted}>横にスクロールして来店枠を確認できます</span><div>
        <button type="button" onClick={() => jump('start')}>← お客様・目標</button><button type="button" onClick={() => jump('visits')}>来店枠 →</button>
        <button type="button" onClick={() => jump('event')}>イベント欄 →</button>
      </div></div>
      <div ref={bindSheet} className={styles.sheetScroll} data-customer-scroll>
        <table className={styles.sheet} aria-label={`${monthLabel(p.month)}のお客様別目標・実績`}>
          <colgroup>{widths.map((width, index) => <col key={index} style={{width:`calc(${width}px * var(--mg-scale))`}}/>)}</colgroup>
          <thead>
            <tr><th className={styles.fixedHeader} colSpan={2} data-management-fixed>お客様</th><th colSpan={3}>来店・累計</th>
              <th colSpan={2}>目標</th><th colSpan={2}>実績</th><th colSpan={2}>目標との差分</th>
              <th rowSpan={2} className={styles.gutter} aria-hidden="true" data-management-jump="visits"/>
              {slotIndexes.map(index => <th key={index} colSpan={2}>{index + 1}回目</th>)}
              <th colSpan={2} data-management-jump="event">イベント・備考</th>
            </tr>
            <tr><th className={styles.fixedRegion}>お住まい</th><th className={styles.fixedName}>お客様名</th>
              <th>最終来店</th><th>累計売上</th><th>平均単価</th><th>目標売上</th><th>回数</th><th>売上実績</th><th>回数</th><th>売上差分</th><th>回数差</th>
              {slotIndexes.map(index => <Fragment key={index}><th>来店日</th><th>実績売上</th></Fragment>)}
              <th>案内可</th><th>備考</th>
            </tr>
          </thead>
          {groups.map(({region,rows}, index) => <Fragment key={region}>
            <tbody><tr><th colSpan={widths.length} className={styles.regionCell}>
              <button type="button" aria-expanded={!p.closedRegions.has(region)} aria-controls={`${groupId}-${index}`} onClick={() => p.onToggleRegion(region)}>
                <span className={styles.regionText}><span className={styles.chevron} aria-hidden="true">›</span><b>{region}</b><small>{rows.length}名</small></span>
              </button>
            </th></tr></tbody>
            <tbody id={`${groupId}-${index}`} hidden={p.closedRegions.has(region)}>
              {!p.closedRegions.has(region) && (rows.length ? rows.map(row => <SheetRow key={row.customer.id}
                row={row} plans={planByCustomer.get(String(row.customer.id)) ?? emptyPlans} controls={controlsFor(row)}/>) :
                <tr><td colSpan={widths.length} className={styles.empty}>対象のお客様はいません</td></tr>)}
            </tbody>
          </Fragment>)}
        </table>
      </div>
    </> : <div className={styles.groups}>
      {groups.map(({region,rows}, index) => <section key={region}>
        <button type="button" className={styles.groupHeading} aria-expanded={!p.closedRegions.has(region)} aria-controls={`${groupId}-${index}`} onClick={() => p.onToggleRegion(region)}>
          <b>{region}</b><span className={styles.groupCount}>{rows.length}名</span><span className={styles.chevron} aria-hidden="true">›</span>
        </button>
        <div id={`${groupId}-${index}`} hidden={p.closedRegions.has(region)} className={styles.groupCards}>
          {!p.closedRegions.has(region) && (rows.length ? rows.map(row => <MobileCard key={row.customer.id}
            row={row} plans={planByCustomer.get(String(row.customer.id)) ?? emptyPlans} controls={controlsFor(row)}/>) :
            <p className={styles.empty}>対象のお客様はいません</p>)}
        </div>
      </section>)}
    </div>)}
    {popup?.kind === 'manage' && activeRow && <GoalAndPlansEditor key={`${p.castId}:${p.month}:${activeRow.customer.id}`}
      row={activeRow} plans={planByCustomer.get(String(activeRow.customer.id)) ?? emptyPlans} month={p.month} castId={p.castId}
      canEdit={mayEdit} defaultTargetSales={p.defaultTargetSales} plansError={p.plansError} onSaveGoal={p.onSaveGoal} {...inputs} onClose={() => setPopup(null)}/>}
    {popup?.kind === 'plan' && activeRow && <PlanEditor row={activeRow} plan={popup.plan} {...inputs} onClose={() => setPopup(null)}/>}
    {popup?.kind === 'actual' && activeRow && <VisitDetails row={activeRow} visit={popup.visit} onClose={() => setPopup(null)}/>}
    {popup?.kind === 'actions' && activeRow && <CustomerGoalsOverlay title={`${actionName} · 操作`} onClose={() => setPopup(null)} busy={saving}><div className={styles.menuActions}>
      <button type="button" onClick={() => { setPopup(null); p.onInfo(activeRow.customer) }}>お客様情報</button>
      <button type="button" onClick={() => { setPopup(null); p.onLog(activeRow.customer) }}>記録・ログ</button>
      <button type="button" onClick={() => open('manage', activeRow)}>目標・予定</button>
      {p.canManage && <>
        <button type="button" disabled={saving} onClick={() => { setPopup(null); p.onRank(activeRow.customer) }}>ランク変更</button>
        <button type="button" disabled={saving} onClick={() => { void customerAction('star', activeRow.customer) }}>{activeRow.customer.is_starred ? '⭐️を外す' : '⭐️を登録'}</button>
        <button type="button" disabled={saving} onClick={() => { void customerAction('sever', activeRow.customer) }}>切れたにする</button>
      </>}
      {actionError && <p role="alert" className={styles.error}>{actionError}</p>}
    </div></CustomerGoalsOverlay>}
  </section>
}
