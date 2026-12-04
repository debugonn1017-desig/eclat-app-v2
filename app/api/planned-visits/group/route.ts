import { NextResponse } from 'next/server'
import { checkPermission, requireUser } from '@/lib/auth'
import { businessDateJST } from '@/lib/dateUtils'
import { calendarPlanFields, parseCalendarPlanChanges } from '@/lib/plannedVisitCalendar'
import { GOAL_UUID } from '@/lib/starCustomerGoals'
import { createClient } from '@/lib/supabase/server'

const groupFields = new Set<string>(['anchor_id', 'expected_updated_at', 'members', ...calendarPlanFields])
const cancelFields = new Set(['anchor_id', 'expected_updated_at', 'status'])
const memberFields = new Set(['customer_id', 'cast_id', 'existing_plan_id', 'expected_updated_at'])
const versionFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/

type GroupMember = {
  customer_id: number
  cast_id: string
  existing_plan_id?: number
  expected_updated_at?: string
}

type GroupArguments = {
  p_anchor_id: number | null
  p_expected_updated_at: string | null
  p_planned_date: string | null
  p_planned_time: string | null
  p_party_size: number | null
  p_has_douhan: boolean | null
  p_has_vip_room?: boolean
  p_memo: string | null
  p_members: GroupMember[]
  p_cancel: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function parseId(value: unknown): number | null {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function validVersion(value: unknown): value is string {
  return typeof value === 'string' && versionFormat.test(value) && Number.isFinite(Date.parse(value))
}

function parseMember(value: unknown): GroupMember | null {
  if (!isRecord(value) || Object.keys(value).some(key => !memberFields.has(key))) return null
  const customerId = parseId(value.customer_id)
  const castId = value.cast_id
  if (!customerId || typeof castId !== 'string' || !GOAL_UUID.test(castId)) return null

  const member: GroupMember = { customer_id: customerId, cast_id: castId }
  if (value.existing_plan_id !== undefined) {
    const existingId = parseId(value.existing_plan_id)
    if (!existingId) return null
    member.existing_plan_id = existingId
  }
  if (value.expected_updated_at !== undefined) {
    if (!member.existing_plan_id || !validVersion(value.expected_updated_at)) return null
    member.expected_updated_at = value.expected_updated_at
  }
  return member
}

function parseGroupArguments(value: unknown): GroupArguments | string {
  if (!isRecord(value)) return '不正なリクエストです'
  const cancel = value.status === 'キャンセル'
  const allowedFields = cancel ? cancelFields : groupFields
  if (Object.keys(value).some(key => !allowedFields.has(key))) return '不正なリクエストです'

  const anchor = parseId(value.anchor_id)
  if (!anchor && (value.anchor_id != null || cancel)) return '対象の来店予定を選択してください'
  const providedVersion = value.expected_updated_at
  const version = validVersion(providedVersion) ? providedVersion : null
  if (anchor ? !version : providedVersion != null) return '来店予定を取得し直してください'
  const args: GroupArguments = {
    p_anchor_id: anchor,
    p_expected_updated_at: version,
    p_planned_date: null,
    p_planned_time: null,
    p_party_size: null,
    p_has_douhan: null,
    p_memo: null,
    p_members: [],
    p_cancel: cancel,
  }
  if (cancel) return args

  const preserveDouhan = anchor != null && value.has_douhan === null
  const changes = parseCalendarPlanChanges(preserveDouhan ? { ...value, has_douhan: undefined } : value, businessDateJST())
  if (typeof changes === 'string') return changes
  if (!changes.planned_date) return '正しい来店予定日を入力してください'
  if (!preserveDouhan && typeof changes.has_douhan !== 'boolean') return '同伴の有無を選んでください'
  if (!Array.isArray(value.members) || (!anchor && value.members.length < 2)) {
    return '同じ組のお客様を選択してください'
  }

  const customerIds = new Set<number>()
  const existingPlanIds = new Set(anchor == null ? [] : [anchor])
  for (const valueMember of value.members) {
    const member = parseMember(valueMember)
    if (!member) return 'お客様と担当キャストを選び直してください'
    if (customerIds.has(member.customer_id)) return '同じお客様が重複しています'
    if (member.existing_plan_id != null) {
      if (existingPlanIds.has(member.existing_plan_id)) return '同じ来店予定が重複しています'
      existingPlanIds.add(member.existing_plan_id)
    }
    customerIds.add(member.customer_id)
    args.p_members.push(member)
  }

  args.p_planned_date = changes.planned_date
  args.p_planned_time = changes.planned_time ?? null
  args.p_party_size = changes.party_size ?? null
  args.p_has_douhan = changes.has_douhan ?? null
  if (changes.has_vip_room !== undefined) args.p_has_vip_room = changes.has_vip_room
  args.p_memo = changes.memo ?? null
  return args
}

function groupError(error: { code: string; details: string | null }) {
  if (error.code === '42501') return NextResponse.json({ error: 'この操作の権限がありません' }, { status: 403 })
  if (error.code === '22023' && error.details === 'party_size_too_small') {
    return NextResponse.json({ error: '合計人数は選択したお客様の人数以上を入力してください' }, { status: 400 })
  }
  if (error.code === '22023') return NextResponse.json({ error: '組の日時・人数・お客様を確認してください' }, { status: 400 })
  if (error.code === '40001' && error.details === 'existing_plan_required') {
    return NextResponse.json({ error: '同じ日の予定が登録されています。既存の予定を選んで組に追加してください', code: 'existing_plan_required' }, { status: 409 })
  }
  if (error.code === '40001' || error.code === '23505') {
    return NextResponse.json({ error: '来店予定や担当キャストが変更されています。一覧を取得し直してください' }, { status: 409 })
  }
  return NextResponse.json({ error: '組の来店予定を保存できませんでした' }, { status: 500 })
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

    const body: unknown = await request.json().catch(() => null)
    const args = parseGroupArguments(body)
    if (typeof args === 'string') return NextResponse.json({ error: args }, { status: 400 })

    const supabase = await createClient()
    const { data, error } = await supabase.rpc('save_planned_visit_group', args)
    if (error) return groupError(error)
    if (!isRecord(data) || !parseId(data.id) || typeof data.group_id !== 'string' || typeof data.planned_date !== 'string') {
      return NextResponse.json({ error: '組の来店予定の保存結果を確認できませんでした' }, { status: 500 })
    }
    return NextResponse.json({ id: data.id, group_id: data.group_id, planned_date: data.planned_date }, {
      status: args.p_anchor_id == null ? 201 : 200,
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'UNAUTHENTICATED') {
      return NextResponse.json({ error: 'ログインが必要です' }, { status: 401 })
    }
    return NextResponse.json({ error: '組の来店予定を保存できませんでした' }, { status: 500 })
  }
}
