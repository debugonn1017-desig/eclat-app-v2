'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { businessDateJST } from '@/lib/dateUtils'
import type { PlannedVisitCalendarItem } from '@/lib/plannedVisitCalendar'
import CustomerGoalsOverlay from './CustomerGoalsOverlay'
import styles from './PlannedVisitCreateDialog.module.css'

type GroupedPlan = PlannedVisitCalendarItem & { group: NonNullable<PlannedVisitCalendarItem['group']> }

type Props = {
  destination: PlannedVisitCalendarItem
  onBack: () => void
  onConflict: () => void
  onMoved: () => void
}

type Lookup = { key: string; plans: PlannedVisitCalendarItem[]; error?: string }

function clockTime(plan: PlannedVisitCalendarItem) {
  const time = plan.planned_time?.match(/^\d{1,2}:\d{2}/)?.[0]
  return time ?? '時刻未定'
}

function displayDate(date: string) {
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`
}

function totalLabel(total: number | null) {
  return total === null ? '未定' : `${total}名`
}

function customerLabel(plan: GroupedPlan) {
  return `${plan.customer_name || '名前未登録'}（${plan.cast_name || '担当未設定'}）`
}

export default function PlannedVisitGroupMoveDialog({ destination, onBack, onConflict, onMoved }: Props) {
  const [sourceDate, setSourceDate] = useState(destination.planned_date)
  const [lookup, setLookup] = useState<Lookup | null>(null)
  const [lookupRevision, setLookupRevision] = useState(0)
  const [selectedId, setSelectedId] = useState('')
  const [sourceTotal, setSourceTotal] = useState('')
  const [destinationTotal, setDestinationTotal] = useState('')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const currentDay = businessDateJST()
  const dateIsValid = /^\d{4}-\d{2}-\d{2}$/.test(sourceDate) && sourceDate >= currentDay
  const lookupMonth = dateIsValid ? sourceDate.slice(0, 7) : ''
  const lookupKey = `${lookupMonth}:${lookupRevision}`
  const currentLookup = lookup?.key === lookupKey ? lookup : null
  const loading = Boolean(lookupMonth && !currentLookup)
  const destinationMembers = destination.group?.members ?? [destination]
  const destinationIds = new Set(destinationMembers.map(member => member.customer_id))
  const currentDestinationTotal = destination.group ? destination.group.party_size : destination.party_size
  const candidates = (currentLookup?.plans ?? []).filter((plan): plan is GroupedPlan => (
    plan.planned_date === sourceDate && Boolean(plan.group?.updated_at)
    && plan.group?.id !== destination.group?.id && !destinationIds.has(plan.customer_id)
  ))
  const sourceGroups = new Map<string, GroupedPlan[]>()
  for (const candidate of candidates) {
    const members = sourceGroups.get(candidate.group.id)
    if (members) members.push(candidate)
    else sourceGroups.set(candidate.group.id, [candidate])
  }
  const selected = candidates.find(plan => String(plan.id) === selectedId)
  const minimumSource = selected?.group.members.filter(member => member.id !== selected.id).length ?? 0
  const minimumDestination = destinationIds.size + 1

  useEffect(() => {
    if (!lookupMonth) return
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(`/api/planned-visits?calendar=1&month=${encodeURIComponent(lookupMonth)}`, {
          cache: 'no-store', signal: controller.signal,
        })
        const data = await response.json().catch(() => null)
        if (!response.ok || !Array.isArray(data)) throw new Error('元の組の来店予定を取得できませんでした。')
        if (!controller.signal.aborted) setLookup({ key: lookupKey, plans: data })
      } catch (cause) {
        if (!controller.signal.aborted) setLookup({ key: lookupKey, plans: [],
          error: cause instanceof Error ? cause.message : '元の組の来店予定を取得できませんでした。' })
      }
    }
    void load()
    return () => controller.abort()
  }, [lookupKey, lookupMonth])

  function chooseMember(id: string) {
    const candidate = candidates.find(plan => String(plan.id) === id)
    setSelectedId(id)
    setError('')
    if (candidate) {
      const remaining = candidate.group.members.filter(member => member.id !== candidate.id).length
      const sourceSize = candidate.group.party_size
      setSourceTotal(sourceSize === null ? '' : String(Math.max(remaining, sourceSize - 1)))
      setDestinationTotal(currentDestinationTotal === null ? '' : String(Math.max(minimumDestination, currentDestinationTotal + 1)))
    }
  }

  async function move(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected || saving.current || conflict || sourceDate < businessDateJST()) return
    const sourceSize = sourceTotal === '' ? null : Number(sourceTotal)
    const destinationSize = destinationTotal === '' ? null : Number(destinationTotal)
    if ((sourceSize !== null && (!Number.isInteger(sourceSize) || sourceSize < minimumSource || sourceSize > 999))
      || (destinationSize !== null && (!Number.isInteger(destinationSize) || destinationSize < minimumDestination || destinationSize > 999))) {
      setError('両方の組の合計人数を確認してください。')
      return
    }

    saving.current = true
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/planned-visits/group/move', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          member_id: selected.id,
          expected_member_updated_at: selected.updated_at,
          source_group_id: selected.group.id,
          expected_source_group_updated_at: selected.group.updated_at,
          destination_id: destination.id,
          expected_destination_updated_at: destination.updated_at,
          source_party_size: sourceSize,
          destination_party_size: destinationSize,
        }),
      })
      if (!response.ok) {
        const data = await response.json().catch(() => null)
        if (response.status === 409) {
          setConflict(true)
          onConflict()
        }
        throw new Error(typeof data?.error === 'string' ? data.error : 'お客様を移動できませんでした。')
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'お客様を移動できませんでした。')
      saving.current = false
      setBusy(false)
      return
    }
    onMoved()
  }

  return (
    <CustomerGoalsOverlay title="別の組のお客様を移す" onClose={onBack} closeLabel="編集に戻る" busy={busy}>
      <form className={styles.form} onSubmit={move}>
        <div className={styles.moveSummary}>
          <strong>移動先　{displayDate(destination.planned_date)} {clockTime(destination)}</strong>
          <span>{destinationMembers.map(member => member.customer_name || '名前未登録').join('、')}</span>
        </div>

        <label className={styles.field}>
          元の組の来店日
          <input type="date" required min={currentDay} value={sourceDate} disabled={busy || conflict} onChange={event => {
            setSourceDate(event.target.value)
            setSelectedId('')
            setError('')
          }} />
        </label>

        {loading && <p className={styles.pickerStatus} role="status">元の組を確認中…</p>}
        {currentLookup?.error && <div className={styles.pickerActions}>
          <p className={styles.error} role="alert">{currentLookup.error}</p>
          <button type="button" className={styles.inlineAction} disabled={busy} onClick={() => setLookupRevision(value => value + 1)}>再取得</button>
        </div>}
        {currentLookup && !currentLookup.error && (candidates.length > 0 ? (
          <label className={styles.field}>
            移すお客様
            <select value={selectedId} disabled={busy || conflict} onChange={event => chooseMember(event.target.value)}>
              <option value="">お客様を選択</option>
              {[...sourceGroups.values()].map(group => (
                <optgroup key={group[0].group.id} label={`${clockTime(group[0])}　${group[0].group.members.map(member => member.customer_name || '名前未登録').join('、')}`}>
                  {group.map(plan => <option key={plan.id} value={plan.id}>{customerLabel(plan)}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
        ) : <p className={styles.pickerStatus} role="status">この日に移せるお客様はいません。元の組の来店日を確認してください。</p>)}

        {selected && <>
          <div className={styles.moveSummary}>
            <strong>元の組　{displayDate(selected.planned_date)} {clockTime(selected)}</strong>
            <span>{selected.group.members.map(member => member.customer_name || '名前未登録').join('、')}</span>
          </div>
          <div className={styles.grid}>
            <label className={styles.field}>
              元の組の合計人数
              <input type="number" min={minimumSource} max={999} inputMode="numeric" placeholder="未定"
                value={sourceTotal} disabled={busy || conflict} onChange={event => setSourceTotal(event.target.value)} />
              <small>現在 {totalLabel(selected.group.party_size)}</small>
            </label>
            <label className={styles.field}>
              移動先の合計人数
              <input type="number" min={minimumDestination} max={999} inputMode="numeric" placeholder="未定"
                value={destinationTotal} disabled={busy || conflict} onChange={event => setDestinationTotal(event.target.value)} />
              <small>現在 {totalLabel(currentDestinationTotal)}</small>
            </label>
          </div>
        </>}

        {error && <p className={styles.error} role="alert">{error}</p>}
        {conflict && <p className={styles.pickerStatus}>来店予定を開き直すと最新の内容を確認できます。</p>}
        <footer className={styles.footer}>
          <button type="submit" disabled={!selected || busy || conflict}>{busy ? '移動中…' : '移動して人数を保存'}</button>
        </footer>
      </form>
    </CustomerGoalsOverlay>
  )
}
