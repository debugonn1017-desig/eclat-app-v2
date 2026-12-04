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
const cast = { id: '11111111-1111-4111-8111-111111111111', role: 'cast', cast_name: '担当A', is_active: true }
const calendarPath = '?calendar=1&month=2026-12'
const beforeCutoff = '2026-12-02T18:59:59Z'
const afterCutoff = '2026-12-02T19:00:00Z'
const initialVersion = '2026-12-02T12:00:00.000001+00:00'

function plan(id, overrides = {}) {
  return {
    id, customer_id: 500, cast_id: cast.id, planned_date: '2026-12-03',
    planned_time: '21:30', party_size: 2, has_douhan: true, has_vip_room: false, memo: '予定のメモ', status: '予定',
    visit_id: null, group_id: null, updated_at: initialVersion,
    customers: { customer_name: 'テスト顧客', cast_name: '担当A' },
    ...overrides,
  }
}

function fixture({
  profile = staff, canView = true, canEdit = true, rows = [], now = beforeCutoff, dbError = null,
  customer = { id: 500, cast_name: cast.cast_name }, assignedCast = cast,
} = {}) {
  const permissions = []
  const cursors = []
  const inserts = []
  const updates = []
  let tableQueries = 0

  function from(table) {
    tableQueries++
    if (table === 'customers' || table === 'profiles') {
      let row = table === 'customers' ? customer : assignedCast
      return {
        select(columns) { assert.equal(columns, 'cast_name'); return this },
        eq(column, expected) { if (row?.[column] !== expected) row = null; return this },
        async maybeSingle() { return { data: row, error: null } },
        single() { return this.maybeSingle() },
      }
    }
    assert.equal(table, 'planned_visits')
    let matching = rows.slice()
    let fields = []
    let inserted = null
    let updatePayload = null
    const value = (row, column) => column.split('.').reduce((data, key) => data?.[key], row)
    const query = {
      select(columns) {
        if (inserted || updatePayload) return this
        if (columns === 'customer_id, customers!inner(cast_name)') {
          fields = ['customer_id', 'customers']
        } else {
          const [planFieldsWithGroup, customerFields] = columns.split(',customers!inner(')
          const [planFields, groupFields] = planFieldsWithGroup.split(',group:')
          assert.equal(customerFields, 'customer_name,cast_name)')
          fields = [...planFields.split(','), 'customers']
          if (groupFields) {
            assert.equal(groupFields, 'planned_visit_groups!planned_visits_group_id_fkey(id,party_size,updated_at)')
            fields.push('group')
          }
        }
        return this
      },
      eq(column, expected) { matching = matching.filter(row => value(row, column) === expected); return this },
      is(column, expected) { matching = matching.filter(row => value(row, column) === expected); return this },
      gte(column, expected) { matching = matching.filter(row => value(row, column) >= expected); return this },
      lt(column, expected) { matching = matching.filter(row => value(row, column) < expected); return this },
      gt(column, expected) { cursors.push(expected); matching = matching.filter(row => value(row, column) > expected); return this },
      order(column) { matching.sort((a, b) => value(a, column) > value(b, column) ? 1 : -1); return this },
      limit(count) { assert.equal(count, 200); matching = matching.slice(0, count); return this },
      update(payload) { updatePayload = Object.fromEntries(Object.entries(payload)); return this },
      insert(values) {
        assert.equal(values.length, 1)
        inserted = Object.fromEntries(Object.entries(values[0]))
        inserts.push(inserted)
        return this
      },
      async single() {
        if (inserted) return { data: { id: 880, ...inserted }, error: null }
        return this.maybeSingle()
      },
      async maybeSingle() {
        if (dbError) return { data: null, error: dbError }
        const row = matching[0]
        if (!row) return { data: null, error: null }
        assert.equal(matching.length, 1)
        if (!updatePayload) return { data: row, error: null }
        Object.assign(row, updatePayload)
        updates.push(updatePayload)
        return { data: row, error: null }
      },
      then(resolve) {
        assert.equal(updatePayload, null, 'Opening the calendar must not update expired plans')
        const data = dbError ? null : matching.map(row => Object.fromEntries(fields.map(key => [key, row[key]])))
        return Promise.resolve({ data, error: dbError }).then(resolve)
      },
    }
    return query
  }

  class FixedDate extends Date {
    constructor(...values) { super(...(values.length ? values : [now])) }
    static now() { return Date.parse(now) }
  }
  const globals = { Date: FixedDate, Error, URL }
  const dateUtils = load('lib/dateUtils.ts', {}, globals)
  const calendarHelpers = load('lib/plannedVisitCalendar.ts', {
    '@/lib/dateUtils': dateUtils,
    '@/lib/starCustomerGoals': goalHelpers,
  }, globals)
  const mocks = {
    'next/server': { NextResponse: Response },
    '@/lib/auth': {
      requireUser: async () => {
        if (!profile) throw new Error('UNAUTHENTICATED')
        return profile
      },
      checkPermission: async permission => {
        permissions.push(permission)
        return permission === '顧客.編集' ? canEdit : canView
      },
    },
    '@/lib/supabase/server': { createClient: async () => ({ from }) },
    '@/lib/starCustomerGoals': goalHelpers,
    '@/lib/dateUtils': dateUtils,
    '@/lib/plannedVisitCalendar': calendarHelpers,
  }
  const { GET, POST } = load('app/api/planned-visits/route.ts', mocks, globals)
  const { PATCH } = load('app/api/planned-visits/[id]/route.ts', mocks, globals)

  return {
    read: (path = calendarPath) => GET(new Request(`https://eclat.test/api/planned-visits${path}`)),
    post: (body, path = '?calendar=1') => POST(new Request(`https://eclat.test/api/planned-visits${path}`, {
      method: 'POST', body: JSON.stringify(body),
    })),
    patch: (body, id = '1', path = '?calendar=1') => PATCH(new Request(`https://eclat.test/api/planned-visits/${id}${path}`, {
      method: 'PATCH', body: JSON.stringify(body),
    }), { params: Promise.resolve({ id }) }),
    cursors,
    inserts,
    updates,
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
    planned_time: '21:30', party_size: 2, has_douhan: true, has_vip_room: false, memo: '予定のメモ', updated_at: initialVersion,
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

test('calendar group includes active members across pages and preserves each cast assignment', async () => {
  const group = { id: '7cef0025-ecc1-4309-8c2e-aebc29208030', party_size: 4, updated_at: initialVersion }
  const rows = Array.from({ length: 202 }, (_, index) => plan(index + 1))
  Object.assign(rows[0], { group_id: group.id, group })
  Object.assign(rows[200], {
    group_id: group.id, group: [group], customer_id: 501, has_vip_room: true,
    customers: { customer_name: '別のお客様', cast_name: '担当B' },
  })
  Object.assign(rows[201], { group_id: group.id, group, status: 'キャンセル' })
  const response = await fixture({ rows }).read()
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.length, 201)
  assert.deepEqual(data[200].group, data[0].group)
  assert.equal(data[0].group.party_size, 4)
  assert.equal(data[0].group.updated_at, initialVersion)
  assert.deepEqual(data[0].group.members.map(({ id, cast_name, has_vip_room }) => [id, cast_name, has_vip_room]),
    [[1, '担当A', false], [201, '担当B', true]])
  assert.equal(data[1].group, undefined)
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

const planInput = {
  customer_id: '500', cast_id: cast.id, planned_date: '2026-12-03', planned_time: '21:30',
  party_size: 2, has_douhan: true, memo: ' 予定のメモ\n連絡済み  ',
}

test('calendar registration saves only an ordinary pending plan for the current active cast', async () => {
  const env = fixture()
  const result = await env.post({ ...planInput, status: '来店済み', visit_id: 3 })
  assert.equal(result.status, 201)
  const expected = { ...planInput, customer_id: 500, has_vip_room: false, memo: '予定のメモ\n連絡済み', status: '予定' }
  assert.deepEqual(await result.json(), { id: 880, ...expected })
  assert.deepEqual(env.inserts, [expected])
  assert.deepEqual(env.permissions, ['顧客.閲覧', '顧客.編集'])

  const owner = fixture({ profile: { ...staff, is_owner: true }, canView: false, canEdit: false })
  const response = await owner.post({ ...planInput, customer_id: 500, planned_time: null, party_size: null, has_douhan: false, memo: ' ' })
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { ...expected, id: 880, planned_time: null, party_size: null, has_douhan: false, memo: null })
  assert.deepEqual(owner.permissions, [])
})

test('calendar registration requires both staff permissions and rejects stale customer assignment', async () => {
  for (const options of [{ profile: cast }, { profile: { ...cast, is_owner: true } }, { canEdit: false }, { canView: false }]) {
    const env = fixture(options)
    assert.equal((await env.post(planInput)).status, 403)
    assert.equal(env.tableQueries, 0)
    assert.deepEqual(env.inserts, [])
  }
  assert.equal((await fixture({ profile: null }).post(planInput)).status, 401)

  for (const options of [{ customer: { id: 500, cast_name: '別の担当' } }, { assignedCast: { ...cast, is_active: false } }]) {
    const env = fixture(options)
    assert.equal((await env.post(planInput)).status, 409)
    assert.deepEqual(env.inserts, [])
  }
  assert.equal((await fixture({ customer: null }).post(planInput)).status, 404)
})

test('calendar registration validates input before database work and follows the 04:00 business date', async () => {
  const env = fixture()
  for (const invalid of [
    { customer_id: '5e2' }, { customer_id: Number.MAX_SAFE_INTEGER + 1 }, { cast_id: 'bad-id' },
    { planned_date: '2026-12-01' }, { planned_date: '2027-02-29' }, { planned_time: '24:00' },
    { party_size: 0 }, { party_size: 1000 }, { party_size: 1.5 }, { party_size: '2' },
    { has_douhan: 'true' }, { has_vip_room: 'true' }, { memo: '字'.repeat(2001) },
  ]) {
    assert.equal((await env.post({ ...planInput, ...invalid })).status, 400, JSON.stringify(Object.keys(invalid)))
  }
  assert.equal(env.tableQueries, 0)
  assert.deepEqual(env.inserts, [])

  const sameBusinessDay = { ...planInput, planned_date: '2026-12-02', party_size: 999 }
  assert.equal((await fixture().post(sameBusinessDay)).status, 201)
  assert.equal((await fixture({ now: afterCutoff }).post(sameBusinessDay)).status, 400)
})

test('the existing registration path still works for a cast customer', async () => {
  const env = fixture({ profile: cast })
  const response = await env.post({ ...planInput, planned_date: '2026-12-01', party_size: '2' }, '')
  assert.equal(response.status, 201)
  assert.deepEqual(env.inserts, [{
    ...planInput, customer_id: 500, planned_date: '2026-12-01', party_size: 2, has_vip_room: false, status: '予定',
  }])
  assert.deepEqual(env.permissions, [])
})

test('an imported planned visit can be edited and then cancelled in place', async () => {
  const imported = plan(1, { memo: 'TimeTree取込のメモ', cast_id: 'former-cast', has_douhan: null, created_at: initialVersion })
  const other = plan(2)
  const env = fixture({ rows: [imported, other] })
  const visible = await (await env.read()).json()
  const updated = await env.patch({
    expected_updated_at: visible[0].updated_at, planned_date: '2026-12-13', planned_time: '22:15',
    party_size: 5, memo: '  変更済み  ',
  })
  assert.equal(updated.status, 200)
  const saved = await updated.json()
  assert.notEqual(saved.updated_at, initialVersion)
  assert.deepEqual(env.updates[0], {
    planned_date: '2026-12-13', planned_time: '22:15', party_size: 5, memo: '変更済み', updated_at: saved.updated_at,
  })
  assert.equal(saved.id, 1)
  assert.equal(saved.customer_id, imported.customer_id)
  assert.equal(saved.cast_id, 'former-cast')
  assert.equal(saved.created_at, initialVersion)
  assert.equal(saved.has_douhan, null)
  assert.equal(saved.status, '予定')
  assert.equal(saved.visit_id, null)
  assert.equal(other.updated_at, initialVersion)
  assert.equal((await env.patch({ status: 'キャンセル', expected_updated_at: initialVersion })).status, 409)

  const cancelled = await env.patch({ status: 'キャンセル', expected_updated_at: saved.updated_at })
  assert.equal(cancelled.status, 200)
  const cancellation = await cancelled.json()
  assert.ok(Date.parse(cancellation.updated_at) > Date.parse(saved.updated_at))
  assert.deepEqual(cancellation, { ...saved, status: 'キャンセル', updated_at: cancellation.updated_at })
  assert.deepEqual(env.updates[1], { status: 'キャンセル', updated_at: cancellation.updated_at })
  assert.deepEqual((await (await env.read()).json()).map(row => row.id), [2])
  assert.deepEqual(env.inserts, [])
})

test('both flags can be saved together and VIP can be cleared without clearing douhan', async () => {
  for (const path of ['', '?calendar=1']) {
    const env = fixture({ rows: [plan(1, { has_vip_room: true })] })
    const created = await env.post({ ...planInput, has_vip_room: true }, path)
    assert.equal(created.status, 201)
    assert.deepEqual(env.inserts.map(({ has_douhan, has_vip_room }) => [has_douhan, has_vip_room]), [[true, true]])
    const edited = await env.patch({ expected_updated_at: initialVersion, has_vip_room: false }, '1', path)
    assert.equal(edited.status, 200)
    const { has_douhan, has_vip_room } = await edited.json()
    assert.deepEqual([has_douhan, has_vip_room], [true, false])
  }
})

test('calendar mutations require an authorized staff session before accessing planned visits', async () => {
  const body = { expected_updated_at: initialVersion, memo: '変更済み' }
  for (const [options, code] of [
    [{ profile: null }, 401], [{ profile: cast }, 403], [{ profile: { ...cast, is_owner: true } }, 403],
    [{ canView: false }, 403], [{ canEdit: false }, 403],
  ]) {
    const env = fixture(options)
    assert.equal((await env.patch(body)).status, code)
    assert.equal((await env.patch({ expected_updated_at: initialVersion, status: 'キャンセル' })).status, code)
    assert.equal(env.tableQueries, 0)
  }
  const owner = fixture({ profile: { ...staff, is_owner: true }, canView: false, canEdit: false, rows: [plan(1)] })
  assert.equal((await owner.patch(body)).status, 200)
  assert.deepEqual(owner.permissions, [])
})

test('calendar mutations reject invalid fields, versions, identity, and actual visit changes', async () => {
  const env = fixture({ rows: [plan(1)] })
  const version = { expected_updated_at: initialVersion }
  for (const body of [
    { memo: '変更済み' }, { ...version, expected_updated_at: 'broken', memo: '変更済み' }, version,
    { ...version, cast_id: cast.id }, { ...version, customer_id: 300 }, { ...version, amount: 42 },
    { ...version, status: '来店済み', visit_id: 12 }, { ...version, status: '予定' },
    { ...version, status: 'キャンセル', memo: '変更済み' },
    { ...version, planned_date: '2026-12-01' }, { ...version, planned_date: '2027-02-29' },
    { ...version, planned_time: '24:00' }, { ...version, party_size: 1000 },
    { ...version, has_douhan: 'yes' }, { ...version, has_vip_room: null }, { ...version, memo: '字'.repeat(2001) },
  ]) {
    assert.equal((await env.patch(body)).status, 400, JSON.stringify(Object.keys(body)))
  }
  assert.equal((await env.patch({ ...version, memo: '変更済み' }, '1e0')).status, 404)
  assert.equal(env.tableQueries, 0)
})

test('concurrent, past, completed, and already-cancelled plans cannot be overwritten', async () => {
  const body = { expected_updated_at: initialVersion, memo: '変更済み' }
  for (const overrides of [
    { status: '来店済み' }, { status: 'キャンセル' }, { updated_at: '2026-12-02T16:00:00Z' },
    { planned_date: '2026-12-01' }, { visit_id: 35 },
  ]) {
    const env = fixture({ rows: [plan(1, overrides)] })
    assert.equal((await env.patch(body)).status, 409)
    assert.equal((await env.patch({ expected_updated_at: initialVersion, status: 'キャンセル' })).status, 409)
    assert.deepEqual(env.updates, [])
  }
  const before = fixture({ rows: [plan(1, { planned_date: '2026-12-02' })] })
  const after = fixture({ rows: [plan(1, { planned_date: '2026-12-02' })], now: afterCutoff })
  assert.equal((await before.patch(body)).status, 200)
  assert.equal((await after.patch(body)).status, 409)
})

test('cast can still edit an owned plan through the existing customer workflow', async () => {
  const env = fixture({ profile: cast, rows: [plan(1)] })
  const response = await env.patch({ status: '来店済み', visit_id: 27, party_size: '3' }, '1', '')
  assert.equal(response.status, 200)
  assert.deepEqual(env.updates, [{ updated_at: new Date(beforeCutoff).toISOString(), party_size: 3, status: '来店済み', visit_id: 27 }])
  assert.deepEqual(env.permissions, [])
})
