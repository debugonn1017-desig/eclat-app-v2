begin;

-- Include actual visits from the first of two months ago through today in JST.
create or replace function public.customer_goal_management_has_recent_visit(p_customer_id bigint)
returns boolean language sql stable security invoker set search_path = '' as $$
  select public.star_log_access(p_customer_id, false) and exists (
    select 1
    from public.customer_visits v
    where v.customer_id = p_customer_id
      and v.is_planned is not true
      and v.visit_date between
        (date_trunc('month', timezone('Asia/Tokyo', now())) - interval '2 months')::date
        and timezone('Asia/Tokyo', now())::date
  );
$$;

commit;
