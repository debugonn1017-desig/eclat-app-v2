// 実際の検索APIを読み込み、認可→担当範囲→⭐️条件→ページングをモックDBで検証。
// DB・ネットワーク・秘密情報は使わない。
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
const root = fileURLToPath(new URL('..', import.meta.url))

function loadFile(file, mocks) {
  const source = fs.readFileSync(path.join(root, file), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const exports = {}
  vm.runInThisContext(`(function(require, exports) { ${code}\n})`, { filename: file })(name => {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    throw new Error('Unexpected import: ' + name)
  }, exports)
  return exports
}

const scope = loadFile('lib/customerQueryScope.ts', {})
const patterns = loadFile('lib/customerVisitPattern.ts', {})
const starGoalLogic = loadFile('lib/starCustomerGoals.ts', {})
const starFollowUpLogic = loadFile('lib/starFollowUpDate.ts', {})
const starred = loadFile('lib/starredCustomers.ts', { '@/lib/starCustomerGoals': starGoalLogic, './starCustomerGoals': starGoalLogic, './starFollowUpDate': starFollowUpLogic })
const starLogLogic = loadFile('lib/starLog.ts', {})
const pagination = loadFile('lib/supabaseHelpers.ts', {})
const visitDateLogic = loadFile('lib/staffStarVisitDate.ts', { './supabaseHelpers': pagination })
function matchesStarExpression(row, expression) {
  const legacyPrefix = 'nomination_status.is.null,nomination_status.neq.場内,'
  if (expression.startsWith(legacyPrefix)) return row.nomination_status !== '場内' || matchesStarExpression(row, expression.slice(legacyPrefix.length))
  if (expression === 'is_planned.is.null,is_planned.eq.false') return row.is_planned !== true
  if (expression === 'customer_rank.is.null,customer_rank.neq.切れた') return row.customer_rank !== '切れた'
  if (expression === 'nomination_status.eq.場内') return row.nomination_status === '場内'
  if (expression === 'nomination_status.eq.本指名') return row.nomination_status === '本指名'
  if (expression === 'nomination_status.in.(場内,本指名)') return ['場内', '本指名'].includes(row.nomination_status)
  const matched = expression.match(/^and\(nomination_status.eq.場内,or\(metric_last_visit_date.in\.\(([\d,-]+)\),and\(metric_last_visit_date.is.null,first_visit_date.in\.\(([\d,-]+)\),or\(customer_rank.is.null,customer_rank.neq.切れた\)\)\)\)$/)
  assert.ok(matched, expression)
  assert.equal(matched[1], matched[2])
  const dates = matched[1].split(',')
  return row.nomination_status === '場内' && (dates.includes(row.metric_last_visit_date) || (row.metric_last_visit_date == null && row.customer_rank !== '切れた' && dates.includes(row.first_visit_date)))
}
const rows = Array.from({ length: 130 }, (_, index) => ({
  id: String(index + 1), is_starred: index < 105,
  cast_name: index % 2 ? 'りな' : 'あかり', customer_name: `お客様${index}`,
  metric_last_visit_date: null, metric_first_visit_date: null,
}))
function setup({ role = 'admin', owner = false, allowed = true, castName = null, authenticated = true, fixtures = rows, checkedFixtures = [], visitFixtures = [], dateVisitFailure = false, dateVisitFailurePage = null, initialVisitFailure = false, initialVisitFailurePage = null, castOptions = ['りな', 'あかり'], castOptionsError = null, today = '2026-10-09', companionRows = [], companionError = null } = {}) {
  const calls = []
  let adminReads = 0
  const makeQuery = (sourceRows = fixtures, visitQuery = false, initialQuery = false) => ({
    filters: [],
    sorts: [],
    select(...args) { calls.push(['select', ...args]); return this },
    eq(key, value) { calls.push(['eq', key, value]); this.filters.push(row => row[key] === value); return this },
    is(key, value) { this.filters.push(row => (row[key] ?? null) === value); return this },
    in(key, values) { calls.push(['in', key, values]); const ids = new Set(values.map(String)); this.filters.push(row => ids.has(String(row[key]))); return this },
    lte(key, value) { calls.push(['lte', key, value]); this.filters.push(row => row[key] <= value); return this },
    or(expression) {
      calls.push(['or', expression])
      this.filters.push(row => matchesStarExpression(row, expression))
      return this
    },
    ilike(key, value) { calls.push(['ilike', key, value]); this.filters.push(row => String(row[key] ?? '').includes(value.slice(1, -1))); return this },
    order(key, options = { ascending: true }) { calls.push(['order', key, options]); this.sorts.push([key, options]); return this },
    range(from, to) {
      calls.push([visitQuery ? 'visit-date-range' : initialQuery ? 'initial-visit-range' : 'range', from, to])
      const filtered = sourceRows.filter(row => this.filters.every(filter => filter(row))).sort((a, b) => {
        for (const [key, { ascending, nullsFirst = false }] of this.sorts) {
          const av = a[key], bv = b[key]
          if (av == null && bv == null) continue
          if (av == null) return nullsFirst ? -1 : 1
          if (bv == null) return nullsFirst ? 1 : -1
          const cmp = typeof av === 'number' ? av - bv : String(av).localeCompare(String(bv))
          if (cmp) return ascending ? cmp : -cmp
        }
        return 0
      })
      return Promise.resolve({ data: filtered.slice(from, to + 1), count: filtered.length, error: (visitQuery && (dateVisitFailure || from === dateVisitFailurePage)) || (initialQuery && (initialVisitFailure || from === initialVisitFailurePage)) ? { message: 'date visit failure' } : null })
    },
  })
  const profileQuery = {
    select() { return this }, eq() { return this }, not() { return this }, order() { return this },
    range(from, to) { calls.push(['profiles-range', from, to]); return Promise.resolve({ data: castOptions.slice(from, to + 1).map(cast_name => ({ cast_name })), error: castOptionsError }) },
  }
  const companionQuery = {
    ids: [],
    select(columns) { calls.push(['companion-select', columns]); return this },
    in(column, ids) { calls.push(['companion-in', column, ids.map(String)]); this.ids = ids.map(String); return this },
    lte(column, value) { calls.push(['companion-lte', column, value]); return this },
    or(expression, options) { calls.push(['companion-or', expression, options]); return this },
    order(column, options) { calls.push(['companion-order', column, options]); return this },
    limit(limit, options) { calls.push(['companion-limit', limit, options]); return this },
    then(resolve) {
      return Promise.resolve({ data: companionRows.filter(row => this.ids.includes(String(row.id))), error: companionError }).then(resolve)
    },
  }
  const route = loadFile('app/api/customers/search/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => new Response(JSON.stringify(body), options) } },
    '@/lib/auth': { getCurrentProfile: async () => ({ role, is_owner: owner, cast_name: castName }), checkPermission: async () => allowed },
    '@/lib/customerQueryScope': scope,
    '@/lib/customerCastOptionsServer': { loadCustomerCastOptions: async () => {
      if (castOptionsError) throw new Error('fixture cast fetch failed')
      return castOptions.map(cast_name => ({ cast_name }))
    } },
    '@/lib/starredCustomers': starred, '@/lib/starLog': starLogLogic,
    '@/lib/starFollowUpDate': starFollowUpLogic,
    '@/lib/supabaseHelpers': pagination, '@/lib/staffStarVisitDate': visitDateLogic,
    '@/lib/followUpWorkflow': { getJstDateString: () => today },
    '@/lib/supabase/admin': { createAdminClient: () => { adminReads++; return { from: table => makeQuery(table === 'customer_star_cycles' ? checkedFixtures : table === 'customer_visits' ? visitFixtures : fixtures, table === 'customer_visits', table === 'customers') } } },
    '@/lib/supabase/server': { createClient: async () => ({ auth: { getUser: async () => ({ data: { user: authenticated ? { id: 'user' } : null } }) }, from: table => table === 'customers' ? companionQuery : profileQuery }) },
    '@/lib/customerVisitPattern': patterns,
  })
  return { calls, reads: () => adminReads, get: params => route.GET(new Request('https://example.test/api/customers/search?' + params)) }
}

test('スタッフは選択なしで全キャストの⭐️のみ。全件を絞ってから50件ページング', async () => {
  const env = setup()
  const response = await env.get('starred=true&page=1&pageSize=50')
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.equal(json.total, 105)
  assert.equal(json.pageCount, 3)
  assert.equal(json.customers.length, 50)
  assert.equal(new Set(json.customers.map(c => c.cast_name)).size, 2)
  assert.ok(json.customers.every(c => c.is_starred))
  assert.ok(!env.calls.some(c => c[0] === 'eq' && c[1] === 'cast_name'))
  assert.ok(env.calls.findIndex(c => c[0] === 'eq' && c[1] === 'is_starred') < env.calls.findIndex(c => c[0] === 'range'))
})
test('検索カード用のお連れ様情報は本人の検索結果ページだけ、実来店の直近1件をセッションで読み取る', async () => {
  const fixtures = [{ ...rows[0], cast_name: 'りな' }, { ...rows[1], cast_name: 'りな' }, { ...rows[2], cast_name: 'あかり' }]
  const companionRows = [
    { id: '1', customer_visits: [{ companion_honshimei: ' まい・ゆい ', companion_banai: ' りお ' }] },
    { id: '2', customer_visits: [{ companion_honshimei: '次ページ', companion_banai: null }] },
    { id: '3', customer_visits: [{ companion_honshimei: '別担当', companion_banai: null }] },
  ]
  const env = setup({ role: 'cast', castName: 'りな', fixtures, companionRows })
  const response = await env.get('includeCompanions=true&pageSize=1')
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.total, 2)
  assert.deepEqual(data.customers.map(row => row.metrics.companion), [{ honshimei: 'まい・ゆい', banai: 'りお' }])
  assert.deepEqual(env.calls.find(call => call[0] === 'companion-in'), ['companion-in', 'id', ['1']])
  assert.deepEqual(env.calls.find(call => call[0] === 'companion-lte'), ['companion-lte', 'customer_visits.visit_date', '2026-10-09'])
  assert.deepEqual(env.calls.filter(call => call[0] === 'companion-order').map(call => call[1]), ['visit_date', 'id'])
  assert.deepEqual(env.calls.find(call => call[0] === 'companion-limit'), ['companion-limit', 1, { referencedTable: 'customer_visits' }])
  assert.ok(env.calls.some(call => call[0] === 'companion-or' && call[1] === 'is_planned.is.null,is_planned.eq.false'))

  const starredEnv = setup({ fixtures, companionRows })
  await starredEnv.get('starred=true&includeCompanions=true')
  assert.ok(!starredEnv.calls.some(call => call[0].startsWith('companion-')))
  const ordinaryEnv = setup({ fixtures, companionRows })
  await ordinaryEnv.get('pageSize=1')
  assert.ok(!ordinaryEnv.calls.some(call => call[0].startsWith('companion-')))
  const failedEnv = setup({ fixtures, companionError: { message: 'fixture query failed' } })
  const failedResponse = await failedEnv.get('includeCompanions=true&pageSize=1')
  assert.equal(failedResponse.status, 200)
  assert.equal((await failedResponse.json()).customers[0].metrics.companion, undefined)
})
test('3ページ目にも⭐️だけを返し、未⭐️行が混ざらない', async () => {
  const response = await setup().get('starred=true&page=3&pageSize=50')
  const json = await response.json()
  assert.equal(json.customers.length, 5)
  assert.ok(json.customers.every(c => c.is_starred))
})
test('今日の確認状況は全件を絞ってからページングし、⭐️以外/キャストには新条件を許可しない', async () => {
  const fixtures = Array.from({ length: 1205 }, (_, i) => ({ id: String(i + 1), cast_name: i % 2 ? 'りな' : 'あかり', is_starred: true }))
  const checkedFixtures = fixtures.filter((_, i) => i % 2 === 0).map(c => ({ id: c.id, customer_id: c.id, ended_at: null, last_checked_on: '2026-10-09' }))
  checkedFixtures.push({ id: 'ended', customer_id: '2', ended_at: '2026-10-08', last_checked_on: '2026-10-09' })
  for (const [filter, total, parity] of [['checked', 603, 1], ['unchecked', 602, 0]]) {
    const env = setup({ fixtures, checkedFixtures })
    const response = await env.get(`starred=true&starredView=all&starredCastOrder=true&starCheck=${filter}&page=12&pageSize=50`)
    const data = await response.json()
    assert.equal(response.status, 200); assert.equal(data.total, total); assert.equal(data.pageCount, 13)
    assert.ok(data.customers.every(c => Number(c.id) % 2 === parity))
  }
  for (const options of [{}, { role: 'cast', castName: 'りな' }]) {
    const env = setup(options)
    assert.equal((await env.get('starCheck=checked')).status, 400)
  }
  assert.equal((await setup({ role: 'cast', castName: 'りな' }).get('starred=true&starCheck=unchecked')).status, 400)
  assert.equal((await setup().get('starred=true&starCheck=invalid')).status, 400)
})
test('検索用ボトルビューには追加後のorigin/revisionを要求せず、ランク保存側の検証は維持する', async () => {
  for (const params of ['', 'starred=true', 'starred=true&starredCastOrder=true']) {
    const env = setup(), response = await env.get(params)
    assert.equal(response.status, 200)
    const selects = env.calls.filter(call => call[0] === 'select')
    assert.ok(selects.length > 0)
    for (const [, columns] of selects) {
      const requested = columns.split(',')
      assert.ok(requested.includes('customer_rank'))
      assert.ok(!requested.includes('customer_rank_origin') && !requested.includes('customer_rank_revision'))
    }
  }
  const customerApi = fs.readFileSync(path.join(root, 'app/api/customers/[id]/route.ts'), 'utf8')
  assert.match(customerApi, /select\('customer_rank, customer_rank_origin, customer_rank_revision'\)/)
  assert.match(customerApi, /eq\('customer_rank_revision',rankPrevious.customer_rank_revision\)/)
})
test('全員⭐️は名簿順に全件を並べてからページング、担当内は選んだ売上順', async () => {
  const fixtures = Array.from({ length: 1205 }, (_, i) => ({
    id: String(i), cast_name: i % 2 ? 'りな' : 'あかり', is_starred: true,
    metric_total_spent: i, nomination_status: '本指名', metric_last_visit_date: '2026-10-01',
  }))
  const env = setup({ fixtures })
  const first = await (await env.get('starred=true&starredCastOrder=true&sort=totalSpent')).json()
  assert.equal(first.total, 1205)
  assert.equal(first.pageCount, 25)
  assert.ok(first.customers.every(c => c.cast_name === 'りな'))
  assert.equal(first.customers[0].metrics.totalSpent, 1203)
  const boundary = await (await env.get('starred=true&starredCastOrder=true&sort=totalSpent&page=13')).json()
  assert.deepEqual(boundary.customers.slice(0, 3).map(c => c.cast_name), ['りな', 'りな', 'あかり'])
  assert.equal(boundary.customers[2].metrics.totalSpent, 1204)
  assert.ok(env.calls.some(c => c[0] === 'range' && c[1] === 1000))
})
test('キャスト順の副次順を保ち、名簿外・担当未設定も失わず、入力配列を変えない', () => {
  const source = [{ cast_name: null, id: 1 }, { cast_name: 'あかり', id: 2 }, { cast_name: 'りな', id: 3 }, { cast_name: '名簿外', id: 4 }, { cast_name: 'りな', id: 5 }]
  const sorted = starred.sortStarredCustomersByCast(source, ['りな', 'あかり', 'りな'])
  assert.deepEqual(sorted.map(c => c.id), [3, 5, 2, 4, 1])
  assert.deepEqual(source.map(c => c.id), [1, 2, 3, 4, 5])
})
test('全員キャスト順はスタッフ⭐️限定。キャスト直叩き・通常検索・個別絞り込み・不正値を拒否', async () => {
  for (const [options, params] of [[{ role: 'cast', castName: 'りな' }, 'starred=true&starredCastOrder=true'], [{}, 'starredCastOrder=true'], [{}, 'starred=true&castName=りな&starredCastOrder=true'], [{}, 'starred=true&starredCastOrder=yes']]) {
    const env = setup(options)
    assert.equal((await env.get(params)).status, 400)
    assert.equal(env.reads(), 0)
  }
})
test('名簿取得失敗は成功扱いの別順序を返さず、500で再取得を案内する', async () => {
  const env = setup({ castOptionsError: { message: 'fixture cast fetch failed' } })
  assert.equal((await env.get('starred=true&starredCastOrder=true')).status, 500)
  assert.ok(!env.calls.some(c => c[0] === 'range'))
})
test('スタッフのキャスト絞り込みもDB全件に適用する', async () => {
  const json = await (await setup().get('starred=true&castName=' + encodeURIComponent('りな'))).json()
  assert.equal(json.total, 52)
  assert.ok(json.customers.every(c => c.cast_name === 'りな'))
})
test('キャストは全員指定でも本人担当のみ。他キャスト指定は0件', async () => {
  const own = await (await setup({ role: 'cast', castName: 'りな' }).get('starred=true')).json()
  assert.equal(own.total, 52)
  const other = await (await setup({ role: 'cast', castName: 'りな' }).get('starred=true&castName=' + encodeURIComponent('あかり'))).json()
  assert.equal(other.total, 0)
})
test('未認証・権限なし・担当名なしは集計クライアント作成前に拒否', async () => {
  for (const [options, status] of [[{ authenticated: false }, 401], [{ allowed: false }, 403], [{ role: 'cast', castName: null }, 403]]) {
    const env = setup(options)
    assert.equal((await env.get('starred=true')).status, status)
    assert.equal(env.reads(), 0)
  }
})
test('オーナーは権限表がfalseでも閲覧可。不正な⭐️条件は400', async () => {
  assert.equal((await setup({ owner: true, allowed: false }).get('starred=true')).status, 200)
  const env = setup()
  assert.equal((await env.get('starred=yes')).status, 400)
  assert.equal(env.reads(), 0)
})
test('⭐️未指定の通常検索は従来どおり。⭐️0人でも最小1ページ', async () => {
  const ordinary = await (await setup().get('pageSize=50')).json()
  assert.equal(ordinary.total, 130)
  const empty = await (await setup({ fixtures: [] }).get('starred=true')).json()
  assert.equal(empty.total, 0)
  assert.equal(empty.pageCount, 1)
})

test('場内は1日前と3の倍数のみ。本指名は未記録・期間外も全員残し、全件を絞ってページング', async () => {
  const fixtures = Array.from({ length: 41 }, (_, days) => {
    const date = new Date('2026-10-09T00:00:00Z')
    date.setUTCDate(date.getUTCDate() - days)
    return { id: String(days), cast_name: 'りな', is_starred: true, nomination_status: '場内', metric_last_visit_date: date.toISOString().slice(0, 10) }
  })
  fixtures.push({ id: 'hon-old', cast_name: 'りな', is_starred: true, nomination_status: '本指名', metric_last_visit_date: '2020-01-01' })
  fixtures.push({ id: 'hon-null', cast_name: 'りな', is_starred: true, nomination_status: '本指名', metric_last_visit_date: null })
  fixtures.push({ id: 'ban-null', cast_name: 'りな', is_starred: true, nomination_status: '場内', metric_last_visit_date: null })
  fixtures.push({ id: 'ban-future', cast_name: 'りな', is_starred: true, nomination_status: '場内', metric_last_visit_date: '2026-10-10' })
  const env = setup({ fixtures })
  const json = await (await env.get('starred=true&starredBanaiVisitDays=true&pageSize=5&page=3')).json()
  assert.equal(json.total, 13)
  assert.equal(json.pageCount, 3)
  assert.equal(json.customers.length, 3)
  assert.deepEqual(json.customers.map(c => c.id), ['9', 'hon-null', 'hon-old'])
  assert.equal(json.customers[0].metrics.daysSinceLastVisit, 9)
  assert.ok(env.calls.findIndex(c => c[0] === 'or') < env.calls.findIndex(c => c[0] === 'range'))
  const all = await (await setup({ fixtures }).get('starred=true')).json()
  assert.equal(all.total, 45)
  const castOrdered = await (await setup({ fixtures }).get('starred=true&starredCastOrder=true&starredBanaiVisitDays=true')).json()
  assert.equal(castOrdered.total, 13)
  assert.ok(castOrdered.customers.filter(c => c.nomination_status === '場内').every(c => starred.STARRED_BANAI_VISIT_DAYS.includes(c.metrics.daysSinceLastVisit)))
})
test('場内以外の既存分類は日数条件で除外しない', async () => {
  const fixtures = ['本指名', 'フリー', '', null, 'その他'].map((status, index) => ({ id: String(index), cast_name: 'りな', is_starred: true, nomination_status: status, metric_last_visit_date: null }))
  const json = await (await setup({ fixtures }).get('starred=true&starredBanaiVisitDays=true')).json()
  assert.equal(json.total, 5)
})
test('場内日数条件は⭐️限定時のみ指定可能。キャスト担当範囲も維持', async () => {
  for (const params of ['starredBanaiVisitDays=true', 'starred=true&starredBanaiVisitDays=false', 'starred=true&starredBanaiVisitDays=3']) {
    const env = setup()
    assert.equal((await env.get(params)).status, 400)
    assert.equal(env.reads(), 0)
  }
  const own = setup({ role: 'cast', castName: 'りな' })
  const json = await (await own.get('starred=true&starredBanaiVisitDays=true')).json()
  assert.ok(json.customers.every(c => c.cast_name === 'りな'))
})
test('対象暦日の日付境界（月末・年末・閏日）と11日分の定義', () => {
  assert.deepEqual(starred.STARRED_BANAI_VISIT_DAYS, [1, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30])
  assert.deepEqual(starred.getStarredBanaiVisitDates('2026-01-01').slice(0, 2), ['2025-12-31', '2025-12-29'])
  assert.equal(starred.getStarredBanaiVisitDates('2024-03-01')[0], '2024-02-29')
  assert.equal(starred.getStarredBanaiVisitDates('2026-03-01')[0], '2026-02-28')
})
test('スタッフの場内表示は正確な11日だけ、キャスト順→日数順を全件に適用してページング', async () => {
  const fixtures = ['あかり', 'りな'].flatMap(cast_name => Array.from({ length: 42 }, (_, index) => {
    const days = index - 1, date = new Date('2026-10-09T00:00:00Z')
    date.setUTCDate(date.getUTCDate() - days)
    return { id: `${cast_name}-${days}`, cast_name, is_starred: true, nomination_status: '場内', metric_last_visit_date: date.toISOString().slice(0, 10), metric_total_spent: days }
  }))
  fixtures.push({ id: 'hon', cast_name: 'りな', is_starred: true, nomination_status: '本指名', metric_last_visit_date: '2026-10-08' })
  fixtures.push({ id: 'no-star', cast_name: 'りな', is_starred: false, nomination_status: '場内', metric_last_visit_date: '2026-10-08' })
  fixtures.push({ id: 'null-date', cast_name: 'りな', is_starred: true, nomination_status: '場内', metric_last_visit_date: null })
  const env = setup({ fixtures })
  const params = 'starred=true&starredView=banai&starredCastOrder=true&sort=lastVisitNewest&pageSize=5'
  const first = await (await env.get(params)).json()
  assert.equal(first.total, 22)
  assert.equal(first.pageCount, 5)
  assert.deepEqual(first.customers.map(c => c.metrics.daysSinceLastVisit), [1, 3, 6, 9, 12])
  assert.ok(first.customers.every(c => c.cast_name === 'りな' && c.nomination_status === '場内'))
  const boundary = await (await env.get(params + '&page=3')).json()
  assert.deepEqual(boundary.customers.map(c => c.id), ['りな-30', 'あかり-1', 'あかり-3', 'あかり-6', 'あかり-9'])
  const single = await (await env.get(params + '&starredVisitDay=6')).json()
  assert.equal(single.total, 2)
  assert.ok(single.customers.every(c => c.metrics.daysSinceLastVisit === 6))
  const cast = await (await env.get('starred=true&starredView=banai&castName=あかり&sort=lastVisitOldest')).json()
  assert.deepEqual(cast.customers.map(c => c.metrics.daysSinceLastVisit), [...starred.STARRED_BANAI_VISIT_DAYS].reverse())
  const spent = await (await env.get('starred=true&starredView=banai&castName=あかり&sort=totalSpent')).json()
  assert.equal(spent.customers[0].metrics.totalSpent, 30)
  assert.ok(env.calls.findIndex(c => c[0] === 'or') < env.calls.findIndex(c => c[0] === 'range'))
})
test('本指名タブは期間外・来店なしも含め本指名のみ、全員タブは他分類も含む⭐️全員', async () => {
  const fixtures = ['本指名', '場内', 'フリー', null].map((nomination_status, index) => ({ id: String(index), is_starred: true, nomination_status, cast_name: 'りな', metric_last_visit_date: null }))
  fixtures.push({ id: 'hon-old', is_starred: true, nomination_status: '本指名', cast_name: 'りな', metric_last_visit_date: '2020-01-01' })
  assert.equal((await (await setup({ fixtures }).get('starred=true&starredView=honshimei')).json()).total, 2)
  assert.equal((await (await setup({ fixtures }).get('starred=true&starredView=all')).json()).total, 5)
})
test('新しい表示条件はスタッフ⭐️専用、任意日・式・矛盾する旧条件を集計前に拒否', async () => {
  for (const params of ['starredView=banai', 'starred=true&starredView=no', 'starred=true&starredView=', 'starred=true&starredVisitDay=3', 'starred=true&starredView=all&starredVisitDay=3', 'starred=true&starredView=honshimei&starredVisitDay=3', 'starred=true&starredView=banai&starredBanaiVisitDays=true', ...['0', '2', '4', '5', '31', '03', '3,6', '-3', '3.0', ''].map(day => `starred=true&starredView=banai&starredVisitDay=${day}`)]) {
    const env = setup()
    assert.equal((await env.get(params)).status, 400, params)
    assert.equal(env.reads(), 0)
  }
  const cast = setup({ role: 'cast', castName: 'りな' })
  assert.equal((await cast.get('starred=true&starredView=banai')).status, 400)
  assert.equal(cast.reads(), 0)
})
test('互換の日数別APIは全件で確定し、ページの境界も同じ順', async () => {
  const fixtures = Array.from({ length: 1205 }, (_, i) => ({ id: String(i), is_starred: true, nomination_status: '場内', cast_name: i % 2 ? 'りな' : 'あかり', metric_last_visit_date: i % 3 ? '2026-10-06' : '2026-10-08', metric_total_spent: i }))
  const env = setup({ fixtures })
  const params = 'starred=true&starredView=banai&starredDayOrder=true&sort=totalSpent'
  const first = await (await env.get(params)).json()
  assert.equal(first.total, 1205)
  assert.ok(first.customers.every(c => c.metrics.daysSinceLastVisit === 1 && c.cast_name === 'りな'))
  assert.equal(first.customers[0].metrics.totalSpent, 1203)
  const all = []
  for (let page = 1; page <= 13; page++) all.push(...(await (await env.get(params + '&pageSize=100&page=' + page)).json()).customers)
  assert.equal(new Set(all.map(c => c.id)).size, 1205)
  const expected = starred.sortStarredCustomersByVisitDay([...fixtures].sort((a, b) => b.metric_total_spent - a.metric_total_spent), ['りな', 'あかり'])
  assert.deepEqual(all.map(c => c.id), expected.map(c => c.id))
  const older = await (await env.get('starred=true&starredView=banai&starredDayOrder=true&sort=lastVisitOldest')).json()
  assert.equal(older.customers[0].metrics.daysSinceLastVisit, 3)
})
test('本日確認のキャスト別順は日数が混在しても全件で確定し、1000人超とページ境界を維持', async () => {
  const fixtures = Array.from({ length: 1205 }, (_, i) => ({ id: String(i), is_starred: true, nomination_status: '場内', cast_name: i % 2 ? 'りな' : 'あかり', metric_last_visit_date: i % 3 ? '2026-10-06' : '2026-10-08', metric_total_spent: i }))
  const env = setup({ fixtures })
  const params = 'starred=true&starredView=banai&starredCastOrder=true&sort=totalSpent'
  const all = []
  for (let page = 1; page <= 13; page++) {
    const result = await (await env.get(params + '&pageSize=100&page=' + page)).json()
    assert.equal(result.total, 1205)
    all.push(...result.customers)
  }
  assert.equal(new Set(all.map(c => c.id)).size, 1205)
  const expected = starred.sortStarredCustomersByCast([...fixtures].sort((a, b) => b.metric_total_spent - a.metric_total_spent), ['りな', 'あかり'])
  assert.deepEqual(all.map(c => c.id), expected.map(c => c.id))
  assert.equal(all[0].cast_name, 'りな')
  assert.equal(new Set(all.slice(0, 602).map(c => c.cast_name)).size, 1)
  assert.deepEqual([...new Set(all.slice(0, 602).map(c => c.metrics.daysSinceLastVisit))].sort(), [1, 3])
  for (const [sort, firstDay] of [['lastVisitNewest', 1], ['lastVisitOldest', 3]]) {
    const result = await (await env.get('starred=true&starredView=banai&starredCastOrder=true&sort=' + sort)).json()
    assert.ok(result.customers.every(c => c.cast_name === 'りな'))
    assert.equal(result.customers[0].metrics.daysSinceLastVisit, firstDay)
  }
})
test('日数別表示はスタッフ⭐️全キャスト専用。通常/キャスト/矛盾条件は集計前に拒否', async () => {
  for (const params of ['starredDayOrder=true', 'starred=true&starredDayOrder=true', 'starred=true&starredView=banai&starredDayOrder=false', 'starred=true&starredView=banai&starredDayOrder=true&castName=りな', 'starred=true&starredView=all&starredDayOrder=true&starredCastOrder=true']) {
    const env = setup()
    assert.equal((await env.get(params)).status, 400)
    assert.equal(env.reads(), 0)
  }
  const cast = setup({ role: 'cast', castName: 'りな' })
  assert.equal((await cast.get('starred=true&starredView=banai&starredDayOrder=true')).status, 400)
  assert.equal(cast.reads(), 0)
})
test('本日連絡は⭐️本指名の1日前と3の倍数を上限なし、場内は1と3の倍数30日まで', () => {
  for (let days = -1; days <= 1002; days++) {
    const hon = { is_starred: true, nomination_status: '本指名', customer_rank: 'A' }
    const ban = { ...hon, nomination_status: '場内' }
    assert.equal(starred.isStarredContactDue(hon, days), days === 1 || (days > 0 && days % 3 === 0), `本指名 ${days}`)
    assert.equal(starred.isStarredContactDue(ban, days), starred.STARRED_BANAI_VISIT_DAYS.includes(days), `場内 ${days}`)
    assert.equal(starred.isStarredContactDue({ ...hon, is_starred: false }, days), false)
    assert.equal(starred.isStarredContactDue({ ...hon, customer_rank: '切れた' }, days), false)
  }
  for (const days of [null, NaN, Infinity, 3.1]) assert.equal(starred.isStarredContactDue({ is_starred: true, nomination_status: '本指名' }, days), false)
  for (const nomination_status of ['フリー', null, 'その他']) assert.equal(starred.isStarredContactDue({ is_starred: true, nomination_status }, 3), false)
})
test('本日連絡の日付はJST暦日。閏日/年末/1000日超・不正日/未記録/未来を区別', () => {
  assert.equal(starred.starredElapsedDays('2026-01-01', '2025-12-31'), 1)
  assert.equal(starred.starredElapsedDays('2024-03-01', '2024-02-29'), 1)
  assert.equal(starred.starredElapsedDays('2026-10-15', '2026-10-15'), 0)
  assert.equal(starred.starredElapsedDays('2026-10-15', '2026-10-16'), -1)
  for (const date of [null, '', '2026-02-30', 'invalid']) assert.equal(starred.starredElapsedDays('2026-10-15', date), null)
  assert.equal(starred.starredElapsedDays(null, '2026-10-15'), null)
  assert.ok(starred.starredElapsedDays('2026-10-15', '2020-01-01') > 1000)
})
test('本日連絡は場内2分類と本指名3分類。地域未設定も落とさず、指名間では混ざらない', () => {
  assert.deepEqual(starred.STARRED_CONTACT_CATEGORIES, ['場内・対象日（県内）', '場内・対象日（県外）', '本指名（県内顧客）', '本指名（県外顧客）', '本指名（その他）'])
  for (const [region, area] of [['福岡県', '県内'], [' 福岡県 ', '県内'], ['東京都', '県外'], ['海外', '県外'], [null, null], ['', null], ['  ', null]]) {
    for (const customer_rank of ['S', 'A', 'B', 'C', null]) {
      assert.equal(starred.starredContactCategory({ nomination_status: '場内', region, customer_rank }), `場内・対象日（${area ?? '県外'}）`)
      assert.equal(starred.starredContactCategory({ nomination_status: '本指名', region, customer_rank }), area ? `本指名（${area}顧客）` : '本指名（その他）')
    }
  }
  for (const nomination_status of ['フリー', 'その他', '', null, undefined]) assert.equal(starred.starredContactCategory({ nomination_status, region: '福岡県' }), null)
})
test('本/場の人数は顧客行数。未知分類・担当なしも全体から落とさない', () => {
  const result = starred.countStarredCustomers([
    { cast_name: 'りな', nomination_status: '本指名' }, { cast_name: 'りな', nomination_status: '場内' },
    { cast_name: null, nomination_status: 'フリー' }, { cast_name: '__proto__', nomination_status: '本指名' },
  ])
  assert.deepEqual(result.total, nominationCount(4, 2, 1, { '県外場内': 1, 'その他・地域未設定': 3 }))
  assert.deepEqual(result.byCast['りな'], nominationCount(2, 1, 1, { '県外場内': 1, 'その他・地域未設定': 1 }))
  assert.deepEqual(result.byCast['__proto__'], nominationCount(1, 1, 0, { 'その他・地域未設定': 1 }))
})

function nominationCount(total, honshimei, banai, categories = {}) {
  return { total, honshimei, banai, categories: { ...Object.fromEntries(starGoalLogic.GOAL_CATEGORIES.map(category => [category, 0])), ...categories } }
}

const selectedVisitDate = '2026-10-03'
function realVisitDateFixtures() {
  const fixtures = Array.from({ length: 8 }, (_, index) => ({ id: String(index + 1), cast_name: index % 2 ? 'りな' : 'あかり', customer_name: `来店日テスト${index + 1}`, search_text_with_bottles: index === 1 ? '限定ボトル' : '共通', is_starred: index !== 3, nomination_status: index === 2 ? '本指名' : '場内', region: index === 7 ? null : index % 2 ? '東京都' : '福岡県', customer_rank: 'B', metric_last_visit_date: '2026-10-09' }))
  fixtures.push({ ...fixtures[2], id: '9', cast_name: 'りな', region: '東京都', customer_name: '本指名の県外のお客様' })
  fixtures.push({ ...fixtures[2], id: '10', nomination_status: 'フリー', customer_name: 'フリーのお客様' })
  const visitFixtures = [[1, false], [2, null], [2, false], [3, false], [4, false], [7, true], [8, false], [9, false], [10, false]].map(([customer_id, is_planned], id) => ({ id, customer_id, visit_date: selectedVisitDate, nomination_status_at_visit: '場内', is_planned }))
  visitFixtures.push({ id: 20, customer_id: 6, visit_date: '2026-10-02', is_planned: false })
  return { fixtures, visitFixtures }
}
const dateSearch = `starred=true&starredView=banai&starredVisitDate=${selectedVisitDate}`
const dateCounts = `starredView=banai&starredVisitDate=${selectedVisitDate}`

test('来店日指定は当日の場内指名記録だけ。現在本指名・再来店済みも含み重複なし', async () => {
  const { fixtures, visitFixtures } = realVisitDateFixtures(), env = setup({ fixtures, visitFixtures })
  const response = await env.get(dateSearch)
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.equal(json.total, 5)
  assert.deepEqual(json.customers.map(customer => customer.id).sort(), ['1', '2', '3', '8', '9'])
  assert.deepEqual([...new Set(json.customers.map(customer => starGoalLogic.customerGoalCategory(customer)))].sort(), ['県内場内', '県内顧客', '県外場内', '県外顧客'].sort())
  assert.ok(json.customers.every(customer => customer.metrics.lastVisitDate === '2026-10-09'))
  assert.ok(env.calls.some(call => call[0] === 'eq' && call[1] === 'visit_date' && call[2] === selectedVisitDate))
  assert.ok(env.calls.some(call => call[0] === 'eq' && call[1] === 'nomination_status_at_visit' && call[2] === '場内'))
  assert.ok(env.calls.some(call => call[0] === 'or' && call[1] === 'is_planned.is.null,is_planned.eq.false'))
  assert.ok(!env.calls.some(call => call[0] === 'or' && call[1].includes('metric_last_visit_date')))
  assert.deepEqual((await (await env.get(dateSearch + '&castName=あかり')).json()).customers.map(customer => customer.id), ['1', '3'])
  assert.equal((await (await env.get(dateSearch.replace(selectedVisitDate, '2026-09-01'))).json()).total, 0)
})

test('当日本指名・フリー・区分未記録だけなら除外し、同日混在は場内記録がある顧客だけ1名', async () => {
  const fixtures = Array.from({ length: 10 }, (_, index) => ({
    id: String(index + 1), is_starred: index !== 8, cast_name: 'りな',
    nomination_status: index < 7 ? '本指名' : '場内', region: '福岡県',
    metric_last_visit_date: '2026-10-09',
  }))
  const visitFixtures = [
    [1, '本指名', false], [2, 'フリー', false], [3, null, false],
    [4, '場内', false], [4, '本指名', false], [4, '場内', false],
    [5, '場内', true], [5, '本指名', false],
    [6, '場内', null], [7, '場内', false],
    [8, '本指名', false], [9, '場内', false], [10, null, false],
  ].map(([customer_id, nomination_status_at_visit, is_planned], id) => ({
    id, customer_id, nomination_status_at_visit, is_planned, visit_date: selectedVisitDate,
  }))
  // 別日の場内記録だけでは指定日の本指名を場内扱いにしない。
  visitFixtures.push({ id: 100, customer_id: 1, nomination_status_at_visit: '場内', is_planned: false, visit_date: '2026-10-02' })
  const source = JSON.stringify({ fixtures, visitFixtures })
  const searched = await (await setup({ fixtures, visitFixtures }).get(dateSearch)).json()
  assert.deepEqual(searched.customers.map(customer => customer.id).sort(), ['4', '6', '7'])
  assert.equal(searched.total, 3)
  const counts = setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, visitFixtures })
  const counted = await (await counts.get(dateCounts)).json()
  assert.equal(counted.matched.total.total, 3)
  assert.equal(counted.matched.byCast['りな'].total, 3)
  assert.equal(counted.matched.total.categories['県内顧客'], 3)
  assert.deepEqual(counted.monthlySales, (await (await counts.get('starredView=banai')).json()).monthlySales)
  assert.equal(JSON.stringify({ fixtures, visitFixtures }), source)
})

test('来店日指定の対象人数は一覧と一致。分類・検索・本日確認も併用し全員売上は維持', async () => {
  const { fixtures, visitFixtures } = realVisitDateFixtures(), checkedFixtures = [{ customer_id: '2', ended_at: null, last_checked_on: '2026-10-09' }]
  const counts = setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, visitFixtures, checkedFixtures })
  const result = await (await counts.get(dateCounts)).json()
  assert.deepEqual(result.matched.total, nominationCount(5, 2, 3, { '県内顧客': 1, '県外顧客': 1, '県内場内': 1, '県外場内': 2 }))
  assert.equal(result.matched.byCast['りな'].total, 3)
  assert.deepEqual(result.monthlySales, (await (await counts.get('starredView=banai')).json()).monthlySales)
  for (const [suffix, expected] of [['&keyword=限定', 1], ['&starCheck=checked', 1], ['&starCheck=unchecked', 4]]) {
    const countResult = await (await counts.get(dateCounts + suffix)).json()
    const searchResult = await (await setup({ fixtures, visitFixtures, checkedFixtures }).get(dateSearch + suffix)).json()
    assert.equal(countResult.matched.total.total, expected); assert.equal(searchResult.total, expected)
  }
})

test('場内から本指名への変更後も日付指定の対象を維持し、設定・売上・自動の日数抽出を変えない', async () => {
  const { fixtures, visitFixtures } = realVisitDateFixtures()
  fixtures[0].metric_last_visit_date = '2026-10-08'
  const before = await (await setup({ fixtures, visitFixtures }).get(dateSearch)).json()
  const daysBefore = await (await setup({ fixtures, visitFixtures }).get('starred=true&starredView=banai')).json()
  assert.ok(daysBefore.customers.some(customer => customer.id === '1'))
  // 来店後の通常の指名変更を再現。APIが更新するのではなく、変更済みの元データを読む。
  fixtures[0].nomination_status = '本指名'
  const source = JSON.stringify({ fixtures, visitFixtures })
  const after = await (await setup({ fixtures, visitFixtures }).get(dateSearch)).json()
  assert.deepEqual(after.customers.map(customer => customer.id), before.customers.map(customer => customer.id))
  assert.equal(after.total, before.total)
  const changed = after.customers.find(customer => customer.id === '1')
  assert.equal(changed.nomination_status, '本指名')
  assert.equal(starGoalLogic.customerGoalCategory(changed), '県内顧客')
  const counts = setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, visitFixtures })
  const counted = await (await counts.get(dateCounts)).json()
  assert.equal(counted.matched.total.total, after.total)
  assert.deepEqual(counted.matched.total.categories, { ...nominationCount(5, 3, 2).categories, '県内顧客': 2, '県外顧客': 1, '県外場内': 2 })
  for (const castName of ['りな', 'あかり']) {
    const castList = await (await setup({ fixtures, visitFixtures }).get(dateSearch + '&castName=' + encodeURIComponent(castName))).json()
    assert.equal(castList.total, counted.matched.byCast[castName].total)
    assert.ok(castList.customers.every(customer => customer.cast_name === castName))
  }
  const daysAfter = await (await setup({ fixtures, visitFixtures }).get('starred=true&starredView=banai')).json()
  assert.ok(!daysAfter.customers.some(customer => customer.id === '1'))
  assert.ok(daysAfter.customers.every(customer => customer.nomination_status === '場内'))
  assert.deepEqual(counted.monthlySales, (await (await counts.get('starredView=banai')).json()).monthlySales)
  assert.equal(JSON.stringify({ fixtures, visitFixtures }), source)
})

test('来店日指定は1000実来店・1000顧客超も全件確認してから集計・並べ替え・ページング', async () => {
  const fixtures = Array.from({ length: 1105 }, (_, index) => ({ id: String(index + 1), is_starred: true, nomination_status: '場内', region: index % 2 ? '東京都' : '福岡県', cast_name: index % 2 ? 'りな' : 'あかり', metric_last_visit_date: '2026-10-09', metric_total_spent: index }))
  const visitFixtures = fixtures.map((customer, index) => ({ id: index, customer_id: customer.id, visit_date: selectedVisitDate, nomination_status_at_visit: '場内', is_planned: false }))
  visitFixtures.push({ ...visitFixtures[0], id: 1200 })
  const env = setup({ fixtures, visitFixtures }), result = await (await env.get(dateSearch + '&starredCastOrder=true&sort=totalSpent&page=23&pageSize=50')).json()
  assert.equal(result.total, 1105); assert.equal(result.customers.length, 5); assert.equal(result.pageCount, 23)
  assert.ok(result.customers.every(customer => customer.cast_name === 'あかり'))
  assert.ok(env.calls.some(call => call[0] === 'visit-date-range' && call[1] === 1000))
  assert.ok(env.calls.some(call => call[0] === 'range' && call[1] === 1000))
  const counter = setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, visitFixtures })
  assert.equal((await (await counter.get(dateCounts)).json()).matched.total.total, 1105)
  assert.ok(counter.calls.some(call => call[0] === 'visit-date-range' && call[1] === 1000))
})

test('来店日の不正日付・未来・日数との併用・通常検索/キャストでの利用を認可前に拒否', async () => {
  for (const value of ['', '1999-12-31', '2200-01-01', '2026-02-29', '2026-02-30', '2026-13-01', '2026-1-03', '2026-10-10', '2026-10-03,2026-10-04']) {
    const suffix = '&starredVisitDate=' + encodeURIComponent(value)
    const search = setup(), counts = setupCounts()
    assert.equal((await search.get('starred=true&starredView=banai' + suffix)).status, 400, value)
    assert.equal((await counts.get('starredView=banai' + suffix)).status, 400, value)
    assert.equal(search.reads(), 0); assert.equal(counts.adminReads(), 0)
  }
  for (const prefix of ['', 'starred=true', 'starred=true&starredView=all', 'starred=true&starredView=honshimei', 'starred=true&starredView=banai&starredVisitDay=3']) {
    const env = setup(); assert.equal((await env.get(prefix + '&starredVisitDate=' + selectedVisitDate)).status, 400); assert.equal(env.reads(), 0)
  }
  for (const [options, status] of [[{ role: 'cast', castName: 'りな' }, 400], [{ authenticated: false }, 401], [{ allowed: false }, 403]]) {
    const env = setup(options); assert.equal((await env.get(dateSearch)).status, status); assert.equal(env.reads(), 0)
  }
  assert.equal(starred.validStaffStarVisitDate('2024-02-29'), true)
})

test('指定日の実来店の初回・続き取得失敗は検索/人数とも500。部分人数や0件を返さない', async () => {
  const { fixtures } = realVisitDateFixtures()
  const visitFixtures = Array.from({ length: 1001 }, (_, id) => ({ id, customer_id: 1, visit_date: selectedVisitDate, nomination_status_at_visit: '場内', is_planned: false }))
  for (const options of [{ dateVisitFailure: true }, { dateVisitFailurePage: 1000 }]) {
    const search = setup({ fixtures, visitFixtures, ...options }), counts = setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, visitFixtures, ...options })
    for (const response of [await search.get(dateSearch), await counts.get(dateCounts)]) {
      assert.equal(response.status, 500)
      const result = await response.json(); assert.equal(result.total, undefined); assert.equal(result.matched, undefined)
    }
  }
})

test('実来店なしの⭐️場内は初回来店日で翌日の追いかけに入り、売上・回数・実来店日は補わない', async () => {
  const base = { cast_name: 'りな', customer_name: '初回来店のみ', is_starred: true, nomination_status: '場内', region: '福岡県', customer_rank: 'B', first_visit_date: '2026-11-10', metric_last_visit_date: null, metric_total_spent: 0, metric_visit_count: 0 }
  const fixtures = [
    { ...base, id: '1' }, { ...base, id: '2', cast_name: 'あかり', region: '東京都' },
    { ...base, id: 'hon', nomination_status: '本指名' }, { ...base, id: 'free', nomination_status: 'フリー' },
    { ...base, id: 'cut', customer_rank: '切れた' }, { ...base, id: 'unstarred', is_starred: false },
    { ...base, id: 'future', first_visit_date: '2026-11-12' }, { ...base, id: 'no-date', first_visit_date: null },
    { ...base, id: 'actual-not-due', metric_last_visit_date: '2026-11-09' },
    { ...base, id: 'actual-due', metric_last_visit_date: '2026-11-08', metric_visit_count: 1, metric_total_spent: 1000 },
  ]
  const source = JSON.stringify(fixtures), today = '2026-11-11'
  const query = 'starred=true&starredView=banai&starredDayOrder=true&sort=lastVisitNewest'
  const env = setup({ fixtures, today }), response = await env.get(query)
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.deepEqual(result.customers.map(customer => customer.id), ['1', '2', 'actual-due'])
  for (const customer of result.customers.slice(0, 2)) {
    assert.equal(customer.metrics.followUpDate, '2026-11-10'); assert.equal(customer.metrics.followUpDateSource, 'first_visit')
    assert.equal(customer.metrics.lastVisitDate, null); assert.equal(customer.metrics.daysSinceLastVisit, null)
    assert.equal(customer.metrics.visitCount, 0); assert.equal(customer.metrics.totalSpent, 0)
  }
  assert.equal(result.customers[2].metrics.followUpDate, '2026-11-08'); assert.equal(result.customers[2].metrics.followUpDateSource, 'visit')
  const counted = await (await setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, today }).get('starredView=banai')).json()
  assert.equal(counted.matched.total.total, result.total)
  assert.equal(counted.matched.byCast['りな'].total, 2); assert.equal(counted.matched.byCast['あかり'].total, 1)
  const ordinary = await (await env.get('')).json()
  assert.ok(ordinary.customers.every(customer => !Object.hasOwn(customer.metrics, 'followUpDate') && !Object.hasOwn(customer.metrics, 'followUpDateSource')))
  const own = await (await setup({ fixtures, today, role: 'cast', castName: 'りな' }).get('starred=true&starredBanaiVisitDays=true')).json()
  assert.ok(own.customers.some(customer => customer.id === '1')); assert.ok(own.customers.every(customer => customer.cast_name === 'りな'))
  assert.equal(JSON.stringify(fixtures), source)
})

test('初回来店日の指定日補完は現在場内・実来店なしだけ。予定/未来実績は無視し、本指名訂正・別日実来店を混ぜない', async () => {
  const base = { cast_name: 'りな', customer_name: '初回のみ', search_text_with_bottles: '共通', is_starred: true, nomination_status: '場内', region: '福岡県', customer_rank: 'B', first_visit_date: selectedVisitDate, metric_last_visit_date: null }
  const fixtures = Array.from({ length: 11 }, (_, i) => ({ ...base, id: String(i + 1) }))
  fixtures[1].nomination_status = '本指名'; fixtures[2].customer_rank = '切れた'; fixtures[3].is_starred = false
  fixtures[4].first_visit_date = '2026-10-02'; fixtures[5].nomination_status = 'フリー'
  fixtures[10].nomination_status = '本指名'; fixtures[10].metric_last_visit_date = selectedVisitDate
  const visitFixtures = [
    { id: 1, customer_id: '7', visit_date: selectedVisitDate, nomination_status_at_visit: '本指名', is_planned: false },
    { id: 2, customer_id: '8', visit_date: '2026-10-02', nomination_status_at_visit: '場内', is_planned: null },
    { id: 3, customer_id: '9', visit_date: selectedVisitDate, nomination_status_at_visit: '場内', is_planned: true },
    { id: 4, customer_id: '10', visit_date: '2026-10-10', nomination_status_at_visit: '場内', is_planned: false },
    { id: 5, customer_id: '11', visit_date: selectedVisitDate, nomination_status_at_visit: '場内', is_planned: false, amount_spent: 100 },
  ]
  const checkedFixtures = [{ customer_id: '1', ended_at: null, last_checked_on: '2026-10-09' }]
  const source = JSON.stringify({ fixtures, visitFixtures })
  const env = setup({ fixtures, visitFixtures, checkedFixtures })
  const result = await (await env.get(dateSearch)).json()
  assert.deepEqual(result.customers.map(customer => customer.id).sort(), ['1', '10', '11', '9'])
  const counts = setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, visitFixtures, checkedFixtures })
  const counted = await (await counts.get(dateCounts)).json()
  assert.equal(counted.matched.total.total, result.total)
  for (const [suffix, expected] of [['&starCheck=checked', 1], ['&starCheck=unchecked', 3], ['&keyword=共通', 4]]) {
    assert.equal((await (await env.get(dateSearch + suffix)).json()).total, expected)
    assert.equal((await (await counts.get(dateCounts + suffix)).json()).matched.total.total, expected)
  }
  const normalSales = (await (await counts.get()).json()).monthlySales
  assert.deepEqual(counted.monthlySales, normalSales)
  assert.equal(JSON.stringify({ fixtures, visitFixtures }), source)
})

test('初回来店補完は1000顧客超と200 ID chunkの実来店を全件確認し、部分取得失敗は500', async () => {
  const fixtures = Array.from({ length: 1105 }, (_, index) => ({ id: String(index + 1), cast_name: 'りな', is_starred: true, nomination_status: '場内', first_visit_date: selectedVisitDate, customer_rank: 'B', metric_last_visit_date: null }))
  // 同一顧客の1001件目まで確認。別日の実来店が1件でもあれば補完しない。
  const visitFixtures = Array.from({ length: 1001 }, (_, id) => ({ id, customer_id: '1', visit_date: '2026-10-02', is_planned: false }))
  visitFixtures.push({ id: 1002, customer_id: '1001', visit_date: selectedVisitDate, nomination_status_at_visit: '本指名', is_planned: false })
  const env = setup({ fixtures, visitFixtures })
  const result = await (await env.get(dateSearch + '&page=23&pageSize=50')).json()
  assert.equal(result.total, 1103); assert.equal(result.customers.length, 3)
  assert.ok(env.calls.some(call => call[0] === 'initial-visit-range' && call[1] === 1000))
  assert.ok(env.calls.some(call => call[0] === 'visit-date-range' && call[1] === 1000))
  assert.equal(env.calls.filter(call => call[0] === 'in').length, 7, '6 chunks と先頭 chunk 続きの合計7回')
  assert.ok(env.calls.filter(call => call[0] === 'in').every(call => call[2].length <= 200))
  const counts = setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, visitFixtures })
  assert.equal((await (await counts.get(dateCounts)).json()).matched.total.total, 1103)
  for (const options of [{ initialVisitFailure: true }, { initialVisitFailurePage: 1000 }, { dateVisitFailurePage: 1000 }]) {
    const search = setup({ fixtures, visitFixtures, ...options }), counter = setupCounts({ allFixtures: fixtures, matchedFixtures: fixtures, visitFixtures, ...options })
    for (const response of [await search.get(dateSearch), await counter.get(dateCounts)]) {
      assert.equal(response.status, 500)
      const json = await response.json(); assert.equal(json.total, undefined); assert.equal(json.matched, undefined)
    }
  }
})

function setupCounts({ role = 'admin', owner = false, allowed = true, authenticated = true, failure = false, matchedFailure = false, matchedFixtures = [], checkedFixtures = [], allFixtures, visitFixtures = [], visitFailure = false, visitFailurePage = null, profileFixtures, profileFailure = false, extensionFixtures = [], extensionFailure = false, extensionFailurePage = null, dateVisitFailure = false, dateVisitFailurePage = null, initialVisitFailure = false, initialVisitFailurePage = null, today = '2026-10-09' } = {}) {
  let reads = 0
  let adminReads = 0
  const calls = []
  const visitCalls = [], profileCalls = [], extensionCalls = []
  const fixtures = allFixtures ?? Array.from({ length: 1025 }, (_, index) => ({ id: index + 1, is_starred: true, cast_name: index % 2 ? 'りな' : 'あかり', nomination_status: index % 2 ? '本指名' : '場内', region: index % 4 < 2 ? '福岡県' : '東京都', customer_rank: index === 1 ? 'C' : 'B' }))
  const profiles = profileFixtures ?? [...new Set(fixtures.map(row => row.cast_name).filter(name => name != null))].map((cast_name, index) => ({ id: `cast-${index}`, cast_name, role: 'cast' }))
  const customerMap = new Map(fixtures.filter(row => row.customerVisible !== false).map(row => [String(row.id), row]))
  const route = loadFile('app/api/customers/star-counts/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => new Response(JSON.stringify(body), options) } },
    '@/lib/auth': { requireUser: async () => { if (!authenticated) throw new Error('UNAUTHENTICATED'); return { role, is_owner: owner } }, checkPermission: async () => allowed },
    '@/lib/starredCustomers': starred, '@/lib/starLog': starLogLogic, '@/lib/starCustomerGoals': starGoalLogic,
    '@/lib/supabaseHelpers': pagination, '@/lib/staffStarVisitDate': visitDateLogic,
    '@/lib/followUpWorkflow': { getJstDateString: () => today },
    '@/lib/supabase/admin': { createAdminClient: () => { adminReads++; return { from: table => {
      assert.ok(['customer_search_metrics_with_bottles', 'customer_star_cycles', 'customer_visits', 'customers'].includes(table))
      return {
        filters: [],
        select(columns) { assert.equal(columns, table === 'customers' ? 'id' : table !== 'customer_search_metrics_with_bottles' ? 'customer_id' : 'id,cast_name,nomination_status,region,customer_rank'); return this },
        eq(key, value) { this.filters.push(row => row[key] === value); return this },
        is(key, value) { this.filters.push(row => (row[key] ?? null) === value); return this },
        in(key, values) { calls.push(['in', key, values]); const ids = new Set(values.map(String)); this.filters.push(row => ids.has(String(row[key]))); return this },
        lte(key, value) { calls.push(['lte', key, value]); this.filters.push(row => row[key] <= value); return this },
        or(expression) { this.filters.push(row => matchesStarExpression(row, expression)); return this },
        ilike(key, value) { calls.push(['ilike', key, value]); this.filters.push(row => String(row[key] ?? '').includes(value.slice(1, -1))); return this },
        order() { return this },
        range(from, to) { calls.push([table === 'customer_visits' ? 'visit-date-range' : table === 'customers' ? 'initial-visit-range' : 'matched', from, to]); return Promise.resolve({ data: (table === 'customer_star_cycles' ? checkedFixtures : table === 'customer_visits' ? visitFixtures : table === 'customers' ? fixtures : matchedFixtures).filter(row => this.filters.every(filter => filter(row))).slice(from, to + 1), error: (table === 'customer_visits' ? dateVisitFailure || from === dateVisitFailurePage : table === 'customers' ? initialVisitFailure || from === initialVisitFailurePage : matchedFailure) ? { message: 'fixture matched failure' } : null }) },
      }
    } } } },
    '@/lib/supabase/server': { createClient: async () => {
      reads++
      return { from: table => {
        assert.ok(['customers', 'customer_visits', 'profiles', 'cast_extension_sales'].includes(table))
        const record = table === 'customers' ? calls : table === 'customer_visits' ? visitCalls : table === 'profiles' ? profileCalls : extensionCalls
        return {
          filters: [],
          select(columns) { assert.equal(columns, { customers: 'id,cast_name,nomination_status,region,customer_rank', customer_visits: 'customer_id,visit_date,amount_spent,is_planned,customer:customers!inner(cast_name)', profiles: 'id,cast_name', cast_extension_sales: 'cast_id,amount_spent' }[table]); return this },
          eq(key, value) { assert.equal(key, table === 'profiles' ? 'role' : 'is_starred'); assert.equal(value, table === 'profiles' ? 'cast' : true); this.filters.push(row => (row[key] ?? true) === value); return this },
          in(key, values) { record.push(['in', key, values]); assert.equal(key, 'cast_id'); assert.ok(values.length <= 200); const ids = new Set(values.map(String)); this.filters.push(row => ids.has(String(row[key]))); return this },
          gte(key, value) { record.push(['gte', key, value]); this.filters.push(row => row[key] >= value); return this },
          lt(key, value) { record.push(['lt', key, value]); this.filters.push(row => row[key] < value); return this },
          lte(key, value) { record.push(['lte', key, value]); this.filters.push(row => row[key] <= value); return this },
          or(expression) { record.push(['or', expression]); assert.equal(expression, 'is_planned.is.null,is_planned.eq.false'); this.filters.push(row => row.is_planned !== true); return this },
          order(key, options) { assert.equal(key, 'id'); assert.equal(options.ascending, true); return this },
          range(from, to) {
            record.push([from, to])
            const data = table === 'customers' ? fixtures.filter(row => row.customerVisible !== false) : table === 'profiles' ? profiles : table === 'cast_extension_sales' ? extensionFixtures : visitFixtures.filter(row => customerMap.has(String(row.customer_id))).map(row => ({ ...row, customer: row.customer === undefined ? { cast_name: customerMap.get(String(row.customer_id)).cast_name } : row.customer }))
            const failed = table === 'customers' ? failure : table === 'profiles' ? profileFailure : table === 'cast_extension_sales' ? extensionFailure || from === extensionFailurePage : visitFailure || from === visitFailurePage
            return Promise.resolve({ data: data.filter(row => this.filters.every(filter => filter(row))).slice(from, to + 1), error: failed ? { message: 'test DB failure' } : null })
          },
        }
      } }
    } },
  })
  return { get: (params = '') => route.GET(new Request('https://example.test/api/customers/star-counts?' + params)), reads: () => reads, adminReads: () => adminReads, calls, visitCalls, profileCalls, extensionCalls }
}
test('名簿人数APIは1000件超も全件集計・本と場の人数を区別', async () => {
  const env = setupCounts()
  const response = await env.get()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
  const json = await response.json()
  assert.deepEqual(json.total, nominationCount(1025, 512, 513, { '県内顧客': 256, '県外顧客': 256, '県内場内': 257, '県外場内': 256 }))
  assert.deepEqual(json.byCast['りな'], nominationCount(512, 512, 0, { '県内顧客': 256, '県外顧客': 256 }))
  assert.deepEqual(env.calls, [[0, 999], [1000, 1999]])
  assert.deepEqual(json.monthlySales, { month: '2026-10', total: 0, byCast: { 'あかり': 0, 'りな': 0 } })
})
test('名簿の当月売上は⭐️以外の全顧客を含め、予定/未来/前後月/閲覧不可を除外', async () => {
  const allFixtures = [
    { id: 1, cast_name: 'りな', is_starred: true }, { id: 2, cast_name: 'りな', is_starred: true },
    { id: 3, cast_name: 'あかり', is_starred: true }, { id: 4, cast_name: '__proto__', is_starred: true },
    { id: 5, cast_name: null, is_starred: true }, { id: 6, cast_name: 'あかり', is_starred: false },
    { id: 7, cast_name: '閲覧不可', is_starred: false, customerVisible: false },
  ]
  const visitFixtures = [
    [1, '2026-10-01', '10000', false], [1, '2026-10-09', 5000, null], [2, '2026-10-08', null, false],
    [3, '2026-10-02', 6000, false], [4, '2026-10-03', 3000, false], [5, '2026-10-03', 2000, false],
    [1, '2026-09-30', 900000, false], [1, '2026-11-01', 900000, false], [1, '2026-10-10', 900000, false],
    [1, '2026-10-08', 900000, true], [6, '2026-10-03', 900000, false], [999, '2026-10-03', 900000, false], [7, '2026-10-03', 900000, false],
  ].map(([customer_id, visit_date, amount_spent, is_planned], id) => ({ id, customer_id, visit_date, amount_spent, is_planned }))
  const env = setupCounts({ allFixtures, visitFixtures })
  const response = await env.get('starredView=all&keyword=見つからない')
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.deepEqual(json.monthlySales, { month: '2026-10', total: 926000, byCast: { 'りな': 15000, 'あかり': 906000, ['__proto__']: 3000, '': 2000 } })
  assert.equal(json.total.total, 5); assert.equal(json.matched.total.total, 0)
  assert.doesNotMatch(JSON.stringify(json), /customer_id|amount_spent|visit_date|customer_name/)
  assert.ok(!env.visitCalls.some(call => call[0] === 'in'), '月内来店を担当と結合し、全顧客IDのIN句を作らない')
  for (const params of ['starredView=banai&starredVisitDay=6&starCheck=checked', 'starredView=honshimei&starCheck=unchecked']) {
    const filtered = await (await env.get(params)).json()
    assert.deepEqual(filtered.monthlySales, json.monthlySales)
    assert.equal(filtered.matched.total.total, 0)
  }
})
test('名簿の当月売上は1000来店超も全件集計し、担当ごとのN+1にしない', async () => {
  const allFixtures = Array.from({ length: 201 }, (_, i) => ({ id: i + 1, cast_name: '担当' + (i % 50), is_starred: true }))
  const visitFixtures = Array.from({ length: 1001 }, (_, id) => ({ id, customer_id: 1, visit_date: '2026-10-01', amount_spent: 100, is_planned: false }))
  visitFixtures.push({ id: 1001, customer_id: 201, visit_date: '2026-10-09', amount_spent: 999, is_planned: null })
  const env = setupCounts({ allFixtures, visitFixtures })
  const json = await (await env.get()).json()
  assert.equal(json.monthlySales.total, 101099)
  assert.equal(json.monthlySales.byCast['担当0'], 101099)
  assert.equal(json.monthlySales.byCast['担当1'], 0)
  assert.deepEqual(env.visitCalls.filter(call => call[0] === 'in'), [])
  assert.deepEqual(env.visitCalls.filter(call => typeof call[0] === 'number'), [[0, 999], [1000, 1999]])
})
test('名簿の当月売上はJSTの月初/年越しで対象月を更新。全データが空なら0', async () => {
  const allFixtures = [{ id: 1, cast_name: 'りな', is_starred: true }]
  const visitFixtures = [
    { customer_id: 1, visit_date: '2026-12-31', amount_spent: 10, is_planned: false },
    { customer_id: 1, visit_date: '2027-01-01', amount_spent: 20, is_planned: false },
    { customer_id: 1, visit_date: '2027-01-02', amount_spent: 30, is_planned: false },
  ]
  const env = setupCounts({ allFixtures, visitFixtures, today: '2027-01-01' })
  assert.deepEqual((await (await env.get()).json()).monthlySales, { month: '2027-01', total: 20, byCast: { 'りな': 20 } })
  assert.ok(env.visitCalls.some(call => call.join('|') === 'lt|visit_date|2027-02-01'))
  const empty = setupCounts({ allFixtures: [] })
  assert.deepEqual((await (await empty.get()).json()).monthlySales, { month: '2026-10', total: 0, byCast: {} })
  assert.deepEqual(empty.visitCalls.filter(call => typeof call[0] === 'number'), [[0, 999]])
})
test('名簿の当月売上取得失敗・不正金額は0で成功扱いにせず500。認可前の来店取得はない', async () => {
  const manyVisits = Array.from({ length: 1001 }, (_, id) => ({ id, customer_id: 1, visit_date: '2026-10-09', amount_spent: 100, is_planned: false }))
  for (const opts of [{ visitFailure: true }, { visitFailurePage: 1000, visitFixtures: manyVisits }, { visitFixtures: [{ customer_id: 1, visit_date: '2026-10-09', amount_spent: '不正', is_planned: false }] }]) {
    const env = setupCounts({ allFixtures: [{ id: 1, cast_name: 'りな', is_starred: true }], ...opts })
    const response = await env.get()
    assert.equal(response.status, 500)
    const json = await response.json()
    assert.equal(json.monthlySales, undefined); assert.equal(json.total, undefined)
    assert.match(json.error, /当月売上.*取得できませんでした/)
  }
  for (const options of [{ authenticated: false }, { allowed: false }, { role: 'cast' }]) {
    const env = setupCounts(options)
    await env.get()
    assert.equal(env.visitCalls.length, 0)
  }
})
test('⭐️0名でも非⭐️顧客の売上を表示し、⭐️解除は月間合計を変えない', async () => {
  const customer = { id: 1, cast_name: 'りな', is_starred: false }
  const visitFixtures = [{ customer_id: 1, visit_date: '2026-10-08', amount_spent: 25000, is_planned: false }]
  const unstarred = await (await setupCounts({ allFixtures: [customer], visitFixtures }).get()).json()
  assert.equal(unstarred.total.total, 0)
  assert.deepEqual(unstarred.monthlySales, { month: '2026-10', total: 25000, byCast: { 'りな': 25000 } })
  const starred = await (await setupCounts({ allFixtures: [{ ...customer, is_starred: true }], visitFixtures }).get()).json()
  assert.equal(starred.total.total, 1)
  assert.deepEqual(starred.monthlySales, unstarred.monthlySales)
})
test('来店担当の結合は一意な担当だけを集計し、欠落/複数/不正な担当情報で部分合計を返さない', async () => {
  const allFixtures = [{ id: 1, cast_name: 'りな', is_starred: false }]
  const visit = { customer_id: 1, visit_date: '2026-10-08', amount_spent: 100, is_planned: false }
  const valid = await (await setupCounts({ allFixtures, visitFixtures: [{ ...visit, customer: [{ cast_name: 'りな' }] }] }).get()).json()
  assert.equal(valid.monthlySales.byCast['りな'], 100)
  for (const customer of [null, [], [{ cast_name: 'りな' }, { cast_name: '別担当' }], {}]) {
    const response = await setupCounts({ allFixtures, visitFixtures: [{ ...visit, customer }] }).get()
    assert.equal(response.status, 500); assert.equal((await response.json()).monthlySales, undefined)
  }
})
test('月間売上は非⭐️実来店＋場内延長。顧客0名の延長のみキャストも含み、未来/月外/別キャストを除外', async () => {
  const profileFixtures = [{ id: 'cast-1', cast_name: 'りな', role: 'cast' }, { id: 'cast-2', cast_name: 'ゆい', role: 'cast' }, { id: 'staff', cast_name: 'スタッフ', role: 'admin' }]
  const allFixtures = [{ id: 1, cast_name: 'りな', is_starred: false }]
  const visitFixtures = [{ customer_id: 1, visit_date: '2026-10-08', amount_spent: 25000, is_planned: false }]
  const extensionFixtures = [
    ['cast-1', '2026-10-01', '3000'], ['cast-2', '2026-10-09', 5000], ['cast-2', '2026-10-09', null],
    ['cast-1', '2026-09-30', 900000], ['cast-1', '2026-11-01', 900000], ['cast-1', '2026-10-10', 900000],
    ['staff', '2026-10-08', 900000], ['invisible-cast', '2026-10-08', 900000],
  ].map(([cast_id, sale_date, amount_spent], id) => ({ id, cast_id, sale_date, amount_spent }))
  const env = setupCounts({ allFixtures, visitFixtures, profileFixtures, extensionFixtures })
  const result = await (await env.get('starredView=banai&keyword=対象外&starCheck=checked')).json()
  assert.equal(result.total.total, 0); assert.equal(result.matched.total.total, 0)
  assert.deepEqual(result.monthlySales, { month: '2026-10', total: 33000, byCast: { 'りな': 28000, 'ゆい': 5000 } })
  assert.doesNotMatch(JSON.stringify(result), /customer_id|cast_id|amount_spent|sale_date|meeting_amount/)
  assert.deepEqual(env.extensionCalls.find(call => call[0] === 'in'), ['in', 'cast_id', ['cast-1', 'cast-2']])
  const onlyExtensions = await (await setupCounts({ allFixtures: [], profileFixtures, extensionFixtures }).get()).json()
  assert.deepEqual(onlyExtensions.monthlySales, { month: '2026-10', total: 8000, byCast: { 'りな': 3000, 'ゆい': 5000 } })
})
test('場内延長は200キャストずつ・1000明細超も全件集計する', async () => {
  const profileFixtures = Array.from({ length: 201 }, (_, index) => ({ id: `cast-${index}`, cast_name: `担当${index}`, role: 'cast' }))
  const extensionFixtures = Array.from({ length: 1001 }, (_, id) => ({ id, cast_id: 'cast-0', sale_date: '2026-10-01', amount_spent: 100 }))
  extensionFixtures.push({ id: 1001, cast_id: 'cast-200', sale_date: '2026-10-09', amount_spent: 999 })
  const env = setupCounts({ allFixtures: [], profileFixtures, extensionFixtures })
  const result = await (await env.get()).json()
  assert.deepEqual(result.monthlySales, { month: '2026-10', total: 101099, byCast: { '担当0': 100100, '担当200': 999 } })
  assert.deepEqual(env.extensionCalls.filter(call => call[0] === 'in').map(call => call[2].length), [200, 200, 1])
  assert.deepEqual(env.extensionCalls.filter(call => typeof call[0] === 'number'), [[0, 999], [1000, 1999], [0, 999]])
})
test('場内延長の名簿/明細取得失敗・途中ページ失敗・不正金額は部分合計や0で成功させない', async () => {
  const profileFixtures = [{ id: 'cast-1', cast_name: 'りな', role: 'cast' }]
  const extensionFixtures = Array.from({ length: 1001 }, (_, id) => ({ id, cast_id: 'cast-1', sale_date: '2026-10-08', amount_spent: 100 }))
  for (const options of [{ profileFailure: true }, { extensionFailure: true }, { extensionFailurePage: 1000 }, { extensionFixtures: [{ cast_id: 'cast-1', sale_date: '2026-10-08', amount_spent: '不正' }] }]) {
    const response = await setupCounts({ allFixtures: [], profileFixtures, extensionFixtures, ...options }).get()
    assert.equal(response.status, 500)
    const result = await response.json(); assert.equal(result.monthlySales, undefined); assert.equal(result.total, undefined)
  }
  for (const options of [{ authenticated: false }, { allowed: false }, { role: 'cast' }]) {
    const env = setupCounts({ profileFixtures, extensionFixtures, ...options })
    await env.get(); assert.equal(env.profileCalls.length, 0); assert.equal(env.extensionCalls.length, 0)
  }
})
test('分類人数は6分類を独立集計し、空の人数オブジェクトを共有しない', () => {
  const first = starred.emptyStarNominationCount(), second = starred.emptyStarNominationCount()
  assert.deepEqual(first, nominationCount(0, 0, 0))
  assert.deepEqual(Object.keys(first.categories), ['県内顧客', '県外顧客', '県内場内', '県外場内', 'その他・地域未設定', '切れたお客様'])
  first.categories['県内顧客'] = 7
  assert.equal(second.categories['県内顧客'], 0)
})
test('人数APIと対象人数はC本指名・地域なし場内を含め、切れた/その他を4分類に混ぜない', async () => {
  const allFixtures = [
    ['りな', '本指名', '福岡県', 'A'], ['りな', '本指名', '東京都', 'C'],
    ['りな', '場内', '福岡県', 'B'], ['りな', '場内', null, 'C'],
    ['りな', '本指名', null, 'B'], ['りな', '場内', '福岡県', '切れた'],
    [null, 'フリー', null, null], ['__proto__', '本指名', '福岡県', 'C'],
  ].map(([cast_name, nomination_status, region, customer_rank], index) => ({ id: String(index + 1), cast_name, nomination_status, region, customer_rank, is_starred: true, metric_last_visit_date: '2026-10-03' }))
  const env = setupCounts({ allFixtures, matchedFixtures: allFixtures })
  const all = await (await env.get('starredView=all')).json()
  assert.deepEqual(all.total, nominationCount(8, 4, 3, { '県内顧客': 2, '県外顧客': 1, '県内場内': 1, '県外場内': 1, 'その他・地域未設定': 2, '切れたお客様': 1 }))
  assert.deepEqual(all.matched.total, all.total)
  assert.deepEqual(all.byCast['りな'], nominationCount(6, 3, 3, { '県内顧客': 1, '県外顧客': 1, '県内場内': 1, '県外場内': 1, 'その他・地域未設定': 1, '切れたお客様': 1 }))
  assert.deepEqual(all.byCast['__proto__'], nominationCount(1, 1, 0, { '県内顧客': 1 }))
  const hon = await (await env.get('starredView=honshimei')).json()
  assert.deepEqual(hon.matched.total, nominationCount(4, 4, 0, { '県内顧客': 2, '県外顧客': 1, 'その他・地域未設定': 1 }))
  const banai = await (await env.get('starredView=banai')).json()
  assert.deepEqual(banai.matched.total, nominationCount(3, 0, 3, { '県内場内': 1, '県外場内': 1, '切れたお客様': 1 }))
  const empty = await (await setupCounts({ allFixtures: [], matchedFixtures: [] }).get('starredView=all')).json()
  assert.deepEqual(empty.total, nominationCount(0, 0, 0)); assert.deepEqual(empty.matched.total, empty.total)
})
test('名簿人数APIは未認証/閲覧権限なし/キャストをDB取得前に拒否、ownerは許可', async () => {
  for (const [options, status] of [[{ authenticated: false }, 401], [{ allowed: false }, 403], [{ role: 'cast' }, 403]]) {
    const env = setupCounts(options)
    assert.equal((await env.get()).status, status)
    assert.equal(env.reads(), 0)
  }
  assert.equal((await setupCounts({ owner: true, allowed: false }).get()).status, 200)
})
test('人数取得失敗は0人で成功扱いにせず500を返す', async () => {
  const response = await setupCounts({ failure: true }).get()
  assert.equal(response.status, 500)
  const json = await response.json()
  assert.equal(json.total, undefined)
  assert.match(json.error, /取得できませんでした/)
})
test('確認状況の対象人数も全件で集計し、終了した期間の確認を混ぜない', async () => {
  const matchedFixtures = Array.from({ length: 1105 }, (_, i) => ({ id: String(i + 1), is_starred: true, cast_name: i % 2 ? 'りな' : 'なみ', nomination_status: '場内' }))
  const checkedFixtures = matchedFixtures.filter((_, i) => i % 2 === 0).map(c => ({ id: c.id, customer_id: c.id, ended_at: null, last_checked_on: '2026-10-09' }))
  checkedFixtures.push({ id: 'ended', customer_id: '2', ended_at: '2026-10-09', last_checked_on: '2026-10-09' })
  for (const [filter, expected] of [['checked', 553], ['unchecked', 552]]) {
    const env = setupCounts({ matchedFixtures, checkedFixtures })
    const response = await env.get(`starredView=all&starCheck=${filter}`)
    assert.equal(response.status, 200)
    const json = await response.json()
    assert.equal(json.matched.total.total, expected); assert.equal(json.total.total, 1025)
  }
})
test('対象人数は1000件超も表示条件/検索で集計。⭐️全員分とは分離して返す', async () => {
  const matchedFixtures = Array.from({ length: 1105 }, (_, i) => ({ id: String(i), cast_name: i % 2 ? 'りな' : 'あかり', nomination_status: '場内', is_starred: true, metric_last_visit_date: '2026-10-03', search_text_with_bottles: 'テストボトル' }))
  matchedFixtures.push({ id: 'other-day', cast_name: 'りな', nomination_status: '場内', is_starred: true, metric_last_visit_date: '2026-10-07', search_text_with_bottles: 'テストボトル' })
  matchedFixtures.push({ id: 'hon', cast_name: 'りな', nomination_status: '本指名', is_starred: true, metric_last_visit_date: null, search_text_with_bottles: 'テストボトル' })
  const env = setupCounts({ matchedFixtures })
  const result = await (await env.get('starredView=banai&starredVisitDay=6&keyword=ボトル')).json()
  assert.equal(result.total.total, 1025)
  assert.equal(result.matched.total.total, 1105)
  assert.equal(result.matched.byCast['りな'].total, 552)
  assert.equal(result.matched.byCast['あかり'].total, 553)
  assert.ok(env.calls.some(call => call[0] === 'matched' && call[1] === 1000))
  const none = await (await env.get('starredView=banai&starredVisitDay=1')).json()
  assert.equal(none.matched.total.total, 0)
  assert.equal((await (await env.get('starredView=honshimei')).json()).matched.total.total, 1)
  assert.equal((await (await env.get('starredView=all')).json()).matched.total.total, 1107)
  assert.equal((await (await env.get('starredView=all&keyword=見つからない')).json()).matched.total.total, 0)
})
test('対象人数の認可/入力エラーはservice client作成前に拒否、取得失敗は500', async () => {
  for (const [options, status] of [[{ authenticated: false }, 401], [{ allowed: false }, 403], [{ role: 'cast' }, 403]]) {
    const env = setupCounts(options)
    assert.equal((await env.get('starredView=banai')).status, status)
    assert.equal(env.adminReads(), 0)
  }
  for (const params of ['starredView=no', 'starredView=banai&starredVisitDay=2', 'starredView=all&starredVisitDay=3', 'starredView=banai&keyword=' + 'a'.repeat(101)]) {
    const env = setupCounts()
    assert.equal((await env.get(params)).status, 400)
    assert.equal(env.adminReads(), 0)
  }
  assert.equal((await setupCounts({ matchedFailure: true }).get('starredView=banai')).status, 500)
})

// レイアウト確認用の固定データ。実アカウントや認証を模倣・改変せず、SSRだけ行う。
const cssModule = prefix => ({ __esModule: true, default: new Proxy({}, { get: (_, key) => prefix + '_' + String(key) }) })
const colors = loadFile('lib/colors.ts', {})
const category = loadFile('lib/customerCategory.ts', {})
const starPrintLogic = loadFile('lib/starredCustomersPrint.ts', { '@/lib/customerCategory': category, '@/lib/starredCustomers': starred })
const starPrint = loadFile('components/StarredCustomersPrint.tsx', { react: React, 'react-dom': { createPortal: element => element }, 'react/jsx-runtime': jsxRuntime, '@/lib/customerListScroll': loadFile('lib/customerListScroll.ts', {}), './StarredCustomersPrint.module.css': cssModule('print') })
const indicators = loadFile('components/CustomerCardIndicators.tsx', { 'react/jsx-runtime': jsxRuntime, './CustomerCardIndicators.module.css': cssModule('indicators') })
const gestureLogic = loadFile('lib/customerCardGesture.ts', {})
const gestureHook = loadFile('hooks/useCustomerCardGesture.ts', { react: React, '@/lib/customerCardGesture': gestureLogic })
const shell = loadFile('components/CustomerActionCardShell.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, '@/components/CustomerCardIndicators': indicators, '@/hooks/useCustomerCardGesture': gestureHook, './CustomerActionCardShell.module.css': cssModule('shell') }).default
const compactField = loadFile('components/CompactListField.tsx', { 'react/jsx-runtime': jsxRuntime, './CompactListField.module.css': cssModule('field') }).default
const patternSummary = loadFile('components/CustomerVisitPatternSummary.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, '@/lib/customerVisitPattern': patterns, './CustomerVisitPatternSummary.module.css': cssModule('pattern') }).default
const previewModule = loadFile('components/CustomerCardPreview.tsx', { react: React, 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, '@/lib/customerListScroll': loadFile('lib/customerListScroll.ts', {}), './CustomerCardPreview.module.css': cssModule('preview') })
const castOptionsHelper = loadFile('lib/customerCastOptions.ts', {})
const starCategoryCounts = loadFile('components/StarCategoryCounts.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, './StarCategoryCounts.module.css': cssModule('starcounts') })
const starCastMonthlySales = loadFile('components/StarCastMonthlySales.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, './StaffStarsPage.module.css': cssModule('staff') })
const staffMenu = loadFile('components/StaffStarsMenu.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/customerCastOptions': castOptionsHelper, '@/lib/starredCustomers': starred, '@/components/StarCategoryCounts': starCategoryCounts, '@/components/StarCastMonthlySales': starCastMonthlySales, './StaffStarsPage.module.css': cssModule('staff') })
const castStarSwitch = loadFile('components/CastStarViewSwitch.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors })
const starSummary = loadFile('components/StarLogSummary.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, './StarLog.module.css': cssModule('log') })
const emptyStarLogs = () => ({ summaries: new Map(), ready: false, error: '', filter: 'all', open() {}, busy: false, Toolbar: null, Overlays: null, HistoryButton: null })
const activityFields = loadFile('components/CustomerActivityFields.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, './CustomerActivityFields.module.css': cssModule('activity') })
const compactMocks = { './CustomerActivityFields': activityFields, react: React, 'react/jsx-runtime': jsxRuntime, './CustomerActionCardShell': { __esModule: true, default: shell }, './CustomerCardIndicators': indicators, './CustomerCardPreview': previewModule, './CustomerVisitPatternSummary': { __esModule: true, default: patternSummary }, './StarLogSummary': starSummary, '@/lib/colors': colors, './CompactCustomerCard.module.css': cssModule('compact') }
const compactModule = loadFile('components/CompactCustomerCard.tsx', compactMocks)
const fixtureCasts = [
  { id: 'cast1', cast_name: 'りな', display_name: 'りな', cast_tier: 'AC', is_active: true },
  { id: 'cast2', cast_name: 'あかり', display_name: 'あかり', cast_tier: 'AC', is_active: true },
  { id: 'cast3', cast_name: '退店キャスト', display_name: '退店キャスト', cast_tier: 'AC', is_active: false },
  { id: 'cast4', cast_name: 'ゆい', display_name: 'ゆい', cast_tier: 'BA', is_active: true },
]
const fixtureCustomers = [
  { id: '1', customer_name: 'サンプルのお客様', nickname: 'サンプルさん', cast_name: 'りな', customer_rank: 'A', nomination_status: '本指名', region: '福岡県', age_group: '30代', is_starred: true, no_reply: true },
  { id: '2', customer_name: 'とても長いお名前のお客様の表示テスト', nickname: '長いニックネーム', cast_name: 'あかり', customer_rank: 'B', nomination_status: '本指名', region: '東京都', age_group: '40代', is_starred: true },
  { id: '3', customer_name: '場内のお客様', cast_name: 'あかり', nomination_status: '場内', region: '福岡県', is_starred: true },
].map(c => ({ ...c, metrics: { totalSpent: 1234567, visitCount: 13, avgPerVisit: 94967, lastVisitDate: c.nomination_status === '場内' ? '2026-10-03' : '2026-10-01', daysSinceLastVisit: c.nomination_status === '場内' ? 6 : 8, visitPattern: { sampleVisitCount: 10, weekdayCodes: [5, 6], weekdayStats: { 5: { count: 7, lastVisitDate: '2026-10-01' } }, earlyHour: 20, earlyHourCount: 2, usualHour: 22, usualHourCount: 6 } } }))

function loadGoalsFixture(customers, canManage, capturePrint, stateOverrides = {}) {
  const goalsLogic = loadFile('lib/starCustomerGoals.ts', {})
  const reportLayout = loadFile('lib/customerGoalReportLayout.ts', { '@/lib/colors': colors, '@/lib/starCustomerGoals': goalsLogic })
  const pdfLogic = loadFile('lib/customerGoalsPdf.ts', { '@/lib/colors': colors, '@/lib/starCustomerGoals': goalsLogic, '@/lib/starredCustomers': starred, '@/lib/customerGoalReportLayout': reportLayout })
  const row = loadFile('components/CustomerGoalLedgerRow.tsx', {
    'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, '@/hooks/useCustomerCardGesture': gestureHook,
    '@/lib/starCustomerGoals': goalsLogic, '@/lib/customerGoalsPdf': pdfLogic, '@/lib/starredCustomers': starred,
    './CustomerGoalLedgerRow.module.css': cssModule('ledger'),
  })
  const noop = () => {}
  const source = fs.readFileSync(path.join(root, 'components/StarCustomerGoals.tsx'), 'utf8')
  const ast = ts.createSourceFile('StarCustomerGoals.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const component = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'StarCustomerGoals')
  const stateNames = component.body.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
    .filter(node => node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(ast) === 'useState')
    .map(node => node.name.elements[0].name?.text ?? 'unused')
  let stateIndex = 0
  const item = (customer, month) => {
    const castId = fixtureCasts.find(cast => cast.cast_name === customer.cast_name)?.id || (customer.cast_name ? 'fixture-cast' : null)
    return { customerId: String(customer.id), castId, castName: customer.cast_name || null, status: castId ? 'ready' : 'unassigned',
      goal: castId ? { cast_id: castId, customer_id: customer.id, month: month + '-01', target_sales: 300000, target_visits: 3, note: '月後半のお食事をご相談する', revision: 1, updated_at: '2026-10-01T00:00:00Z' } : null,
      actual: castId ? { sales: 120000, visits: 1 } : null }
  }
  return loadFile('components/StarCustomerGoals.tsx', {
    react: { ...React, useState: initial => { const name = stateNames[stateIndex++]; return React.useState(Object.hasOwn(stateOverrides, name) ? stateOverrides[name] : initial) } },
    'react/jsx-runtime': jsxRuntime, 'next/dynamic': { __esModule: true, default: () => () => null },
    '@/types': {}, '@/lib/colors': colors, '@/lib/starCustomerGoals': goalsLogic, '@/lib/customerGoalsPdf': pdfLogic,
    '@/hooks/useCustomerGoals': { useCustomerGoalMembership: () => false, useCustomerGoals: (castId, month) => ({ data: { castId, month, goals: customers.map(c => item(c, month).goal).filter(Boolean), actuals: Object.fromEntries(customers.map(c => [String(c.id), { sales: 120000, visits: 1 }])), customerIds: customers.map(c => String(c.id)), canEdit: canManage }, ready: true, error: '', saving: false, reload: noop, save: noop }) },
    '@/hooks/useCustomerGoalManagement': { useCustomerGoalManagement: () => ({ plans: [], saving: false }) },
    '@/hooks/useStaffCustomerGoals': { useStaffGoalMembership: () => false, useStaffCustomerGoals: (ids, month) => ({ data: { month, customerIds: ids, canEdit: canManage, items: Object.fromEntries(customers.filter(c => ids.includes(String(c.id))).map(c => [String(c.id), item(c, month)])) }, ready: true, error: '', saving: false, reload: noop, save: noop }) },
    '@/lib/starLog': starLogLogic, '@/lib/starredCustomers': starred, '@/lib/starFollowUpDate': starFollowUpLogic, '@/lib/customerVisitPattern': patterns,
    './CustomerVisitPatternSummary': { __esModule: true, default: patternSummary }, './CustomerCardPreview': previewModule,
    './CustomerGoalsOverlay': { __esModule: true, default: () => null }, './CompactListField': { __esModule: true, default: compactField },
    './CustomerGoalsExport': { __esModule: true, default: props => { capturePrint?.(props); return jsxRuntime.jsxs('div', { className: 'export_exportButtons', children: [jsxRuntime.jsx('button', { disabled: props.disabled, children: '印刷' }), jsxRuntime.jsx('button', { disabled: props.disabled, children: 'PDF保存' })] }) } },
    './StarCustomerGoals.module.css': cssModule('goals'), './CustomerGoalLedgerRow': row,
    './CustomerGoalHistory': { __esModule: true, default: () => null },
    './CustomerGoalManagement': { __esModule: true, default: () => null },
    './CustomerGoalManagementExport': { __esModule: true, default: () => null },
    './CustomerMeetingHistory': { __esModule: true, default: () => null },
  })
}

function goalCategorySection(html, label) {
  const start = html.indexOf(`data-goal-category="${label}"`)
  if (start < 0) return ''
  const next = html.indexOf('data-goal-category=', start + 1)
  return html.slice(start, next < 0 ? undefined : next)
}

function goalCategoryDetails(html) {
  return [...html.matchAll(/<details\b[^>]*data-goal-category="([^"]+)"[^>]*>/g)].map(match => ({
    label: match[1], open: /\sopen(?:\s|=|>)/.test(match[0]),
  }))
}

function starRosterBreakdowns(html, scope) {
  const start = html.indexOf(`data-star-list="${scope}"`)
  if (start < 0) return []
  const end = html.indexOf(scope === 'menu' ? '</main>' : '</aside>', start)
  const fragment = html.slice(start, end < 0 ? undefined : end)
  return [...fragment.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].flatMap(match => {
    const cast = match[1].match(/data-star-cast="([^"]+)"/)?.[1]
    if (!cast) return []
    const fields = [...match[2].matchAll(/<span\b([^>]*data-star-category="([^"]+)"[^>]*)>/g)]
    return [{ cast, categories: Object.fromEntries(fields.map(field => [field[2], field[1].match(/data-count="([^"]+)"/)?.[1] === 'unknown' ? 'unknown' : Number(field[1].match(/data-count="([^"]+)"/)?.[1])])), primary: fields.filter(field => field[1].includes('data-star-primary="true"')).map(field => field[2]), disabled: /\bdisabled(?:=|\s|$)/.test(match[1]) }]
  })
}

// 実CastWorkspaceを架空の取得済みstateでSSRし、スタッフ埋込/本人の同一JSXを比較する。
function renderActualCastStars({ pc = true, embedded = true, starView = 'today', canManage = true, starsOnly = true, stateOverrides = {}, logState = emptyStarLogs(), customerFixtures, capturePrint, goalStateOverrides } = {}) {
  const source = fs.readFileSync(path.join(root, 'components/CastWorkspace.tsx'), 'utf8')
  const ast = ts.createSourceFile('CastWorkspace.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const component = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'CastWorkspace')
  const stateNames = component.body.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
    .filter(node => node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(ast) === 'useState')
    .map(node => node.name.elements[0].name?.text ?? 'unused')
  let stateIndex = 0
  const own = (customerFixtures ?? [
    { id: '101', customer_name: '本指名6日前', nomination_status: '本指名', customer_rank: 'A', region: '福岡県', days: 6, is_starred: true },
    { id: '102', customer_name: '本指名33日前', nomination_status: '本指名', customer_rank: 'C', region: '東京都', days: 33, is_starred: true },
    { id: '103', customer_name: '場内1日前', nomination_status: '場内', region: '東京都', days: 1, is_starred: true },
    { id: '104', customer_name: '切れた', nomination_status: '本指名', customer_rank: '切れた', region: null, days: 3, is_starred: true },
    { id: '105', customer_name: '⭐️なし場内', nomination_status: '場内', region: '福岡県', days: 3, is_starred: false },
    { id: '106', customer_name: '場内2日前', nomination_status: '場内', region: '福岡県', days: 2, is_starred: true },
    { id: '107', customer_name: '本指名180日前', nomination_status: '本指名', customer_rank: 'B', region: null, days: 180, is_starred: true },
    { id: '108', customer_name: '県内場内30日前', nomination_status: '場内', region: '福岡県', days: 30, is_starred: true },
    { id: '109', customer_name: '地域未設定場内3日前', nomination_status: '場内', region: null, days: 3, is_starred: true },
  ]).map(c => ({ ...c, cast_name: 'りな', created_at: '2025-01-01' }))
  const date = days => { const value = new Date('2026-10-15T00:00:00Z'); value.setUTCDate(value.getUTCDate() - days); return value.toISOString().slice(0, 10) }
  const state = { cast: { id: 'cast1', cast_name: 'りな', display_name: 'りな', cast_tier: 'BB', is_active: true }, customers: own,
    loading: false, isAdmin: embedded, viewerUserId: embedded ? 'staff' : 'cast1', canManageCustomers: canManage, starView,
    custMetaCastId: 'cast1', custExtrasLoaded: true, lastVisitDateMap: new Map(own.map(c => [c.id, date(c.days)])), ...stateOverrides }
  const noop = () => {}
  const Goals = loadGoalsFixture(own, canManage, capturePrint, { managementSelected: false, ...goalStateOverrides })
  const Component = loadFile('components/CastWorkspace.tsx', {
    react: { ...React, useEffect: noop, useState: value => { const name = stateNames[stateIndex++]; return [Object.hasOwn(state, name) ? state[name] : typeof value === 'function' ? value() : value, noop] } },
    'react/jsx-runtime': jsxRuntime,
    'next/navigation': { useParams: () => ({}), useRouter: () => ({ push: noop }), useSearchParams: () => new URLSearchParams() },
    'next/dynamic': { __esModule: true, default: () => () => null },
    'next/link': { __esModule: true, default: props => React.createElement('a', props) },
    '@/hooks/useCasts': { useCasts: () => ({}) }, '@/hooks/useCustomers': { useCustomerActions: () => ({ ToastView: null }) },
    '@/hooks/useViewMode': { useViewMode: () => ({ isPC: pc, toggle: noop }) }, '@/hooks/useUndoToast': { useUndoToast: () => ({}) },
    '@/hooks/useBackOrHome': { useBackOrHome: () => noop }, '@/hooks/useScrollTopOnMount': { useScrollTopOnMount: noop },
    '@/hooks/useCustomerListScroll': { useCustomerListScroll: () => noop }, '@/hooks/useJstToday': { useJstToday: () => '2026-10-15' }, '@/hooks/useStarLog': { useStarLog: () => logState },
    '@/lib/starLog': starLogLogic, '@/components/StarLogSummary': starSummary,
    '@/hooks/useCustomerListActions': { useCustomerListActions: () => ({ activeFollowUpIds: new Set(own.filter(c => c.is_starred).map(c => c.id)), noReplyIds: new Set(), busy: false, ToastView: null }) },
    '@/lib/colors': colors, '@/types': { CAST_TIER_GROUPS: [] }, '@/lib/cache': {}, '@/lib/excelExport': {}, '@/lib/targetResolver': {},
    '@/lib/supabase/client': { createClient: () => ({}) }, '@/lib/supabaseHelpers': pagination, '@/lib/staffStarVisitDate': visitDateLogic, '@/lib/authCache': {},
    '@/lib/customerCategory': category, '@/lib/customerMarks': loadFile('lib/customerMarks.ts', {}),
    '@/lib/castSettingPermissions': {}, '@/lib/castWorkspaceTabs': { getCastDetailTabs: () => ['CUSTOMERS'] },
    '@/lib/starredCustomers': starred, '@/lib/starFollowUpDate': starFollowUpLogic, '@/lib/customerVisitPattern': patterns, '@/lib/castIssueVisibility': {},
    '@/components/StarredCustomersPrint': { ...starPrint, default: props => { capturePrint?.(props); return React.createElement(starPrint.default, props) } }, '@/lib/starredCustomersPrint': starPrintLogic,
    '@/components/BottomNav': { __esModule: true, default: () => React.createElement('nav', null, '本人の下ナビ') },
    '@/components/ClearableInput': { __esModule: true, default: () => null }, '@/components/ui/Spinner': { __esModule: true, default: () => null },
    '@/components/ui/EmptyState': { __esModule: true, default: () => null }, '@/components/NotificationBell': { __esModule: true, default: () => null },
    '@/components/PushSubscriptionButton': { __esModule: true, default: () => null }, '@/components/CastTierProgress': { __esModule: true, default: () => null },
    '@/components/CastStarViewSwitch': castStarSwitch, '@/components/CompactCustomerCard': compactModule,
    '@/components/StarCustomerGoals': Goals,
    '@/components/CompactListField': { __esModule: true, default: compactField }, '@/components/CustomerCardIndicators': indicators,
    '@/components/CustomerVisitPatternSummary': { __esModule: true, default: patternSummary }, '@/app/casts/[id]/customer-cards.module.css': cssModule('card'),
    './StarCustomerGoals.module.css': cssModule('goals'),
  }).default
  return renderToStaticMarkup(React.createElement(Component, { castIdOverride: 'cast1', starsOnly, starsListOnly: embedded }))
}

test('通常のキャスト顧客一覧は場内を居住地別に分け、スマホのカードにお住まいを表示する', () => {
  const cases = [
    { label: '県内場内', name: 'テストいち', region: '福岡県' },
    { label: '県外場内', name: 'テストに', region: '東京都' },
    { label: 'その他場内', name: 'テストさん', region: null },
  ]
  const customerFixtures = cases.map(({ name, region }, index) => ({
    id: String(index + 1), customer_name: name, nomination_status: '場内', region, days: 1,
  }))
  const openCategories = new Set(cases.map(({ label }) => label))
  for (const pc of [true, false]) {
    const html = renderActualCastStars({ pc, embedded: false, starsOnly: false, customerFixtures,
      stateOverrides: { activeTab: 'CUSTOMERS', openCategories } })
    const groupStarts = [...html.matchAll(/aria-label="(県内場内|県外場内|その他場内)のお客様"/g)]
    assert.deepEqual(groupStarts.map(match => match[1]), cases.map(({ label }) => label))
    assert.doesNotMatch(html, /aria-label="場内のお客様"/)
    for (const [index, { label, name, region }] of cases.entries()) {
      const content = html.slice(groupStarts[index].index, groupStarts[index + 1]?.index)
      const visibleText = content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
      assert.ok(visibleText.includes(name), label)
      assert.ok(visibleText.includes('— 1人'), label)
      for (const other of cases.filter(item => item.label !== label)) {
        assert.ok(!visibleText.includes(other.name), label)
      }
      if (!pc) assert.ok(visibleText.includes(`お住まい ${region ?? '未設定'}`), visibleText)
    }
  }
})

function printFixture(overrides = {}) {
  const customers = [
    { id: '1', customer_name: 'サンプル県内のお客様', nickname: 'サンプルさん', cast_name: 'りな', nomination_status: '本指名', customer_rank: 'A', region: '福岡県' },
    { id: 2, customer_name: 'サンプル県外のお客様', cast_name: 'りな', nomination_status: '本指名', customer_rank: 'B', region: '東京都' },
    { id: '3', customer_name: 'サンプル場内のお客様', cast_name: 'りな', nomination_status: '場内', region: '海外' },
    { id: '4', customer_name: '星付きの切れたお客様', cast_name: 'りな', nomination_status: '本指名', customer_rank: '切れた', region: '福岡県' },
    { id: '5', customer_name: '星なしは除外', cast_name: 'りな', nomination_status: '本指名', region: '福岡県' },
    { id: '6', customer_name: '他担当は除外', cast_name: 'なみ', nomination_status: '本指名', region: '福岡県' },
    { id: '7', customer_name: '指名区分が不正でも落とさない', cast_name: 'りな', nomination_status: '不明な値', region: null },
  ]
  return starPrintLogic.buildStarredPrintReport({ customers, starredIds: new Set(['1', '2', '3', '4', '6', '7']), castName: 'りな', displayName: 'りな', today: '2026-10-24',
    sortLabel: 'お客様名', compare: (a, b) => a.customer_name.localeCompare(b.customer_name, 'ja'),
    lastVisits: new Map([['1', '2026-10-23'], ['2', '2026-10-24'], ['3', '2026-10-25']]), visitCounts: new Map([['1', 27]]),
    averageSpend: new Map([['1', 116296]]), totalSales: new Map([['1', 3140000]]),
    cycles: new Map([['1', { started_on: '2026-10-01', last_checked_on: '2026-10-24', last_status: '返信待ち' }]]), logsReady: true, ...overrides })
}
test('印刷は担当の⭐️全員。切れた・日数対象外・不正な指名も掲載し、星なし/他担当/重複は除外', () => {
  const report = printFixture()
  assert.equal(report.count, 5)
  assert.deepEqual(report.groups.map(g => g.label), ['県内顧客', '県外顧客', '場内', '切れたお客様', '未分類'])
  assert.deepEqual(report.groups.flatMap(g => g.rows.map(r => r.id)), ['1', '2', '3', '4', '7'])
  const duplicate = { id: 1, cast_name: 'りな', customer_name: '重複', nomination_status: '場内' }
  const one = printFixture({ customers: [duplicate, { ...duplicate, id: '1' }], starredIds: new Set(['1']) })
  assert.equal(one.count, 1); assert.equal(one.groups[0].rows.length, 1)
})
test('印刷は分類内の選択順を使用し、入力の配列を変更せず1000名超も切り捨てない', () => {
  const customers = Array.from({ length: 1105 }, (_, i) => ({ id: String(i), cast_name: 'りな', customer_name: 'お客様' + i, nomination_status: '本指名', customer_rank: 'A', region: '福岡県' }))
  const before = [...customers]
  const report = printFixture({ customers, starredIds: new Set(customers.map(c => c.id)), compare: (a, b) => Number(b.id) - Number(a.id) })
  assert.equal(report.count, 1105); assert.equal(report.groups[0].rows.length, 1105)
  assert.deepEqual(report.groups[0].rows.slice(0, 2).map(r => r.id), ['1104', '1103'])
  assert.equal(report.groups[0].rows.at(-1).id, '0')
  assert.deepEqual(customers, before)
})
test('印刷の来店日・金額・回数・記録を取り違えず、未設定と未取得を区別する', () => {
  const rows = printFixture().groups.flatMap(g => g.rows)
  assert.deepEqual(rows.slice(0, 3).map(r => r.days), [1, 0, -1])
  assert.equal(rows.at(-1).days, null)
  assert.equal(rows[0].averageSpend, 116296); assert.equal(rows[0].totalSales, 3140000); assert.equal(rows[0].visitCount, 27)
  assert.equal(rows[0].checkedOn, '2026-10-24'); assert.equal(rows[0].status, '返信待ち')
  assert.equal(rows[1].startedOn, null); assert.equal(rows[1].logAvailable, true)
  const unavailable = printFixture({ logsReady: false }).groups.flatMap(g => g.rows)[0]
  assert.equal(unavailable.logAvailable, false); assert.equal(unavailable.status, null); assert.equal(unavailable.checkedOn, null)
})
test('印刷表は正確な金額・日付・全件数を示し、名前/ニックネーム/キャスト名をHTMLとして実行しない', () => {
  const report = printFixture({ displayName: '<script>cast</script>', customers: [{ id: '1', customer_name: '<img src=x onerror=alert(1)>', nickname: '<script>name</script>', nomination_status: '場内', cast_name: 'りな' }] })
  const html = renderToStaticMarkup(React.createElement(starPrint.StarredCustomersPrintReport, { report }))
  assert.match(html, /&lt;script&gt;cast&lt;\/script&gt;/); assert.match(html, /&lt;img src=x/)
  assert.doesNotMatch(html, /<script|<img|<button|<input/)
  assert.match(html, /¥116,296/); assert.match(html, /¥3,140,000/); assert.match(html, /27回/)
  assert.match(html, /2026\/10\/23/); assert.match(html, /1日前/); assert.match(html, /返信待ち/)
  assert.match(html, /<thead>/); assert.match(html, /scope="col"/); assert.match(html, /scope="rowgroup"/)
  const unavailable = renderToStaticMarkup(React.createElement(starPrint.StarredCustomersPrintReport, { report: printFixture({ logsReady: false }) }))
  assert.match(unavailable, /記録未取得/); assert.doesNotMatch(unavailable, /返信待ち/)
})
test('本人/スタッフ個人・PC/スマホ・閲覧専用で統合一覧の印刷・PDFを利用できる', () => {
  for (const pc of [true, false]) for (const embedded of [true, false]) for (const canManage of [true, false]) for (const starView of ['all', 'today']) {
    const html = renderActualCastStars({ pc, embedded, canManage, starView, logState: { ...emptyStarLogs(), ready: true } })
    assert.equal((html.match(/>印刷<\/button>/g) || []).length, 1)
    assert.equal((html.match(/>PDF保存<\/button>/g) || []).length, 1)
    assert.doesNotMatch(html, /disabled=""[^>]*>印刷/)
  }
  assert.doesNotMatch(renderActualCastStars({ starsOnly: false }), />PDF保存<\/button>/)
})

test('確認絞り込みと本日表示にかかわらず出力対象は現在の⭐️全員。切れたも保持', () => {
  let printProps
  const html = renderActualCastStars({ starView: 'today', capturePrint: props => { printProps = props }, logState: { ...emptyStarLogs(), ready: true, filter: 'checked' } })
  assert.match(html, /⭐️全員表示 <b>8<\/b>/)
  assert.equal(printProps.disabled, false)
  assert.equal(printProps.report.rows.length, 8)
  assert.ok(printProps.report.rows.some(r => r.name === '切れた'))
  assert.ok(printProps.report.rows.every(r => r.checked === false))
})

test('印刷は来店情報の初回未取得/更新中/取得失敗/操作中/0件を止め、記録エラーは未取得と表示して印刷可', () => {
  for (const stateOverrides of [{ custMetaCastId: null }, { custExtrasLoaded: false }, { custExtrasError: true }, { refreshingCustomers: true }]) {
    let props
    renderActualCastStars({ starView: 'all', stateOverrides, logState: { ...emptyStarLogs(), ready: true }, capturePrint: p => { props = p } })
    assert.equal(props.disabled, true)
  }
  let empty
  renderActualCastStars({ starView: 'all', customerFixtures: [], capturePrint: p => { empty = p } })
  assert.equal(empty.disabled, true)
  let failedLogs
  renderActualCastStars({ starView: 'all', logState: { ...emptyStarLogs(), error: '取得失敗' }, capturePrint: p => { failedLogs = p } })
  assert.equal(failedLogs.disabled, false)
  assert.ok(failedLogs.report.rows.every(r => r.checked === null))
})
test('印刷CSSは開いた専用dialogだけに限定し、繰り返しヘッダー・行分断防止・名前付きA4横を指定', () => {
  const css = fs.readFileSync(path.join(root, 'components/StarredCustomersPrint.module.css'), 'utf8')
  assert.match(css, /@page star-customers \{ size: A4 landscape;/)
  assert.match(css, /:global\(body\):has\(\.dialog\[open\]\) > :not\(\.dialog\)/)
  assert.match(css, /page: star-customers/); assert.match(css, /display: table-header-group/)
  assert.match(css, /break-inside: avoid/)
  const source = fs.readFileSync(path.join(root, 'components/StarredCustomersPrint.tsx'), 'utf8')
  assert.match(source, /window\.print\(\)/); assert.match(source, /document\.fonts\.ready/)
  assert.match(source, /createPortal\(/); assert.match(source, /dialog\.showModal\(\)/)
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|document\.write|fetch\(/)
})
test('フォント待機後だけ印刷し、待機中に閉じた場合や印刷失敗で通常画面を誤印刷しない', async () => {
  const source = fs.readFileSync(path.join(root, 'components/StarredCustomersPrint.tsx'), 'utf8')
  const ast = ts.createSourceFile('Print.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const preview = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'PrintPreview')
  const print = preview.body.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'print')
  const code = ts.transpileModule(`function fixture({printing,setPrinting,setError,document,window,dialogRef}){${print.getText(ast)};return print}`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText
  const fixture = vm.runInThisContext(`(()=>{${code};return fixture})`)()
  let count = 0, complete, error = '', busy
  const dialogRef = { current: { open: true } }
  const run = fixture({ printing: false, setPrinting: v => { busy = v }, setError: v => { error = v }, document: { fonts: { ready: new Promise(resolve => { complete = resolve }) } }, window: { print: () => { count++ } }, dialogRef })
  const pending = run()
  assert.equal(count, 0); assert.equal(busy, true)
  dialogRef.current = null; complete(); await pending
  assert.equal(count, 0); assert.equal(busy, false)
  const common = { printing: false, setPrinting: v => { busy = v }, setError: v => { error = v }, document: { fonts: { ready: Promise.resolve() } }, dialogRef: { current: { open: true } } }
  await fixture({ ...common, window: { print: () => { count++ } } })()
  assert.equal(count, 1); assert.equal(busy, false)
  await fixture({ ...common, window: { print: () => { throw new Error('fixture print failure') } } })()
  assert.match(error, /印刷画面を開けませんでした/); assert.equal(busy, false)
})

test('実ワークスペースの本人/スタッフ埋込に同じ目標一覧・本日連絡。権限を維持', () => {
  const ids = html => [...html.matchAll(/data-customer-id="(\d+)"/g)].map(m => m[1]).sort()
  for (const pc of [true, false]) for (const starView of ['today', 'all']) {
    const staff = renderActualCastStars({ pc, starView }), cast = renderActualCastStars({ pc, starView, embedded: false })
    assert.deepEqual(ids(staff), ids(cast))
    assert.match(staff, /本日連絡 <b>6<\/b>/); assert.match(staff, /⭐️全員表示 <b>8<\/b>/)
    assert.match(staff, />目標・実績管理<\/button>/); assert.match(cast, />目標・実績管理<\/button>/)
    assert.doesNotMatch(staff, /本人の下ナビ|入店から/); assert.match(cast, /本人の下ナビ/)
    assert.deepEqual(ids(staff), starView === 'today' ? ['101','102','103','107','108','109'] : ['101','102','103','104','106','107','108','109'])
    for (const label of ['県内顧客','県外顧客','県内場内','県外場内','その他・地域未設定']) assert.ok(staff.includes(label))
    assert.match(staff, /ledger_metric/); assert.match(staff, /記録・ログ/)
  }
  const readonly = renderActualCastStars({ canManage: false })
  assert.match(readonly, /aria-label="⭐️の表示"/)
  assert.doesNotMatch(readonly, /aria-label="本指名6日前の操作を表示"/)
})

test('本指名1日前は本人/スタッフ個人のPC・スマホで表示し、人数と地域別分類にも含める', () => {
  const customerFixtures = [
    { id: '201', customer_name: '本指名1日前の対象', nomination_status: '本指名', customer_rank: 'A', region: '福岡県', days: 1, is_starred: true },
    { id: '202', customer_name: '本指名2日前の対象外', nomination_status: '本指名', region: '福岡県', days: 2, is_starred: true },
    { id: '203', customer_name: '本指名3日前の対象', nomination_status: '本指名', region: '東京都', days: 3, is_starred: true },
    { id: '204', customer_name: '本指名33日前の対象', nomination_status: '本指名', region: null, days: 33, is_starred: true },
    { id: '205', customer_name: '星なし本指名1日前', nomination_status: '本指名', region: '福岡県', days: 1, is_starred: false },
    { id: '206', customer_name: '切れた本指名1日前', nomination_status: '本指名', customer_rank: '切れた', region: '福岡県', days: 1, is_starred: true },
    { id: '207', customer_name: '場内1日前の対象', nomination_status: '場内', region: '福岡県', days: 1, is_starred: true },
    { id: '208', customer_name: '場内33日前の対象外', nomination_status: '場内', region: '東京都', days: 33, is_starred: true },
  ]
  for (const pc of [true, false]) for (const embedded of [true, false]) {
    const html = renderActualCastStars({ pc, embedded, customerFixtures })
    assert.match(html, /本日連絡 <b>4<\/b>/)
    assert.match(html, /⭐️全員表示 <b>7<\/b>/)
    for (const name of ['本指名1日前の対象', '本指名3日前の対象', '本指名33日前の対象', '場内1日前の対象']) assert.ok(html.includes(`>${name}</span>`), name)
    for (const name of ['本指名2日前の対象外', '星なし本指名1日前', '切れた本指名1日前', '場内33日前の対象外']) assert.ok(!html.includes(`>${name}</span>`), name)
    assert.match(goalCategorySection(html, '県内顧客'), />本指名1日前の対象</)
    const all = renderActualCastStars({ pc, embedded, customerFixtures, starView: 'all' })
    for (const name of ['本指名2日前の対象外', '切れた本指名1日前', '場内33日前の対象外']) assert.ok(all.includes(`>${name}</span>`), name)
    assert.ok(!all.includes('>星なし本指名1日前</span>'))
  }
})
test('本日連絡の分類内の並びを維持し、旧カテゴリ折りたたみで顧客を隠さない', () => {
  for (const pc of [true, false]) {
    const newest = renderActualCastStars({ pc }), oldest = renderActualCastStars({ pc, stateOverrides: { customerSortKey: 'lastVisitOldest' } })
    assert.ok(newest.indexOf('data-customer-id="103"') < newest.indexOf('data-customer-id="109"'))
    assert.ok(oldest.indexOf('data-customer-id="103"') > oldest.indexOf('data-customer-id="109"'))
    const continuous = renderActualCastStars({ pc, stateOverrides: { openCategories: new Set() } })
    assert.equal((continuous.match(/data-customer-id=/g) || []).length, 6)
    assert.match(continuous, /本日連絡 <b>6<\/b>/)
    assert.match(continuous, /検索・並び/)
    assert.doesNotMatch(continuous, /次のページ|前のページ|目標管理<\/button>/)
  }
})

function renderCompactFixture(overrides = {}) {
  return renderToStaticMarkup(React.createElement(compactModule.default, {
    customerId: 'compact-fixture', customerName: 'サンプルのお客様', customerRank: 'A',
    nomination: '本指名', averageSpend: 94967, totalSales: 1234567, daysSinceLast: 8,
    isFollowUp: true, noReply: false, selectionMode: false, selected: false, actionsOpen: false, canManage: true,
    onOpen() {}, onToggleSelected() {}, onToggleActions() {}, onAddFollowUp() {}, onRemoveFollowUp() {}, onMoveToSevered() {},
    ...overrides,
  }))
}

function renderWorkspaceChrome(pc = false) {
  const dateUtils = loadFile('lib/dateUtils.ts', {})
  const tenure = loadFile('lib/castTenure.ts', { './dateUtils': dateUtils })
  const tenureBadge = loadFile('components/CastTenureBadge.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors, '@/lib/castTenure': tenure }).default
  const tier = loadFile('components/CastTierProgress.tsx', { 'react/jsx-runtime': jsxRuntime, '@/lib/colors': colors,
    '@/components/CastTenureBadge': { __esModule: true, default: tenureBadge }, '@/hooks/useJstToday': { useJstToday: () => '2026-10-09' } }).default
  const source = fs.readFileSync(path.join(root, 'components/CastWorkspace.tsx'), 'utf8')
  const header = source.slice(source.indexOf('{/* ─── ヘッダー ─── */}'), source.indexOf('{/* ─── コンテンツ（スワイプ対応） ─── */}'))
  const toolbar = source.slice(source.indexOf('{/* ヘッダー: 顧客数 + ランク再評価 + 新規追加ボタン */}'), source.indexOf('{customers.length === 0 ? ('))
  const noop = () => {}
  const bindings = { C: colors.C, isViewPC: pc, isEmbedded: false, isStarsListEmbed: false, isAdmin: true,
    activeTab: 'CUSTOMERS', cast: { cast_name: 'サンプル', display_name: 'サンプル', cast_tier: 'AC', target_cast_tier: 'AA', joined_at: '2025-02-15', is_active: true },
    NotificationBell: () => null, CastTierProgress: tier, goBack: noop, toggleView: noop, changeMonth: noop,
    monthLabel: '2026年10月', tabs: ['KPI', 'CUSTOMERS', 'SALES', 'SHIFT', 'SETTING', 'RANKING', 'EXPORTS'],
    TAB_LABELS: { KPI: '成績', CUSTOMERS: '顧客', SALES: '売上・実績', SHIFT: 'シフト', SETTING: '設定', RANKING: 'ランキング', EXPORTS: '出力リスト' },
    setActiveTab: noop, starsOnly: false, dailyStars: false, contactReady: true, scopedCustomers: { length: 225 }, canManageCustomers: true,
    bulkSelectMode: false, setBulkSelectMode: noop, setSelectedCustomerIds: noop, setOpenCustomerActionsId: noop,
    customers: [{ nomination_status: '本指名' }], setShowRankRecalc: noop, setShowNewCustomerForm: noop,
  }
  const code = ts.transpileModule(`function Fixture({${Object.keys(bindings).join(',')}}) { return <>${header}<div style={{padding:'0 16px'}}>${toolbar}</div></> }`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const fixture = vm.runInThisContext(`(function(require, exports) { ${code}; return Fixture; })`)(() => jsxRuntime, {})
  return renderToStaticMarkup(React.createElement(fixture, bindings))
}

test('スマホのキャスト名は16px・600、補足11px。3操作のnowrapとPCの寸法を維持', () => {
  const mobile = renderWorkspaceChrome()
  assert.match(mobile, /padding:6px 10px/)
  assert.match(mobile, /<div[^>]*style="[^"]*font-size:16px;[^"]*font-weight:600;[^"]*letter-spacing:normal[^"]*">サンプル<\/div>/)
  assert.match(mobile, /font-size:11px/)
  assert.match(mobile, /white-space:nowrap;min-height:32px/)
  for (const text of ['複数選択', 'ランク再評価', '+ 新規追加', '現在：', '目標：', '入店から']) assert.ok(mobile.includes(text))
  const pc = renderWorkspaceChrome(true)
  assert.match(pc, /padding:14px 18px/)
  assert.match(pc, /<div[^>]*style="[^"]*font-size:18px;[^"]*font-weight:600;[^"]*">サンプル<\/div>/)
  assert.match(pc, /min-height:46px/)
})

test('キャスト上部のスマホタブは全項目80pxで統一、PCは従来どおり均等幅', () => {
  const mobile = renderWorkspaceChrome()
  assert.equal((mobile.match(/flex:0 0 80px/g) || []).length, 7)
  assert.equal((mobile.match(/padding:6px;min-height:32px/g) || []).length, 7)
  const tabs = [...mobile.matchAll(/<button\b([^>]*)>[\s\S]*?<\/button>/g)].filter(match => match[1].includes('flex:0 0 80px'))
  assert.equal(tabs.length, 7)
  for (const tab of tabs) assert.match(tab[1], /font-size:11px/)
  assert.doesNotMatch(renderWorkspaceChrome(true), /flex:0 0 80px/)
})

function renderRosterModes(pc = false) {
  const source = fs.readFileSync(path.join(root, 'app/casts/page.tsx'), 'utf8')
  const markup = source.slice(source.indexOf('{/* 黒服・オーナー限定:'), source.indexOf('{/* ─── 層タブ'))
  const bindings = { C: colors.C, isPC: pc, meLink: { isAdmin: true },
    casts: { length: 31 }, retiredLoaded: true, retiredCasts: { length: 12 },
    customerStaffLoaded: true, customerStaff: { length: 4 }, listMode: 'active', setListMode() {} }
  const code = ts.transpileModule(`function Fixture({${Object.keys(bindings).join(',')}}) { return <>${markup}</>; }`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const fixture = vm.runInThisContext(`(function(require, exports) { ${code}; return Fixture; })`)(() => jsxRuntime, {})
  return renderToStaticMarkup(React.createElement(fixture, bindings))
}

test('在籍・退店・お客様担当は3等分の同じ高さで、ラベルと人数を1行に維持', () => {
  const mobile = renderRosterModes()
  const buttons = mobile.match(/<button[^]*?<\/button>/g) || []
  assert.equal(buttons.length, 3)
  assert.match(mobile, /grid-template-columns:repeat\(3, minmax\(0, 1fr\)\)/)
  for (const button of buttons) {
    assert.match(button, /min-height:38px;min-width:0;padding:8px 2px/)
    assert.match(button, /display:inline-flex;align-items:center;justify-content:center;gap:2px;white-space:nowrap/)
    const fontSizes = [...button.matchAll(/font-size:([\d.]+)px/g)].map(match => Number(match[1]))
    assert.equal(fontSizes.length, 2)
    assert.ok(fontSizes.every(size => size === 11), 'label and count must both be readable at 11px')
    assert.match(button, /letter-spacing:normal/)
    assert.match(button, /white-space:nowrap;flex-shrink:0/)
  }
  for (const text of ['在籍キャスト', '31人', '退店キャスト', '12人', 'お客様担当', '4人']) assert.ok(mobile.includes(text))
  const pc = renderRosterModes(true)
  assert.match(pc, /padding:8px 12px/)
  assert.match(pc, /font-size:11px/)
})

function renderSearchPanel(pc = false) {
  const source = fs.readFileSync(path.join(root, 'app/customers/page.tsx'), 'utf8')
  const panel = source.slice(source.indexOf('const searchPanel = ('), source.indexOf('// ─── 顧客カード（PC用'))
  const noop = () => {}
  const bindings = { C: colors.C, isPC: pc, CompactListField: compactField,
    selectBase: { width: '100%', border: `1px solid ${colors.C.border}`, borderRadius: 12, background: '#fff', color: colors.C.dark, fontFamily: 'inherit' },
    srvKeyword: '', setSrvKeyword: noop, runSearchWith: noop, currentFormCond: noop,
    SEARCH_PRESETS: [{ key: 'hon30', label: '本指名×30日来店なし' }, { key: 'rankSA', label: 'S・Aランク' }],
    applyPreset: noop, searching: false, srvArea: '', setSrvArea: noop, srvNomination: '', setSrvNomination: noop,
    srvCastName: '', setSrvCastName: noop, castOptionGroups: castOptionsHelper.groupCustomerCastOptions(fixtureCasts.filter(c => c.is_active)),
    srvMinDays: '', setSrvMinDays: noop, srvMinAvgSpend: '', setSrvMinAvgSpend: noop, srvMinTotalSpent: '', setSrvMinTotalSpent: noop,
    srvRanks: [], toggleSrvRank: noop, showAllCustomers: noop, searchError: null,
  }
  const code = ts.transpileModule(`function Fixture({${Object.keys(bindings).join(',')}}) { ${panel} return searchPanel; }`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const fixture = vm.runInThisContext(`(function(require, exports) { ${code}; return Fixture; })`)(() => jsxRuntime, {})
  return renderToStaticMarkup(React.createElement(fixture, bindings))
}

function renderWorkspaceSort() {
  const source = fs.readFileSync(path.join(root, 'components/CastWorkspace.tsx'), 'utf8')
  const start = source.lastIndexOf('<label', source.indexOf('カテゴリ内の並び'))
  const markup = source.slice(start, source.indexOf('</label>', start) + '</label>'.length)
  const bindings = { C: colors.C, isViewPC: false, CompactListField: compactField,
    customerSortKey: 'standard', setCustomerSortKey() {}, CUSTOMER_SORT_OPTIONS: patterns.CUSTOMER_SORT_OPTIONS }
  const code = ts.transpileModule(`function Fixture({${Object.keys(bindings).join(',')}}) { return (${markup}); }`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const fixture = vm.runInThisContext(`(function(require, exports) { ${code}; return Fixture; })`)(() => jsxRuntime, {})
  return renderToStaticMarkup(React.createElement(fixture, bindings))
}

test('薄型カードは個別の枠、PCは従来の枠。長押し・選択用の構造を維持', () => {
  assert.match(renderCompactFixture(), /class="shell_compactFrame"/)
  const css = fs.readFileSync(path.join(root, 'components/CustomerActionCardShell.module.css'), 'utf8')
  assert.match(css, /margin: 0 0 6px/)
  assert.match(css, /border: 1px solid/)
})

test('一覧の7入力はネイティブのまま小型化し、iOS16px・PC・ズーム許可を維持', () => {
  const mobile = renderSearchPanel()
  assert.equal((mobile.match(/field_compact/g) || []).length, 7)
  assert.equal((mobile.match(/<select/g) || []).length, 4)
  assert.equal((mobile.match(/<input/g) || []).length, 3)
  assert.match(mobile, /aria-label="客単価の下限（円）"/)
  assert.doesNotMatch(renderSearchPanel(true), /field_compact/)
  assert.match(renderWorkspaceSort(), /field_compact/)
  const css = fs.readFileSync(path.join(root, 'components/CompactListField.module.css'), 'utf8')
  assert.match(css, /max-width: 767px/)
  assert.match(css, /font-size: 16px !important/)
  assert.match(css, /height: 38px/)
  assert.match(css, /transform: scale\(\.8125\)/)
  assert.match(fs.readFileSync(path.join(root, 'app/globals.css'), 'utf8'), /font-size: 16px !important/)
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'app/layout.tsx'), 'utf8'), /userScalable:\s*false|maximumScale:\s*1/)
})

test('薄型カードは必須3数値・ランク・左の星を保持し、0円/未記録/返信なし/選択/保存中も安全', () => {
  for (const rank of ['S', 'A', 'B', 'C', '切れた', null]) {
    const html = renderCompactFixture({ customerRank: rank, averageSpend: 0, totalSales: 0, daysSinceLast: null, noReply: true })
    assert.match(html, /客単価/)
    assert.match(html, /累計売上/)
    assert.match(html, /来店未記録/)
    assert.equal((html.match(/<strong>¥0<\/strong>/g) || []).length, 2)
    assert.match(html, /data-rank="/)
    assert.match(html, /返信なし/)
    assert.equal((html.match(/aria-label="星付きのお客様"/g) || []).length, 1)
    assert.doesNotMatch(html, /来店傾向|お連れ様|最終連絡|年代未設定/)
  }
  assert.doesNotMatch(renderCompactFixture({ selectionMode: true }), /のカード情報を表示/)
  assert.match(renderCompactFixture({ busy: true }), /disabled="" aria-label="サンプルのお客様のカード情報を表示"/)
  for (const [input, expected] of [[0, '¥0'], [9999, '¥9,999'], [10000, '1万円'], [123000, '12.3万円'], [999950, '100万円'], [1250000, '125万円'], [NaN, '¥0']]) {
    assert.equal(compactModule.formatCompactCustomerYen(input), expected)
  }
})

test('薄型カードは既存バッジ行に累計来店回数を表示し、0回・多数回も同じデータで表示', () => {
  for (const count of [0, 1, 13, 12345]) {
    const html = renderCompactFixture({ preview: { visitCount: count }, noReply: true })
    assert.match(html, new RegExp(`aria-label="来店回数 ${count}回"`))
    assert.ok(html.includes(`来店 <strong>${count.toLocaleString('ja-JP')}</strong>回`))
    assert.match(html, /class="compact_badges">[^]*class="compact_visitCount"[^]*<div class="compact_metrics">/)
  }
  assert.match(renderCompactFixture(), /aria-label="来店回数 0回"/)
})

test('長押しと情報ボタンはプレビューだけ。短いタップ・個人ページボタンのみ既存詳細経路', () => {
  let openCalls = 0
  const stateCalls = []
  const compactUnderTest = loadFile('components/CompactCustomerCard.tsx', { ...compactMocks,
    react: { ...React, useState: () => [false, value => stateCalls.push(value)] },
  })
  const tree = compactUnderTest.default({ customerName: 'テスト', customerRank: 'A', onOpen: () => { openCalls++ } })
  const cardShell = tree.props.children[0]
  cardShell.props.onPreview()
  const infoButton = cardShell.props.children.props.children[0].props.children[1]
  infoButton.props.onClick({ stopPropagation() {} })
  assert.deepEqual(stateCalls, [true, true])
  assert.equal(openCalls, 0)
  cardShell.props.onOpen()
  assert.equal(openCalls, 1)
  assert.match(renderToStaticMarkup(React.createElement(previewModule.default, {
    name: 'テスト', onClose() {}, onOpenCustomer() {},
  }, 'カードの補足データ')), /<dialog[^>]*aria-label="テストのカード情報"/)
})
test('プレビューは既存の担当・回数・曜日・時間帯を表示。選択中や保存中には出さない', () => {
  const compactUnderTest = loadFile('components/CompactCustomerCard.tsx', { ...compactMocks,
    react: { ...React, useState: () => [true, () => {}] },
  })
  const props = { customerName: 'テスト', nomination: '本指名', customerRank: 'A', averageSpend: 10000,
    totalSales: 30000, daysSinceLast: 5, onOpen() {}, preview: { ...fixtureCustomers[0].metrics,
      visitCount: 13, visitPattern: fixtureCustomers[0].metrics.visitPattern,
      assignedCast: 'りな', companion: '場:あかり', staffNames: '黒服サンプル' } }
  const html = renderToStaticMarkup(React.createElement(compactUnderTest.default, props))
  assert.match(html, /個人ページを見る/)
  assert.match(html, /曜日別の来店実績/)
  assert.match(html, /来店時間帯/)
  assert.match(html, /13回/)
  assert.match(html, /場:あかり/)
  assert.match(html, /黒服サンプル/)
  for (const state of [{ selectionMode: true }, { busy: true }]) {
    assert.doesNotMatch(renderToStaticMarkup(React.createElement(compactUnderTest.default, { ...props, ...state })), /<dialog/)
  }
})

function renderStaffFixture({ pc = true, selectedCast = '', allowed = true, selection = false, view = 'banai', screen = selectedCast ? 'cast' : 'today', customerRows = fixtureCustomers, workspaceBusy = false, meetingMode = false, meetingBusy = false, logState = emptyStarLogs(), capturePrint, goalStateOverrides, monthlySales, visitMode = 'days', visitDate = '2026-10-03' } = {}) {
  let stateIndex = 0
  const matching = customerRows.filter(c => c.is_starred && (view === 'all' || c.nomination_status === (view === 'banai' ? '場内' : '本指名')))
  const fixtures = matching.filter(c => !selectedCast || c.cast_name === selectedCast)
  const source = fs.readFileSync(path.join(root, 'components/StaffStarsPage.tsx'), 'utf8')
  const ast = ts.createSourceFile('StaffStarsPage.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'StaffStarsPage')
  const stateNames = declaration.body.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
    .filter(node => node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(ast) === 'useState')
    .map(node => node.name.elements[0].name?.text ?? 'unused')
  const state = { casts: fixtureCasts, castError: false, castRevision: 0, castName: selectedCast, keywordInput: '', keyword: '', sort: 'lastVisitNewest', page: 1, revision: 0,
    data: { customers: fixtures, total: fixtures.length, pageCount: 1, page: 1 }, loading: false, error: null, companions: { 1: '本:りな' }, companionError: false,
    selectionMode: selection, selectedIds: new Set(), counts: { ...starred.countStarredCustomers(customerRows.filter(c => c.is_starred)), monthlySales, matched: starred.countStarredCustomers(matching) }, countError: false, countRevision: 0,
    view, visitDay: '', visitMode, visitDate, screen, workspaceBusy, meetingMode, meetingBusy, month: '2026-10' }
  const component = loadFile('components/StaffStarsPage.tsx', {
    react: { ...React, useState: value => { const name = stateNames[stateIndex++]; return [Object.hasOwn(state, name) ? state[name] : typeof value === 'function' ? value() : value, () => {}] }, useEffect: () => {} },
    'react/jsx-runtime': jsxRuntime,
    'next/dynamic': { __esModule: true, default: loader => String(loader).includes('CastWorkspace')
      ? props => React.createElement('div', { 'data-cast-workspace': props.castIdOverride, 'data-stars-only': String(props.starsOnly), 'data-stars-list-only': String(props.starsListOnly) }, '共通キャスト⭐️リスト')
      : () => null },
    '@/lib/colors': colors, '@/lib/customerCategory': category, '@/lib/customerVisitPattern': patterns, '@/lib/dateUtils': loadFile('lib/dateUtils.ts', {}),
    '@/lib/starredCustomers': starred, '@/lib/starLog': starLogLogic,
    '@/lib/customerCastOptions': castOptionsHelper,
    '@/hooks/useCustomerListScroll': { useCustomerListScroll: () => () => {} },
    '@/hooks/useScrollTopOnMount': { useScrollTopOnMount: () => {} },
    '@/hooks/useJstToday': { useJstToday: () => '2026-10-09' }, '@/hooks/useStarLog': { useStarLog: () => logState }, '@/components/StarLogSummary': starSummary,
    '@/lib/supabase/client': { createClient: () => { throw new Error('SSR must not query DB') } },
    '@/lib/supabaseHelpers': { fetchAllPaginated: () => { throw new Error('SSR must not query DB') } },
    '@/hooks/useViewMode': { useViewMode: () => ({ isPC: pc }) },
    '@/hooks/useCustomerListActions': { useCustomerListActions: () => ({ busy: false, ToastView: null }) },
    '@/components/PageHeader': { __esModule: true, default: ({ backAction }) => React.createElement('header', { style: { height: 70, padding: '16px', boxSizing: 'border-box', background: '#fff8fa' } }, backAction, 'Éclat　⭐️のお客様（レイアウト検証データ）') },
    '@/components/BottomNav': { __esModule: true, default: () => React.createElement('footer', { style: { position: 'fixed', bottom: 0, padding: 16, width: '100%', background: '#fff8fa' } }, 'ホーム　　検索　　⭐️　　接客　　管理') },
    '@/components/CustomerActionCardShell': { __esModule: true, default: shell },
    '@/components/CompactCustomerCard': compactModule, '@/components/CustomerActivityFields': activityFields,
    '@/components/CompactListField': { __esModule: true, default: compactField },
    '@/components/StarCustomerGoals': loadGoalsFixture(fixtures, allowed, capturePrint, goalStateOverrides),
    '@/components/CustomerMeetingTable': { __esModule: true, default: props => React.createElement('div', { 'data-meeting-fixture-date': props.date }, '会議表') },
    '@/components/CustomerGoalsOverlay': { __esModule: true, default: () => null },
    '@/components/StaffStarsMenu': staffMenu,
    '@/components/StarCategoryCounts': starCategoryCounts,
    '@/components/StarCastMonthlySales': starCastMonthlySales,
    '@/components/CustomerCardIndicators': indicators,
    '@/components/CustomerVisitPatternSummary': { __esModule: true, default: patternSummary },
    '@/app/casts/[id]/customer-cards.module.css': cssModule('card'),
    './StaffStarsPage.module.css': cssModule('staff'),
  }).default
  return renderToStaticMarkup(React.createElement(component, { profile: { role: 'admin', is_owner: false, permissions: { '顧客.閲覧': allowed, '顧客.編集': allowed } } }))
}

test('本日確認の日付指定UIはPC/スマホ共通。実来店の意味と未選択/未来のエラーを明示', () => {
  for (const pc of [true, false]) {
    let exported
    const html = renderStaffFixture({ pc, visitMode: 'date', capturePrint: value => { exported = value } })
    assert.match(html, /aria-pressed="true"[^>]*>来店日を指定/)
    assert.match(html, /aria-label="来店日"[^>]*type="date"/)
    assert.match(html, /value="2026-10-03"/)
    assert.match(html, /場内指名の実来店記録がある⭐️のお客様/)
    assert.match(html, /その後の本指名・再来店も含みます/)
    assert.match(html, /当日の本指名のみ・予定は対象外/)
    assert.match(html, /実来店未登録の⭐️場内は初来店日で補完します/)
    assert.doesNotMatch(html, /aria-label="場内の経過日数"/)
    assert.match(exported.report.scopeLabel, /来店日 2026\/10\/03・⭐️場内記録・初来店日補完/)
    assert.match(renderStaffFixture({ pc, visitMode: 'date', visitDate: '' }), /role="alert"[^>]*>来店日を選んでください/)
    assert.match(renderStaffFixture({ pc, visitMode: 'date', visitDate: '2026-10-10' }), /本日以前の正しい来店日/)
  }
})

test('会議の入口と表示はPC/スマホ設定で共通。通常一覧は保持し権限と編集中の保護を維持', () => {
  for (const pc of [true, false]) {
    const normal = renderStaffFixture({ pc })
    assert.match(normal, /aria-label="⭐️の表示モード"/)
    assert.match(normal, /aria-pressed="false"[^>]*>会議モード/)
    assert.doesNotMatch(normal, /data-meeting-fixture-date/)
    const meeting = renderStaffFixture({ pc, meetingMode: true })
    assert.match(meeting, /aria-pressed="true"[^>]*>会議モード/)
    assert.match(meeting, /data-meeting-fixture-date="2026-10-03"/)
    assert.match(meeting, /<div hidden=""><div class="staff_visitFilter"/)
    assert.match(meeting, /data-customer-ledger="true"/)
    assert.match(renderStaffFixture({ pc, meetingMode: true, meetingBusy: true }), /aria-label="会議の来店日"[^>]*disabled=""/)
    assert.match(renderStaffFixture({ pc, meetingMode: true, meetingBusy: true }), /disabled=""[^>]*>通常の一覧/)
    assert.doesNotMatch(renderStaffFixture({ pc, allowed: false, meetingMode: true }), /data-meeting-fixture-date|>会議モード/)
    assert.doesNotMatch(renderStaffFixture({ pc, selectedCast: 'あかり', meetingMode: true }), /data-meeting-fixture-date|>会議モード/)
    assert.doesNotMatch(renderStaffFixture({ pc, meetingMode: true, visitDate: '2026-10-10' }), /data-meeting-fixture-date/)
    assert.match(renderStaffFixture({ pc, selection: true }), /disabled=""[^>]*>会議モード/)
  }
})

test('本日確認UI：キャスト別、PC左名簿・モバイルプルダウン・担当名', () => {
  const pc = renderStaffFixture()
  assert.match(pc, /aria-label="キャストで絞り込み"/)
  assert.match(pc, /aria-pressed="true"[^>]*><span>本日確認/)
  assert.match(pc, /本2名・場1名/)
  assert.deepEqual(starRosterBreakdowns(pc, 'sidebar').find(item => item.cast === 'あかり').categories, { '県内顧客': 0, '県外顧客': 1, '県内場内': 1, '県外場内': 0 })
  assert.match(pc, /aria-pressed="true"[^>]*>場内・対象日/)
  assert.match(pc, /aria-label="場内の経過日数"/)
  assert.match(pc, /value="lastVisitNewest" selected="">経過日数が少ない順/)
  assert.match(pc, /対象1名/)
  assert.match(pc, /1・3・6・9・12・15・18・21・24・27・30日前/)
  assert.match(pc, /<details class="staff_help"><summary>検索・並び・表示条件<\/summary>/)
  assert.match(pc, /本日確認（全キャスト）/)
  assert.match(pc, /data-goal-category="県内場内"/)
  assert.match(pc, /<h4[^>]*>担当 あかり<\/h4>/)
  assert.doesNotMatch(pc, /サンプルのお客様|とても長いお名前のお客様の表示テスト/)
  assert.match(pc, /data-goals-scope="staff"/)
  assert.doesNotMatch(pc, /6日前 ／ 場内・対象日/)
  assert.doesNotMatch(pc, /退店キャスト/)
  assert.match(pc, /aria-label="来店から6日"/)
  assert.equal((pc.match(/data-customer-ledger="true"/g) || []).length, 1)
  assert.match(pc, /class="ledger_category">県内場内/)
  const mobile = renderStaffFixture({ pc: false })
  assert.match(mobile, /class="staff_mobile"/)
  assert.match(mobile, /<option value="" selected="">本日確認・全キャスト/)
  assert.match(mobile, /あかり（対象1名）/)
  assert.match(mobile, /data-customer-ledger="true"/)
  assert.match(mobile, /data-goal-measure="sales"/)
  assert.match(mobile, /data-goal-value="actual">¥120,000/)
  assert.equal((mobile.match(/data-goal-measure="visits"/g) || []).length, 1)
  assert.doesNotMatch(mobile, /data-goal-value="actual">(?:¥1,234,567|13回)/)
  assert.doesNotMatch(mobile, /曜日別の来店実績|お連れ様：|年代未設定/)
  assert.doesNotMatch(mobile, /退店キャスト/)
  assert.match(mobile, /aria-label="来店から6日"/)
  for (const view of [pc, mobile]) {
    assert.match(view, /aria-label="ACのキャスト"/)
    assert.match(view, /<optgroup label="AC（2人）">/)
    assert.match(view, /<optgroup label="BA（1人）">/)
    const dropdown = view.slice(view.indexOf('aria-label="⭐️を表示するキャスト"'), view.indexOf('</select>'))
    assert.ok(dropdown.indexOf('value="りな"') < dropdown.indexOf('value="あかり"'))
    assert.ok(dropdown.indexOf('value="あかり"') < dropdown.indexOf('value="ゆい"'))
  }
})

test('本日確認と個人の⭐️は同じカードで対象月の売上・来店・目標・差・備考・確認ログを共有', () => {
  for (const pc of [true, false]) for (const html of [renderStaffFixture({ pc, view: 'all' }), renderActualCastStars({ pc })]) {
    assert.match(html, /data-customer-ledger="true"/)
    assert.match(html, /data-customer-swipe="true"/)
    assert.match(html, /長押しで情報/)
    assert.deepEqual([...html.matchAll(/data-goal-measure="([^"]+)"/g)].map(m => m[1]).slice(0,2), ['sales','visits'])
    for (const text of ['data-goal-value="actual">¥120,000', 'data-goal-value="target">¥300,000', 'あと¥180,000', 'data-goal-value="target">3回', 'あと2回', '月後半のお食事をご相談する', '本日確認', '記録・ログ', '最終入店']) assert.ok(html.includes(text), text)
    assert.match(html, /data-goal-value="actual">1<small[^>]*data-goal-unit="visits">回<\/small><\/strong>/)
    assert.doesNotMatch(html, /data-activity-field|card_starredPcCard|data-goal-value="actual">(?:¥1,234,567|13回)/)
  }
  assert.doesNotMatch(renderActualCastStars({ starsOnly: false }), /data-customer-ledger|log_cardTools/)
})

test('県内外の顧客・場内は両一覧の各カードで分類名を明示し、4色の指標枠を使わない', () => {
  const customerRows = [
    ['本指名', '福岡県', '県内顧客'], ['本指名', '東京都', '県外顧客'],
    ['場内', '福岡県', '県内場内'], ['場内', '北海道', '県外場内'],
  ].map(([nomination_status, region], index) => ({ ...fixtureCustomers[0], id: String(index + 301), customer_name: `分類のお客様${index}`, nomination_status, region, days: 6 }))
  for (const pc of [true, false]) for (const html of [renderStaffFixture({ pc, view: 'all', customerRows: [...customerRows].reverse() }), renderActualCastStars({ pc, starView: 'all', customerFixtures: [...customerRows].reverse() })]) {
    assert.deepEqual([...html.matchAll(/data-goal-category="([^"]+)"/g)].map(match => match[1]), ['県内顧客', '県外顧客', '県内場内', '県外場内'])
    assert.deepEqual(goalCategoryDetails(html), ['県内顧客', '県外顧客', '県内場内', '県外場内'].map(label => ({ label, open: false })))
    for (const label of ['県内顧客', '県外顧客', '県内場内', '県外場内']) {
      const section = goalCategorySection(html, label)
      assert.match(section, new RegExp(`class="ledger_category">${label}<`))
      const summary = section.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1].replace(/<[^>]+>/g, '') || ''
      assert.ok(summary.includes(label)); assert.ok(summary.includes('1名'))
    }
    assert.equal((html.match(/data-customer-ledger="true"/g) || []).length, 4)
    assert.doesNotMatch(html, /data-activity-field|aria-label="指名と地域で絞り込み"|goals_categoryMatrix|goals_categoryAll/)
  }
})

test('分類タブは初期全閉・0名は非表示。個別/全分類の開閉でも月別合計と全員の出力を変えない', () => {
  const customerRows = [
    { ...fixtureCustomers[0], id: '701', days: 6 },
    { ...fixtureCustomers[0], id: '702', days: 6 },
    { ...fixtureCustomers[0], id: '703', days: 6, nomination_status: '場内', region: '東京都' },
  ]
  for (const pc of [true, false]) for (const staff of [true, false]) {
    const render = (closedCategories, capturePrint) => staff
      ? renderStaffFixture({ pc, view: 'all', customerRows, goalStateOverrides: closedCategories === undefined ? undefined : { closedCategories }, capturePrint })
      : renderActualCastStars({ pc, starView: 'all', customerFixtures: customerRows, goalStateOverrides: closedCategories === undefined ? undefined : { closedCategories }, capturePrint })
    let all, closed, folded
    const initialHtml = render(undefined, props => { folded = props })
    assert.deepEqual(goalCategoryDetails(initialHtml), [{ label: '県内顧客', open: false }, { label: '県外場内', open: false }])
    const openedHtml = render(new Set(), props => { all = props })
    assert.deepEqual(goalCategoryDetails(openedHtml), [{ label: '県内顧客', open: true }, { label: '県外場内', open: true }])
    assert.match(goalCategorySection(openedHtml, '県内顧客'), /groupCount[^>]*>2名</)
    assert.match(goalCategorySection(openedHtml, '県外場内'), /groupCount[^>]*>1名</)
    const closedHtml = render(new Set(['県外場内']), props => { closed = props })
    assert.deepEqual(goalCategoryDetails(closedHtml), [{ label: '県内顧客', open: true }, { label: '県外場内', open: false }])
    let reclosed
    const foldedHtml = render(new Set(['県内顧客', '県外場内']), props => { reclosed = props })
    assert.ok(goalCategoryDetails(foldedHtml).every(group => !group.open))
    assert.equal(all.report.rows.length, 3)
    assert.deepEqual(closed.report, all.report); assert.deepEqual(folded.report, all.report); assert.deepEqual(reclosed.report, all.report)
    assert.equal(closed.disabled, all.disabled); assert.equal(folded.disabled, all.disabled)
    const summary = html => html.match(/class="goals_compactSummary">([\s\S]*?)<\/div>/)?.[1]
    assert.ok(summary(openedHtml)?.includes('¥360,000'))
    assert.equal(summary(initialHtml), summary(openedHtml))
    assert.equal(summary(closedHtml), summary(openedHtml)); assert.equal(summary(foldedHtml), summary(openedHtml))
  }
})

test('本日確認の月・確認者・出力も月別データを使い、累計実績を混ぜない', () => {
  let exported
  const cycle = { started_on: '2026-10-01', last_checked_on: '2026-10-09', last_checked_by: '確認担当サンプル', last_status: '返信待ち' }
  const html = renderStaffFixture({ logState: { ...emptyStarLogs(), ready: true, summaries: new Map([['3', cycle]]) }, capturePrint: props => { exported = props } })
  assert.match(html, /aria-label="目標の対象月"[^>]*value="2026-10"/)
  assert.match(html, /title="本日確認済み · 確認担当サンプル"/)
  assert.match(html, /本日確認済み/)
  assert.match(html, /<circle cx="12" cy="12" r="9"/)
  assert.doesNotMatch(html, /data-goal-value="actual">¥1,234,567|data-goal-value="actual">13回/)
  assert.equal(exported.disabled, false)
  assert.equal(exported.report.month, '2026-10')
  assert.equal(exported.report.rows.length, 1)
  assert.equal(exported.report.rows[0].castName, 'あかり')
  assert.deepEqual([exported.report.rows[0].targetSales, exported.report.rows[0].sales, exported.report.rows[0].targetVisits, exported.report.rows[0].visits, exported.report.rows[0].note], [300000, 120000, 3, 1, '月後半のお食事をご相談する'])
  assert.equal(exported.report.rows[0].checkedBy, '確認担当サンプル')
})

test('本日確認も50名を超えて連続表示し、全対象を出力。複数選択中は個別確認を止める', () => {
  const customerRows = Array.from({ length: 66 }, (_, index) => ({ ...fixtureCustomers[0], id: String(index + 401), customer_name: `連続のお客様${index}` }))
  let exported
  const html = renderStaffFixture({ view: 'all', customerRows, capturePrint: props => { exported = props } })
  const ids = [...html.matchAll(/data-customer-id="(\d+)"/g)].map(match => match[1])
  assert.equal(ids.length, 66); assert.equal(new Set(ids).size, 66)
  assert.equal(exported.report.rows.length, 66)
  assert.doesNotMatch(html, /次のページ|前のページ|class="staff_pagination"/)
  const selected = renderStaffFixture({ selection: true, logState: { ...emptyStarLogs(), ready: true } })
  assert.match(selected, /type="checkbox"/)
  const buttons = [...selected.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(match => ({ attributes: match[1], label: match[2].replace(/<[^>]+>/g, '').trim() }))
  for (const label of ['本日確認', '記録・ログ']) {
    const button = buttons.find(item => item.label === label)
    assert.ok(button, label)
    assert.match(button.attributes, /\bdisabled=""/, label)
  }
  assert.doesNotMatch(selected, /aria-label="場内のお客様の操作を表示"/)
})

test('PCの記録ボタンは日付・状況の確認と開く操作を維持し、スマホの要約は変えない', () => {
  const cycle = { started_on: null, last_checked_on: '2026-10-15', last_status: '返信待ち' }
  const html = renderToStaticMarkup(React.createElement(starSummary.StarLogCardTools, { cycle, onOpen() {} }))
  assert.match(html, /開始 —｜確認 10\/15｜返信待ち/)
  assert.match(html, /title="開始 未設定｜確認 10\/15｜返信待ち"/)
  const mobile = renderToStaticMarkup(React.createElement(starSummary.default, { cycle }))
  assert.match(mobile, />開始 未設定｜確認 10\/15｜返信待ち</)
  let stopped = false, opened = 0
  const tools = starSummary.StarLogCardTools({ cycle, onOpen() { opened++ }, disabled: true })
  const button = tools.props.children[0]
  assert.equal(button.props.disabled, true)
  button.props.onClick({ stopPropagation() { stopped = true } })
  assert.equal(stopped, true)
  assert.equal(opened, 1)
})
test('本日確認は分類を先に明示し、分類内で同じ担当の複数日数をまとめてAPI順を維持', () => {
  for (const pc of [true, false]) for (const view of ['banai', 'honshimei', 'all']) {
    const base = fixtureCustomers[2]
    const nomination_status = view === 'honshimei' ? '本指名' : '場内'
    const customerRows = [
      { ...base, id: 'mixed6', nomination_status, cast_name: 'りな', metrics: { ...base.metrics, daysSinceLastVisit: 6 } },
      { ...base, id: 'mixed1', nomination_status, cast_name: 'りな', metrics: { ...base.metrics, daysSinceLastVisit: 1 } },
      { ...base, id: 'other6', nomination_status, cast_name: 'あかり' },
      { ...base, id: 'unassigned', nomination_status, cast_name: null },
    ]
    const html = renderStaffFixture({ pc, view, customerRows })
    const categories = [...html.matchAll(/data-goal-category="([^"]+)"/g)].map(match => match[1])
    assert.deepEqual(categories, [nomination_status === '本指名' ? '県内顧客' : '県内場内'])
    const headings = [...html.matchAll(/<h4[^>]*>([^]*?)<\/h4>/g)].map(match => match[1].replace(/<[^>]+>/g, ''))
    assert.deepEqual(headings, ['担当 りな', '担当 あかり', '担当 未設定'])
    assert.deepEqual([...html.matchAll(/data-customer-id="([^"]+)"/g)].map(match => match[1]), ['mixed6', 'mixed1', 'other6', 'unassigned'])
  }
})
test('検索ページの担当プルダウンも層別で保存順を維持する', () => {
  for (const pc of [true, false]) {
    const view = renderSearchPanel(pc)
    assert.match(view, /<optgroup label="在籍 AC">/)
    assert.match(view, /<optgroup label="在籍 BA">/)
    assert.ok(view.indexOf('value="りな"') < view.indexOf('value="あかり"'))
    assert.ok(view.indexOf('value="あかり"') < view.indexOf('value="ゆい"'))
  }
})
test('経過日数は数値を強調し、本日/未記録/未来日も誤表示しない', () => {
  const render = days => renderToStaticMarkup(React.createElement(indicators.CustomerRecencyBadge, { days }))
  assert.match(render(6), /<strong>6<\/strong>/)
  assert.match(render(0), /本日来店/)
  assert.match(render(null), /来店未記録/)
  assert.match(render(NaN), /来店未記録/)
  assert.match(render(-1), /来店予定/)
  assert.doesNotMatch(render(-1), /-1/)
})
test('共通カードは星付きだけに⭐️を表示し、星なしも同じ左欄を確保。複数選択中も揃える', () => {
  const render = (isFollowUp, selectionMode) => renderToStaticMarkup(React.createElement(shell, {
    customerId: 'customer1', customerName: 'サンプル', customerRank: 'A',
    isFollowUp, selectionMode, selected: false, actionsOpen: false, canManage: true,
    onOpen() {}, onToggleSelected() {}, onToggleActions() {}, onAddFollowUp() {},
    onRemoveFollowUp() {}, onMoveToSevered() {},
  }, React.createElement('span', null, 'カード本文')))
  for (const selectionMode of [false, true]) {
    const marked = render(true, selectionMode)
    assert.equal((marked.match(/aria-label="星付きのお客様"/g) || []).length, 1)
    assert.match(marked, /class="indicators_starMarker">⭐️<\/span><div style="flex:1;min-width:0"/)
    const unmarked = render(false, selectionMode)
    assert.doesNotMatch(unmarked, /aria-label="星付きのお客様"/)
    assert.equal((unmarked.match(/class="indicators_starMarker"/g) || []).length, 1)
    assert.match(unmarked, /aria-hidden="true" class="indicators_starMarker"><\/span><div style="flex:1;min-width:0"/)
  }
  const workspace = fs.readFileSync(path.join(root, 'components/CastWorkspace.tsx'), 'utf8')
  assert.match(workspace, /<CustomerStarMarker starred=\{isFollowUp\}\/>/)
  assert.doesNotMatch(workspace, /isFollowUp && <CustomerStarMarker/)
})
test('選択キャストUI・権限なしUI・複数選択バーを検証', () => {
  const selected = renderStaffFixture({ selectedCast: 'りな' })
  assert.match(selected, /りなの⭐️のお客様/)
  assert.doesNotMatch(selected, /りな ／ 県内顧客/)
  assert.doesNotMatch(selected, /class="card_relationLabel">担当<\/span>あかり/)
  const denied = renderStaffFixture({ allowed: false })
  assert.match(denied, /権限が必要です/)
  assert.doesNotMatch(denied, /サンプルのお客様/)
  assert.match(renderStaffFixture({ selection: true }), /⭐️解除/)
})
test('本指名と全員には日数プルダウンを出さず、分類ごとの担当表示を保つ', () => {
  for (const view of ['honshimei', 'all']) {
    const html = renderStaffFixture({ view })
    assert.doesNotMatch(html, /aria-label="場内の経過日数"/)
    assert.match(html, new RegExp(`aria-pressed="true"[^>]*>${view === 'all' ? '⭐️全員' : '本指名'}`))
  }
  const all = renderStaffFixture({ view: 'all' })
  assert.equal((all.match(/data-customer-ledger="true"/g) || []).length, 3)
  assert.match(goalCategorySection(all, '県内顧客'), /<h4[^>]*>担当 りな<\/h4>/)
  assert.match(goalCategorySection(all, '県外顧客'), /<h4[^>]*>担当 あかり<\/h4>/)
  assert.match(goalCategorySection(all, '県内場内'), /<h4[^>]*>担当 あかり<\/h4>/)
  const source = fs.readFileSync(path.join(root, 'components/StaffStarsPage.tsx'), 'utf8')
  assert.match(source, /useState<StaffStarView>\('banai'\)/)
  assert.match(source, /useState<CustomerSortKey>\('lastVisitNewest'\)/)
  assert.doesNotMatch(source, /classifyCustomersTab|banaiVisitDaysOnly/)
  assert.match(source, /setView\(option.value\); setVisitDay\(''\)/)
})
test('スタッフの入口は本日確認→層別の保存順キャスト一覧、名前横は⭐️全員の人数', () => {
  for (const pc of [true, false]) {
    const menu = renderStaffFixture({ pc, screen: 'menu' })
    assert.match(menu, /1\. 本日確認/)
    assert.match(menu, /2\. キャスト別/)
    assert.doesNotMatch(menu, /class="staff_backToMenu"/)
    assert.ok(menu.indexOf('1. 本日確認') < menu.indexOf('AC'))
    assert.ok(menu.indexOf('AC') < menu.indexOf('りな'))
    assert.ok(menu.indexOf('りな') < menu.indexOf('あかり'))
    assert.ok(menu.indexOf('あかり') < menu.indexOf('BA'))
    assert.deepEqual(starRosterBreakdowns(menu, 'menu').find(item => item.cast === 'あかり').categories, { '県内顧客': 0, '県外顧客': 1, '県内場内': 1, '県外場内': 0 })
    assert.doesNotMatch(menu, /data-customer-id|退店キャスト|aria-label="場内の経過日数"/)
  }
  const source = fs.readFileSync(path.join(root, 'components/StaffStarsPage.tsx'), 'utf8')
  assert.match(source, /initialScreen = 'menu'/)
  assert.match(source, /useState<'menu' \| 'today' \| 'cast'>\(initialScreen\)/)
  assert.match(source, /if \(!canRead \|\| screen !== 'today'\) return/)
  assert.match(source, /params.set\('starredCastOrder', 'true'\)/)
  assert.doesNotMatch(source, /params.set\('starredDayOrder'/)
  assert.match(source, /setView\(name \? 'all' : 'banai'\)/)
})
test('入口とPC名簿は同じ4分類人数。C本指名・地域なし場内・別枠・0と未取得を区別', () => {
  const base = fixtureCustomers[0]
  const customerRows = [
    { ...base, id: '801', customer_rank: 'C' },
    { ...base, id: '802', nomination_status: '場内', region: null },
    { ...base, id: '803', customer_rank: '切れた' },
    { ...base, id: '804', region: null },
    { ...base, id: '805', cast_name: 'あかり', nomination_status: '場内' },
    { ...base, id: '806', cast_name: 'あかり', region: '東京都', customer_rank: 'C' },
    { ...base, id: '807', cast_name: 'あかり', is_starred: false },
  ]
  const expected = [
    { cast: 'りな', categories: { '県内顧客': 1, '県外顧客': 0, '県内場内': 0, '県外場内': 1, 'その他・地域未設定': 1, '切れたお客様': 1 } },
    { cast: 'あかり', categories: { '県内顧客': 0, '県外顧客': 1, '県内場内': 1, '県外場内': 0 } },
    { cast: 'ゆい', categories: { '県内顧客': 0, '県外顧客': 0, '県内場内': 0, '県外場内': 0 } },
  ].map(item => ({ ...item, primary: ['県内顧客', '県外顧客', '県内場内', '県外場内'], disabled: false }))
  for (const pc of [true, false]) {
    const menu = starRosterBreakdowns(renderStaffFixture({ pc, screen: 'menu', view: 'all', customerRows }), 'menu')
    const sidebar = starRosterBreakdowns(renderStaffFixture({ pc, view: 'all', customerRows }), 'sidebar')
    assert.deepEqual(menu, expected); assert.deepEqual(sidebar, expected)
    const disabled = starRosterBreakdowns(renderStaffFixture({ pc, screen: 'menu', view: 'all', customerRows, workspaceBusy: true }), 'menu')
    assert.ok(disabled.every(item => item.disabled))
  }
  const unknown = renderToStaticMarkup(React.createElement(starCategoryCounts.default, { castName: '未取得' }))
  assert.equal((unknown.match(/data-count="unknown"/g) || []).length, 4)
  assert.doesNotMatch(unknown, /data-count="0"/)
})
test('入口・左名簿の当月売上は同じ金額と月。0円と未取得を区別し人数・分類を保持', () => {
  const monthlySales = { month: '2026-11', total: 1234567, byCast: { 'りな': 1234567, 'あかり': 0 } }
  for (const pc of [true, false]) {
    for (const screen of ['menu', 'today', 'cast']) {
      const html = renderStaffFixture({ pc, screen, monthlySales, selectedCast: screen === 'cast' ? 'りな' : '' })
      assert.match(html, /data-star-month-sales="りな" data-month="2026-11" data-sales="1234567"/)
      assert.match(html, /11月売上/); assert.match(html, /¥1,234,567/)
      assert.match(html, /data-star-month-sales="あかり" data-month="2026-11" data-sales="0"/)
      assert.match(html, /data-star-month-sales="ゆい" data-month="2026-11" data-sales="0"/)
      assert.match(html, /県内顧客/); assert.match(html, /県外場内/)
    }
  }
  const render = counts => renderToStaticMarkup(React.createElement(starCastMonthlySales.default, { counts, castName: 'りな' }))
  for (const counts of [null, {}, { monthlySales: { month: 'bad', byCast: { 'りな': 100 } } }, { monthlySales: { month: '2026-11', byCast: { 'りな': NaN } } }]) {
    const unknown = render(counts)
    assert.match(unknown, /data-sales="unknown"/); assert.doesNotMatch(unknown, /¥0|¥100/)
  }
  assert.match(render({ monthlySales: { month: '2026-11', byCast: {} } }), /¥0/)
})
test('スタッフの個人表示は本人と同じCastWorkspaceを選択したIDで再利用し、旧3切替と全体検索を使わない', () => {
  for (const pc of [true, false]) {
    const html = renderStaffFixture({ pc, selectedCast: 'りな' })
    assert.match(html, /data-cast-workspace="cast1" data-stars-only="true" data-stars-list-only="true"/)
    assert.match(html, /りなの⭐️のお客様/)
    assert.doesNotMatch(html, /aria-label="⭐️の表示対象"|aria-label="場内の経過日数"|この条件に合う⭐️/)
    assert.match(html, /分類別の内訳は⭐️全員分/)
    assert.doesNotMatch(renderStaffFixture({ pc, selectedCast: 'りな', allowed: false }), /data-cast-workspace/)
    const missing = renderStaffFixture({ pc, selectedCast: '存在しないキャスト' })
    assert.match(missing, /キャストを選び直してください/)
    assert.doesNotMatch(missing, /data-cast-workspace/)
  }
  const staff = fs.readFileSync(path.join(root, 'components/StaffStarsPage.tsx'), 'utf8')
  const home = fs.readFileSync(path.join(root, 'components/CastHomePage.tsx'), 'utf8')
  assert.match(staff, /import\('@\/components\/CastWorkspace'\)/)
  assert.match(staff, /key=\{selectedCast.id\} castIdOverride=\{selectedCast.id\} starsOnly starsListOnly/)
  assert.match(home, /<CastWorkspace key=\{me.id\} castIdOverride=\{me.id\} starsOnly=\{starsOnly\}/)
  assert.match(staff, /if \(!canRead \|\| screen !== 'today'\) return/)
})
test('個人リストの保存中はPC名簿・スマホプルダウン・入口へ戻る操作を止め、保存後は人数を更新', () => {
  for (const pc of [true, false]) {
    const html = renderStaffFixture({ pc, selectedCast: 'りな', workspaceBusy: true })
    assert.match(html, /class="staff_backToMenu" disabled=""/)
    for (const screen of ['today', 'cast']) {
      const ready = renderStaffFixture({ pc, screen, selectedCast: screen === 'cast' ? 'りな' : '' })
      const label = screen === 'cast' ? '← キャスト一覧に戻る' : '← 一覧に戻る'
      assert.match(ready, new RegExp(`<header[^>]*><button type="button" class="staff_backToMenu">${label}</button>`))
    }
    assert.match(html, /aria-label="⭐️を表示するキャスト" disabled=""/)
    assert.match(html, /data-star-cast="りな" aria-pressed="true" disabled=""/)
  }
  const staff = fs.readFileSync(path.join(root, 'components/StaffStarsPage.tsx'), 'utf8')
  const cast = fs.readFileSync(path.join(root, 'components/CastWorkspace.tsx'), 'utf8')
  assert.match(staff, /onCustomerListChanged=\{refreshStaffCounts\} onBusyChange=\{setWorkspaceBusy\}/)
  assert.match(staff, /const refreshStaffCounts = useCallback\(\(\) => setCountRevision/)
  assert.match(cast, /onCustomerListChanged\?\.\(\)/)
  assert.match(cast, /onBusyChange\?\.\(bulkActionBusy\)/)
  assert.match(cast, /viewer.role === 'cast' && viewer.id !== castId/)
  assert.match(cast, /setCanManageCustomers\(viewer.role === 'cast' \|\| viewer.is_owner === true \|\| viewer.permissions\?\.\['顧客.編集'\] === true\)/)
  assert.match(cast, /\.eq\('cast_name', castData.cast_name\)/)
  assert.match(cast, /const isStarsListEmbed = starsOnly && starsListOnly/)
  assert.match(cast, /!isStarsListEmbed && <>/)
})
test('キャスト本日連絡と全員の切替UIは人数付き。⭐️なし/切れたは本日連絡に入らない', () => {
  for (const value of ['today', 'all']) {
    const html = renderToStaticMarkup(React.createElement(castStarSwitch.default, { value, todayCount: 3, todayBreakdown: { honshimei: 1, banai: 2 }, totalCount: 9, disabled: false, onChange() {} }))
    assert.match(html, /本日連絡のお客様（3名）/)
    assert.match(html, /⭐️全員表示（9名）/)
    assert.match(html, /上限なし/)
    assert.match(html, /本指名は1日前と3の倍数日前（上限なし）/)
    assert.equal((html.match(/aria-pressed="true"/g) || []).length, 1)
    if (value === 'today') assert.match(html, /場2名・本1名を指名別・地域別に表示（⭐️付きのみ）/)
    else assert.doesNotMatch(html, /aria-label="本日連絡の内訳"/)
  }
  const source = fs.readFileSync(path.join(root, 'components/CastWorkspace.tsx'), 'utf8')
  const start = source.indexOf('const customerSearchNeedle =')
  const scope = source.slice(start, source.indexOf('const sourceOrder =', start))
  const date = days => { const value = new Date('2026-10-15T00:00:00Z'); value.setUTCDate(value.getUTCDate() - days); return value.toISOString().slice(0, 10) }
  const customers = [
    { id: '1', nomination_status: '本指名', region: '福岡県', customer_rank: 'C' },
    { id: '2', nomination_status: '場内', region: '東京都' },
    { id: '3', nomination_status: '本指名', region: null },
    { id: '4', nomination_status: '本指名', region: '福岡県', customer_rank: '切れた' },
    { id: '5', nomination_status: '本指名', region: '福岡県' },
    { id: '6', nomination_status: '本指名', region: '福岡県' },
    { id: '7', nomination_status: '場内', region: '福岡県' },
    { id: '8', nomination_status: '場内', region: '福岡県' },
    { id: '9', nomination_status: '場内', region: '福岡県' },
    { id: '10', nomination_status: '場内', region: '福岡県' },
  ]
  const bindings = { customers, followUpCustomerIds: new Set(['1', '2', '3', '4', '6', '8', '9', '10']), lastVisitDateMap: new Map([['1', date(33)], ['2', date(1)], ['3', date(999)], ['4', date(3)], ['5', date(3)], ['6', date(32)], ['7', date(30)], ['8', date(30)], ['9', date(33)], ['10', date(2)]]), customerSearchQuery: '', normalizeCustomerSearchText: value => (value ?? '').toLowerCase(), bottleSearchTextMap: new Map(), starsOnly: true, starView: 'today', castId: 'own', custMetaCastId: 'own', custExtrasLoaded: true, custExtrasError: false, starToday: '2026-10-15', ...starred, classifyCastCustomersTab: category.classifyCastCustomersTab }
  bindings.starLogs = emptyStarLogs()
  Object.assign(bindings, starFollowUpLogic)
  bindings.matchesStarCheck = starLogLogic.matchesStarCheck
  const code = ts.transpileModule(`function Fixture({${Object.keys(bindings).join(',')}}){${scope}; return {scopedCustomers,contactReady,byCategory,todayContactCounts};}`, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const fixture = vm.runInThisContext(`(function(){${code};return Fixture;})`)()
  const daily = fixture(bindings)
  assert.deepEqual(daily.scopedCustomers.map(c => c.id), ['1', '2', '3', '8'])
  assert.deepEqual(daily.todayContactCounts, { honshimei: 2, banai: 2 })
  assert.deepEqual([...daily.byCategory.keys()], ['本指名（県内顧客）', '場内・対象日（県外）', '本指名（その他）', '場内・対象日（県内）'])
  assert.deepEqual([...daily.byCategory.values()].flat().map(c => c.id).sort(), ['1', '2', '3', '8'])
  assert.deepEqual(fixture({ ...bindings, starView: 'all' }).scopedCustomers.map(c => c.id), ['1', '2', '3', '4', '6', '8', '9', '10'])
  assert.equal(fixture({ ...bindings, custExtrasError: true, custMetaCastId: null }).contactReady, false)
  assert.equal(fixture({ ...bindings, custMetaCastId: null }).scopedCustomers.length, 0)
  assert.equal(fixture({ ...bindings, custExtrasLoaded: false }).scopedCustomers.length, 4)
  assert.equal(fixture({ ...bindings, custExtrasError: true }).scopedCustomers.length, 4)
  assert.equal(fixture({ ...bindings, custMetaCastId: null }).todayContactCounts, null)
  assert.equal(fixture({ ...bindings, castId: 'other' }).scopedCustomers.length, 0)
  assert.equal(fixture({ ...bindings, starsOnly: false }).scopedCustomers.length, customers.length)
  assert.match(source, /来店日数を確認中/)
  assert.match(source, /来店情報を取得できませんでした/)
})

// ローカルで固定データのPC/スマホレイアウトだけを目視確認する任意モード。
if (process.argv.includes('--preview') || process.argv.includes('--render-layouts')) {
  const { createServer } = await import('node:http')
  const css = [
    ['app/casts/[id]/customer-cards.module.css', 'card'],
    ['components/StaffStarsPage.module.css', 'staff'],
    ['components/StarCategoryCounts.module.css', 'starcounts'],
    ['components/CustomerVisitPatternSummary.module.css', 'pattern'],
    ['components/CustomerCardIndicators.module.css', 'indicators'],
    ['components/CompactCustomerCard.module.css', 'compact'],
    ['components/CustomerActivityFields.module.css', 'activity'],
    ['components/StarCustomerGoals.module.css', 'goals'],
    ['components/CustomerGoalLedgerRow.module.css', 'ledger'],
    ['components/CustomerGoalsExport.module.css', 'export'],
    ['components/CustomerCardPreview.module.css', 'preview'],
    ['components/CustomerActionCardShell.module.css', 'shell'],
    ['components/CompactListField.module.css', 'field'],
    ['components/StarLog.module.css', 'log'],
  ].map(([file, prefix]) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\.([a-zA-Z][\w-]*)/g, (_, name) => '.' + prefix + '_' + name)).join('\n')
  const serveLayout = (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    const compactList = [
      { customerName: 'サンプルのお客様', customerRank: 'S', averageSpend: 122000, totalSales: 1220000, daysSinceLast: 44, preview: { visitCount: 10 } },
      { customerName: 'とても長いお名前のお客様の表示テスト', customerRank: 'A', averageSpend: 116000, totalSales: 3140000, daysSinceLast: 15, noReply: true, preview: { visitCount: 27 } },
      { customerName: '場内のお客様', customerRank: 'B', nomination: '場内', averageSpend: 0, totalSales: 0, daysSinceLast: 6, preview: { visitCount: 1 } },
      { customerName: '県外のお客様', customerRank: 'A', averageSpend: 77000, totalSales: 1160000, daysSinceLast: 70, isFollowUp: false, preview: { visitCount: 15 } },
      { customerName: '今日のお客様', customerRank: 'B', averageSpend: 113000, totalSales: 790000, daysSinceLast: 0, preview: { visitCount: 7 } },
      { customerName: '未登録のお客様', customerRank: null, averageSpend: 0, totalSales: 0, daysSinceLast: null, isFollowUp: false, preview: { visitCount: 0 } },
    ].map(renderCompactFixture).join('')
    const logState = { ...emptyStarLogs(), ready: true, summaries: new Map(['1','2','3','101','102','103','107','108','109'].map(id => [id, { customer_id: id, started_on: id === '1' ? null : '2026-10-01', last_checked_on: '2026-10-15', last_status: id === '2' ? '来店予定' : '返信待ち' }])) }
    const content = url.searchParams.has('same-cast')
      ? `<main style="padding:12px;max-width:1100px;margin:auto"><header style="font-size:12px;padding-bottom:12px">${url.searchParams.has('self') ? 'キャスト本人' : 'スタッフの個人表示'}・同じ実コンポーネント（架空データ）</header>${renderActualCastStars({ pc: !url.searchParams.has('mobile'), embedded: !url.searchParams.has('self'), starView: url.searchParams.has('all') ? 'all' : 'today', canManage: !url.searchParams.has('readonly'), logState })}</main>`
      : url.searchParams.has('navigation')
      ? `<main style="background:#fff9fa;min-height:100vh"><p style="padding:0 16px;font-size:11px">キャスト一覧の切替（固定テストデータ）</p>${renderRosterModes(url.searchParams.has('pc'))}<p style="padding:24px 16px 0;font-size:11px">キャストページの上部（固定テストデータ）</p>${renderWorkspaceChrome(url.searchParams.has('pc'))}</main>`
      : url.searchParams.has('workspace')
      ? `${renderWorkspaceChrome()}<main style="padding:4px 16px 90px;background:#fff9fa">${renderWorkspaceSort()}<p style="font-size:10px;color:#6b5060">固定テストデータ · 長押しはカード情報のみ</p><p style="font-size:11px;color:#e8879a">▼ 県内顧客 — 17人</p><div>${compactList}</div></main>`
      : url.searchParams.has('search')
      ? `<main style="max-width:420px;margin:auto;padding:12px;background:#fff8fa"><header style="height:50px;font-size:14px">Éclat · 検索（固定データ）</header><section style="border:1px solid #f0dde2;border-radius:16px;padding:10px 12px;background:#fff">${renderSearchPanel()}</section><div style="margin-top:12px">${compactList}</div></main>`
      : url.searchParams.has('cards')
      ? `<main style="padding:18px 12px;background:#fff8fa;min-height:100vh"><h1 style="font-size:18px;margin:0 0 8px">スマホのお客様一覧</h1><p style="font-size:11px;color:#6e4c59;margin:0 0 16px">固定テストデータ · 長押し・「情報」でカード情報を表示</p><div style="display:grid;gap:5px">${compactList}</div></main>`
      : renderStaffFixture({ pc: !url.searchParams.has('mobile'), selectedCast: url.searchParams.get('cast') || '', view: url.searchParams.has('all') ? 'all' : 'banai', logState })
    response.end(`<!doctype html><html lang="ja"><meta name="viewport" content="width=device-width,initial-scale=1"><title>スタッフ⭐️ UI検証（固定データ）</title><style>body{margin:0;font-family:system-ui,sans-serif}*{box-sizing:border-box}@media(max-width:767px){input,textarea,select{font-size:16px!important}}${css}</style>${content}</html>`)
  }
  if (process.argv.includes('--render-layouts')) {
    const directory = path.join(root, '.test-dist/metric-panels')
    fs.mkdirSync(directory, { recursive: true })
    for (const [name, query] of [['daily-mobile','?mobile'],['daily-desktop',''],['goals-mobile','?same-cast&mobile&all'],['goals-desktop','?same-cast&all']]) {
      serveLayout({ url: '/' + query }, { setHeader() {}, end(html) { fs.writeFileSync(path.join(directory,name+'.html'),html) } })
    }
    process.stdout.write('Static layout fixtures: ' + directory + '\n')
  } else createServer(serveLayout).listen(6113, '127.0.0.1', () => { process.stdout.write('Layout fixture: http://127.0.0.1:6113 (mobile: ?mobile)\n') })
}
