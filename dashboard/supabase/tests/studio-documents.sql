begin;
do $$
declare
  p jsonb := '{"id":"11111111-1111-4111-8111-111111111111","revision":1,"status":"signed","documents":[],"review":null}'::jsonb;
  actor jsonb := '{"role":"mutu","reviewerId":"synthetic"}'::jsonb;
  r jsonb;
  t text;
begin
  foreach t in array array['studio_packages','studio_revisions','studio_events','studio_number_series','studio_number_allocations'] loop
    if has_table_privilege('anon','melinda_private.'||t,'SELECT') or has_table_privilege('authenticated','melinda_private.'||t,'UPDATE') or has_table_privilege('service_role','melinda_private.'||t,'SELECT') then raise exception 'direct table access: %',t; end if;
  end loop;
  if has_function_privilege('anon','public.melinda_studio_documents(text,jsonb)','EXECUTE') then raise exception 'anon RPC'; end if;
  if not has_function_privilege('service_role','public.melinda_studio_documents(text,jsonb)','EXECUTE') then raise exception 'server RPC missing'; end if;
  r := public.melinda_studio_documents('create',jsonb_build_object('pkg',p,'contentHash','abc','actor',actor));
  if r->'result'->>'status' <> 'draft' then raise exception 'status forgery'; end if;
  r := public.melinda_studio_documents('review',jsonb_build_object('id',p->>'id','expectedRevision',1,'revisionHash','abc','actor',actor));
  if r->'result'->>'status' <> 'in_review' or (r->'result'->>'revision')::integer <> 2 then raise exception 'review failed: %',r; end if;
  r := public.melinda_studio_documents('save',jsonb_build_object('pkg',p,'expectedRevision',1,'contentHash','def','actor',actor));
  if r->>'errorCode' <> 'conflict' then raise exception 'stale write accepted'; end if;
  if (select count(*) from melinda_private.studio_revisions where package_id=(p->>'id')::uuid) <> 2 then raise exception 'history lost'; end if;
  update melinda_private.studio_packages set payload=payload || '{"snapshotHash":"source","baselineId":"baseline","applicabilityHash":"ap","applicability":{},"requiredFactKeys":[],"documents":[{"id":"spo","kind":"spo","authority":"director"}]}'::jsonb where id=(p->>'id')::uuid;
  insert into melinda_private.studio_number_series(id,format,next_sequence,authority,source_ids,reconciled,pad,reset_yearly,sequence_year) values('spo:TEST','{seq}/SPO/{year}',1,'director','["source"]',true,3,true,2026);
  r := public.melinda_studio_documents('finalize',jsonb_build_object('id',p->>'id','expectedRevision',2,'requestId','req','issueDate','2026-11-05','revisionHash','abc','snapshotHash','source','baselineId','baseline','applicabilityHash','ap','seriesByDocument',jsonb_build_object('spo','spo:TEST'),'actor',actor));
  if r->>'errorCode' <> 'forbidden' then raise exception 'mutu finalized'; end if;
  actor := '{"role":"director","reviewerId":"director-test"}';
  r := public.melinda_studio_documents('finalize',jsonb_build_object('id',p->>'id','expectedRevision',2,'requestId','req','issueDate','2026-11-05','revisionHash','abc','snapshotHash','source','baselineId','baseline','applicabilityHash','ap','seriesByDocument',jsonb_build_object('spo','spo:TEST'),'actor',actor));
  if r->'result'->'documents'->0->>'number' <> '001/SPO/2026' or r->'result'->>'status' <> 'ready_for_signature' then raise exception 'finalization failed: %',r; end if;
  r := public.melinda_studio_documents('finalize',jsonb_build_object('id',p->>'id','expectedRevision',2,'requestId','req','issueDate','2026-11-05','snapshotHash','source','baselineId','baseline','applicabilityHash','ap','seriesByDocument',jsonb_build_object('spo','spo:TEST'),'actor',actor));
  if r->'result'->'documents'->0->>'number' <> '001/SPO/2026' or (select next_sequence from melinda_private.studio_number_series where id='spo:TEST') <> 2 then raise exception 'replay reallocated number'; end if;
end $$;
do $$
declare
  actor jsonb := '{"role":"director","reviewerId":"director-test"}'::jsonb;
  p jsonb;
  r jsonb;
  ids text[] := array['22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];
  i integer;
begin
  insert into melinda_private.studio_number_series(id,format,next_sequence,authority,source_ids,reconciled,pad,reset_yearly,sequence_year) values('sk','{seq}/SK/RSIA-M/{month}/{year}',41,'director','["tata-naskah"]',true,3,true,2027);
  for i in 1..3 loop
    p := jsonb_build_object('id',ids[i],'revision',1,'status','draft','documents','[]'::jsonb,'review',null);
    perform public.melinda_studio_documents('create',jsonb_build_object('pkg',p,'contentHash','h','actor',actor));
    perform public.melinda_studio_documents('review',jsonb_build_object('id',ids[i],'expectedRevision',1,'revisionHash','h','actor',actor));
    update melinda_private.studio_packages set payload=payload || '{"snapshotHash":"source","baselineId":"baseline","applicabilityHash":"ap","documents":[{"id":"sk-1","kind":"sk","authority":"director"}]}'::jsonb where id=ids[i]::uuid;
  end loop;
  -- A closed year is refused and allocates nothing.
  r := public.melinda_studio_documents('finalize',jsonb_build_object('id',ids[1],'expectedRevision',2,'requestId','a','issueDate','2026-12-30','revisionHash','h','snapshotHash','source','baselineId','baseline','applicabilityHash','ap','seriesByDocument','{"sk-1":"sk"}'::jsonb,'actor',actor));
  if r->>'errorCode' <> 'numbering_year_closed' then raise exception 'closed year accepted: %',r; end if;
  -- The open year continues the counter.
  r := public.melinda_studio_documents('finalize',jsonb_build_object('id',ids[2],'expectedRevision',2,'requestId','b','issueDate','2027-02-01','revisionHash','h','snapshotHash','source','baselineId','baseline','applicabilityHash','ap','seriesByDocument','{"sk-1":"sk"}'::jsonb,'actor',actor));
  if r->'result'->'documents'->0->>'number' <> '041/SK/RSIA-M/II/2027' then raise exception 'sk numbering: %',r; end if;
  -- A later year restarts at 001.
  r := public.melinda_studio_documents('finalize',jsonb_build_object('id',ids[3],'expectedRevision',2,'requestId','c','issueDate','2028-01-03','revisionHash','h','snapshotHash','source','baselineId','baseline','applicabilityHash','ap','seriesByDocument','{"sk-1":"sk"}'::jsonb,'actor',actor));
  if r->'result'->'documents'->0->>'number' <> '001/SK/RSIA-M/I/2028' then raise exception 'yearly reset: %',r; end if;
  if (select next_sequence from melinda_private.studio_number_series where id='sk') <> 2 or (select sequence_year from melinda_private.studio_number_series where id='sk') <> 2028 then raise exception 'counter not advanced'; end if;
  -- Without the server's series map nothing is numbered.
  r := public.melinda_studio_documents('finalize',jsonb_build_object('id',ids[1],'expectedRevision',2,'requestId','d','issueDate','2028-02-01','revisionHash','h','snapshotHash','source','baselineId','baseline','applicabilityHash','ap','actor',actor));
  if r->>'errorCode' <> 'numbering_unreconciled' then raise exception 'missing series map accepted: %',r; end if;
end $$;
rollback;
