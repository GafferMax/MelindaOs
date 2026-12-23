-- Self-service MCP agent tokens: Director creates, lists, revokes, and the server verifies
-- opaque bearer tokens for MCP clients. Only the SHA-256 hash and an 8-hex fingerprint are
-- stored; the plaintext token is never persisted and token_hash is never returned by the RPC.
-- Access is exclusively through public.melinda_mcp_tokens (executable by service_role only).
-- Apply in the Supabase SQL Editor; the agent has no database access.
begin;

select melinda_private.record_migration('202612230001', '202612230001_mcp_agent_tokens');

create table melinda_private.mcp_agent_tokens (
  id uuid primary key default gen_random_uuid(),
  label text not null check (length(trim(label)) between 2 and 60),
  preset text not null check (preset in ('read_only', 'read_write_approval')),
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  fingerprint text not null check (fingerprint ~ '^[a-f0-9]{8}$'),
  created_by text not null check (length(created_by) between 1 and 80),
  created_at timestamptz not null default clock_timestamp(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_by text check (revoked_by is null or length(revoked_by) between 1 and 80)
);
create index mcp_agent_tokens_active_idx on melinda_private.mcp_agent_tokens (created_at desc) where revoked_at is null;
create index mcp_agent_tokens_created_idx on melinda_private.mcp_agent_tokens (created_at desc, id);
alter table melinda_private.mcp_agent_tokens enable row level security;
revoke all on melinda_private.mcp_agent_tokens from public, anon, authenticated, service_role;

create function melinda_private.mcp_agent_token_json(r melinda_private.mcp_agent_tokens)
returns jsonb language sql stable set search_path = ''
as $$
  select jsonb_build_object(
    'id', (r).id,
    'label', (r).label,
    'preset', (r).preset,
    'fingerprint', (r).fingerprint,
    'createdBy', (r).created_by,
    'createdAt', (r).created_at,
    'lastUsedAt', (r).last_used_at,
    'revokedAt', (r).revoked_at,
    'revokedBy', (r).revoked_by);
$$;
revoke all on function melinda_private.mcp_agent_token_json(melinda_private.mcp_agent_tokens) from public, anon, authenticated, service_role;

create function public.melinda_mcp_tokens(command text, args jsonb)
returns jsonb language plpgsql security definer set search_path = ''
set lock_timeout = '1s' set statement_timeout = '5s'
as $$
declare
  invalid_command constant jsonb := jsonb_build_object('errorCode', 'invalid_command');
  invalid_args constant jsonb := jsonb_build_object('errorCode', 'invalid_args');
  v_label text;
  v_preset text;
  v_token_hash text;
  v_fingerprint text;
  v_actor text;
  v_id uuid;
  v_row melinda_private.mcp_agent_tokens%rowtype;
  result jsonb;
begin
  if command is null or command not in ('create', 'list', 'revoke', 'verify') then
    return invalid_command;
  end if;

  if jsonb_typeof(args) is distinct from 'object' then
    return invalid_args;
  end if;

  if command = 'list' then
    select coalesce(jsonb_agg(s.item order by s.position), '[]'::jsonb) into result
      from (
        select melinda_private.mcp_agent_token_json(t) as item,
               row_number() over (order by (t.revoked_at is not null) asc, t.created_at desc, t.id desc) as position
          from melinda_private.mcp_agent_tokens t
         order by (t.revoked_at is not null) asc, t.created_at desc, t.id desc
         limit 100
      ) s;
    return jsonb_build_object('tokens', result);
  end if;

  if command = 'create' then
    if jsonb_typeof(args->'label') is distinct from 'string'
      or jsonb_typeof(args->'preset') is distinct from 'string'
      or jsonb_typeof(args->'tokenHash') is distinct from 'string'
      or jsonb_typeof(args->'fingerprint') is distinct from 'string'
      or jsonb_typeof(args->'actor') is distinct from 'string' then
      return invalid_args;
    end if;
    v_label := btrim(args->>'label');
    v_preset := args->>'preset';
    v_token_hash := args->>'tokenHash';
    v_fingerprint := args->>'fingerprint';
    v_actor := btrim(args->>'actor');
    if length(v_label) not between 2 and 60
      or v_preset not in ('read_only', 'read_write_approval')
      or v_token_hash !~ '^[a-f0-9]{64}$'
      or v_fingerprint !~ '^[a-f0-9]{8}$'
      or length(v_actor) not between 1 and 80 then
      return invalid_args;
    end if;
    perform pg_advisory_xact_lock(hashtextextended('mcp-agent-tokens:create', 0));
    if (select count(*) from melinda_private.mcp_agent_tokens where revoked_at is null) >= 50 then
      return jsonb_build_object('errorCode', 'too_many_tokens');
    end if;
    begin
      insert into melinda_private.mcp_agent_tokens (label, preset, token_hash, fingerprint, created_by)
      values (v_label, v_preset, v_token_hash, v_fingerprint, v_actor)
      returning * into v_row;
    exception when unique_violation then
      return jsonb_build_object('errorCode', 'conflict');
    end;
    return jsonb_build_object('token', melinda_private.mcp_agent_token_json(v_row));
  end if;

  if command = 'revoke' then
    if jsonb_typeof(args->'id') is distinct from 'string'
      or jsonb_typeof(args->'actor') is distinct from 'string' then
      return invalid_args;
    end if;
    begin
      v_id := (args->>'id')::uuid;
    exception when others then
      return invalid_args;
    end;
    v_actor := btrim(args->>'actor');
    if length(v_actor) not between 1 and 80 then
      return invalid_args;
    end if;
    update melinda_private.mcp_agent_tokens
       set revoked_at = clock_timestamp(), revoked_by = v_actor
     where id = v_id and revoked_at is null
    returning * into v_row;
    if not found then
      if exists (select 1 from melinda_private.mcp_agent_tokens where id = v_id) then
        return jsonb_build_object('errorCode', 'conflict');
      end if;
      return jsonb_build_object('errorCode', 'not_found');
    end if;
    return jsonb_build_object('token', melinda_private.mcp_agent_token_json(v_row));
  end if;

  -- command = 'verify'
  if jsonb_typeof(args->'tokenHash') is distinct from 'string' then
    return invalid_args;
  end if;
  v_token_hash := args->>'tokenHash';
  if v_token_hash !~ '^[a-f0-9]{64}$' then
    return invalid_args;
  end if;
  select * into v_row
    from melinda_private.mcp_agent_tokens
   where token_hash = v_token_hash and revoked_at is null;
  if not found then
    return jsonb_build_object('found', false);
  end if;
  if v_row.last_used_at is null or v_row.last_used_at < clock_timestamp() - interval '60 seconds' then
    update melinda_private.mcp_agent_tokens
       set last_used_at = clock_timestamp()
     where id = v_row.id and revoked_at is null;
  end if;
  return jsonb_build_object(
    'found', true,
    'token', jsonb_build_object(
      'id', v_row.id,
      'label', v_row.label,
      'preset', v_row.preset,
      'fingerprint', v_row.fingerprint));
end;
$$;

revoke all on function public.melinda_mcp_tokens(text, jsonb) from public, anon, authenticated;
grant execute on function public.melinda_mcp_tokens(text, jsonb) to service_role;

commit;
