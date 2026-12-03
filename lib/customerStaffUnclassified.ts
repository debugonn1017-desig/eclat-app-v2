import type { CustomerStaffOption } from '@/lib/customerStaff'

export type CustomerStaffUnclassifiedRow = {
  id: string
  customer_name: string | null
  nickname: string | null
  cast_name: string | null
  region: string | null
}

export type CustomerStaffUnclassifiedPageData = {
  targets: CustomerStaffOption[]
  customers: CustomerStaffUnclassifiedRow[]
  total_count: number
  next_cursor: string | null
  can_assign: boolean
}

export type CustomerStaffUnclassifiedAssignment = {
  customer_id: string
  staff_id: string
}
