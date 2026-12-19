-- Synthetic acceptance tests for agent approvals and audit (all data rolled back).
begin;
do $$
declare
  result jsonb;
  approval_id text;
  base jsonb := jsonb_build_object('requester','grok-ops','tool','ubah_status_tugas','resource','task:ACT-QA-01',
    'requestId','grok-ops-qa-req-0001','payloadHash', repeat('a', 64), 'summary','Status ACT-QA-01 menjadi berjalan', 'now','2099-01-01T00:00:00Z');
  bind jsonb;
begin
  if has_function_privilege('anon','public.melinda_agent_gate(text,jsonb)','EXECUTE')
    or has_function_privilege('authenticated','public.melinda_agent_gate(text,jsonb)','EXECUTE')
    or not has_function_privilege('service_role','public.melinda_agent_gate(text,jsonb)','EXECUTE')
    or has_table_privilege('service_role','melinda_private.agent_approvals','SELECT,INSERT,UPDATE,DELETE')
    or has_table_privilege('service_role','melinda_private.mcp_agent_audit','SELECT,INSERT,UPDATE,DELETE')
    or not (select relrowsecurity from pg_class where oid = 'melinda_private.agent_approvals'::regclass)
    or not (select relrowsecurity from pg_class where oid = 'melinda_private.mcp_agent_audit'::regclass) then
    raise exception 'Agent gate security boundary failed';
  end if;

  -- Request, then replay: same row; the same request id with another payload is a conflict.
  result := public.melinda_agent_gate('approval_request', base);
  approval_id := result->'approval'->>'id';
  if approval_id is null or result->'approval'->>'status' <> 'pending' or (result->>'replayed')::boolean then raise exception 'Request failed: %', result; end if;
  result := public.melinda_agent_gate('approval_request', base);
  if result->'approval'->>'id' <> approval_id or not (result->>'replayed')::boolean then raise exception 'Replay made a new row: %', result; end if;
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('payloadHash', repeat('b', 64)));
  if result->>'errorCode' <> 'conflict' then raise exception 'Payload change on a reused request id accepted: %', result; end if;

  bind := jsonb_build_object('id', approval_id) || (base - 'summary');

  -- Consuming before a decision runs nothing.
  result := public.melinda_agent_gate('approval_consume', bind);
  if (result->>'consumed')::boolean or result->'approval'->>'status' <> 'pending' then raise exception 'Pending approval consumed: %', result; end if;

  -- The requester cannot approve itself.
  result := public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'grok-ops', 'decision', 'approved', 'now', '2099-01-01T00:01:00Z'));
  if result->>'errorCode' <> 'self_approval' then raise exception 'Self-approval accepted: %', result; end if;

  result := public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-01-01T00:01:00Z'));
  if result->'approval'->>'status' <> 'approved' or result->'approval'->>'decidedBy' <> 'director-qa' then raise exception 'Decision failed: %', result; end if;
  result := public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'rejected'));
  if result->>'errorCode' <> 'conflict' then raise exception 'Second decision accepted: %', result; end if;

  -- Substitution of any binding is refused.
  foreach result in array array[
    public.melinda_agent_gate('approval_consume', bind || jsonb_build_object('payloadHash', repeat('c', 64))),
    public.melinda_agent_gate('approval_consume', bind || jsonb_build_object('tool', 'buat_arahan')),
    public.melinda_agent_gate('approval_consume', bind || jsonb_build_object('resource', 'task:ACT-QA-02')),
    public.melinda_agent_gate('approval_consume', bind || jsonb_build_object('requestId', 'grok-ops-qa-req-0002')),
    public.melinda_agent_gate('approval_consume', bind || jsonb_build_object('requester', 'evelyn'))
  ] loop
    if result->>'errorCode' <> 'mismatch' then raise exception 'Substituted binding accepted: %', result; end if;
  end loop;

  -- One consume wins; a second one inside the lease runs nothing.
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-01-01T00:02:00Z"}');
  if not (result->>'consumed')::boolean then raise exception 'Approved request not consumed: %', result; end if;
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-01-01T00:03:00Z"}');
  if (result->>'consumed')::boolean or result->'approval'->>'status' <> 'consumed' then raise exception 'Double execution allowed: %', result; end if;

  -- An interrupted run (no completion past the lease) can be retaken by the same request.
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-01-01T00:08:00Z"}');
  if not (result->>'consumed')::boolean then raise exception 'Stale run not recoverable: %', result; end if;

  -- A run completed as failed can be consumed again (approval_start decides whether it may run); a completed one never runs again.
  result := public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'attempt', 2, 'epoch', 0, 'result', 'failed', 'outcome', '{"error":"synthetic"}'));
  if result->'approval'->>'status' <> 'failed' then raise exception 'Failure not recorded: %', result; end if;
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-01-01T00:09:00Z"}');
  if not (result->>'consumed')::boolean then raise exception 'Retry after failure refused: %', result; end if;
  result := public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'attempt', 3, 'epoch', 0, 'result', 'completed', 'outcome', '{"instructionId":"IOC-1"}'));
  if result->'approval'->>'status' <> 'completed' then raise exception 'Completion not recorded: %', result; end if;
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-01-01T00:20:00Z"}');
  if (result->>'consumed')::boolean or result->'approval'->>'status' <> 'completed' then raise exception 'Completed approval replayed: %', result; end if;
  result := public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'attempt', 3, 'epoch', 0, 'result', 'completed'));
  if result->>'errorCode' <> 'conflict' then raise exception 'Completion of a finished approval accepted: %', result; end if;

  -- Expiry: an approved request past its expiry cannot run; a pending one cannot be approved.
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId','grok-ops-qa-req-0003','ttlSeconds',60));
  approval_id := result->'approval'->>'id';
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-01-01T00:00:30Z'));
  result := public.melinda_agent_gate('approval_consume', jsonb_build_object('id', approval_id) || (base - 'summary') || jsonb_build_object('requestId','grok-ops-qa-req-0003','now','2099-01-01T00:02:00Z'));
  if (result->>'consumed')::boolean or result->'approval'->>'status' <> 'expired' then raise exception 'Expired approval consumed: %', result; end if;
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId','grok-ops-qa-req-0004','ttlSeconds',60));
  result := public.melinda_agent_gate('approval_decide', jsonb_build_object('id', result->'approval'->>'id', 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-01-01T00:05:00Z'));
  if result->>'errorCode' <> 'expired' then raise exception 'Expired request approved: %', result; end if;

  -- Rejected requests never run.
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId','grok-ops-qa-req-0005'));
  approval_id := result->'approval'->>'id';
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'rejected'));
  result := public.melinda_agent_gate('approval_consume', jsonb_build_object('id', approval_id) || (base - 'summary') || jsonb_build_object('requestId','grok-ops-qa-req-0005'));
  if (result->>'consumed')::boolean then raise exception 'Rejected approval consumed: %', result; end if;

  foreach result in array array[
    public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId','short')),
    public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId','grok-ops-qa-req-0006','payloadHash','nothex')),
    public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId','grok-ops-qa-req-0007','ttlSeconds',999999)),
    public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', '', 'decision', 'approved')),
    public.melinda_agent_gate('approval_consume', jsonb_build_object('id', 'bukan-uuid'))
  ] loop
    if result->>'errorCode' <> 'invalid_input' then raise exception 'Invalid gate input accepted: %', result; end if;
  end loop;

  -- Audit: allowed, denied, failed and partial rows persist; payload-free; invalid rows refused.
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','katt','authMode','agent_token','domain','rsia-melinda',
    'tool','baca_task_vault','authorization','allowed','execution','ok','verification','not_applicable'));
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','katt','authMode','agent_token','domain','rsia-melinda',
    'tool','ubah_status_tugas','authorization','denied','execution','not_run','verification','not_applicable','detail','{"reason":"profile"}'::jsonb));
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','grok-ops','authMode','agent_token','domain','rsia-melinda',
    'requestId','grok-ops-qa-req-0001','tool','sinkronkan_halaman','authorization','allowed','approvalId', approval_id,
    'execution','partial','verification','unverified','resource','sinkron:2099-01-01'));
  result := public.melinda_agent_gate('audit_list', '{"limit":10}');
  if jsonb_array_length(result->'entries') < 3 then raise exception 'Audit rows missing: %', result; end if;
  result := public.melinda_agent_gate('audit_list', '{"agentId":"katt"}');
  if jsonb_array_length(result->'entries') <> 2 then raise exception 'Audit filter failed: %', result; end if;
  foreach result in array array[
    public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','katt','authMode','agent_token','domain','pkm-balowerti','tool','x','authorization','allowed','execution','ok','verification','verified')),
    public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','katt','authMode','root','domain','rsia-melinda','tool','x','authorization','allowed','execution','ok','verification','verified')),
    public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','katt','authMode','agent_token','domain','rsia-melinda','tool','x','authorization','maybe','execution','ok','verification','verified')),
    public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','katt','authMode','agent_token','domain','rsia-melinda','tool','x','authorization','allowed','execution','ok','verification','verified','detail', jsonb_build_object('blob', repeat('x', 5000)))),
    public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','katt','authMode','agent_token','domain','rsia-melinda','tool','x','authorization','allowed','approvalId','bukan','execution','ok','verification','verified'))
  ] loop
    if result->>'errorCode' <> 'invalid_input' then raise exception 'Invalid audit row accepted: %', result; end if;
  end loop;
  if public.melinda_agent_gate('audit_delete', '{}')->>'errorCode' <> 'invalid_command' then raise exception 'Audit is not append-only'; end if;
end $$;

-- Reviewed arguments, the three-start cap, the per-agent queue cap and the sweep of undecided requests.
do $$
declare
  result jsonb;
  approval_id text;
  base jsonb := jsonb_build_object('requester','evelyn','tool','simpan_jadwal','resource','jadwal:2099-02-01',
    'requestId','evelyn-qa-cap-0001','payloadHash', repeat('c', 64), 'summary','Ganti jadwal',
    'args', jsonb_build_object('date','2099-02-01','items', jsonb_build_array(jsonb_build_object('start','08:00','title','Rapat'))),
    'now','2099-02-01T00:00:00Z');
  bind jsonb;
  i integer;
begin
  result := public.melinda_agent_gate('approval_request', base);
  approval_id := result->'approval'->>'id';
  if result->'approval'->'args' <> base->'args' or (result->'approval'->>'attempts')::integer <> 0 then raise exception 'Arguments not stored: %', result; end if;
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director:qa', 'decision', 'approved', 'now', '2099-02-01T00:01:00Z'));
  bind := jsonb_build_object('id', approval_id) || (base - 'summary' - 'args');
  for i in 1..3 loop
    result := public.melinda_agent_gate('approval_consume', bind || jsonb_build_object('now', '2099-02-01T00:0' || (i + 1) || ':00Z'));
    if not (result->>'consumed')::boolean or (result->'approval'->>'attempts')::integer <> i then raise exception 'Start % refused: %', i, result; end if;
    perform public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'attempt', i, 'epoch', 0, 'result', 'failed', 'now', '2099-02-01T00:0' || (i + 1) || ':30Z'));
  end loop;
  result := public.melinda_agent_gate('approval_consume', bind || jsonb_build_object('now', '2099-02-01T00:06:00Z'));
  if (result->>'consumed')::boolean or result->'approval'->>'status' <> 'expired' then raise exception 'Fourth start allowed: %', result; end if;

  -- A start row is accepted, and the audit of one approval can be read on its own (the retake check).
  result := public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','evelyn','authMode','agent_token','domain','rsia-melinda',
    'tool','simpan_jadwal','authorization','allowed','approvalId', approval_id,'execution','started','verification','not_applicable'));
  if result ? 'errorCode' then raise exception 'Start row refused: %', result; end if;
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','evelyn','authMode','agent_token','domain','rsia-melinda',
    'tool','simpan_jadwal','authorization','allowed','execution','ok','verification','verified'));
  result := public.melinda_agent_gate('audit_list', jsonb_build_object('id', approval_id));
  if jsonb_array_length(result->'entries') <> 1 or result->'entries'->0->>'execution_result' <> 'started' then raise exception 'Audit approval filter failed: %', result; end if;
  -- Refused retries during a lease cannot push the start row out of the page the retake check reads.
  for i in 1..201 loop
    perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','evelyn','authMode','agent_token','domain','rsia-melinda',
      'tool','simpan_jadwal','authorization','denied','approvalId', approval_id,'execution','not_run','verification','not_applicable'));
  end loop;
  result := public.melinda_agent_gate('audit_list', jsonb_build_object('id', approval_id, 'authorization', 'allowed', 'limit', 200));
  if jsonb_array_length(result->'entries') <> 1 or result->'entries'->0->>'execution_result' <> 'started' then raise exception 'Start row lost behind denied rows: %', result; end if;

  -- Twenty open requests per agent; the twenty-first is refused until one is decided or expires.
  for i in 1..20 loop
    result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId', 'evelyn-qa-queue-' || lpad(i::text, 3, '0'), 'now', '2099-03-01T00:00:00Z'));
    if result ? 'errorCode' then raise exception 'Request % refused: %', i, result; end if;
  end loop;
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId', 'evelyn-qa-queue-021', 'now', '2099-03-01T00:00:00Z'));
  if result->>'errorCode' <> 'too_many_pending' then raise exception 'Queue cap not enforced: %', result; end if;
  -- Another agent is not blocked by this one.
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requester', 'grok-ops', 'requestId', 'grok-ops-qa-queue-1', 'now', '2099-03-01T00:00:00Z'));
  if result ? 'errorCode' then raise exception 'Queue cap leaked across agents: %', result; end if;
  -- After expiry the list sweeps them and the agent may ask again.
  perform public.melinda_agent_gate('approval_list', jsonb_build_object('status', 'pending', 'now', '2099-03-02T00:00:00Z'));
  if exists (select 1 from melinda_private.agent_approvals where requester = 'evelyn' and status = 'pending' and expires_at <= '2099-03-02T00:00:00Z') then
    raise exception 'Expired requests were not swept';
  end if;
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId', 'evelyn-qa-queue-022', 'now', '2099-03-02T00:00:00Z'));
  if result ? 'errorCode' then raise exception 'Request after sweep refused: %', result; end if;
end $$;

-- approval_start fences each run; an unknown outcome closes the approval; the same request reopens it in a new epoch.
do $$
declare
  result jsonb;
  approval_id text;
  base jsonb := jsonb_build_object('requester','grok-ops','tool','sinkronkan_halaman','resource','sinkron:2099-04-01',
    'requestId','grok-ops-qa-start-01','payloadHash', repeat('d', 64), 'summary','Sinkron', 'now','2099-04-01T00:00:00Z');
  bind jsonb;
  start jsonb;
begin
  result := public.melinda_agent_gate('approval_request', base);
  approval_id := result->'approval'->>'id';
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-04-01T00:01:00Z'));
  bind := jsonb_build_object('id', approval_id) || (base - 'summary');
  start := jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'authMode', 'agent_token', 'domain', 'rsia-melinda', 'epoch', 0);

  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-04-01T00:02:00Z"}');
  if (result->'approval'->>'attempts')::integer <> 1 then raise exception 'First consume: %', result; end if;
  -- A start without the attempt is invalid; a start for another attempt is stale.
  if public.melinda_agent_gate('approval_start', start || '{"now":"2099-04-01T00:02:01Z"}')->>'errorCode' <> 'invalid_input' then raise exception 'Start without attempt accepted'; end if;
  result := public.melinda_agent_gate('approval_start', start || '{"attempt":2,"now":"2099-04-01T00:02:01Z"}');
  if result->>'state' <> 'stale' then raise exception 'Start for a foreign attempt accepted: %', result; end if;
  result := public.melinda_agent_gate('approval_start', start || '{"attempt":1,"now":"2099-04-01T00:02:01Z"}');
  if result->>'state' <> 'start' then raise exception 'Start refused: %', result; end if;
  if (select count(*) from melinda_private.mcp_agent_audit y where y.approval_id = (result->'approval'->>'id')::uuid and y.execution_result = 'started'
      and y.detail->>'epoch' = '0' and y.detail->>'attempt' = '1' and y.agent_id = 'grok-ops') <> 1 then raise exception 'Start row not written'; end if;

  -- The run stalls past its lease; a retake consumes attempt 2. The stalled run can neither start nor complete.
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-04-01T00:08:00Z"}');
  if (result->'approval'->>'attempts')::integer <> 2 then raise exception 'Retake consume: %', result; end if;
  if public.melinda_agent_gate('approval_start', start || '{"attempt":1,"now":"2099-04-01T00:08:01Z"}')->>'state' <> 'stale' then raise exception 'Stalled run started late'; end if;
  if public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'attempt', 1, 'epoch', 0, 'result', 'completed', 'now', '2099-04-01T00:08:02Z'))->>'errorCode' <> 'conflict' then
    raise exception 'Stalled run closed the newer attempt';
  end if;
  -- The retake sees the first start without an outcome: closed as unknown, nothing runs.
  result := public.melinda_agent_gate('approval_start', start || '{"attempt":2,"now":"2099-04-01T00:08:03Z"}');
  if result->>'state' <> 'unknown' or result->'approval'->>'status' <> 'completed' or result->'approval'->'outcome'->>'execution' <> 'unknown' then
    raise exception 'Unbalanced start not closed as unknown: %', result;
  end if;

  -- The same request reopens it: pending, new epoch, attempts reset, a new decision needed.
  result := public.melinda_agent_gate('approval_request', base || '{"now":"2099-04-01T00:10:00Z"}');
  if not coalesce((result->>'reopened')::boolean, false) or result->'approval'->>'id' <> approval_id or result->'approval'->>'status' <> 'pending'
    or (result->'approval'->>'epoch')::integer <> 1 or (result->'approval'->>'attempts')::integer <> 0 or result->'approval'->>'decidedBy' is not null then
    raise exception 'Reopen failed: %', result;
  end if;
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-04-01T00:11:00Z'));
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-04-01T00:12:00Z"}');
  start := start || '{"epoch":1}';
  -- A stalled run from epoch 0 holds attempt 1 too, but not this epoch: it can neither start nor complete.
  if public.melinda_agent_gate('approval_start', start || '{"epoch":0,"attempt":1,"now":"2099-04-01T00:12:00Z"}')->>'state' <> 'stale' then raise exception 'Old epoch started'; end if;
  if public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'attempt', 1, 'epoch', 0, 'result', 'completed', 'now', '2099-04-01T00:12:00Z'))->>'errorCode' <> 'conflict' then
    raise exception 'Old epoch completed the new one';
  end if;
  -- The previous epoch's unbalanced start no longer counts.
  result := public.melinda_agent_gate('approval_start', start || '{"attempt":1,"now":"2099-04-01T00:12:01Z"}');
  if result->>'state' <> 'start' then raise exception 'New epoch read the old start: %', result; end if;
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','grok-ops','authMode','agent_token','domain','rsia-melinda',
    'tool','sinkronkan_halaman','authorization','allowed','approvalId', approval_id,'execution','ok','verification','verified','detail', '{"epoch":1}'::jsonb));
  -- Completion lost; after the lease the retake finds this epoch's ok row and closes without a rerun.
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-04-01T00:18:00Z"}');
  result := public.melinda_agent_gate('approval_start', start || '{"attempt":2,"now":"2099-04-01T00:18:01Z"}');
  if result->>'state' <> 'done' or result->'approval'->>'status' <> 'completed' then raise exception 'Finished run not detected: %', result; end if;
  -- A completed (not unknown) approval is only replayed, never reopened.
  result := public.melinda_agent_gate('approval_request', base || '{"now":"2099-04-01T00:20:00Z"}');
  if not (result->>'replayed')::boolean or result ? 'reopened' then raise exception 'Completed approval reopened: %', result; end if;
end $$;

-- A failure recorded with an unknown outcome does not settle its start: a retake after a lost completion closes as unknown.
do $$
declare
  result jsonb;
  approval_id text;
  base jsonb := jsonb_build_object('requester','grok-ops','tool','ubah_status_tugas','resource','task:ACT-QA-05',
    'requestId','grok-ops-qa-unk-0001','payloadHash', repeat('e', 64), 'summary','Status', 'now','2099-05-01T00:00:00Z');
  bind jsonb;
  start jsonb;
begin
  result := public.melinda_agent_gate('approval_request', base);
  approval_id := result->'approval'->>'id';
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-05-01T00:01:00Z'));
  bind := jsonb_build_object('id', approval_id) || (base - 'summary');
  start := jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'authMode', 'agent_token', 'domain', 'rsia-melinda', 'epoch', 0);
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-05-01T00:02:00Z"}');
  if public.melinda_agent_gate('approval_start', start || '{"attempt":1,"now":"2099-05-01T00:02:01Z"}')->>'state' <> 'start' then raise exception 'Start refused'; end if;
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','grok-ops','authMode','agent_token','domain','rsia-melinda',
    'tool','ubah_status_tugas','authorization','allowed','approvalId', approval_id,'execution','failed','verification','not_applicable',
    'detail', '{"epoch":0,"run":"unknown"}'::jsonb));
  -- Its completion is lost; after the lease the retake must not run.
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-05-01T00:08:00Z"}');
  result := public.melinda_agent_gate('approval_start', start || '{"attempt":2,"now":"2099-05-01T00:08:01Z"}');
  if result->>'state' <> 'unknown' then raise exception 'Unknown-outcome failure was retried: %', result; end if;

  -- A run that finished after the close is never asked again: the same request replays it as done, no new epoch.
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','grok-ops','authMode','agent_token','domain','rsia-melinda',
    'tool','ubah_status_tugas','authorization','allowed','approvalId', approval_id,'execution','ok','verification','verified','detail', '{"epoch":0}'::jsonb));
  result := public.melinda_agent_gate('approval_request', base || '{"now":"2099-05-01T00:10:00Z"}');
  if result ? 'reopened' or not (result->>'replayed')::boolean or result->'approval'->>'status' <> 'completed'
    or result->'approval'->'outcome'->>'execution' <> 'ok' or (result->'approval'->>'epoch')::integer <> 0 then
    raise exception 'Landed write reopened: %', result;
  end if;
end $$;

-- Only a refusal settles a start; a final row (partial sync) ends the run; an ok row from any epoch stops a reopened one.
do $$
declare
  result jsonb;
  approval_id text;
  base jsonb := jsonb_build_object('requester','grok-ops','tool','sinkronkan_halaman','resource','sinkron:2099-06-01',
    'requestId','grok-ops-qa-run-0001','payloadHash', repeat('f', 64), 'summary','Sinkron', 'now','2099-06-01T00:00:00Z');
  bind jsonb;
  start jsonb;
  row_args jsonb := jsonb_build_object('agentId','grok-ops','authMode','agent_token','domain','rsia-melinda','tool','sinkronkan_halaman','authorization','allowed');
begin
  result := public.melinda_agent_gate('approval_request', base);
  approval_id := result->'approval'->>'id';
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-06-01T00:01:00Z'));
  bind := jsonb_build_object('id', approval_id) || (base - 'summary');
  start := jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'authMode', 'agent_token', 'domain', 'rsia-melinda', 'epoch', 0);
  -- A refusal (nothing written) settles its start, so the retry starts.
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-06-01T00:02:00Z"}');
  perform public.melinda_agent_gate('approval_start', start || '{"attempt":1,"now":"2099-06-01T00:02:01Z"}');
  perform public.melinda_agent_gate('audit_write', row_args || jsonb_build_object('approvalId', approval_id, 'execution','failed','verification','not_applicable','detail','{"epoch":0,"run":"refused"}'::jsonb));
  perform public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'attempt', 1, 'epoch', 0, 'result', 'failed', 'now', '2099-06-01T00:02:02Z'));
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-06-01T00:03:00Z"}');
  result := public.melinda_agent_gate('approval_start', start || '{"attempt":2,"now":"2099-06-01T00:03:01Z"}');
  if result->>'state' <> 'start' then raise exception 'Refused run not retried: %', result; end if;
  -- The retry reports a partial sync: its final row ends the run.
  perform public.melinda_agent_gate('audit_write', row_args || jsonb_build_object('approvalId', approval_id, 'execution','partial','verification','unverified','detail','{"epoch":0,"run":"final"}'::jsonb));
  -- Completion lost; the retake finds the final row and closes as done.
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-06-01T00:09:00Z"}');
  result := public.melinda_agent_gate('approval_start', start || '{"attempt":3,"now":"2099-06-01T00:09:01Z"}');
  if result->>'state' <> 'done' or result->'approval'->'outcome'->>'execution' <> 'partial' then raise exception 'Partial sync rerun or recorded as ok: %', result; end if;
  if (select count(*) from melinda_private.mcp_agent_audit y where y.approval_id = (result->'approval'->>'id')::uuid and y.execution_result = 'started') <> 2 then
    raise exception 'A start was written for a finished run';
  end if;
end $$;

-- An ok row written late by an earlier epoch stops the reopened epoch; the epoch cap answers clearly.
do $$
declare
  result jsonb;
  approval_id text;
  base jsonb := jsonb_build_object('requester','grok-ops','tool','ubah_status_tugas','resource','task:ACT-QA-07',
    'requestId','grok-ops-qa-late-001','payloadHash', repeat('a', 64), 'summary','Status', 'now','2099-07-01T00:00:00Z');
  bind jsonb;
begin
  result := public.melinda_agent_gate('approval_request', base);
  approval_id := result->'approval'->>'id';
  update melinda_private.agent_approvals set status = 'completed', outcome = '{"execution":"unknown"}' where id = approval_id::uuid;
  result := public.melinda_agent_gate('approval_request', base || '{"now":"2099-07-01T00:01:00Z"}');
  if not coalesce((result->>'reopened')::boolean, false) then raise exception 'Not reopened: %', result; end if;
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-07-01T00:02:00Z'));
  bind := jsonb_build_object('id', approval_id) || (base - 'summary');
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-07-01T00:03:00Z"}');
  -- The slow epoch-0 run finishes now.
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','grok-ops','authMode','agent_token','domain','rsia-melinda',
    'tool','ubah_status_tugas','authorization','allowed','approvalId', approval_id,'execution','ok','verification','verified','detail','{"epoch":0}'::jsonb));
  result := public.melinda_agent_gate('approval_start', jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'authMode', 'agent_token',
    'domain', 'rsia-melinda', 'epoch', 1, 'attempt', 1, 'now', '2099-07-01T00:03:01Z'));
  if result->>'state' <> 'done' then raise exception 'Reopened epoch ran after a late ok row: %', result; end if;

  -- Twenty reopens are the limit, and the answer says so.
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId','grok-ops-qa-cap-0020'));
  update melinda_private.agent_approvals set status = 'completed', epoch = 20, outcome = '{"execution":"unknown"}' where id = (result->'approval'->>'id')::uuid;
  result := public.melinda_agent_gate('approval_request', base || jsonb_build_object('requestId','grok-ops-qa-cap-0020'));
  if result->>'errorCode' <> 'too_many_reopens' then raise exception 'Epoch cap not reported: %', result; end if;
end $$;

-- An approval that can run no more first reads how its last start ended: unsettled is 'unknown' (reopenable), not 'expired'.
do $$
declare
  result jsonb;
  approval_id text;
  base jsonb := jsonb_build_object('requester','grok-ops','tool','ubah_status_tugas','resource','task:ACT-QA-08',
    'requestId','grok-ops-qa-exp-0001','payloadHash', repeat('b', 64), 'summary','Status', 'now','2099-08-01T00:00:00Z', 'ttlSeconds', 600);
  bind jsonb;
  start jsonb;
  i integer;
begin
  -- Past expiry with a start that left no outcome.
  result := public.melinda_agent_gate('approval_request', base);
  approval_id := result->'approval'->>'id';
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-08-01T00:01:00Z'));
  bind := jsonb_build_object('id', approval_id) || (base - 'summary' - 'ttlSeconds');
  start := jsonb_build_object('id', approval_id, 'requestId', base->>'requestId', 'authMode', 'agent_token', 'domain', 'rsia-melinda', 'epoch', 0);
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-08-01T00:02:00Z"}');
  perform public.melinda_agent_gate('approval_start', start || '{"attempt":1,"now":"2099-08-01T00:02:01Z"}');
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-08-01T00:20:00Z"}');
  if result->'approval'->>'status' <> 'completed' or result->'approval'->'outcome'->>'execution' <> 'unknown' then
    raise exception 'Unsettled start expired instead of unknown: %', result;
  end if;
  result := public.melinda_agent_gate('approval_request', base || '{"now":"2099-08-01T00:21:00Z"}');
  if not coalesce((result->>'reopened')::boolean, false) then raise exception 'Unknown after expiry not reopenable: %', result; end if;
  -- The reopened request left undecided keeps its unknown outcome when it lapses.
  perform public.melinda_agent_gate('approval_list', '{"now":"2099-08-02T00:00:00Z"}');
  if (select status || '/' || (outcome->>'execution') from melinda_private.agent_approvals where id = approval_id::uuid) <> 'completed/unknown' then
    raise exception 'Undecided reopen lost its unknown outcome';
  end if;

  -- The third start dies without an outcome: the fourth call closes it as unknown, not expired.
  result := public.melinda_agent_gate('approval_request', base || '{"requestId":"grok-ops-qa-exp-0002","ttlSeconds":86400}');
  approval_id := result->'approval'->>'id';
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-08-01T00:01:00Z'));
  bind := jsonb_build_object('id', approval_id) || (base - 'summary' - 'ttlSeconds') || '{"requestId":"grok-ops-qa-exp-0002"}';
  start := jsonb_build_object('id', approval_id, 'requestId', 'grok-ops-qa-exp-0002', 'authMode', 'agent_token', 'domain', 'rsia-melinda', 'epoch', 0);
  for i in 1..3 loop
    perform public.melinda_agent_gate('approval_consume', bind || jsonb_build_object('now', '2099-08-01T0' || i || ':00:00Z'));
    perform public.melinda_agent_gate('approval_start', start || jsonb_build_object('attempt', i, 'now', '2099-08-01T0' || i || ':00:01Z'));
    if i < 3 then
      perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','grok-ops','authMode','agent_token','domain','rsia-melinda',
        'tool','ubah_status_tugas','authorization','allowed','approvalId', approval_id,'execution','failed','verification','not_applicable','detail','{"epoch":0,"run":"refused"}'::jsonb));
      perform public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', 'grok-ops-qa-exp-0002', 'attempt', i, 'epoch', 0, 'result', 'failed'));
    end if;
  end loop;
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-08-01T04:00:00Z"}');
  if result->'approval'->>'status' <> 'completed' or result->'approval'->'outcome'->>'execution' <> 'unknown' then
    raise exception 'Unsettled third start expired instead of unknown: %', result;
  end if;

  -- A reopened epoch whose run was refused (its completion overwrote the outcome) still closes as unknown on expiry.
  result := public.melinda_agent_gate('approval_request', base || '{"requestId":"grok-ops-qa-exp-0003","ttlSeconds":600}');
  approval_id := result->'approval'->>'id';
  update melinda_private.agent_approvals set status = 'completed', outcome = '{"execution":"unknown"}' where id = approval_id::uuid;
  result := public.melinda_agent_gate('approval_request', base || '{"requestId":"grok-ops-qa-exp-0003","ttlSeconds":600,"now":"2099-08-01T00:01:00Z"}');
  if not coalesce((result->>'reopened')::boolean, false) then raise exception 'Not reopened: %', result; end if;
  perform public.melinda_agent_gate('approval_decide', jsonb_build_object('id', approval_id, 'approver', 'director-qa', 'decision', 'approved', 'now', '2099-08-01T00:02:00Z'));
  bind := jsonb_build_object('id', approval_id) || (base - 'summary' - 'ttlSeconds') || '{"requestId":"grok-ops-qa-exp-0003"}';
  start := jsonb_build_object('id', approval_id, 'requestId', 'grok-ops-qa-exp-0003', 'authMode', 'agent_token', 'domain', 'rsia-melinda', 'epoch', 1);
  perform public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-08-01T00:03:00Z"}');
  perform public.melinda_agent_gate('approval_start', start || '{"attempt":1,"now":"2099-08-01T00:03:01Z"}');
  perform public.melinda_agent_gate('audit_write', jsonb_build_object('agentId','grok-ops','authMode','agent_token','domain','rsia-melinda',
    'tool','ubah_status_tugas','authorization','allowed','approvalId', approval_id,'execution','failed','verification','not_applicable','detail','{"epoch":1,"run":"refused"}'::jsonb));
  perform public.melinda_agent_gate('approval_complete', jsonb_build_object('id', approval_id, 'requestId', 'grok-ops-qa-exp-0003', 'attempt', 1, 'epoch', 1, 'result', 'failed', 'outcome', '{"error":"rejected"}'));
  result := public.melinda_agent_gate('approval_consume', bind || '{"now":"2099-08-01T01:00:00Z"}');
  if result->'approval'->>'status' <> 'completed' or result->'approval'->'outcome'->>'execution' <> 'unknown' then
    raise exception 'Reopened epoch lost the earlier unknown: %', result;
  end if;
  result := public.melinda_agent_gate('approval_request', base || '{"requestId":"grok-ops-qa-exp-0003","now":"2099-08-01T01:01:00Z"}');
  if not coalesce((result->>'reopened')::boolean, false) or (result->'approval'->>'epoch')::integer <> 2 then raise exception 'Not reopened again: %', result; end if;

  -- A replay of an undecided request past its expiry lapses at once: a first request expires, a reopened one asks again.
  result := public.melinda_agent_gate('approval_request', base || '{"requestId":"grok-ops-qa-exp-0004","ttlSeconds":600}');
  result := public.melinda_agent_gate('approval_request', base || '{"requestId":"grok-ops-qa-exp-0004","ttlSeconds":600,"now":"2099-08-01T01:00:00Z"}');
  if result->'approval'->>'status' <> 'expired' or result ? 'reopened' then raise exception 'Lapsed first request not expired on replay: %', result; end if;
  result := public.melinda_agent_gate('approval_request', base || '{"requestId":"grok-ops-qa-exp-0005","ttlSeconds":600}');
  update melinda_private.agent_approvals set epoch = 1, outcome = '{"previous":"unknown"}' where id = (result->'approval'->>'id')::uuid;
  result := public.melinda_agent_gate('approval_request', base || '{"requestId":"grok-ops-qa-exp-0005","ttlSeconds":600,"now":"2099-08-01T01:00:00Z"}');
  if not coalesce((result->>'reopened')::boolean, false) or (result->'approval'->>'epoch')::integer <> 2 or result->'approval'->>'status' <> 'pending' then
    raise exception 'Lapsed reopened request not asked again on replay: %', result;
  end if;

  -- The fence reads one approval through its own index.
  if not exists (select 1 from pg_indexes where schemaname = 'melinda_private' and indexname = 'mcp_agent_audit_approval') then
    raise exception 'Audit approval index missing';
  end if;
end $$;
rollback;
