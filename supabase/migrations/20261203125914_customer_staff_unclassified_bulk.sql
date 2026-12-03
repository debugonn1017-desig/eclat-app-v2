begin;

create function customer_staff_internal.bulk_assign_customer_staff_unclassified(
  p_customer_ids bigint[],
  p_staff_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
as $$
declare
  requested_ids bigint[];
  locked_ids bigint[];
  assigned_ids bigint[];
  target_ids uuid[];
  result jsonb;
begin
  if not customer_staff_internal.can_access_unclassified(true) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;

  if array_ndims(p_customer_ids) is distinct from 1
    or cardinality(p_customer_ids) > 5000 or p_staff_id is null then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_STAFF_ASSIGNMENT';
  end if;

  if exists (select 1 from unnest(p_customer_ids) requested(id) where id is null or id <= 0) then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_STAFF_ASSIGNMENT';
  end if;

  select array_agg(id order by first_position) into requested_ids
  from (
    select id, min(position) as first_position
    from unnest(p_customer_ids) with ordinality requested(id, position)
    group by id
  ) unique_requests;

  select t.ids into target_ids from customer_staff_internal.resolve_unclassified_targets() t;
  if not (p_staff_id = any(target_ids)) then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_STAFF_TARGET';
  end if;

  -- Match the existing checkbox and single-customer writers' lock order.
  lock table public.customer_staff_assignments in share row exclusive mode;

  select t.ids into target_ids from customer_staff_internal.resolve_unclassified_targets() t;
  if not (p_staff_id = any(target_ids)) then
    raise exception using errcode = '40001', message = 'CUSTOMER_STAFF_CLASSIFICATION_CHANGED';
  end if;

  select array(
    select c.id from public.customers c
    where c.id = any(requested_ids) and c.customer_rank = '切れた'
    order by c.id
    for no key update
  ) into locked_ids;

  with inserted as (
    insert into public.customer_staff_assignments (customer_id, staff_id, assigned_by)
    select id, p_staff_id, (select auth.uid())
    from unnest(locked_ids) eligible(id)
    where not exists (
      select 1 from public.customer_staff_assignments a
      where a.customer_id = eligible.id and a.staff_id = any(target_ids)
    ) and (
      select count(*) from public.customer_staff_assignments a where a.customer_id = eligible.id
    ) < 20
    returning customer_id
  )
  select coalesce(array_agg(customer_id), array[]::bigint[]) into assigned_ids
  from inserted;

  update public.customers
  set has_customer_staff = true
  where id = any(assigned_ids) and has_customer_staff is distinct from true;

  select jsonb_build_object(
    'assigned_customer_ids', coalesce(
      jsonb_agg(requested.id::text order by requested.position) filter (where assigned.id is not null),
      '[]'::jsonb
    ),
    'skipped_customer_ids', coalesce(
      jsonb_agg(requested.id::text order by requested.position) filter (where assigned.id is null),
      '[]'::jsonb
    ),
    'staff_id', p_staff_id
  ) into result
  from unnest(requested_ids) with ordinality requested(id, position)
  left join unnest(assigned_ids) assigned(id) on assigned.id = requested.id;

  return result;
exception
  when lock_not_available or deadlock_detected then
    raise exception using errcode = '40001', message = 'CUSTOMER_STAFF_CLASSIFICATION_BUSY', detail = 'assignment_busy';
end;
$$;

create function public.bulk_assign_customer_staff_unclassified(p_customer_ids bigint[], p_staff_id uuid)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select customer_staff_internal.bulk_assign_customer_staff_unclassified(p_customer_ids, p_staff_id);
$$;

revoke all on function customer_staff_internal.bulk_assign_customer_staff_unclassified(bigint[], uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.bulk_assign_customer_staff_unclassified(bigint[], uuid)
  from public, anon, authenticated, service_role;

grant execute on function customer_staff_internal.bulk_assign_customer_staff_unclassified(bigint[], uuid) to authenticated;
grant execute on function public.bulk_assign_customer_staff_unclassified(bigint[], uuid) to authenticated;

notify pgrst, 'reload schema';
commit;
