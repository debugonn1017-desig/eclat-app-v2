import { NextResponse } from 'next/server'
import { MAX_CUSTOMER_STAFF_ASSIGNMENTS, parseCustomerStaffIds } from '@/lib/customerStaff'

const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }

export function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_HEADERS })
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

export function parseCustomerId(value: unknown): number | null {
  const id = typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && value === value.trim()
    ? Number(value)
    : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null
}

export function parseStaffId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length !== 36) return null
  try {
    return parseCustomerStaffIds([value])?.[0]?.toLowerCase() ?? null
  } catch {
    return null
  }
}

export function rpcError(error: { code: string; details?: string | null }, fallback: string) {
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

export function requestError(error: unknown, fallback: string) {
  if (error instanceof Error) {
    if (error.message === 'UNAUTHENTICATED') return json({ error: 'ログインが必要です' }, 401)
    if (error.message === 'FORBIDDEN') return json({ error: 'この操作の権限がありません' }, 403)
  }
  return json({ error: fallback }, 500)
}
