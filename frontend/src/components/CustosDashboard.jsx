import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend, CartesianGrid } from 'recharts'
import { supabase } from '@/lib/supabase'
import { RefreshCw, AlertTriangle, Info } from 'lucide-react'

// 💲 Painel de custos (só administrador). Variável = medido evento a evento no servidor (lib/custos.js);
// fixo = o que você digita aqui (fica salvo neste navegador). Tudo em R$ pelo câmbio editável.

const C = {
    amber: '#F59E0B', green: '#10B981', red: '#F43F5E', cyan: '#06B6D4', violet: '#8B5CF6', pink: '#EC4899',
    muted: 'rgba(255,255,255,0.45)', border: 'rgba(255,255,255,0.08)', card: 'rgba(255,255,255,0.03)',
}
const COR_TIPO = { llm: C.amber, meta: C.cyan, tts: C.violet, stt: C.pink }
const NOME_TIPO = { llm: 'IA (texto)', meta: 'Meta (WhatsApp)', tts: 'Voz (áudio enviado)', stt: 'Áudio recebido' }
const FIXOS_PADRAO = [
    { nome: 'Railway (servidor + Redis)', valor: 150 },
    { nome: 'Supabase (banco)', valor: 0 },
    { nome: 'ElevenLabs (plano de voz)', valor: 30 },
    { nome: 'Outros', valor: 0 },
]
const NOME_CATEGORIA = {
    service: 'Resposta dentro de 24h (service)', marketing: 'Template de marketing (disparo)',
    utility: 'Template utilitário (lembrete, aviso)', authentication: 'Template de autenticação',
    referral_conversion: 'Entrada por anúncio (grátis)',
}

function ler(chave, padrao) { try { const v = localStorage.getItem(chave); return v ? JSON.parse(v) : padrao } catch { return padrao } }
function gravar(chave, valor) { try { localStorage.setItem(chave, JSON.stringify(valor)) } catch { /* sem storage: só não lembra */ } }

async function api(caminho) {
    const { data: { session } } = await supabase.auth.getSession()
    const resp = await fetch(caminho, { headers: { Authorization: `Bearer ${session?.access_token}` } })
    const json = await resp.json().catch(() => ({}))
    if (!resp.ok) throw new Error(json.error || `Erro ${resp.status}`)
    return json
}

const brl = (v, casas = 2) => v == null || !isFinite(v) ? '—' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: casas, maximumFractionDigits: casas })
const num = (v) => (v || 0).toLocaleString('pt-BR')
const inputCls = 'bg-black/40 border border-white/10 rounded-lg px-2 py-1.5 text-sm text-white outline-none focus:border-amber-500/50'

function Cartao({ titulo, valor, sub, cor = C.amber }) {
    return (
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 14, padding: 16 }}>
            <p style={{ fontSize: 10, fontWeight: 800, letterSpacing: '0.12em', textTransform: 'uppercase', color: C.muted }}>{titulo}</p>
            <p style={{ fontSize: 26, fontWeight: 900, color: cor, marginTop: 6, lineHeight: 1.1 }}>{valor}</p>
            {sub && <p style={{ fontSize: 11, color: C.muted, marginTop: 6 }}>{sub}</p>}
        </div>
    )
}

function Secao({ titulo, children, direita }) {
    return (
        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 14, padding: 16 }}>
            <div className="flex items-center justify-between mb-3 gap-2 flex-wrap">
                <h3 style={{ fontSize: 12, fontWeight: 900, letterSpacing: '0.1em', textTransform: 'uppercase', color: '#fff' }}>{titulo}</h3>
                {direita}
            </div>
            {children}
        </div>
    )
}

export default function CustosDashboard() {
    const [dias, setDias] = useState(() => ler('custos_dias', 30))
    const [cambio, setCambio] = useState(() => ler('custos_cambio', 5.4))
    const [fixos, setFixos] = useState(() => ler('custos_fixos', FIXOS_PADRAO))
    const [sim, setSim] = useState(() => ler('custos_sim', { clientes: 8, conversasDia: 40, preco: 400 }))
    const [dados, setDados] = useState(null)
    const [erro, setErro] = useState(null)
    const [carregando, setCarregando] = useState(false)

    const carregar = useCallback(async () => {
        setCarregando(true); setErro(null)
        try { setDados(await api(`/api/admin/custos?dias=${dias}`)) } catch (e) { setErro(e.message) } finally { setCarregando(false) }
    }, [dias])
    useEffect(() => { carregar() }, [carregar])
    useEffect(() => { gravar('custos_dias', dias) }, [dias])
    useEffect(() => { gravar('custos_cambio', cambio) }, [cambio])
    useEffect(() => { gravar('custos_fixos', fixos) }, [fixos])
    useEffect(() => { gravar('custos_sim', sim) }, [sim])

    const R = (usd) => usd == null ? null : usd * (Number(cambio) || 0)
    const t = dados?.total
    const fixoMes = fixos.reduce((s, f) => s + (Number(f.valor) || 0), 0)

    // Custo por conversa medido (R$). Sem amostra ainda → usa R$ 0,06 (medição real de 02/12 nos logs).
    const porConversaMedido = t?.porConversa != null && t.conversas >= 5 ? R(t.porConversa) : null
    const porConversaSim = porConversaMedido ?? 0.06
    const simulacao = useMemo(() => {
        const conversasMes = (Number(sim.clientes) || 0) * (Number(sim.conversasDia) || 0) * 30
        const variavel = conversasMes * porConversaSim
        const receita = (Number(sim.clientes) || 0) * (Number(sim.preco) || 0)
        const custo = variavel + fixoMes
        return { conversasMes, variavel, receita, custo, sobra: receita - custo, margem: receita ? (receita - custo) / receita : null }
    }, [sim, porConversaSim, fixoMes])

    const serieDia = useMemo(() => (dados?.porDia || []).map(d => ({
        dia: d.dia.slice(8, 10) + '/' + d.dia.slice(5, 7),
        llm: +(R(d.llm) || 0).toFixed(4), meta: +(R(d.meta) || 0).toFixed(4),
        tts: +(R(d.tts) || 0).toFixed(4), stt: +(R(d.stt) || 0).toFixed(4),
    })), [dados, cambio])

    const metaCat = Object.entries(dados?.metaPorCategoria || {})
    const serviceCobradas = dados?.metaPorCategoria?.service?.cobradas || 0

    return (
        <div className="p-4 md:p-6 space-y-4 max-w-7xl mx-auto">
            {/* Barra de controle */}
            <div className="flex items-center gap-3 flex-wrap">
                <h2 style={{ fontSize: 18, fontWeight: 900, color: '#fff' }}>💲 Custos</h2>
                <select value={dias} onChange={e => setDias(Number(e.target.value))} className={inputCls}>
                    {[7, 30, 90].map(d => <option key={d} value={d}>Últimos {d} dias</option>)}
                </select>
                <label className="flex items-center gap-2 text-xs" style={{ color: C.muted }}>
                    US$ 1 = R$
                    <input type="number" step="0.01" value={cambio} onChange={e => setCambio(e.target.value)} className={inputCls} style={{ width: 72 }} />
                </label>
                <button onClick={carregar} className={inputCls + ' flex items-center gap-1.5'} disabled={carregando}>
                    <RefreshCw className={`h-3.5 w-3.5 ${carregando ? 'animate-spin' : ''}`} /> Atualizar
                </button>
                {dados?.inicioMedicao && <span className="text-xs" style={{ color: C.muted }}>Medindo desde {new Date(dados.inicioMedicao).toLocaleString('pt-BR')}</span>}
            </div>

            {erro && <div className="rounded-xl p-3 text-sm" style={{ background: 'rgba(244,63,94,0.1)', color: C.red, border: `1px solid ${C.red}55` }}>{erro}</div>}
            {dados && !dados.tabelaExiste && (
                <div className="rounded-xl p-3 text-sm flex gap-2" style={{ background: 'rgba(245,158,11,0.08)', color: C.amber, border: `1px solid ${C.amber}55` }}>
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    A tabela de custos ainda não existe no banco. Rode <b>db/custos.sql</b> no Supabase; a medição começa a partir daí.
                </div>
            )}

            {/* Cartões principais */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <Cartao titulo={`Custo variável (${dias} dias)`} valor={brl(R(t?.total))} sub={`IA, Meta, voz e áudio · ${num(t?.chamadasIA)} chamadas de IA`} />
                <Cartao titulo="Por conversa" valor={brl(R(t?.porConversa), 3)} sub={`${num(t?.conversas)} conversas no período`} cor={C.green} />
                <Cartao titulo="Por mensagem do lead" valor={brl(R(t?.porMsgLead), 4)} sub={`${num(t?.msgsLead)} mensagens recebidas · ${num(t?.msgsIA)} enviadas`} cor={C.cyan} />
                <Cartao titulo="Mensagens Meta cobradas" valor={`${num(t?.metaCobradas)} de ${num(t?.metaEnviadas)}`} sub={t?.metaEnviadas ? `${num(t.metaEnviadas - t.metaCobradas)} saíram grátis` : 'Conta a partir do 1º envio medido'} cor={t?.metaCobradas ? C.red : C.green} />
            </div>

            {/* Por tipo */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                {['llm', 'meta', 'tts', 'stt'].map(k => (
                    <div key={k} style={{ background: C.card, border: `1px solid ${C.border}`, borderLeft: `3px solid ${COR_TIPO[k]}`, borderRadius: 12, padding: 12 }}>
                        <p style={{ fontSize: 11, color: C.muted }}>{NOME_TIPO[k]}</p>
                        <p style={{ fontSize: 18, fontWeight: 900, color: '#fff' }}>{brl(R(t?.[k]))}</p>
                        <p style={{ fontSize: 10, color: C.muted }}>{t?.total ? `${Math.round(100 * (t[k] || 0) / t.total)}% do variável` : '—'}</p>
                    </div>
                ))}
            </div>

            {/* Gráfico por dia */}
            <Secao titulo="Custo por dia (R$)">
                {serieDia.length ? (
                    <div style={{ height: 240 }}>
                        <ResponsiveContainer width="100%" height="100%">
                            <BarChart data={serieDia}>
                                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
                                <XAxis dataKey="dia" stroke={C.muted} fontSize={11} />
                                <YAxis stroke={C.muted} fontSize={11} tickFormatter={v => `R$${v}`} />
                                <Tooltip contentStyle={{ background: '#111', border: `1px solid ${C.border}`, borderRadius: 8 }} formatter={(v, n) => [brl(v, 3), NOME_TIPO[n] || n]} />
                                <Legend formatter={n => NOME_TIPO[n] || n} wrapperStyle={{ fontSize: 11 }} />
                                {['llm', 'meta', 'tts', 'stt'].map(k => <Bar key={k} dataKey={k} stackId="a" fill={COR_TIPO[k]} />)}
                            </BarChart>
                        </ResponsiveContainer>
                    </div>
                ) : <p className="text-sm" style={{ color: C.muted }}>Sem dados no período.</p>}
            </Secao>

            {/* Por chip */}
            <Secao titulo="Por chip (cliente)">
                <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                        <thead>
                            <tr style={{ color: C.muted, fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                                <th className="text-left py-2 pr-3">Chip</th><th className="text-right px-2">Conversas</th><th className="text-right px-2">Msgs lead</th>
                                <th className="text-right px-2">IA</th><th className="text-right px-2">Meta</th><th className="text-right px-2">Voz/áudio</th>
                                <th className="text-right px-2">Total</th><th className="text-right pl-2">Por conversa</th>
                            </tr>
                        </thead>
                        <tbody>
                            {(dados?.porChip || []).map(c => (
                                <tr key={c.instance_id} style={{ borderTop: `1px solid ${C.border}`, color: '#ddd' }}>
                                    <td className="py-2 pr-3 font-semibold">{c.nome}</td>
                                    <td className="text-right px-2">{num(c.conversas)}</td>
                                    <td className="text-right px-2">{num(c.msgsLead)}</td>
                                    <td className="text-right px-2">{brl(R(c.llm), 3)}</td>
                                    <td className="text-right px-2" title={`${c.metaCobradas} cobradas de ${c.metaEnviadas}`}>{brl(R(c.meta), 3)}</td>
                                    <td className="text-right px-2">{brl(R(c.tts + c.stt), 3)}</td>
                                    <td className="text-right px-2 font-bold" style={{ color: C.amber }}>{brl(R(c.total), 3)}</td>
                                    <td className="text-right pl-2">{brl(R(c.porConversa), 3)}</td>
                                </tr>
                            ))}
                            {!dados?.porChip?.length && <tr><td colSpan={8} className="py-3" style={{ color: C.muted }}>Sem dados no período.</td></tr>}
                        </tbody>
                    </table>
                </div>
            </Secao>

            <div className="grid lg:grid-cols-2 gap-4">
                {/* Meta */}
                <Secao titulo="WhatsApp oficial (Meta)">
                    <table className="w-full text-sm mb-3">
                        <thead><tr style={{ color: C.muted, fontSize: 10, textTransform: 'uppercase' }}>
                            <th className="text-left py-1">Tipo de mensagem</th><th className="text-right">Enviadas</th><th className="text-right">Cobradas</th><th className="text-right">Custo</th>
                        </tr></thead>
                        <tbody>
                            {metaCat.map(([cat, v]) => (
                                <tr key={cat} style={{ borderTop: `1px solid ${C.border}`, color: '#ddd' }}>
                                    <td className="py-1.5">{NOME_CATEGORIA[cat] || cat}</td>
                                    <td className="text-right">{num(v.enviadas)}</td>
                                    <td className="text-right" style={{ color: v.cobradas ? C.red : C.green }}>{num(v.cobradas)}</td>
                                    <td className="text-right">{brl(R(v.usd), 3)}</td>
                                </tr>
                            ))}
                            {!metaCat.length && <tr><td colSpan={4} className="py-2" style={{ color: C.muted }}>Nenhuma mensagem medida ainda.</td></tr>}
                        </tbody>
                    </table>
                    {serviceCobradas > 0 && (
                        <p className="text-xs mb-2" style={{ color: C.red }}>
                            ⚠️ {num(serviceCobradas)} resposta(s) dentro de 24h foram cobradas: algum número passou das 1.000 grátis do mês.
                            Confira o preço em META_PRECOS (hoje: US$ {dados?.precosMeta?.service ?? 0} cada).
                        </p>
                    )}
                    <div className="text-xs space-y-1.5 rounded-lg p-3" style={{ background: 'rgba(6,182,212,0.06)', color: 'rgba(255,255,255,0.7)' }}>
                        <p className="flex gap-1.5 font-bold" style={{ color: C.cyan }}><Info className="h-3.5 w-3.5 mt-0.5" /> Quando a Meta cobra</p>
                        <p>• <b>Lead escreve primeiro e a IA responde em até 24h:</b> grátis até 1.000 mensagens por número por mês (regra desde 01/10/2026). Acima disso, cobra ~R$ 0,003 cada (valor a confirmar na tabela da Meta). Cada balão conta como uma mensagem.</p>
                        <p>• <b>Lead chegou por anúncio de WhatsApp:</b> tudo grátis por 72h, inclusive template.</p>
                        <p>• <b>Template de marketing (disparo, reativação):</b> sempre cobra, ~R$ 0,35 cada. É o que pesa.</p>
                        <p>• <b>Template utilitário (lembrete fora das 24h):</b> cobra, ~R$ 0,04 cada.</p>
                        <p style={{ color: C.muted }}>O painel usa o "cobrada sim/não" que a própria Meta manda em cada mensagem. Os preços por categoria são editáveis no servidor (META_PRECOS).</p>
                    </div>
                </Secao>

                {/* Fixos + simulador */}
                <Secao titulo="Custos fixos do mês (R$)">
                    <div className="space-y-2 mb-3">
                        {fixos.map((f, i) => (
                            <div key={i} className="flex items-center gap-2">
                                <input value={f.nome} onChange={e => setFixos(fixos.map((x, j) => j === i ? { ...x, nome: e.target.value } : x))} className={inputCls + ' flex-1'} />
                                <input type="number" value={f.valor} onChange={e => setFixos(fixos.map((x, j) => j === i ? { ...x, valor: e.target.value } : x))} className={inputCls} style={{ width: 100 }} />
                            </div>
                        ))}
                        <div className="flex justify-between text-sm pt-1" style={{ color: '#fff' }}>
                            <button onClick={() => setFixos([...fixos, { nome: 'Novo custo', valor: 0 }])} className="text-xs" style={{ color: C.amber }}>+ adicionar</button>
                            <b>{brl(fixoMes)}/mês</b>
                        </div>
                    </div>

                    <h4 style={{ fontSize: 11, fontWeight: 900, textTransform: 'uppercase', letterSpacing: '0.1em', color: '#fff', margin: '16px 0 8px' }}>Simulador</h4>
                    <div className="grid grid-cols-3 gap-2 mb-3 text-xs" style={{ color: C.muted }}>
                        <label>Clientes<input type="number" value={sim.clientes} onChange={e => setSim({ ...sim, clientes: e.target.value })} className={inputCls + ' w-full mt-1'} /></label>
                        <label>Conversas/dia cada<input type="number" value={sim.conversasDia} onChange={e => setSim({ ...sim, conversasDia: e.target.value })} className={inputCls + ' w-full mt-1'} /></label>
                        <label>Preço (R$/mês)<input type="number" value={sim.preco} onChange={e => setSim({ ...sim, preco: e.target.value })} className={inputCls + ' w-full mt-1'} /></label>
                    </div>
                    <div className="text-sm space-y-1" style={{ color: '#ddd' }}>
                        <p className="flex justify-between"><span>Conversas por mês</span><b>{num(simulacao.conversasMes)}</b></p>
                        <p className="flex justify-between"><span>Custo variável ({brl(porConversaSim, 3)} por conversa{porConversaMedido == null ? ', estimado' : ', medido'})</span><b>{brl(simulacao.variavel)}</b></p>
                        <p className="flex justify-between"><span>Custos fixos</span><b>{brl(fixoMes)}</b></p>
                        <p className="flex justify-between"><span>Faturamento</span><b style={{ color: C.green }}>{brl(simulacao.receita)}</b></p>
                        <p className="flex justify-between pt-1" style={{ borderTop: `1px solid ${C.border}` }}>
                            <span>Sobra no mês</span>
                            <b style={{ color: simulacao.sobra >= 0 ? C.green : C.red, fontSize: 16 }}>{brl(simulacao.sobra)} {simulacao.margem != null && `(${Math.round(simulacao.margem * 100)}%)`}</b>
                        </p>
                        <p className="text-xs pt-1" style={{ color: C.muted }}>Sem disparo. Cada template de marketing soma ~R$ 0,35 ao custo.</p>
                    </div>
                </Secao>
            </div>

            {/* Modelos de IA */}
            {dados?.porModelo && Object.keys(dados.porModelo).length > 0 && (
                <Secao titulo="IA por modelo">
                    <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2 text-sm">
                        {Object.entries(dados.porModelo).sort((a, b) => b[1].usd - a[1].usd).map(([m, v]) => (
                            <div key={m} className="rounded-lg p-2" style={{ background: 'rgba(255,255,255,0.02)', border: `1px solid ${C.border}` }}>
                                <p className="text-xs truncate" style={{ color: C.muted }} title={m}>{m}</p>
                                <p style={{ color: '#fff', fontWeight: 800 }}>{brl(R(v.usd), 3)} <span className="text-xs font-normal" style={{ color: C.muted }}>· {num(v.chamadas)} chamadas</span></p>
                            </div>
                        ))}
                    </div>
                    <p className="text-xs mt-2" style={{ color: C.muted }}>Valor estimado pelos tokens × tabela de preço. A fatura de verdade fica em platform.deepseek.com → Usage e no painel da Together.</p>
                </Secao>
            )}
        </div>
    )
}
