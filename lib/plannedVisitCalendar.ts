import type { PlannedVisit } from '@/types'

export type PlannedVisitCalendarItem = Pick<PlannedVisit,
  'id' | 'planned_date' | 'planned_time' | 'party_size' | 'has_douhan' | 'memo'
> & {
  customer_id: string
  customer_name: string
  cast_name: string
}
