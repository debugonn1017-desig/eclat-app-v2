begin;

-- Keep the privileged implementations outside the Data API's public schema.
create schema customer_staff_internal;
revoke all on schema customer_staff_internal from public, anon, authenticated, service_role;
grant usage on schema customer_staff_internal to authenticated;

create function customer_staff_internal.can_access_unclassified(p_write boolean)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = (select auth.uid())
      and p.role = 'admin'
      and p.is_active is true
      and (p.is_owner is true or exists (
        select 1
        from public.staff_permissions s
        where s.staff_id = p.id and s.enabled is true
          and (s.permission in ('顧客.編集', '顧客.担当')
            or (not p_write and s.permission in ('顧客.閲覧', '顧客.全店分析')))
      ))
  );
$$;

create function customer_staff_internal.resolve_unclassified_targets()
returns table (ids uuid[], targets jsonb)
language plpgsql
stable
set search_path = ''
as $$
declare
  target_name_count integer;
begin
  select array_agg(p.id), count(distinct target.display_name),
    jsonb_agg(jsonb_build_object('id', p.id, 'display_name', target.display_name) order by target.display_order)
  into ids, target_name_count, targets
  from (values ('中村', 1), ('フルカワ', 2)) target(display_name, display_order)
  join public.profiles p on btrim(p.display_name, E' \t\r\n　') = target.display_name
  where p.role = 'admin' and p.is_active is true
    and exists (
      select 1
      from public.staff_permissions s
      where s.staff_id = p.id and s.permission = '顧客.担当' and s.enabled is true
    );

  if target_name_count <> 2 or cardinality(ids) <> 2 then
    raise exception using errcode = '55000', message = 'CUSTOMER_STAFF_TARGETS_UNAVAILABLE', detail = 'targets_unavailable';
  end if;
  return next;
end;
$$;

create index customers_severed_staff_classification_ids_idx
  on public.customers (id) where customer_rank = '切れた';

create function customer_staff_internal.list_customer_staff_unclassified(
  p_cursor bigint,
  p_limit integer,
  p_query text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  target_ids uuid[];
  targets jsonb;
  keyword text := lower(btrim(coalesce(p_query, '')));
  result jsonb;
begin
  if not customer_staff_internal.can_access_unclassified(false) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;

  if p_cursor <= 0 or p_limit is null or p_limit not between 1 and 100 or length(keyword) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_STAFF_PAGE';
  end if;

  select t.ids, t.targets into target_ids, targets
  from customer_staff_internal.resolve_unclassified_targets() t;

  with matching as (
    select c.id from public.customers c
    where c.customer_rank = '切れた'
      and not exists (
        select 1 from public.customer_staff_assignments a
        where a.customer_id = c.id and a.staff_id = any(target_ids)
      )
      and (keyword = ''
        or strpos(lower(coalesce(c.customer_name, '')), keyword) > 0
        or strpos(lower(coalesce(c.nickname, '')), keyword) > 0
        or strpos(lower(coalesce(c.cast_name, '')), keyword) > 0)
  ), page_ids as (
    select m.id from matching m
    where p_cursor is null or m.id < p_cursor
    order by m.id desc
    limit p_limit + 1
  ), visible_ids as (
    select p.id from page_ids p order by p.id desc limit p_limit
  )
  select jsonb_build_object(
    'targets', targets,
    'customers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id::text,
        'customer_name', c.customer_name,
        'nickname', c.nickname,
        'cast_name', c.cast_name,
        'region', c.region
      ) order by c.id desc)
      from visible_ids v join public.customers c on c.id = v.id
    ), '[]'::jsonb),
    'total_count', (select count(*) from matching),
    'next_cursor', case when (select count(*) from page_ids) > p_limit
      then (select min(v.id)::text from visible_ids v)
    end
  ) into result;

  return result;
end;
$$;

create function customer_staff_internal.assign_customer_staff_unclassified(
  p_customer_id bigint,
  p_staff_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
as $$
declare
  target_ids uuid[];
begin
  if not customer_staff_internal.can_access_unclassified(true) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;

  if p_customer_id is null or p_customer_id <= 0 or p_staff_id is null then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_STAFF_ASSIGNMENT';
  end if;

  select t.ids into target_ids from customer_staff_internal.resolve_unclassified_targets() t;
  if not (p_staff_id = any(target_ids)) then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_STAFF_TARGET';
  end if;

  -- The existing checkbox writer updates assignment rows before the customer
  -- flag. Acquire the write lock in the same order; reads remain concurrent.
  lock table public.customer_staff_assignments in share row exclusive mode;

  select t.ids into target_ids from customer_staff_internal.resolve_unclassified_targets() t;
  if not (p_staff_id = any(target_ids)) then
    raise exception using errcode = '40001', message = 'CUSTOMER_STAFF_CLASSIFICATION_CHANGED';
  end if;

  perform 1 from public.customers c
  where c.id = p_customer_id and c.customer_rank = '切れた'
  for no key update;

  if not found or exists (
    select 1 from public.customer_staff_assignments a
    where a.customer_id = p_customer_id and a.staff_id = any(target_ids)
  ) then
    raise exception using errcode = '40001', message = 'CUSTOMER_STAFF_CLASSIFICATION_CHANGED';
  end if;

  if (select count(*) from public.customer_staff_assignments a where a.customer_id = p_customer_id) >= 20 then
    raise exception using errcode = '22023', message = 'CUSTOMER_STAFF_IDS_TOO_MANY', detail = 'assignment_limit';
  end if;

  insert into public.customer_staff_assignments (customer_id, staff_id, assigned_by)
  values (p_customer_id, p_staff_id, auth.uid());

  update public.customers set has_customer_staff = true
  where id = p_customer_id and has_customer_staff is distinct from true;

  return jsonb_build_object('customer_id', p_customer_id::text, 'staff_id', p_staff_id);
exception
  when lock_not_available or deadlock_detected then
    raise exception using errcode = '40001', message = 'CUSTOMER_STAFF_CLASSIFICATION_BUSY', detail = 'assignment_busy';
end;
$$;

create function public.list_customer_staff_unclassified(p_cursor bigint, p_limit integer, p_query text)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select customer_staff_internal.list_customer_staff_unclassified(p_cursor, p_limit, p_query);
$$;

create function public.assign_customer_staff_unclassified(p_customer_id bigint, p_staff_id uuid)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select customer_staff_internal.assign_customer_staff_unclassified(p_customer_id, p_staff_id);
$$;

revoke all on all functions in schema customer_staff_internal from public, anon, authenticated, service_role;
revoke all on function public.list_customer_staff_unclassified(bigint, integer, text) from public, anon, authenticated, service_role;
revoke all on function public.assign_customer_staff_unclassified(bigint, uuid) from public, anon, authenticated, service_role;

grant execute on function customer_staff_internal.list_customer_staff_unclassified(bigint, integer, text) to authenticated;
grant execute on function customer_staff_internal.assign_customer_staff_unclassified(bigint, uuid) to authenticated;
grant execute on function public.list_customer_staff_unclassified(bigint, integer, text) to authenticated;
grant execute on function public.assign_customer_staff_unclassified(bigint, uuid) to authenticated;

notify pgrst, 'reload schema';
commit;
