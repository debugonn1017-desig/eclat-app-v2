'use client'

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { businessDateJST } from '@/lib/dateUtils'
import type { PlannedVisitCalendarItem } from '@/lib/plannedVisitCalendar'
import CustomerGoalsOverlay from './CustomerGoalsOverlay'
import styles from './PlannedVisitCreateDialog.module.css'

type CastOption = { id: string; cast_name: string }

type CustomerOption = {
  id: number
  customer_name: string | null
  cast_name: string
  nickname: string | null
  region: string | null
  nomination_status: string | null
}

type CustomerSearch = {
  key: string
  customers: CustomerOption[]
  total: number
  error: string
}

type Props = {
  date: string
  castOptions: readonly CastOption[]
  initialCastName: string
  plan?: PlannedVisitCalendarItem
  onClose: () => void
  onSaved: (result: { date: string; castName: string }) => void
  onCancelled?: () => void
}

function customerName(customer: CustomerOption) {
  return customer.customer_name?.trim() || customer.nickname?.trim() || `顧客番号 ${customer.id}`
}

function customerDetails(customer: CustomerOption) {
  const name = customerName(customer)
  return [customer.nickname?.trim(), customer.region, customer.nomination_status]
    .filter(detail => detail && detail !== name)
    .join(' · ')
}

function searchMessage(castName: string, query: string, search: CustomerSearch | null) {
  if (!castName) return '担当キャストを選ぶと検索できます。'
  if (!query) return '検索結果からお客様を選んでください。'
  if (!search) return '検索中…'
  if (search.error) return search.error
  if (search.customers.length === 0) return '該当するお客様が見つかりません。'
  if (search.total > search.customers.length) {
    return `${search.total}件中${search.customers.length}件を表示。名前を追加すると絞り込めます。`
  }
  return '登録するお客様を選んでください。'
}

function inputTime(value: string | null | undefined) {
  const match = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/.exec(value?.trim() ?? '')
  return match && Number(match[1]) < 24 ? `${match[1].padStart(2, '0')}:${match[2]}` : ''
}

export default function PlannedVisitCreateDialog({ date, castOptions, initialCastName, plan, onClose, onSaved, onCancelled }: Props) {
  const originalTime = inputTime(plan?.planned_time)
  const [plannedDate, setPlannedDate] = useState(plan?.planned_date ?? date)
  const [castId, setCastId] = useState(() => castOptions.find(cast => cast.cast_name === initialCastName)?.id ?? '')
  const [keyword, setKeyword] = useState('')
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerOption | null>(null)
  const [search, setSearch] = useState<CustomerSearch | null>(null)
  const [time, setTime] = useState(originalTime)
  const [partySize, setPartySize] = useState(String(plan?.party_size ?? ''))
  const [hasDouhan, setHasDouhan] = useState(Boolean(plan?.has_douhan))
  const [memo, setMemo] = useState(plan?.memo ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [needsRefresh, setNeedsRefresh] = useState(false)
  const [confirmingCancellation, setConfirmingCancellation] = useState(false)
  const saving = useRef(false)
  const selection = useRef<HTMLParagraphElement>(null)
  const confirmBackButton = useRef<HTMLButtonElement>(null)
  const cancelPlanButton = useRef<HTMLButtonElement>(null)
  const wasConfirming = useRef(false)
  const searchId = useId()
  const cast = castOptions.find(option => option.id === castId)
  const castName = cast?.cast_name ?? ''
  const query = keyword.trim()
  const searchKey = JSON.stringify([castName, query])
  const currentSearch = search?.key === searchKey ? search : null
  const selectionDetails = selectedCustomer && customerDetails(selectedCustomer)
  const people = partySize === '' ? null : Number(partySize)
  const fields = {
    planned_date: plannedDate,
    planned_time: time || null,
    party_size: people,
    has_douhan: hasDouhan,
    memo: memo.trim() || null,
  }
  // 変更していない時刻の秒や未設定値は保存時にそのまま残す。
  const changes = plan ? {
    ...(fields.planned_date !== plan.planned_date ? { planned_date: fields.planned_date } : {}),
    ...(time !== originalTime ? { planned_time: fields.planned_time } : {}),
    ...(people !== plan.party_size ? { party_size: people } : {}),
    ...(hasDouhan !== Boolean(plan.has_douhan) ? { has_douhan: hasDouhan } : {}),
    ...(fields.memo !== (plan.memo?.trim() || null) ? { memo: fields.memo } : {}),
  } : {}
  const hasChanges = Object.keys(changes).length > 0

  useEffect(() => {
    if (selectedCustomer) selection.current?.focus({ preventScroll: true })
  }, [selectedCustomer])

  useEffect(() => {
    if (confirmingCancellation) confirmBackButton.current?.focus()
    else if (wasConfirming.current) cancelPlanButton.current?.focus()
    wasConfirming.current = confirmingCancellation
  }, [confirmingCancellation])

  useEffect(() => {
    if (!castName || !query) return

    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      const params = new URLSearchParams({ castName, keyword: query, page: '1', pageSize: '20' })
      try {
        const response = await fetch(`/api/customers/search?${params}`, { signal: controller.signal, cache: 'no-store' })
        const data = await response.json().catch(() => null)
        if (!response.ok || !Array.isArray(data?.customers)) {
          throw new Error(typeof data?.error === 'string' ? data.error : 'お客様の検索に失敗しました。')
        }
        if (controller.signal.aborted) return

        const customers = (data.customers as CustomerOption[]).filter(customer => customer.cast_name === castName)
        setSearch({ key: searchKey, customers, total: Number(data.total) || customers.length, error: '' })
      } catch (cause) {
        if (controller.signal.aborted) return
        const message = cause instanceof Error ? cause.message : 'お客様の検索に失敗しました。'
        setSearch({ key: searchKey, customers: [], total: 0, error: message })
      }
    }, 220)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [castName, query, searchKey])

  async function saveRequest(payload: Record<string, unknown>, fallback: string) {
    if (saving.current || needsRefresh) return false
    saving.current = true
    setBusy(true)
    setError('')
    try {
      const path = plan ? `/api/planned-visits/${plan.id}?calendar=1` : '/api/planned-visits?calendar=1'
      const response = await fetch(path, {
        method: plan ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(plan ? { ...payload, expected_updated_at: plan.updated_at } : payload),
      })
      if (!response.ok) {
        if (plan && response.status === 409) {
          setNeedsRefresh(true)
          throw new Error('来店予定が変更されています。画面を閉じて、最新の予定を開き直してください。')
        }
        const data = await response.json().catch(() => null)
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
    if ((!plan || 'party_size' in changes) && people !== null && (!Number.isInteger(people) || people < 1 || people > 999)) {
      setError('人数は1〜999の整数を入力してください。')
      return
    }

    if (plan) {
      if (hasChanges && await saveRequest(changes, '来店予定の変更を保存できませんでした。')) {
        onSaved({ date: plannedDate, castName: plan.cast_name })
      }
      return
    }
    if (!cast || !selectedCustomer || selectedCustomer.cast_name !== cast.cast_name) {
      setError('担当キャストとお客様を選んでください。')
      return
    }
    const saved = await saveRequest({ customer_id: selectedCustomer.id, cast_id: cast.id, ...fields }, '来店予定を登録できませんでした。')
    if (saved) onSaved({ date: plannedDate, castName: cast.cast_name })
  }

  async function cancelPlan() {
    if (plan && await saveRequest({ status: 'キャンセル' }, '来店予定をキャンセルできませんでした。')) {
      (onCancelled ?? onClose)()
    }
  }

  function backToEditor() {
    if (!needsRefresh) setError('')
    setConfirmingCancellation(false)
  }

  const planIdentity = plan && <dl className={styles.identity}>
    <div><dt>お客様名</dt><dd>{plan.customer_name || '名前未登録'}</dd></div>
    <div><dt>担当キャスト</dt><dd>{plan.cast_name || '担当未設定'}</dd></div>
  </dl>
  const errorMessage = error && <p className={styles.error} role="alert">{error}</p>

  if (confirmingCancellation) {
    return <CustomerGoalsOverlay title="来店予定のキャンセル" onClose={backToEditor} busy={busy}>
      <div className={styles.form}>
        {planIdentity}
        <p className={styles.confirmMessage}>{plan?.planned_date.replaceAll('-', '/')}の予定をキャンセルしますか？</p>
        {errorMessage}
        <footer className={styles.footer}>
          <button type="button" ref={confirmBackButton} className={styles.secondary} disabled={busy} onClick={backToEditor}>
            編集に戻る
          </button>
          <button type="button" className={styles.danger} disabled={busy || needsRefresh} onClick={() => void cancelPlan()}>
            {busy ? 'キャンセル中…' : '予定をキャンセルする'}
          </button>
        </footer>
      </div>
    </CustomerGoalsOverlay>
  }

  return (
    <CustomerGoalsOverlay title={plan ? '来店予定を編集' : '来店予定を登録'} onClose={onClose} busy={busy}>
      <form className={styles.form} onSubmit={register}>
        {planIdentity}
        <div className={plan ? undefined : styles.grid}>
          <label className={styles.field}>
            来店日
            <input type="date" required min={businessDateJST()} value={plannedDate} disabled={busy}
              onChange={event => setPlannedDate(event.target.value)} />
          </label>
          {!plan && <label className={styles.field}>
            担当キャスト
            <select required value={castId} disabled={busy} onChange={event => {
              setCastId(event.target.value)
              setKeyword('')
              setSelectedCustomer(null)
              setSearch(null)
              setError('')
            }}>
              <option value="">キャストを選択</option>
              {castOptions.map(option => <option key={option.id} value={option.id}>{option.cast_name}</option>)}
            </select>
          </label>}
        </div>

        {!plan && <div className={styles.customerSearch}>
          <label className={styles.field}>
            お客様名
            <input type="search" maxLength={100} autoComplete="off" aria-describedby={searchId}
              placeholder="名前・ニックネームで検索" disabled={busy || !cast} value={keyword}
              onChange={event => {
                const nextKeyword = event.target.value
                setKeyword(nextKeyword)
                setSelectedCustomer(null)
                if (nextKeyword.trim() !== query) setSearch(null)
                setError('')
              }} />
          </label>
          <div id={searchId} className={styles.searchFeedback} aria-live="polite">
            {selectedCustomer ? (
              <p ref={selection} tabIndex={-1} className={styles.selection}>選択済み <strong>{customerName(selectedCustomer)}</strong>
                {selectionDetails && <small>{selectionDetails}</small>}
              </p>
            ) : <p className={currentSearch?.error ? styles.error : undefined}>{searchMessage(castName, query, currentSearch)}</p>}
          </div>
          {!selectedCustomer && query && currentSearch && currentSearch.customers.length > 0 && (
            <ul className={styles.results} aria-label="お客様の検索結果">
              {currentSearch.customers.map(customer => {
                const name = customerName(customer)
                const details = customerDetails(customer)
                const sameLabel = currentSearch.customers.some(other => other.id !== customer.id
                  && customerName(other) === name && customerDetails(other) === details)
                return (
                  <li key={customer.id}>
                    <button type="button" disabled={busy} onClick={() => setSelectedCustomer(customer)}>
                      <strong>{name}</strong>
                      {details && <small>{details}</small>}
                      {sameLabel && <small>顧客番号 {customer.id}</small>}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>}

        <div className={styles.grid}>
          <label className={styles.field}>
            来店時間 <small>任意</small>
            <input type="time" value={time} disabled={busy} onChange={event => setTime(event.target.value)} />
          </label>
          <label className={styles.field}>
            人数 <small>任意</small>
            <input type="number" min={plan ? undefined : 1} max={plan ? undefined : 999}
              inputMode="numeric" value={partySize} disabled={busy}
              onChange={event => setPartySize(event.target.value)} />
          </label>
        </div>
        <label className={styles.checkbox}>
          <input type="checkbox" checked={hasDouhan} disabled={busy} onChange={event => setHasDouhan(event.target.checked)} />
          同伴
        </label>
        <label className={styles.field}>
          メモ <small>任意</small>
          <textarea rows={3} maxLength={2000} value={memo} disabled={busy} onChange={event => setMemo(event.target.value)} />
        </label>

        {errorMessage}
        <footer className={styles.footer}>
          {plan && <button type="button" ref={cancelPlanButton} className={styles.secondary}
            disabled={busy || needsRefresh} onClick={() => { setError(''); setConfirmingCancellation(true) }}>
            予定をキャンセル
          </button>}
          <button type="submit" disabled={busy || needsRefresh || !plannedDate || (plan ? !hasChanges : !cast || !selectedCustomer)}>
            {plan ? (busy ? '保存中…' : '変更を保存') : (busy ? '登録中…' : '登録する')}
          </button>
        </footer>
      </form>
    </CustomerGoalsOverlay>
  )
}
