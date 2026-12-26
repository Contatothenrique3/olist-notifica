-- =====================================================================
-- Olist Notifica — schema do Supabase
-- Cole tudo no SQL Editor do Supabase e clique em Run (pode rodar de novo sem problema).
-- O primeiro usuário é criado pelo próprio app, na tela de primeiro acesso.
-- =====================================================================

-- Quem pode usar o app (além de ter conta no Supabase Auth)
create table if not exists public.allowed_users (
  email text primary key check (email = lower(email))
);

create or replace function public.is_allowed()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', '')));
$$;

-- Configurações (linha única)
create table if not exists public.settings (
  id smallint primary key default 1 check (id = 1),
  notify_sales boolean not null default true,
  notify_cancel boolean not null default true,
  notify_low_stock boolean not null default true,
  notify_out_of_stock boolean not null default true,
  use_product_minimum boolean not null default true,
  low_stock_threshold numeric not null default 5 check (low_stock_threshold >= 0),
  min_sale_value numeric not null default 0 check (min_sale_value >= 0),
  quiet_start text not null default '' check (quiet_start = '' or quiet_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  quiet_end text not null default '' check (quiet_end = '' or quiet_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  updated_at timestamptz not null default now()
);
insert into public.settings (id) values (1) on conflict do nothing;

create or replace function public.touch_updated_at()
returns trigger language plpgsql set search_path = public as $$ begin new.updated_at = now(); return new; end $$;
drop trigger if exists settings_touch on public.settings;
create trigger settings_touch before update on public.settings for each row execute function public.touch_updated_at();

-- Situação do monitor (linha única, escrita pelas funções)
create table if not exists public.status (
  id smallint primary key default 1 check (id = 1),
  mode text not null default 'live',
  olist_connected boolean not null default false,
  stock_seeded boolean not null default false,
  last_poll_at timestamptz,
  last_error text,
  stock_tracked integer not null default 0,
  devices integer not null default 0,
  updated_at timestamptz not null default now()
);
insert into public.status (id) values (1) on conflict do nothing;

-- Feed de atividade exibido no app
create table if not exists public.events (
  id bigint generated always as identity primary key,
  kind text not null,          -- sale | cancel | low | out | restock | system
  title text not null,
  body text,
  data jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists events_created_idx on public.events (created_at desc);
create index if not exists events_kind_idx on public.events (kind, created_at desc);

-- Estoque acompanhado (último valor visto + nível)
create table if not exists public.stock (
  product_id bigint primary key,
  sku text,
  nome text,
  disponivel numeric not null default 0,
  minimo numeric,                   -- estoque mínimo cadastrado no produto
  controlar boolean,                -- produto controla estoque?
  sob_encomenda boolean,
  level text not null default 'ok' check (level in ('ok', 'low', 'out', 'ignored')),
  meta_at timestamptz,              -- quando minimo/controlar foram lidos do produto
  updated_at timestamptz not null default now()
);
create index if not exists stock_level_idx on public.stock (level);
create index if not exists stock_meta_idx on public.stock (meta_at nulls first);

-- Privadas (só as funções da Netlify, com a chave secreta, acessam)
create table if not exists public.push_subscriptions (
  endpoint text primary key,
  p256dh text not null,
  auth text not null,
  user_email text,
  ua text,
  created_at timestamptz not null default now()
);

create table if not exists public.orders_seen (
  id bigint primary key,
  situacao integer,
  seen_at timestamptz not null default now()
);

create table if not exists public.private_state (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- Trava para não rodar duas verificações ao mesmo tempo (agendada x webhook)
create or replace function public.try_lock(p_name text, p_seconds integer)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  insert into public.private_state (key, value)
  values ('lock:' || p_name, jsonb_build_object('until', now() + make_interval(secs => p_seconds)))
  on conflict (key) do update set value = excluded.value, updated_at = now()
    where (public.private_state.value ->> 'until')::timestamptz < now();
  return found;
end $$;

create or replace function public.release_lock(p_name text)
returns void language sql security definer set search_path = public as $$
  delete from public.private_state where key = 'lock:' || p_name;
$$;

-- ---------------------------------------------------------------- segurança
alter table public.allowed_users      enable row level security;
alter table public.settings           enable row level security;
alter table public.status             enable row level security;
alter table public.events             enable row level security;
alter table public.stock              enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.orders_seen        enable row level security;
alter table public.private_state      enable row level security;

drop policy if exists "ler config" on public.settings;
create policy "ler config" on public.settings for select to authenticated using (public.is_allowed());
drop policy if exists "editar config" on public.settings;
create policy "editar config" on public.settings for update to authenticated using (public.is_allowed()) with check (public.is_allowed() and id = 1);
drop policy if exists "ler status" on public.status;
create policy "ler status" on public.status for select to authenticated using (public.is_allowed());
drop policy if exists "ler eventos" on public.events;
create policy "ler eventos" on public.events for select to authenticated using (public.is_allowed());
drop policy if exists "ler estoque" on public.stock;
create policy "ler estoque" on public.stock for select to authenticated using (public.is_allowed());
-- push_subscriptions, orders_seen, private_state e allowed_users: sem políticas = só a chave secreta.

revoke all on public.allowed_users, public.settings, public.status, public.events, public.stock,
  public.push_subscriptions, public.orders_seen, public.private_state from anon, authenticated;
grant select on public.settings, public.status, public.events, public.stock to authenticated;
grant update (notify_sales, notify_cancel, notify_low_stock, notify_out_of_stock, use_product_minimum,
  low_stock_threshold, min_sale_value, quiet_start, quiet_end) on public.settings to authenticated;
grant all on public.allowed_users, public.settings, public.status, public.events, public.stock,
  public.push_subscriptions, public.orders_seen, public.private_state to service_role;
grant usage, select on all sequences in schema public to service_role;

revoke execute on function public.try_lock(text, integer), public.release_lock(text) from public, anon, authenticated;
grant execute on function public.try_lock(text, integer), public.release_lock(text) to service_role;
revoke execute on function public.is_allowed() from public, anon;
grant execute on function public.is_allowed() to authenticated;

-- ---------------------------------------------------------------- cadastro fechado
-- Login é por usuário + senha: o app usa internamente "usuario@notifica.local".
-- Só nasce conta no Auth para quem está em allowed_users (o app cadastra pelo
-- primeiro acesso ou em Ajustes → Usuários). Bloqueia cadastro público direto na API.
create or replace function public.only_allowed_signup()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.allowed_users where email = lower(new.email)) then
    raise exception 'cadastro não permitido';
  end if;
  return new;
end $$;
drop trigger if exists only_allowed_signup on auth.users;
create trigger only_allowed_signup before insert on auth.users for each row execute function public.only_allowed_signup();
revoke execute on function public.only_allowed_signup(), public.touch_updated_at() from public, anon, authenticated;

-- ---------------------------------------------------------------- pedidos (aba Pedidos + lembretes)
create table if not exists public.orders (
  id bigint primary key,
  numero text,
  situacao integer,
  valor numeric,
  canal text,
  cliente text,
  criado_em timestamptz,
  data_limite timestamptz,            -- prazo de despacho (dataLimiteDespacho)
  deadline_alerted boolean not null default false,
  release_alerted boolean not null default false, -- envio agendado: aviso no dia da liberação
  updated_at timestamptz not null default now()
);
create index if not exists orders_situacao_idx on public.orders (situacao);
create index if not exists orders_limite_idx on public.orders (data_limite);
create index if not exists orders_criado_idx on public.orders (criado_em desc);
alter table public.orders enable row level security;
drop policy if exists "ler pedidos" on public.orders;
create policy "ler pedidos" on public.orders for select to authenticated using (public.is_allowed());
revoke all on public.orders from anon, authenticated;
grant select on public.orders to authenticated;
grant all on public.orders to service_role;

alter table public.settings add column if not exists notify_pending boolean not null default true;
alter table public.settings add column if not exists pending_remind_hours numeric not null default 3;
alter table public.settings drop constraint if exists settings_pending_remind_hours_check;
alter table public.settings add constraint settings_pending_remind_hours_check check (pending_remind_hours >= 1 and pending_remind_hours <= 24);
grant update (notify_pending, pending_remind_hours) on public.settings to authenticated;

-- ---------------------------------------------------------------- prazo estimado do TikTok Shop
-- A Olist não envia dataLimiteDespacho nos pedidos do TikTok Shop. Regra conferida no TikTok (dez/2026):
-- 2 dias úteis depois da compra, até 23:59; sábado, domingo, 24/12 e feriado não contam.
-- A estimativa termina em 23:59:00 e o prazo real do TikTok em 23:59:59: assim os dois não se confundem.
alter table public.orders add column if not exists data_limite_estimada boolean not null default false;

create or replace function public.prazo_estimado_tiktok(criado timestamptz) returns timestamptz
language plpgsql stable set search_path = '' as $$
declare d date := (criado at time zone 'America/Sao_Paulo')::date; uteis integer := 0;
begin
  while uteis < 2 loop
    d := d + 1;
    -- feriados nacionais de data fixa; os móveis ficam de fora, e a estimativa sai mais cedo, nunca mais tarde
    if extract(isodow from d) < 6 and to_char(d, 'MM-DD') not in
      ('01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-24', '12-25') then
      uteis := uteis + 1;
    end if;
  end loop;
  return (d + time '23:59') at time zone 'America/Sao_Paulo';
end $$;

create or replace function public.orders_prazo_tiktok() returns trigger
language plpgsql set search_path = '' as $$
declare estimado timestamptz;
begin
  if new.canal is distinct from 'TikTok Shop' or new.criado_em is null then
    new.data_limite_estimada := false;
    return new;
  end if;
  estimado := public.prazo_estimado_tiktok(new.criado_em);
  new.data_limite := coalesce(new.data_limite, estimado);
  new.data_limite_estimada := new.data_limite = estimado;
  if new.data_limite_estimada then new.release_alerted := true; end if; -- não é envio agendado: sem aviso de "etiqueta liberada"
  return new;
end $$;
drop trigger if exists orders_prazo_tiktok on public.orders;
create trigger orders_prazo_tiktok before insert or update on public.orders for each row execute function public.orders_prazo_tiktok();
revoke execute on function public.prazo_estimado_tiktok(timestamptz), public.orders_prazo_tiktok() from public, anon, authenticated;
grant execute on function public.prazo_estimado_tiktok(timestamptz) to service_role;

-- pedidos pendentes que já estavam sem prazo
update public.orders set data_limite = null where canal = 'TikTok Shop' and data_limite is null and situacao in (0,1,3,4,7,8);

-- ---------------------------------------------------------------- agendador (a cada 2 minutos)
-- Troque SEU-PROJETO pelo ref do seu projeto Supabase.
create extension if not exists pg_cron;
create extension if not exists pg_net;
insert into public.private_state (key, value) values ('config', jsonb_build_object('mode', 'mock', 'public_url', ''))
  on conflict (key) do nothing;
insert into public.private_state (key, value) values ('cron_secret', to_jsonb(encode(extensions.gen_random_bytes(18), 'hex')))
  on conflict (key) do nothing;
create or replace function public.call_notifica_poll()
returns void language plpgsql security definer set search_path = public as $$
declare s text;
begin
  select value #>> '{}' into s from public.private_state where key = 'cron_secret';
  perform net.http_post(
    url := 'https://SEU-PROJETO.supabase.co/functions/v1/notifica/poll',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', s),
    body := '{}'::jsonb, timeout_milliseconds := 60000);
end $$;
revoke execute on function public.call_notifica_poll() from public, anon, authenticated;
select cron.unschedule(jobid) from cron.job where jobname = 'notifica-poll';
select cron.schedule('notifica-poll', '*/2 * * * *', 'select public.call_notifica_poll()');

alter table public.orders add column if not exists release_alerted boolean not null default false;
