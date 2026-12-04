begin;

alter table public.planned_visits
  add column has_vip_room boolean not null default false;

-- Update the primary visit in the same transaction as the existing group save.
-- The original signature still supports requests that omit the VIP setting.
create function public.save_planned_visit_group(
  p_anchor_id bigint,
  p_expected_updated_at timestamptz,
  p_planned_date date,
  p_planned_time text,
  p_party_size integer,
  p_has_douhan boolean,
  p_memo text,
  p_members jsonb,
  p_cancel boolean,
  p_has_vip_room boolean
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  saved jsonb;
begin
  saved := public.save_planned_visit_group(
    p_anchor_id, p_expected_updated_at, p_planned_date, p_planned_time,
    p_party_size, p_has_douhan, p_memo, p_members, p_cancel
  );
  if not p_cancel and p_has_vip_room is not null then
    update public.planned_visits set has_vip_room = p_has_vip_room
      where id = (saved->>'id')::bigint and group_id = (saved->>'group_id')::uuid;
    if not found then
      raise exception using errcode = '42501', message = 'VIPルームの設定を保存する権限がありません。';
    end if;
  end if;
  return saved;
end;
$$;
revoke all on function public.save_planned_visit_group(bigint, timestamptz, date, text, integer, boolean, text, jsonb, boolean, boolean)
  from public, anon, authenticated;
grant execute on function public.save_planned_visit_group(bigint, timestamptz, date, text, integer, boolean, text, jsonb, boolean, boolean)
  to authenticated;

notify pgrst, 'reload schema';
commit;
