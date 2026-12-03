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
    exports, Error,
    require(name) {
      assert.ok(Object.hasOwn(mocks, name), `Unexpected route import: ${name}`)
      return mocks[name]
    },
  }, { filename: path })
  return exports
}

const sourceGroupId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const destinationGroupId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const memberVersion = '2026-12-02T18:38:11.123456+00:00'
const sourceGroupVersion = '2026-12-02T19:42:27.333333+00:00'
const destinationVersion = '2026-12-03T05:22:27.999999-08:00'
const moveResult = { id: 72, source_group_id: sourceGroupId, group_id: destinationGroupId, planned_date: '2026-12-05' }

function fixture({ profile = { role: 'admin', is_owner: false }, view = true, edit = true, error = null, data = moveResult } = {}) {
  const permissions = []
  const calls = []
  const route = load('app/api/planned-visits/group/move/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/starCustomerGoals': load('lib/starCustomerGoals.ts'),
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
  })
  const post = body => route.POST(new Request('https://eclat.test/api/planned-visits/group/move', {
    method: 'POST', body: JSON.stringify(body),
  }))
  return { post, permissions, calls }
}

function move(overrides = {}) {
  return {
    member_id: 72, expected_member_updated_at: memberVersion,
    source_group_id: sourceGroupId, expected_source_group_updated_at: sourceGroupVersion,
    destination_id: 13, expected_destination_updated_at: destinationVersion,
    source_party_size: 2, destination_party_size: 4, ...overrides,
  }
}

test('calls the single move RPC with both totals and unrounded version strings', async () => {
  const f = fixture({ data: { ...moveResult, private_value: 'internal' } })
  const response = await f.post(move({ member_id: '72', source_group_id: sourceGroupId.toUpperCase() }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), moveResult)
  assert.deepEqual(f.permissions, ['顧客.閲覧', '顧客.編集'])
  assert.deepEqual(f.calls, [{ name: 'move_planned_visit_group_member', args: {
    p_member_id: 72, p_expected_member_updated_at: memberVersion,
    p_source_group_id: sourceGroupId, p_expected_source_group_updated_at: sourceGroupVersion,
    p_destination_id: 13, p_expected_destination_updated_at: destinationVersion,
    p_source_party_size: 2, p_destination_party_size: 4,
  } }])
})

test('requires login, a staff role, and both permissions unless the staff member is the owner', async () => {
  for (const [options, status] of [
    [{ profile: null }, 401], [{ profile: { role: 'cast', is_owner: true } }, 403],
    [{ view: false }, 403], [{ edit: false }, 403],
  ]) {
    const f = fixture(options)
    assert.equal((await f.post(move())).status, status)
    assert.deepEqual(f.calls, [])
  }
  const owner = fixture({ profile: { role: 'admin', is_owner: true }, view: false, edit: false })
  assert.equal((await owner.post(move())).status, 200)
  assert.deepEqual(owner.permissions, [])
})

test('passes unspecified totals and a source zero for the database to validate atomically', async () => {
  for (const source of [null, 0]) {
    const f = fixture()
    assert.equal((await f.post(move({ source_party_size: source, destination_party_size: null }))).status, 200)
    assert.equal(f.calls[0].args.p_source_party_size, source)
    assert.equal(f.calls[0].args.p_destination_party_size, null)
  }
})

test('rejects invalid IDs, dates, totals, missing properties and unrelated changes without database work', async () => {
  const f = fixture()
  const malformed = [
    null, [], move({ member_id: 13 }), move({ member_id: '72\n' }), move({ member_id: 0 }),
    move({ destination_id: 9007199254740992 }), move({ source_group_id: 'group' }),
    move({ source_group_id: `${sourceGroupId}\n` }), move({ expected_member_updated_at: 'yesterday' }),
    move({ expected_member_updated_at: `${memberVersion}\n` }),
    move({ expected_member_updated_at: '2026-02-30T18:38:11.123456+00:00' }),
    move({ expected_destination_updated_at: '2026-12-03T24:00:00.000000Z' }),
    move({ expected_source_group_updated_at: '2026-12-03T18:38:11.1234567Z' }),
    move({ expected_source_group_updated_at: undefined }), move({ source_party_size: undefined }),
    move({ source_party_size: -1 }), move({ destination_party_size: 0 }),
    move({ destination_party_size: 1.5 }), move({ destination_party_size: '2' }),
    move({ source_party_size: 1000 }), move({ memo: 'other field' }),
  ]
  for (const body of malformed) assert.equal((await f.post(body)).status, 400, JSON.stringify(body)?.slice(0, 150))
  assert.deepEqual(f.calls, [])
})

test('classifies authorization, validation and conflicts without returning private SQL details', async () => {
  for (const [error, status, publicCode] of [
    [{ code: '42501' }, 403], [{ code: '22023' }, 400],
    ...['source_party_size_too_small', 'destination_party_size_too_small', 'same_group',
      'destination_customer_exists', 'invalid_destination_time']
      .map(code => [{ code: '22023', details: code }, 400, code]),
    ...['stale_member', 'stale_source', 'stale_destination'].map(code => [{ code: '40001', details: code }, 409, code]),
    [{ code: '23505' }, 409], [{ code: 'XX000' }, 500],
  ]) {
    const f = fixture({ error: { message: 'private internal details', ...error } })
    const response = await f.post(move())
    assert.equal(response.status, status)
    const body = await response.json()
    assert.equal(body.code, publicCode)
    assert.doesNotMatch(body.error, /private internal details/)
  }
})

test('rejects an RPC response that cannot verify the moved member and both groups', async () => {
  for (const data of [
    null, { ...moveResult, id: 73 }, { ...moveResult, group_id: sourceGroupId },
    { ...moveResult, source_group_id: destinationGroupId }, { ...moveResult, planned_date: '2026-11-31' },
  ]) {
    const f = fixture({ data })
    assert.equal((await f.post(move())).status, 500)
  }
})
