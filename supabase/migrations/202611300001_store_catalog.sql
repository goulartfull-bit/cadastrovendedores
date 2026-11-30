create table public.store_catalog (
  code text primary key check (code ~ '^[A-Z0-9]{1,12}$'),
  name text not null check (char_length(btrim(name)) between 1 and 100),
  city text not null check (char_length(btrim(city)) between 1 and 100)
);

alter table public.store_catalog enable row level security;
revoke all on public.store_catalog from anon, authenticated;
grant select, insert on public.store_catalog to authenticated;

create policy "Gestores da base podem consultar lojas"
on public.store_catalog for select to authenticated
using (public.is_admin() and public.has_gn_permission('gestao-banco'));

create policy "Gestores da base podem cadastrar lojas"
on public.store_catalog for insert to authenticated
with check (public.is_admin() and public.has_gn_permission('gestao-banco'));

insert into public.store_catalog (name, city, code) values
  ('LOJA 01', 'Rio Verde', 'EK0V'),
  ('LOJA 02', 'Jataí', '360O'),
  ('LOJA 03', 'Rio Verde', 'Q1LW'),
  ('LOJA 04', 'Jataí', 'AHF9'),
  ('LOJA 05', 'Caldas Novas', 'X0JU'),
  ('LOJA 06', 'Mineiros', 'B2UT'),
  ('LOJA 07', 'Catalão', '1OAE'),
  ('LOJA 08', 'Catalão', 'DE3E'),
  ('LOJA 09', 'Catalão', 'XMI3'),
  ('LOJA 10', 'Itumbiara', 'TMHN'),
  ('LOJA 11', 'Mineiros', 'JFZ4'),
  ('LOJA 12', 'Apa de Goiania', '3EAZ'),
  ('LOJA 14', 'São luiz', 'QNRC');
