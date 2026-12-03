'use strict';
/**
 * Momento de áudio: quando vale mandar a resposta como voz (aumenta engajamento). Função PURA.
 *
 * Bug 2026-12-03 (Marcos/Carla): o lead pediu orçamento e a Carla explicou a solução (desconto na região, sem obra)
 * em TEXTO. A regra antiga dependia da etiqueta [ESTAGIO:2-3] que o modelo de conversa (DeepSeek V4 Pro) às vezes
 * não escreve — sem a etiqueta o estágio ficou em 0 e o "momento emocional" nunca disparou.
 * Aqui o momento vem do CONTEÚDO: a resposta explica valor (desconto, economia, como resolve) ou o lead
 * mostrou que quer saber mais (orçamento, como funciona) e a resposta tem corpo pra virar áudio.
 */

const _limpa = (t) => String(t || '').replace(/^\(Áudio\)\s*/i, '').replace(/\[\s*[ÁA]UDIO[\s_-]*TTS\s*\]/gi, '').replace(/\[[^\]]*\]/g, '').trim();

const RE_EXPLICA_VALOR = /\b(desconto|economi\w+|pagar\s+menos|sem\s+(?:obra|instala\w+|investimento)|na\s+pr[áa]tica|funciona\s+assim|resolv\w+|o\s+que\s+a\s+gente\s+faz|atende\s+(?:cada|todo)|24\s+horas)\b/i;
const RE_QUER_SABER = /\b(quero\s+saber|saber\s+mais|como\s+funciona|me\s+explica|explica|or[çc]amento|tenho\s+interesse|me\s+interess\w*|quanto\s+(?:custa|economiz\w*|fica|sai|d[áa]))\b/i;

function momentoDeAudio({ resposta = '', textoLead = '' } = {}) {
    const r = _limpa(resposta);
    if (/https?:\/\//.test(r)) return false;           // link não vai em áudio
    if (r.length >= 140 && RE_EXPLICA_VALOR.test(r)) return true;
    return r.length >= 80 && RE_QUER_SABER.test(_limpa(textoLead));
}

// Até este tamanho a resposta inteira vira UM áudio (explicação + pergunta), em vez de só o último balão
// ("Faz sentido pra você?" virava um áudio de 2 segundos e a explicação ia em texto).
const AUDIO_INTEIRO_MAX_CHARS = 450;
function juntarParaAudio(baloes = []) {
    if (baloes.length < 2) return baloes;
    const junto = baloes.map(b => String(b).trim()).filter(Boolean).join(' ');
    return junto.length <= AUDIO_INTEIRO_MAX_CHARS ? [junto] : baloes;
}

module.exports = { momentoDeAudio, juntarParaAudio, AUDIO_INTEIRO_MAX_CHARS };
