'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { businessDateJST } from '@/lib/dateUtils'
import { C } from '@/lib/colors'
import type { PlannedVisitCalendarItem } from '@/lib/plannedVisitCalendar'
import CustomerGoalsOverlay from './CustomerGoalsOverlay'
import PlannedVisitGroupMoveDialog from './PlannedVisitGroupMoveDialog'
import PlannedVisitCustomerPicker, {
  plannedVisitCustomerName,
  type PlannedVisitCastOption,
  type PlannedVisitCustomerOption,
  type PlannedVisitCustomerRegistration,
  type PlannedVisitPerson,
} from './PlannedVisitCustomerPicker'
import styles from './PlannedVisitCreateDialog.module.css'

type Props = {
  date: string
  castOptions: readonly PlannedVisitCastOption[]
  initialCastName: string
  plan?: PlannedVisitCalendarItem
  onClose: () => void
  onSaved: (result: { date: string; castName: string; action?: '移動' }) => void
  onCancelled?: () => void
}

type PersonDraft = { key: number; person: PlannedVisitPerson }

type PlanLookup = {
  key: string
  plans: PlannedVisitCalendarItem[]
  error?: string
}

function inputTime(value: string | null | undefined) {
  const match = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/.exec(value?.trim() ?? '')
  return match && Number(match[1]) < 24 ? `${match[1].padStart(2, '0')}:${match[2]}` : ''
}

const emptyPerson: PlannedVisitPerson = { castId: '', customer: null }

export default function PlannedVisitCreateDialog({ date, castOptions, initialCastName, plan, onClose, onSaved, onCancelled }: Props) {
  const group = plan?.group
  const originalTime = inputTime(plan?.planned_time)
  const originalSize = group ? group.party_size : plan?.party_size
  const [plannedDate, setPlannedDate] = useState(plan?.planned_date ?? date)
  const [primary, setPrimary] = useState<PlannedVisitPerson>(
    () => ({ castId: castOptions.find(cast => cast.cast_name === initialCastName)?.id ?? '', customer: null }),
  )
  const [additional, setAdditional] = useState<PersonDraft[]>([])
  const [lookup, setLookup] = useState<PlanLookup | null>(null)
  const [lookupRevision, setLookupRevision] = useState(0)
  const [time, setTime] = useState(originalTime)
  const [partySize, setPartySize] = useState(String(originalSize ?? ''))
  const [hasDouhan, setHasDouhan] = useState(Boolean(plan?.has_douhan))
  const [vipRoomDraft, setVipRoomDraft] = useState<boolean | null>(null)
  const [memo, setMemo] = useState(plan?.memo ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [needsRefresh, setNeedsRefresh] = useState(false)
  const [confirmingCancellation, setConfirmingCancellation] = useState(false)
  const [movingMember, setMovingMember] = useState(false)
  const saving = useRef(false)
  const nextPersonKey = useRef(0)
  const confirmBackButton = useRef<HTMLButtonElement>(null)
  const cancelPlanButton = useRef<HTMLButtonElement>(null)
  const wasConfirming = useRef(false)
  const moveMemberButton = useRef<HTMLButtonElement>(null)
  const returningFromMove = useRef(false)
  const isGroup = Boolean(group || additional.length)
  const addedPeople = [...(!plan ? [primary] : []), ...additional.map(entry => entry.person)]
  const checkExisting = additional.length > 0 && addedPeople.some(person => person.customer)
  const month = plannedDate.slice(0, 7)
  const lookupKey = checkExisting && month ? `${month}:${lookupRevision}` : ''
  const currentLookup = lookup?.key === lookupKey ? lookup : null
  const existingLoading = Boolean(lookupKey && !currentLookup)
  const existingPlans = currentLookup?.plans.filter(item => item.planned_date === plannedDate) ?? []
  const groupMembers = group?.members ?? (plan ? [plan] : [])
  const usedIds = new Set(groupMembers.map(member => member.customer_id))
  const castName = castOptions.find(cast => cast.id === primary.castId)?.cast_name ?? ''
  const anchorName = plan?.customer_name || (primary.customer && plannedVisitCustomerName(primary.customer))
  const people = partySize === '' ? null : Number(partySize)
  const distinctPeople = new Set([...usedIds, ...addedPeople.flatMap(person => person.customer ? [String(person.customer.id)] : [])])
  const existingForPerson = (person: PlannedVisitPerson) =>
    existingPlans.filter(item => item.customer_id === String(person.customer?.id))
  const linkedPlan = (person: PlannedVisitPerson) => existingForPerson(person).find(item => (
    !item.group && item.id === person.existingPlan?.id && item.updated_at === person.existingPlan.updated_at
  ))
  const linkedPrimary = !plan && isGroup ? linkedPlan(primary) : undefined
  const hasVipRoom = vipRoomDraft ?? Boolean(linkedPrimary?.has_vip_room ?? plan?.has_vip_room)
  const fields = {
    planned_date: plannedDate,
    planned_time: time || null,
    party_size: people,
    has_douhan: hasDouhan,
    has_vip_room: hasVipRoom,
    memo: memo.trim() || null,
  }
  const changes = plan ? {
    ...(fields.planned_date !== plan.planned_date ? { planned_date: fields.planned_date } : {}),
    ...(time !== originalTime ? { planned_time: fields.planned_time } : {}),
    ...(people !== originalSize ? { party_size: people } : {}),
    ...(hasDouhan !== Boolean(plan.has_douhan) ? { has_douhan: hasDouhan } : {}),
    ...(hasVipRoom !== Boolean(plan.has_vip_room) ? { has_vip_room: hasVipRoom } : {}),
    ...(fields.memo !== (plan.memo?.trim() || null) ? { memo: fields.memo } : {}),
  } : {}
  const hasChanges = Object.keys(changes).length > 0
  const hasUnsavedEdits = hasChanges || additional.length > 0
  const hasSelectedPeople = addedPeople.every(person => person.castId && person.customer)
  const linkIsReady = addedPeople.every(person => {
    if (!isGroup) return true
    return person.existingPlan ? Boolean(linkedPlan(person)) : existingForPerson(person).length === 0
  })
  const canSave = plannedDate && hasSelectedPeople && linkIsReady && !existingLoading && !currentLookup?.error
    && (!plan || hasChanges || additional.length > 0)

  useEffect(() => {
    if (confirmingCancellation) confirmBackButton.current?.focus()
    else if (wasConfirming.current) cancelPlanButton.current?.focus()
    wasConfirming.current = confirmingCancellation
  }, [confirmingCancellation])

  useEffect(() => {
    if (!movingMember && returningFromMove.current) {
      moveMemberButton.current?.focus({ preventScroll: true })
      returningFromMove.current = false
    }
  }, [movingMember])

  useEffect(() => {
    if (!lookupKey) return
    const controller = new AbortController()
    async function loadPlans() {
      try {
        const response = await fetch(`/api/planned-visits?calendar=1&month=${encodeURIComponent(month)}`, {
          cache: 'no-store', signal: controller.signal,
        })
        const data = await response.json().catch(() => null)
        if (!response.ok || !Array.isArray(data)) throw new Error('同じ日の予定を取得できませんでした。')
        if (!controller.signal.aborted) setLookup({ key: lookupKey, plans: data })
      } catch (cause) {
        if (controller.signal.aborted) return
        setLookup({
          key: lookupKey, plans: [],
          error: cause instanceof Error ? cause.message : '同じ日の予定を取得できませんでした。',
        })
      }
    }
    void loadPlans()
    return () => controller.abort()
  }, [lookupKey, month])

  async function createCustomer(registration: PlannedVisitCustomerRegistration): Promise<PlannedVisitCustomerOption> {
    if (saving.current) throw new Error('保存中です。')
    saving.current = true
    setBusy(true)
    try {
      const response = await fetch('/api/customers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(registration),
      })
      const customer = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(typeof customer?.error === 'string' ? customer.error : 'お客様を登録できませんでした。')
      }
      const id = Number(customer?.id)
      if (!Number.isSafeInteger(id) || id < 1 || customer?.cast_name !== registration.cast_name) {
        throw new Error('登録内容を確認できませんでした。お客様を検索して確認してください。')
      }
      return { ...customer, id }
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  async function saveRequest(payload: Record<string, unknown>, fallback: string, saveGroup = false) {
    if (saving.current || needsRefresh) return false
    saving.current = true
    setBusy(true)
    setError('')
    try {
      const path = saveGroup ? '/api/planned-visits/group'
        : plan ? `/api/planned-visits/${plan.id}?calendar=1` : '/api/planned-visits?calendar=1'
      const response = await fetch(path, {
        method: plan && !saveGroup ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(saveGroup ? {
          anchor_id: plan?.id ?? null, expected_updated_at: plan?.updated_at ?? null, ...payload,
        } : plan ? { ...payload, expected_updated_at: plan.updated_at } : payload),
      })
      if (!response.ok) {
        const data = await response.json().catch(() => null)
        if (response.status === 409 && plan && data?.code !== 'existing_plan_required') {
          setNeedsRefresh(true)
          throw new Error('来店予定が変更されています。画面を閉じて、最新の予定を開き直してください。')
        }
        if (response.status === 409 && saveGroup) setLookupRevision(value => value + 1)
        throw new Error(typeof data?.error === 'string' ? data.error : fallback)
      }
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback)
      saving.current = false
      setBusy(false)
      return false
    }
  }

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving.current || needsRefresh) return
    if (!plannedDate || plannedDate < businessDateJST()) {
      setError('来店日は本営業日以降を選んでください。')
      return
    }
    if (!canSave) return
    if ((isGroup || !plan || 'party_size' in changes) && people !== null && (!Number.isInteger(people) || people < 1 || people > 999)) {
      setError('人数は1〜999の整数を入力してください。')
      return
    }
    if (isGroup && people !== null && people < distinctPeople.size) {
      setError('合計人数には、同じ組に登録するお客様の人数以上を入力してください。')
      return
    }

    if (isGroup) {
      const members = addedPeople.map(person => {
        const linked = linkedPlan(person)
        return {
          customer_id: person.customer!.id,
          cast_id: person.castId,
          ...(linked ? { existing_plan_id: linked.id, expected_updated_at: linked.updated_at } : {}),
        }
      })
      const saved = await saveRequest({
        ...fields,
        has_douhan: plan && hasDouhan === Boolean(plan.has_douhan) ? plan.has_douhan : hasDouhan,
        has_vip_room: linkedPrimary && vipRoomDraft === null ? undefined : hasVipRoom,
        members,
      }, '同じ組の来店予定を保存できませんでした。', true)
      if (saved) onSaved({ date: plannedDate, castName: plan?.cast_name ?? castName })
      return
    }

    if (plan) {
      if (await saveRequest(changes, '来店予定の変更を保存できませんでした。')) {
        onSaved({ date: plannedDate, castName: plan.cast_name })
      }
      return
    }
    if (!primary.customer || primary.customer.cast_name !== castName) return
    const saved = await saveRequest({
      customer_id: primary.customer.id, cast_id: primary.castId, ...fields,
    }, '来店予定を登録できませんでした。')
    if (saved) onSaved({ date: plannedDate, castName })
  }

  async function cancelPlan() {
    if (plan && await saveRequest({ status: 'キャンセル' }, '来店予定をキャンセルできませんでした。', Boolean(group))) {
      (onCancelled ?? onClose)()
    }
  }

  function backToEditor() {
    if (!needsRefresh) setError('')
    setConfirmingCancellation(false)
  }

  function picker(person: PlannedVisitPerson, onChange: (value: PlannedVisitPerson) => void, others: readonly PlannedVisitPerson[]) {
    const excluded = new Set(usedIds)
    for (const other of others) {
      if (other.customer) excluded.add(String(other.customer.id))
    }
    return <PlannedVisitCustomerPicker castOptions={castOptions} value={person} onChange={onChange}
      onCreate={createCustomer} excludedCustomerIds={excluded} existingPlans={existingPlans}
      checkExisting={isGroup} existingLoading={existingLoading} disabled={busy} />
  }

  const planIdentity = plan && (group
    ? <ul className={styles.attendeesList} aria-label="同じ組のお客様">
      {groupMembers.map(member => <li key={member.id}>
        <strong>{member.customer_name || '名前未登録'}</strong>
        <span>{member.cast_name || '担当未設定'}</span>
      </li>)}
    </ul>
    : <dl className={styles.identity}>
      <div><dt>お客様名</dt><dd>{plan.customer_name || '名前未登録'}</dd></div>
      <div><dt>担当キャスト</dt><dd>{plan.cast_name || '担当未設定'}</dd></div>
    </dl>)
  const errorMessage = error && <p className={styles.error} role="alert">{error}</p>

  if (movingMember && plan) {
    return <PlannedVisitGroupMoveDialog destination={plan}
      onBack={() => { returningFromMove.current = true; setMovingMember(false) }}
      onConflict={() => {
        setNeedsRefresh(true)
        setError('画面を閉じて、最新の来店予定を開き直してください。')
      }}
      onMoved={() => onSaved({ date: plan.planned_date, castName: plan.cast_name, action: '移動' })} />
  }

  if (confirmingCancellation) {
    return <CustomerGoalsOverlay title={group ? '組の来店予定のキャンセル' : '来店予定のキャンセル'} onClose={backToEditor} busy={busy}>
      <div className={styles.form}>
        {planIdentity}
        <p className={styles.confirmMessage}>
          {plan?.planned_date.replaceAll('-', '/')}{group ? 'の同じ組の予定をまとめてキャンセルしますか？' : 'の予定をキャンセルしますか？'}
        </p>
        {errorMessage}
        <footer className={styles.footer}>
          <button type="button" ref={confirmBackButton} className={styles.secondary} disabled={busy} onClick={backToEditor}>
            編集に戻る
          </button>
          <button type="button" className={styles.danger} disabled={busy || needsRefresh} onClick={() => void cancelPlan()}>
            {busy ? 'キャンセル中…' : group ? '組の予定をキャンセルする' : '予定をキャンセルする'}
          </button>
        </footer>
      </div>
    </CustomerGoalsOverlay>
  }

  return (
    <CustomerGoalsOverlay title={plan ? '来店予定を編集' : '来店予定を登録'} onClose={onClose} busy={busy}>
      <form className={styles.form} onSubmit={register}>
        {planIdentity}
        <label className={styles.field}>
          来店日
          <input type="date" required min={businessDateJST()} value={plannedDate} disabled={busy}
            onChange={event => setPlannedDate(event.target.value)} />
        </label>

        {!plan && picker(primary, setPrimary, additional.map(entry => entry.person))}
        {additional.map(({ key, person }, index) => (
          <fieldset className={styles.additionalPerson} key={key}>
            <legend>同じ組のお客様 {index + 1}</legend>
            <button type="button" className={styles.inlineAction} disabled={busy} onClick={() =>
              setAdditional(current => current.filter(entry => entry.key !== key))
            }>追加を取り消す</button>
            {picker(person, updated => setAdditional(current => current.map(entry => entry.key === key ? { key, person: updated } : entry)),
              [...(!plan ? [primary] : []), ...additional.filter(entry => entry.key !== key).map(entry => entry.person)])}
          </fieldset>
        ))}
        <div className={styles.pickerActions}>
          {addedPeople.length < 99 && (
            <button type="button" className={styles.inlineAction} disabled={busy} onClick={() => {
              const key = nextPersonKey.current++
              setAdditional(current => [...current, { key, person: emptyPerson }])
            }}>＋ 同じ組に追加</button>
          )}
          {plan && <button type="button" ref={moveMemberButton} className={styles.inlineAction}
            disabled={busy || needsRefresh || hasUnsavedEdits}
            onClick={() => setMovingMember(true)}>別の組のお客様を移す</button>}
        </div>
        {plan && hasUnsavedEdits && <p className={styles.pickerStatus}>入力中の変更を保存するか、取り消してから移動できます。</p>}
        {currentLookup?.error && <div className={styles.pickerActions}>
          <p role="alert" className={styles.error}>{currentLookup.error}</p>
          <button type="button" className={styles.inlineAction} disabled={busy}
            onClick={() => setLookupRevision(value => value + 1)}>再取得</button>
        </div>}

        <div className={styles.grid}>
          <label className={styles.field}>
            {isGroup ? '組の来店時間' : '来店時間'} <small>任意</small>
            <input type="time" value={time} disabled={busy} onChange={event => setTime(event.target.value)} />
          </label>
          <label className={styles.field}>
            {isGroup ? '合計人数' : '人数'} <small>任意</small>
            <input type="number" min={isGroup || !plan ? 1 : undefined} max={isGroup || !plan ? 999 : undefined}
              inputMode="numeric" value={partySize} disabled={busy}
              onChange={event => setPartySize(event.target.value)} />
          </label>
        </div>
        <div className={styles.checkboxes}>
          {!linkedPrimary && <label className={styles.checkbox}>
            <input type="checkbox" checked={hasDouhan} disabled={busy} onChange={event => setHasDouhan(event.target.checked)} />
            {isGroup && anchorName ? `${anchorName}の同伴` : '同伴'}
          </label>}
          <label className={styles.checkbox} style={{ color: C.vipRoomInk }}>
            <input type="checkbox" checked={hasVipRoom} disabled={busy} style={{ accentColor: C.vipRoomInk }}
              onChange={event => setVipRoomDraft(event.target.checked)} />
            {isGroup && anchorName ? `${anchorName}のVIPルーム` : 'VIPルーム'}
          </label>
        </div>
        {!linkedPrimary && (
          <label className={styles.field}>
            {isGroup && anchorName ? `${anchorName}のメモ` : 'メモ'} <small>任意</small>
            <textarea rows={3} maxLength={2000} value={memo} disabled={busy} onChange={event => setMemo(event.target.value)} />
          </label>
        )}

        {errorMessage}
        <footer className={styles.footer}>
          {plan && <button type="button" ref={cancelPlanButton} className={styles.secondary}
            disabled={busy || needsRefresh} onClick={() => { setError(''); setConfirmingCancellation(true) }}>
            {group ? '組の予定をキャンセル' : '予定をキャンセル'}
          </button>}
          <button type="submit" disabled={busy || needsRefresh || !canSave}>
            {plan ? (busy ? '保存中…' : '変更を保存') : (busy ? '登録中…' : '登録する')}
          </button>
        </footer>
      </form>
    </CustomerGoalsOverlay>
  )
}
