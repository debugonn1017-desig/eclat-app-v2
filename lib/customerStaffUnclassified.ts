import type { CustomerStaffOption } from '@/lib/customerStaff'

export const CUSTOMER_STAFF_UNCLASSIFIED_BULK_LIMIT = 5000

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

export type CustomerStaffUnclassifiedBulkAssignment = {
  assigned_customer_ids: string[]
  skipped_customer_ids: string[]
  staff_id: string
}
