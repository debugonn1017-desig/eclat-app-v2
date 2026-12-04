// Verify the real group migration against PostgreSQL with the existing per-customer policies.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

const ids = {
  cast: '11111111-1111-4111-8111-111111111111',
  other: '22222222-2222-4222-8222-222222222222',
  editor: '33333333-3333-4333-8333-333333333333',
  viewer: '44444444-4444-4444-8444-444444444444',
  inactive: '55555555-5555-4555-8555-555555555555',
  owner: '66666666-6666-4666-8666-666666666666',
}
const migration = name => readFileSync(new URL('../supabase/migrations/' + name, import.meta.url), 'utf8')
const first = { customer_id: 1, cast_id: ids.cast }
const second = { customer_id: 2, cast_id: ids.other }
const third = { customer_id: 3, cast_id: ids.cast }
const dates = []
let db, original, originalId

before(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create table public.profiles(id uuid primary key, cast_name text, role text, is_active boolean, is_owner boolean default false);
    create table public.staff_permissions(staff_id uuid, permission text, enabled boolean);
    create table public.customers(id bigint primary key, cast_name text);
    create table public.customer_visits(id bigint primary key);
    create function public.current_role() returns text language sql security definer set search_path='' as $$
      select role from public.profiles where id=auth.uid() and is_active
    $$;
    create function public.current_cast_name() returns text language sql security definer set search_path='' as $$
      select cast_name from public.profiles where id=auth.uid() and is_active
    $$;
    grant usage on schema public, auth to anon, authenticated;
    grant select on profiles, staff_permissions, customers, customer_visits to authenticated;
    insert into customers values (1,'一'), (2,'二'), (3,'一');
    insert into customer_visits values (81);
  `)
  for (const [name, id] of Object.entries(ids)) {
    const cast = name === 'cast' ? '一' : name === 'other' ? '二' : null
    await db.query('insert into profiles(id,cast_name,role,is_active,is_owner) values($1,$2,$3,$4,$5)',
      [id, cast, cast ? 'cast' : 'admin', name !== 'inactive', name === 'owner'])
  }
  await db.query(
    "insert into staff_permissions values($1,'顧客.編集',true),($2,'顧客.閲覧',true),($3,'顧客.編集',true)",
    [ids.editor, ids.viewer, ids.inactive],
  )
  await db.exec(migration('012_planned_visits.sql'))
  const privacy = migration('20260727_daily_workflow_privacy.sql')
  await db.exec(privacy.slice(privacy.indexOf('drop policy if exists "planned_visits_admin_all"'), privacy.indexOf('-- 指名履歴も')))
  await db.exec('grant select, insert, update, delete on planned_visits to authenticated')
  dates.push(...(await db.query(`
    select ((timezone('Asia/Tokyo', now()) - interval '4 hours')::date + day)::text as date
      from generate_series(-1, 15) day order by day
  `)).rows.map(row => row.date))
  const standalone = await seed(first, dates[1], '21:00', '既存メモ', true)
  originalId = standalone.id
  original = (await db.query('select to_jsonb(p) as row from planned_visits p where id=$1', [originalId])).rows[0].row
  await db.exec(migration('20261203121600_planned_visit_groups.sql'))
  await db.exec(migration('20261203192646_planned_visit_vip_room.sql'))
})

after(async () => { await db?.close() })

async function as(user, sql, args = [], role = 'authenticated') {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [ids[user] ?? ''])
  await db.exec('set role ' + role)
  try {
    return (await db.query(sql, args)).rows
  } finally {
    await db.exec('reset role')
  }
}

async function seed(customer, date, time = null, memo = null, douhan = false) {
  return (await db.query(`
    insert into planned_visits(customer_id,cast_id,planned_date,planned_time,memo,has_douhan)
    values($1,$2,$3,$4,$5,$6) returning id,updated_at::text
  `, [customer.customer_id, customer.cast_id, date, time, memo, douhan])).rows[0]
}
async function save(user, changes = {}, role = 'authenticated') {
  const input = { date: dates[2], time: '20:30', partySize: 3, douhan: false, memo: null, members: [first, second], cancel: false, ...changes }
  const vipArgument = input.vipRoom === undefined ? '' : ',$10'
  return (await as(user, `select public.save_planned_visit_group($1,$2,$3,$4,$5,$6,$7,$8,$9${vipArgument}) result`, [
    input.anchor ?? null, input.version ?? null, input.date, input.time, input.partySize,
    input.douhan, input.memo, JSON.stringify(input.members), input.cancel,
    ...(vipArgument ? [input.vipRoom] : []),
  ], role))[0].result
}
async function members(groupId) {
  return (await db.query(`select id,customer_id,cast_id,group_id,planned_date::text,planned_time,
    party_size,status,visit_id,updated_at::text,has_douhan,has_vip_room,memo
    from planned_visits where group_id=$1 order by customer_id`, [groupId])).rows
}
const isDenied = error => error.code === '42501'
const isConflict = error => error.code === '40001'

test('migration preserves standalone plans and exposes group writes only through the authorized RPC', async () => {
  const { group_id, has_vip_room, ...existing } = (await db.query(
    'select to_jsonb(p) as row from planned_visits p where id=$1', [originalId],
  )).rows[0].row
  assert.equal(group_id, null)
  assert.equal(has_vip_room, false)
  assert.deepEqual(existing, original)
  for (const user of ['viewer', 'cast', 'inactive', 'anonymous']) {
    await assert.rejects(save(user), isDenied)
    await assert.rejects(save(user, { vipRoom: true }), isDenied)
  }
  await assert.rejects(save('owner', {}, 'anon'), isDenied)
  await assert.rejects(save('owner', { vipRoom: true }, 'anon'), isDenied)
  await assert.rejects(as('editor', 'insert into planned_visit_groups(planned_date) values($1)', [dates[2]]), isDenied)
})

test('one group record stores the total and each cast keeps its own upcoming plan only', async () => {
  const group = await save('editor', { memo: '待ち合わせ', douhan: true })
  assert.equal(group.planned_date, dates[2])
  const own = await as('cast', 'select customer_id, planned_time from planned_visits where group_id=$1', [group.group_id])
  const other = await as('other', 'select customer_id, planned_time from planned_visits where group_id=$1', [group.group_id])
  assert.deepEqual(own, [{ customer_id: 1, planned_time: '20:30' }])
  assert.deepEqual(other, [{ customer_id: 2, planned_time: '20:30' }])
  assert.deepEqual(await as('cast', 'select * from planned_visit_groups where id=$1', [group.group_id]), [])
  assert.deepEqual(await as('viewer', 'select party_size from planned_visit_groups where id=$1', [group.group_id]), [{ party_size: 3 }])
  const rows = await members(group.group_id)
  assert.equal(rows[0].memo, '待ち合わせ')
  assert.equal(rows[0].has_douhan, true)
  assert.equal(rows[1].memo, null)
  assert.equal(rows[1].has_douhan, false)
  assert.ok(rows.every(row => row.party_size === null))
  await assert.rejects(save('editor', { date: dates[2] }), isConflict)
})

test('promotes an existing plan and explicitly links a second cast plan with its original ID and memo', async () => {
  const date = dates[3]
  const anchor = await seed(first, date, '21:00', '代表メモ')
  const existing = await seed(second, date, '21:15', '個別メモ', true)
  await assert.rejects(save('owner', { anchor: anchor.id, version: anchor.updated_at, date, members: [second] }),
    error => isConflict(error) && error.detail === 'existing_plan_required')
  assert.deepEqual((await db.query('select group_id,memo from planned_visits where id=$1', [anchor.id])).rows,
    [{ group_id: null, memo: '代表メモ' }])
  const group = await save('owner', { anchor: anchor.id, version: anchor.updated_at, date, time: '22:00',
    memo: '代表メモ', members: [{ ...second, existing_plan_id: existing.id, expected_updated_at: existing.updated_at }] })
  const rows = await members(group.group_id)
  assert.deepEqual(rows.map(row => [row.id, row.planned_time, row.memo, row.has_douhan]),
    [[anchor.id, '22:00', '代表メモ', false], [existing.id, '22:00', '個別メモ', true]])
})

test('edit updates every pending row together and refuses either cast’s stale editor or a too-small total', async () => {
  const group = await save('owner', { date: dates[4] })
  const [anchor, other] = await members(group.group_id)
  await assert.rejects(save('editor', { anchor: anchor.id, version: anchor.updated_at, date: dates[5], partySize: 2, members: [third] }),
    error => error.code === '22023' && error.detail === 'party_size_too_small')
  const updated = await save('editor', { anchor: anchor.id, version: anchor.updated_at,
    date: dates[5], time: '21:45', partySize: 4, douhan: true, memo: '変更済み', members: [third] })
  assert.equal(updated.group_id, group.group_id)
  const rows = await members(group.group_id)
  assert.equal(rows.length, 3)
  assert.ok(rows.every(row => row.planned_date === dates[5] && row.planned_time === '21:45'))
  assert.equal(rows[0].memo, '変更済み')
  await assert.rejects(save('editor', { anchor: other.id, version: other.updated_at, date: dates[5], members: [] }), isConflict)
})

test('legacy individual attendance and cancellation coexist, while group cancel retains actual visits and history', async () => {
  const date = dates[6]
  const group = await save('editor', { date, members: [first, second, third] })
  const [anchor, other, cancelled] = await members(group.group_id)
  await assert.rejects(as('cast', "update planned_visits set planned_time='23:00' where id=$1", [anchor.id]),
    error => error.code === '23514')
  await assert.rejects(as('editor', 'update planned_visits set group_id=null where id=$1', [anchor.id]),
    error => error.code === '23514')
  await as('other', "update planned_visits set status='来店済み',visit_id=81 where id=$1", [other.id])
  await as('cast', "update planned_visits set status='キャンセル' where id=$1", [cancelled.id])
  await assert.rejects(save('editor', { anchor: anchor.id, version: anchor.updated_at, date: dates[7], members: [] }), isConflict)
  const beforeCancel = await members(group.group_id)
  await save('editor', { anchor: anchor.id, version: anchor.updated_at, date, members: [], cancel: true })
  const rows = await members(group.group_id)
  assert.equal(rows[0].status, 'キャンセル')
  assert.deepEqual(rows[1], beforeCancel[1])
  assert.deepEqual(rows[2], beforeCancel[2])
  assert.equal(rows[1].visit_id, 81)
  assert.deepEqual((await db.query('select * from customer_visits')).rows, [{ id: 81 }])
})

test('invalid membership fails atomically, and arrival cutoff applies to existing anchors', async () => {
  const previousGroups = (await db.query('select count(*)::int n from planned_visit_groups')).rows[0].n
  await assert.rejects(save('editor', { date: dates[8], members: [first, { ...second, cast_id: ids.cast }] }), isConflict)
  await assert.rejects(save('editor', { date: dates[8], members: [first, first] }), error => error.code === '22023')
  assert.equal((await db.query('select count(*)::int n from planned_visit_groups')).rows[0].n, previousGroups)
  const expired = await seed(first, dates[0])
  await assert.rejects(save('editor', { anchor: expired.id, version: expired.updated_at, date: dates[8], members: [second] }), isConflict)
})

test('creates a group from two existing same-day rows without duplicating them', async () => {
  const date = dates[9]
  const firstPlan = await seed(first, date, '21:00', '最初のお客様')
  const secondPlan = await seed(second, date, '21:30', '別担当のお客様', true)
  const group = await save('editor', { date, time: '22:00', memo: '既存側のメモはそのまま', members: [
    { ...first, existing_plan_id: firstPlan.id, expected_updated_at: firstPlan.updated_at },
    { ...second, existing_plan_id: secondPlan.id, expected_updated_at: secondPlan.updated_at },
  ] })
  assert.equal(group.id, firstPlan.id)
  const rows = await members(group.group_id)
  assert.deepEqual(rows.map(row => [row.id, row.planned_time, row.memo, row.has_douhan]),
    [[firstPlan.id, '22:00', '最初のお客様', false], [secondPlan.id, '22:00', '別担当のお客様', true]])
  assert.equal((await db.query('select count(*)::int n from planned_visits where planned_date=$1', [date])).rows[0].n, 2)
})

test('group VIP settings persist on the primary visit across date changes and can be cleared', async () => {
  const date = dates[10]
  const group = await save('editor', { date, douhan: true, vipRoom: true })
  const [anchor, other] = await members(group.group_id)
  assert.deepEqual([anchor.has_douhan, anchor.has_vip_room, other.has_vip_room], [true, true, false])

  await save('editor', { anchor: anchor.id, version: anchor.updated_at, date: dates[11], douhan: null, members: [] })
  const [rescheduled] = await members(group.group_id)
  assert.equal(rescheduled.has_vip_room, true)

  await save('editor', { anchor: anchor.id, version: rescheduled.updated_at, date: dates[11], douhan: null, vipRoom: false, members: [] })
  const [edited] = await members(group.group_id)
  assert.deepEqual([edited.has_douhan, edited.has_vip_room], [true, false])
})
