begin;

-- Existing personal plans remain the per-customer record. The group owns the
-- shared schedule and total, while each pending member mirrors date/time.
create table public.planned_visit_groups (
  id uuid primary key default gen_random_uuid(),
  planned_date date not null,
  planned_time text,
  party_size integer check (party_size between 1 and 999),
  updated_at timestamptz not null default now(),
  check (planned_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
);
alter table public.planned_visits
  add column group_id uuid references public.planned_visit_groups(id);
create index planned_visits_group_id_idx on public.planned_visits(group_id) where group_id is not null;
alter table public.planned_visit_groups enable row level security;
revoke all on public.planned_visit_groups from public, anon, authenticated;
grant select on public.planned_visit_groups to authenticated;
create policy planned_visit_groups_staff_read on public.planned_visit_groups
  for select to authenticated using (
    (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.role = 'admin' and p.is_active
        and (p.is_owner or exists (
          select 1 from public.staff_permissions s where s.staff_id = p.id and s.enabled
            and s.permission in ('顧客.閲覧', '顧客.編集', '顧客.担当', '顧客.全店分析')
        ))
    ))
  );

-- Older visit screens can finish/cancel their individual row, but editing
-- the shared date/time or membership must go through the group operation.
create function public.guard_planned_visit_group_member()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if current_user in ('authenticated', 'anon') and (
    (tg_op = 'INSERT' and new.group_id is not null)
    or (tg_op = 'UPDATE' and (
      new.group_id is distinct from old.group_id
      or (old.group_id is not null and (
        new.planned_date is distinct from old.planned_date
        or new.planned_time is distinct from old.planned_time
        or new.customer_id is distinct from old.customer_id
        or new.cast_id is distinct from old.cast_id
        or (old.status <> '予定' and new.status = '予定')
      ))
    ))
  ) then
    raise exception using errcode = '23514',
      message = '同じ組の来店日時やお客様は、接客カレンダーの組の予定から編集してください。';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_planned_visit_group_member() from public, anon, authenticated;
create trigger guard_planned_visit_group_member
before insert or update of group_id, planned_date, planned_time, customer_id, cast_id, status
on public.planned_visits for each row execute function public.guard_planned_visit_group_member();

create function public.save_planned_visit_group(
  p_anchor_id bigint,
  p_expected_updated_at timestamptz,
  p_planned_date date,
  p_planned_time text,
  p_party_size integer,
  p_has_douhan boolean,
  p_memo text,
  p_members jsonb,
  p_cancel boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  anchor public.planned_visits%rowtype;
  linked public.planned_visits%rowtype;
  member record;
  booking public.planned_visit_groups%rowtype;
  business_date date := (timezone('Asia/Tokyo', statement_timestamp()) - interval '4 hours')::date;
  group_key uuid;
  result_id bigint := p_anchor_id;
  member_id bigint;
  member_count integer;
  save_time timestamptz;
  member_memo text := nullif(btrim(p_memo), '');
begin
  if not exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin' and p.is_active
      and (p.is_owner or exists (
        select 1 from public.staff_permissions s where s.staff_id = p.id and s.enabled
          and s.permission in ('顧客.編集', '顧客.担当')
      ))
  ) then
    raise exception using errcode = '42501', message = '顧客の閲覧・編集権限が必要です。';
  end if;

  if p_cancel is null or p_members is null or jsonb_typeof(p_members) <> 'array' then
    raise exception using errcode = '22023', message = '来店予定の入力内容を確認してください。';
  end if;
  if jsonb_array_length(p_members) > 99 then
    raise exception using errcode = '22023', message = '同じ組に一度に追加できるお客様は99名までです。';
  end if;

  -- Lock group operations in one order, then lock the actual rows so an
  -- individual cancellation or arrival cannot race the pending-member update.
  perform pg_catalog.pg_advisory_xact_lock(20261203, 1216);
  if p_anchor_id is not null then
    select * into anchor from public.planned_visits where id = p_anchor_id for update;
    if not found or anchor.status <> '予定' or anchor.visit_id is not null
      or anchor.planned_date < business_date or p_expected_updated_at is null
      or anchor.updated_at <> p_expected_updated_at then
      raise exception using errcode = '40001', message = '来店予定が変更されました。開き直してください。';
    end if;
    group_key := anchor.group_id;
  end if;

  if group_key is not null then
    select * into strict booking from public.planned_visit_groups where id = group_key for update;
    perform id from public.planned_visits where group_id = group_key order by id for update;
  end if;

  save_time := greatest(
    clock_timestamp(),
    coalesce(anchor.updated_at + interval '1 millisecond', '-infinity'::timestamptz),
    coalesce(booking.updated_at + interval '1 millisecond', '-infinity'::timestamptz)
  );

  if p_cancel then
    if group_key is null or jsonb_array_length(p_members) <> 0 then
      raise exception using errcode = '22023', message = 'キャンセルする組の予定を確認してください。';
    end if;
    update public.planned_visit_groups set updated_at = save_time where id = group_key;
    update public.planned_visits set status = 'キャンセル',
      updated_at = greatest(save_time, updated_at + interval '1 millisecond')
      where group_id = group_key and status = '予定' and visit_id is null;
    return jsonb_build_object('id', anchor.id, 'group_id', group_key, 'planned_date', booking.planned_date);
  end if;

  if p_planned_date is null or p_planned_date < business_date or p_planned_date > date '9999-12-31'
    or (p_planned_time is not null and p_planned_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
    or (p_party_size is not null and p_party_size not between 1 and 999)
    or char_length(member_memo) > 2000 then
    raise exception using errcode = '22023', message = '来店日・時間・合計人数・メモを確認してください。';
  end if;

  member_count := jsonb_array_length(p_members) +
    case
      when group_key is not null then (
        select count(*)::integer from public.planned_visits
        where group_id = group_key and status = '予定' and visit_id is null
      )
      when p_anchor_id is not null then 1
      else 0
    end;
  if group_key is null and member_count < 2 then
    raise exception using errcode = '22023', message = '同じ組のお客様を2名以上選んでください。';
  end if;
  if p_party_size < member_count then
    raise exception using errcode = '22023', detail = 'party_size_too_small',
      message = '合計人数は登録するお客様の人数以上にしてください。';
  end if;

  if group_key is not null
    and (booking.planned_date <> p_planned_date or booking.planned_time is distinct from p_planned_time)
    and exists (
      select 1 from public.planned_visits
      where group_id = group_key and (status = '来店済み' or visit_id is not null)
    ) then
    raise exception using errcode = '40001',
      message = '来店済みのお客様がいる組の来店日時は変更できません。';
  end if;

  if group_key is null then
    insert into public.planned_visit_groups(planned_date, planned_time, party_size, updated_at)
      values(p_planned_date, p_planned_time, p_party_size, save_time)
      returning id into group_key;
  else
    update public.planned_visit_groups
      set planned_date = p_planned_date, planned_time = p_planned_time, party_size = p_party_size, updated_at = save_time
      where id = group_key;
  end if;

  if p_anchor_id is not null then
    update public.planned_visits set group_id = group_key, planned_date = p_planned_date,
      planned_time = p_planned_time, has_douhan = coalesce(p_has_douhan, has_douhan), memo = member_memo,
      updated_at = save_time
      where id = p_anchor_id;
  end if;

  -- Lock referenced customer/profile rows against reassignment during validation.
  for member in
    select
      (m.value ->> 'customer_id')::bigint as customer_id,
      (m.value ->> 'cast_id')::uuid as cast_id,
      (m.value ->> 'existing_plan_id')::bigint as existing_plan_id,
      (m.value ->> 'expected_updated_at')::timestamptz as expected_updated_at
    from jsonb_array_elements(p_members) with ordinality m(value, position)
    order by m.position
  loop
    perform c.id from public.customers c join public.profiles p on p.id = member.cast_id
      where c.id = member.customer_id and p.role = 'cast' and p.is_active
        and nullif(p.cast_name, '') is not null and c.cast_name = p.cast_name
      for share of c, p;
    if not found then
      raise exception using errcode = '40001', message = 'お客様の現在の担当キャストを確認してください。';
    end if;

    if exists (
      select 1 from public.planned_visits where group_id = group_key and customer_id = member.customer_id
    ) then
      raise exception using errcode = '22023', message = '同じ組に同じお客様を複数登録できません。';
    end if;

    if member.existing_plan_id is not null then
      select * into linked from public.planned_visits where id = member.existing_plan_id for update;
      if not found or linked.customer_id <> member.customer_id or linked.cast_id <> member.cast_id
        or linked.group_id is not null or linked.planned_date <> p_planned_date
        or linked.status <> '予定' or linked.visit_id is not null
        or (member.expected_updated_at is not null and linked.updated_at <> member.expected_updated_at) then
        raise exception using errcode = '40001', message = '追加する既存の来店予定が変更されました。選び直してください。';
      end if;
      update public.planned_visits set group_id = group_key, planned_time = p_planned_time,
        updated_at = greatest(save_time, updated_at + interval '1 millisecond')
        where id = linked.id returning id into member_id;
    else
      if exists (
        select 1 from public.planned_visits
        where customer_id = member.customer_id and planned_date = p_planned_date
          and status = '予定' and visit_id is null
      ) then
        raise exception using errcode = '40001', detail = 'existing_plan_required',
          message = '同じ日の来店予定があります。既存の予定を選んで同じ組に追加してください。';
      end if;

      insert into public.planned_visits(customer_id, cast_id, group_id, planned_date, planned_time, has_douhan, memo, updated_at)
        values(member.customer_id, member.cast_id, group_key, p_planned_date, p_planned_time,
          case when result_id is null then coalesce(p_has_douhan, false) else false end,
          case when result_id is null then member_memo else null end, save_time)
        returning id into member_id;
    end if;
    result_id := coalesce(result_id, member_id);
  end loop;

  -- Actual and cancelled member rows keep their original schedule and details.
  -- Taking every pending member's version forward invalidates editors opened
  -- through another cast filter or an older snapshot of this group.
  update public.planned_visits
    set planned_date = p_planned_date, planned_time = p_planned_time,
        updated_at = greatest(save_time, updated_at + interval '1 millisecond')
    where group_id = group_key and status = '予定' and visit_id is null;

  return jsonb_build_object('id', result_id, 'group_id', group_key, 'planned_date', p_planned_date);
exception
  when invalid_text_representation or numeric_value_out_of_range or invalid_datetime_format or datetime_field_overflow then
    raise exception using errcode = '22023', message = 'お客様と来店予定の入力内容を確認してください。';
end;
$$;
revoke all on function public.save_planned_visit_group(bigint, timestamptz, date, text, integer, boolean, text, jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.save_planned_visit_group(bigint, timestamptz, date, text, integer, boolean, text, jsonb, boolean)
  to authenticated;

notify pgrst, 'reload schema';
commit;
