import { StarLogError } from '@/lib/starLogServer'
import { fetchAllPaginated } from '@/lib/supabaseHelpers'
import { todayJST } from '@/lib/dateUtils'
import { fetchStaffStarInitialVisitCustomerIds } from '@/lib/staffStarVisitDate'
import { MEETING_CUSTOMER_COLUMNS, MEETING_VISIT_COLUMNS, firstVisitMeetingRow, normaliseMeetingRecord, validateMeetingInput, validMeetingDate, type CustomerMeetingCustomer, type CustomerMeetingVisit, type CustomerMeetingInput, type CustomerMeetingRecord } from '@/lib/customerMeeting'
import { meetingResponse, meetingSession, meetingFailure, meetingRecordsForVisits, meetingRows, previousMeetingVenues } from './shared'

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams, date = params.get('date'), castName = params.get('castName') || ''
    const today = todayJST()
    if (!validMeetingDate(date) || date > today) throw new StarLogError('実来店の対象日を確認してください', 400)
    if (castName.length > 100) throw new StarLogError('担当が不正です', 400)
    const { client, profile, canEdit } = await meetingSession()
    if (profile.role === 'cast' && castName && castName !== profile.cast_name) throw new StarLogError('担当の範囲外です', 403)
    const scopedCast = profile.role === 'cast' ? profile.cast_name || '' : castName
    const customers = await fetchAllPaginated<CustomerMeetingCustomer>((from, to) => {
      let query = client.from('customers').select(MEETING_CUSTOMER_COLUMNS).eq('is_starred', true).in('nomination_status', ['場内', '本指名'])
      if (scopedCast) query = query.eq('cast_name', scopedCast)
      return query.order('id').range(from, to)
    })
    if (customers.length >= 100000) throw new Error('顧客の取得上限')
    const visits: CustomerMeetingVisit[] = [], customerIds = customers.map(customer => String(customer.id))
    for (let index = 0; index < customerIds.length; index += 200) {
      const batch = await fetchAllPaginated<CustomerMeetingVisit>((from, to) => client.from('customer_visits').select(MEETING_VISIT_COLUMNS).in('customer_id', customerIds.slice(index, index + 200)).eq('visit_date', date).eq('nomination_status_at_visit', '場内').or('is_planned.is.null,is_planned.eq.false').order('id').range(from, to))
      if (batch.length >= 100000) throw new Error('来店の取得上限')
      visits.push(...batch)
    }
    const records = await meetingRecordsForVisits(client, visits.map(visit => String(visit.id)))
    const schema = request.headers.get('X-Customer-Meeting-Schema')
    const recordedVisits = new Set(records.map(record => record.visit_id))
    const unrecordedCustomerIds = [...new Set(visits.filter(visit => !recordedVisits.has(String(visit.id))).map(visit => String(visit.customer_id)))]
    const venueHistory = schema === '4' ? await previousMeetingVenues(client, unrecordedCustomerIds, date) : []
    const rows = meetingRows(customers, visits, records, canEdit, { keepChangedSources: true, venueHistory })
    // 旧JSは数値の来店IDのみ対応。新しい一覧に限り、実績を作らない初回来店日の候補を補う。
    if ((schema === '3' || schema === '4') && customers.some(customer => customer.nomination_status === '場内' && customer.first_visit_date === date)) {
      const initialIds = await fetchStaffStarInitialVisitCustomerIds(client, date, today)
      const actualCustomerIds = new Set(visits.map(visit => String(visit.customer_id)))
      rows.push(...customers.filter(customer => initialIds.has(String(customer.id)) && !actualCustomerIds.has(String(customer.id))).map(customer => firstVisitMeetingRow(customer, date)))
    }
    return meetingResponse(request, { date, castName, rows, canEdit })
  } catch (error) { return meetingFailure(error) }
}
export async function PUT(request: Request) {
  try {
    let body: unknown
    try { body = await request.json() } catch { throw new StarLogError('入力の形式が不正です', 400) }
    const invalid = validateMeetingInput(body)
    if (invalid) throw new StarLogError(invalid, 400)
    const input = body as CustomerMeetingInput
    const { client, profile } = await meetingSession(true)
    let customerQuery = client.from('customers').select('id,cast_name').eq('id', Number(input.customerId))
    if (profile.role === 'cast') customerQuery = customerQuery.eq('cast_name', profile.cast_name || '')
    const customer = await customerQuery.maybeSingle()
    if (customer.error) throw customer.error
    if (!customer.data) throw new StarLogError('担当が変更されたか、お客様を編集できません', 403)
    const { data, error } = await client.rpc('save_customer_meeting', {
      p_customer_id: Number(input.customerId), p_visit_id: Number(input.visitId), p_expected_visit_date: input.expectedVisitDate,
      p_expected_revision: input.expectedRevision, p_request_id: input.requestId, p_values: input.values,
    })
    if (error) throw error
    const record = (Array.isArray(data) ? data[0] : data) as CustomerMeetingRecord | null
    if (!record || String(record.customer_id) !== input.customerId || String(record.visit_id) !== input.visitId) throw new Error('会議記録の保存結果が不正')
    return meetingResponse(request, { record: normaliseMeetingRecord(record) })
  } catch (error) { return meetingFailure(error) }
}
