-- Dedicated QA only. Apply 202612230001_mcp_agent_tokens first; every synthetic row rolls back.
begin;
do $$
declare
  r jsonb;
  c record;
  first_id uuid;
  fn text := 'public.melinda_mcp_tokens(text,jsonb)';
  helper text := 'melinda_private.mcp_agent_token_json(melinda_private.mcp_agent_tokens)';
  invalid_command constant jsonb := '{"errorCode": "invalid_command"}';
  invalid_args constant jsonb := '{"errorCode": "invalid_args"}';
  conflict constant jsonb := '{"errorCode": "conflict"}';
  not_found constant jsonb := '{"errorCode": "not_found"}';
  sample_hash constant text := 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  sample_fp constant text := 'aaaaaaaa';
  good constant jsonb := jsonb_build_object(
    'label', 'Token QA Pertama',
    'preset', 'read_only',
    'tokenHash', sample_hash,
    'fingerprint', sample_fp,
    'actor', 'director-qa');
begin
  -- Privilege and RLS boundaries
  if not (select relrowsecurity from pg_class where oid = 'melinda_private.mcp_agent_tokens'::regclass) then
    raise exception 'Row level security is not enabled on mcp_agent_tokens';
  end if;
  if has_table_privilege('anon', 'melinda_private.mcp_agent_tokens', 'SELECT,INSERT,UPDATE,DELETE')
    or has_table_privilege('authenticated', 'melinda_private.mcp_agent_tokens', 'SELECT,INSERT,UPDATE,DELETE')
    or has_table_privilege('service_role', 'melinda_private.mcp_agent_tokens', 'SELECT,INSERT,UPDATE,DELETE') then
    raise exception 'mcp_agent_tokens table boundary failed';
  end if;
  if has_function_privilege('public', fn, 'EXECUTE')
    or has_function_privilege('anon', fn, 'EXECUTE')
    or has_function_privilege('authenticated', fn, 'EXECUTE')
    or not has_function_privilege('service_role', fn, 'EXECUTE') then
    raise exception 'melinda_mcp_tokens RPC privilege boundary failed';
  end if;
  if has_function_privilege('public', helper, 'EXECUTE')
    or has_function_privilege('anon', helper, 'EXECUTE')
    or has_function_privilege('authenticated', helper, 'EXECUTE')
    or has_function_privilege('service_role', helper, 'EXECUTE') then
    raise exception 'Row helper mcp_agent_token_json privilege boundary failed';
  end if;

  -- Empty list
  r := public.melinda_mcp_tokens('list', '{}');
  if r is distinct from '{"tokens": []}'::jsonb then
    raise exception 'empty list is not an empty array: %', r;
  end if;

  -- create succeeds and never leaks token_hash / tokenHash
  r := public.melinda_mcp_tokens('create', good);
  if r->'token'->>'label' is distinct from 'Token QA Pertama'
    or r->'token'->>'preset' is distinct from 'read_only'
    or r->'token'->>'fingerprint' is distinct from sample_fp
    or r->'token'->>'createdBy' is distinct from 'director-qa'
    or r->'token'->'revokedAt' is distinct from 'null'::jsonb
    or r->'token'->'revokedBy' is distinct from 'null'::jsonb
    or r->'token'->'lastUsedAt' is distinct from 'null'::jsonb then
    raise exception 'create did not return expected token fields: %', r;
  end if;
  if (r->'token') ? 'token_hash' or (r->'token') ? 'tokenHash' then
    raise exception 'create leaked token hash: %', r;
  end if;
  first_id := (r->'token'->>'id')::uuid;

  -- Duplicate tokenHash returns conflict
  r := public.melinda_mcp_tokens('create', good || '{"label": "Token Duplikat"}'::jsonb);
  if r is distinct from conflict then
    raise exception 'duplicate tokenHash: expected conflict, got %', r;
  end if;
  if (select count(*) from melinda_private.mcp_agent_tokens) is distinct from 1 then
    raise exception 'duplicate create changed row count';
  end if;

  -- list returns created token without token_hash / tokenHash
  r := public.melinda_mcp_tokens('list', '{}');
  if jsonb_array_length(r->'tokens') is distinct from 1
    or r->'tokens'->0->>'id' is distinct from first_id::text then
    raise exception 'list did not return created token: %', r;
  end if;
  if (r->'tokens'->0) ? 'token_hash' or (r->'tokens'->0) ? 'tokenHash' then
    raise exception 'list leaked token hash: %', r;
  end if;

  -- verify returns found: true and sets last_used_at
  r := public.melinda_mcp_tokens('verify', jsonb_build_object('tokenHash', sample_hash));
  if r->'found' is distinct from 'true'::jsonb
    or r->'token'->>'id' is distinct from first_id::text
    or r->'token'->>'label' is distinct from 'Token QA Pertama'
    or r->'token'->>'preset' is distinct from 'read_only'
    or r->'token'->>'fingerprint' is distinct from sample_fp then
    raise exception 'verify did not return found token: %', r;
  end if;
  if (r->'token') ? 'token_hash' or (r->'token') ? 'tokenHash' then
    raise exception 'verify leaked token hash: %', r;
  end if;
  if (select last_used_at from melinda_private.mcp_agent_tokens where id = first_id) is null then
    raise exception 'verify did not set last_used_at';
  end if;

  -- revoke sets revoked_at / revoked_by; double revoke returns conflict
  r := public.melinda_mcp_tokens('revoke', jsonb_build_object('id', first_id, 'actor', 'director-qa'));
  if r->'token'->'revokedAt' is null or r->'token'->'revokedAt' = 'null'::jsonb
    or r->'token'->>'revokedBy' is distinct from 'director-qa' then
    raise exception 'revoke did not set revoked_at/revoked_by: %', r;
  end if;
  if (r->'token') ? 'token_hash' or (r->'token') ? 'tokenHash' then
    raise exception 'revoke leaked token hash: %', r;
  end if;
  r := public.melinda_mcp_tokens('revoke', jsonb_build_object('id', first_id, 'actor', 'director-qa'));
  if r is distinct from conflict then
    raise exception 'double revoke: expected conflict, got %', r;
  end if;

  -- verify on revoked token returns found: false
  r := public.melinda_mcp_tokens('verify', jsonb_build_object('tokenHash', sample_hash));
  if r is distinct from '{"found": false}'::jsonb then
    raise exception 'verify on revoked token: expected found false, got %', r;
  end if;

  -- missing UUID on revoke returns not_found
  r := public.melinda_mcp_tokens('revoke', '{"id": "00000000-0000-4000-8000-00000000ffff", "actor": "director-qa"}'::jsonb);
  if r is distinct from not_found then
    raise exception 'revoke on missing UUID: expected not_found, got %', r;
  end if;

  -- Invalid preset, hash, label return invalid_args
  for c in
    select * from (values
      ('invalid preset', good || '{"preset": "admin_all", "tokenHash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}'::jsonb),
      ('short hash', good || '{"tokenHash": "abc123"}'::jsonb),
      ('uppercase hash', good || jsonb_build_object('tokenHash', upper(sample_hash))),
      ('label too short', good || '{"label": "a", "tokenHash": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}'::jsonb),
      ('label too long', good || jsonb_build_object('label', repeat('a', 61), 'tokenHash', 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')),
      ('label blank', good || '{"label": "   ", "tokenHash": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}'::jsonb),
      ('bad fingerprint', good || '{"fingerprint": "ZZZ", "tokenHash": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}'::jsonb),
      ('blank actor', good || '{"actor": "   ", "tokenHash": "1111111111111111111111111111111111111111111111111111111111111111"}'::jsonb)
    ) as t(name, args)
  loop
    r := public.melinda_mcp_tokens('create', c.args);
    if r is distinct from invalid_args then
      raise exception 'create with %: expected invalid_args, got %', c.name, r;
    end if;
  end loop;

  -- Bad revoke and verify args return invalid_args
  r := public.melinda_mcp_tokens('revoke', '{"id": "not-a-uuid", "actor": "director-qa"}'::jsonb);
  if r is distinct from invalid_args then
    raise exception 'revoke with invalid uuid: expected invalid_args, got %', r;
  end if;
  r := public.melinda_mcp_tokens('verify', '{"tokenHash": "invalid"}'::jsonb);
  if r is distinct from invalid_args then
    raise exception 'verify with invalid hash: expected invalid_args, got %', r;
  end if;
  r := public.melinda_mcp_tokens('list', '[]'::jsonb);
  if r is distinct from invalid_args then
    raise exception 'list with non-object args: expected invalid_args, got %', r;
  end if;

  -- Unknown and null command return invalid_command
  r := public.melinda_mcp_tokens('unknown_cmd', '{}'::jsonb);
  if r is distinct from invalid_command then
    raise exception 'unknown command: expected invalid_command, got %', r;
  end if;
  r := public.melinda_mcp_tokens(null, '{}'::jsonb);
  if r is distinct from invalid_command then
    raise exception 'null command: expected invalid_command, got %', r;
  end if;
end $$;
rollback;
