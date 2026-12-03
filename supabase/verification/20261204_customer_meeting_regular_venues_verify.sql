-- 本番適用後は、データを保存せず新旧形式・関数・監査権限を確認する。
with sample(v) as (values ('{"priority":"中","in_time":null,"out_time":null,"table_number":"","party_size":null,"honshimei":"","nomination_route":"","after_place":"","after_casts":"","next_info":"","contact_content":"","follow_period":"未設定","thank_you":false,"rally":false,"action":false,"meeting_amount":null,"meeting_unit_price":null}'::jsonb)),
expected_definitions(signature,source_hash) as (values
  ('public.customer_meeting_values_valid(jsonb)','005dcdcd5e707bb9c82fe7d6df170d02'),
  ('public.save_customer_meeting(bigint,bigint,date,integer,uuid,jsonb)','addf05917555aa6ae0bbda142944012e'),
  ('public.stamp_customer_meeting_record()','b870bf614b7c86181254573a12f5d4a3')
), checks as (
  select 'venue_json_validity' as check_name,
    public.customer_meeting_values_valid(v)
    and public.customer_meeting_values_valid(v || '{"repeat":true}'::jsonb)
    and public.customer_meeting_values_valid(v || '{"repeat":true,"regular_venues":""}'::jsonb)
    and public.customer_meeting_values_valid(v || jsonb_build_object('regular_venues',repeat('店',500)))
    and not public.customer_meeting_values_valid(v || jsonb_build_object('regular_venues',repeat('店',501)))
    and not public.customer_meeting_values_valid(v || '{"regular_venues":null}'::jsonb)
    and not public.customer_meeting_values_valid(v || '{"regular_venues":true}'::jsonb)
    and not public.customer_meeting_values_valid((v - 'action') || '{"regular_venues":""}'::jsonb)
    and not public.customer_meeting_values_valid('7'::jsonb) as ok
  from sample
  union all
  select 'reviewed_invoker_definitions',count(*)=3 and bool_and(p.oid is not null and not p.prosecdef and md5(p.prosrc)=e.source_hash)
  from expected_definitions e left join pg_proc p on p.oid=to_regprocedure(e.signature)
  union all
  select 'append_only_permissions',
    has_table_privilege('authenticated','public.customer_meeting_records','SELECT')
    and has_column_privilege('authenticated','public.customer_meeting_records','values','INSERT')
    and not has_table_privilege('authenticated','public.customer_meeting_records','UPDATE')
    and not has_table_privilege('authenticated','public.customer_meeting_records','DELETE')
    and not has_column_privilege('authenticated','public.customer_meeting_records','actor_name','INSERT')
    and not has_column_privilege('authenticated','public.customer_meeting_records','revision','INSERT')
    and has_function_privilege('authenticated','public.save_customer_meeting(bigint,bigint,date,integer,uuid,jsonb)','EXECUTE')
    and not has_table_privilege('anon','public.customer_meeting_records','SELECT')
    and not has_function_privilege('anon','public.save_customer_meeting(bigint,bigint,date,integer,uuid,jsonb)','EXECUTE')
    and not has_function_privilege('anon','public.customer_meeting_values_valid(jsonb)','EXECUTE')
  union all
  select 'rls_and_audit_trigger',
    coalesce((select relrowsecurity from pg_class where oid=to_regclass('public.customer_meeting_records')),false)
    and (select count(*)=2 and bool_and(cmd in ('SELECT','INSERT') and roles=array['authenticated']::name[])
      from pg_policies where schemaname='public' and tablename='customer_meeting_records')
    and exists(select 1 from pg_trigger where tgrelid='public.customer_meeting_records'::regclass and tgname='stamp_customer_meeting_record' and tgenabled='O')
  union all
  select 'existing_records_valid',not exists(
    select 1 from public.customer_meeting_records where not public.customer_meeting_values_valid("values") or revision<>base_revision+1 or expected_visit_date<>visit_date
  )
)
select check_name,ok from checks order by check_name;
