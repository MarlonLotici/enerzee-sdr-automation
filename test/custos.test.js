'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { extrairPricing, resumirCustos, segundosDeAudio } = require('../lib/custos');

test('extrairPricing: lê cobrada/categoria do status da Meta e ignora status sem pricing', () => {
    const corpo = { entry: [{ changes: [{ value: { statuses: [
        { id: 'w1', status: 'sent', recipient_id: '5546999', timestamp: '1764680000', pricing: { billable: false, pricing_model: 'PMP', category: 'service', type: 'free_customer_service' } },
        { id: 'w2', status: 'delivered', pricing: { billable: true, category: 'marketing', type: 'regular' } },
        { id: 'w3', status: 'read' },
    ] } }] }] };
    const r = extrairPricing(corpo);
    assert.equal(r.length, 2);
    assert.deepEqual([r[0].cobrada, r[0].categoria, r[0].tipo], [false, 'service', 'free_customer_service']);
    assert.deepEqual([r[1].cobrada, r[1].categoria], [true, 'marketing']);
    assert.deepEqual(extrairPricing({}), []);
});

test('resumirCustos: soma por chip, custo por conversa e por mensagem do lead', () => {
    const instancias = [{ id: 'A', name: 'Chip Kau', agent_name: 'Sofia', user_id: 'u1' }, { id: 'B', name: 'Carla', user_id: 'u2' }];
    const eventos = [
        { tipo: 'llm', item: 'deepseek-v4-pro', instance_id: 'A', usd: 0.004, created_at: '2026-12-01T10:00:00Z' },
        { tipo: 'llm', item: 'openai/gpt-oss-120b', user_id: 'u1', usd: 0.0002, created_at: '2026-12-01T10:00:01Z' }, // sem chip → chip único da conta
        { tipo: 'meta', item: 'service', instance_id: 'A', qtd: { cobrada: false }, created_at: '2026-12-01T10:00:02Z' },
        { tipo: 'meta', item: 'marketing', instance_id: 'B', qtd: { cobrada: true }, created_at: '2026-12-02T10:00:00Z' },
        { tipo: 'tts', item: 'elevenlabs', instance_id: 'A', usd: 0.03, created_at: '2026-12-02T11:00:00Z' },
    ];
    const mensagens = [
        { instance_id: 'A', whatsapp_id: 'x', role: 'user', created_at: '2026-12-01T09:59:00Z' },
        { instance_id: 'A', whatsapp_id: 'x', role: 'user', created_at: '2026-12-01T10:05:00Z' },
        { instance_id: 'A', whatsapp_id: 'y', role: 'user', created_at: '2026-12-02T10:05:00Z' },
        { instance_id: 'A', whatsapp_id: 'x', role: 'assistant', created_at: '2026-12-01T10:00:05Z' },
    ];
    const r = resumirCustos({ eventos, mensagens, instancias, precosMeta: { marketing: 0.06 } });
    const a = r.porChip.find(c => c.instance_id === 'A');
    assert.equal(a.nome, 'Chip Kau (Sofia)');
    assert.ok(Math.abs(a.total - 0.0342) < 1e-9);
    assert.equal(a.conversas, 2);
    assert.equal(a.msgsLead, 3);
    assert.ok(Math.abs(a.porConversa - 0.0171) < 1e-9);
    assert.equal(a.metaEnviadas, 1);
    assert.equal(a.metaCobradas, 0);
    const b = r.porChip.find(c => c.instance_id === 'B');
    assert.equal(b.meta, 0.06); // mensagem cobrada × preço da categoria
    assert.deepEqual(r.metaPorCategoria.service, { enviadas: 1, cobradas: 0, usd: 0 });
    assert.equal(r.porDia.length, 2);
    assert.equal(r.porDia[0].msgsLead, 2);
    assert.equal(r.porModelo['deepseek-v4-pro'].chamadas, 1);
});

test('resumirCustos: sem nada não quebra', () => {
    const r = resumirCustos({});
    assert.equal(r.total.total, 0);
    assert.equal(r.total.porConversa, null);
    assert.deepEqual(r.porChip, []);
});

test('segundosDeAudio: estima pelo tamanho (~16 kbps)', () => {
    assert.equal(segundosDeAudio(40000), 20);
    assert.equal(segundosDeAudio(0), 1);
});
