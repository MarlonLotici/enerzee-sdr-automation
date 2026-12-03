'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { momentoDeAudio, juntarParaAudio } = require('../lib/momentoAudio');

test('explicação da solução vira momento de áudio (caso Marcos)', () => {
    const resposta = 'Ah, Florianópolis, uma cidade linda! Com uma conta nesse valor, a energia por assinatura pode ser uma ótima opção pra você. Na sua região, o desconto fica em torno de 10%, sem precisar de obra. Faz sentido pra você?';
    assert.equal(momentoDeAudio({ resposta, textoLead: 'florianópolis, vem em torno de 1000 reais' }), true);
});

test('lead quer saber mais + resposta com corpo → áudio', () => {
    assert.equal(momentoDeAudio({ resposta: 'Legal! Pra te passar uma estimativa, preciso saber a sua cidade e quanto vem a conta de luz por mês?', textoLead: 'preciso de orçamento para minha casa' }), true);
});

test('resposta curta, pergunta solta ou link: texto', () => {
    assert.equal(momentoDeAudio({ resposta: 'Qual a sua cidade?', textoLead: 'quero saber mais' }), false);
    assert.equal(momentoDeAudio({ resposta: 'Perfeito, anotado. E quanto vem a sua conta de luz por mês, mais ou menos?', textoLead: 'moro em Curitiba' }), false);
    assert.equal(momentoDeAudio({ resposta: 'O desconto fica em torno de 15% e sem obra nenhuma, então dá pra ver tudo aqui no link que te mando: https://x.com/abc', textoLead: 'oi' }), false);
});

test('junta os balões num áudio só quando cabe', () => {
    assert.deepEqual(juntarParaAudio(['Explicação.', 'Faz sentido pra você?']), ['Explicação. Faz sentido pra você?']);
    const longo = ['a'.repeat(300), 'b'.repeat(200)];
    assert.deepEqual(juntarParaAudio(longo), longo);
    assert.deepEqual(juntarParaAudio(['só um']), ['só um']);
});
