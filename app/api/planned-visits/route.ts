// 来店予定 CRUD
//   GET  /api/planned-visits?customer_id=X  -> list planned visits for a customer
//   GET  /api/planned-visits?cast_id=X&month=YYYY-MM  -> list by cast & month
//   GET  /api/planned-visits?calendar=1&month=YYYY-MM  -> staff calendar
//   POST /api/planned-visits  -> create a new planned visit
//   POST /api/planned-visits?calendar=1  -> create from the staff calendar
import { NextRequest, NextResponse } from 'next/server'
import { requireUser, checkPermission } from '@/lib/auth'
import { businessDateJST } from '@/lib/dateUtils'
import { createClient } from '@/lib/supabase/server'
import { GOAL_UUID, goalMonthBounds, validGoalMonth } from '@/lib/starCustomerGoals'
import { parseCalendarPlanChanges, type PlannedVisitCalendarItem } from '@/lib/plannedVisitCalendar'
import type { PlannedVisit } from '@/types'

async function autoCancelExpired() {
  const supabase = await createClient()

  await supabase
    .from('planned_visits')
    .update({ status: 'キャンセル', updated_at: new Date().toISOString() })
    .eq('status', '予定')
    .lt('planned_date', businessDateJST())
}

export async function GET(request: NextRequest) {
  try {
    const profile = await requireUser()
    // ⚠ 権限チェック: スタッフは「顧客.閲覧」が必要、キャストは自分の顧客のみ閲覧可
    if (profile.role === 'admin' && !profile.is_owner) {
      const allowed = await checkPermission('顧客.閲覧')
      if (!allowed) {
        return NextResponse.json({ error: '顧客.閲覧 の権限がありません' }, { status: 403 })
      }
    }
    const supabase = await createClient()

    const { searchParams } = new URL(request.url)
    const customerId = searchParams.get('customer_id')
    const castId = searchParams.get('cast_id')
    const month = searchParams.get('month')

    if (searchParams.get('calendar') === '1') {
      if (profile.role !== 'admin') {
        return NextResponse.json({ error: '来店予定カレンダーはスタッフ専用です' }, { status: 403 })
      }
      if (searchParams.has('customer_id') || searchParams.has('cast_id') || !validGoalMonth(month)) {
        return NextResponse.json({ error: '対象月を正しく指定してください' }, { status: 400 })
      }

      const { start, end } = goalMonthBounds(month)
      const cutoff = businessDateJST()
      const from = start < cutoff ? cutoff : start
      const plans: PlannedVisitCalendarItem[] = []
      const groups = new Map<string, NonNullable<PlannedVisitCalendarItem['group']>>()
      let afterId = 0
      for (;;) {
        const { data, error } = await supabase.from('planned_visits')
          .select('id,customer_id,planned_date,planned_time,party_size,has_douhan,has_vip_room,memo,updated_at,group:planned_visit_groups!planned_visits_group_id_fkey(id,party_size,updated_at),customers!inner(customer_name,cast_name)')
          .eq('status', '予定').gte('planned_date', from).lt('planned_date', end)
          .gt('id', afterId).order('id').limit(200)
        if (error) return NextResponse.json({ error: '来店予定を取得できませんでした' }, { status: 500 })
        if (!data.length) break
        for (const { customers, customer_id, group, ...plan } of data) {
          const customer = Array.isArray(customers) ? customers[0] : customers
          const item: PlannedVisitCalendarItem = {
            ...plan, customer_id: String(customer_id),
            customer_name: customer?.customer_name ?? '',
            cast_name: customer?.cast_name ?? '',
          }
          const shared = Array.isArray(group) ? group[0] : group
          if (shared) {
            const calendarGroup: NonNullable<PlannedVisitCalendarItem['group']> = groups.get(shared.id)
              ?? { id: shared.id, party_size: shared.party_size, updated_at: shared.updated_at, members: [] }
            calendarGroup.members.push({
              id: item.id, customer_id: item.customer_id, customer_name: item.customer_name,
              cast_name: item.cast_name, has_douhan: item.has_douhan, has_vip_room: item.has_vip_room, memo: item.memo,
            })
            groups.set(shared.id, calendarGroup)
            item.group = calendarGroup
          }
          plans.push(item)
        }
        afterId = data[data.length - 1].id
      }
      return NextResponse.json(plans, { headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie' } })
    }

    if (searchParams.get('read_only') === '1') {
      if (customerId || !castId || !GOAL_UUID.test(castId) || !validGoalMonth(month)) {
        return NextResponse.json({ error: 'キャストと対象月を指定してください' }, { status: 400 })
      }
      if (profile.role === 'cast' && castId !== profile.id) {
        return NextResponse.json({ error: 'このキャストの来店予定は閲覧できません' }, { status: 403 })
      }
      const { data: cast, error: castError } = await supabase
        .from('profiles').select('cast_name').eq('id', castId).eq('role', 'cast').maybeSingle()
      if (castError) return NextResponse.json({ error: '担当キャストを確認できませんでした' }, { status: 500 })
      if (!cast?.cast_name) return NextResponse.json({ error: '担当キャストが見つかりません' }, { status: 404 })

      const { start, end } = goalMonthBounds(month)
      // 既存の翌朝04:00締めを表示に適用し、一覧を開くだけでは予定を書き換えない。
      const cutoffDate = businessDateJST()
      const result: Record<string, unknown>[] = []
      let afterId = 0
      for (;;) {
        const { data, error } = await supabase.from('planned_visits')
          .select('*, customers!inner(cast_name)')
          .eq('customers.cast_name', cast.cast_name)
          .gte('planned_date', start).lt('planned_date', end)
          .gt('id', afterId).order('id').limit(200)
        if (error) return NextResponse.json({ error: '来店予定を取得できませんでした' }, { status: 500 })
        if (!data.length) break
        for (const plan of data) {
          result.push({ ...plan, customers: undefined, cast_name: cast.cast_name, status: plan.status === '予定' && plan.planned_date < cutoffDate ? 'キャンセル' : plan.status })
        }
        afterId = data[data.length - 1].id
      }
      return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie' } })
    }

    await autoCancelExpired()

    let query = supabase
      .from('planned_visits')
      .select('*, customers!inner(customer_name, cast_name)')
      .order('planned_date', { ascending: true })

    // キャストは自分の顧客のみ
    if (profile.role === 'cast' && profile.cast_name) {
      query = query.eq('customers.cast_name', profile.cast_name)
    }

    if (customerId) {
      query = query.eq('customer_id', Number(customerId))
    }

    if (castId && month) {
      // キャストの月別来店予定 — キャストの担当顧客名で絞り込み
      if (!validGoalMonth(month)) return NextResponse.json({ error: '対象月が不正です' }, { status: 400 })
      const { start: startDate, end: endDate } = goalMonthBounds(month)

      // キャストのcast_nameを取得
      const { data: castProfile } = await supabase
        .from('profiles')
        .select('cast_name')
        .eq('id', castId)
        .single()

      if (castProfile?.cast_name) {
        // 担当顧客のcast_nameで絞り込み（cast_idではなく顧客の担当キャストで検索）
        query = query
          .eq('customers.cast_name', castProfile.cast_name)
          .gte('planned_date', startDate)
          .lt('planned_date', endDate)
      } else {
        // フォールバック: cast_idで検索
        query = query
          .eq('cast_id', castId)
          .gte('planned_date', startDate)
          .lt('planned_date', endDate)
      }
    }

    const { data, error } = await query

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    // flatten customer info
    const result = (data ?? []).map((row: Record<string, unknown>) => {
      const customers = row.customers as { customer_name: string; cast_name: string } | null
      return {
        ...row,
        customer_name: customers?.customer_name ?? '',
        cast_name: customers?.cast_name ?? '',
        customers: undefined,
      }
    })

    return NextResponse.json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error'
    if (msg === 'UNAUTHENTICATED') {
      return NextResponse.json({ error: 'ログインが必要です' }, { status: 401 })
    }
    if (msg === 'FORBIDDEN') {
      return NextResponse.json({ error: 'この操作の権限がありません' }, { status: 403 })
    }
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

type PlannedVisitInsert = Pick<PlannedVisit,
  'customer_id' | 'cast_id' | 'planned_date' | 'planned_time' | 'party_size' | 'has_douhan' | 'has_vip_room' | 'memo' | 'status'
>

function parseCalendarPlan(body: Record<string, unknown>): PlannedVisitInsert | string {
  const customerId = typeof body.customer_id === 'string' && /^\d+$/.test(body.customer_id)
    ? Number(body.customer_id) : body.customer_id
  if (typeof customerId !== 'number' || !Number.isSafeInteger(customerId) || customerId < 1) {
    return 'お客様を選択してください'
  }
  const castId = body.cast_id
  if (typeof castId !== 'string' || !GOAL_UUID.test(castId)) return '担当キャストを選択してください'

  const changes = parseCalendarPlanChanges(body, businessDateJST())
  if (typeof changes === 'string') return changes
  if (!changes.planned_date) return '正しい来店予定日を入力してください'
  if (typeof changes.has_douhan !== 'boolean') return '同伴の有無を選んでください'
  return {
    customer_id: customerId, cast_id: castId, status: '予定',
    planned_date: changes.planned_date, planned_time: changes.planned_time ?? null,
    party_size: changes.party_size ?? null, has_douhan: changes.has_douhan,
    has_vip_room: changes.has_vip_room ?? false, memo: changes.memo ?? null,
  }
}

async function insertPlannedVisit(supabase: Awaited<ReturnType<typeof createClient>>, payload: PlannedVisitInsert) {
  const { data, error } = await supabase.from('planned_visits').insert([payload]).select().single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json(data, { status: 201 })
}

export async function POST(request: Request) {
  try {
    const profile = await requireUser()
    const isCalendar = new URL(request.url).searchParams.get('calendar') === '1'
    if (isCalendar && profile.role !== 'admin') {
      return NextResponse.json({ error: '来店予定カレンダーはスタッフ専用です' }, { status: 403 })
    }
    if (isCalendar && !profile.is_owner && !(await checkPermission('顧客.閲覧'))) {
      return NextResponse.json({ error: '顧客.閲覧 の権限がありません' }, { status: 403 })
    }
    // ⚠ 権限チェック: スタッフは「顧客.編集」が必要
    if (profile.role === 'admin' && !profile.is_owner) {
      const allowed = await checkPermission('顧客.編集')
      if (!allowed) {
        return NextResponse.json({ error: '顧客.編集 の権限がありません' }, { status: 403 })
      }
    }
    const supabase = await createClient()

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: '不正なリクエスト' }, { status: 400 })
    }

    if (isCalendar) {
      const payload = parseCalendarPlan(body)
      if (typeof payload === 'string') return NextResponse.json({ error: payload }, { status: 400 })

      const [customer, cast] = await Promise.all([
        supabase.from('customers').select('cast_name').eq('id', payload.customer_id).maybeSingle(),
        supabase.from('profiles').select('cast_name').eq('id', payload.cast_id).eq('role', 'cast').eq('is_active', true).maybeSingle(),
      ])
      if (customer.error || cast.error) return NextResponse.json({ error: 'お客様の担当情報を確認できませんでした' }, { status: 500 })
      if (!customer.data) return NextResponse.json({ error: 'お客様が見つかりません' }, { status: 404 })
      if (!cast.data?.cast_name || customer.data.cast_name !== cast.data.cast_name) {
        return NextResponse.json({ error: '現在の担当キャストを確認し、お客様を選び直してください' }, { status: 409 })
      }
      return await insertPlannedVisit(supabase, payload)
    }

    const customerId = Number(body.customer_id)
    if (!customerId || isNaN(customerId)) {
      return NextResponse.json({ error: '顧客IDが必要です' }, { status: 400 })
    }

    // ⚠ キャストは自分の顧客にのみ来店予定を作成できる
    if (profile.role === 'cast') {
      const { data: cust } = await supabase
        .from('customers')
        .select('cast_name')
        .eq('id', customerId)
        .single()
      if (cust?.cast_name !== profile.cast_name) {
        return NextResponse.json({ error: 'この顧客への操作権限がありません' }, { status: 403 })
      }
    }

    if (!body.planned_date) {
      return NextResponse.json({ error: '来店予定日は必須です' }, { status: 400 })
    }

    if (body.has_vip_room !== undefined && typeof body.has_vip_room !== 'boolean') {
      return NextResponse.json({ error: 'VIPルームの有無を選んでください' }, { status: 400 })
    }

    // cast_idの決定: リクエストで指定 > 顧客の担当キャスト > ログインユーザー
    let castId = profile.id
    if (body.cast_id) {
      // 明示的に指定された場合（管理者が別キャストの予定を追加）
      castId = body.cast_id
    } else {
      // 顧客の担当キャスト名からprofile IDを取得
      const { data: cust } = await supabase
        .from('customers')
        .select('cast_name')
        .eq('id', customerId)
        .single()
      if (cust?.cast_name) {
        const { data: castProfile } = await supabase
          .from('profiles')
          .select('id')
          .eq('cast_name', cust.cast_name)
          .single()
        if (castProfile) castId = castProfile.id
      }
    }

    const payload: PlannedVisitInsert = {
      customer_id: customerId,
      cast_id: castId,
      planned_date: body.planned_date,
      planned_time: body.planned_time || null,
      party_size: body.party_size ? Number(body.party_size) : null,
      has_douhan: typeof body.has_douhan === 'boolean' ? body.has_douhan : null,
      has_vip_room: body.has_vip_room ?? false,
      memo: body.memo || null,
      status: '予定',
    }

    return await insertPlannedVisit(supabase, payload)
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error'
    if (msg === 'UNAUTHENTICATED') {
      return NextResponse.json({ error: 'ログインが必要です' }, { status: 401 })
    }
    if (msg === 'FORBIDDEN') {
      return NextResponse.json({ error: 'この操作の権限がありません' }, { status: 403 })
    }
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
