-- When an address was last contacted, as reported by the separate system that
-- does the contacting. This platform sends nothing. It reads a report file.

create type contact_report_kind as enum ('contacted', 'bounced', 'opted_out', 'complained');

-- One reported event. The key is the event itself, so the same report loaded
-- twice, or two overlapping reports, add nothing the second time.
--
-- An address nobody here holds is kept as well: an opt-out from an unknown
-- address must still be honoured if that address arrives in a later file.
create table contact_reports (
  address_normalized text not null,
  kind contact_report_kind not null,
  occurred_at timestamptz not null,
  reported_by text not null,
  source_document_id uuid not null references source_documents (id) on delete restrict,
  recorded_at timestamptz not null default now(),
  constraint contact_reports_pkey primary key (address_normalized, kind, occurred_at),
  constraint contact_reports_address_normalized check (
    address_normalized = lower(btrim(address_normalized))
    and position('@' in address_normalized) > 1
  ),
  constraint contact_reports_reporter_present check (btrim(reported_by) <> ''),
  constraint contact_reports_has_provenance check (source_document_id is not null)
);

create function contact_reports_append_only() returns trigger as $$
begin
  raise exception 'contact_reports is append-only';
end;
$$ language plpgsql;

create trigger contact_reports_append_only_trigger
  before update or delete on contact_reports
  for each row execute function contact_reports_append_only();

-- The latest contact per address, kept beside the reports so "longest rested
-- first" is an index order rather than an aggregate over every report.
create table address_contact_rollups (
  address_normalized text primary key,
  last_contacted_at timestamptz not null,
  contact_count integer not null,
  -- The report that supplied last_contacted_at.
  source_document_id uuid not null references source_documents (id) on delete restrict,
  constraint address_contact_rollups_count_positive check (contact_count > 0),
  constraint address_contact_rollups_has_provenance check (source_document_id is not null)
);

create index address_contact_rollups_rested_idx
  on address_contact_rollups (last_contacted_at, address_normalized);

alter table contact_reports enable row level security;
alter table contact_reports force row level security;
alter table address_contact_rollups enable row level security;
alter table address_contact_rollups force row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on contact_reports, address_contact_rollups from %I', role_name);
    end if;
  end loop;
end;
$$;
