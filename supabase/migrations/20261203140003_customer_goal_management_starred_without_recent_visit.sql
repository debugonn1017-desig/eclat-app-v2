begin;

-- Starred honshimei customers may appear before their first actual visit.
create or replace function public.customer_goal_management_metrics(p_ids bigint[])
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
      and case when c.nomination_status = '本指名' and c.is_starred then public.star_log_access(c.id, false)
               else public.customer_goal_management_has_recent_visit(c.id)
           end
  )
  select e.id, max(v.visit_date), coalesce(sum(v.amount_spent), 0)::bigint, count(v.customer_id)
  from eligible e
  left join public.customer_visits v on v.customer_id = e.id
    and v.is_planned is not true and v.visit_date <= timezone('Asia/Tokyo', now())::date
  group by e.id;
$$;

commit;
