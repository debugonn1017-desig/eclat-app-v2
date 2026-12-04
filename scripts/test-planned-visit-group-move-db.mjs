import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

const staff = '11111111-1111-4111-8111-111111111111'
const viewer = '22222222-2222-4222-8222-222222222222'
const castA = '33333333-3333-4333-8333-333333333333'
const castB = '44444444-4444-4444-8444-444444444444'
const inactive = '55555555-5555-4555-8555-555555555555'
const owner = '66666666-6666-4666-8666-666666666666'
const migration = suffix => readFileSync(new URL(`../supabase/migrations/${suffix}`, import.meta.url), 'utf8')
const participant = id => ({ customer_id: id, cast_id: id % 2 ? castA : castB })
const dates = []
let db

before(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create table profiles(id uuid primary key, cast_name text, role text, is_active boolean, is_owner boolean default false);
    create table staff_permissions(staff_id uuid, permission text, enabled boolean);
    create table customers(id bigint primary key, cast_name text);
    create table customer_visits(id bigint primary key);
    create function public.current_role() returns text language sql security definer set search_path='' as $$
      select role from public.profiles where id=auth.uid() and is_active
    $$;
    create function public.current_cast_name() returns text language sql security definer set search_path='' as $$
      select cast_name from public.profiles where id=auth.uid() and is_active
    $$;
    grant usage on schema public, auth to anon, authenticated;
    grant select on profiles, staff_permissions, customers, customer_visits to authenticated;
    insert into profiles values
      ('${staff}', null, 'admin', true, false), ('${viewer}', null, 'admin', true, false),
      ('${castA}', 'A', 'cast', true, false), ('${castB}', 'B', 'cast', true, false),
      ('${inactive}', null, 'admin', false, false), ('${owner}', null, 'admin', true, true);
    insert into staff_permissions values
      ('${staff}', '顧客.編集', true), ('${viewer}', '顧客.閲覧', true), ('${inactive}', '顧客.編集', true);
    insert into customers select i, case when i % 2 = 1 then 'A' else 'B' end from generate_series(1, 6) i;
    insert into customer_visits values (20),(21);
  `)
  await db.exec(migration('012_planned_visits.sql'))
  const privacy = migration('20260727_daily_workflow_privacy.sql')
  await db.exec(privacy.slice(privacy.indexOf('drop policy if exists "planned_visits_admin_all"'), privacy.indexOf('-- 指名履歴も')))
  await db.exec('grant select, insert, update, delete on planned_visits to authenticated')
  await db.exec(migration('20261203121600_planned_visit_groups.sql'))
  await db.exec(migration('20261203122835_planned_visit_group_member_move.sql'))
  await db.exec(migration('20261203192646_planned_visit_vip_room.sql'))
  dates.push(...(await db.query(`select ((timezone('Asia/Tokyo', now()) - interval '4 hours')::date + offset_day)::text as date
    from generate_series(-1, 19) offset_day order by offset_day`)).rows.map(row => row.date))
})

after(async () => { await db?.close() })

async function as(user, sql, args = [], role = 'authenticated') {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user ?? ''])
  await db.exec(`set role ${role}`)
  try {
    return (await db.query(sql, args)).rows
  } finally {
    await db.exec('reset role')
  }
}

async function group(date, time, guests, size = guests.length) {
  return (await as(staff,
    'select public.save_planned_visit_group(null,null,$1,$2,$3,true,$4,$5,false) as result',
    [date, time, size, '個別メモ', JSON.stringify(guests.map(participant))]))[0].result
}

async function groupInfo(id) {
  return (await db.query('select *, updated_at::text, planned_date::text from planned_visit_groups where id=$1', [id])).rows[0]
}

async function planInfo(id) {
  return (await db.query('select *, updated_at::text, planned_date::text from planned_visits where id=$1', [id])).rows[0]
}

async function groupPlans(id) {
  return (await db.query('select *, updated_at::text, planned_date::text from planned_visits where group_id=$1 order by id', [id])).rows
}

async function moveArgs(source, destination, sourceSize, destinationSize) {
  const sourcePlan = await planInfo(source.id)
  const destinationPlan = await planInfo(destination.id)
  const sourceGroup = await groupInfo(source.group_id)
  return [sourcePlan.id, sourcePlan.updated_at, source.group_id, sourceGroup.updated_at,
    destinationPlan.id, destinationPlan.updated_at, sourceSize, destinationSize]
}

async function move(input, user = staff, role = 'authenticated') {
  return (await as(user, 'select public.move_planned_visit_group_member($1,$2,$3,$4,$5,$6,$7,$8) as result', input, role))[0].result
}

async function markArrival(plan, visit) {
  await db.query("update planned_visits set status='来店済み',visit_id=$2 where id=$1", [plan.id, visit])
}

const errorIs = (code, detail) => error => error.code === code && (!detail || error.detail === detail)

test('moves an existing plan between dates, updates both totals, invalidates old editors and preserves cast scoping', async () => {
  const source = await group(dates[2], '20:30', [1, 2], 5)
  const destination = await group(dates[3], '21:15', [3, 4], 6)
  await db.query('update planned_visits set has_vip_room=true where id=$1', [source.id])
  const sourceBefore = await groupPlans(source.group_id)
  const destinationBefore = await groupPlans(destination.group_id)
  const payload = await moveArgs(source, destination, 3, 8)
  const result = await move(payload)
  assert.deepEqual(result, { id: source.id, planned_date: dates[3], source_group_id: source.group_id, group_id: destination.group_id })
  assert.deepEqual([await groupInfo(source.group_id), await groupInfo(destination.group_id)].map(row => row.party_size), [3, 8])
  const moved = await planInfo(source.id)
  assert.equal(moved.has_vip_room, true)
  const { group_id: oldGroup, planned_date: oldDate, planned_time: oldTime, updated_at: oldVersion, ...oldPlan } = sourceBefore[0]
  assert.deepEqual(moved, { ...oldPlan, group_id: destination.group_id, planned_date: dates[3], planned_time: '21:15', updated_at: moved.updated_at })
  assert.equal(oldGroup, source.group_id)
  assert.equal(oldDate, dates[2])
  assert.equal(oldTime, '20:30')
  assert.ok(moved.updated_at > oldVersion)
  assert.ok((await planInfo(sourceBefore[1].id)).updated_at > sourceBefore[1].updated_at)
  assert.ok((await planInfo(destinationBefore[1].id)).updated_at > destinationBefore[1].updated_at)
  assert.equal((await db.query('select count(*)::int as total from planned_visits where group_id in ($1,$2)', [source.group_id, destination.group_id])).rows[0].total, 4)
  assert.deepEqual(await as(castA, 'select customer_id from planned_visits where group_id=$1 order by customer_id', [destination.group_id]),
    [{ customer_id: 1 }, { customer_id: 3 }])
  assert.deepEqual(await as(castB, 'select customer_id from planned_visits where group_id=$1 order by customer_id', [destination.group_id]),
    [{ customer_id: 4 }])
  await assert.rejects(move(payload), errorIs('40001', 'stale_member'))
})

test('validates scope, totals and all versions before changing either group', async () => {
  const source = await group(dates[4], '20:00', [1, 2, 3])
  const destination = await group(dates[5], '22:00', [4, 5])
  const input = await moveArgs(source, destination, 2, 3)
  const before = await Promise.all([groupInfo(source.group_id), groupInfo(destination.group_id), planInfo(source.id)])
  for (const forbidden of [viewer, castA, inactive, null]) await assert.rejects(move(input, forbidden), errorIs('42501'))
  await assert.rejects(move(input, owner, 'anon'), errorIs('42501'))
  for (const [index, value, code, detail] of [
    [3, '2020-01-01T00:00:00Z', '40001', 'stale_source'],
    [5, '2020-01-01T00:00:00Z', '40001', 'stale_destination'],
    [6, 1, '22023', 'source_party_size_too_small'],
    [7, 2, '22023', 'destination_party_size_too_small'],
  ]) {
    const changed = input.slice()
    changed[index] = value
    await assert.rejects(move(changed), errorIs(code, detail))
  }
  const sameGroup = await moveArgs(source, await planInfo((await groupPlans(source.group_id))[1].id), 2, 4)
  await assert.rejects(move(sameGroup), errorIs('22023', 'same_group'))
  assert.deepEqual(await Promise.all([groupInfo(source.group_id), groupInfo(destination.group_id), planInfo(source.id)]), before)
})

test('attendance is protected and actual guests count towards minimum totals', async () => {
  const source = await group(dates[6], '20:00', [1, 2])
  const destination = await group(dates[7], '22:00', [3, 4])
  const [, sourceAttended] = await groupPlans(source.group_id)
  const [, destinationAttended] = await groupPlans(destination.group_id)
  await markArrival(sourceAttended, 20)
  await markArrival(destinationAttended, 21)
  const actualBefore = await Promise.all([planInfo(sourceAttended.id), planInfo(destinationAttended.id)])
  await assert.rejects(move(await moveArgs(source, destination, 0, 3)), errorIs('22023', 'source_party_size_too_small'))
  await assert.rejects(move(await moveArgs(source, destination, 1, 2)), errorIs('22023', 'destination_party_size_too_small'))
  await assert.rejects(move(await moveArgs({ id: sourceAttended.id, group_id: source.group_id }, destination, 1, 3)),
    errorIs('40001', 'stale_member'))
  await assert.rejects(move(await moveArgs(source, destinationAttended, 1, 3)), errorIs('40001', 'stale_destination'))
  await move(await moveArgs(source, destination, 1, 3))
  assert.deepEqual(await Promise.all([planInfo(sourceAttended.id), planInfo(destinationAttended.id)]), actualBefore)
  assert.deepEqual((await db.query('select id from customer_visits order by id')).rows, [{ id: 20 }, { id: 21 }])
})

test('promotes a standalone destination and retains a zero-member source as history', async () => {
  const source = await group(dates[8], '20:00', [1, 2])
  const [, cancelled] = await groupPlans(source.group_id)
  await db.query("update planned_visits set status='キャンセル' where id=$1", [cancelled.id])
  const oldCancelled = await planInfo(cancelled.id)
  const standalone = (await db.query(`insert into planned_visits(customer_id,cast_id,planned_date,planned_time,party_size,memo)
    values(3,$1,$2,'8:15:30',1,'移動先メモ') returning id`, [castA, dates[9]])).rows[0]
  const result = await move(await moveArgs(source, standalone, 0, null), owner)
  assert.ok(result.group_id)
  assert.equal((await groupInfo(source.group_id)).party_size, null)
  assert.deepEqual(await groupPlans(source.group_id), [oldCancelled])
  assert.equal((await groupInfo(result.group_id)).party_size, null)
  const existing = await planInfo(standalone.id)
  assert.equal(existing.memo, '移動先メモ')
  assert.equal(existing.party_size, 1)
  assert.equal(existing.group_id, result.group_id)
  assert.equal(existing.planned_time, '08:15')
  assert.equal((await planInfo(source.id)).planned_time, '08:15')
})

test('rejects duplicate customers in the destination and past scheduled dates', async () => {
  const source = await group(dates[10], '20:30', [1, 2])
  const duplicateDestination = await group(dates[11], '21:00', [3, 1])
  const sourceBefore = await groupInfo(source.group_id)
  const destinationBefore = await groupInfo(duplicateDestination.group_id)
  await assert.rejects(move(await moveArgs(source, duplicateDestination, 1, 3)), errorIs('22023', 'destination_customer_exists'))
  assert.deepEqual(await groupInfo(source.group_id), sourceBefore)
  assert.deepEqual(await groupInfo(duplicateDestination.group_id), destinationBefore)
  const expired = (await db.query(`insert into planned_visits(customer_id,cast_id,planned_date,planned_time)
    values(3,$1,$2,'22:00') returning id`, [castA, dates[0]])).rows[0]
  await assert.rejects(move(await moveArgs(source, expired, 1, 2)), errorIs('40001', 'stale_destination'))
})
