import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

const nakamura = '10000000-0000-4000-8000-000000000001'
const furukawa = '20000000-0000-4000-8000-000000000002'
const unrelated = '30000000-0000-4000-8000-000000000003'
const owner = '40000000-0000-4000-8000-000000000004'
const viewer = '50000000-0000-4000-8000-000000000005'
const cast = '60000000-0000-4000-8000-000000000006'
const inactive = '70000000-0000-4000-8000-000000000007'
const noPermission = '80000000-0000-4000-8000-000000000008'
const duplicate = '90000000-0000-4000-8000-000000000009'
const migration = name => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8')
const errorIs = (code, detail) => error => error.code === code && (!detail || error.detail === detail)
let db

before(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema public, auth to anon, authenticated, service_role;
    create table public.profiles (
      id uuid primary key, role text, display_name text, cast_name text,
      is_active boolean default true, is_owner boolean default false
    );
    create table public.staff_permissions (staff_id uuid, permission text, enabled boolean,
      unique (staff_id, permission), constraint staff_permissions_permission_check check (permission <> ''));
    create table public.customers (
      id bigint primary key, customer_rank text, customer_name text, nickname text,
      cast_name text, region text, has_customer_staff boolean not null default false,
      sales integer not null default 5500
    );
    create function public.current_role() returns text language sql security definer set search_path = '' as $$
      select role from public.profiles where id = auth.uid() and is_active
    $$;
    create function public.current_cast_name() returns text language sql security definer set search_path = '' as $$
      select cast_name from public.profiles where id = auth.uid() and is_active
    $$;
    insert into public.profiles (id, role, display_name, cast_name, is_active, is_owner) values
      ('${nakamura}', 'admin', '　中村 ', null, true, false),
      ('${furukawa}', 'admin', 'フルカワ', null, true, false),
      ('${unrelated}', 'admin', '別担当', null, true, false),
      ('${owner}', 'admin', 'オーナー', null, true, true),
      ('${viewer}', 'admin', '閲覧専用', null, true, false),
      ('${cast}', 'cast', 'キャスト', '担当キャスト', true, false),
      ('${inactive}', 'admin', '無効', null, false, true),
      ('${noPermission}', 'admin', '権限なし', null, true, false);
    insert into public.staff_permissions values
      ('${nakamura}', '顧客.担当', true), ('${furukawa}', '顧客.担当', true),
      ('${unrelated}', '顧客.担当', true), ('${viewer}', '顧客.全店分析', true),
      ('${cast}', '顧客.編集', true);
    insert into public.customers (id, customer_rank, customer_name, nickname, cast_name, region, has_customer_staff) values
      (1, '切れた', '対象・別担当あり', 'ミホ', '担当キャスト', '福岡県', true),
      (2, '切れた', '中村割当済み', null, null, null, true),
      (3, '切れた', 'フルカワ割当済み', null, null, null, true),
      (4, '切れた', '両方割当済み', null, null, null, true),
      (5, 'A', 'ランク違い', null, null, null, false),
      (6, null, 'ランク未設定', null, null, null, false),
      (7, '切れた', '対象・旧フラグのみ', 'ＡＢ', null, null, true),
      (8, '切れた', '対象・新規振り分け', null, null, null, false),
      (9, '切れた', '対象・複数リクエスト', null, null, null, false),
      (10, '切れた', '対象・通常編集との連携', null, null, null, false),
      (9007199254741001, '切れた', 'ID精度確認', null, null, null, false);
  `)
  await db.exec(migration('20260828_v0387_customer_staff_assignments.sql'))
  await db.exec(`
    insert into public.customer_staff_assignments (customer_id, staff_id, assigned_by) values
      (1, '${unrelated}', '${owner}'), (2, '${nakamura}', '${owner}'), (3, '${furukawa}', '${owner}'),
      (4, '${nakamura}', '${owner}'), (4, '${furukawa}', '${owner}');
  `)
  await db.exec(migration('20261203124837_customer_staff_unclassified.sql'))
})

after(async () => { await db?.close() })

async function as(actor, sql, args = [], role = 'authenticated') {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [actor ?? ''])
  await db.exec(`set role ${role}`)
  try {
    return (await db.query(sql, args)).rows
  } finally {
    await db.exec('reset role')
  }
}

async function list({ actor = owner, cursor = null, limit = 50, query = null, role = 'authenticated' } = {}) {
  return (await as(actor,
    'select public.list_customer_staff_unclassified($1,$2,$3) as result', [cursor, limit, query], role))[0].result
}

async function assign(customerId, staffId, actor = owner, role = 'authenticated') {
  return (await as(actor,
    'select public.assign_customer_staff_unclassified($1,$2) as result', [customerId, staffId], role))[0].result
}

async function assigned(customerId) {
  return (await db.query(`select staff_id, assigned_by from public.customer_staff_assignments
    where customer_id = $1 order by staff_id`, [customerId])).rows
}

test('lists only 切れた without either target, preserving old flags and unrelated assignments', async () => {
  const result = await list()
  assert.deepEqual(result.targets, [{ id: nakamura, display_name: '中村' }, { id: furukawa, display_name: 'フルカワ' }])
  assert.deepEqual(result.customers.map(customer => customer.id), ['9007199254741001', '10', '9', '8', '7', '1'])
  assert.equal(result.total_count, 6)
  assert.equal(result.next_cursor, null)
  assert.deepEqual(result.customers.at(-1), {
    id: '1', customer_name: '対象・別担当あり', nickname: 'ミホ', cast_name: '担当キャスト', region: '福岡県',
  })
  assert.deepEqual((await list({ query: ' ミホ ' })).customers.map(customer => customer.id), ['1'])
  assert.deepEqual((await list({ query: '担当キャスト' })).customers.map(customer => customer.id), ['1'])
  assert.deepEqual((await list({ query: '%' })).customers, [])
})

test('keyset paginates, counts the filtered set, and keeps every ID exact', async () => {
  await db.exec(`insert into public.customers (id, customer_rank, customer_name)
    select id, '切れた', '頁対象 ' || id from generate_series(10001, 11005) id`)
  const allIds = []
  for (let cursor = null, last = false; !last;) {
    const page = await list({ cursor, query: '頁対象', limit: 100 })
    assert.equal(page.total_count, 1005)
    allIds.push(...page.customers.map(customer => customer.id))
    cursor = page.next_cursor
    if (cursor !== null) assert.equal(cursor, page.customers.at(-1).id)
    last = cursor === null
  }
  assert.deepEqual(allIds, Array.from({ length: 1005 }, (_, index) => String(11005 - index)))
  const exact = await list({ limit: 1 })
  assert.equal(exact.next_cursor, '9007199254741001')
  assert.equal((await list({ cursor: exact.next_cursor, limit: 1 })).customers[0].id, '11005')
  for (const inputs of [{ cursor: '0' }, { limit: 0 }, { limit: 101 }, { query: 'あ'.repeat(101) }]) {
    await assert.rejects(list(inputs), errorIs('22023'))
  }
})

test('enforces active admin view/edit permission even when calling the RPC directly', async () => {
  assert.equal((await list({ actor: viewer, query: '新規振り分け' })).total_count, 1)
  await assert.rejects(assign(8, nakamura, viewer), errorIs('42501'))
  for (const actor of [cast, inactive, noPermission, null]) {
    await assert.rejects(list({ actor }), errorIs('42501'))
    await assert.rejects(assign(8, nakamura, actor), errorIs('42501'))
  }
  await assert.rejects(list({ role: 'anon' }), errorIs('42501'))
  await assert.rejects(assign(8, nakamura, owner, 'anon'), errorIs('42501'))
  await assert.rejects(as(viewer, 'select customer_staff_internal.resolve_unclassified_targets()'), errorIs('42501'))
  assert.deepEqual(await assigned(8), [])
})

test('assigns just the selected staff, preserves unrelated assignments, and syncs the existing flag', async () => {
  const { rows: before } = await db.query('select * from public.customers where id = 1')
  assert.deepEqual(await assign(1, furukawa), { customer_id: '1', staff_id: furukawa })
  assert.deepEqual(await assigned(1), [{ staff_id: furukawa, assigned_by: owner }, { staff_id: unrelated, assigned_by: owner }])
  assert.deepEqual((await db.query('select * from public.customers where id = 1')).rows, before)
  assert.deepEqual(await assign(8, nakamura, unrelated), { customer_id: '8', staff_id: nakamura })
  assert.deepEqual(await assigned(8), [{ staff_id: nakamura, assigned_by: unrelated }])
  assert.deepEqual((await db.query('select has_customer_staff, customer_rank, sales from public.customers where id = 8')).rows,
    [{ has_customer_staff: true, customer_rank: '切れた', sales: 5500 }])
  assert.deepEqual((await list({ query: '新規振り分け' })).customers, [])
})

test('refuses a competing or stale assignment, including already double-assigned and rank-changed rows', async () => {
  await assert.rejects(assign(9, unrelated), errorIs('22023'))
  await assert.rejects(assign(9, null), errorIs('22023'))
  assert.deepEqual(await assign(9, nakamura), { customer_id: '9', staff_id: nakamura })
  await assert.rejects(assign(9, furukawa, unrelated), errorIs('40001'))
  await assert.rejects(assign(9, nakamura), errorIs('40001'))
  for (const id of [2, 3, 4, 5, 6, 99999]) await assert.rejects(assign(id, furukawa), errorIs('40001'))
  await db.query("update public.customers set customer_rank = 'A' where id = 7")
  await assert.rejects(assign(7, furukawa), errorIs('40001'))
  assert.deepEqual(await assigned(7), [])
  assert.deepEqual(await assigned(9), [{ staff_id: nakamura, assigned_by: owner }])
})

test('holds the legacy-compatible assignment write lock, and rollback restores both records', async () => {
  const id = '9007199254741001'
  // PGlite runs the PostgreSQL engine in single-user mode. Check the applied
  // lock order in installed SQL and exercise the data changes transactionally.
  const { rows: [procedure] } = await db.query(`select pg_get_functiondef(
    'customer_staff_internal.assign_customer_staff_unclassified(bigint,uuid)'::regprocedure) as definition`)
  assert.match(procedure.definition, /lock table public\.customer_staff_assignments in share row exclusive mode;[\s\S]*for no key update;/)
  await db.exec('begin')
  try {
    assert.deepEqual(await assign(id, furukawa), { customer_id: id, staff_id: furukawa })
    assert.deepEqual(await assigned(id), [{ staff_id: furukawa, assigned_by: owner }])
  } finally {
    await db.exec('rollback')
  }
  assert.deepEqual(await assigned(id), [])
  assert.deepEqual((await db.query('select has_customer_staff from public.customers where id = $1', [id])).rows,
    [{ has_customer_staff: false }])
})

test('rejects ambiguous or missing targets and does not affect the existing checkbox sync', async () => {
  await db.query("insert into public.profiles (id, role, display_name) values ($1, 'admin', '中村')", [duplicate])
  await db.query("insert into public.staff_permissions values ($1,'顧客.担当',true)", [duplicate])
  await assert.rejects(list(), errorIs('55000', 'targets_unavailable'))
  await assert.rejects(assign(10, furukawa), errorIs('55000', 'targets_unavailable'))
  await db.query('delete from public.staff_permissions where staff_id = $1', [duplicate])
  await db.query('update public.profiles set is_active = false where id = $1', [furukawa])
  await assert.rejects(list(), errorIs('55000', 'targets_unavailable'))
  await db.query('update public.profiles set is_active = true where id = $1', [furukawa])
  await assign(10, furukawa)
  await as(owner, 'select public.sync_customer_staff_assignments($1,$2,$3)', [10, [nakamura, furukawa], owner], 'service_role')
  assert.deepEqual(await assigned(10), [{ staff_id: nakamura, assigned_by: owner }, { staff_id: furukawa, assigned_by: owner }])
  assert.deepEqual((await list({ query: '通常編集との連携' })).customers, [])
})
