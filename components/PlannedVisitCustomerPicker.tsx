'use client'

import { useEffect, useId, useRef, useState } from 'react'
import type { PlannedVisitCalendarItem } from '@/lib/plannedVisitCalendar'
import { AGE_GROUPS, OCCUPATIONS, REGIONS, type AgeGroup, type Occupation, type Region } from '@/types'
import styles from './PlannedVisitCreateDialog.module.css'

export type PlannedVisitCastOption = { id: string; cast_name: string }

export type PlannedVisitCustomerOption = {
  id: number
  customer_name: string | null
  cast_name: string
  nickname: string | null
  region: string | null
  nomination_status: string | null
}

type OptionalCustomerProfile = {
  region?: Region
  age_group?: AgeGroup
  occupation?: Occupation
}

export type PlannedVisitCustomerRegistration = OptionalCustomerProfile & {
  customer_name: string
  cast_name: string
}

export type PlannedVisitPerson = {
  castId: string
  customer: PlannedVisitCustomerOption | null
  existingPlan?: PlannedVisitCalendarItem
}

type CustomerSearch = {
  key: string
  customers: PlannedVisitCustomerOption[]
  total: number
  error: string
}

export function plannedVisitCustomerName(customer: PlannedVisitCustomerOption) {
  return customer.customer_name?.trim() || customer.nickname?.trim() || `顧客番号 ${customer.id}`
}

function details(customer: PlannedVisitCustomerOption) {
  const name = plannedVisitCustomerName(customer)
  return [customer.nickname?.trim(), customer.region, customer.nomination_status]
    .filter(detail => detail && detail !== name)
    .join(' · ')
}

type Props = {
  castOptions: readonly PlannedVisitCastOption[]
  value: PlannedVisitPerson
  onChange: (value: PlannedVisitPerson) => void
  onCreate: (customer: PlannedVisitCustomerRegistration) => Promise<PlannedVisitCustomerOption>
  excludedCustomerIds: ReadonlySet<string>
  existingPlans: readonly PlannedVisitCalendarItem[]
  checkExisting: boolean
  existingLoading: boolean
  disabled: boolean
}

export default function PlannedVisitCustomerPicker({
  castOptions, value, onChange, onCreate, excludedCustomerIds,
  existingPlans, checkExisting, existingLoading, disabled,
}: Props) {
  const [keyword, setKeyword] = useState('')
  const [search, setSearch] = useState<CustomerSearch | null>(null)
  const [addingCustomer, setAddingCustomer] = useState(false)
  const [newName, setNewName] = useState('')
  const [newProfile, setNewProfile] = useState<OptionalCustomerProfile>({})
  const [createError, setCreateError] = useState('')
  const id = useId()
  const selected = useRef<HTMLParagraphElement>(null)
  const newNameInput = useRef<HTMLInputElement>(null)
  const castName = castOptions.find(cast => cast.id === value.castId)?.cast_name ?? ''
  const query = keyword.trim()
  const key = JSON.stringify([castName, query])
  const visibleSearch = search?.key === key ? search : null
  const available = visibleSearch?.customers.filter(customer => !excludedCustomerIds.has(String(customer.id))) ?? []
  const customerPlans = checkExisting && value.customer
    ? existingPlans.filter(plan => plan.customer_id === String(value.customer?.id))
    : []
  const attachable = customerPlans.filter(plan => !plan.group)
  const existingPlan = attachable.find(plan => (
    plan.id === value.existingPlan?.id && plan.updated_at === value.existingPlan.updated_at
  ))
  const alreadyGrouped = customerPlans.length > 0 && attachable.length === 0

  useEffect(() => {
    if (value.customer) selected.current?.focus({ preventScroll: true })
  }, [value.customer])

  useEffect(() => {
    if (addingCustomer) newNameInput.current?.focus({ preventScroll: true })
  }, [addingCustomer])

  useEffect(() => {
    if (!castName || !query || addingCustomer || value.customer) return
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
        const customers = (data.customers as PlannedVisitCustomerOption[]).filter(customer => customer.cast_name === castName)
        setSearch({ key, customers, total: Number(data.total) || customers.length, error: '' })
      } catch (cause) {
        if (controller.signal.aborted) return
        const message = cause instanceof Error ? cause.message : 'お客様の検索に失敗しました。'
        setSearch({ key, customers: [], total: 0, error: message })
      }
    }, 220)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [addingCustomer, castName, key, query, value.customer])

  async function registerCustomer() {
    const name = newName.trim()
    if (!name || !castName || disabled) return
    setCreateError('')
    try {
      const customer = await onCreate({ ...newProfile, customer_name: name, cast_name: castName })
      onChange({ castId: value.castId, customer })
      setKeyword('')
      setAddingCustomer(false)
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : 'お客様を登録できませんでした。')
    }
  }

  const searchMessage = !castName ? '担当キャストを選ぶと検索できます。'
    : !query ? undefined
    : !visibleSearch ? '検索中…'
    : visibleSearch.error || (available.length === 0
      ? (visibleSearch.customers.length ? '該当するお客様は選択済みです。' : '該当するお客様が見つかりません。')
      : visibleSearch.total > visibleSearch.customers.length ? `${visibleSearch.total}件中${visibleSearch.customers.length}件を表示。名前を追加すると絞り込めます。`
      : undefined)

  return <div className={styles.picker}>
    <label className={styles.field}>
      担当キャスト
      <select value={value.castId} disabled={disabled} onChange={event => {
        onChange({ castId: event.target.value, customer: null })
        setKeyword('')
        setSearch(null)
        setAddingCustomer(false)
        setNewName('')
        setNewProfile({})
        setCreateError('')
      }}>
        <option value="">キャストを選択</option>
        {castOptions.map(option => <option key={option.id} value={option.id}>{option.cast_name}</option>)}
      </select>
    </label>

    {value.customer ? (
      <div className={styles.selectedCustomer}>
        <p ref={selected} tabIndex={-1} className={styles.selection}>
          お客様 <strong>{plannedVisitCustomerName(value.customer)}</strong>
          {details(value.customer) && <small>{details(value.customer)}</small>}
        </p>
        <button type="button" className={styles.inlineAction} disabled={disabled}
          onClick={() => onChange({ castId: value.castId, customer: null })}>選び直す</button>
      </div>
    ) : addingCustomer ? (
      <div className={styles.quickRegistration}>
        <label className={styles.field}>
          お客様名（呼び名でも可）
          <input ref={newNameInput} type="text" autoComplete="off" maxLength={100} value={newName}
            disabled={disabled} onChange={event => setNewName(event.target.value)} onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void registerCustomer()
              }
            }} />
        </label>
        <div className={styles.grid}>
          <label className={styles.field}>
            お住まい <small>任意</small>
            <select value={newProfile.region ?? ''} disabled={disabled} onChange={event => {
              const region = REGIONS.find(option => option === event.target.value)
              setNewProfile(previous => ({ ...previous, region }))
            }}>
              <option value="">未入力</option>
              {REGIONS.map(region => <option key={region} value={region}>{region}</option>)}
            </select>
          </label>
          <label className={styles.field}>
            年代 <small>任意</small>
            <select value={newProfile.age_group ?? ''} disabled={disabled} onChange={event => {
              const ageGroup = AGE_GROUPS.find(option => option === event.target.value)
              setNewProfile(previous => ({ ...previous, age_group: ageGroup }))
            }}>
              <option value="">未入力</option>
              {AGE_GROUPS.map(ageGroup => <option key={ageGroup} value={ageGroup}>{ageGroup}</option>)}
            </select>
          </label>
        </div>
        <label className={styles.field}>
          職業 <small>任意</small>
          <select value={newProfile.occupation ?? ''} disabled={disabled} onChange={event => {
            const occupation = OCCUPATIONS.find(option => option === event.target.value)
            setNewProfile(previous => ({ ...previous, occupation }))
          }}>
            <option value="">未入力</option>
            {OCCUPATIONS.map(occupation => <option key={occupation} value={occupation}>{occupation}</option>)}
          </select>
        </label>
        {createError && <p className={styles.error} role="alert">{createError}</p>}
        <div className={styles.pickerActions}>
          <button type="button" className={styles.inlineAction} disabled={disabled}
            onClick={() => { setAddingCustomer(false); setCreateError('') }}>検索に戻る</button>
          <button type="button" className={styles.inlineAction} disabled={disabled || !newName.trim()}
            onClick={() => void registerCustomer()}>お客様を登録して選択</button>
        </div>
      </div>
    ) : (
      <div className={styles.customerSearch}>
        <label className={styles.field}>
          お客様名
          <input type="search" maxLength={100} autoComplete="off" aria-describedby={id}
            placeholder="名前・ニックネームで検索" disabled={disabled || !castName} value={keyword}
            onChange={event => setKeyword(event.target.value)} />
        </label>
        <div id={id} className={styles.searchFeedback} aria-live="polite">
          {searchMessage && <p className={visibleSearch?.error ? styles.error : undefined}>{searchMessage}</p>}
        </div>
        {available.length > 0 && <ul className={styles.results} aria-label="お客様の検索結果">
          {available.map(customer => {
            const name = plannedVisitCustomerName(customer)
            const description = details(customer)
            const sameLabel = available.some(other => other.id !== customer.id
              && plannedVisitCustomerName(other) === name && details(other) === description)
            return <li key={customer.id}>
              <button type="button" disabled={disabled} onClick={() => onChange({ castId: value.castId, customer })}>
                <strong>{name}</strong>
                {description && <small>{description}</small>}
                {sameLabel && <small>顧客番号 {customer.id}</small>}
              </button>
            </li>
          })}
        </ul>}
        <button type="button" className={styles.inlineAction} disabled={disabled || !castName}
          onClick={() => { setNewName(query); setNewProfile({}); setCreateError(''); setAddingCustomer(true) }}>＋ お客様を新規登録</button>
      </div>
    )}

    {checkExisting && value.customer && (existingLoading
      ? <p className={styles.pickerStatus} role="status">同じ日の予定を確認中…</p>
      : alreadyGrouped
        ? <p className={styles.error} role="alert">このお客様は同じ日に別の組へ登録済みです。</p>
        : attachable.length > 0 ? <label className={styles.field}>
          同じ日に登録済みの予定を選択
          <select value={existingPlan?.id ?? ''} disabled={disabled} onChange={event => {
            const existingPlan = attachable.find(plan => String(plan.id) === event.target.value)
            onChange({ ...value, existingPlan })
          }}>
            <option value="">予定を選択してください</option>
            {attachable.map(plan => <option key={plan.id} value={plan.id}>
              {plan.planned_time?.slice(0, 5) || '時刻未定'}{plan.memo ? ` · ${plan.memo.slice(0, 30)}` : ''}（予定 {plan.id}）
            </option>)}
          </select>
        </label>
          : value.existingPlan && <div className={styles.pickerActions}>
            <p className={styles.error} role="alert">選択した予定は、この日付では使えません。</p>
            <button type="button" className={styles.inlineAction} disabled={disabled}
              onClick={() => onChange({ castId: value.castId, customer: value.customer })}>予定の選択を解除</button>
          </div>)}
  </div>
}
