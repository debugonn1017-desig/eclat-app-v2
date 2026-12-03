import { NextResponse } from 'next/server'
import { starLogSession, StarLogError } from '@/lib/starLogServer'
import { fetchAllPaginated } from '@/lib/supabaseHelpers'
import { MEETING_RECORD_COLUMNS, defaultMeetingValues, latestMeetingRecords, normaliseMeetingRecord, type CustomerMeetingCustomer, type CustomerMeetingVisit, type CustomerMeetingRecord, type CustomerMeetingRow, type CustomerMeetingValues, type CustomerMeetingListData, type CustomerMeetingHistoryData } from '@/lib/customerMeeting'

export const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, X-Customer-Meeting-Schema' }
/** 古い画面の項目検証と仮の来店IDの扱いを保つため、応答のコピーだけを変換する。 */
export function meetingResponse(request: Request, data: CustomerMeetingListData | CustomerMeetingHistoryData | { record: CustomerMeetingRecord }) {
  const schema = request.headers.get('X-Customer-Meeting-Schema')
  if (schema === '4') return NextResponse.json(data, { headers })
  const compatible = schema !== '3' && 'rows' in data ? { ...data, rows: data.rows.filter(row => row.source !== 'first_visit') } : data
  const valuesForLegacy = (values: CustomerMeetingValues) => {
    const legacy: Partial<CustomerMeetingValues> = { ...values }
    delete legacy.regular_venues
    if (schema !== '2' && schema !== '3') delete legacy.repeat
    return legacy
  }
  const recordForLegacy = (record: CustomerMeetingRecord) => ({ ...record, values: valuesForLegacy(record.values) })
  if ('record' in compatible) return NextResponse.json({ ...compatible, record: recordForLegacy(compatible.record) }, { headers })
  const legacy = { ...compatible, rows: compatible.rows.map(row => ({ ...row, values: valuesForLegacy(row.values), record: row.record ? recordForLegacy(row.record) : null })) }
  return NextResponse.json('records' in compatible ? { ...legacy, records: compatible.records.map(recordForLegacy) } : legacy, { headers })
}
export async function meetingSession(write = false) {
  const auth = await starLogSession(write)
  if (!auth.profile.is_active) throw new StarLogError('ログインしてください', 401)
  return auth
}
export function meetingFailure(error: unknown) {
  if (error instanceof StarLogError) return NextResponse.json({ error: error.message }, { status: error.status, headers })
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  const status = ['40001', '23505'].includes(code) ? 409 : code === '42501' ? 403 : ['22023', '22P02', '23514'].includes(code) ? 400 : 503
  const message = status === 409 ? '記録または元の来店情報が変更されています。入力を残して最新の履歴を再取得してください' : status === 403 ? '会議記録を編集できません。現在の担当・権限・⭐️の状態を確認してください' : status === 400 ? '会議入力の形式を確認してください' : '会議記録を取得・保存できませんでした。入力を残して再取得してください'
  return NextResponse.json({ error: message }, { status, headers })
}
export type MeetingClient = Awaited<ReturnType<typeof meetingSession>>['client']
type MeetingVenueEntry = Pick<CustomerMeetingRecord, 'customer_id' | 'visit_id' | 'visit_date' | 'revision'> & { regular_venues: string | null }

export function meetingVenueEntry(record: CustomerMeetingRecord): MeetingVenueEntry {
  const { customer_id, visit_id, visit_date, revision, values } = record
  return { customer_id, visit_id, visit_date, revision, regular_venues: values.regular_venues ?? null }
}

export async function previousMeetingVenues(client: MeetingClient, customerIds: string[], date: string) {
  const entries: MeetingVenueEntry[] = []
  for (let index = 0; index < customerIds.length; index += 200) {
    const batch = await fetchAllPaginated<MeetingVenueEntry>((from, to) => client.from('customer_meeting_records')
      .select('customer_id,visit_id,visit_date,revision,regular_venues:values->>regular_venues')
      .in('customer_id', customerIds.slice(index, index + 200)).lte('visit_date', date).not('values->>regular_venues', 'is', null)
      .order('customer_id').order('visit_date').order('visit_id').order('revision').range(from, to))
    if (batch.length >= 100000) throw new Error('店舗情報の取得上限')
    entries.push(...batch)
  }
  return entries
}

export async function meetingRecordsForVisits(client: MeetingClient, visitIds: string[]) {
  const records: CustomerMeetingRecord[] = []
  for (let index = 0; index < visitIds.length; index += 200) {
    const batch = await fetchAllPaginated<CustomerMeetingRecord>((from, to) => client.from('customer_meeting_records').select(MEETING_RECORD_COLUMNS).in('visit_id', visitIds.slice(index, index + 200)).order('visit_id').order('revision').range(from, to))
    if (batch.length >= 100000) throw new Error('会議記録の取得上限')
    records.push(...batch.map(normaliseMeetingRecord))
  }
  return records
}
export function meetingRows(customers: CustomerMeetingCustomer[], visits: CustomerMeetingVisit[], records: CustomerMeetingRecord[], canEdit: boolean, { keepChangedSources = false, venueHistory = [] }: { keepChangedSources?: boolean; venueHistory?: MeetingVenueEntry[] } = {}): CustomerMeetingRow[] {
  const customerMap = new Map(customers.map(customer => [String(customer.id), { ...customer, id: String(customer.id) }]))
  const latest = latestMeetingRecords(records)
  const venuesByCustomer = new Map<string, MeetingVenueEntry[]>()
  for (const entry of venueHistory) {
    if (entry.regular_venues === null) continue
    const id = String(entry.customer_id)
    const entries = venuesByCustomer.get(id)
    if (entries) entries.push(entry)
    else venuesByCustomer.set(id, [entry])
  }
  for (const entries of venuesByCustomer.values()) {
    entries.sort((a, b) => b.visit_date.localeCompare(a.visit_date) || Number(b.visit_id) - Number(a.visit_id) || b.revision - a.revision)
  }
  return visits.flatMap<CustomerMeetingRow>(source => {
    const visit = { ...source, id: String(source.id), customer_id: String(source.customer_id) }, customer = customerMap.get(visit.customer_id)
    if (!customer) return []
    const record = latest.get(visit.id) || null
    if (record && (record.customer_id !== customer.id || record.visit_date !== visit.visit_date)) return keepChangedSources ? [{ customer, visit, record: null, values: defaultMeetingValues(customer, visit), canEdit: false, unavailableReason: '元の来店情報が保存済みの会議記録から変更されています。過去の記録はメモ履歴から確認してください' }] : []
    if (record) return [{ customer, visit, record, values: record.values, canEdit }]
    const values = defaultMeetingValues(customer, visit)
    // 同日の複数来店は来店ID順。空欄を保存した版も引き継ぎ元とする。
    const earlierVisit = venuesByCustomer.get(customer.id)?.find(entry => entry.visit_date < visit.visit_date || (entry.visit_date === visit.visit_date && Number(entry.visit_id) < Number(visit.id)))
    values.regular_venues = earlierVisit?.regular_venues ?? ''
    return [{ customer, visit, record: null, values, canEdit }]
  })
}
