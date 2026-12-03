import { NextResponse } from 'next/server'
import { checkPermission, requirePermission } from '@/lib/auth'
import { MAX_CUSTOMER_STAFF_ASSIGNMENTS, parseCustomerStaffIds, type CustomerStaffOption } from '@/lib/customerStaff'
import type {
  CustomerStaffUnclassifiedAssignment,
  CustomerStaffUnclassifiedPageData,
  CustomerStaffUnclassifiedRow,
} from '@/lib/customerStaffUnclassified'
import { createClient } from '@/lib/supabase/server'

const PAGE_SIZE = 30
const MAX_QUERY_LENGTH = 80
const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_HEADERS })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function parseCustomerId(value: unknown): number | null {
  const id = typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && value === value.trim()
    ? Number(value)
    : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null
}

function parseStaffId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length !== 36) return null
  try {
    return parseCustomerStaffIds([value])?.[0]?.toLowerCase() ?? null
  } catch {
    return null
  }
}

function nullableText(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function readTarget(value: unknown): CustomerStaffOption | null {
  if (!isRecord(value)) return null
  const id = parseStaffId(value.id)
  if (!id || typeof value.display_name !== 'string' || !value.display_name.trim()) return null
  return { id, display_name: value.display_name }
}

function readCustomer(value: unknown): CustomerStaffUnclassifiedRow | null {
  if (!isRecord(value)) return null
  const id = parseCustomerId(value.id)
  const { customer_name, nickname, cast_name, region } = value
  if (!id || !nullableText(customer_name) || !nullableText(nickname)
    || !nullableText(cast_name) || !nullableText(region)) return null
  return { id: String(id), customer_name, nickname, cast_name, region }
}

function readPage(value: unknown, canAssign: boolean): CustomerStaffUnclassifiedPageData | null {
  if (!isRecord(value) || !Array.isArray(value.targets) || !Array.isArray(value.customers)
    || typeof value.total_count !== 'number' || !Number.isSafeInteger(value.total_count)
    || value.total_count < value.customers.length) return null

  const targets = value.targets.map(readTarget)
  const customers = value.customers.map(readCustomer)
  const cursor = parseCustomerId(value.next_cursor)
  if (targets.length !== 2 || !targets.every(target => target !== null) || targets[0].id === targets[1].id
    || !customers.every(customer => customer !== null) || (value.next_cursor !== null && !cursor)) return null

  return {
    targets, customers, total_count: value.total_count,
    next_cursor: cursor ? String(cursor) : null, can_assign: canAssign,
  }
}

function rpcError(error: { code: string; details?: string | null }, fallback: string) {
  if (error.details === 'targets_unavailable') {
    return json({ error: '中村さん・フルカワさんのお客様担当アカウントを確認してください', code: 'targets_unavailable' }, 503)
  }
  if (error.code === '42501') return json({ error: 'この操作の権限がありません' }, 403)
  if (error.details === 'assignment_busy' || error.code === '55P03' || error.code === '40P01') {
    return json({ error: '担当を更新中です。一覧を更新してからもう一度お試しください', code: 'assignment_busy' }, 409)
  }
  if (error.code === '40001' || error.code === '23505') {
    return json({ error: '担当またはランクが変更されました。未分類の一覧を更新してください', code: 'already_changed' }, 409)
  }
  if (error.code === '22023' && error.details === 'assignment_limit') {
    return json({ error: `お客様担当は${MAX_CUSTOMER_STAFF_ASSIGNMENTS}人まで登録できます。現在の担当を確認してください`, code: 'assignment_limit' }, 400)
  }
  if (error.code === '22023') return json({ error: 'お客様と担当者を確認してください' }, 400)
  return json({ error: fallback }, 500)
}

function requestError(error: unknown, fallback: string) {
  if (error instanceof Error) {
    if (error.message === 'UNAUTHENTICATED') return json({ error: 'ログインが必要です' }, 401)
    if (error.message === 'FORBIDDEN') return json({ error: 'この操作の権限がありません' }, 403)
  }
  return json({ error: fallback }, 500)
}

export async function GET(request: Request) {
  const fallback = '未分類のお客様を取得できませんでした'
  try {
    const profile = await requirePermission('顧客.閲覧')
    const params = new URL(request.url).searchParams
    const rawCursor = params.get('cursor')
    const cursor = parseCustomerId(rawCursor)
    const query = params.get('q')?.trim() ?? ''
    if ((rawCursor !== null && !cursor) || query.length > MAX_QUERY_LENGTH
      || params.getAll('cursor').length > 1 || params.getAll('q').length > 1) {
      return json({ error: '検索条件を確認してください' }, 400)
    }

    const supabase = await createClient()
    const [{ data, error }, canAssign] = await Promise.all([
      supabase.rpc('list_customer_staff_unclassified', { p_cursor: cursor, p_limit: PAGE_SIZE, p_query: query || null }),
      profile.is_owner ? true : checkPermission('顧客.編集'),
    ])
    if (error) return rpcError(error, fallback)
    const page = readPage(data, canAssign)
    return page ? json(page) : json({ error: fallback }, 500)
  } catch (error) {
    return requestError(error, fallback)
  }
}

export async function POST(request: Request) {
  const fallback = 'お客様の担当を保存できませんでした'
  try {
    await requirePermission('顧客.編集')
    const body: unknown = await request.json().catch(() => null)
    const customerId = isRecord(body) ? parseCustomerId(body.customer_id) : null
    const staffId = isRecord(body) ? parseStaffId(body.staff_id) : null
    if (!customerId || !staffId || !isRecord(body) || Object.keys(body).length !== 2) {
      return json({ error: 'お客様と担当者を選んでください' }, 400)
    }

    const supabase = await createClient()
    const { data, error } = await supabase.rpc('assign_customer_staff_unclassified', { p_customer_id: customerId, p_staff_id: staffId })
    if (error) return rpcError(error, fallback)
    if (!isRecord(data) || parseCustomerId(data.customer_id) !== customerId || parseStaffId(data.staff_id) !== staffId) {
      return json({ error: fallback }, 500)
    }
    const assignment: CustomerStaffUnclassifiedAssignment = { customer_id: String(customerId), staff_id: staffId }
    return json(assignment)
  } catch (error) {
    return requestError(error, fallback)
  }
}
