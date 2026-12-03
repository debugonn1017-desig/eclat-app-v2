begin;

create function public.move_planned_visit_group_member(
  p_member_id bigint,
  p_expected_member_updated_at timestamptz,
  p_source_group_id uuid,
  p_expected_source_group_updated_at timestamptz,
  p_destination_id bigint,
  p_expected_destination_updated_at timestamptz,
  p_source_party_size integer,
  p_destination_party_size integer
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  moving_member public.planned_visits%rowtype;
  destination_anchor public.planned_visits%rowtype;
  source_group public.planned_visit_groups%rowtype;
  destination_group public.planned_visit_groups%rowtype;
  destination_group_id uuid;
  destination_date date;
  destination_time text;
  source_remaining integer;
  destination_count integer;
  saved_at timestamptz;
  business_date date := (timezone('Asia/Tokyo', statement_timestamp()) - interval '4 hours')::date;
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

  if p_member_id is null or p_member_id < 1 or p_destination_id is null or p_destination_id < 1
    or p_source_group_id is null or p_expected_member_updated_at is null
    or p_expected_source_group_updated_at is null or p_expected_destination_updated_at is null
    or p_source_party_size not between 0 and 999 or p_destination_party_size not between 1 and 999 then
    raise exception using errcode = '22023', message = '移すお客様と両方の組の合計人数を確認してください。';
  end if;

  -- Share the booking write lock with save_planned_visit_group. Existing
  -- individual updates do not take this lock, so lock their rows before
  -- checking versions and counting the active members of either group.
  perform pg_catalog.pg_advisory_xact_lock(20261203, 1216);
  select group_id into destination_group_id from public.planned_visits where id = p_destination_id;
  perform id from public.planned_visits
    where id in (p_member_id, p_destination_id) or group_id in (p_source_group_id, destination_group_id)
    order by id for update;

  select * into moving_member from public.planned_visits where id = p_member_id;
  if not found or moving_member.group_id is distinct from p_source_group_id
    or moving_member.updated_at is distinct from p_expected_member_updated_at
    or moving_member.status <> '予定' or moving_member.visit_id is not null
    or moving_member.planned_date < business_date then
    raise exception using errcode = '40001', detail = 'stale_member',
      message = '移すお客様の予定が変更されました。選び直してください。';
  end if;
  select * into destination_anchor from public.planned_visits where id = p_destination_id;
  if not found or destination_anchor.group_id is distinct from destination_group_id
    or destination_anchor.updated_at is distinct from p_expected_destination_updated_at
    or destination_anchor.status <> '予定' or destination_anchor.visit_id is not null
    or destination_anchor.planned_date < business_date then
    raise exception using errcode = '40001', detail = 'stale_destination',
      message = '移動先の予定が変更されました。選び直してください。';
  end if;
  if destination_group_id = p_source_group_id then
    raise exception using errcode = '22023', detail = 'same_group', message = '今とは別の組を選んでください。';
  end if;

  perform id from public.planned_visit_groups
    where id in (p_source_group_id, destination_group_id) order by id for update;
  select * into source_group from public.planned_visit_groups where id = p_source_group_id;
  if not found or source_group.updated_at is distinct from p_expected_source_group_updated_at then
    raise exception using errcode = '40001', detail = 'stale_source',
      message = '元の組の予定が変更されました。開き直してください。';
  end if;

  destination_date := destination_anchor.planned_date;
  destination_time := nullif(btrim(destination_anchor.planned_time), '');
  if destination_group_id is not null then
    select * into strict destination_group from public.planned_visit_groups where id = destination_group_id;
    destination_date := destination_group.planned_date;
    destination_time := destination_group.planned_time;
  elsif destination_time is not null then
    -- Legacy standalone plans can store seconds. Keep their displayed time
    -- when promoting to a group, whose time format is HH:mm.
    if destination_time !~ '^([0-9]|[01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\.[0-9]+)?)?$' then
      raise exception using errcode = '22023', detail = 'invalid_destination_time',
        message = '移動先の来店時間を確認してから組に追加してください。';
    end if;
    destination_time := lpad(split_part(destination_time, ':', 1), 2, '0') || ':' || split_part(destination_time, ':', 2);
  end if;

  if destination_anchor.customer_id = moving_member.customer_id or exists (
    select 1 from public.planned_visits
    where group_id = destination_group_id and customer_id = moving_member.customer_id
      and (status <> 'キャンセル' or visit_id is not null)
  ) then
    raise exception using errcode = '22023', detail = 'destination_customer_exists',
      message = '移動先に同じお客様が登録されています。';
  end if;

  select count(*) into source_remaining from public.planned_visits
    where group_id = p_source_group_id and id <> p_member_id
      and (status <> 'キャンセル' or visit_id is not null);
  if destination_group_id is null then
    destination_count := 2;
  else
    select count(*) + 1 into destination_count from public.planned_visits
      where group_id = destination_group_id and (status <> 'キャンセル' or visit_id is not null);
  end if;
  if p_source_party_size < source_remaining then
    raise exception using errcode = '22023', detail = 'source_party_size_too_small',
      message = '元の組の合計人数は、残るお客様の人数以上にしてください。';
  end if;
  if p_destination_party_size < destination_count then
    raise exception using errcode = '22023', detail = 'destination_party_size_too_small',
      message = '移動先の合計人数は、移動後のお客様の人数以上にしてください。';
  end if;

  saved_at := greatest(
    clock_timestamp(), moving_member.updated_at + interval '1 millisecond',
    destination_anchor.updated_at + interval '1 millisecond',
    source_group.updated_at + interval '1 millisecond', destination_group.updated_at + interval '1 millisecond'
  );
  update public.planned_visit_groups set party_size = nullif(p_source_party_size, 0), updated_at = saved_at
    where id = p_source_group_id;
  if destination_group_id is null then
    insert into public.planned_visit_groups(planned_date, planned_time, party_size, updated_at)
      values(destination_date, destination_time, p_destination_party_size, saved_at) returning id into destination_group_id;
    update public.planned_visits set group_id = destination_group_id, planned_time = destination_time
      where id = p_destination_id;
  else
    update public.planned_visit_groups set party_size = p_destination_party_size, updated_at = saved_at
      where id = destination_group_id;
  end if;

  update public.planned_visits set group_id = destination_group_id,
    planned_date = destination_date, planned_time = destination_time where id = p_member_id;
  update public.planned_visits set updated_at = greatest(saved_at, updated_at + interval '1 millisecond')
    where group_id in (p_source_group_id, destination_group_id) and status = '予定' and visit_id is null;

  return jsonb_build_object('id', p_member_id, 'source_group_id', p_source_group_id,
    'group_id', destination_group_id, 'planned_date', destination_date);
end;
$$;
revoke all on function public.move_planned_visit_group_member(bigint, timestamptz, uuid, timestamptz, bigint, timestamptz, integer, integer)
  from public, anon, authenticated;
grant execute on function public.move_planned_visit_group_member(bigint, timestamptz, uuid, timestamptz, bigint, timestamptz, integer, integer)
  to authenticated;

notify pgrst, 'reload schema';
commit;
