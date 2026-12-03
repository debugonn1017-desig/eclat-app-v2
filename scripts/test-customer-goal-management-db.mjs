// Exercise the actual migration, PostgreSQL grants, RLS and month boundaries locally.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import ts from 'typescript'

const { outputText } = ts.transpileModule(readFileSync(new URL('../lib/customerGoalManagement.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
})
const { customerGoalExtractionPeriod } = await import(`data:text/javascript,${encodeURIComponent(outputText)}`)

const ids = {
  cast: '11111111-1111-4111-8111-111111111111',
  other: '22222222-2222-4222-8222-222222222222',
  editor: '33333333-3333-4333-8333-333333333333',
  viewer: '44444444-4444-4444-8444-444444444444',
  inactive: '55555555-5555-4555-8555-555555555555',
  unpermitted: '66666666-6666-4666-8666-666666666666',
}
const migration = name => readFileSync(new URL('../supabase/migrations/' + name, import.meta.url), 'utf8')
let db, today, originalData, olderVisitDate

before(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create table profiles(id uuid primary key, cast_name text, role text, is_active boolean, is_owner boolean default false);
    create table staff_permissions(staff_id uuid, permission text, enabled boolean);
    create table customers(id bigint primary key, cast_name text, nomination_status text, is_starred boolean, region text, customer_rank text);
    create table customer_visits(id bigint generated always as identity, customer_id bigint references customers(id), visit_date date, amount_spent integer, is_planned boolean);
    alter table customers enable row level security;
    alter table customer_visits enable row level security;
    create policy fixture_customers_read on customers for select to authenticated using (
      exists (select 1 from profiles p where p.id = auth.uid() and p.is_active and (p.role = 'admin' or p.cast_name = customers.cast_name))
    );
    create policy fixture_visits_read on customer_visits for select to authenticated using (
      exists (select 1 from customers c where c.id = customer_visits.customer_id)
    );
    grant usage on schema public, auth to anon, authenticated, service_role;
    grant select on profiles, customers, customer_visits to authenticated;
  `)
  for (const [name, id] of Object.entries(ids)) {
    const cast = name === 'cast' ? 'りな' : name === 'other' ? 'なみ' : null
    await db.query('insert into profiles(id,cast_name,role,is_active) values($1,$2,$3,$4)', [id, cast, cast ? 'cast' : 'admin', name !== 'inactive'])
  }
  await db.query("insert into staff_permissions values($1,'顧客.編集',true),($2,'顧客.閲覧',true)", [ids.editor, ids.viewer])
  const access = migration('20261015133000_v03133_star_logs.sql')
  await db.exec(access.slice(access.indexOf('create or replace function public.star_log_access'), access.indexOf('alter table public.customer_star_cycles')))
  await db.exec('revoke all on function public.star_log_access(bigint,boolean) from public,anon; grant execute on function public.star_log_access(bigint,boolean) to authenticated,service_role;')
  await db.exec(migration('20261103131445_v03138_customer_monthly_goals.sql'))
  await db.exec(migration('20261103134803_v03138_goal_rls_initplan.sql'))
  await db.exec(migration('20261103183109_v03144_admin_customer_goal_history.sql'))
  await db.exec(`
    insert into customers values
      (1,'りな','本指名',false,'福岡県','B'),
      (2,'りな','場内',true,'東京都','B'),
      (3,'りな','本指名',false,null,'C'),
      (4,'りな','本指名',false,'福岡県','B'),
      (5,'りな','場内',false,'福岡県','B'),
      (6,'りな','場内',true,null,'B'),
      (7,'りな','本指名',false,'福岡県','切れた'),
      (8,'りな','フリー',true,'福岡県','B'),
      (9,'なみ','本指名',false,'福岡県','B'),
      (10,'りな','本指名',false,'福岡県','B'),
      (11,'りな','本指名',false,'福岡県','B'),
      (12,'りな','場内',true,' 未設定 ','B'),
      (13,'りな','本指名',true,null,'B'),
      (14,'りな','場内',true,'東京都','B'),
      (15,'なみ','本指名',true,'福岡県','B'),
      (16,'りな','本指名',true,'福岡県','切れた'),
      (17,'りな','本指名',true,'福岡県','B');
    with dates as (
      select timezone('Asia/Tokyo', now())::date today,
        (date_trunc('month', timezone('Asia/Tokyo', now())) - interval '2 months')::date start
    )
    insert into customer_visits(customer_id,visit_date,amount_spent,is_planned)
    select 1,start,12000,false from dates
    union all select 1,start-10,1000,false from dates, generate_series(1,1100)
    union all select 1,today,5000,null from dates
    union all select 1,today,999999,true from dates
    union all select 1,today+1,999999,false from dates
    union all select 4,start-1,9000,false from dates
    union all select n,today,1000,false from dates, unnest(array[2,3,5,6,7,8,9,12]) n
    union all select 10,today,2000,true from dates
    union all select 11,today+1,2000,false from dates
    union all select 13,start-1,7000,null from dates
    union all select 14,start-1,4000,false from dates
    union all select n,today,6000,true from dates, unnest(array[14,17]) n
    union all select n,today+1,8000,false from dates, unnest(array[14,17]) n;
  `)
  today = (await db.query("select timezone('Asia/Tokyo',now())::date::text today")).rows[0].today
  olderVisitDate = (await db.query('select visit_date::text from customer_visits where customer_id=13')).rows[0].visit_date
  await as('cast', 'insert into customer_monthly_goals(cast_id,month,customer_id,note) values($1,$2,2,$3)', [ids.cast, firstOfMonth(), '既存の目標'])
  const beforeManagement = await snapshot()
  await db.exec(migration('20261203090204_customer_goal_management.sql'))
  assert.deepEqual(await snapshot(), beforeManagement)
  await as('cast', 'insert into customer_monthly_goals(cast_id,month,customer_id,note) values($1,$2,4,$3)', [ids.cast, firstOfMonth(), '抽出期間外になるお客様の目標'])
  originalData = await snapshot()
  await db.exec(migration('20261203131054_customer_goal_management_three_months.sql'))
  await db.exec(migration('20261203140003_customer_goal_management_starred_without_recent_visit.sql'))
})
after(async () => { await db?.close() })

function firstOfMonth() { return today.slice(0, 7) + '-01' }

async function as(user, sql, args = [], role = 'authenticated') {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [ids[user] ?? ''])
  await db.exec('set role ' + role)
  try {
    return (await db.query(sql, args)).rows
  } finally {
    await db.exec('reset role')
  }
}

async function snapshot() {
  return (await db.query(`
    select jsonb_build_object(
      'customers',(select jsonb_agg(to_jsonb(c) order by id) from customers c),
      'visits',(select jsonb_agg(to_jsonb(v) order by id) from customer_visits v),
      'goals',(select jsonb_agg(to_jsonb(g) order by customer_id) from customer_monthly_goals g)
    ) snapshot
  `)).rows[0].snapshot
}

async function metrics(user, customers = [1,2,3,4,5,6,7,8,9,10,11,12]) {
  return as(user, `select customer_id,last_visit::text,total_sales,total_visits
    from public.customer_goal_management_metrics($1::bigint[]) order by customer_id`, [customers])
}

const rlsError = error => error.code === '42501'

test('migration retains the original customers, visits and monthly goals', async () => {
  assert.deepEqual(await snapshot(), originalData)
  assert.deepEqual(await as('cast', 'select note from customer_monthly_goals where customer_id=4'), [{ note: '抽出期間外になるお客様の目標' }])
  assert.deepEqual(await as('cast', 'update customer_monthly_goals set target_visits=4 where customer_id=4 returning target_visits'), [])
})

test('the extraction period starts two calendar months before today, including across a year boundary', () => {
  assert.deepEqual(customerGoalExtractionPeriod('2026-12-03'), { periodStart: '2026-10-01', periodEnd: '2026-12-03' })
  assert.deepEqual(customerGoalExtractionPeriod('2027-01-01'), { periodStart: '2026-11-01', periodEnd: '2027-01-01' })
})

test('three calendar months govern eligibility for non-starred honshimei and starred banai, with all actual history in the totals', async () => {
  const rows = await metrics('cast')
  assert.deepEqual(rows.map(row => row.customer_id), [1,2,3])
  assert.deepEqual(rows[0], { customer_id: 1, last_visit: today, total_sales: 1117000, total_visits: 1102 })
  assert.deepEqual(await metrics('cast', [1, 1]), [rows[0]])
  assert.deepEqual(await metrics('cast', Array(201).fill(1)), [])
  assert.deepEqual((await metrics('viewer')).map(row => row.customer_id), [1,2,3,9])
  assert.deepEqual(await metrics('unpermitted'), [])
  assert.deepEqual(await metrics('inactive'), [])
  await assert.rejects(as(null, 'select public.customer_goal_management_metrics(array[1]::bigint[])', [], 'anon'), rlsError)
})

test('starred honshimei appear with older or no actual visits and preserve cast and staff scopes', async () => {
  const customerIds = [4, 6, 8, 12, 13, 14, 15, 16, 17]
  const older = { customer_id: 13, last_visit: olderVisitDate, total_sales: 7000, total_visits: 1 }
  const noActuals = customer_id => ({ customer_id, last_visit: null, total_sales: 0, total_visits: 0 })
  assert.deepEqual(await metrics('cast', customerIds), [older, noActuals(17)])
  assert.deepEqual(await metrics('other', customerIds), [noActuals(15)])
  assert.deepEqual(await metrics('viewer', customerIds), [older, noActuals(15), noActuals(17)])
  assert.deepEqual(await metrics('unpermitted', customerIds), [])
  assert.deepEqual(await metrics('inactive', customerIds), [])
  assert.deepEqual(await metrics(null, customerIds), [])
})

test('non-starred honshimei goals save only within the assigned rolling cohort', async () => {
  const insert = (user, customer, cast = ids.cast) => as(user, `insert into customer_monthly_goals(cast_id,month,customer_id,target_sales,target_visits,note)
    values($1,$2,$3,10000,3,'月別目標') returning customer_id,revision`, [cast, firstOfMonth(), customer])
  assert.deepEqual(await insert('cast', 1), [{ customer_id: 1, revision: 1 }])
  assert.deepEqual(await insert('editor', 3), [{ customer_id: 3, revision: 1 }])
  for (const customer of [4,5,7,9,10,11]) await assert.rejects(insert('cast', customer), rlsError)
  await assert.rejects(insert('other', 1), rlsError)
  await assert.rejects(insert('viewer', 9, ids.other), rlsError)

  const update = (user, revision) => as(user, `update customer_monthly_goals set target_visits=4
    where customer_id=1 and revision=$1 returning target_visits,revision`, [revision])
  assert.deepEqual(await update('viewer', 1), [])
  assert.deepEqual(await update('cast', 1), [{ target_visits: 4, revision: 2 }])
  assert.deepEqual(await update('cast', 1), [])
  assert.equal((await as('cast', 'select note from customer_monthly_goals where customer_id=2'))[0].note, '既存の目標')
})

test('starred honshimei can save goals even without an actual visit', async () => {
  const insert = (user, customer) => as(user, `insert into customer_monthly_goals(cast_id,month,customer_id,target_sales)
    values($1,$2,$3,50000) returning customer_id,target_sales`, [ids.cast, firstOfMonth(), customer])
  assert.deepEqual(await insert('cast', 17), [{ customer_id: 17, target_sales: 50000 }])
  await assert.rejects(insert('viewer', 13), rlsError)
  assert.deepEqual(await insert('editor', 13), [{ customer_id: 13, target_sales: 50000 }])
})

test('event preferences obey customer edit permissions and follow the customer after reassignment', async () => {
  const insert = (user, customer) => as(user, `insert into customer_goal_event_eligibility(customer_id,event_eligible)
    values($1,true) returning customer_id,event_eligible`, [customer])
  const read = user => as(user, 'select customer_id,event_eligible from customer_goal_event_eligibility order by customer_id')
  const update = user => as(user, 'update customer_goal_event_eligibility set event_eligible=false where customer_id=1 returning event_eligible')
  assert.deepEqual(await insert('cast', 1), [{ customer_id: 1, event_eligible: true }])
  await assert.rejects(insert('cast', 9), rlsError)
  await assert.rejects(insert('viewer', 9), rlsError)
  await assert.rejects(as('cast', 'update customer_goal_event_eligibility set customer_id=3 where customer_id=1'), rlsError)
  assert.deepEqual(await read('other'), [])
  assert.equal((await read('viewer')).length, 1)
  assert.deepEqual(await update('viewer'), [])
  assert.deepEqual(await update('editor'), [{ event_eligible: false }])
  assert.deepEqual(await update('cast'), [{ event_eligible: false }])

  await db.query("update customers set cast_name='なみ' where id=1")
  assert.deepEqual(await read('cast'), [])
  assert.deepEqual(await read('other'), [{ customer_id: 1, event_eligible: false }])
  assert.deepEqual(await as('other', 'select cast_id from customer_monthly_goals where customer_id=1'), [])
  assert.deepEqual(await as('viewer', 'select cast_id from customer_monthly_goals where customer_id=1'), [{ cast_id: ids.cast }])
})
