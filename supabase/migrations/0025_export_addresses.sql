-- Which addresses were in one export, so "who was in that file" has an answer
-- after the people, the verdicts and the contact dates have all moved on.

create table export_addresses (
  export_id uuid not null references exports (id) on delete restrict,
  address_normalized text not null,
  -- Order in the file, starting at 1.
  position integer not null,
  email_address_id uuid references email_addresses (id) on delete set null,
  validation_status email_validation_status not null,
  sendable_reason text not null,
  source_document_id uuid not null references source_documents (id) on delete restrict,
  constraint export_addresses_pkey primary key (export_id, address_normalized),
  constraint export_addresses_position_positive check (position > 0),
  constraint export_addresses_reason check (
    sendable_reason in ('address_verified', 'domain_blocks_verification')
  ),
  constraint export_addresses_has_provenance check (source_document_id is not null)
);

create index export_addresses_address_idx on export_addresses (address_normalized);
create index export_addresses_email_address_idx on export_addresses (email_address_id);

alter table export_addresses enable row level security;
alter table export_addresses force row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on export_addresses from %I', role_name);
    end if;
  end loop;
end;
$$;
