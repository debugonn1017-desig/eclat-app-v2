'use client'

import { useState, type FormEvent } from 'react'
import { C } from '@/lib/colors'
import type { PlannedVisit } from '@/types'
import { customerGoalManagementTargets, type CustomerGoalManagementRow, type GoalManagementVisit } from '@/lib/customerGoalManagement'
import { validateCustomerGoal, type CustomerGoalInput } from '@/lib/starCustomerGoals'
import type { ManagementPlanInput } from './CustomerGoalManagement'
import { actualSales, monthLabel, nameOf, shortDate, timeLabel, yen } from './CustomerGoalManagementFormat'
import CustomerGoalsOverlay from './CustomerGoalsOverlay'
import styles from './CustomerGoalManagement.module.css'

type PlanActions = {
  start: string
  end: string
  mayEditPlans: boolean
  saving: boolean
  setSaving: (busy: boolean) => void
  onSavePlan: (customerId: string, input: ManagementPlanInput, plan?: PlannedVisit) => Promise<unknown>
  onCancelPlan: (plan: PlannedVisit) => Promise<unknown>
}

const readable = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback
const numberOrNull = (value: string) => value.trim() === '' ? null : Number(value)

export function PlanEditor({ row, plan, start, end, mayEditPlans, saving, setSaving, onSavePlan, onCancelPlan, onClose }: PlanActions & {
  row: CustomerGoalManagementRow
  plan?: PlannedVisit
  onClose: () => void
}) {
  const [date, setDate] = useState(plan?.planned_date || (start <= end ? start : ''))
  const [time, setTime] = useState(timeLabel(plan?.planned_time))
  const [partySize, setPartySize] = useState(plan?.party_size?.toString() || '')
  const [douhan, setDouhan] = useState(plan?.has_douhan ?? false)
  const [vipRoom, setVipRoom] = useState(plan?.has_vip_room ?? false)
  const [memo, setMemo] = useState(plan?.memo || '')
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState<'discard' | 'cancel' | null>(null)
  const dirty = date !== (plan?.planned_date || (start <= end ? start : '')) || time !== timeLabel(plan?.planned_time)
    || partySize !== (plan?.party_size?.toString() || '') || douhan !== (plan?.has_douhan ?? false) || memo !== (plan?.memo || '')
    || vipRoom !== (plan?.has_vip_room ?? false)
  const canSave = mayEditPlans && start <= end
  const close = () => { if (!saving) { if (dirty) setConfirm('discard'); else onClose() } }
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving || !canSave) return
    const count = numberOrNull(partySize)
    if (date < start || date > end || (count !== null && (!Number.isSafeInteger(count) || count < 1 || count > 999))) {
      setError('対象月の日付と人数を確認してください。')
      return
    }
    setError(''); setSaving(true)
    try {
      await onSavePlan(String(row.customer.id), {planned_date:date, planned_time:time || null, party_size:count, has_douhan:douhan, has_vip_room:vipRoom, memo:memo.trim() || null}, plan)
      onClose()
    } catch (e) { setError(readable(e, '来店予定を保存できませんでした。')) }
    finally { setSaving(false) }
  }
  const cancel = async () => {
    if (!plan || !mayEditPlans || saving) return
    setError(''); setSaving(true)
    try { await onCancelPlan(plan); onClose() }
    catch (e) { setError(readable(e, '来店予定を取り消せませんでした。')) }
    finally { setSaving(false) }
  }
  return <CustomerGoalsOverlay title={`${nameOf(row.customer)} · 来店予定${plan ? 'の編集' : 'の登録'}`} onClose={close} busy={saving}>
    <form className={styles.form} onSubmit={event => {void save(event)}}>
      <p className={styles.muted}>保存・取り消しは、既存の「来店予定」にも反映されます。</p>
      {!canSave && <p className={styles.error} role="status">{mayEditPlans ? 'この月は新しい来店日を選べません。' : '来店予定を編集できません。'}</p>}
      <div className={styles.fields}>
        <label>来店予定日<input type="date" value={date} min={start} max={end} required disabled={saving || !canSave} onChange={e=>setDate(e.target.value)}/></label>
        <label>時刻<input type="time" value={time} disabled={saving || !canSave} onChange={e=>setTime(e.target.value)}/></label>
        <label>人数<input type="number" inputMode="numeric" min={1} max={999} step={1} value={partySize} disabled={saving || !canSave} onChange={e=>setPartySize(e.target.value)}/></label>
        <label className={styles.formCheck}><input type="checkbox" checked={douhan} disabled={saving || !canSave} onChange={e=>setDouhan(e.target.checked)}/>同伴予定</label>
        <label className={styles.formCheck} style={{color:C.vipRoomInk}}><input type="checkbox" checked={vipRoom} disabled={saving || !canSave} style={{accentColor:C.vipRoomInk}} onChange={e=>setVipRoom(e.target.checked)}/>VIPルーム</label>
      </div>
      <label>予定メモ<textarea value={memo} rows={3} maxLength={2000} disabled={saving || !canSave} onChange={e=>setMemo(e.target.value)}/></label>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {confirm ? <div className={styles.confirm} role="alert">
        <p>{confirm === 'cancel' ? 'この予定を取り消しますか？' : '入力を破棄して閉じますか？'}</p>
        <div className={styles.formActions}>
          <button type="button" disabled={saving} onClick={() => setConfirm(null)}>戻る</button>
          {confirm === 'cancel' ? <button type="button" disabled={saving} onClick={() => {void cancel()}}>取り消しを確定</button> :
            <button type="button" onClick={onClose}>破棄する</button>}
        </div>
      </div> : <div className={styles.formActions}>
        {plan && mayEditPlans && <button type="button" disabled={saving} onClick={() => setConfirm('cancel')}>予定を取り消す</button>}
        <button type="button" disabled={saving} onClick={close}>戻る</button>
        <button type="submit" className={styles.primary} disabled={saving || !canSave || (!!plan && !dirty)}>{saving ? '保存中…' : '予定を保存'}</button>
      </div>}
    </form>
  </CustomerGoalsOverlay>
}

export function VisitDetails({ row, visit, onClose }: {row:CustomerGoalManagementRow; visit?:GoalManagementVisit; onClose:()=>void}) {
  const selected = visit ? [visit] : row.visits
  return <CustomerGoalsOverlay title={`${nameOf(row.customer)} · 来店実績`} onClose={onClose}>
    <div className={styles.editorStack}>
      <p><b>{row.visits.length}回 · {yen(actualSales(row))}</b><span className={styles.muted}>　対象月の合計</span></p>
      {!selected.length && <p className={styles.muted}>この月の実来店はありません</p>}
      {selected.map(record => <article key={record.id} className={styles.detailCard}>
        <header><strong>{shortDate(record.visit_date)} {timeLabel(record.visit_time)}</strong><b>{yen(Number(record.amount_spent || 0))}</b></header>
        <dl className={styles.detailGrid}>
          <div><dt>指名</dt><dd>{record.nomination_status_at_visit || '未記録'}</dd></div>
          <div><dt>人数 / 卓番</dt><dd>{record.party_size ? `${record.party_size}名` : '—'} / {record.table_number || '—'}</dd></div>
          <div><dt>同伴</dt><dd>{record.has_douhan ? 'あり' : 'なし'}</dd></div>
          <div><dt>アフター</dt><dd>{record.has_after ? 'あり' : 'なし'}</dd></div>
          {record.companion_honshimei && <div><dt>お連れ様の本指名</dt><dd>{record.companion_honshimei}</dd></div>}
          {record.companion_banai && <div><dt>お連れ様の場内</dt><dd>{record.companion_banai}</dd></div>}
        </dl>
        {record.memo && <p className={styles.visitMemo}>{record.memo}</p>}
      </article>)}
    </div>
  </CustomerGoalsOverlay>
}

export function GoalAndPlansEditor({ row, plans, month, castId, canEdit, defaultTargetSales, plansError, onSaveGoal, onClose, ...planActions }: PlanActions & {
  row: CustomerGoalManagementRow
  plans: readonly PlannedVisit[]
  month: string
  castId: string
  canEdit: boolean
  defaultTargetSales?: number | null
  plansError?: string | null
  onSaveGoal: (input: CustomerGoalInput) => Promise<unknown>
  onClose: () => void
}) {
  const [source, setSource] = useState(() => {
    const initial = customerGoalManagementTargets(row.goal, defaultTargetSales)
    return { sales: initial.target_sales?.toString() ?? '', visits: initial.target_visits?.toString() ?? '',
      note: row.goal?.note ?? '', revision: row.goal?.revision ?? 0 }
  })
  const [sales, setSales] = useState(source.sales)
  const [visits, setVisits] = useState(source.visits)
  const [note, setNote] = useState(source.note)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState(false)
  const [selectedPlan, setSelectedPlan] = useState<false | { existing?: PlannedVisit }>(false)
  const [selectedVisit, setSelectedVisit] = useState<GoalManagementVisit | null>(null)
  const { saving, setSaving, start, end, mayEditPlans } = planActions
  const dirty = sales !== source.sales || visits !== source.visits || note !== source.note
  const canSave = dirty || source.revision === 0
  const canAdd = mayEditPlans && start <= end
  const goalSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving || !canEdit || !canSave) return
    const input = {castId, customerId:String(row.customer.id), month, targetSales:numberOrNull(sales), targetVisits:numberOrNull(visits),
      note:note.trim(), expectedRevision:source.revision}
    const invalid = validateCustomerGoal(input)
    if (invalid) { setError(invalid); return }
    setSaving(true); setError(''); setNotice('')
    try {
      await onSaveGoal(input)
      setSource({sales, visits, note:input.note, revision:source.revision + 1})
      setNote(input.note)
      setNotice('目標を保存しました')
    } catch (e) { setError(readable(e, '目標を保存できませんでした。')) }
    finally { setSaving(false) }
  }
  const close = () => { if (!saving) { if (dirty) setDiscard(true); else onClose() } }
  if (selectedPlan) return <PlanEditor row={row} plan={selectedPlan.existing} {...planActions} onClose={() => setSelectedPlan(false)}/>
  if (selectedVisit) return <VisitDetails row={row} visit={selectedVisit} onClose={() => setSelectedVisit(null)}/>
  const goalVisits = row.goal?.revision === source.revision ? row.goal.target_visits ?? 0 : numberOrNull(source.visits) ?? 0
  const unscheduled = Math.max(0, goalVisits - row.visits.length - plans.length)
  const unplannedCount = Math.min(4, unscheduled)
  return <CustomerGoalsOverlay title={`${nameOf(row.customer)} · 目標と予定`} onClose={close} busy={saving}>
    <div className={styles.editorStack}>
      <form className={styles.form} onSubmit={event => {void goalSave(event)}}>
        <h3>当月の目標 <small>{monthLabel(month)}{source.revision === 0 ? ' · 初期値' : ''}</small></h3>
        <div className={styles.fields}>
          <label>目標売上（円）<input inputMode="numeric" type="number" step={1} min={0} max={99999999} value={sales} disabled={!canEdit || saving} onChange={e=>setSales(e.target.value)}/></label>
          <label>目標来店回数<input inputMode="numeric" type="number" step={1} min={0} max={999} value={visits} disabled={!canEdit || saving} onChange={e=>setVisits(e.target.value)}/></label>
        </div>
        <label>備考<textarea rows={3} maxLength={2000} value={note} disabled={!canEdit || saving} onChange={e=>setNote(e.target.value)}/></label>
        {error && <p className={styles.error} role="alert">{error}</p>}
        {notice && <p className={styles.success} role="status">{notice}</p>}
        {discard ? <div className={styles.confirm} role="alert"><p>入力を破棄して閉じますか？</p><div className={styles.formActions}>
          <button type="button" onClick={()=>setDiscard(false)}>編集を続ける</button><button type="button" onClick={onClose}>破棄する</button>
        </div></div> : canEdit && <div className={styles.formActions}>
          <button type="submit" className={styles.primary} disabled={saving || !canSave}>{saving ? '保存中…' : '目標を保存'}</button>
        </div>}
      </form>
      <section className={styles.editorStack}>
        <div><h3>当月の来店・予定</h3><p className={styles.muted}>
          実来店 {row.visits.length}回 ｜ 予定 {plansError ? '—' : `${plans.length}件`} ｜ 日程未定 {plansError ? '—' : `${unscheduled}回`}
        </p></div>
        {plansError && <p className={styles.error} role="alert">{plansError}</p>}
        {row.visits.map((visit,index)=><div key={visit.id} className={`${styles.record} ${styles.actualStatus}`}>
          <div><strong>{index + 1}回目　{shortDate(visit.visit_date)} <small>来店済み</small></strong><span>{yen(Number(visit.amount_spent || 0))}</span></div>
          <button type="button" disabled={saving} onClick={()=>setSelectedVisit(visit)}>実績を見る</button>
        </div>)}
        {plans.map((plan,index)=><div key={plan.id} className={`${styles.record} ${styles.planStatus}`}>
          <div><strong>{row.visits.length + index + 1}回目　{shortDate(plan.planned_date)} {timeLabel(plan.planned_time)} <small>予定あり</small>
            {plan.has_vip_room && <small style={{background:C.vipRoomBg,color:C.vipRoomInk}}>VIPルーム</small>}</strong>
            {plan.memo && <span>{plan.memo}</span>}</div>
          {mayEditPlans && <button type="button" disabled={saving} onClick={()=>setSelectedPlan({existing:plan})}>編集・取り消し</button>}
        </div>)}
        {!plansError && Array.from({length:unplannedCount},(_,index)=><div key={index} className={styles.record}>
          <div><strong>{row.visits.length + plans.length + index + 1}回目　日程未定</strong></div>
          {canAdd && <button type="button" disabled={saving} onClick={()=>setSelectedPlan({})}>日程を入れる</button>}
        </div>)}
        {!plansError && unscheduled > unplannedCount && <p className={styles.muted}>ほか日程未定 {unscheduled - unplannedCount}回</p>}
        {!row.visits.length && !plans.length && !unscheduled && !plansError && <p className={styles.muted}>当月の来店・予定はありません。</p>}
        {canAdd && !unscheduled && <div className={styles.formActions}>
          <button type="button" disabled={saving} onClick={()=>setSelectedPlan({})}>＋ 来店予定を追加</button>
        </div>}
      </section>
    </div>
  </CustomerGoalsOverlay>
}
