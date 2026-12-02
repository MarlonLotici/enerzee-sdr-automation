'use strict';
/**
 * lib/custos.js — Medição de TUDO que custa dinheiro por conversa (painel "💲 Custos").
 *
 * Grava eventos em `custos_eventos` (db/custos.sql), em lote e sem travar o fluxo:
 *   - llm  : cada chamada de IA (modelo, tokens, US$ estimado pela tabela de lib/llm.js)
 *   - meta : cada mensagem que SAIU por um número oficial, com o `pricing` que a Meta manda no webhook
 *            de status (billable + category). É o que diz se a Meta cobrou ou não — sem adivinhar.
 *   - tts  : áudio gerado (caracteres)          - stt : áudio do lead transcrito (segundos estimados)
 *
 * Por que gravar no banco: o log do Railway some a cada deploy (perdemos a medição de 23/11 a 01/12 assim).
 * Falha-ABERTO: sem tabela, sem rede ou com erro → só desliga a gravação; o atendimento nunca para.
 * `resumirCustos` é PURO (testável): junta eventos + mensagens + chips no formato do painel.
 */

const LOTE_MS = 5000;
const LOTE_MAX = 200;

let _supabase = null;
let _fila = [];
let _timer = null;
let _desligado = process.env.CUSTOS_GRAVAR === 'false';

function configurarCustos(supabase) { _supabase = supabase; }

/** Enfileira um evento. Nunca lança. ev = { tipo, item, user_id, instance_id, lead_id, whatsapp_id, qtd, usd, ref } */
function registrarCusto(ev) {
    if (_desligado || !ev?.tipo) return;
    _fila.push({
        tipo: ev.tipo, item: ev.item || null,
        user_id: ev.user_id || null, instance_id: ev.instance_id || null,
        lead_id: ev.lead_id ? String(ev.lead_id) : null, whatsapp_id: ev.whatsapp_id || null,
        qtd: ev.qtd || null, usd: Number(ev.usd) || 0, ref: ev.ref || null,
        created_at: ev.created_at || new Date().toISOString(),
    });
    if (_fila.length >= LOTE_MAX) { _descarregar(); return; }
    if (!_timer) { _timer = setTimeout(_descarregar, LOTE_MS); _timer.unref?.(); }
}

async function _descarregar() {
    clearTimeout(_timer); _timer = null;
    if (!_supabase || !_fila.length) { _fila = []; return; }
    const lote = _fila; _fila = [];
    // Meta manda o mesmo status mais de uma vez: `ref` (wamid) único + ignoreDuplicates = conta 1x só.
    const comRef = lote.filter(e => e.ref), semRef = lote.filter(e => !e.ref);
    try {
        if (semRef.length) {
            const { error } = await _supabase.from('custos_eventos').insert(semRef);
            if (error) throw error;
        }
        if (comRef.length) {
            const unicos = [...new Map(comRef.map(e => [e.ref, e])).values()];
            const { error } = await _supabase.from('custos_eventos').upsert(unicos, { onConflict: 'ref', ignoreDuplicates: true });
            if (error) throw error;
        }
    } catch (e) {
        if (/custos_eventos/.test(e.message || '') && /(not find|does not exist)/i.test(e.message || '')) {
            _desligado = true;
            console.warn('⚠️ [CUSTOS] Tabela custos_eventos não existe (rode db/custos.sql). Medição de custos desligada.');
        } else {
            console.warn(`⚠️ [CUSTOS] Não gravou ${lote.length} evento(s): ${e.message}`);
        }
    }
}

/** Do corpo do webhook da Meta: mensagens que saíram + o pricing de cada uma (só statuses que trazem pricing). */
function extrairPricing(webhookBody) {
    const out = [];
    for (const entry of webhookBody?.entry || []) {
        for (const ch of entry?.changes || []) {
            for (const s of ch?.value?.statuses || []) {
                if (!s?.id || !s.pricing) continue;
                out.push({
                    wamid: s.id,
                    whatsapp_id: s.recipient_id || null,
                    cobrada: s.pricing.billable === true,
                    categoria: String(s.pricing.category || 'desconhecida').toLowerCase(),
                    tipo: s.pricing.type || null,
                    em: s.timestamp ? new Date(Number(s.timestamp) * 1000).toISOString() : new Date().toISOString(),
                });
            }
        }
    }
    return out;
}

// ── Resumo pro painel (PURO) ─────────────────────────────────────────────────
// Preço por mensagem COBRADA da Meta, em US$, por categoria. A Meta não publica o valor em texto e muda a
// tabela a cada trimestre: estes são o ponto de partida; sobrescreva com META_PRECOS='{"service":0.0006,...}'.
// service: desde 01/10/2026 a Meta cobra a resposta dentro das 24h acima de 1.000/número/mês. 0.0006 (~R$ 0,003)
// é o valor que lemos em 02/12 mas NÃO confirmamos na tabela oficial (seletor em whatsappbusiness.com → Brasil).
const PRECOS_META_PADRAO = { marketing: 0.0625, utility: 0.0068, authentication: 0.0068, service: 0.0006 };
const PRECO_TTS_USD_1K = Number(process.env.CUSTO_TTS_USD_POR_1K_CHARS) || 0.30;  // ElevenLabs, excedente
const PRECO_STT_USD_HORA = Number(process.env.CUSTO_STT_USD_POR_HORA) || 0.111;  // Groq whisper-large-v3

function _dia(iso) { return String(iso || '').slice(0, 10); }

/**
 * @param {object} p
 * @param {Array} p.eventos     linhas de custos_eventos
 * @param {Array} p.mensagens   [{ instance_id, whatsapp_id, role, created_at }]
 * @param {Array} p.instancias  [{ id, name, agent_name, user_id }]
 * @param {object} [p.precosMeta] US$ por mensagem cobrada, por categoria
 */
function resumirCustos({ eventos = [], mensagens = [], instancias = [], precosMeta = {} } = {}) {
    const precos = { ...PRECOS_META_PADRAO, ...precosMeta };
    const nomeChip = Object.fromEntries(instancias.map(i => [i.id, i.agent_name ? `${i.name} (${i.agent_name})` : i.name]));
    const chipDoUser = {};
    for (const i of instancias) (chipDoUser[i.user_id] ||= []).push(i.id);

    const vazio = () => ({ llm: 0, meta: 0, tts: 0, stt: 0, total: 0, chamadasIA: 0, metaEnviadas: 0, metaCobradas: 0, msgsLead: 0, msgsIA: 0, conversas: new Set() });
    const porChip = {}, porDia = {}, metaPorCategoria = {}, porModelo = {};
    const total = vazio();
    const chip = (id) => (porChip[id || 'sem_chip'] ||= vazio());
    const dia = (d) => (porDia[d] ||= { dia: d, llm: 0, meta: 0, tts: 0, stt: 0, msgsLead: 0 });

    for (const e of eventos) {
        // chamada de IA sem chip (ex.: briefing) → cai no chip da conta, se a conta tiver um só
        const inst = e.instance_id || (chipDoUser[e.user_id]?.length === 1 ? chipDoUser[e.user_id][0] : null);
        let usd = Number(e.usd) || 0;
        if (e.tipo === 'meta') {
            const q = e.qtd || {};
            usd = q.cobrada ? (Number(precos[e.item]) || 0) : 0;
            const pc = (metaPorCategoria[e.item || 'desconhecida'] ||= { enviadas: 0, cobradas: 0, usd: 0 });
            pc.enviadas++; if (q.cobrada) pc.cobradas++; pc.usd += usd;
        }
        if (e.tipo === 'llm') {
            const pm = (porModelo[e.item || '?'] ||= { chamadas: 0, usd: 0 });
            pm.chamadas++; pm.usd += usd;
        }
        if (!['llm', 'meta', 'tts', 'stt'].includes(e.tipo)) continue;
        for (const alvo of [total, chip(inst)]) {
            alvo[e.tipo] += usd; alvo.total += usd;
            if (e.tipo === 'llm') alvo.chamadasIA++;
            if (e.tipo === 'meta') { alvo.metaEnviadas++; if (e.qtd?.cobrada) alvo.metaCobradas++; }
        }
        dia(_dia(e.created_at))[e.tipo] += usd;
    }

    for (const m of mensagens) {
        const alvoChip = chip(m.instance_id);
        if (m.role === 'user') {
            for (const alvo of [total, alvoChip]) { alvo.msgsLead++; alvo.conversas.add(`${m.instance_id}|${m.whatsapp_id}`); }
            dia(_dia(m.created_at)).msgsLead++;
        } else if (m.role === 'assistant') {
            total.msgsIA++; alvoChip.msgsIA++;
        }
    }

    const fechar = (x) => {
        const conversas = x.conversas.size;
        return {
            ...x, conversas,
            porConversa: conversas ? x.total / conversas : null,
            porMsgLead: x.msgsLead ? x.total / x.msgsLead : null,
        };
    };
    return {
        total: fechar(total),
        porChip: Object.entries(porChip)
            .map(([id, v]) => ({ instance_id: id, nome: nomeChip[id] || (id === 'sem_chip' ? 'Sem chip (interno)' : id.slice(0, 8)), ...fechar(v) }))
            .filter(c => c.total > 0 || c.msgsLead > 0)
            .sort((a, b) => b.total - a.total),
        porDia: Object.values(porDia).sort((a, b) => a.dia.localeCompare(b.dia)),
        metaPorCategoria, porModelo, precosMeta: precos,
    };
}

/** Segundos aproximados de um áudio OGG/Opus do WhatsApp pelo tamanho (~16 kbps). */
function segundosDeAudio(bytes) { return Math.max(1, Math.round((Number(bytes) || 0) * 8 / 16000)); }

module.exports = {
    configurarCustos, registrarCusto, extrairPricing, resumirCustos, segundosDeAudio,
    PRECOS_META_PADRAO, PRECO_TTS_USD_1K, PRECO_STT_USD_HORA,
    _descarregar, // testes
};
