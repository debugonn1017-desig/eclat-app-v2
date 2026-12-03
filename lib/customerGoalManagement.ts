import type { Customer, CustomerVisit } from '../types'
import type { CustomerMonthlyGoal } from './starCustomerGoals'

export type GoalManagementVisit = Pick<CustomerVisit,
  'id' | 'customer_id' | 'visit_date' | 'visit_time' | 'amount_spent' | 'party_size' |
  'has_douhan' | 'has_after' | 'nomination_status_at_visit' | 'table_number' |
  'memo' | 'companion_honshimei' | 'companion_banai'
>

export type CustomerGoalManagementRow = {
  customer: Customer
  goal: CustomerMonthlyGoal | null
  lastVisit: string | null
  totalSales: number
  totalVisits: number
  averageSale: number
  visits: GoalManagementVisit[]
  eventEligible: boolean
}

export type CustomerGoalManagementData = {
  rows: CustomerGoalManagementRow[]
  canEdit: boolean
  defaultTargetSales?: number | null
  month: string
  periodStart: string
  periodEnd: string
}

export function customerGoalManagementTargets(goal: CustomerMonthlyGoal | null, defaultTargetSales: number | null = null) {
  return goal ?? { target_sales: defaultTargetSales, target_visits: 1 }
}

export const GOAL_MANAGEMENT_GAP_COLORS = { shortfall: '#a71932', achieved: '#245f4d' } as const

export const GOAL_MANAGEMENT_REGIONS = ['福岡県内', '県外', '未設定'] as const
export type GoalManagementRegion = typeof GOAL_MANAGEMENT_REGIONS[number]

export function customerGoalManagementRegion(customer: Pick<Customer, 'region'>): GoalManagementRegion {
  const region = customer.region?.trim()
  if (!region || region === '未設定') return '未設定'
  return region === '福岡県' ? '福岡県内' : '県外'
}

export function customerGoalManagementCandidate(customer: Pick<Customer, 'customer_rank' | 'nomination_status' | 'is_starred' | 'region'>) {
  if (customer.customer_rank === '切れた') return false
  return customer.nomination_status === '本指名'
    || (customer.nomination_status === '場内' && customer.is_starred === true && customerGoalManagementRegion(customer) !== '未設定')
}

export function compareCustomerGoalManagementRows(a: CustomerGoalManagementRow, b: CustomerGoalManagementRow) {
  const nameA = a.customer.customer_name || a.customer.nickname || ''
  const nameB = b.customer.customer_name || b.customer.nickname || ''
  return Number(b.customer.nomination_status === '本指名') - Number(a.customer.nomination_status === '本指名')
    || (b.lastVisit ?? '').localeCompare(a.lastVisit ?? '') || nameA.localeCompare(nameB, 'ja')
}

export function customerGoalExtractionPeriod(today: string) {
  const [year, month] = today.split('-').map(Number)
  const periodStart = new Date(Date.UTC(year, month - 3, 1)).toISOString().slice(0, 10)
  return { periodStart, periodEnd: today }
}
