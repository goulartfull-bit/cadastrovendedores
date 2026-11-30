alter table public.admin_users
  add column regional text,
  drop constraint admin_users_access_role_check,
  drop constraint admin_users_scope_check;

alter table public.admin_users
  add constraint admin_users_access_role_check
    check (access_role in ('ADMINISTRADOR', 'GERENTE_NEGOCIO', 'LOJA', 'REGIONAL')),
  add constraint admin_users_scope_check check (
    (access_role = 'ADMINISTRADOR' and regional is null and manager is null and cardinality(store_codes) = 0)
    or (access_role = 'GERENTE_NEGOCIO' and regional is null and nullif(trim(manager), '') is not null and cardinality(store_codes) = 0)
    or (access_role = 'LOJA' and regional is null and manager is null and cardinality(store_codes) > 0)
    or (access_role = 'REGIONAL' and regional is not null
      and regional in ('Regional 1', 'Regional 2', 'Regional 3')
      and manager is null and cardinality(store_codes) = 0 and not notify_new_registration)
  );

-- Look up the current assignment each time so transferring a store takes effect immediately.
create or replace function public.can_access_m5(row_manager text, row_code text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.current_access_profile() as profile
    where coalesce((profile.permissions ->> 'administrativo')::boolean, false)
      and (
        profile.access_role = 'ADMINISTRADOR'
        or (profile.access_role = 'GERENTE_NEGOCIO' and profile.manager = row_manager)
        or (profile.access_role = 'LOJA' and upper(row_code) = any(profile.store_codes))
        or (profile.access_role = 'REGIONAL' and exists (
          select 1 from public.store_regions as store
          where store.code = upper(btrim(row_code)) and store.regional = profile.regional
        ))
      )
  );
$$;

-- Combine with the existing menu policies. Regional access never widens their grants.
create function public.within_regional_store_scope(row_code text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select not exists (
    select 1 from public.current_access_profile() as profile
    where profile.access_role = 'REGIONAL'
      and not exists (
        select 1 from public.store_regions as store
        where store.code = upper(btrim(row_code)) and store.regional = profile.regional
      )
  );
$$;

revoke all on function public.within_regional_store_scope(text) from public, anon, authenticated;
grant execute on function public.within_regional_store_scope(text) to authenticated;

create policy "Restringir vendedores ao escopo regional"
on public.vendedores as restrictive for all to authenticated
using (public.within_regional_store_scope(data ->> 'codigo'))
with check (public.within_regional_store_scope(data ->> 'codigo'));

create policy "Restringir lojas ao escopo regional"
on public.store_regions as restrictive for select to authenticated
using (public.within_regional_store_scope(code));
