'use client'

import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import Link from 'next/link'
import BottomNav from '@/components/BottomNav'
import Spinner from '@/components/ui/Spinner'
import { C } from '@/lib/colors'
import type { CustomerStaffOption } from '@/lib/customerStaff'
import {
  CUSTOMER_STAFF_UNCLASSIFIED_BULK_LIMIT,
  type CustomerStaffUnclassifiedAssignment,
  type CustomerStaffUnclassifiedBulkAssignment,
  type CustomerStaffUnclassifiedPageData,
  type CustomerStaffUnclassifiedRow,
} from '@/lib/customerStaffUnclassified'
import styles from './page.module.css'

type QueueRequest = { query: string; cursor: string | null }
type QueueResult = { request: QueueRequest; data: CustomerStaffUnclassifiedPageData | null; error?: string }
type AssignmentNotice =
  | { type: 'success'; customerName: string; staff: CustomerStaffOption }
  | { type: 'bulk'; assigned: number; skipped: number; staff: CustomerStaffOption }
  | { type: 'error'; message: string }

const ENDPOINT = '/api/customer-staff/unclassified'
const palette = {
  '--queue-bg': C.bg,
  '--queue-panel': C.white,
  '--queue-ink': C.dark,
  '--queue-muted': C.dark2,
  '--queue-border': C.border,
  '--queue-accent': C.tagTextStrong,
  '--queue-accent-bg': C.tagBg,
  '--queue-header-bg': C.headerBg,
  '--queue-error': C.dangerDeep,
  '--queue-success': C.successDeep,
  '--queue-success-bg': C.successBg,
} as CSSProperties

function customerName(customer: CustomerStaffUnclassifiedRow) {
  return customer.customer_name || customer.nickname || 'お名前未登録'
}

function countLabel(count: number) {
  return `${count.toLocaleString('ja-JP')}人`
}

async function fetchPage(request: QueueRequest, signal: AbortSignal): Promise<CustomerStaffUnclassifiedPageData> {
  const params = new URLSearchParams()
  if (request.query) params.set('q', request.query)
  if (request.cursor) params.set('cursor', request.cursor)
  const response = await fetch(`${ENDPOINT}?${params}`, { cache: 'no-store', signal })
  const payload = await response.json().catch(() => null) as (CustomerStaffUnclassifiedPageData & { error?: string }) | null
  if (!response.ok || !payload || !Array.isArray(payload.customers) || !Array.isArray(payload.targets)) {
    throw new Error(payload?.error || '未分類のお客様を読み込めませんでした')
  }
  return payload
}

export default function UnclassifiedCustomerStaffPage() {
  const [draftQuery, setDraftQuery] = useState('')
  const [request, setRequest] = useState<QueueRequest>({ query: '', cursor: null })
  const [result, setResult] = useState<QueueResult | null>(null)
  const [notice, setNotice] = useState<AssignmentNotice | null>(null)
  const [assigning, setAssigning] = useState<{ customerId: string; staffId: string } | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [bulkTarget, setBulkTarget] = useState<CustomerStaffOption | null>(null)
  const [bulkAssigning, setBulkAssigning] = useState(false)
  const bulkDialog = useRef<HTMLDialogElement>(null)
  const selectShown = useRef<HTMLInputElement>(null)
  const assignmentPending = useRef(false)

  const data = result?.request.query === request.query ? result.data : null
  const loading = result?.request !== request
  const loadError = !loading ? result?.error : undefined
  const busy = assigning !== null || bulkAssigning
  const assignmentDisabled = loading || Boolean(loadError) || busy
  const shownRows = data?.customers.length ?? 0
  const selectedShown = data?.customers.filter(customer => selectedIds.has(customer.id)).length ?? 0
  const allShownSelected = shownRows > 0 && selectedShown === shownRows

  useEffect(() => {
    if (selectShown.current) selectShown.current.indeterminate = selectedShown > 0 && !allShownSelected
  }, [allShownSelected, selectedShown])

  useEffect(() => {
    const controller = new AbortController()

    async function load() {
      try {
        const page = await fetchPage(request, controller.signal)
        if (controller.signal.aborted) return
        setResult(previous => {
          const earlier = request.cursor && previous?.request.query === request.query ? previous.data : null
          if (!earlier) return { request, data: page }
          const existing = new Set(earlier.customers.map(customer => customer.id))
          return {
            request,
            data: { ...page, customers: [...earlier.customers, ...page.customers.filter(customer => !existing.has(customer.id))] },
          }
        })
      } catch (error) {
        if (controller.signal.aborted) return
        setResult(previous => ({
          request,
          data: request.cursor && previous?.request.query === request.query ? previous.data : null,
          error: error instanceof Error ? error.message : '未分類のお客様を読み込めませんでした',
        }))
      }
    }

    void load()
    return () => controller.abort()
  }, [request])

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (assignmentPending.current) return
    setNotice(null)
    setRequest({ query: draftQuery.trim(), cursor: null })
  }

  function updateSelection(ids: string[], checked: boolean) {
    const next = new Set(selectedIds)
    for (const id of ids) {
      if (checked) next.add(id)
      else next.delete(id)
    }
    if (next.size > CUSTOMER_STAFF_UNCLASSIFIED_BULK_LIMIT) {
      setNotice({ type: 'error', message: `一度に選択できるのは${countLabel(CUSTOMER_STAFF_UNCLASSIFIED_BULK_LIMIT)}までです。` })
      return
    }
    setSelectedIds(next)
  }

  function confirmBulk(staff: CustomerStaffOption) {
    if (!data?.can_assign || assignmentDisabled || assignmentPending.current || !selectedIds.size) return
    setBulkTarget(staff)
    bulkDialog.current?.showModal()
  }

  async function assignBulk(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const staff = bulkTarget
    if (!staff || !data?.can_assign || assignmentDisabled || assignmentPending.current || !selectedIds.size) return

    assignmentPending.current = true
    bulkDialog.current?.close()
    setBulkAssigning(true)
    setNotice(null)
    const submittedIds = [...selectedIds]

    try {
      const response = await fetch(`${ENDPOINT}/bulk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_ids: submittedIds, staff_id: staff.id }),
      })
      const payload = await response.json().catch(() => null) as (CustomerStaffUnclassifiedBulkAssignment & { error?: string }) | null
      if (!response.ok) throw new Error(payload?.error || '一括で割り当てられませんでした')
      if (payload?.staff_id !== staff.id
        || !Array.isArray(payload.assigned_customer_ids)
        || !Array.isArray(payload.skipped_customer_ids)) {
        throw new Error('一括割り当ての結果を確認できませんでした。最新の一覧を表示します。')
      }
      const assigned = new Set(payload.assigned_customer_ids)
      setSelectedIds(new Set())
      setResult(previous => {
        if (!previous?.data) return previous
        return {
          ...previous,
          data: {
            ...previous.data,
            customers: previous.data.customers.filter(row => !assigned.has(row.id)),
          },
        }
      })
      setNotice({ type: 'bulk', assigned: assigned.size, skipped: payload.skipped_customer_ids.length, staff })
    } catch (error) {
      setNotice({ type: 'error', message: error instanceof Error ? error.message : '一括で割り当てられませんでした' })
    } finally {
      setRequest({ query: request.query, cursor: null })
      assignmentPending.current = false
      setBulkAssigning(false)
    }
  }

  async function assign(customer: CustomerStaffUnclassifiedRow, staff: CustomerStaffOption) {
    if (!data?.can_assign || assignmentDisabled || assignmentPending.current) return
    assignmentPending.current = true
    setAssigning({ customerId: customer.id, staffId: staff.id })
    setNotice(null)

    try {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_id: customer.id, staff_id: staff.id }),
      })
      const payload = await response.json().catch(() => null) as (CustomerStaffUnclassifiedAssignment & { error?: string }) | null
      if (!response.ok) {
        if (response.status === 409) setRequest({ query: request.query, cursor: null })
        throw new Error(payload?.error || '担当者を割り当てられませんでした')
      }
      if (payload?.customer_id !== customer.id || payload.staff_id !== staff.id) {
        setRequest({ query: request.query, cursor: null })
        throw new Error('担当の割り当て結果を確認できませんでした。最新の一覧を表示します。')
      }

      setResult(previous => {
        if (!previous?.data) return previous
        return {
          ...previous,
          data: {
            ...previous.data,
            customers: previous.data.customers.filter(row => row.id !== customer.id),
            total_count: Math.max(0, previous.data.total_count - 1),
          },
        }
      })
      if (selectedIds.has(customer.id)) updateSelection([customer.id], false)
      setNotice({ type: 'success', customerName: customerName(customer), staff })
    } catch (error) {
      setNotice({
        type: 'error',
        message: error instanceof Error ? error.message : '担当者を割り当てられませんでした',
      })
    } finally {
      assignmentPending.current = false
      setAssigning(null)
    }
  }

  return (
    <div className={styles.page} style={palette}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <Link href="/home?tab=customerStaff" className={styles.backLink}>← お客様担当へ戻る</Link>
          <h1>未分類</h1>
        </div>
      </header>

      <main className={styles.main}>
        <form className={styles.search} role="search" onSubmit={search}>
          <label htmlFor="unclassified-search">お客様を検索</label>
          <div className={styles.searchControls}>
            <input
              id="unclassified-search"
              type="search"
              value={draftQuery}
              onChange={event => setDraftQuery(event.target.value)}
              autoComplete="off"
              maxLength={80}
              placeholder="お名前・ニックネーム"
              disabled={busy}
            />
            <button className={styles.button} type="submit" disabled={busy}>検索</button>
          </div>
        </form>

        {notice?.type === 'success' && (
          <p className={styles.success} role="status">
            {notice.customerName}を{notice.staff.display_name}に割り当てました。
            <Link href={`/casts/customer-staff/${encodeURIComponent(notice.staff.id)}`}>担当一覧を見る</Link>
          </p>
        )}
        <section aria-labelledby="unclassified-list-heading" aria-busy={loading}>
          <div className={styles.listHeading}>
            <h2 id="unclassified-list-heading">切れたお客様</h2>
            {data && !loading && <span>{countLabel(data.total_count)}</span>}
          </div>
          {data && !data.can_assign && <p className={styles.readOnly}>割り当てには顧客の編集権限が必要です。</p>}
          {(data?.can_assign || selectedIds.size > 0 || notice?.type === 'bulk' || notice?.type === 'error') && (
            <div className={styles.bulkPanel}>
              {(data?.can_assign || selectedIds.size > 0) && (
                <div className={styles.bulkToolbar}>
                  <div className={styles.selectionControls}>
                    <label className={styles.selectShown}>
                      <input
                        ref={selectShown}
                        type="checkbox"
                        checked={allShownSelected}
                        disabled={assignmentDisabled || shownRows === 0 || !data?.can_assign}
                        onChange={event => updateSelection(data?.customers.map(customer => customer.id) ?? [], event.target.checked)}
                      />
                      表示中を全選択
                    </label>
                    <span className={styles.selectionCount} role="status">
                      <strong>{countLabel(selectedIds.size)}選択中</strong>
                      {selectedIds.size > selectedShown && <span>（未表示 {countLabel(selectedIds.size - selectedShown)}）</span>}
                    </span>
                    <button className={styles.clearSelection} type="button" disabled={busy || !selectedIds.size} onClick={() => setSelectedIds(new Set())}>
                      選択を解除
                    </button>
                  </div>
                  <div className={styles.bulkActions}>
                    {data?.targets.map(staff => (
                      <button
                        key={staff.id}
                        className={styles.bulkButton}
                        type="button"
                        disabled={assignmentDisabled || !selectedIds.size || !data.can_assign}
                        onClick={() => confirmBulk(staff)}
                      >
                        {staff.display_name}に一括割り当て
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {bulkAssigning && <p className={styles.bulkPending} role="status">一括で割り当て中…</p>}
              {notice?.type === 'bulk' && (
                <p className={styles.success} role="status">
                  <span>{notice.staff.display_name}に{countLabel(notice.assigned)}を割り当てました。</span>
                  {notice.skipped > 0 && <span>{countLabel(notice.skipped)}は割り当てできませんでした。</span>}
                  {notice.assigned > 0 && <Link href={`/casts/customer-staff/${encodeURIComponent(notice.staff.id)}`}>担当一覧を見る</Link>}
                </p>
              )}
              {notice?.type === 'error' && <p className={styles.error} role="alert">{notice.message}</p>}
            </div>
          )}
          {data && data.customers.length > 0 && (
            <ul className={styles.list}>
              {data.customers.map(customer => {
                const name = customerName(customer)
                const details = [customer.nickname !== name ? customer.nickname : null, customer.cast_name, customer.region]
                  .filter(Boolean).join('・')
                return (
                  <li key={customer.id} className={styles.card} data-selected={selectedIds.has(customer.id)}>
                    <div className={styles.customerDetails}>
                      {data.can_assign && (
                        <label className={styles.rowSelect}>
                          <input
                            type="checkbox"
                            aria-label={`${name}を選択`}
                            checked={selectedIds.has(customer.id)}
                            disabled={assignmentDisabled}
                            onChange={event => updateSelection([customer.id], event.target.checked)}
                          />
                        </label>
                      )}
                      <div className={styles.customer}>
                        <Link href={`/customer/${encodeURIComponent(customer.id)}`}>{name}</Link>
                        {details && <p>{details}</p>}
                      </div>
                    </div>
                    {data.can_assign && (
                      <div className={styles.actions}>
                        {data.targets.map(staff => (
                          <button
                            key={staff.id}
                            className={styles.button}
                            type="button"
                            aria-label={`${staff.display_name}に割り当て（${name}）`}
                            disabled={assignmentDisabled}
                            onClick={() => void assign(customer, staff)}
                          >
                            {assigning?.customerId === customer.id && assigning.staffId === staff.id
                              ? '割り当て中…'
                              : `${staff.display_name}に割り当て`}
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          {loading ? (
            <div className={styles.loading}><Spinner size="sm" label="読み込み中…" /></div>
          ) : loadError ? (
            <div className={styles.error} role="alert">
              <p>{loadError}</p>
              <button type="button" className={styles.button} onClick={() => setRequest({ ...request })}>再読み込み</button>
            </div>
          ) : !data?.customers.length && !data?.next_cursor ? (
            <p className={styles.empty}>{request.query ? '検索条件に合うお客様はいません' : '未分類のお客様はいません'}</p>
          ) : data?.next_cursor && (
            <div className={styles.pagination}>
              <button
                className={styles.button}
                type="button"
                disabled={busy}
                onClick={() => setRequest({ query: request.query, cursor: data.next_cursor })}
              >
                もっと見る
              </button>
            </div>
          )}
        </section>
      </main>

      <dialog
        ref={bulkDialog}
        className={styles.bulkDialog}
        aria-labelledby="unclassified-bulk-confirm-title"
        aria-describedby="unclassified-bulk-confirm-summary"
        onClose={() => setBulkTarget(null)}
      >
        <form onSubmit={assignBulk}>
          <h2 id="unclassified-bulk-confirm-title">一括割り当ての確認</h2>
          <p id="unclassified-bulk-confirm-summary">
            選択したお客様<strong>{countLabel(selectedIds.size)}</strong>を<strong>{bulkTarget?.display_name}</strong>に割り当てます。
            {selectedIds.size > selectedShown && <span>未表示の{countLabel(selectedIds.size - selectedShown)}も含みます。</span>}
          </p>
          <div className={styles.dialogActions}>
            <button className={styles.button} type="button" onClick={() => bulkDialog.current?.close()}>キャンセル</button>
            <button className={styles.bulkButton} type="submit">割り当てを確定</button>
          </div>
        </form>
      </dialog>

      <BottomNav />
    </div>
  )
}
