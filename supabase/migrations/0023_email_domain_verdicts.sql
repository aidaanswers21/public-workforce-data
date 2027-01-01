-- What is known about a mail domain as a whole, as opposed to one address.
--
-- Some employers' mail servers refuse to answer an address check, so every
-- address there comes back accept_all or unknown although the addresses are
-- real. That is a fact about the domain. It is recorded here and never copied
-- onto an address, whose own validation_status stays what the check said.

create type email_domain_verdict_kind as enum ('verification_blocked');
create type email_domain_verdict_basis as enum ('rule', 'operator');

create table email_domain_verdicts (
  id uuid primary key default gen_random_uuid(),
  domain text not null,
  verdict email_domain_verdict_kind not null default 'verification_blocked',
  basis email_domain_verdict_basis not null,
  -- What the decision rested on. Null for an operator who decided on other
  -- grounds, which the reason then has to state.
  checked_address_count integer,
  inconclusive_address_count integer,
  reason text not null,
  recorded_by text not null,
  recorded_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by text,
  revoked_reason text,
  revoked_basis email_domain_verdict_basis,
  source_document_id uuid not null references source_documents (id) on delete restrict,
  constraint email_domain_verdicts_domain_normalized check (
    domain = lower(btrim(domain)) and domain <> '' and position('@' in domain) = 0
  ),
  constraint email_domain_verdicts_reason_present check (btrim(reason) <> ''),
  constraint email_domain_verdicts_rule_has_counts check (
    basis <> 'rule'
    or (checked_address_count is not null and inconclusive_address_count is not null)
  ),
  constraint email_domain_verdicts_counts_consistent check (
    checked_address_count is null
    or (inconclusive_address_count between 0 and checked_address_count)
  ),
  constraint email_domain_verdicts_revocation_complete check (
    (revoked_at is null) = (revoked_by is null)
    and (revoked_at is null) = (revoked_reason is null)
    and (revoked_at is null) = (revoked_basis is null)
  ),
  constraint email_domain_verdicts_has_provenance check (source_document_id is not null)
);

-- One verdict of a kind in force per domain. Earlier ones stay as history.
create unique index email_domain_verdicts_active_idx
  on email_domain_verdicts (domain, verdict) where revoked_at is null;
create index email_domain_verdicts_history_idx
  on email_domain_verdicts (domain, recorded_at desc);

-- A verdict is withdrawn once and otherwise never changed, so an export can
-- always be explained by the verdict that was in force when it was written.
create function email_domain_verdicts_immutable() returns trigger as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'email_domain_verdicts rows cannot be deleted; revoke them instead';
  end if;
  if old.revoked_at is not null then
    raise exception 'a revoked email domain verdict cannot be changed';
  end if;
  if row(new.id, new.domain, new.verdict, new.basis, new.checked_address_count,
         new.inconclusive_address_count, new.reason, new.recorded_by, new.recorded_at,
         new.source_document_id)
     is distinct from
     row(old.id, old.domain, old.verdict, old.basis, old.checked_address_count,
         old.inconclusive_address_count, old.reason, old.recorded_by, old.recorded_at,
         old.source_document_id) then
    raise exception 'email_domain_verdicts rows are immutable except for revocation';
  end if;
  return new;
end;
$$ language plpgsql;

create trigger email_domain_verdicts_immutable_trigger
  before update or delete on email_domain_verdicts
  for each row execute function email_domain_verdicts_immutable();

alter table email_domain_verdicts enable row level security;
alter table email_domain_verdicts force row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on email_domain_verdicts from %I', role_name);
    end if;
  end loop;
end;
$$;
