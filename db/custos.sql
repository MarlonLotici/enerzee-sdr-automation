-- Painel "💲 Custos": um evento por coisa que custa dinheiro (IA, mensagem da Meta, voz, áudio transcrito).
-- Gravado pelo servidor (service role) em lote; ninguém do painel do cliente lê direto (RLS sem política).
-- Rodar 1x no SQL Editor do Supabase. Idempotente.

create table if not exists public.custos_eventos (
    id          bigserial primary key,
    created_at  timestamptz not null default now(),
    tipo        text not null check (tipo in ('llm', 'meta', 'tts', 'stt')),
    item        text,          -- llm: modelo | meta: categoria (marketing/utility/service...) | tts/stt: provedor
    user_id     uuid,
    instance_id uuid,
    lead_id     text,
    whatsapp_id text,
    qtd         jsonb,         -- llm: {in, cache, out} | meta: {cobrada, tipo} | tts: {chars} | stt: {segundos}
    usd         numeric(12, 6) not null default 0,
    ref         text unique    -- meta: wamid (a Meta reenvia o status; conta 1x só)
);

create index if not exists custos_eventos_created_idx on public.custos_eventos (created_at);
create index if not exists custos_eventos_instance_idx on public.custos_eventos (instance_id, created_at);

alter table public.custos_eventos enable row level security;
