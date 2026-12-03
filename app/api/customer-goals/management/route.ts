import { NextResponse } from 'next/server'
import type { Customer } from '@/types'
import {
  customerGoalExtractionPeriod,
  customerGoalManagementCandidate,
  type CustomerGoalManagementData,
  type CustomerGoalManagementRow,
  type GoalManagementVisit,
} from '@/lib/customerGoalManagement'
import { todayJST } from '@/lib/dateUtils'
import {
  GOAL_COLUMNS,
  GOAL_UUID,
  goalMonthBounds,
  validGoalMonth,
  validateCustomerGoal,
  type CustomerGoalInput,
  type CustomerMonthlyGoal,
} from '@/lib/starCustomerGoals'
import { StarLogError, starCustomerId, starLogSession } from '@/lib/starLogServer'
import { fetchAllPaginated } from '@/lib/supabaseHelpers'

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }
const VISIT_COLUMNS = 'id,customer_id,visit_date,visit_time,amount_spent,party_size,has_douhan,has_after,nomination_status_at_visit,table_number,memo,companion_honshimei,companion_banai'
const CUSTOMER_BATCH_SIZE = 200
type ManagementSession = Awaited<ReturnType<typeof managementSession>>
type Metrics = { customer_id: string | number; last_visit: string | null; total_sales: number | string; total_visits: number | string }
type EventEligibility = { customer_id: string | number; event_eligible: boolean }

async function managementSession(castId: string, write = false) {
  if (!GOAL_UUID.test(castId)) throw new StarLogError('キャストが不正です', 400)
  const auth = await starLogSession(write)
  if (auth.profile.role === 'cast' && auth.profile.id !== castId) throw new StarLogError('担当の範囲外です', 403)
  const { data: cast, error } = await auth.client.from('profiles').select('id,cast_name,role,is_active').eq('id', castId).maybeSingle()
  if (error) throw error
  if (!cast || cast.role !== 'cast' || !cast.cast_name || !cast.is_active) throw new StarLogError('キャストを表示できません', 404)
  return { ...auth, cast }
}

function failure(error: unknown) {
  const status = error instanceof StarLogError ? error.status : 503
  const message = error instanceof StarLogError ? error.message : '目標・実績を取得または保存できませんでした。再取得してください'
  return NextResponse.json({ error: message }, { status, headers })
}

async function readBody(request: Request): Promise<unknown> {
  try { return await request.json() } catch { throw new StarLogError('入力の形式が不正です', 400) }
}

async function assertEligibleCustomer({ client, cast }: ManagementSession, customerId: number) {
  const { data: customer, error } = await client.from('customers')
    .select('id,customer_rank,nomination_status,is_starred,region')
    .eq('id', customerId).eq('cast_name', cast.cast_name).maybeSingle()
  if (error) throw error
  if (!customer) throw new StarLogError('担当が変更されたか、お客様を編集できません', 403)
  if (!customerGoalManagementCandidate(customer)) throw new StarLogError('表示対象から外れています。一覧を更新してください', 409)
  if (customer.nomination_status === '本指名' && customer.is_starred === true) return
  const { data: recent, error: recentError } = await client.rpc('customer_goal_management_has_recent_visit', { p_customer_id: customerId })
  if (recentError) throw recentError
  if (!recent) throw new StarLogError('抽出期間内の来店がありません。一覧を更新してください', 409)
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams
    const castId = params.get('castId') ?? ''
    const month = params.get('month')
    if (!validGoalMonth(month)) throw new StarLogError('対象月が不正です', 400)
    const { client, cast, canEdit } = await managementSession(castId)
    const [customers, monthlyTarget] = await Promise.all([
      fetchAllPaginated<Customer>((from, to) => client.from('customers').select('*')
        .eq('cast_name', cast.cast_name).in('nomination_status', ['本指名', '場内']).order('id').range(from, to)),
      client.from('cast_targets').select('target_avg_spend').eq('cast_id', cast.id).eq('month', month).maybeSingle(),
    ])
    if (monthlyTarget.error) throw monthlyTarget.error
    if (customers.length >= 100000) throw new Error('customer limit')
    const price = Math.round(Number(monthlyTarget.data?.target_avg_spend))
    const defaultTargetSales = Number.isSafeInteger(price) && price > 0 && price <= 99_999_999 ? price : null
    const candidates = new Map(customers.filter(customerGoalManagementCandidate).map(customer => {
      const id = String(customer.id)
      return [id, { ...customer, id }]
    }))
    const ids = [...candidates.keys()]
    const today = todayJST()
    const period = customerGoalExtractionPeriod(today)
    const { start, end } = goalMonthBounds(month)
    const rows: CustomerGoalManagementRow[] = []

    for (let index = 0; index < ids.length; index += CUSTOMER_BATCH_SIZE) {
      const group = ids.slice(index, index + CUSTOMER_BATCH_SIZE)
      const { data, error } = await client.rpc('customer_goal_management_metrics', { p_ids: group })
      if (error) throw error
      const metrics = (data ?? []) as Metrics[]
      if (!metrics.length) continue
      const eligible = metrics.map(metric => String(metric.customer_id))
      const [goals, visitRows, events] = await Promise.all([
        client.from('customer_monthly_goals').select(GOAL_COLUMNS).eq('cast_id', castId).eq('month', start).in('customer_id', eligible),
        fetchAllPaginated<GoalManagementVisit>((from, to) => client.from('customer_visits').select(VISIT_COLUMNS)
          .in('customer_id', eligible).gte('visit_date', start).lt('visit_date', end).lte('visit_date', today)
          .or('is_planned.is.null,is_planned.eq.false')
          .order('visit_date').order('visit_time', { nullsFirst: false }).order('id').range(from, to)),
        client.from('customer_goal_event_eligibility').select('customer_id,event_eligible').in('customer_id', eligible),
      ])
      if (goals.error) throw goals.error
      if (events.error) throw events.error
      if (visitRows.length >= 100000) throw new Error('visit limit')
      const goalsById = new Map(((goals.data ?? []) as CustomerMonthlyGoal[]).map(goal => [String(goal.customer_id), goal]))
      const eventsById = new Map(((events.data ?? []) as EventEligibility[]).map(event => [String(event.customer_id), event.event_eligible]))
      const visitsById = new Map<string, GoalManagementVisit[]>()
      for (const visit of visitRows) {
        const customerId = String(visit.customer_id)
        let visits = visitsById.get(customerId)
        if (!visits) {
          visits = []
          visitsById.set(customerId, visits)
        }
        visits.push({ ...visit, id: String(visit.id), customer_id: customerId, amount_spent: Number(visit.amount_spent ?? 0) })
      }
      for (const metric of metrics) {
        const id = String(metric.customer_id)
        const customer = candidates.get(id)
        if (!customer) continue
        const totalSales = Number(metric.total_sales)
        const totalVisits = Number(metric.total_visits)
        rows.push({
          customer,
          goal: goalsById.get(id) ?? null,
          // Keep the date field a string for older clients with this page already open.
          lastVisit: metric.last_visit ?? '',
          totalSales,
          totalVisits,
          averageSale: totalVisits ? Math.round(totalSales / totalVisits) : 0,
          visits: visitsById.get(id) ?? [],
          eventEligible: eventsById.get(id) ?? false,
        })
      }
    }
    return NextResponse.json({ rows, canEdit, month, defaultTargetSales, ...period } satisfies CustomerGoalManagementData, { headers })
  } catch (error) { return failure(error) }
}

export async function PUT(request: Request) {
  try {
    const body = await readBody(request)
    const invalid = validateCustomerGoal(body)
    if (invalid) throw new StarLogError(invalid, 400)
    const { castId, customerId, month, targetSales, targetVisits, note, expectedRevision } = body as CustomerGoalInput
    const auth = await managementSession(castId, true)
    const id = starCustomerId(customerId)
    await assertEligibleCustomer(auth, id)
    const fields = { target_sales: targetSales, target_visits: targetVisits, note: note.trim() }
    const result = expectedRevision === 0
      ? await auth.client.from('customer_monthly_goals').insert({ cast_id: castId, customer_id: id, month: month + '-01', ...fields }).select(GOAL_COLUMNS).maybeSingle()
      : await auth.client.from('customer_monthly_goals').update(fields).eq('cast_id', castId).eq('customer_id', id)
        .eq('month', month + '-01').eq('revision', expectedRevision).select(GOAL_COLUMNS).maybeSingle()
    if (result.error?.code === '23505' || (!result.error && !result.data)) {
      throw new StarLogError('ほかの画面で目標が変更されました。入力を控えて一覧を更新してください', 409)
    }
    if (result.error?.code === '42501') throw new StarLogError('目標を編集できません。権限と担当を確認してください', 403)
    if (result.error) throw result.error
    return NextResponse.json({ goal: result.data }, { headers })
  } catch (error) { return failure(error) }
}

export async function PATCH(request: Request) {
  try {
    const body = await readBody(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StarLogError('入力の形式が不正です', 400)
    const { castId, customerId, eventEligible } = body as Record<string, unknown>
    if (typeof castId !== 'string' || typeof customerId !== 'string' || typeof eventEligible !== 'boolean') {
      throw new StarLogError('イベント候補の入力が不正です', 400)
    }
    const auth = await managementSession(castId, true)
    const id = starCustomerId(customerId)
    await assertEligibleCustomer(auth, id)
    const update = () => auth.client.from('customer_goal_event_eligibility').update({ event_eligible: eventEligible })
      .eq('customer_id', id).select('event_eligible').maybeSingle()
    let result = await update()
    if (!result.error && !result.data) {
      result = await auth.client.from('customer_goal_event_eligibility').insert({ customer_id: id, event_eligible: eventEligible })
        .select('event_eligible').maybeSingle()
      if (result.error?.code === '23505') result = await update()
    }
    if (result.error?.code === '42501') {
      throw new StarLogError('イベント候補を編集できません。権限と担当を確認してください', 403)
    }
    if (result.error) throw result.error
    if (!result.data) throw new StarLogError('イベント候補を編集できません。権限と担当を確認してください', 403)
    return NextResponse.json({ eventEligible: result.data.event_eligible }, { headers })
  } catch (error) { return failure(error) }
}
