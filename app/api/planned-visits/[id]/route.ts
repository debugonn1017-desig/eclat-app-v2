// 来店予定の個別操作
//   PATCH  /api/planned-visits/[id] -> 編集・ステータス変更
//   PATCH  /api/planned-visits/[id]?calendar=1 -> スタッフ用カレンダーから編集・キャンセル
//   DELETE /api/planned-visits/[id] -> 削除
import { NextResponse } from 'next/server'
import { requireUser, checkPermission } from '@/lib/auth'
import { businessDateJST } from '@/lib/dateUtils'
import { calendarPlanFields, parseCalendarPlanChanges } from '@/lib/plannedVisitCalendar'
import { createClient } from '@/lib/supabase/server'

const conflict = '別の画面で来店予定が変更されました。一覧を更新してください。'
const calendarPatchFields = new Set<string>(['expected_updated_at', 'status', ...calendarPlanFields])
const versionFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/

/**
 * 来店予定が操作者のスコープに入っているか検証する。
 * スタッフは「顧客.編集」権限が必要、キャストは自分の顧客のみ。
 */
async function verifyOwnership(plannedVisitId: number) {
  const profile = await requireUser()
  if (profile.role === 'admin') {
    if (!profile.is_owner) {
      const allowed = await checkPermission('顧客.編集')
      if (!allowed) throw new Error('FORBIDDEN')
    }
    return profile
  }
  // キャストは予定の顧客が自分の担当か確認
  const supabase = await createClient()
  const { data: pv } = await supabase
    .from('planned_visits')
    .select('customer_id, customers!inner(cast_name)')
    .eq('id', plannedVisitId)
    .single() as { data: { customer_id: number; customers: { cast_name: string } | { cast_name: string }[] } | null }
  if (!pv) throw new Error('NOT_FOUND')
  const c = Array.isArray(pv.customers) ? pv.customers[0] : pv.customers
  if (c?.cast_name !== profile.cast_name) throw new Error('FORBIDDEN')
  return profile
}

async function patchFromCalendar(request: Request, id: string) {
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

  const planId = Number(id)
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(planId) || planId < 1) {
    return NextResponse.json({ error: '対象が見つかりません' }, { status: 404 })
  }
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !calendarPatchFields.has(key))) {
    return NextResponse.json({ error: '不正なリクエスト' }, { status: 400 })
  }

  const expectedUpdatedAt = body.expected_updated_at
  if (typeof expectedUpdatedAt !== 'string' || !versionFormat.test(expectedUpdatedAt) || !Number.isFinite(Date.parse(expectedUpdatedAt))) {
    return NextResponse.json({ error: '来店予定を取得し直してください' }, { status: 400 })
  }

  const cutoff = businessDateJST()
  let changes
  if (body.status !== undefined) {
    if (body.status !== 'キャンセル' || Object.keys(body).length !== 2) {
      return NextResponse.json({ error: '不正なリクエスト' }, { status: 400 })
    }
    changes = { status: 'キャンセル' }
  } else {
    changes = parseCalendarPlanChanges(body, cutoff)
    if (typeof changes === 'string') return NextResponse.json({ error: changes }, { status: 400 })
    if (!Object.keys(changes).length) {
      return NextResponse.json({ error: '変更内容を入力してください' }, { status: 400 })
    }
  }

  // 同じミリ秒に保存されても、前の更新日時を再利用しない。
  const updatedAt = new Date(Math.max(Date.now(), Date.parse(expectedUpdatedAt) + 1)).toISOString()
  const supabase = await createClient()
  const { data, error } = await supabase.from('planned_visits')
    .update({ ...changes, updated_at: updatedAt })
    .eq('id', planId)
    .eq('updated_at', expectedUpdatedAt)
    .eq('status', '予定')
    .is('visit_id', null)
    .is('group_id', null)
    .gte('planned_date', cutoff)
    .select()
    .maybeSingle()

  if (error) return NextResponse.json({ error: '来店予定を保存できませんでした' }, { status: 500 })
  if (!data) return NextResponse.json({ error: conflict }, { status: 409 })
  return NextResponse.json(data)
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    if (new URL(request.url).searchParams.get('calendar') === '1') {
      return await patchFromCalendar(request, id)
    }
    await verifyOwnership(Number(id))
    const supabase = await createClient()

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: '不正なリクエスト' }, { status: 400 })
    }

    const expectedUpdatedAt = body.expected_updated_at
    if (expectedUpdatedAt !== undefined && (typeof expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(expectedUpdatedAt)))) {
      return NextResponse.json({ error: '来店予定を取得し直してください' }, { status: 400 })
    }

    const payload: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    }

    // 編集可能フィールド
    if (body.planned_date !== undefined) payload.planned_date = body.planned_date
    if (body.planned_time !== undefined) payload.planned_time = body.planned_time || null
    if (body.party_size !== undefined) payload.party_size = body.party_size ? Number(body.party_size) : null
    if (body.has_douhan !== undefined) payload.has_douhan = typeof body.has_douhan === 'boolean' ? body.has_douhan : null
    if (body.has_vip_room !== undefined) {
      if (typeof body.has_vip_room !== 'boolean') {
        return NextResponse.json({ error: 'VIPルームの有無を選んでください' }, { status: 400 })
      }
      payload.has_vip_room = body.has_vip_room
    }
    if (body.memo !== undefined) payload.memo = body.memo || null

    // ステータス変更
    if (body.status === 'キャンセル') {
      payload.status = 'キャンセル'
    }
    if (body.status === '来店済み') {
      payload.status = '来店済み'
      if (body.visit_id) payload.visit_id = body.visit_id
    }
    if (body.status === '予定') {
      payload.status = '予定'
      payload.visit_id = null
    }

    const update = supabase.from('planned_visits').update(payload).eq('id', Number(id))
    const { data, error } = expectedUpdatedAt === undefined
      ? await update.select().single()
      : await update.eq('updated_at', expectedUpdatedAt).eq('status', '予定').select().maybeSingle()

    if (!error && !data) {
      return NextResponse.json({ error: conflict }, { status: 409 })
    }

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json(data)
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error'
    if (msg === 'UNAUTHENTICATED') {
      return NextResponse.json({ error: 'ログインが必要です' }, { status: 401 })
    }
    if (msg === 'FORBIDDEN') {
      return NextResponse.json({ error: 'この操作の権限がありません' }, { status: 403 })
    }
    if (msg === 'NOT_FOUND') {
      return NextResponse.json({ error: '対象が見つかりません' }, { status: 404 })
    }
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    await verifyOwnership(Number(id))
    const supabase = await createClient()

    const { error } = await supabase
      .from('planned_visits')
      .delete()
      .eq('id', Number(id))

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ ok: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error'
    if (msg === 'UNAUTHENTICATED') {
      return NextResponse.json({ error: 'ログインが必要です' }, { status: 401 })
    }
    if (msg === 'FORBIDDEN') {
      return NextResponse.json({ error: 'この操作の権限がありません' }, { status: 403 })
    }
    if (msg === 'NOT_FOUND') {
      return NextResponse.json({ error: '対象が見つかりません' }, { status: 404 })
    }
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
