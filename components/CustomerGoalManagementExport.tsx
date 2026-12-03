'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import {
  createCustomerGoalManagementPdf,
  makeCustomerGoalManagementReport,
  managementReportColumns,
  managementReportFractions,
  managementReportGutter,
  managementReportHeaders,
  managementReportTitle,
  type CustomerGoalManagementReport,
  type CustomerGoalManagementReportSource,
} from '@/lib/customerGoalManagementPdf'
import { captureCustomerListScroll } from '@/lib/customerListScroll'
import styles from './CustomerGoalManagementExport.module.css'

export function CustomerGoalManagementPrintReport({ report }: { report: CustomerGoalManagementReport }) {
  return <article className={styles.report} data-customer-goal-management-print-report>
    <header className={styles.heading}>
      <h1>{managementReportTitle}</h1>
      <p>{report.meta}</p>
    </header>
    <table aria-label="お客様別の目標と実績">
      <colgroup>{managementReportFractions.map((fraction, index) => <col key={index} style={{ width: fraction * 100 + '%' }}/>)}</colgroup>
      <thead>
        <tr>{managementReportHeaders.map(([text, span], index) => text
          ? <th key={index} scope="colgroup" colSpan={span}>{text}</th>
          : <th key={index} rowSpan={2} className={styles.gutter} aria-hidden="true"/>)}</tr>
        <tr>{managementReportColumns.map(([label], index) => label && <th key={index} scope="col">{label}</th>)}</tr>
      </thead>
      {report.groups.map(group => <tbody key={group.title}>
        <tr className={styles.category}><th scope="rowgroup" colSpan={managementReportColumns.length}>{group.title}　{group.count}名</th></tr>
        {group.rows.map(row => 'continuation' in row
          ? <tr key={row.id}><td colSpan={managementReportColumns.length}><span>{row.continuation}</span></td></tr>
          : <tr key={row.id} data-report-customer={row.id}>
          {row.cells.map((value, index) => index === managementReportGutter
            ? <td key={index} className={styles.gutter} aria-hidden="true"/>
            : <td key={index} className={value.align === 'right' ? styles.number : value.align === 'center' ? styles.center : undefined}
              style={value.color ? { color: value.color } : undefined}>
              {value.text.map((part, line) => value.strong && line === 0
                ? <strong key={line}>{part}</strong>
                : <span key={line}>{part}</span>)}
            </td>)}
        </tr>)}
      </tbody>)}
      {!report.groups.length && <tbody><tr><td colSpan={managementReportColumns.length}>対象のお客様はいません。</td></tr></tbody>}
    </table>
  </article>
}

type Props = CustomerGoalManagementReportSource & {
  disabled?: boolean
  onBusyChange?: (busy: boolean) => void
}

export default function CustomerGoalManagementExport({ disabled, onBusyChange, ...source }: Props) {
  const [printing, setPrinting] = useState<CustomerGoalManagementReport | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const operation = useRef<(() => void) | null>(null)
  useEffect(() => () => operation.current?.(), [])

  async function run(kind: 'print' | 'pdf') {
    if (disabled || operation.current) return
    const restore = captureCustomerListScroll()
    const finish = () => {
      if (operation.current !== finish) return
      operation.current = null
      if (kind === 'print') {
        window.removeEventListener('afterprint', finish)
        delete document.body.dataset.customerGoalManagementPrint
        setPrinting(null)
      }
      setBusy(false)
      onBusyChange?.(false)
      restore()
    }
    operation.current = finish
    setError('')
    setBusy(true)
    onBusyChange?.(true)
    try {
      const report = makeCustomerGoalManagementReport(source)
      if (kind === 'pdf') {
        const blob = await createCustomerGoalManagementPdf(report)
        if (operation.current !== finish) return
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        const castName = source.castName.replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_')
        link.download = `エクラ_${castName}_${source.month}_目標実績管理.pdf`
        document.body.append(link)
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
      } else {
        flushSync(() => setPrinting(report))
        document.body.dataset.customerGoalManagementPrint = 'true'
        window.addEventListener('afterprint', finish)
        await document.fonts.ready
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        if (operation.current !== finish) return
        window.print()
        if (document.visibilityState === 'visible' && !window.matchMedia('print').matches) finish()
      }
    } catch (cause) {
      if (operation.current === finish) setError(cause instanceof Error ? cause.message : '出力に失敗しました')
      finish()
    } finally {
      if (kind === 'pdf') finish()
    }
  }

  return <>
    <div className={styles.actions}>
      <button type="button" disabled={disabled || busy} onClick={() => void run('print')}>印刷</button>
      <button type="button" disabled={disabled || busy} onClick={() => void run('pdf')}>PDF保存</button>
      {busy && <span role="status">準備中…</span>}
      {error && <span className={styles.error} role="alert">{error}</span>}
    </div>
    {printing && createPortal(<CustomerGoalManagementPrintReport report={printing}/>, document.body)}
  </>
}
