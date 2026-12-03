import { NextResponse } from 'next/server'
import { checkPermission, requireUser } from '@/lib/auth'
import { GOAL_UUID } from '@/lib/starCustomerGoals'
import { createClient } from '@/lib/supabase/server'

const moveFields = new Set([
  'member_id', 'expected_member_updated_at', 'source_group_id', 'expected_source_group_updated_at',
  'destination_id', 'expected_destination_updated_at', 'source_party_size', 'destination_party_size',
])
const versionFormat = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
const staleCodes = new Set(['stale_source', 'stale_member', 'stale_destination'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function parseId(value: unknown): number | null {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) && value === value.trim() ? Number(value) : value
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function isDate(value: string): boolean {
  if (value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const midnight = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().slice(0, 10) === value
}

function isVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const matched = versionFormat.exec(value)
  return matched != null && matched[0] === value && isDate(matched[1]) && Number.isFinite(Date.parse(value))
}

function isGroupId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && GOAL_UUID.test(value)
}

function validPartySize(value: unknown, minimum: 0 | 1): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= 999)
}

function parseMoveArguments(value: unknown) {
  if (!isRecord(value) || Object.keys(value).some(key => !moveFields.has(key))) return '不正なリクエストです'

  const memberId = parseId(value.member_id)
  const destinationId = parseId(value.destination_id)
  const sourceGroupId = value.source_group_id
  if (!memberId || !destinationId || memberId === destinationId || !isGroupId(sourceGroupId)) {
    return '移すお客様と移動先の予定を選んでください'
  }
  if (!isVersion(value.expected_member_updated_at) || !isVersion(value.expected_source_group_updated_at)
    || !isVersion(value.expected_destination_updated_at)) {
    return '移動元と移動先の予定を取得し直してください'
  }
  if (!validPartySize(value.source_party_size, 0) || !validPartySize(value.destination_party_size, 1)) {
    return '移動元と移動先の合計人数を確認してください'
  }

  return {
    p_member_id: memberId,
    p_expected_member_updated_at: value.expected_member_updated_at,
    p_source_group_id: sourceGroupId.toLowerCase(),
    p_expected_source_group_updated_at: value.expected_source_group_updated_at,
    p_destination_id: destinationId,
    p_expected_destination_updated_at: value.expected_destination_updated_at,
    p_source_party_size: value.source_party_size,
    p_destination_party_size: value.destination_party_size,
  }
}

function moveError(error: { code: string; details: string | null }) {
  if (error.code === '42501') return NextResponse.json({ error: 'この操作の権限がありません' }, { status: 403 })
  if (error.code === '40001' || error.code === '23505') {
    const code = error.details && staleCodes.has(error.details) ? error.details : undefined
    return NextResponse.json({ error: '移動する予定または組が変更されています。一覧を取得し直してください', code }, { status: 409 })
  }
  if (error.code === '22023') {
    const messages = {
      source_party_size_too_small: '移動元に残るお客様の人数以上を入力してください',
      destination_party_size_too_small: '移動先に加わるお客様を含めた人数以上を入力してください',
      same_group: '現在と別の組を選んでください',
      destination_customer_exists: 'このお客様はすでに移動先の組に入っています',
      invalid_destination_time: '移動先の来店時間を確認してから、もう一度お試しください',
    }
    const detail = error.details
    if (detail && Object.hasOwn(messages, detail)) {
      return NextResponse.json({ error: messages[detail as keyof typeof messages], code: detail }, { status: 400 })
    }
    return NextResponse.json({ error: '移すお客様と両方の組の合計人数を確認してください' }, { status: 400 })
  }
  return NextResponse.json({ error: '来店予定を別の組へ移せませんでした' }, { status: 500 })
}

export async function POST(request: Request) {
  try {
    const profile = await requireUser()
    if (profile.role !== 'admin') {
      return NextResponse.json({ error: '来店予定カレンダーはスタッフ専用です' }, { status: 403 })
    }
    if (!profile.is_owner) {
      for (const permission of ['顧客.閲覧', '顧客.編集']) {
        if (!(await checkPermission(permission))) {
          return NextResponse.json({ error: `${permission} の権限がありません` }, { status: 403 })
        }
      }
    }

    const args = parseMoveArguments(await request.json().catch(() => null))
    if (typeof args === 'string') return NextResponse.json({ error: args }, { status: 400 })

    const supabase = await createClient()
    const { data, error } = await supabase.rpc('move_planned_visit_group_member', args)
    if (error) return moveError(error)
    if (!isRecord(data) || parseId(data.id) !== args.p_member_id
      || data.source_group_id !== args.p_source_group_id || !isGroupId(data.group_id)
      || data.group_id.toLowerCase() === args.p_source_group_id
      || typeof data.planned_date !== 'string' || !isDate(data.planned_date)) {
      return NextResponse.json({ error: '来店予定の移動結果を確認できませんでした' }, { status: 500 })
    }
    return NextResponse.json({
      id: args.p_member_id, source_group_id: data.source_group_id,
      group_id: data.group_id, planned_date: data.planned_date,
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'UNAUTHENTICATED') {
      return NextResponse.json({ error: 'ログインが必要です' }, { status: 401 })
    }
    return NextResponse.json({ error: '来店予定を別の組へ移せませんでした' }, { status: 500 })
  }
}
