import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function load(path, imports = {}) {
  const source = fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  vm.runInNewContext(outputText, {
    exports, Error,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unexpected route import: ${name}`)
      return imports[name]
    },
  }, { filename: path })
  return exports
}

const staffId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const requestBody = { customer_ids: ['91', '87', '82'], staff_id: staffId }
const assignment = { assigned_customer_ids: ['91', '82'], skipped_customer_ids: ['87'], staff_id: staffId }
const endpoint = 'https://eclat.test/api/customer-staff/unclassified/bulk'
const shared = load('lib/customerStaffUnclassified.ts')
const limit = shared.CUSTOMER_STAFF_UNCLASSIFIED_BULK_LIMIT
const common = load('app/api/customer-staff/unclassified/common.ts', {
  'next/server': { NextResponse: Response },
  '@/lib/customerStaff': load('lib/customerStaff.ts'),
})

function fixture({ authError, rpcError = null, rpcData = assignment } = {}) {
  const calls = []
  const permissions = []
  const route = load('app/api/customer-staff/unclassified/bulk/route.ts', {
    '../common': common,
    '@/lib/customerStaffUnclassified': shared,
    '@/lib/auth': { async requirePermission(permission) {
      permissions.push(permission)
      if (authError) throw new Error(authError)
    } },
    '@/lib/supabase/server': { async createClient() {
      return { async rpc(name, args) {
        calls.push({ name, args: JSON.parse(JSON.stringify(args)) })
        return { data: rpcData, error: rpcError }
      } }
    } },
  })
  const postRaw = body => route.POST(new Request(endpoint, { method: 'POST', body }))
  return { postRaw, post: (body = requestBody) => postRaw(JSON.stringify(body)), calls, permissions }
}

test('assigns only the selected IDs in one authenticated call and returns the verified split', async () => {
  const f = fixture({ rpcData: { ...assignment, private_column: 'internal' } })
  const response = await f.post({ ...requestBody, staff_id: staffId.toUpperCase() })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /private, no-store/)
  assert.match(response.headers.get('vary'), /Cookie/i)
  assert.deepEqual(await response.json(), assignment)
  assert.deepEqual(f.permissions, ['顧客.編集'])
  assert.deepEqual(f.calls, [{
    name: 'bulk_assign_customer_staff_unclassified',
    args: { p_customer_ids: [91, 87, 82], p_staff_id: staffId },
  }])
})

test('handles a single selected customer and the largest supported selection', async () => {
  assert.equal(limit, 5000)
  for (const length of [1, limit]) {
    const customerIds = Array.from({ length }, (_, index) => String(index + 1))
    const expected = { assigned_customer_ids: [], skipped_customer_ids: customerIds, staff_id: staffId }
    const f = fixture({ rpcData: expected })
    const response = await f.post({ customer_ids: customerIds, staff_id: staffId })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), expected)
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].args.p_customer_ids.length, length)
  }
})

test('rejects anonymous callers and accounts without edit permission before calling the RPC', async () => {
  for (const [authError, status] of [['UNAUTHENTICATED', 401], ['FORBIDDEN', 403]]) {
    const f = fixture({ authError })
    const response = await f.post()
    assert.equal(response.status, status)
    assert.match(response.headers.get('cache-control'), /private, no-store/)
    assert.deepEqual(f.permissions, ['顧客.編集'])
    assert.deepEqual(f.calls, [])
  }
})

test('rejects invalid IDs, duplicate IDs, unknown fields and oversized selections', async () => {
  const f = fixture()
  for (const customerIds of [
    null, '91', [], [91], ['91', '91'], ['0'], ['+91'], ['091'], ['91\n'], ['1e2'], ['9007199254740992'],
    Array.from({ length: limit + 1 }, (_, index) => String(index + 1)),
  ]) {
    assert.equal((await f.post({ ...requestBody, customer_ids: customerIds })).status, 400)
  }
  for (const body of [null, [], { ...requestBody, customer_ids: undefined }, { ...requestBody, rank: '切れた' },
    { ...requestBody, staff_id: `${staffId}\n` }, { ...requestBody, staff_id: '中村' }]) {
    assert.equal((await f.post(body)).status, 400)
  }
  assert.equal((await f.postRaw('{')).status, 400)
  assert.deepEqual(f.calls, [])
})

test('rejects incomplete, overlapping or unexpected RPC results', async () => {
  for (const rpcData of [
    null, { ...assignment, staff_id: '11111111-1111-4111-8111-111111111111' },
    { ...assignment, assigned_customer_ids: ['91'] }, { ...assignment, assigned_customer_ids: ['91', '91'] },
    { ...assignment, assigned_customer_ids: ['91', '80'] }, { ...assignment, skipped_customer_ids: ['91'] },
    { ...assignment, assigned_customer_ids: [91, '82'] }, { ...assignment, skipped_customer_ids: '87' },
  ]) assert.equal((await fixture({ rpcData }).post()).status, 500)
})

test('reports configuration, permission and retryable errors without leaking database details', async () => {
  for (const [rpcError, status, code] of [
    [{ code: '42501' }, 403], [{ code: '22023' }, 400],
    [{ code: '55000', details: 'targets_unavailable' }, 503, 'targets_unavailable'],
    [{ code: '40001', details: 'assignment_busy' }, 409, 'assignment_busy'],
    [{ code: '55P03' }, 409, 'assignment_busy'], [{ code: '40P01' }, 409, 'assignment_busy'],
    [{ code: 'XX000', details: 'private database details' }, 500],
  ]) {
    const f = fixture({ rpcError: { ...rpcError, message: 'private database error' } })
    const response = await f.post()
    assert.equal(response.status, status)
    assert.match(response.headers.get('cache-control'), /private, no-store/)
    const body = await response.json()
    assert.equal(body.code, code)
    assert.doesNotMatch(body.error, /private database/)
  }
})
