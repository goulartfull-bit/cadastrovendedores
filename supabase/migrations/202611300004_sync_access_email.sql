-- Tie legacy access records to the account ID before enabling e-mail changes.
with verified_accounts as (
  select id, lower(email) as email, count(*) over (partition by lower(email)) as matches
  from auth.users
  where email_confirmed_at is not null and deleted_at is null
)
update public.admin_users as access
set auth_user_id = account.id
from verified_accounts as account
where access.auth_user_id is null
  and account.email = access.email
  and account.matches = 1
  and not exists (select 1 from public.admin_users where auth_user_id = account.id);

-- An old token must never inherit access if its former e-mail address is reused.
create or replace function public.gn_session_is_valid(user_row public.admin_users)
returns boolean
language sql stable
set search_path = ''
as $$
  select user_row.active
    and (user_row.auth_user_id is null or user_row.auth_user_id = auth.uid())
    and (
      user_row.sessions_revoked_at is null
      or to_timestamp(coalesce((auth.jwt() ->> 'iat')::bigint, 0)) > user_row.sessions_revoked_at
    );
$$;

create function public.sync_access_email()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.admin_users
  set email = lower(new.email)
  where auth_user_id = old.id and email = lower(old.email);
  return new;
end;
$$;

revoke all on function public.sync_access_email() from public, anon, authenticated;

create trigger sync_access_email
after update of email on auth.users
for each row
when (old.email is distinct from new.email and new.email is not null)
execute function public.sync_access_email();

create function public.access_email_edit_available()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'auth.users'::pg_catalog.regclass
      and tgname = 'sync_access_email'
      and tgenabled in ('O', 'A')
  );
$$;

revoke all on function public.access_email_edit_available() from public, anon, authenticated;
grant execute on function public.access_email_edit_available() to service_role;
