'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { PlannedVisit } from '@/types'
import type { CustomerGoalInput, CustomerMonthlyGoal } from '@/lib/starCustomerGoals'
import type { CustomerGoalManagementData } from '@/lib/customerGoalManagement'

export type GoalManagementPlanInput = Pick<PlannedVisit, 'planned_date' | 'planned_time' | 'party_size' | 'has_douhan' | 'memo'>

type Snapshot<T> = { scope: string; requestKey: string; data?: T; error?: string }
const noPlans: PlannedVisit[] = []

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', ...init })
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new Error(data?.error || 'データを取得または保存できませんでした')
  return data as T
}

export function useCustomerGoalManagement({ castId, month, revision, active, loadPlans }: {
  castId: string; month: string; revision: number; active: boolean; loadPlans: boolean
}) {
  const scope = `${castId}:${month}`
  const goalPath = `/api/customer-goals/management?castId=${encodeURIComponent(castId)}&month=${month}`
  const planPath = `/api/planned-visits?cast_id=${encodeURIComponent(castId)}&month=${month}&read_only=1`
  const [dataSnapshot, setData] = useState<Snapshot<CustomerGoalManagementData>>()
  const [planSnapshot, setPlans] = useState<Snapshot<PlannedVisit[]>>()
  const [refresh, setRefresh] = useState(0)
  const [saving, setSaving] = useState(false)
  const mutation = useRef(false)
  const dataRequest = useRef<AbortController | null>(null)
  const planRequest = useRef<AbortController | null>(null)
  const requestKey = `${scope}:${revision}:${refresh}`
  const reload = useCallback(() => setRefresh(value => value + 1), [])

  useEffect(() => {
    if (!active || !castId) return
    const controller = new AbortController()
    dataRequest.current = controller
    void request<CustomerGoalManagementData>(goalPath, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setData({ scope, requestKey, data })
    }).catch(error => {
      if (!controller.signal.aborted) setData(previous => ({ scope, requestKey, data: previous?.scope === scope ? previous.data : undefined, error: error.message }))
    })
    return () => controller.abort()
  }, [active, castId, goalPath, scope, requestKey])

  useEffect(() => {
    if (!loadPlans || !castId) return
    const controller = new AbortController()
    planRequest.current = controller
    void request<PlannedVisit[]>(planPath, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setPlans({ scope, requestKey, data })
    }).catch(error => {
      if (!controller.signal.aborted) setPlans(previous => ({ scope, requestKey, data: previous?.scope === scope ? previous.data : undefined, error: error.message }))
    })
    return () => controller.abort()
  }, [loadPlans, castId, planPath, scope, requestKey])

  const data = dataSnapshot?.scope === scope ? dataSnapshot.data : undefined
  const error = dataSnapshot?.requestKey === requestKey ? dataSnapshot.error : undefined
  const plans = planSnapshot?.scope === scope ? planSnapshot.data : undefined
  const planError = planSnapshot?.requestKey === requestKey ? planSnapshot.error : undefined

  const save = async <T,>(path: string, method: 'PUT' | 'POST' | 'PATCH', body: unknown, apply: (value: T) => void) => {
    if (mutation.current) throw new Error('保存中です')
    mutation.current = true
    setSaving(true)
    try {
      const value = await request<T>(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      apply(value)
      return value
    } finally {
      mutation.current = false
      setSaving(false)
    }
  }

  const updateRow = (id: string, changes: Partial<CustomerGoalManagementData['rows'][number]>) => {
    dataRequest.current?.abort()
    setData(previous => previous?.scope === scope && previous.data ? {
      scope, requestKey,
      data: { ...previous.data, rows: previous.data.rows.map(row => String(row.customer.id) === id ? { ...row, ...changes } : row) },
    } : previous)
  }
  const updatePlan = (plan: PlannedVisit, customerId: string, status: PlannedVisit['status'], expectedId?: number) => {
    if (!Number.isSafeInteger(plan?.id) || String(plan.customer_id) !== customerId || plan.status !== status
      || !plan.planned_date?.startsWith(`${month}-`) || (expectedId !== undefined && plan.id !== expectedId)) {
      throw new Error('来店予定の保存結果を確認できませんでした。一覧を更新してください')
    }
    planRequest.current?.abort()
    setPlans(previous => previous?.scope === scope && previous.data ? {
      scope, requestKey,
      data: [...previous.data.filter(item => item.id !== plan.id), plan],
    } : previous)
  }

  return {
    data, error, plans: plans || noPlans, planError, plansReady: !!plans,
    loading: active && (dataSnapshot?.requestKey !== requestKey || planSnapshot?.requestKey !== requestKey),
    saving, reload,
    saveGoal(input: CustomerGoalInput) {
      return save<{ goal: CustomerMonthlyGoal }>(goalPath, 'PUT', input, ({ goal }) => {
        if (goal?.cast_id !== input.castId || String(goal.customer_id) !== input.customerId || goal.month !== input.month + '-01'
          || !Number.isSafeInteger(goal.revision) || goal.revision <= input.expectedRevision) {
          throw new Error('目標の保存結果を確認できませんでした。一覧を更新してください')
        }
        updateRow(input.customerId, { goal })
      })
    },
    setEventEligible(customerId: string, eventEligible: boolean) {
      return save<{ eventEligible: boolean }>(goalPath, 'PATCH', { castId, customerId, eventEligible }, value => updateRow(customerId, value))
    },
    savePlan(customerId: string, input: GoalManagementPlanInput, plan?: PlannedVisit) {
      if (!plans || planError) throw new Error('来店予定を取得し直してください')
      if (input.planned_date.slice(0, 7) !== month) throw new Error('対象月の来店予定を入力してください')
      return plan
        ? save<PlannedVisit>(`/api/planned-visits/${plan.id}`, 'PATCH', { ...input, expected_updated_at: plan.updated_at }, value => updatePlan(value, customerId, '予定', plan.id))
        : save<PlannedVisit>('/api/planned-visits', 'POST', { ...input, customer_id: Number(customerId), cast_id: castId }, value => updatePlan(value, customerId, '予定'))
    },
    cancelPlan(plan: PlannedVisit) {
      if (!plans || planError) throw new Error('来店予定を取得し直してください')
      return save<PlannedVisit>(`/api/planned-visits/${plan.id}`, 'PATCH', { status: 'キャンセル', expected_updated_at: plan.updated_at }, value => updatePlan(value, String(plan.customer_id), 'キャンセル', plan.id))
    },
  }
}
