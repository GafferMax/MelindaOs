-- Studio number register, reconciled 2026-12-21 against the Pedoman Tata Naskah
-- (SK 018/SK/RSIA-M/V/2022) and an inventory of the numbers found in MelindaOS.
-- 1. A series is chosen per document by the server (`seriesByDocument`): `sk` for Keputusan Direktur,
--    `spo:<kode unit>` for SPO, `f:<kode unit>` for formulir, monitoring and materi.
-- 2. `pad` sets the digits of {seq}. `reset_yearly` with `sequence_year` restarts the counter at 1 on the
--    first document of a later year and refuses a document dated in a closed year.
-- 3. The old per-kind rows (`sk`,`spo`,`form`,`materi`,`monitoring`) are left as they are; a row is only
--    usable once an administrator inserts it with reconciled = true. See docs/guides/studio-numbering.md.
-- Apply in the Supabase SQL Editor; the agent has no database access.
begin;

select melinda_private.record_migration('202612210001', '202612210001_studio_number_register');

alter table melinda_private.studio_number_series
  add column pad integer not null default 3 check (pad between 1 and 6),
  add column reset_yearly boolean not null default false,
  add column sequence_year integer check (sequence_year between 2000 and 2100),
  add constraint studio_number_series_year_required check (not reset_yearly or sequence_year is not null);

create or replace function public.melinda_studio_documents(command text, args jsonb)
returns jsonb language plpgsql security definer set search_path = ''
set lock_timeout = '2s' set statement_timeout = '10s'
as $$
declare
  current_row melinda_private.studio_packages%rowtype;
  next_payload jsonb;
  package_id uuid;
  next_revision integer;
  result jsonb;
  doc jsonb;
  docs jsonb;
  series_row melinda_private.studio_number_series%rowtype;
  assigned_number text;
  final_hash text;
  month_roman text;
  issue_year integer;

begin
  if command = 'list' then
    select coalesce(jsonb_agg(payload order by id), '[]'::jsonb) into result from melinda_private.studio_packages;
    return jsonb_build_object('result', result);
  end if;
  if command = 'get' then
    select payload into result from melinda_private.studio_packages where id = (args->>'id')::uuid;
    if not found then return jsonb_build_object('errorCode','not_found'); end if;
    return jsonb_build_object('result',result);
  end if;
  if coalesce(args->'actor'->>'role','') not in ('mutu','director') or coalesce(args->'actor'->>'reviewerId','') = '' then
    return jsonb_build_object('errorCode','forbidden');
  end if;
  if command = 'create' then
    package_id := (args->'pkg'->>'id')::uuid;
    next_payload := ((args->'pkg') - 'finalizedHash' - 'signature') || jsonb_build_object('revision',1,'status','draft','review',null);
    insert into melinda_private.studio_packages values(package_id,1,'draft',args->>'contentHash',next_payload)
      on conflict do nothing;
    if not found then return jsonb_build_object('errorCode','conflict'); end if;
    next_revision := 1;
  elsif command in ('finalize','confirm_signed') then
    if args->'actor'->>'role' <> 'director' then return jsonb_build_object('errorCode','forbidden'); end if;
    package_id := (args->>'id')::uuid;
    select * into current_row from melinda_private.studio_packages where id=package_id for update;
    if not found then return jsonb_build_object('errorCode','not_found'); end if;
    if command='confirm_signed' then
      if coalesce(args->>'evidenceRef','') = '' or (args->>'signedAt')::timestamptz > clock_timestamp() then return jsonb_build_object('errorCode','invalid_signature'); end if;
      if current_row.status='signed' and current_row.payload->'signature'->>'evidenceRef'=args->>'evidenceRef' and current_row.payload->'signature'->>'signedAt'=args->>'signedAt' then return jsonb_build_object('result',current_row.payload); end if;
      if current_row.revision <> (args->>'expectedRevision')::integer or current_row.status <> 'ready_for_signature' then return jsonb_build_object('errorCode','conflict'); end if;
      if (args->>'signedAt')::date < (current_row.payload->'finalization'->>'issueDate')::date then return jsonb_build_object('errorCode','invalid_signature'); end if;
      next_revision := current_row.revision+1;
      next_payload := current_row.payload || jsonb_build_object('revision',next_revision,'status','signed','signature',jsonb_build_object('evidenceRef',args->>'evidenceRef','signedAt',args->>'signedAt','confirmedBy',args->'actor'->>'reviewerId'));
      final_hash := current_row.content_hash;
    else
      if current_row.payload->>'snapshotHash' <> args->>'snapshotHash' or current_row.payload->>'baselineId' <> args->>'baselineId' or current_row.payload->>'applicabilityHash' <> args->>'applicabilityHash' then return jsonb_build_object('errorCode','conflict'); end if;
      if current_row.status in ('ready_for_signature','signed') and current_row.payload->'finalization'->>'requestId'=args->>'requestId' and current_row.payload->'finalization'->>'issueDate'=args->>'issueDate' then return jsonb_build_object('result',current_row.payload); end if;
      if current_row.revision <> (args->>'expectedRevision')::integer or current_row.status <> 'in_review' or current_row.content_hash <> args->>'revisionHash' or current_row.payload->'review'->>'hash' <> current_row.content_hash then return jsonb_build_object('errorCode','conflict'); end if;
      if coalesce(args->>'requestId','')='' or length(args->>'requestId')>128 or to_char((args->>'issueDate')::date,'YYYY-MM-DD') <> args->>'issueDate' then return jsonb_build_object('errorCode','invalid_request'); end if;
      -- The server maps every document to its register series (kind and unit code); refuse a gap.
      if jsonb_typeof(args->'seriesByDocument') <> 'object' then return jsonb_build_object('errorCode','numbering_unreconciled'); end if;
      -- Lock every series in a stable order before allocating any number.
      perform 1 from melinda_private.studio_number_series where id in (select args->'seriesByDocument'->>(value->>'id') from jsonb_array_elements(current_row.payload->'documents')) order by id for update;
      issue_year := extract(year from (args->>'issueDate')::date)::integer;
      for doc in select value from jsonb_array_elements(current_row.payload->'documents') loop
        select * into series_row from melinda_private.studio_number_series where id=args->'seriesByDocument'->>(doc->>'id');
        if not found or not series_row.reconciled or series_row.authority <> doc->>'authority' or doc->>'authority' <> 'director' or jsonb_array_length(series_row.source_ids)=0 or position('{seq}' in series_row.format)=0
          or (series_row.reset_yearly and series_row.sequence_year is null) then return jsonb_build_object('errorCode','numbering_unreconciled'); end if;
        if series_row.reset_yearly and issue_year < series_row.sequence_year then return jsonb_build_object('errorCode','numbering_year_closed'); end if;
      end loop;
      docs := '[]'::jsonb;
      month_roman := (array['I','II','III','IV','V','VI','VII','VIII','IX','X','XI','XII'])[extract(month from (args->>'issueDate')::date)::integer];
      for doc in select value from jsonb_array_elements(current_row.payload->'documents') loop
        select * into series_row from melinda_private.studio_number_series where id=args->'seriesByDocument'->>(doc->>'id');
        -- A new year restarts a yearly series at 1 (Pedoman Tata Naskah: nomor urut per jenis, per tahun).
        if series_row.reset_yearly and issue_year > series_row.sequence_year then
          update melinda_private.studio_number_series set next_sequence=1, sequence_year=issue_year where id=series_row.id returning * into series_row;
        end if;
        assigned_number := replace(replace(replace(series_row.format,'{seq}',lpad(series_row.next_sequence::text,greatest(series_row.pad,length(series_row.next_sequence::text)),'0')),'{year}',issue_year::text),'{month}',month_roman);
        if assigned_number ~ '[{}]' then raise exception 'Invalid numbering format'; end if;
        insert into melinda_private.studio_number_allocations values(assigned_number,package_id,doc->>'id',args->>'requestId');
        update melinda_private.studio_number_series set next_sequence=next_sequence+1 where id=series_row.id;
        docs := docs || jsonb_build_array(doc || jsonb_build_object('number',assigned_number,'issueDate',args->>'issueDate'));
      end loop;
      next_revision := current_row.revision+1;
      next_payload := current_row.payload || jsonb_build_object('documents',docs,'revision',next_revision,'status','ready_for_signature','issues','[]'::jsonb,'finalization',jsonb_build_object('requestId',args->>'requestId','issueDate',args->>'issueDate','reviewHash',current_row.payload->'review'->>'hash'));
      final_hash := encode(sha256(convert_to(melinda_private.studio_canonical(jsonb_build_object('documents',docs,'baselineId',next_payload->'baselineId','snapshotHash',next_payload->'snapshotHash','applicabilityHash',next_payload->'applicabilityHash','applicability',next_payload->'applicability','requiredFactKeys',next_payload->'requiredFactKeys')),'UTF8')),'hex');
      next_payload := next_payload || jsonb_build_object('finalizedHash',final_hash);
    end if;
    update melinda_private.studio_packages set revision=next_revision,status=next_payload->>'status',payload=next_payload,content_hash=final_hash where id=package_id;
  elsif command in ('save','review') then
    package_id := coalesce(args->>'id',args->'pkg'->>'id')::uuid;
    select * into current_row from melinda_private.studio_packages where id = package_id for update;
    if not found then return jsonb_build_object('errorCode','not_found'); end if;
    if current_row.revision <> (args->>'expectedRevision')::integer or current_row.status not in ('draft','in_review') then
      return jsonb_build_object('errorCode','conflict');
    end if;
    next_revision := current_row.revision + 1;
    if command = 'save' then
      next_payload := ((args->'pkg') - 'finalizedHash' - 'signature') || jsonb_build_object('revision',next_revision,'status','draft','review',null);
    else
      if current_row.content_hash <> args->>'revisionHash' then return jsonb_build_object('errorCode','conflict'); end if;
      next_payload := current_row.payload || jsonb_build_object('revision',next_revision,'status','in_review','review',
        jsonb_build_object('hash',args->>'revisionHash','reviewerId',args->'actor'->>'reviewerId','reviewedAt',clock_timestamp()));
    end if;
    update melinda_private.studio_packages set revision=next_revision,status=next_payload->>'status',payload=next_payload,
      content_hash=case when command='save' then args->>'contentHash' else current_row.content_hash end where id=package_id;
  else
    return jsonb_build_object('errorCode','invalid_command');
  end if;
  insert into melinda_private.studio_revisions values(package_id,next_revision,next_payload);
  insert into melinda_private.studio_events(package_id,command,actor) values(package_id,command,args->'actor');
  return jsonb_build_object('result',next_payload);
end;
$$;
revoke all on function public.melinda_studio_documents(text,jsonb) from public,anon,authenticated;
grant execute on function public.melinda_studio_documents(text,jsonb) to service_role;

commit;
