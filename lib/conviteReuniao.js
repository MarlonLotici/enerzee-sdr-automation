'use strict';
/**
 * Convite pra reunião SEM insistência e SEM deixar a peteca cair. Função PURA (vale pra todos os chips).
 *
 * Bug 2026-12-03 (Marcos/Carla): a IA convidou pra conversa com o consultor, o lead respondeu com perguntas
 * ("isso é por assinatura?", "qual o tempo de contrato?", "o que muda?") e a IA fechou TODAS as respostas
 * repetindo o convite ("quer marcar a conversa?", "quer ver com ele?") — 4 convites seguidos.
 * Regra:
 *   1) Já convidou e o lead, em vez de topar, PERGUNTOU → responde a pergunta e checa: "era essa sua dúvida
 *      ou quer que eu explique melhor?". Sem repetir o convite (situação 'esclarecer').
 *   2) O lead disse que ficou claro (respondeu a checagem sem nova pergunta) → retoma o convite UMA vez,
 *      com outras palavras (situação 'reconvidar').
 * O prompt recebe um lembrete curto, e o código garante: se a IA ainda repetir o convite numa resposta de
 * esclarecimento, a frase do convite sai e entra a checagem.
 */

const { ehAfirmativo } = require('./agendaDecisao');
const { leadRecusou } = require('./cicloVenda');

const _limpa = (t) => String(t || '').replace(/\[\s*[ÁA]UDIO[\s_-]*TTS\s*\]/gi, '').replace(/\[[^\]]*\]/g, '').trim();

// A IA convidou pra reunião? Verbo de convite + objeto da reunião, na mesma frase.
// ("posso marcar uma conversa rápida", "quer ver com ele?", "faz sentido um papo de 30 minutos com o especialista?")
const RE_CONVITE_IA = /\b(posso|podemos|quer|querem|vamos|bora|topa|que\s+tal|faz\s+sentido|faria\s+sentido|vale\s+a\s+pena|pode\s+ser|gostaria)\b[^?.!]{0,90}\b(marc\w*|agend\w*|reuni[aã]o|call|papo|consultor\w*|especialista\w*|simula[çc][ãa]o|conversa\s+(?:com|de\s+\d+|r[áa]pida|online)|ver\s+com\s+(?:ele|ela))/i;
// A IA checou se a dúvida foi resolvida ("era essa sua dúvida?", "ficou claro?", "quer que eu explique melhor?")
const RE_CHECAGEM = /\b(era\s+essa\s+(?:a\s+)?(?:sua\s+)?d[úu]vida|ficou\s+claro|explique\s+melhor|explicar\s+melhor|detalhe\s+mais|detalhar\s+mais|respondi\s+(?:a\s+sua|sua|o\s+que)|tirei\s+(?:a\s+sua|sua)\s+d[úu]vida)/i;
// O lead está perguntando / pedindo explicação (com ou sem "?")
const RE_PERGUNTA_INICIO = /^\s*(?:e\s+|mas\s+|t[áa]\s*,?\s*mas\s+)?(?:o\s+que|oq|qual|quais|como|quanto|quantos|quantas|quando|onde|por\s*qu[eê]|pq|quem|ser[áa]\s+que|tem\s+como|d[áa]\s+pra|explica)\b/i;
const RE_PEDE_EXPLICACAO = /\b(n[ãa]o\s+entendi|n[ãa]o\s+ficou\s+claro|explica\s+melhor|me\s+explica|como\s+assim)\b/i;
const RE_ADIA = /\b(vou\s+pensar|depois\s+(?:eu\s+)?(?:te\s+)?(?:falo|vejo|chamo|respondo)|mais\s+pra\s+frente)\b/i;

function ehPerguntaDoLead(texto) {
    const t = _limpa(texto);
    return /\?/.test(t) || RE_PERGUNTA_INICIO.test(t) || RE_PEDE_EXPLICACAO.test(t);
}

// Agrupa mensagens seguidas do mesmo papel: [{ role, texto }]
function _turnos(historico = []) {
    const out = [];
    for (const m of historico) {
        if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
        const texto = _limpa(m.content);
        if (!texto) continue;
        const ult = out[out.length - 1];
        if (ult && ult.role === m.role) ult.texto += ` ${texto}`;
        else out.push({ role: m.role, texto });
    }
    return out;
}

/**
 * @returns {'esclarecer'|'reconvidar'|null}
 */
function situacaoConvite(historico = [], lead = {}) {
    if (lead?.status === 'booked' || (Array.isArray(lead?.slots_propostos) && lead.slots_propostos.length)) return null;
    const ts = _turnos(historico);
    const ult = ts[ts.length - 1];
    if (!ult || ult.role !== 'user') return null;
    if (!ts.some(t => t.role === 'assistant' && RE_CONVITE_IA.test(t.texto))) return null; // ainda não convidou
    const texto = ult.texto;
    if (leadRecusou(texto) || RE_ADIA.test(texto)) return null;    // quem trata é objeção/pausa
    const pergunta = ehPerguntaDoLead(texto);
    if (!pergunta && ehAfirmativo(texto)) {
        // "sim" depois do convite = aceite (fluxo da agenda); "sim, era isso" depois da checagem = reconvidar
        const iaAntes = ts[ts.length - 2];
        return iaAntes && RE_CHECAGEM.test(iaAntes.texto) && !RE_CONVITE_IA.test(iaAntes.texto) ? 'reconvidar' : null;
    }
    if (pergunta) return 'esclarecer';
    const iaAntes = ts[ts.length - 2];
    if (iaAntes?.role === 'assistant' && RE_CHECAGEM.test(iaAntes.texto)) return 'reconvidar';
    return null;
}

/** Lembrete curto, colado na última fala do lead (o modelo obedece mais ao que está perto). '' = nada. */
function lembreteConvite(situacao) {
    if (situacao === 'esclarecer') {
        return '[Instrução interna para a sua PRÓXIMA mensagem, não cite isto: você já convidou para a conversa e, em vez de responder ao convite, ele fez uma pergunta. Responda SÓ a pergunta dele, com a verdade, em no máximo 2 frases curtas (use só o que está no seu prompt; se não souber, diga com sinceridade que isso é mostrado na conversa). Feche perguntando, com palavras suas, se era essa a dúvida dele ou se ele quer que você explique melhor. NÃO repita o convite nesta mensagem: nada de "quer marcar", "quer ver com ele", "posso agendar". Mantenha as etiquetas de sempre no fim.]';
    }
    if (situacao === 'reconvidar') {
        return '[Instrução interna para a sua PRÓXIMA mensagem, não cite isto: a dúvida dele foi resolvida. Agora retome o convite UMA vez, curto e leve, ligando ao que ele perguntou (por exemplo: "então o melhor é ver isso com os números do seu caso, numa conversa rápida de 30 minutos, bora?"). Use palavras diferentes das do convite anterior. Sem horário e sem link. Mantenha as etiquetas de sempre no fim.]';
    }
    return '';
}

const CHECAGENS = [
    'Era essa a sua dúvida ou quer que eu explique melhor?',
    'Ficou claro ou quer que eu detalhe mais?',
    'Respondi o que você queria saber?',
];

/** Quantas checagens a IA já fez na conversa (pra variar a frase). */
function contarChecagens(historico = []) {
    return _turnos(historico).filter(t => t.role === 'assistant' && RE_CHECAGEM.test(t.texto)).length;
}

/**
 * Garantia do código na situação 'esclarecer': tira as frases de convite em forma de pergunta e, se a resposta
 * ficar sem pergunta no fim, fecha com a checagem. Preserva [QUEBRA], quebras de linha e as etiquetas finais.
 * @returns {{ texto: string, mudou: boolean }}
 */
function tirarConviteRepetido(resposta, nChecagem = 0) {
    const original = String(resposta || '');
    const mTags = original.match(/(?:\s*\[[A-Za-zÁÉÍÓÚáéíóúÇç_]+(?:\s*:[^\]]*)?\])+\s*$/);
    const corpo = mTags ? original.slice(0, mTags.index) : original;
    const cauda = mTags ? ' ' + mTags[0].trim() : '';
    const sep = /\n/.test(corpo) ? '\n\n' : /\[QUEBRA\]/i.test(corpo) ? ' [QUEBRA] ' : ' ';

    let removidas = 0;
    const segmentos = corpo.split(/\s*\[QUEBRA\]\s*|\n+/i).map(seg => {
        const frases = seg.trim().split(/(?<=[.!?…])\s+/).filter(Boolean);
        const ficam = frases.filter(f => {
            const convite = /\?\s*$/.test(f) && RE_CONVITE_IA.test(_limpa(f));
            if (convite) removidas++;
            return !convite;
        });
        return ficam.join(' ').trim();
    }).filter(s => _limpa(s));

    if (!removidas) return { texto: original, mudou: false };
    const checagem = CHECAGENS[Math.abs(nChecagem) % CHECAGENS.length];
    if (!segmentos.length) segmentos.push(checagem);
    else if (!/\?\s*$/.test(segmentos[segmentos.length - 1])) segmentos[segmentos.length - 1] += ` ${checagem}`;
    return { texto: segmentos.join(sep) + cauda, mudou: true };
}

module.exports = {
    situacaoConvite, lembreteConvite, tirarConviteRepetido, contarChecagens, ehPerguntaDoLead,
    RE_CONVITE_IA, RE_CHECAGEM, CHECAGENS,
};
