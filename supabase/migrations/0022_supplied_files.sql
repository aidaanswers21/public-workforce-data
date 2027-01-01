-- Files handed to this platform by an operator: a contact list that somebody
-- supplied, or a report from the separate system that contacts people.
--
-- The file itself stays in private storage. This row says which file it was,
-- what was in it and who loaded it, beside the source document version that
-- every row derived from the file points at.

create type supplied_file_kind as enum ('contact_file', 'contact_report');

create table supplied_files (
  id uuid primary key default gen_random_uuid(),
  kind supplied_file_kind not null,
  -- Chosen by the operator and stable. One artifact id names one set of bytes.
  artifact_id text not null,
  sha256 text not null,
  -- The day the address checks in a contact file were run. The file does not
  -- carry it, so a person states it. Null for a report, which dates every row.
  verified_on date,
  operator_note text,
  recorded_by text not null,
  row_counts jsonb not null default '{}'::jsonb,
  source_document_id uuid not null references source_documents (id) on delete restrict,
  source_document_version_id uuid not null,
  recorded_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint supplied_files_artifact_unique unique (artifact_id),
  constraint supplied_files_artifact_present check (btrim(artifact_id) <> ''),
  constraint supplied_files_sha256_format check (sha256 ~ '^[0-9a-f]{64}$'),
  constraint supplied_files_verified_on_present check (
    (kind = 'contact_file') = (verified_on is not null)
  ),
  constraint supplied_files_has_provenance check (
    source_document_id is not null and source_document_version_id is not null
  ),
  constraint supplied_files_version_provenance foreign key (
    source_document_version_id, source_document_id
  ) references source_document_versions (id, source_document_id) on delete restrict
);

alter table supplied_files enable row level security;
alter table supplied_files force row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on supplied_files from %I', role_name);
    end if;
  end loop;
end;
$$;
