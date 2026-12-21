-- Historical number register [RSIA], approved by the Director on 2026-12-21.
-- 1. `studio_number_history` records every number already printed on an RSIA document before Studio,
--    as it is printed. Nothing is renumbered. When one printed number belongs to two documents, the
--    document issued later keeps its printed number and is registered under a suffix ("022A/...").
-- 2. A trigger refuses a Studio allocation whose number is already in the history, so Studio can never
--    issue a number that an existing document carries.
-- 3. SPO and formulir series for every unit code in the Pedoman are added locked (reconciled = false).
--    A series opens only when an administrator sets reconciled = true after the unit head confirms the
--    highest number in the paper archive. Rows that already exist are left untouched.
-- The document list itself is private and is loaded separately (see docs/guides/studio-numbering.md).
begin;

select melinda_private.record_migration('202612220001', '202612220001_studio_number_history');

create table melinda_private.studio_number_history (
  register_number text primary key,
  printed_number text not null,
  title text not null,
  status text not null check (status in ('valid','valid_legacy_format','referenced','duplicate','inconsistent','unverified')),
  issued_on text,
  note text,
  source_ref text,
  recorded_at timestamptz not null default clock_timestamp()
);
create index studio_number_history_printed on melinda_private.studio_number_history (upper(printed_number));
alter table melinda_private.studio_number_history enable row level security;
revoke all on melinda_private.studio_number_history from public, anon, authenticated;

create function melinda_private.studio_refuse_historic_number() returns trigger
language plpgsql set search_path = melinda_private, pg_temp as $$
begin
  if exists (select 1 from melinda_private.studio_number_history h
             where upper(h.register_number) = upper(new.number) or upper(h.printed_number) = upper(new.number)) then
    raise exception 'number_in_history: %', new.number using errcode = 'unique_violation';
  end if;
  return new;
end;
$$;
revoke all on function melinda_private.studio_refuse_historic_number() from public, anon, authenticated;

create trigger studio_number_allocations_refuse_history
  before insert on melinda_private.studio_number_allocations
  for each row execute function melinda_private.studio_refuse_historic_number();

-- Locked unit series. next_sequence = highest number found in the 2026-12-21 inventory + 1, else 1.
insert into melinda_private.studio_number_series(id, format, next_sequence, authority, source_ids, reconciled, pad, reset_yearly, sequence_year)
select s.id, s.format, s.next_sequence, 'director',
  '["SOP-OPS-PEDOMAN-TATA-NASKAH-58-HOSPITAL-SOP","inventaris-penomoran-dokumen-rsia-2026-12-21"]'::jsonb, false, 3, false, null
from (
  select 'spo:' || u.code as id, '{seq}/' || u.code || '/SPO/RSIA-M' as format, u.next_spo as next_sequence from (values
    ('Komdik',1),('Komkep',1),('PPI',1),('KERS',1),('PFT',1),('PRM',1),('K3',1),('SPI',1),('CM',1),('UGD',1),('URJ',1),
    ('UBS',53),('URNA',1),('PONEK',105),('URMIK',91),('Lab',2),('Far',1),('Gizi',1),('UPSRS',1),('USL',1),('Log',1),
    ('RT',1),('Keu',1),('Sekret',1),('SDM',1),('HI',1),('IT',1),('PKRS',1)) as u(code, next_spo)
  union all
  select 'f:' || u.code, '{seq}/' || u.code || '/F/RSIA-M', 1 from (values
    ('Komdik'),('Komkep'),('PPI'),('KERS'),('PFT'),('PRM'),('K3'),('SPI'),('CM'),('UGD'),('URJ'),('UBS'),('URNA'),
    ('PONEK'),('URMIK'),('Lab'),('Far'),('Gizi'),('UPSRS'),('USL'),('Log'),('RT'),('Keu'),('Sekret'),('SDM'),('HI'),
    ('IT'),('PKRS')) as u(code)
) s
on conflict (id) do nothing;

commit;
