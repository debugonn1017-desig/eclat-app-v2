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
const bigintCustomerId = '9007199254741001'
const rpc = 'bulk_assign_customer_staff_unclassified'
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
      ('${unrelated}', '顧客.編集', true), ('${viewer}', '顧客.全店分析', true),
      ('${cast}', '顧客.編集', true);
    insert into public.customers (id, customer_rank, customer_name, cast_name, region, has_customer_staff) values
      (1, '切れた', '対象・別担当あり', '担当キャスト', '福岡県', true),
      (2, '切れた', '中村割当済み', null, null, true),
      (3, '切れた', 'フルカワ割当済み', null, null, true),
      (4, '切れた', '保存前に通常画面でランク変更', null, null, false),
      (5, null, 'ランク未設定', null, null, false),
      (6, '切れた', '対象・旧フラグのみ', null, null, true),
      (7, '切れた', '担当が上限数まで登録済み', null, null, true),
      (8, '切れた', '権限の検証用', null, null, false),
      (9, '切れた', '通常画面から先に振り分け済み', null, null, false),
      (10, '切れた', '対象・フルカワへの振り分け', null, null, false),
      (11, '切れた', 'ロールバック対象', null, null, false),
      (12, '切れた', '意図的に更新失敗する対象', null, null, false),
      (${bigintCustomerId}, '切れた', 'ID精度確認', null, null, false);
  `)
  await db.exec(migration('20260828_v0387_customer_staff_assignments.sql'))
  await db.exec(migration('20261203124837_customer_staff_unclassified.sql'))
  await db.exec(migration('20261203125914_customer_staff_unclassified_bulk.sql'))
  await db.exec(`
    insert into public.customer_staff_assignments (customer_id, staff_id, assigned_by) values
      (1, '${unrelated}', '${owner}'), (2, '${nakamura}', '${owner}'), (3, '${furukawa}', '${owner}');
    insert into public.profiles (id, role, display_name)
    select ('90000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'admin', '担当 ' || n
    from generate_series(1, 20) n;
    insert into public.customer_staff_assignments (customer_id, staff_id)
    select 7, id from public.profiles where display_name like '担当 %';
  `)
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

async function assign(ids, staffId, { actor = owner, role, schema = 'public' } = {}) {
  const [result] = await as(actor, `select ${schema}.${rpc}($1,$2) as result`, [ids, staffId], role)
  return result.result
}

async function assigned(customerId) {
  return (await db.query(`select staff_id, assigned_by from public.customer_staff_assignments
    where customer_id = $1 order by staff_id`, [customerId])).rows
}

test('assigns only currently unclassified rows and preserves unrelated assignments and customer data', async () => {
  await db.exec("update public.customers set customer_rank = 'A' where id = 4")
  await as(owner, 'select public.assign_customer_staff_unclassified($1,$2)', [9, furukawa])
  const { rows: beforeRows } = await db.query('select * from public.customers where id = 1')
  const ids = [4, bigintCustomerId, 1, 3, 7, 2, 5, 99999, 6, 9, 1, bigintCustomerId, 3]

  assert.deepEqual(await assign(ids, nakamura, { actor: unrelated }), {
    assigned_customer_ids: [bigintCustomerId, '1', '6'],
    skipped_customer_ids: ['4', '3', '7', '2', '5', '99999', '9'],
    staff_id: nakamura
  })
  assert.deepEqual(await assigned(1), [
    { staff_id: nakamura, assigned_by: unrelated },
    { staff_id: unrelated, assigned_by: owner }
  ])
  assert.deepEqual(await assigned(9), [{ staff_id: furukawa, assigned_by: owner }])
  assert.equal((await assigned(7)).length, 20)
  assert.deepEqual((await db.query('select * from public.customers where id = 1')).rows, beforeRows)
  assert.deepEqual((await db.query('select has_customer_staff, customer_rank, sales from public.customers where id = $1', [bigintCustomerId])).rows,
    [{ has_customer_staff: true, customer_rank: '切れた', sales: 5500 }])
  assert.deepEqual(await assign([10, 1, 10], furukawa), {
    assigned_customer_ids: ['10'], skipped_customer_ids: ['1'], staff_id: furukawa
  })
  assert.deepEqual(await assign([10], furukawa), {
    assigned_customer_ids: [], skipped_customer_ids: ['10'], staff_id: furukawa
  })
})

test('enforces authorization and the configured targets at the database boundary', async () => {
  for (const actor of [viewer, cast, inactive, noPermission, null]) {
    await assert.rejects(assign([8], nakamura, { actor }), errorIs('42501'))
  }
  for (const role of ['anon', 'service_role']) {
    await assert.rejects(assign([8], nakamura, { role }), errorIs('42501'))
  }
  await assert.rejects(assign([8], nakamura, { actor: cast, schema: 'customer_staff_internal' }), errorIs('42501'))
  await assert.rejects(assign([8], unrelated), errorIs('22023'))
  await db.query('update public.profiles set is_active = false where id = $1', [furukawa])
  try {
    await assert.rejects(assign([8], nakamura), errorIs('55000', 'targets_unavailable'))
  } finally {
    await db.query('update public.profiles set is_active = true where id = $1', [furukawa])
  }
  assert.deepEqual(await assigned(8), [])
})

test('rejects invalid IDs and inputs with more than 5000 IDs without changing assignments', async () => {
  for (const ids of [null, [], [0], [-1], [8, null]]) {
    await assert.rejects(assign(ids, nakamura), errorIs('22023'))
  }
  await assert.rejects(assign([8], null), errorIs('22023'))
  await assert.rejects(assign(Array.from({ length: 5001 }, (_, index) => index + 1), nakamura), errorIs('22023'))
  await assert.rejects(assign(Array(5001).fill(8), nakamura), errorIs('22023'))
  assert.deepEqual(await assigned(8), [])
})

test('assigns 2455 customers in one request and returns each ID exactly once', async () => {
  await db.exec(`insert into public.customers (id, customer_rank)
    select id, '切れた' from generate_series(1000, 3454) id`)
  const ids = Array.from({ length: 2455 }, (_, index) => 3454 - index)
  assert.deepEqual(await assign(ids, furukawa), {
    assigned_customer_ids: ids.map(String), skipped_customer_ids: [], staff_id: furukawa
  })
  const { rows } = await db.query(`select count(*)::int as total
    from public.customers c join public.customer_staff_assignments a on a.customer_id = c.id
    where c.id between 1000 and 3454 and c.has_customer_staff and a.staff_id = $1 and a.assigned_by = $2`, [furukawa, owner])
  assert.deepEqual(rows, [{ total: 2455 }])
})

test('locks assignment writes first and rolls back the entire batch if the flag update fails', async () => {
  // PGlite runs in single-user mode. Inspect lock ordering in the installed function.
  const { rows: [fn] } = await db.query(`select pg_get_functiondef(
    'customer_staff_internal.${rpc}(bigint[],uuid)'::regprocedure) as definition`)
  assert.match(fn.definition, /lock table public\.customer_staff_assignments in share row exclusive mode;[\s\S]*order by c\.id\s+for no key update/)
  assert.match(fn.definition, /when lock_not_available or deadlock_detected[\s\S]*errcode = '40001'[\s\S]*detail = 'assignment_busy'/)

  await db.exec('alter table public.customers add constraint fixture_reject_staff_flag check (id <> 12 or not has_customer_staff)')
  await assert.rejects(assign([11, 12], nakamura), errorIs('23514'))
  assert.deepEqual(await assigned(11), [])
  assert.deepEqual(await assigned(12), [])
  assert.deepEqual((await db.query('select has_customer_staff from public.customers where id in (11, 12) order by id')).rows,
    [{ has_customer_staff: false }, { has_customer_staff: false }])
})
