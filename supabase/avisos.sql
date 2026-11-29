-- Minhas Finanças: login próprio da Tainá e avisos dos bancos no celular.
-- Como usar: Supabase > SQL Editor > New query, cole este arquivo inteiro e clique em Run. Pode rodar de novo sem problema.
-- Antes, troque EMAIL_DA_TAINA (no passo 6) pelo e-mail do login dela (criado em Authentication > Users > Add user > Send invitation;
-- o convite abre o app pedindo para ela criar a senha).

-- 1) Quem pode usar os dados de quem. "dono" é o login do Oseias (dono dos documentos); "membro" é outro login com acesso a tudo.
create table if not exists public.membros (
  dono uuid not null references auth.users on delete cascade,
  membro uuid not null references auth.users on delete cascade,
  nome text,
  primary key (dono, membro)
);
alter table public.membros enable row level security;
drop policy if exists "membros_ver" on public.membros;
create policy "membros_ver" on public.membros for select to authenticated using (auth.uid() in (dono, membro));
-- só se muda pelo painel do Supabase (ninguém adiciona membro pelo site)
revoke insert, update, delete on public.membros from anon, authenticated;

create or replace function public.pode_usar(d uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select d = auth.uid() or exists (select 1 from public.membros m where m.dono = d and m.membro = auth.uid())
$$;

-- 2) Tabela docs: o dono e os membros dele leem e gravam os mesmos documentos (antes era só o dono).
--    Para voltar como era: troque public.pode_usar(user_id) por (user_id = auth.uid()) nas duas linhas da policy.
do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'docs' loop
    execute format('drop policy %I on public.docs', p.policyname);
  end loop;
end $$;
alter table public.docs enable row level security;
create policy "docs_dono_e_membros" on public.docs for all to authenticated
  using (public.pode_usar(user_id)) with check (public.pode_usar(user_id));

-- 3) Aparelhos que recebem aviso (cada um inscreve o próprio aparelho pelo app)
create table if not exists public.push_inscricoes (
  endpoint text primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  dono uuid not null,
  p256dh text not null,
  auth text not null,
  aparelho text,
  criado timestamptz not null default now()
);
alter table public.push_inscricoes enable row level security;
drop policy if exists "push_proprio" on public.push_inscricoes;
create policy "push_proprio" on public.push_inscricoes for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.pode_usar(dono));

-- 4) O que já foi avisado e os códigos secretos (só a função "banco" lê; o site não tem acesso)
create table if not exists public.push_vistos (dono uuid not null, tx text not null, em timestamptz not null default now(), primary key (dono, tx));
create table if not exists public.app_segredos (nome text primary key, valor text not null);
alter table public.push_vistos enable row level security;
alter table public.app_segredos enable row level security;
revoke all on public.push_vistos, public.app_segredos from anon, authenticated;
insert into public.app_segredos (nome, valor)
  values ('cron', md5(random()::text || clock_timestamp()::text) || md5(random()::text))
  on conflict (nome) do nothing;

-- permissões (projetos novos do Supabase não dão acesso automático às tabelas novas)
grant all on public.membros, public.push_inscricoes, public.push_vistos, public.app_segredos, public.docs to service_role;
grant select on public.membros to authenticated;
grant select, insert, update, delete on public.push_inscricoes to authenticated;

-- 5) De hora em hora, das 7h às 22h (horário da Bahia), o Supabase chama a função "banco" para ver se chegou gasto novo
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule(jobid) from cron.job where jobname = 'avisos-bancos';
select cron.schedule('avisos-bancos', '20 10-23,0,1 * * *', $cron$
  select net.http_post(
    url := 'https://mahmzfnfpswvmteuswnl.supabase.co/functions/v1/banco',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron', (select valor from public.app_segredos where nome = 'cron')),
    body := '{"acao":"cron"}'::jsonb,
    timeout_milliseconds := 120000
  )
$cron$);

-- 6) A Tainá como membro (o dono é quem tem o documento "banco", ou seja, o login do Oseias)
insert into public.membros (dono, membro, nome)
select d.user_id, t.id, 'Tainá'
from public.docs d, auth.users t
where d.key = 'banco' and lower(t.email) = lower('EMAIL_DA_TAINA') and t.id <> d.user_id
on conflict do nothing;

-- Conferir: deve aparecer uma linha com o nome Tainá
select m.nome, u.email from public.membros m join auth.users u on u.id = m.membro;
