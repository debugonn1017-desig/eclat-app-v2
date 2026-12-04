import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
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

const castA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const castB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const groupId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const version = '2026-12-02T18:38:11.123456+00:00'
const planDate = '2026-12-03'
const first = { customer_id: 12, cast_id: castA }
const second = { customer_id: 17, cast_id: castB }

function fixture({ profile = { role: 'admin', is_owner: false }, view = true, edit = true, error = null, data = { id: 72, group_id: groupId, planned_date: planDate, private_value: 'internal' } } = {}) {
  const permissions = []
  const calls = []
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [`${planDate}T00:00:00Z`])) }
    static now() { return Date.parse(`${planDate}T00:00:00Z`) }
  }
  const globals = { Date: FixedDate, Error }
  const goalHelpers = load('lib/starCustomerGoals.ts')
  const dates = load('lib/dateUtils.ts', {}, globals)
  const helpers = load('lib/plannedVisitCalendar.ts', {
    '@/lib/dateUtils': dates,
    '@/lib/starCustomerGoals': goalHelpers,
  }, globals)
  const route = load('app/api/planned-visits/group/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/dateUtils': dates,
    '@/lib/plannedVisitCalendar': helpers,
    '@/lib/starCustomerGoals': goalHelpers,
    '@/lib/auth': {
      async requireUser() {
        if (!profile) throw new Error('UNAUTHENTICATED')
        return profile
      },
      async checkPermission(permission) {
        permissions.push(permission)
        return permission === '顧客.閲覧' ? view : edit
      },
    },
    '@/lib/supabase/server': { async createClient() {
      return { async rpc(name, args) {
        calls.push({ name, args: JSON.parse(JSON.stringify(args)) })
        return { data, error }
      } }
    } },
  }, globals)
  return { post: body => route.POST(new Request('https://eclat.test/api/planned-visits/group', {
    method: 'POST', body: JSON.stringify(body),
  })), permissions, calls }
}

function group(overrides = {}) {
  return {
    anchor_id: null,
    expected_updated_at: null,
    planned_date: planDate,
    planned_time: '22:30',
    party_size: 4,
    has_douhan: true,
    memo: '  北口で合流  ',
    members: [first, second],
    ...overrides,
  }
}

test('authorized staff creates one atomic group across casts and returns only the booking fields', async () => {
  const f = fixture()
  const response = await f.post(group())
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { id: 72, group_id: groupId, planned_date: planDate })
  assert.deepEqual(f.permissions, ['顧客.閲覧', '顧客.編集'])
  assert.deepEqual(f.calls, [{ name: 'save_planned_visit_group', args: {
    p_anchor_id: null, p_expected_updated_at: null, p_planned_date: planDate, p_planned_time: '22:30',
    p_party_size: 4, p_has_douhan: true, p_memo: '北口で合流', p_members: [first, second], p_cancel: false,
  } }])
})

test('VIP is passed to the group save independently of douhan', async () => {
  const f = fixture()
  const response = await f.post(group({ has_vip_room: true }))
  assert.equal(response.status, 201)
  assert.equal(f.calls[0].args.p_has_douhan, true)
  assert.equal(f.calls[0].args.p_has_vip_room, true)
})

test('requires staff permission even when cast owns a member, or has only one permission', async () => {
  for (const [options, status] of [
    [{ profile: null }, 401], [{ profile: { role: 'cast', is_owner: true } }, 403],
    [{ view: false }, 403], [{ edit: false }, 403],
  ]) {
    const f = fixture(options)
    assert.equal((await f.post(group())).status, status)
    assert.deepEqual(f.calls, [])
  }
  const owner = fixture({ profile: { role: 'admin', is_owner: true }, view: false, edit: false })
  assert.equal((await owner.post(group())).status, 201)
  assert.deepEqual(owner.permissions, [])
})

test('promotes an existing booking and explicitly links another versioned booking', async () => {
  const f = fixture()
  const member = { ...second, existing_plan_id: 78, expected_updated_at: version }
  const response = await f.post(group({ anchor_id: '72', expected_updated_at: version, has_douhan: null, members: [member] }))
  assert.equal(response.status, 200)
  assert.deepEqual(f.calls[0].args, {
    p_anchor_id: 72, p_expected_updated_at: version, p_planned_date: planDate, p_planned_time: '22:30',
    p_party_size: 4, p_has_douhan: null, p_memo: '北口で合流', p_members: [member], p_cancel: false,
  })
})

test('allows existing group edits without adding member rows', async () => {
  const f = fixture()
  const response = await f.post(group({ anchor_id: 72, expected_updated_at: version, planned_time: null, party_size: null, memo: '', members: [] }))
  assert.equal(response.status, 200)
  assert.deepEqual(f.calls[0].args, {
    p_anchor_id: 72, p_expected_updated_at: version, p_planned_date: planDate, p_planned_time: null,
    p_party_size: null, p_has_douhan: true, p_memo: null, p_members: [], p_cancel: false,
  })
})

test('cancels by anchor and version only', async () => {
  const f = fixture()
  assert.equal((await f.post({ anchor_id: 72, expected_updated_at: version, status: 'キャンセル' })).status, 200)
  assert.deepEqual(f.calls[0].args, {
    p_anchor_id: 72, p_expected_updated_at: version, p_planned_date: null, p_planned_time: null,
    p_party_size: null, p_has_douhan: null, p_memo: null, p_members: [], p_cancel: true,
  })
})

test('rejects invalid selections, dates, duplicate rows and injected fields before calling the RPC', async () => {
  const bodies = [
    null, [], group({ anchor_id: 73 }), group({ expected_updated_at: version }), group({ anchor_id: -1 }),
    group({ planned_date: '2026-12-02' }), group({ planned_date: '2026-11-31' }), group({ planned_time: '24:00' }),
    group({ party_size: 0 }), group({ has_douhan: null }), group({ has_vip_room: 'false' }),
    group({ memo: 'a'.repeat(2001) }), group({ members: [first] }),
    group({ members: [first, first] }), group({ members: [{ ...first, cast_id: 'bad' }, second] }),
    group({ members: [{ ...first, visit_id: 5 }, second] }), group({ members: [{ ...first, expected_updated_at: version }, second] }),
    group({ members: [{ ...first, existing_plan_id: 42, expected_updated_at: 'yesterday' }, second] }),
    group({ anchor_id: 72, expected_updated_at: version, members: [{ ...first, existing_plan_id: 72 }] }),
    group({ status: '来店済み' }), { anchor_id: 72, expected_updated_at: version, status: 'キャンセル', visit_id: 20 },
  ]
  const f = fixture()
  for (const body of bodies) assert.equal((await f.post(body)).status, 400, JSON.stringify(body).slice(0, 150))
  assert.deepEqual(f.calls, [])
})

test('classifies RPC errors without exposing SQL internals', async () => {
  for (const [error, status, expectedCode] of [
    [{ code: '42501' }, 403], [{ code: '22023' }, 400], [{ code: '22023', details: 'party_size_too_small' }, 400],
    [{ code: '40001' }, 409], [{ code: '40001', details: 'existing_plan_required' }, 409, 'existing_plan_required'],
    [{ code: 'XX000' }, 500],
  ]) {
    const f = fixture({ error: { message: 'private internal details', ...error } })
    const response = await f.post(group())
    assert.equal(response.status, status)
    const body = await response.json()
    assert.equal(body.code, expectedCode)
    assert.doesNotMatch(body.error, /private internal details/)
  }
})
