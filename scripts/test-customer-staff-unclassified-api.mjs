import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function load(path, mocks = {}) {
  const source = fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  vm.runInNewContext(outputText, {
    exports, Error, URL,
    require(name) {
      assert.ok(Object.hasOwn(mocks, name), `Unexpected route import: ${name}`)
      return mocks[name]
    },
  }, { filename: path })
  return exports
}

const nakamura = '11111111-1111-4111-8111-111111111111'
const furukawa = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const targets = [
  { id: nakamura, display_name: '中村' },
  { id: furukawa, display_name: 'フルカワ' },
]
const customer = { id: '91', customer_name: 'テスト顧客', nickname: null, cast_name: '担当A', region: '福岡県' }
const assignment = { customer_id: '91', staff_id: furukawa }
const page = { targets, customers: [customer], total_count: 36, next_cursor: '91' }
const endpoint = 'https://eclat.test/api/customer-staff/unclassified'
const customerStaff = load('lib/customerStaff.ts')
const common = load('app/api/customer-staff/unclassified/common.ts', {
  'next/server': { NextResponse: Response },
  '@/lib/customerStaff': customerStaff,
})

function fixture({ profile = { role: 'admin', is_owner: false }, view = true, edit = true, rpcError = null, rpcData } = {}) {
  const calls = []
  const permissions = []
  const route = load('app/api/customer-staff/unclassified/route.ts', {
    './common': common,
    '@/lib/auth': {
      async requirePermission(permission) {
        permissions.push(permission)
        if (!profile) throw new Error('UNAUTHENTICATED')
        if (profile.role !== 'admin' || (!profile.is_owner && !(permission === '顧客.閲覧' ? view : edit))) {
          throw new Error('FORBIDDEN')
        }
        return profile
      },
      async checkPermission(permission) {
        permissions.push(`check:${permission}`)
        return edit
      },
    },
    '@/lib/supabase/server': { async createClient() {
      return { async rpc(name, args) {
        calls.push({ name, args: JSON.parse(JSON.stringify(args)) })
        const data = rpcData === undefined ? (name === 'list_customer_staff_unclassified' ? page : assignment) : rpcData
        return { data, error: rpcError }
      } }
    } },
  })
  return {
    get: (query = '') => route.GET(new Request(`${endpoint}${query}`)),
    post: (body = assignment) => route.POST(new Request(endpoint, { method: 'POST', body: JSON.stringify(body) })),
    calls, permissions,
  }
}

test('passes a trimmed name and an exact cursor to the staff-wide list with no-store', async () => {
  const f = fixture({
    edit: false,
    rpcData: {
      ...page, customers: [{ ...customer, private_column: 'internal' }],
      targets: targets.map(target => ({ ...target, private_column: 'internal' })),
    },
  })
  const response = await f.get(`?cursor=120&q=${encodeURIComponent('　テスト  ')}`)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /private, no-store/)
  assert.match(response.headers.get('vary'), /Cookie/i)
  assert.deepEqual(await response.json(), { ...page, can_assign: false })
  assert.deepEqual(f.permissions, ['顧客.閲覧', 'check:顧客.編集'])
  assert.deepEqual(f.calls, [{
    name: 'list_customer_staff_unclassified',
    args: { p_cursor: 120, p_limit: 30, p_query: 'テスト' },
  }])
})

test('returns an empty first page with no cursor and lets the owner assign', async () => {
  const empty = { targets, customers: [], total_count: 0, next_cursor: null }
  const f = fixture({ profile: { role: 'admin', is_owner: true }, view: false, edit: false, rpcData: empty })
  const response = await f.get()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ...empty, can_assign: true })
  assert.deepEqual(f.calls, [{
    name: 'list_customer_staff_unclassified', args: { p_cursor: null, p_limit: 30, p_query: null },
  }])
})

test('rejects anonymous, cast and unauthorized staff before calling a database function', async () => {
  for (const [options, expected] of [
    [{ profile: null }, 401], [{ profile: { role: 'cast', is_owner: true } }, 403], [{ view: false, edit: false }, 403],
  ]) {
    const f = fixture(options)
    assert.equal((await f.get()).status, expected)
    assert.equal((await f.post()).status, expected)
    assert.deepEqual(f.calls, [])
  }
  const readOnly = fixture({ edit: false })
  assert.equal((await readOnly.post()).status, 403)
  assert.deepEqual(readOnly.calls, [])
})

test('rejects malformed and duplicate list filters before calling a database function', async () => {
  const f = fixture()
  for (const query of [
    '?cursor=', '?cursor=-1', '?cursor=01', '?cursor=40.1', '?cursor=1%0A', '?cursor=9007199254740992',
    '?cursor=1&cursor=2', '?q=one&q=two', `?q=${'山'.repeat(81)}`,
  ]) assert.equal((await f.get(query)).status, 400, query)
  assert.deepEqual(f.calls, [])
})

test('sends only the selected customer and staff IDs to the atomic assignment RPC', async () => {
  const f = fixture({ rpcData: { ...assignment, private_column: 'internal' } })
  const response = await f.post({ customer_id: '91', staff_id: furukawa.toUpperCase() })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /private, no-store/)
  assert.deepEqual(await response.json(), assignment)
  assert.deepEqual(f.permissions, ['顧客.編集'])
  assert.deepEqual(f.calls, [{
    name: 'assign_customer_staff_unclassified', args: { p_customer_id: 91, p_staff_id: furukawa },
  }])
})

test('rejects missing or invalid IDs and unrelated fields without database work', async () => {
  const f = fixture()
  for (const body of [
    null, [], { ...assignment, customer_id: '91\n' }, { ...assignment, customer_id: 0 },
    { ...assignment, customer_id: Number.MAX_SAFE_INTEGER + 1 }, { ...assignment, staff_id: '外部担当' },
    { ...assignment, staff_id: `${furukawa}\n` }, { ...assignment, rank: 'S' }, { customer_id: '91', role: 'admin' },
  ]) assert.equal((await f.post(body)).status, 400, JSON.stringify(body))
  assert.deepEqual(f.calls, [])
})

test('classifies stale assignments, missing team setup and permissions without exposing SQL details', async () => {
  for (const [rpcError, status, code] of [
    [{ code: '42501' }, 403], [{ code: '22023' }, 400], [{ code: '40001' }, 409, 'already_changed'],
    [{ code: '23505' }, 409, 'already_changed'],
    [{ code: '40001', details: 'assignment_busy' }, 409, 'assignment_busy'],
    [{ code: '55P03' }, 409, 'assignment_busy'], [{ code: '40P01' }, 409, 'assignment_busy'],
    [{ code: '22023', details: 'assignment_limit' }, 400, 'assignment_limit'],
    [{ code: '55000', details: 'targets_unavailable' }, 503, 'targets_unavailable'], [{ code: 'XX000' }, 500],
  ]) {
    const f = fixture({ rpcError: { ...rpcError, message: 'private internal details' } })
    for (const response of await Promise.all([f.get(), f.post()])) {
      assert.equal(response.status, status)
      const body = await response.json()
      assert.equal(body.code, code)
      assert.doesNotMatch(body.error, /private internal details/)
      assert.match(response.headers.get('cache-control'), /private, no-store/)
    }
  }
})

test('never reports success when the response cannot verify the list or assigned IDs', async () => {
  for (const rpcData of [
    null, { ...page, targets: [targets[0], targets[0]] }, { ...page, next_cursor: 'bad' },
    { ...page, customers: [{ ...customer, region: 4 }] },
  ]) assert.equal((await fixture({ rpcData }).get()).status, 500)

  for (const rpcData of [null, { ...assignment, customer_id: '92' }, { ...assignment, staff_id: nakamura }]) {
    assert.equal((await fixture({ rpcData }).post()).status, 500)
  }
})
