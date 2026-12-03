'use client'

import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import Link from 'next/link'
import BottomNav from '@/components/BottomNav'
import Spinner from '@/components/ui/Spinner'
import { C } from '@/lib/colors'
import type { CustomerStaffOption } from '@/lib/customerStaff'
import type {
  CustomerStaffUnclassifiedAssignment,
  CustomerStaffUnclassifiedPageData,
  CustomerStaffUnclassifiedRow,
} from '@/lib/customerStaffUnclassified'
import styles from './page.module.css'

type QueueRequest = { query: string; cursor: string | null }
type QueueResult = { request: QueueRequest; data: CustomerStaffUnclassifiedPageData | null; error?: string }
type AssignmentNotice =
  | { type: 'success'; customerName: string; staff: CustomerStaffOption }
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
  const assignmentPending = useRef(false)

  const data = result?.request.query === request.query ? result.data : null
  const loading = result?.request !== request
  const loadError = !loading ? result?.error : undefined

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

  async function assign(customer: CustomerStaffUnclassifiedRow, staff: CustomerStaffOption) {
    if (!data?.can_assign || loading || loadError || assignmentPending.current) return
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
            />
            <button className={styles.button} type="submit" disabled={assigning !== null}>検索</button>
          </div>
        </form>

        {notice?.type === 'success' && (
          <p className={styles.success} role="status">
            {notice.customerName}を{notice.staff.display_name}に割り当てました。
            <Link href={`/casts/customer-staff/${encodeURIComponent(notice.staff.id)}`}>担当一覧を見る</Link>
          </p>
        )}
        {notice?.type === 'error' && <p className={styles.error} role="alert">{notice.message}</p>}

        <section aria-labelledby="unclassified-list-heading" aria-busy={loading}>
          <div className={styles.listHeading}>
            <h2 id="unclassified-list-heading">切れたお客様</h2>
            {data && <span>{data.total_count.toLocaleString('ja-JP')}人</span>}
          </div>
          {data && !data.can_assign && <p className={styles.readOnly}>割り当てには顧客の編集権限が必要です。</p>}
          {data && data.customers.length > 0 && (
            <ul className={styles.list}>
              {data.customers.map(customer => {
                const name = customerName(customer)
                const details = [customer.nickname !== name ? customer.nickname : null, customer.cast_name, customer.region]
                  .filter(Boolean).join('・')
                return (
                  <li key={customer.id} className={styles.card}>
                    <div className={styles.customer}>
                      <Link href={`/customer/${encodeURIComponent(customer.id)}`}>{name}</Link>
                      {details && <p>{details}</p>}
                    </div>
                    {data.can_assign && (
                      <div className={styles.actions}>
                        {data.targets.map(staff => (
                          <button
                            key={staff.id}
                            className={styles.button}
                            type="button"
                            aria-label={`${staff.display_name}に割り当て（${name}）`}
                            disabled={loading || Boolean(loadError) || assigning !== null}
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
                disabled={assigning !== null}
                onClick={() => setRequest({ query: request.query, cursor: data.next_cursor })}
              >
                もっと見る
              </button>
            </div>
          )}
        </section>
      </main>

      <BottomNav />
    </div>
  )
}
