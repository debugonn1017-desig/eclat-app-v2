'use client'

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { businessDateJST } from '@/lib/dateUtils'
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
  onClose: () => void
  onSaved: (result: { date: string; castName: string }) => void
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

export default function PlannedVisitCreateDialog({ date, castOptions, initialCastName, onClose, onSaved }: Props) {
  const [plannedDate, setPlannedDate] = useState(date)
  const [castId, setCastId] = useState(() => castOptions.find(cast => cast.cast_name === initialCastName)?.id ?? '')
  const [keyword, setKeyword] = useState('')
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerOption | null>(null)
  const [search, setSearch] = useState<CustomerSearch | null>(null)
  const [time, setTime] = useState('')
  const [partySize, setPartySize] = useState('')
  const [hasDouhan, setHasDouhan] = useState(false)
  const [memo, setMemo] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const selection = useRef<HTMLParagraphElement>(null)
  const searchId = useId()
  const cast = castOptions.find(option => option.id === castId)
  const castName = cast?.cast_name ?? ''
  const query = keyword.trim()
  const searchKey = JSON.stringify([castName, query])
  const currentSearch = search?.key === searchKey ? search : null
  const selectionDetails = selectedCustomer && customerDetails(selectedCustomer)

  useEffect(() => {
    if (selectedCustomer) selection.current?.focus({ preventScroll: true })
  }, [selectedCustomer])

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

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving.current) return
    setError('')

    if (!plannedDate || plannedDate < businessDateJST()) {
      setError('来店日は本営業日以降を選んでください。')
      return
    }
    if (!cast || !selectedCustomer || selectedCustomer.cast_name !== cast.cast_name) {
      setError('担当キャストとお客様を選んでください。')
      return
    }
    const people = partySize === '' ? null : Number(partySize)
    if (people !== null && (!Number.isInteger(people) || people < 1 || people > 999)) {
      setError('人数は1〜999の整数を入力してください。')
      return
    }

    saving.current = true
    setBusy(true)
    try {
      const response = await fetch('/api/planned-visits?calendar=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: selectedCustomer.id,
          cast_id: cast.id,
          planned_date: plannedDate,
          planned_time: time || null,
          party_size: people,
          has_douhan: hasDouhan,
          memo: memo.trim() || null,
        }),
      })
      if (!response.ok) {
        const data = await response.json().catch(() => null)
        throw new Error(typeof data?.error === 'string' ? data.error : '来店予定を登録できませんでした。')
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '来店予定を登録できませんでした。')
      saving.current = false
      setBusy(false)
      return
    }

    onSaved({ date: plannedDate, castName: cast.cast_name })
  }

  return (
    <CustomerGoalsOverlay title="来店予定を登録" onClose={onClose} busy={busy}>
      <form className={styles.form} onSubmit={register}>
        <div className={styles.grid}>
          <label className={styles.field}>
            来店日
            <input type="date" required min={businessDateJST()} value={plannedDate} disabled={busy}
              onChange={event => setPlannedDate(event.target.value)} />
          </label>
          <label className={styles.field}>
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
          </label>
        </div>

        <div className={styles.customerSearch}>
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
        </div>

        <div className={styles.grid}>
          <label className={styles.field}>
            来店時間 <small>任意</small>
            <input type="time" value={time} disabled={busy} onChange={event => setTime(event.target.value)} />
          </label>
          <label className={styles.field}>
            人数 <small>任意</small>
            <input type="number" min="1" max="999" inputMode="numeric" value={partySize} disabled={busy}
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

        {error && <p className={styles.error} role="alert">{error}</p>}
        <footer className={styles.footer}>
          <button type="submit" disabled={busy || !cast || !selectedCustomer || !plannedDate}>
            {busy ? '登録中…' : '登録する'}
          </button>
        </footer>
      </form>
    </CustomerGoalsOverlay>
  )
}
