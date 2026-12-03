begin;

-- Keep the existing monthly goal rows and revision history. A non-starred
-- honshimei can be edited if an actual visit is in the rolling four-month window.
create function public.customer_goal_management_has_recent_visit(p_customer_id bigint)
returns boolean language sql stable security invoker set search_path = '' as $$
  select public.star_log_access(p_customer_id, false) and exists (
    select 1
    from public.customer_visits v
    where v.customer_id = p_customer_id
      and v.is_planned is not true
      and v.visit_date between
        (date_trunc('month', timezone('Asia/Tokyo', now())) - interval '3 months')::date
        and timezone('Asia/Tokyo', now())::date
  );
$$;
revoke all on function public.customer_goal_management_has_recent_visit(bigint) from public, anon, authenticated;
grant execute on function public.customer_goal_management_has_recent_visit(bigint) to authenticated;

alter policy monthly_goals_insert on public.customer_monthly_goals to authenticated with check (
  public.star_log_access(customer_id, true) and exists (
    select 1 from public.customers c join public.profiles p on p.id = customer_monthly_goals.cast_id
    where c.id = customer_monthly_goals.customer_id
      and c.cast_name = p.cast_name and p.role = 'cast' and p.is_active
      and (p.id = (select auth.uid()) or (select v.role from public.profiles v where v.id = (select auth.uid())) = 'admin')
      and (c.is_starred or (c.nomination_status = '本指名' and c.customer_rank is distinct from '切れた'
          and public.customer_goal_management_has_recent_visit(c.id)))
  )
);
alter policy monthly_goals_update on public.customer_monthly_goals to authenticated using (
  public.star_log_access(customer_id, true) and exists (
    select 1 from public.customers c join public.profiles p on p.id = customer_monthly_goals.cast_id
    where c.id = customer_monthly_goals.customer_id
      and c.cast_name = p.cast_name and p.role = 'cast' and p.is_active
      and (p.id = (select auth.uid()) or (select v.role from public.profiles v where v.id = (select auth.uid())) = 'admin')
      and (c.is_starred or (c.nomination_status = '本指名' and c.customer_rank is distinct from '切れた'
          and public.customer_goal_management_has_recent_visit(c.id)))
  )
) with check (
  public.star_log_access(customer_id, true) and exists (
    select 1 from public.customers c join public.profiles p on p.id = customer_monthly_goals.cast_id
    where c.id = customer_monthly_goals.customer_id
      and c.cast_name = p.cast_name and p.role = 'cast' and p.is_active
      and (p.id = (select auth.uid()) or (select v.role from public.profiles v where v.id = (select auth.uid())) = 'admin')
      and (c.is_starred or (c.nomination_status = '本指名' and c.customer_rank is distinct from '切れた'
          and public.customer_goal_management_has_recent_visit(c.id)))
  )
);

-- This is a customer-level preference, independent of the selected target month.
create table public.customer_goal_event_eligibility (
  customer_id bigint primary key references public.customers(id) on delete cascade,
  event_eligible boolean not null
);
alter table public.customer_goal_event_eligibility enable row level security;
create policy goal_event_read on public.customer_goal_event_eligibility for select to authenticated
  using (public.star_log_access(customer_id, false));
create policy goal_event_insert on public.customer_goal_event_eligibility for insert to authenticated
  with check (public.star_log_access(customer_id, true));
create policy goal_event_update on public.customer_goal_event_eligibility for update to authenticated
  using (public.star_log_access(customer_id, true))
  with check (public.star_log_access(customer_id, true));
revoke all on public.customer_goal_event_eligibility from public, anon, authenticated;
grant select, insert(customer_id, event_eligible), update(event_eligible) on public.customer_goal_event_eligibility to authenticated;

-- The list needs totals, not years of visit rows in the application process.
-- The caller's underlying customer and visit RLS policies also apply.
create function public.customer_goal_management_metrics(p_ids bigint[])
returns table(customer_id bigint, last_visit date, total_sales bigint, total_visits bigint)
language sql stable security invoker set search_path = '' as $$
  with eligible as (
    select c.id
    from public.customers c
    where c.id = any(p_ids) and cardinality(p_ids) between 1 and 200
      and c.customer_rank is distinct from '切れた'
      and (
        c.nomination_status = '本指名'
        or (c.nomination_status = '場内' and c.is_starred and btrim(c.region::text) not in ('', '未設定'))
      )
      and public.customer_goal_management_has_recent_visit(c.id)
  )
  select v.customer_id, max(v.visit_date), coalesce(sum(v.amount_spent), 0)::bigint, count(*)
  from eligible e join public.customer_visits v on v.customer_id = e.id
  where v.is_planned is not true and v.visit_date <= timezone('Asia/Tokyo', now())::date
  group by v.customer_id;
$$;
revoke all on function public.customer_goal_management_metrics(bigint[]) from public, anon, authenticated;
grant execute on function public.customer_goal_management_metrics(bigint[]) to authenticated;

commit;
