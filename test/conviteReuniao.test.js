'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../lib/conviteReuniao');

const ia = (content) => ({ role: 'assistant', content });
const lead = (content) => ({ role: 'user', content });

// Conversa real (2026-12-03, Marcos/Carla) até o convite
const ateConvite = [
    lead('preciso de orçamento para minha casa'),
    ia('[AUDIO_TTS] Legal! Em qual cidade você mora e quanto tem vindo a conta de luz por mês?'),
    lead('florianópolis, vem em torno de 1000 reais'),
    ia('Na sua região, o desconto fica em torno de 10%, sem obra nem investimento.'),
    ia('Faz sentido pra você?'),
    lead('sim, faz'),
    ia('Que bom que faz sentido! Posso marcar uma conversa rápida, de 30 minutos, online com um consultor da Enerzee pra fazer a simulação certinha com a sua conta?'),
    ia('É bom ter uma conta de luz recente em mãos.'),
];

test('convidou e o lead PERGUNTOU em vez de topar → esclarecer', () => {
    const h = [...ateConvite, lead('isso é energia por assinatura?'), lead('e instalação mesmo, fazem?')];
    assert.equal(c.situacaoConvite(h, {}), 'esclarecer');
});

test('pergunta sem "?" também conta ("o que muda", "não entendi")', () => {
    assert.equal(c.situacaoConvite([...ateConvite, lead('o que muda')], {}), 'esclarecer');
    assert.equal(c.situacaoConvite([...ateConvite, lead('não entendi')], {}), 'esclarecer');
});

test('validação da solução ("faz sentido pra você?") NÃO é convite', () => {
    const h = ateConvite.slice(0, 5).concat(lead('como assim?'));
    assert.equal(c.situacaoConvite(h, {}), null);
});

test('"sim" logo depois do convite = aceite (fluxo da agenda), não mexe', () => {
    assert.equal(c.situacaoConvite([...ateConvite, lead('sim, pode ser')], {}), null);
});

test('depois da checagem, "entendi, era isso" → reconvidar', () => {
    const h = [...ateConvite, lead('tem fidelidade?'),
        ia('Tem opções com e sem fidelidade, com fidelidade o desconto costuma ser maior. Era essa a sua dúvida ou quer que eu explique melhor?'),
        lead('entendi, era isso')];
    assert.equal(c.situacaoConvite(h, {}), 'reconvidar');
    assert.equal(c.situacaoConvite([...h.slice(0, -1), lead('sim')], {}), 'reconvidar');
});

test('depois da checagem, nova pergunta → esclarecer de novo', () => {
    const h = [...ateConvite, lead('tem fidelidade?'), ia('Tem com e sem. Ficou claro ou quer que eu detalhe mais?'), lead('qual o prazo?')];
    assert.equal(c.situacaoConvite(h, {}), 'esclarecer');
});

test('recusa, "vou pensar", agendado ou com horários propostos: não mexe', () => {
    assert.equal(c.situacaoConvite([...ateConvite, lead('não tenho interesse')], {}), null);
    assert.equal(c.situacaoConvite([...ateConvite, lead('vou pensar')], {}), null);
    assert.equal(c.situacaoConvite([...ateConvite, lead('é online?')], { status: 'booked' }), null);
    assert.equal(c.situacaoConvite([...ateConvite, lead('é online?')], { slots_propostos: [{}] }), null);
});

test('sem convite ainda: não mexe', () => {
    assert.equal(c.situacaoConvite([lead('oi'), ia('Oi! Como posso ajudar?'), lead('como funciona?')], {}), null);
});

test('tira o convite repetido e fecha com a checagem (casos reais)', () => {
    const r1 = c.tirarConviteRepetido('Boa pergunta! Existem opções com e sem fidelidade.\n\nQuer ver com ele? [ESTAGIO:4] [CLIMA:NEUTRO]', 0);
    assert.equal(r1.mudou, true);
    assert.equal(r1.texto, 'Boa pergunta! Existem opções com e sem fidelidade. Era essa a sua dúvida ou quer que eu explique melhor? [ESTAGIO:4] [CLIMA:NEUTRO]');

    const r2 = c.tirarConviteRepetido('Na prática, a fidelidade costuma ser de 12 meses.\n\nÉ por isso que vale ver simulado com números reais. Quer marcar a conversa com ele?', 1);
    assert.equal(r2.texto, 'Na prática, a fidelidade costuma ser de 12 meses.\n\nÉ por isso que vale ver simulado com números reais. Ficou claro ou quer que eu detalhe mais?');
});

test('resposta sem convite fica intacta', () => {
    const t = 'Tem opções com e sem fidelidade. Ficou claro? [ESTAGIO:4]';
    assert.deepEqual(c.tirarConviteRepetido(t), { texto: t, mudou: false });
});

test('lembretes: só nas duas situações', () => {
    assert.match(c.lembreteConvite('esclarecer'), /NÃO repita o convite/);
    assert.match(c.lembreteConvite('reconvidar'), /retome o convite UMA vez/);
    assert.equal(c.lembreteConvite(null), '');
});
