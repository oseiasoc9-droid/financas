-- Minhas Finanças: avisos dos bancos capturados no celular Android (MacroDroid).
-- O MacroDroid lê a notificação do app do banco (ex.: "Compra aprovada de R$ 45,90 em PADARIA") e manda o texto para a função
-- "banco" do Supabase, com o código da pessoa no endereço. A função lê o texto com a IA e guarda aqui; o app mostra na caixa
-- "Para confirmar" do 🏦 em segundos. Nada entra no app sem a pessoa tocar em Lançar.
-- Como usar: Supabase > SQL Editor > New query, cole este arquivo inteiro e clique em Run. Pode rodar de novo sem problema.
-- Precisa do avisos.sql (tabela membros e função pode_usar) já rodado antes.

-- 1) Código de cada pessoa para o celular. Guarda só o "resumo" (hash) do código: nem quem lê a tabela consegue o código.
--    Só a função "banco" lê e grava (o site não tem acesso).
create table if not exists public.banco_tokens (
  hash text primary key,
  user_id uuid not null references auth.users on delete cascade,
  dono uuid not null,
  criado timestamptz not null default now(),
  usado timestamptz
);
alter table public.banco_tokens enable row level security;
revoke all on public.banco_tokens from anon, authenticated;

-- 2) Avisos recebidos do celular (a função grava; o app lê e só pode trocar a conta "acc" de um aviso)
create table if not exists public.banco_avisos (
  id uuid primary key default gen_random_uuid(),
  dono uuid not null,
  user_id uuid not null,
  em timestamptz not null default now(),
  app text,
  texto text,
  hash text,
  mov boolean not null default false,
  saida boolean,
  valor numeric,
  loja text,
  descr text,
  tipo text,
  data date,
  acc text
);
create index if not exists banco_avisos_dono_em on public.banco_avisos (dono, em desc);
alter table public.banco_avisos enable row level security;
drop policy if exists "avisos_ver" on public.banco_avisos;
create policy "avisos_ver" on public.banco_avisos for select to authenticated using (public.pode_usar(dono));
drop policy if exists "avisos_conta" on public.banco_avisos;
create policy "avisos_conta" on public.banco_avisos for update to authenticated using (public.pode_usar(dono)) with check (public.pode_usar(dono));
revoke all on public.banco_avisos from anon, authenticated;
grant select on public.banco_avisos to authenticated;
grant update (acc) on public.banco_avisos to authenticated;

grant all on public.banco_tokens, public.banco_avisos to service_role;

-- Conferir: as duas tabelas devem aparecer
select table_name from information_schema.tables where table_schema = 'public' and table_name in ('banco_tokens', 'banco_avisos');
