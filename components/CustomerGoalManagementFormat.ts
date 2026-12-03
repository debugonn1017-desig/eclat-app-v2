import type { Customer } from '@/types'
import type { CustomerGoalManagementRow } from '@/lib/customerGoalManagement'

const moneyFormat = new Intl.NumberFormat('ja-JP')
export const nameOf = (customer: Customer) => customer.customer_name || customer.nickname || 'お名前未登録'
export const yen = (value: number) => `¥${moneyFormat.format(value)}`
export const visitsLabel = (value: number) => `${value}回`
export const shortDate = (date?: string | null) => date ? date.slice(5, 10).replace('-', '/') : '—'
export const timeLabel = (time?: string | null) => time?.slice(0, 5) || ''
export const actualSales = (row: CustomerGoalManagementRow) => row.visits.reduce((total, visit) => total + Number(visit.amount_spent || 0), 0)
export const monthLabel = (month: string) => `${month.slice(0, 4)}年${Number(month.slice(5, 7))}月`
