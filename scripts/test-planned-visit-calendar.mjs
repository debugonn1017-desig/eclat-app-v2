import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

function load(path, mocks = {}, globals = {}) {
  const source = fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  vm.runInNewContext(outputText, {
    exports,
    require(name) {
      assert.ok(Object.hasOwn(mocks, name), `Unexpected route import: ${name}`)
      return mocks[name]
    },
    ...globals,
  }, { filename: path })
  return exports
}

const goalHelpers = load('lib/starCustomerGoals.ts')
const staff = { id: 'staff', role: 'admin', is_owner: false }
const cast = { id: 'cast-a', role: 'cast', cast_name: '担当A' }
const calendarPath = '?calendar=1&month=2026-12'
const beforeCutoff = '2026-12-02T18:59:59Z'
const afterCutoff = '2026-12-02T19:00:00Z'

function plan(id, overrides = {}) {
  return {
    id, customer_id: 500, cast_id: cast.id, planned_date: '2026-12-03',
    planned_time: '21:30', party_size: 2, has_douhan: true, memo: '予定のメモ', status: '予定',
    customers: { customer_name: 'テスト顧客', cast_name: '担当A' },
    ...overrides,
  }
}

function fixture({ profile = staff, canView = true, rows = [], now = beforeCutoff, dbError = null } = {}) {
  const permissions = []
  const cursors = []
  let tableQueries = 0

  function from(table) {
    tableQueries++
    assert.equal(table, 'planned_visits')
    let matching = rows.slice()
    let fields = []
    const value = (row, column) => column.split('.').reduce((data, key) => data?.[key], row)
    const query = {
      select(columns) {
        const [planFields, customerFields] = columns.split(',customers!inner(')
        assert.equal(customerFields, 'customer_name,cast_name)')
        fields = [...planFields.split(','), 'customers']
        return this
      },
      eq(column, expected) { matching = matching.filter(row => value(row, column) === expected); return this },
      gte(column, expected) { matching = matching.filter(row => value(row, column) >= expected); return this },
      lt(column, expected) { matching = matching.filter(row => value(row, column) < expected); return this },
      gt(column, expected) { cursors.push(expected); matching = matching.filter(row => value(row, column) > expected); return this },
      order(column) { matching.sort((a, b) => value(a, column) > value(b, column) ? 1 : -1); return this },
      limit(count) { assert.equal(count, 200); matching = matching.slice(0, count); return this },
      update() { assert.fail('Opening the calendar must not update expired plans') },
      then(resolve) {
        const data = dbError ? null : matching.map(row => Object.fromEntries(fields.map(key => [key, row[key]])))
        return Promise.resolve({ data, error: dbError }).then(resolve)
      },
    }
    return query
  }

  const { GET } = load('app/api/planned-visits/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/auth': {
      requireUser: async () => {
        if (!profile) throw new Error('UNAUTHENTICATED')
        return profile
      },
      checkPermission: async permission => { permissions.push(permission); return canView },
    },
    '@/lib/supabase/server': { createClient: async () => ({ from }) },
    '@/lib/starCustomerGoals': goalHelpers,
  }, { Date: class extends Date { static now() { return Date.parse(now) } }, Error, URL })

  return {
    read: (path = calendarPath) => GET(new Request(`https://eclat.test/api/planned-visits${path}`)),
    cursors,
    permissions,
    get tableQueries() { return tableQueries },
  }
}

test('staff sees all pending plans for the month, with the current customer assignment', async () => {
  const current = { customer_name: 'テスト顧客', cast_name: '現在の担当' }
  const env = fixture({ rows: [
    plan(1, { customers: current, cast_id: 'old-cast' }),
    plan(2, { customers: [current], cast_id: 'old-cast', planned_time: null, party_size: null, has_douhan: null, memo: null }),
    plan(3, { planned_date: '2026-12-01' }),
    plan(4, { status: '来店済み' }),
    plan(5, { status: 'キャンセル' }),
    plan(6, { planned_date: '2027-01-01' }),
  ] })
  const response = await env.read()
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control') ?? '', /no-store/)
  assert.deepEqual(env.permissions, ['顧客.閲覧'])
  const data = await response.json()
  assert.equal(data.length, 2)
  const first = data.find(row => String(row.id) === '1')
  const second = data.find(row => String(row.id) === '2')
  assert.ok(first && second)
  assert.deepEqual(first, {
    id: first.id, customer_id: '500', ...current, planned_date: '2026-12-03',
    planned_time: '21:30', party_size: 2, has_douhan: true, memo: '予定のメモ',
  })
  assert.equal(second.cast_name, current.cast_name)
  assert.equal(second.planned_time, null)
  assert.equal(second.party_size, null)
  assert.equal(second.has_douhan, null)
  assert.equal(second.memo, null)
})

test('owner pages through more than 200 plans and applies the JST 04:00 cutover', async () => {
  const rows = Array.from({ length: 201 }, (_, index) => plan(index + 1, { planned_date: '2026-12-02' }))
  const profile = { ...staff, is_owner: true }
  const before = fixture({ profile, canView: false, rows })
  const after = fixture({ profile, canView: false, rows, now: afterCutoff })
  const beforeResponse = await before.read()
  assert.equal(beforeResponse.status, 200)
  const data = await beforeResponse.json()
  assert.equal(data.length, 201)
  assert.equal(new Set(data.map(row => String(row.id))).size, 201)
  assert.ok(before.cursors.some(cursor => Number(cursor) === 200))
  assert.deepEqual(before.permissions, [])
  const afterResponse = await after.read()
  assert.equal(afterResponse.status, 200)
  assert.deepEqual(await afterResponse.json(), [])
  assert.ok(rows.every(row => row.status === '予定'))
})

test('cast accounts cannot open the calendar, even with a matching pending plan', async () => {
  for (const profile of [cast, { ...cast, cast_name: null }, { ...cast, is_owner: true }]) {
    const env = fixture({ profile, rows: [plan(1)] })
    assert.equal((await env.read()).status, 403)
    assert.equal(env.tableQueries, 0)
  }
})

test('calendar rejects wrong filters, unauthenticated or forbidden users, and reports read errors', async () => {
  for (const [caseOptions, path, code] of [
    [{ profile: null }, calendarPath, 401],
    [{ canView: false }, calendarPath, 403],
    [{}, '?calendar=1', 400],
    [{}, '?calendar=1&month=2026-13', 400],
    [{}, `${calendarPath}&customer_id=500`, 400],
    [{}, `${calendarPath}&customer_id=`, 400],
    [{}, `${calendarPath}&cast_id=cast-a`, 400],
  ]) {
    const env = fixture(caseOptions)
    assert.equal((await env.read(path)).status, code, path)
    assert.equal(env.tableQueries, 0, path)
  }
  const failed = fixture({ dbError: { message: 'read failed' } })
  assert.equal((await failed.read()).status, 500)
})
