-- O formulário público precisa apenas dos códigos, sem acesso à tabela administrativa.
create function public.list_registration_store_codes()
returns table (code text)
language sql stable security definer
set search_path = ''
as $$
  select stores.code from public.store_regions as stores order by stores.code;
$$;

revoke all on function public.list_registration_store_codes() from public;
grant execute on function public.list_registration_store_codes() to anon, authenticated;
