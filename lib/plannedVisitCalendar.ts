import { parseJSTDate, toJSTDateString } from '@/lib/dateUtils'
import { validGoalMonth } from '@/lib/starCustomerGoals'
import type { PlannedVisit } from '@/types'

export type PlannedVisitCalendarGroup = {
  id: string
  party_size: number | null
  updated_at: string
  members: {
    id: number
    customer_id: string
    customer_name: string
    cast_name: string
    has_douhan: boolean | null
    has_vip_room: boolean
    memo?: string | null
  }[]
}

export type PlannedVisitCalendarItem = Pick<PlannedVisit,
  'id' | 'planned_date' | 'planned_time' | 'party_size' | 'has_douhan' | 'has_vip_room' | 'memo' | 'updated_at'
> & {
  customer_id: string
  customer_name: string
  cast_name: string
  group?: PlannedVisitCalendarGroup | null
}

export const calendarPlanFields = ['planned_date', 'planned_time', 'party_size', 'has_douhan', 'has_vip_room', 'memo'] as const

type CalendarPlanChanges = Partial<Pick<PlannedVisit, typeof calendarPlanFields[number]>>

export function parseCalendarPlanChanges(body: Record<string, unknown>, businessDate: string): CalendarPlanChanges | string {
  const changes: CalendarPlanChanges = {}
  const plannedDate = body.planned_date
  if (plannedDate !== undefined) {
    if (typeof plannedDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(plannedDate) || !validGoalMonth(plannedDate.slice(0, 7))) {
      return '正しい来店予定日を入力してください'
    }
    const date = parseJSTDate(plannedDate)
    if (!Number.isFinite(date.getTime()) || toJSTDateString(date) !== plannedDate) return '正しい来店予定日を入力してください'
    if (plannedDate < businessDate) return '来店予定日は現在の営業日以降を選んでください'
    changes.planned_date = plannedDate
  }

  const plannedTime = body.planned_time
  if (plannedTime !== undefined) {
    if (plannedTime !== null && (typeof plannedTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(plannedTime))) {
      return '来店予定時間は時・分で入力してください'
    }
    changes.planned_time = plannedTime
  }

  const partySize = body.party_size
  if (partySize !== undefined) {
    if (partySize !== null && (typeof partySize !== 'number' || !Number.isInteger(partySize) || partySize < 1 || partySize > 999)) {
      return '人数は1〜999人で入力してください'
    }
    changes.party_size = partySize
  }

  if (body.has_douhan !== undefined) {
    if (typeof body.has_douhan !== 'boolean') return '同伴の有無を選んでください'
    changes.has_douhan = body.has_douhan
  }

  if (body.has_vip_room !== undefined) {
    if (typeof body.has_vip_room !== 'boolean') return 'VIPルームの有無を選んでください'
    changes.has_vip_room = body.has_vip_room
  }

  const rawMemo = body.memo
  if (rawMemo !== undefined) {
    if (rawMemo !== null && typeof rawMemo !== 'string') return 'メモは文字で入力してください'
    const memo = rawMemo?.trim() || null
    if (memo && memo.length > 2000) return 'メモは2000文字以内で入力してください'
    changes.memo = memo
  }
  return changes
}
