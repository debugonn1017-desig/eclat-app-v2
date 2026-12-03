import { requirePermission } from '@/lib/auth'
import {
  CUSTOMER_STAFF_UNCLASSIFIED_BULK_LIMIT,
  type CustomerStaffUnclassifiedBulkAssignment,
} from '@/lib/customerStaffUnclassified'
import { createClient } from '@/lib/supabase/server'
import { isRecord, json, parseCustomerId, parseStaffId, requestError, rpcError } from '../common'

function parseCustomerIds(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > CUSTOMER_STAFF_UNCLASSIFIED_BULK_LIMIT) return null

  const ids = new Set<number>()
  for (const rawId of value) {
    const id = typeof rawId === 'string' ? parseCustomerId(rawId) : null
    if (id === null || ids.has(id)) return null
    ids.add(id)
  }
  return [...ids]
}

function readAssignment(value: unknown, customerIds: number[], staffId: string): CustomerStaffUnclassifiedBulkAssignment | null {
  if (!isRecord(value) || parseStaffId(value.staff_id) !== staffId) return null
  const { assigned_customer_ids: assigned, skipped_customer_ids: skipped } = value
  if (!Array.isArray(assigned) || !Array.isArray(skipped) || assigned.length + skipped.length !== customerIds.length) return null

  const remaining = new Set(customerIds.map(String))
  for (const id of [...assigned, ...skipped]) {
    if (typeof id !== 'string' || !remaining.delete(id)) return null
  }
  return { assigned_customer_ids: assigned, skipped_customer_ids: skipped, staff_id: staffId }
}

export async function POST(request: Request) {
  const fallback = 'お客様の担当を一括で保存できませんでした'
  try {
    await requirePermission('顧客.編集')
    const body: unknown = await request.json().catch(() => null)
    const customerIds = isRecord(body) ? parseCustomerIds(body.customer_ids) : null
    const staffId = isRecord(body) ? parseStaffId(body.staff_id) : null
    if (!customerIds || !staffId || !isRecord(body) || Object.keys(body).length !== 2) {
      return json({ error: `担当者とお客様（${CUSTOMER_STAFF_UNCLASSIFIED_BULK_LIMIT.toLocaleString('ja-JP')}名まで）を確認してください` }, 400)
    }

    const supabase = await createClient()
    const { data, error } = await supabase.rpc('bulk_assign_customer_staff_unclassified', {
      p_customer_ids: customerIds,
      p_staff_id: staffId,
    })
    if (error) return rpcError(error, fallback)
    const assignment = readAssignment(data, customerIds, staffId)
    return assignment ? json(assignment) : json({ error: fallback }, 500)
  } catch (error) {
    return requestError(error, fallback)
  }
}
