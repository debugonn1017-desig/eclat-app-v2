import { encodeImagePdf, goalReportNoteParts, goalYen } from '@/lib/customerGoalsPdf'
import { compareCustomerGoalManagementRows, customerGoalManagementRegion, customerGoalManagementTargets, GOAL_MANAGEMENT_GAP_COLORS, GOAL_MANAGEMENT_REGIONS, type CustomerGoalManagementRow } from '@/lib/customerGoalManagement'
import { goalDifference } from '@/lib/starCustomerGoals'
import type { PlannedVisit } from '@/types'

export type CustomerGoalManagementReportSource = {
  castName: string
  month: string
  periodStart: string
  periodEnd: string
  rows: readonly CustomerGoalManagementRow[]
  defaultTargetSales?: number | null
  plannedVisits: readonly PlannedVisit[]
}

type ReportCell = { text: string[], align?: 'left' | 'right' | 'center', strong?: boolean, color?: string }
type ReportRow = { id: string, cells: ReportCell[] } | { id: string, continuation: string }
type ReportGroup = { title: string, count: number, rows: ReportRow[] }
export type CustomerGoalManagementReport = { meta: string, groups: ReportGroup[] }

export const managementReportColumns = [
  ['お住まい', 5.5], ['お客様名', 10], ['最終来店', 4.6], ['累計売上', 6.6], ['平均単価', 6.2],
  ['目標売上', 6.4], ['回数', 3.6], ['売上実績', 6.4], ['回数', 3.6], ['売上差分', 6.4], ['回数差', 3.6],
  ['', 1.1], ['1回目', 5], ['2回目', 5], ['3回目', 5], ['4回目', 5], ['5回目', 5],
  ['イベント', 4.8], ['備考', 8.4],
] as const
export const managementReportHeaders = [
  ['お客様と来店情報', 5], ['目標', 2], ['実績', 2], ['目標との差分', 2],
  ['', 1], ['来店日・実績売上・予定（予）', 5], ['案内・備考', 2],
] as const
export const managementReportGutter = 11
const widthTotal = managementReportColumns.reduce((total, [, width]) => total + width, 0)
export const managementReportFractions = managementReportColumns.map(([, width]) => width / widthTotal)

const missing = '—'
const visitsLabel = (value: number) => `${value}回`
const date = (value: string) => value.slice(0, 10).replaceAll('-', '/')
const shortDate = (value: string | null) => {
  const match = /^\d{4}-(\d{2})-(\d{2})/.exec(value ?? '')
  return match ? `${Number(match[1])}/${Number(match[2])}` : missing
}
const cell = (text: string | string[] = [], align?: ReportCell['align'], strong?: boolean): ReportCell =>
  ({ text: Array.isArray(text) ? text : [text], align, strong })
const numberCell = (text: string, strong?: boolean) => cell(text, 'right', strong)
const center = (text: string | string[]) => cell(text, 'center')
const formatted = (value: number | null | undefined, format: (n: number) => string) => value == null ? missing : format(value)
function gapCell(target: number | null | undefined, actual: number, format: (n: number) => string, align: ReportCell['align']): ReportCell {
  const { remaining, exceeded, achieved } = goalDifference(target, actual)
  if (remaining == null) return cell(missing, align)
  if (!achieved) return { ...cell(format(remaining), align), color: GOAL_MANAGEMENT_GAP_COLORS.shortfall }
  return { ...cell(exceeded === 0 ? '達成' : `+${format(exceeded)}`, align), color: GOAL_MANAGEMENT_GAP_COLORS.achieved }
}

export function makeCustomerGoalManagementReport(source: CustomerGoalManagementReportSource): CustomerGoalManagementReport {
  const categories = GOAL_MANAGEMENT_REGIONS
  const groupRows: Record<typeof categories[number], ReportRow[]> = { 福岡県内: [], 県外: [], 未設定: [] }
  const counts: Record<typeof categories[number], number> = { 福岡県内: 0, 県外: 0, 未設定: 0 }
  const plansByCustomer = new Map<string, PlannedVisit[]>()
  for (const visit of source.plannedVisits) {
    if (visit.status !== '予定' || !visit.planned_date.startsWith(source.month + '-')) continue
    const id = String(visit.customer_id)
    const entries = plansByCustomer.get(id) ?? []
    entries.push(visit)
    plansByCustomer.set(id, entries)
  }
  for (const entries of plansByCustomer.values()) {
    entries.sort((a, b) => a.planned_date.localeCompare(b.planned_date) ||
      (a.planned_time || '').localeCompare(b.planned_time || '') || a.id - b.id)
  }
  const rows = [...source.rows].sort(compareCustomerGoalManagementRows)
  for (const row of rows) {
    const customer = row.customer, id = String(customer.id)
    const region = customer.region?.trim() || '未設定'
    const group = customerGoalManagementRegion(customer)
    counts[group]++
    const actuals = row.visits.filter(visit => visit.visit_date.startsWith(source.month + '-')).sort((a,b) =>
      a.visit_date.localeCompare(b.visit_date) || (a.visit_time || '').localeCompare(b.visit_time || '') || String(a.id).localeCompare(String(b.id)))
    const plans = plansByCustomer.get(id) ?? []
    const sales = actuals.reduce((sum, visit) => sum + (Number(visit.amount_spent) || 0), 0)
    const { target_sales: targetSales, target_visits: targetVisits } = customerGoalManagementTargets(row.goal, source.defaultTargetSales)
    const slots = Array.from({ length: 5 }, (_, index) => {
      const actual = actuals[index]
      if (actual) return center([shortDate(actual.visit_date), goalYen(Number(actual.amount_spent) || 0)])
      const plan = plans[index - actuals.length]
      if (plan) return center([shortDate(plan.planned_date) + ' 予', ...(plan.planned_time ? [plan.planned_time.slice(0, 5)] : [])])
      return center(targetVisits != null && index < targetVisits ? '未定' : missing)
    })
    const extra = Math.max(targetVisits ?? 0, actuals.length + plans.length) - slots.length
    const note = [row.goal?.note, extra > 0 ? `6回目以降 ${extra}枠` : ''].filter(Boolean).join('\n')
    const name = customer.customer_name || customer.nickname || 'お客様名未設定'
    const names = goalReportNoteParts(name)
    const inlineNote = note.length <= 24 && !note.includes('\n')
    const designation = [customer.is_starred ? '★' : '', customer.nomination_status, customer.customer_rank].filter(Boolean).join(' · ')
    groupRows[group].push({ id, cells: [
      cell(region), cell([names[0], designation], 'left', true), center(shortDate(row.lastVisit)),
      numberCell(goalYen(row.totalSales)), numberCell(goalYen(Math.round(row.averageSale))),
      numberCell(formatted(targetSales, goalYen), true), center(formatted(targetVisits, visitsLabel)),
      numberCell(goalYen(sales)), center(visitsLabel(actuals.length)),
      gapCell(targetSales, sales, goalYen, 'right'), gapCell(targetVisits, actuals.length, visitsLabel, 'center'),
      cell(), ...slots, center(row.eventEligible ? '案内可' : missing), cell(inlineNote ? note || missing : '別記'),
    ] })
    for (const [index, part] of names.slice(1).entries()) {
      groupRows[group].push({ id: `${id}-name-${index}`, continuation: `お客様名（続き）　${part}` })
    }
    if (!inlineNote) {
      for (const [index, part] of goalReportNoteParts(note).entries()) {
        groupRows[group].push({ id: `${id}-note-${index}`, continuation: `備考${index ? '（続き）' : ''}　${names[0]}　${part.trimEnd()}` })
      }
    }
  }
  return {
    meta: `担当 ${source.castName}　｜　対象月 ${source.month.replace('-', '年')}月　｜　抽出期間 ${date(source.periodStart)}〜${date(source.periodEnd)}（★付きの本指名は期間外も表示）　｜　${source.rows.length}名`,
    groups: categories.flatMap(title => counts[title] ? [{ title, count: counts[title], rows: groupRows[title] }] : []),
  }
}

const title = 'Éclat　お客様別 目標・実績管理'
export const managementReportTitle = title

/** 予定と実績を同じ紙面に載せ、iPhoneでも保存できるA4横のPDFを端末で作る。 */
export async function createCustomerGoalManagementPdf(report: CustomerGoalManagementReport): Promise<Blob> {
  await document.fonts.ready
  const width = 1123, height = 794, margin = 26, bottom = height - margin - 15
  const inner = width - margin * 2
  const widths = managementReportFractions.map(fraction => inner * fraction)
  const offsets = [margin]
  for (const columnWidth of widths) offsets.push(offsets[offsets.length - 1] + columnWidth)
  const ink = '#302b30', line = '#b7afb6', muted = '#655b64'
  const textSize = 10.5, leading = 13, padding = 3
  const font = (size: number, bold = false) => `${bold ? '600' : '400'} ${size}px -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic", Meiryo, sans-serif`
  let canvas: HTMLCanvasElement | null = null
  let context!: CanvasRenderingContext2D
  let y = 0
  const images: Uint8Array[] = []

  function text(value: string, x: number, top: number, options: { size?: number, bold?: boolean, align?: CanvasTextAlign, color?: string } = {}) {
    context.font = font(options.size ?? textSize, options.bold)
    context.fillStyle = options.color ?? ink
    context.textAlign = options.align ?? 'left'
    context.fillText(value, x, top)
  }
  function rule(x: number, top: number, endX: number, endY: number, color = line, thickness = .55) {
    context.beginPath()
    context.strokeStyle = color
    context.lineWidth = thickness
    context.moveTo(x, top)
    context.lineTo(endX, endY)
    context.stroke()
  }
  function box(start: number, end: number, top: number, rowHeight: number) {
    rule(offsets[start], top + rowHeight, offsets[end], top + rowHeight)
    rule(offsets[start], top, offsets[start], top + rowHeight)
    if (end === widths.length || end === managementReportGutter) rule(offsets[end], top, offsets[end], top + rowHeight)
  }
  const wrap = (value: string, available: number): string[] => value.split('\n').flatMap(part => {
    const lines: string[] = []
    let current = ''
    for (const char of part) {
      if (current && context.measureText(current + char).width > available) {
        lines.push(current)
        current = ''
      }
      current += char
    }
    return [...lines, current]
  })
  async function finish() {
    if (!canvas) return
    text(`${images.length + 1}`, width - margin, bottom + 6, { align: 'right', color: muted })
    const page = canvas
    try {
      const bytes = await new Promise<Blob>((resolve, reject) => page.toBlob(blob => {
        if (blob) resolve(blob)
        else reject(new Error('PDFの出力に失敗しました'))
      }, 'image/jpeg', .94))
      images.push(new Uint8Array(await bytes.arrayBuffer()))
    } finally {
      page.width = 0
      page.height = 0
      canvas = null
    }
  }
  async function newPage() {
    await finish()
    canvas = document.createElement('canvas')
    canvas.width = width * 2
    canvas.height = height * 2
    const pageContext = canvas.getContext('2d')
    if (!pageContext) throw new Error('PDFを作成できません。印刷画面からPDF保存してください')
    context = pageContext
    context.scale(2, 2)
    context.fillStyle = '#fff'
    context.fillRect(0, 0, width, height)
    context.textBaseline = 'top'
    text(title, margin, margin, { size: 18, bold: true })
    y = margin + 25
    context.font = font(textSize)
    for (const value of wrap(report.meta, inner)) {
      text(value, margin, y, { color: muted })
      y += leading
    }
    y += 8
    rule(margin, y, offsets[managementReportGutter], y)
    rule(offsets[managementReportGutter + 1], y, width - margin, y)
    let start = 0
    for (const [label, span] of managementReportHeaders) {
      const end = start + span
      if (label) {
        box(start, end, y, 20)
        text(label, (offsets[start] + offsets[end]) / 2, y + 4, { align: 'center', bold: true })
      }
      start = end
    }
    y += 20
    for (const [index, [label]] of managementReportColumns.entries()) {
      if (!label) continue
      box(index, index + 1, y, 18)
      text(label, offsets[index] + widths[index] / 2, y + 3, { align: 'center', size: 9.5, color: muted })
    }
    y += 18
  }
  function category(group: ReportGroup, continuing = false) {
    const label = `${group.title}　${group.count}名${continuing ? '（続き）' : ''}`
    rule(margin, y, width - margin, y, muted, .85)
    text(label, margin + padding, y + 5, { bold: true })
    y += 22
    rule(margin, y, width - margin, y)
  }
  function prepareRow(row: ReportRow) {
    const entries = 'continuation' in row
      ? [{ value: cell(row.continuation), start: 0, end: widths.length }]
      : row.cells.flatMap((value, index) => index === managementReportGutter ? [] : [{ value, start: index, end: index + 1 }])
    return entries.map(({ value, start, end }) => {
      let size = textSize
      const available = offsets[end] - offsets[start] - 2 * padding
      context.font = font(size, value.strong)
      // 幅の狭い売上・来店数セルでは、数字をまず1行に収める。
      if (value.align !== 'left' && value.align) {
        const longest = Math.max(...value.text.map(part => context.measureText(part).width), 0)
        if (longest > available) size = Math.max(8, size * available / longest)
        context.font = font(size, value.strong)
      }
      return { ...value, start, end, size, lines: value.text.flatMap(part => wrap(part, available)) }
    })
  }
  try {
    await newPage()
    for (const group of report.groups) {
      let categoryDrawn = false
      for (const row of group.rows) {
        const prepared = prepareRow(row)
        const rowHeight = Math.max(27, ...prepared.map(value => value.lines.length * leading + 8))
        if (y + rowHeight + (categoryDrawn ? 0 : 22) > bottom) {
          await newPage()
          category(group, categoryDrawn)
          categoryDrawn = true
        }
        if (!categoryDrawn) {
          category(group)
          categoryDrawn = true
        }
        if (y + rowHeight > bottom) throw new Error('印刷範囲に収まらない備考があります')
        for (const value of prepared) {
          const left = offsets[value.start], right = offsets[value.end]
          box(value.start, value.end, y, rowHeight)
          const align = value.align ?? 'left'
          const x = align === 'center' ? (left + right) / 2 : align === 'right' ? right - padding : left + padding
          const top = y + (rowHeight - value.lines.length * leading) / 2
          value.lines.forEach((part, lineIndex) =>
            text(part, x, top + leading * lineIndex, { size: value.size, align, bold: value.strong && lineIndex === 0, color: value.color }))
        }
        y += rowHeight
      }
    }
    if (!report.groups.length) text('対象のお客様はいません。', margin + padding, y + 8, { color: muted })
    await finish()
    return encodeImagePdf(images, width * 2, height * 2)
  } finally {
    const page = canvas as HTMLCanvasElement | null
    if (page) { page.width = 0; page.height = 0 }
  }
}
