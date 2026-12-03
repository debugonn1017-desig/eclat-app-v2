-- 来店ごとの会議記録に「普段よく飲みにいく店舗」の任意入力を追加する。
-- 既存の履歴、顧客メモ、来店、売上、RLS、ACL、監査トリガーは変更しない。
-- 適用順: このmigration → 読取りverification → アプリ公開。
begin;

create or replace function public.customer_meeting_values_valid(v jsonb) returns boolean
language plpgsql immutable security invoker set search_path=public,pg_temp as $$
declare k text; lim integer;
begin
  if v is null or jsonb_typeof(v)<>'object' then return false; end if;
  if octet_length((v - 'regular_venues')::text)>40000 then return false; end if;
  if (select count(*) from jsonb_object_keys(v - array['repeat','regular_venues']))<>17 or v - array['priority','in_time','out_time','table_number','party_size','honshimei','nomination_route','after_place','after_casts','regular_venues','next_info','contact_content','follow_period','thank_you','rally','action','repeat','meeting_amount','meeting_unit_price'] <> '{}'::jsonb then return false; end if;
  if coalesce(v->>'priority','') not in ('高','中','低') or coalesce(v->>'follow_period','') not in ('1週間','2週間','1ヶ月','2ヶ月','未設定') then return false; end if;
  foreach k in array array['in_time','out_time'] loop
    if v->k<>'null'::jsonb and (jsonb_typeof(v->k)<>'string' or v->>k !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') then return false; end if;
  end loop;
  for k,lim in select * from (values ('table_number',20),('honshimei',100),('nomination_route',500),('after_place',200),('after_casts',200),('next_info',4000),('contact_content',4000)) as limits(k,lim) loop
    if jsonb_typeof(v->k)<>'string' or char_length(v->>k)>lim then return false; end if;
  end loop;
  foreach k in array array['party_size','meeting_amount','meeting_unit_price'] loop
    if v->k<>'null'::jsonb then
      if jsonb_typeof(v->k)<>'number' or v->>k !~ '^[0-9]+$' then return false; end if;
      if k='party_size' and (v->>k)::numeric not between 1 and 99 then return false; end if;
      if k<>'party_size' and (v->>k)::numeric not between 0 and 999999999 then return false; end if;
    end if;
  end loop;
  foreach k in array array['thank_you','rally','action'] loop
    if jsonb_typeof(v->k)<>'boolean' then return false; end if;
  end loop;
  if v ? 'repeat' and jsonb_typeof(v->'repeat')<>'boolean' then return false; end if;
  if v ? 'regular_venues' and (jsonb_typeof(v->'regular_venues')<>'string' or char_length(v->>'regular_venues')>500) then return false; end if;
  return true;
end $$;

create or replace function public.save_customer_meeting(p_customer_id bigint,p_visit_id bigint,p_expected_visit_date date,p_expected_revision integer,p_request_id uuid,p_values jsonb)
returns public.customer_meeting_records language plpgsql security invoker set search_path=public,pg_temp as $$
declare existing public.customer_meeting_records%rowtype; previous public.customer_meeting_records%rowtype; saved public.customer_meeting_records%rowtype; v record; effective_values jsonb; compared_values jsonb;
begin
  if auth.uid() is null or not public.star_log_access(p_customer_id,true) then raise exception 'このお客様の会議記録を編集できません' using errcode='42501'; end if;
  if not public.customer_meeting_values_valid(p_values) or p_expected_revision is null or p_expected_revision<0 or p_expected_revision>=2147483647 or p_request_id is null or p_expected_visit_date is null then raise exception '会議入力の形式が不正です' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('customer_meeting:'||p_visit_id::text,0));
  perform 1 from public.customers where id=p_customer_id for share;
  if not found or not public.star_log_access(p_customer_id,true) then raise exception '担当または権限が変わっています' using errcode='42501'; end if;
  select * into existing from public.customer_meeting_records where request_id=p_request_id;
  if existing.id is not null then
    -- 同じrequest_idの再送では、古い入力が持っていない項目を比較しない。
    compared_values:=existing."values" - array['repeat','regular_venues'];
    if p_values ? 'repeat' then
      compared_values:=compared_values || jsonb_build_object('repeat',coalesce(existing."values"->'repeat','false'::jsonb));
    end if;
    if p_values ? 'regular_venues' then
      compared_values:=compared_values || jsonb_build_object('regular_venues',coalesce(existing."values"->>'regular_venues',''));
    end if;
    if existing.actor_id<>auth.uid() or existing.customer_id<>p_customer_id or existing.visit_id<>p_visit_id or existing.base_revision<>p_expected_revision or existing.visit_date<>p_expected_visit_date or compared_values<>p_values then raise exception '保存リクエストが別の入力に使用されています' using errcode='22023'; end if;
    return existing;
  end if;
  select id,customer_id,visit_date,is_planned into v from public.customer_visits where id=p_visit_id and customer_id=p_customer_id for share;
  if v.id is null or v.is_planned is true or v.visit_date is distinct from p_expected_visit_date or v.visit_date>timezone('Asia/Tokyo',now())::date then raise exception '元の来店情報が変更されています。入力を残して再取得してください' using errcode='40001'; end if;
  select * into previous from public.customer_meeting_records where visit_id=p_visit_id order by revision desc limit 1;
  if coalesce(previous.revision,0)<>p_expected_revision or (previous.id is not null and (previous.customer_id<>p_customer_id or previous.visit_date<>p_expected_visit_date)) then raise exception '会議記録が変更されています。入力を残して履歴を再取得してください' using errcode='40001'; end if;
  -- 旧画面からの訂正では、省略された追加項目を直前の版から引き継ぐ。
  -- 明示的な空文字とfalseはそのまま保存し、過去行は比較時だけ欠落を補う。
  effective_values:=p_values;
  if previous.id is not null then
    if not (p_values ? 'repeat') and previous."values" ? 'repeat' then
      effective_values:=effective_values || jsonb_build_object('repeat',previous."values"->'repeat');
    end if;
    if not (p_values ? 'regular_venues') and previous."values" ? 'regular_venues' then
      effective_values:=effective_values || jsonb_build_object('regular_venues',previous."values"->'regular_venues');
    end if;
    if (previous."values" || jsonb_build_object('repeat',coalesce(previous."values"->'repeat','false'::jsonb),'regular_venues',coalesce(previous."values"->>'regular_venues','')))=
      (effective_values || jsonb_build_object('repeat',coalesce(effective_values->'repeat','false'::jsonb),'regular_venues',coalesce(effective_values->>'regular_venues',''))) then return previous; end if;
  end if;
  insert into public.customer_meeting_records(customer_id,visit_id,expected_visit_date,base_revision,request_id,"values") values(p_customer_id,p_visit_id,p_expected_visit_date,p_expected_revision,p_request_id,effective_values) returning * into saved;
  return saved;
end $$;

commit;
