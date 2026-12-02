require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const compression = require('compression');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const EventEmitter = require('events');
const sdrEvents = new EventEmitter(); // 🔔 Nosso Alarme de RAM

// ⚙️ IMPORTAÇÕES DA ESTEIRA DE DADOS MESTRE
const { iniciarVarredura } = require('./1_scraper');
const { processarLimpeza } = require('./2_clean');
const { enriquecerLeadIndividual } = require('./3_enrich');
const db = require('./database');
const emailService = require('./emailService'); // usado no preview de email (gerarCopyOutbound)
const { solicitarRecuperacao } = require('./lib/recuperarSenha');
const { alertaCalendly, enviarAlerta, alertaThrottled } = require('./notifier');
const budgetGuard = require('./budgetGuard'); // teto de custo / uso do dia por tenant (Redis)
// 👁️ Observabilidade: buffer de erros recentes (pra enxergar a prod sem depender do cliente avisar).
const obs = require('./lib/observabilidade');
const custos = require('./lib/custos');
const OWNER_USER_ID = process.env.OWNER_USER_ID || 'f437f090-5fa0-4a94-b4aa-8c22998c9cf6'; // Antix (vê erros no /api/health)

// 📞 MOTOR DE LIGAÇÕES DE VOZ (Twilio Media Streams + Deepgram + ElevenLabs)
// CARREGAMENTO DEFENSIVO: a pasta voice/ e o SQL de voz (add_voice_calling.sql) ainda não
// foram deployados/rodados de propósito (feature em standby, sem contas Twilio/Deepgram/
// ElevenLabs configuradas ainda). Sem o try/catch, o require síncrono derruba o processo
// inteiro no boot (foi exatamente isso que causou o crash em produção). Quando a voz for
// ativada de fato, isso volta a carregar normalmente sem precisar mudar nada aqui.
let voiceEngine = null, initMediaStreamServer = null, initCallScheduler = null;
try {
    voiceEngine = require('./voice/voiceEngine');
    ({ initMediaStreamServer } = require('./voice/mediaStreamServer'));
    ({ initCallScheduler } = require('./voice/callScheduler'));
} catch (err) {
    console.warn('⚠️ [VOZ] Módulo de voz não encontrado/carregado — canal de voz desativado nesta build:', err.message);
}

// NOTA: o worker BullMQ 'FilaMensagensIA' foi REMOVIDO daqui — era código morto (nunca recebia
// job; nada dava .add() nele) e chamava processarMensagemIA, que nem é exportado por 4_sdr.js,
// então teria crashado se recebesse. O worker de IA que realmente processa inbound é o `workerIA`
// (fila 'FilaIA') dentro de 4_sdr.js.

// 🚀 O NOVO MOTOR V12 (BAILEYS MULTI-TENANCY)
let sdr = null;

const app = express();
// Railway/Proxy: confia no 1º proxy pra o express-rate-limit ler o IP real do X-Forwarded-For
// (sem isso, erro recorrente ERR_ERL_UNEXPECTED_X_FORWARDED_FOR e rate-limit identificando errado).
app.set('trust proxy', 1);
const server = http.createServer(app);

// ── CORS por allowlist (FAIL-SAFE) ──────────────────────────────────────────
// O frontend é servido same-origin pelo próprio Express. A restrição só é ATIVADA
// quando ALLOWED_ORIGINS (CSV) é explicitamente configurado no env — assim, deployar
// sem configurar NÃO quebra o painel/Socket.io (mantém o comportamento permissivo
// atual). Setar ALLOWED_ORIGINS no Railway liga o modo estrito. helmet sempre aplica.
const _envOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const _corsRestrito = _envOrigins.length > 0;
const ALLOWED_ORIGINS = [...new Set([
    process.env.PUBLIC_BASE_URL, process.env.APP_URL,
    'http://localhost:5173', 'http://localhost:3001',
    // site institucional (widget de chat) — inclui http:// e www porque navegador in-app
    // (Instagram/Facebook) às vezes carrega a página sem o 's' ou com www, e o preflight
    // do widget vinha sendo bloqueado em silêncio (chat "não respondia" no celular).
    'https://antix-ia.com', 'https://www.antix-ia.com',
    'http://antix-ia.com', 'http://www.antix-ia.com',
    ..._envOrigins,
].filter(Boolean))];
// Qualquer subdomínio/variante de antix-ia.com é confiável (o widget é público e rate-limited).
function _ehOrigemAntix(origin) {
    try { return /(^|\.)antix-ia\.com$/i.test(new URL(origin).hostname); } catch { return false; }
}
function corsOriginCheck(origin, callback) {
    if (!origin) return callback(null, true);            // same-origin server, curl, health check
    if (!_corsRestrito) return callback(null, true);     // sem ALLOWED_ORIGINS → permissivo (não quebra)
    if (ALLOWED_ORIGINS.includes(origin) || _ehOrigemAntix(origin)) return callback(null, true);
    // Loga a origin EXATA recusada — pra enxergar o que o navegador in-app manda e ajustar.
    console.warn(`🚫 [CORS] Origin recusada: "${origin}"`);
    return callback(new Error('Origin não permitida pelo CORS'));
}
if (_corsRestrito) console.log(`🔒 [CORS] Modo estrito — origens: ${ALLOWED_ORIGINS.join(', ')}`);

const io = new Server(server, {
    cors: { origin: _corsRestrito ? ALLOWED_ORIGINS : true, methods: ["GET", "POST"] }
});

const PORT = process.env.PORT || 3001;

// helmet: headers de segurança (HSTS, X-Frame-Options, noSniff, etc.).
// CSP desligado por ora — o CSP default pode bloquear o bundle do Vite; endurecer depois.
app.use(helmet({ contentSecurityPolicy: false }));
// gzip em tudo que sai (bundle do front ~840KB → ~1/3; JSON das APIs também). Socket.io não passa por aqui.
app.use(compression());
app.use(cors({ origin: corsOriginCheck }));
// JSON global (limite padrão 100kb). A importação de base manda milhares de linhas → tem parser
// próprio com limite maior na rota, e por isso fica fora do global (senão o global já devolve 413).
const _jsonPadrao = express.json();
app.use((req, res, next) => (req.path === '/api/bases/import' ? next() : _jsonPadrao(req, res, next)));
// Camada de Segurança: Verifica o Token do Supabase
const autenticarMiddleware = async (req, res, next) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Acesso negado.' });

    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Sessão inválida.' });

    req.user = user;
    next();
};

// ── Checagens de propriedade (anti-IDOR) ────────────────────────────────────
// O backend usa a service_role key, que IGNORA o RLS do Supabase. Então a
// separação entre tenants depende destas checagens explícitas — sem elas, um
// usuário logado consegue mexer em recursos de outro tenant (IDOR).
// Mesmo padrão já usado em /api/send-message e /api/call-lead.
async function ehDonoDaInstancia(instanceId, userId) {
    if (!instanceId || !userId) return false;
    const inst = await db.getInstanceRules(instanceId);
    return !!inst && inst.user_id === userId;
}
async function ehDonoDoLead(leadId, userId) {
    if (!leadId || !userId) return false;
    const { data } = await supabase.from('leads').select('user_id').eq('id', leadId).maybeSingle();
    return !!data && data.user_id === userId;
}

// ── Verificação de webhook por secret na URL (anti-forja) ───────────────────
// Webhooks são PÚBLICOS (o provedor não se autentica com JWT). Sem verificação,
// qualquer um pode forjar um POST (ex.: fingir um bounce do Resend p/ suprimir
// email de terceiros, ou um agendamento falso no Calendly).
// Estratégia FAIL-SAFE de migração: se o secret NÃO está configurado no env,
// aceita (comportamento atual, não quebra o que já funciona) e loga um aviso.
// Assim que você setar o secret no Railway + colar o token na URL do webhook no
// painel do provedor, a proteção passa a valer. Comparação constant-time.
const _crypto = require('crypto');
function verificarWebhookSecret(req, envVarName) {
    const secret = process.env[envVarName];
    if (!secret) {
        console.warn(`⚠️ [WEBHOOK] ${envVarName} não configurado — aceitando sem verificação. Configure para ativar a proteção.`);
        return true;
    }
    const fornecido = String(req.get('x-webhook-secret') || req.query.token || '');
    const a = Buffer.from(fornecido);
    const b = Buffer.from(String(secret));
    if (a.length !== b.length) return false;
    return _crypto.timingSafeEqual(a, b);
}

// ── Rate limiters direcionados (não globais, pra não atrapalhar o painel) ────
// Estrito: mata brute-force do ADMIN_SECRET na criação de conta.
const adminLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, max: 5,
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Muitas tentativas. Tente novamente mais tarde.' },
});
// Moderado: anti-spam/abuso nas rotas públicas (webhooks, descadastro).
const webhookLimiter = rateLimit({
    windowMs: 60 * 1000, max: 60,
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Rate limit excedido.' },
});
// Chat público do site: endpoint que gasta LLM → limite por IP pra conter abuso/custo.
const webChatLimiter = rateLimit({
    windowMs: 60 * 1000, max: 15,
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Muitas mensagens em pouco tempo. Aguarde um instante.' },
});

// Recuperação de senha: poucas tentativas por IP (evita usar o servidor pra spammar e-mail de terceiros).
const recuperarSenhaLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, max: 5,
    standardHeaders: true, legacyHeaders: false,
    message: { ok: true }, // mesma resposta de sucesso: nunca revela o limite nem a existência da conta
});

// Cache: arquivos de /assets têm hash no nome (mudam a cada build) → o navegador guarda por 1 ano.
// index.html nunca é guardado, senão o cliente ficaria preso numa versão velha depois do deploy.
app.use(express.static(path.join(__dirname, 'frontend', 'dist'), {
    setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
        }
    },
}));



// Estado do scraper isolado por usuário — cada cliente tem o seu próprio
const scraperState = new Map(); // userId → { running, shouldStop, logs }

function getScraperState(userId) {
    if (!scraperState.has(userId)) {
        scraperState.set(userId, { running: false, shouldStop: false, logs: [] });
    }
    return scraperState.get(userId);
}

// emitLog é criado por sessão — nunca vaza logs entre usuários
function criarEmitLog(socket, userId) {
    return (message) => {
        const state = getScraperState(userId);
        state.logs.push(message);
        if (state.logs.length > 50) state.logs.shift();
        socket.emit('notification', message);
    };
}
// 🔥 LIGA A IGNIÇÃO DO MOTOR MULTI-CHIP (Modo Assíncrono Anti-Crash)
import('./4_sdr.js').then((moduloSdr) => {
    // O Node 22 entende isso perfeitamente, independentemente das bibliotecas
    sdr = moduloSdr.default || moduloSdr;
    sdr.initMultiTenancy(io, sdrEvents);
    console.log("✅ Motor SDR V12 carregado via Import Dinâmico sem curtos-circuitos!");
}).catch(err => {
    console.error("🔥 Crash evitado! Erro ao carregar o Módulo SDR:", err);
});

// 📞 LIGA O MOTOR DE VOZ: WebSocket do Media Streams no mesmo http.Server,
// engine com acesso ao io (eventos real-time) e ao sdr (link pós-ligação via WhatsApp)
// Só inicializa se o módulo carregou (ver require defensivo acima).
if (voiceEngine) {
    voiceEngine.initVoiceEngine({ io, getSdr: () => sdr });
    initMediaStreamServer(server, voiceEngine.obterContexto);
    initCallScheduler();
}

// =======================================================
// 2. SOCKET.IO (COMUNICAÇÃO REAL-TIME)
// =======================================================
io.use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    if (!token) return next(new Error("Não autenticado"));
    
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return next(new Error("Sessão expirada"));
    
    socket.user = user;
    next();
});

io.on('connection', (socket) => {
    const userId = socket.user.id;
    socket.join(`user:${userId}`); // garante que eventos do SDR cheguem só ao dono
    console.log(`🔐 Acesso autorizado para: ${socket.user.email}`);

    // emitLog isolado por socket — nunca vaza entre usuários
    const emitLog = criarEmitLog(socket, userId);

    const atualizarListaInstancias = async () => {
        const list = await db.getActiveInstances();
        const userList = list.filter(i => i.user_id === socket.user.id);
        socket.emit('instances_list', userList);
    };

    socket.on('get_instances', async () => {
        await atualizarListaInstancias();
    });

    socket.on('create_instance', async (data) => {
        const resultado = await sdr.criarNovaInstancia(data.name, data.phone, socket.user.id);
        if (!resultado) {
            socket.emit('notification', '❌ Falha ao criar chip. Verifique os logs do Railway.');
        }
        await atualizarListaInstancias();
    });

    socket.on('remove_instance', async (instanceId) => {
        const inst = await db.getInstanceRules(instanceId);
        if (!inst || inst.user_id !== userId) return console.warn(`⛔ [SEGURANÇA] ${socket.user.email} tentou remover chip de outro usuário.`);
        sdr.encerrarInstancia(instanceId);
        await db.removeInstance(instanceId);
        await atualizarListaInstancias();
        console.log(`🗑️ Chip ${instanceId} removido e sessão encerrada.`);
    });

    socket.on('reconnect_instance', async (instanceId) => {
        const inst = await db.getInstanceRules(instanceId);
        if (!inst || inst.user_id !== userId) return console.warn(`⛔ [SEGURANÇA] ${socket.user.email} tentou reconectar chip de outro usuário.`);
        await sdr.reconectarInstancia(instanceId);
        await atualizarListaInstancias();
    });

    socket.on('reset_session', async (instanceId) => {
        const inst = await db.getInstanceRules(instanceId);
        if (!inst || inst.user_id !== userId) return console.warn(`⛔ [SEGURANÇA] ${socket.user.email} tentou resetar sessão de outro usuário.`);
        console.log(`🔑 [RESET-SESSÃO] ${socket.user.email} solicitou reset de sessão para ${instanceId.slice(0, 8)}`);
        await sdr.reconectarInstancia(instanceId);
        await atualizarListaInstancias();
    });

    socket.on('check_scraper_status', () => {
        const state = getScraperState(userId);
        socket.emit('scraper_status', { isRunning: state.running, recentLogs: state.logs });
    });

    socket.on('start_scraping', async (params) => {
        const userState = getScraperState(userId);
        userState.shouldStop = false;
        
        // 🧱 1. O MURO DE ISOLAMENTO: Descobre qual é o produto desta conta
        const { data: profile } = await supabase
            .from('profiles')
            .select('default_product_type')
            .eq('id', socket.user.id)
            .maybeSingle();
        const userProductType = profile?.default_product_type || 'generico';

        // 🧱 2. FILTRO BLINDADO: Só pega chips deste usuário E que vendam este produto
        const allChips = await db.getActiveInstances();
        const activeChips = allChips.filter(c => 
            c.whatsapp_status === 'CONNECTED' && 
            c.user_id === socket.user.id && 
            c.product_type === userProductType
        );
        let chipCounter = 0;

        if (!params.niche || (Array.isArray(params.niche) && params.niche.length === 0)) {
            params.niche = ["Comércio"];
        }

        const isMapMode = params.city && params.city.startsWith('📍');
        let cidadeResolvida = params.city;
        
        if (isMapMode && params.lat && params.lng) {
            try {
                const geoRes = await fetch(
                    `https://nominatim.openstreetmap.org/reverse?lat=${params.lat}&lon=${params.lng}&format=json`,
                    { headers: { 'User-Agent': 'EnerzeeBot/1.0' } }
                );
                const geoData = await geoRes.json();
                cidadeResolvida = geoData.address?.city || geoData.address?.town || geoData.address?.municipality || params.city;
                console.log(`🗺️ [GEO] Coordenada resolvida: ${cidadeResolvida}`);
            } catch(e) {
                console.log(`⚠️ [GEO] Falha ao resolver cidade, usando coordenada`);
            }
        }

        const payloadCorrigido = { ...params, city: cidadeResolvida, mode: isMapMode ? 'map' : 'city' };

        console.log(`🚀 [RADAR] Modo: ${payloadCorrigido.mode.toUpperCase()}`);
        console.log(`📍 Alvo: ${params.city} | 🎲 Distribuindo entre ${activeChips.length} chips (${userProductType}).`);
        
        userState.running = true;
        userState.logs = [];

        if (activeChips.length === 0) {
            emitLog(`⚠️ Aviso: Nenhum chip conectado para o produto '${userProductType}'. Os leads serão raspados e guardados na fila de espera.`);
        } else {
            emitLog(`📡 Radar ativado em ${params.city}! O motor está rodando na nuvem. Pode fechar a página se quiser.`);
        }
        
        socket.emit('scraper_status', { isRunning: true, recentLogs: userState.logs });

        try {
            const stopCheck = () => getScraperState(userId).shouldStop;

            iniciarVarredura(payloadCorrigido, async (evento) => {
                if (getScraperState(userId).shouldStop) return;

                if (evento.type === 'log') emitLog(evento.data);

                if (evento.type === 'lead') {
                    let lead = evento.data;
                    const limpos = processarLimpeza([lead]);
                
                    if (limpos.length > 0 && limpos[0].valido) {
                        let leadFinal = limpos[0];
                        
                        try { 
                            leadFinal = await enriquecerLeadIndividual(leadFinal); 
                        } catch(e) { 
                            console.log(`⚠️ Silenciando erro de API no lead: ${leadFinal.name}`);
                        }

                        // 🧱 3. FALLBACK DE ÓRFÃOS: Se não tem chip, salva como null
                        let chipSorteadoId = null;
                        let chipSorteadoName = "Fila de Espera (Nenhum chip online)";

                        if (activeChips.length > 0) {
                            const chipSorteado = activeChips[chipCounter % activeChips.length];
                            chipSorteadoId = chipSorteado.id;
                            chipSorteadoName = chipSorteado.name;
                            chipCounter++; 
                        }

                        emitLog(`🎲 Lead ${leadFinal.name} extraído. Destino: ${chipSorteadoName}`);

                        // Salva o lead amarrado ao usuário, mesmo que o chip seja null
                        const { error: dbError } = await db.saveLead(leadFinal, chipSorteadoId, socket.user.id);
                        
                        if (dbError) {
                            console.error(`❌ Erro DB (${leadFinal.name}):`, dbError.message);
                            if (!dbError.message.includes('unique')) {
                                emitLog(`⚠️ Erro ao registrar: ${leadFinal.name}`);
                            }
                        } else {
                            socket.emit('new_lead', leadFinal);
                            socket.emit('background_lead_saved');
                            if (chipSorteadoId) {
                                sdrEvents.emit('NOVO_LEAD_DISPONIVEL', chipSorteadoId);
                            }
                        }
                    }
                }
            }, stopCheck).then(() => {
                getScraperState(userId).running = false;
                emitLog("✅ Varredura concluída com sucesso na nuvem.");
                io.to(`user:${userId}`).emit('scraper_status', { isRunning: false, recentLogs: getScraperState(userId).logs });
                io.to(`user:${userId}`).emit('scraping_stopped');
            }).catch(err => {
                console.error("🔥 Crash no processo de varredura:", err.message);
                getScraperState(userId).running = false;
                emitLog('❌ O Radar parou devido a uma falha de conexão com a Receita/Google.');
                io.to(`user:${userId}`).emit('scraper_status', { isRunning: false, recentLogs: getScraperState(userId).logs });
                io.to(`user:${userId}`).emit('scraping_stopped');
            });

        } catch (errGeral) {
            console.error("Erro geral na rota:", errGeral);
            getScraperState(userId).running = false;
            io.to(`user:${userId}`).emit('scraping_stopped');
        }
    });

    socket.on('stop_scraping', () => {
        const state = getScraperState(userId);
        state.shouldStop = true;
        state.running = false;
        emitLog("🛑 Comando: Parar Radar Recebido.");
        socket.emit('scraper_status', { isRunning: false, recentLogs: state.logs });
    });
});
// ============================================================================
// 📅 WEBHOOK CALENDLY — FASE 2 (TRAVA ATÔMICA + NORMALIZAÇÃO BR)
// ============================================================================

// Retorna JIDs do WhatsApp com ambas as variações do 9º dígito (salvo/não-salvo no banco).
function normalizarTelefoneBR(raw) {
    const digits = raw.replace(/\D/g, '');
    const base = digits.startsWith('55') ? digits : '55' + digits;

    const variacoes = new Set([base]);

    if (base.length === 12) {
        // 55+DDD+8 dígitos → variação COM 9º dígito inserido após o DDD
        variacoes.add(base.slice(0, 4) + '9' + base.slice(4));
    } else if (base.length === 13) {
        // 55+DDD+9+8 dígitos → variação SEM 9º dígito
        variacoes.add(base.slice(0, 4) + base.slice(5));
    }

    return Array.from(variacoes).map(n => `${n}@s.whatsapp.net`);
}

// ── Supressão de email (LGPD / deliverability) ──────────────────────────────
// Webhook do Resend: hard bounce (endereço morto) e complaint (marcado como spam)
// → supressão automática. Sempre responde 200 pra Resend não re-tentar em loop.
app.post('/webhook/resend', webhookLimiter, express.json(), async (req, res) => {
    try {
        if (!verificarWebhookSecret(req, 'RESEND_WEBHOOK_SECRET'))
            return res.status(403).json({ error: 'webhook não autorizado' });
        const evento = req.body || {};
        const tipo = evento.type || '';
        if (!['email.bounced', 'email.complained'].includes(tipo)) {
            return res.status(200).json({ ok: true, ignorado: true });
        }
        const dest = evento.data?.to;
        const email = Array.isArray(dest) ? dest[0] : (dest || evento.data?.email);
        if (!email) return res.status(200).json({ ok: true, semEmail: true });

        await db.adicionarEmailSupressao(email, tipo === 'email.complained' ? 'reclamacao_spam' : 'bounce');
        console.log(`📭 [RESEND] ${tipo} → ${email} suprimido.`);
        res.status(200).json({ ok: true, suprimido: email });
    } catch (err) {
        console.error('❌ [RESEND WEBHOOK] Erro:', err.message);
        res.status(200).json({ ok: true, erro: err.message });
    }
});

// Descadastro one-click (link no rodapé dos emails + List-Unsubscribe-Post).
async function _processarDescadastro(email) {
    const emailNorm = String(email || '').toLowerCase().trim();
    if (!emailNorm) return false;
    try { await db.adicionarEmailSupressao(emailNorm, 'unsubscribe_link'); return true; }
    catch (err) { console.error('❌ [UNSUBSCRIBE] Erro:', err.message); return false; }
}
const _escHtml = (s) => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

app.get('/unsubscribe', webhookLimiter, async (req, res) => {
    const email = String(req.query.email || '').toLowerCase().trim();
    if (!email) return res.status(400).send('Email não informado.');
    await _processarDescadastro(email);
    res.status(200).send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Descadastro</title></head><body style="font-family:system-ui,sans-serif;background:#0A0A0A;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;padding:32px"><h1 style="font-size:20px">✅ Descadastro confirmado</h1><p style="color:#94a3b8">${_escHtml(email)} não receberá mais nossos e-mails.</p></div></body></html>`);
});

app.post('/unsubscribe', webhookLimiter, express.json(), async (req, res) => {
    const email = String(req.query.email || req.body?.email || '').toLowerCase().trim();
    await _processarDescadastro(email);
    res.status(200).json({ ok: true });
});

// 🌐 Webhook do WhatsApp OFICIAL (Cloud API via 360dialog).
// GET = verificação estilo Meta (ecoa hub.challenge). POST = mensagens recebidas → injeta na
// esteira via sdr.receberInboundOficial. O instanceId do chip vem na query (?instanceId=...),
// configurado na URL do webhook no painel do 360dialog.
app.get('/webhook/whatsapp', (req, res) => {
    const modo = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (modo === 'subscribe' && token && token === process.env.WHATSAPP_VERIFY_TOKEN) {
        return res.status(200).send(challenge);
    }
    return res.sendStatus(403);
});

// phone_number_id → instanceId, com cache curto (o webhook é frequente; chip novo aparece em ≤2min).
const { resolverInstancia, phoneNumberIdDaBaseUrl } = require('./lib/metaWebhook');
const _cachePhoneId = new Map(); // phoneNumberId → { instanceId, ate }
async function instanciaPorPhoneNumberId(phoneId) {
    const hit = _cachePhoneId.get(phoneId);
    if (hit && hit.ate > Date.now()) return hit.instanceId;
    try {
        const { data, error } = await supabase.from('instances')
            .select('id, cloud_base_url').eq('whatsapp_provider', 'official').like('cloud_base_url', `%${phoneId}%`);
        if (error) throw new Error(error.message);
        const achado = (data || []).find(i => phoneNumberIdDaBaseUrl(i.cloud_base_url) === phoneId);
        _cachePhoneId.set(phoneId, { instanceId: achado?.id || null, ate: Date.now() + (achado ? 10 * 60 * 1000 : 2 * 60 * 1000) });
        return achado?.id || null;
    } catch (err) {
        console.warn(`⚠️ [WA-WEBHOOK] Falha ao resolver chip pelo número ${phoneId}: ${err.message} (usando ?instanceId=).`);
        return null;
    }
}

app.post('/webhook/whatsapp', webhookLimiter, express.json(), async (req, res) => {
    // Responde 200 IMEDIATAMENTE (Meta/360dialog re-tentam se demorar) e processa depois.
    res.status(200).json({ ok: true });
    try {
        // ⚠️ Falha de config mais comum do inbound oficial: o secret está setado no servidor mas a
        // URL do webhook (no painel da Meta/360dialog) não traz ?token=<secret> → todo inbound é
        // descartado AQUI, em silêncio ("cai calado"). Logar ALTO pra isso aparecer nos logs do
        // Railway em vez de o chip parecer "mudo" sem explicação no dia do lançamento.
        if (!verificarWebhookSecret(req, 'WHATSAPP_WEBHOOK_SECRET')) {
            console.warn(`🚫 [WA-WEBHOOK] Inbound DESCARTADO: token do webhook ausente/errado na URL (instanceId=${req.query.instanceId || '?'}). Confira ?token=<WHATSAPP_WEBHOOK_SECRET> na URL cadastrada na Meta.`);
            alertaThrottled('wa-webhook-token', '🚫 Inbound oficial DESCARTADO (token do webhook errado)',
                `A Meta está entregando, mas o \`?token=\` da Callback URL não bate com WHATSAPP_WEBHOOK_SECRET. Todo WhatsApp está caindo calado. Confira a URL na Meta (ver RUNBOOK §3).`);
            return;
        }
        if (!sdr?.receberInboundOficial) return console.warn('⚠️ [WA-WEBHOOK] SDR ainda não inicializado.');
        // O chip vem do NÚMERO que a Meta informa no próprio webhook (vários números no mesmo app
        // compartilham a Callback URL); ?instanceId= é só fallback.
        const rota = await resolverInstancia({
            webhookBody: req.body, instanceIdDaUrl: req.query.instanceId, buscar: instanciaPorPhoneNumberId,
        });
        const instanceId = rota.instanceId;
        if (rota.divergente) {
            console.log(`🔀 [WA-WEBHOOK] Número ${rota.phoneId} pertence ao chip ${String(instanceId).slice(0, 8)} (a URL apontava p/ ${String(req.query.instanceId).slice(0, 8)}) — roteado pelo número.`);
        }
        if (!instanceId) return console.warn('⚠️ [WA-WEBHOOK] Não achei o chip: webhook sem phone_number_id conhecido e sem ?instanceId= na URL.');
        const r = await sdr.receberInboundOficial(instanceId, req.body);
        if (!r?.ok) {
            console.log(`ℹ️ [WA-WEBHOOK] Nada a processar (${r?.motivo || 'sem resultado'}).`);
            // 🔔 Chip sumido/errado: webhook chegou mas o instanceId não existe no banco. Foi O bug
            // que ninguém viu hoje até o inbound morrer. Alerta alto (throttle 10min).
            if (r?.motivo === 'instancia_desconhecida') {
                alertaThrottled('wa-chip-missing', '🔴 Chip oficial NÃO ENCONTRADO no banco',
                    `Chegou webhook pro instanceId \`${instanceId}\` mas não existe instância com esse id. O chip foi removido? WhatsApp está sem atender. Recrie (RUNBOOK §4).`);
            }
        }
    } catch (err) {
        console.error('❌ [WA-WEBHOOK] Erro:', err.message);
    }
});

app.post('/webhook/calendly', webhookLimiter, express.json(), async (req, res) => {
    try {
        if (!verificarWebhookSecret(req, 'CALENDLY_WEBHOOK_SECRET'))
            return res.status(403).json({ error: 'webhook não autorizado' });
        const evento = req.body;

        if (evento?.event !== 'invitee.created') {
            return res.status(200).json({ ok: true, ignorado: true });
        }

        // Extração defensiva do payload — falha aqui não deve derrubar a rota
        let emailConvidado, telefoneRaw, dataEvento, nomeEvento;
        try {
            const payload  = evento.payload ?? {};
            emailConvidado = payload.email?.toLowerCase?.()?.trim() ?? null;
            telefoneRaw    = payload.text_reminder_number ?? '';
            dataEvento     = payload.scheduled_event?.start_time ?? new Date().toISOString();
            nomeEvento     = payload.event_type?.name ?? 'Consultoria';
        } catch (parseErr) {
            console.error('❌ [CALENDLY] Erro ao parsear payload:', parseErr.message);
            return res.status(200).json({ ok: true, erro: 'payload_invalido' });
        }

        console.log(`📅 [CALENDLY] Agendamento recebido — fone: ${telefoneRaw}, email: ${emailConvidado}`);

        let lead = null;

        // 1. Busca pelo JID do WhatsApp cobrindo as duas variações do 9º dígito
        if (telefoneRaw.replace(/\D/g, '').length >= 10) {
            const jids = normalizarTelefoneBR(telefoneRaw);
            for (const jid of jids) {
                const { data } = await supabase
                    .from('leads')
                    .select('id, name, whatsapp_id, instance_id, dono, niche, user_id')
                    .eq('whatsapp_id', jid)
                    .maybeSingle();
                if (data) { lead = data; break; }
            }
        }

        // 2. Fallback por e-mail
        if (!lead && emailConvidado) {
            const { data } = await supabase
                .from('leads')
                .select('id, name, whatsapp_id, instance_id, dono, niche, user_id')
                .eq('email', emailConvidado)
                .maybeSingle();
            if (data) lead = data;
        }

        if (!lead) {
            console.warn(`⚠️ [CALENDLY] Lead não encontrado — fone: ${telefoneRaw}, email: ${emailConvidado}`);
            return res.status(200).json({ ok: true, encontrado: false });
        }

        // 3. Trava atômica: desliga o motor de follow-up e registra o agendamento
        // status='booked' (não 'closed') — unifica com handleFechamento no frontend e
        // deixa o lead visível na coluna Agendamentos do pipeline em vez de sumir das views.
        await supabase.from('leads').update({
            status:              'booked',
            calendly_booked:     true,
            calendly_event_at:   dataEvento,
            calendly_event_name: nomeEvento,
            is_paused:           true,
            current_stage:       5,
        }).eq('id', lead.id);

        console.log(`✅ [CALENDLY] Lead ${lead.name} travado — is_paused=true, status=booked.`);

        // 4. Alertas: Discord canal comercial + Socket.io para HandoffQueue do frontend
        alertaCalendly({ leadName: lead.dono || lead.name, empresa: lead.name, niche: lead.niche, dataEvento, nomeEvento }).catch(() => {});
        if (lead.user_id) {
            io.to(`user:${lead.user_id}`).emit('handoff_detected', {
                leadId:    lead.id,
                name:      lead.dono || lead.name,
                business:  lead.name,
                niche:     lead.niche || '—',
                reason:    `Reunião confirmada: ${nomeEvento}`,
                instanceId: lead.instance_id,
                pausadoEm: new Date().toISOString(),
            });
        } else {
            console.warn(`⚠️ [CALENDLY] handoff_detected não emitido via Socket.io: lead ${lead.id} (${lead.name}) está sem user_id.`);
        }

        // 5. Acorda o SDR para enviar o feedback humanizado ao lead
        sdrEvents.emit('AGENDAMENTO_CONFIRMADO', { lead, dataEvento, instanceId: lead.instance_id });

        return res.status(200).json({ ok: true, lead: lead.name });

    } catch (err) {
        console.error('❌ [CALENDLY] Erro:', err.message);
        return res.status(500).json({ erro: err.message });
    }
});

// ============================================================
// 🔍 DIAGNÓSTICO DE CHIP FANTASMA
// ============================================================
app.post('/api/acordar-chips', autenticarMiddleware, async (req, res) => {
    if (!sdr?.acordarChips)
        return res.status(503).json({ error: 'Motor SDR não inicializado.' });
    const resultado = sdr.acordarChips();
    res.json({ ok: true, ...resultado });
});

app.post('/api/pause-chip/:instanceId', autenticarMiddleware, async (req, res) => {
    if (!sdr?.pauseChip)
        return res.status(503).json({ error: 'Motor SDR não inicializado.' });
    const { instanceId } = req.params;
    if (!(await ehDonoDaInstancia(instanceId, req.user.id)))
        return res.status(403).json({ error: 'Acesso negado.' });
    const pausar = req.body.paused === true;
    try {
        await sdr.pauseChip(instanceId, pausar);
        res.json({ ok: true, instanceId, firing_paused: pausar });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const CAMPOS_INSTANCE_PATCHAVEIS = ['inbound_only', 'use_email_outbound', 'use_sms_outbound', 'dry_run'];

// Validadores dos campos de texto de campanha de email — movidos para lib/validadores.js pra
// serem testáveis sem subir o Express. MAX_CONTEXTO_TENANT (emailService.js) trunca em 2000
// chars antes do LLM; a trava aqui é só bom senso contra payload absurdo.
const { CAMPOS_INSTANCE_PATCHAVEIS_TEXTO, emailBriefValido } = require('./lib/validadores');

app.patch('/api/instance/:instanceId', autenticarMiddleware, async (req, res) => {
    const { instanceId } = req.params;
    if (!(await ehDonoDaInstancia(instanceId, req.user.id)))
        return res.status(403).json({ error: 'Acesso negado.' });
    const updates = {};
    for (const campo of CAMPOS_INSTANCE_PATCHAVEIS) {
        if (typeof req.body[campo] === 'boolean') updates[campo] = req.body[campo];
    }
    for (const [campo, valido] of Object.entries(CAMPOS_INSTANCE_PATCHAVEIS_TEXTO)) {
        if (typeof req.body[campo] !== 'string') continue;
        const valor = req.body[campo].trim();
        if (valor === '') { updates[campo] = null; continue; } // string vazia = limpar campo (volta pro default global)
        if (valido(valor)) updates[campo] = valor;
    }
    // email_brief: respostas cruas do formulário guiado (JSONB) — objeto plano, com trava de tamanho.
    if (emailBriefValido(req.body.email_brief)) updates.email_brief = req.body.email_brief;
    if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: 'Nenhum campo válido para atualizar.' });
    }
    try {
        const { error } = await supabase.from('instances').update(updates).eq('id', instanceId);
        if (error) throw new Error(error.message);
        if (sdr?.invalidateInstanceCache) sdr.invalidateInstanceCache(instanceId);
        res.json({ ok: true, instanceId, updates });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 👤 APLICAR PERSONA A TODOS OS CHIPS — atalho do "aplicar a todos". A persona (nome do agente /
// nome da empresa) é por chip (instances.agent_name/company_name), mas o usuário costuma querer que
// todos os chips falem com o mesmo nome. Este endpoint grava o mesmo valor em TODOS os chips da conta
// e também no default do profile (pra chips futuros já nascerem com ele). Campo omitido = não mexe.
app.post('/api/account/apply-persona', autenticarMiddleware, express.json(), async (req, res) => {
    const updates = {};
    const profileUpdates = {};
    if (typeof req.body.agent_name === 'string') {
        const v = req.body.agent_name.trim();
        if (v && !CAMPOS_INSTANCE_PATCHAVEIS_TEXTO.agent_name(v))
            return res.status(400).json({ error: 'Nome do agente inválido (1-60 caracteres).' });
        updates.agent_name = v || null;                 // vazio = limpar (volta pro default)
        profileUpdates.default_agent_name = v || null;
    }
    if (typeof req.body.company_name === 'string') {
        const v = req.body.company_name.trim();
        if (v && !CAMPOS_INSTANCE_PATCHAVEIS_TEXTO.company_name(v))
            return res.status(400).json({ error: 'Nome da empresa inválido (1-80 caracteres).' });
        updates.company_name = v || null;
        profileUpdates.default_company_name = v || null;
    }
    if (Object.keys(updates).length === 0)
        return res.status(400).json({ error: 'Nada para aplicar (envie agent_name e/ou company_name).' });
    try {
        // Todos os chips da conta.
        const { data: insts, error: eSel } = await supabase
            .from('instances').select('id').eq('user_id', req.user.id);
        if (eSel) throw new Error(eSel.message);
        const { error: eUpd } = await supabase
            .from('instances').update(updates).eq('user_id', req.user.id);
        if (eUpd) throw new Error(eUpd.message);
        // Default do profile (best-effort — se RLS/coluna faltar, não derruba o apply nos chips).
        const { error: eProf } = await supabase
            .from('profiles').update(profileUpdates).eq('id', req.user.id);
        if (eProf) console.warn('[apply-persona] profile default não gravado:', eProf.message);
        // Invalida cache de todos os chips afetados.
        if (sdr?.invalidateInstanceCache) (insts || []).forEach((i) => sdr.invalidateInstanceCache(i.id));
        res.json({ ok: true, chipsAtualizados: (insts || []).length, updates, profileWarning: eProf?.message || null });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ▶️ RODAR AUDITORIA AGORA — antecipa um ciclo do auditor QA (que já roda de hora em hora). O auditor é
// post-mortem e varre todos os tenants de uma vez (filtra por user_id só na exibição), então basta
// disparar o loop; o painel do usuário vê os novos relatórios ao atualizar.
app.post('/api/account/rodar-auditoria', autenticarMiddleware, express.json(), async (req, res) => {
    try {
        if (!sdr?.rodarAuditoriaAgora)
            return res.status(503).json({ error: 'Auditor ainda não inicializado.' });
        const r = await sdr.rodarAuditoriaAgora();
        res.json(r);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================
// 📅 GOOGLE AGENDA — OAuth + confirmação diária de reuniões (opt-in por tenant)
// ============================================================
const gcalIntegration = require('./integrations/googleCalendar');
const FRONT_BASE = () => process.env.PUBLIC_BASE_URL || '';

// Inicia o OAuth: devolve a URL de consentimento do Google (o front abre numa aba/redirect).
app.get('/api/google/oauth/start', autenticarMiddleware, async (req, res) => {
    if (!gcalIntegration.envOk())
        return res.status(503).json({ error: 'Integração Google não configurada no servidor (faltam GOOGLE_OAUTH_*).' });
    try {
        res.json({ ok: true, url: gcalIntegration.gerarUrlConsentimento(req.user.id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Callback do Google (redirect do navegador — SEM bearer; a identidade vem do state assinado).
app.get('/api/google/oauth/callback', async (req, res) => {
    const { code, state, error: oauthErr } = req.query;
    if (oauthErr || !code) return res.redirect(`${FRONT_BASE()}/?gcal=erro`);
    try {
        await gcalIntegration.trocarCodeESalvar(code, state);
        res.redirect(`${FRONT_BASE()}/?gcal=ok`);
    } catch (err) {
        console.error('❌ [GCAL] callback falhou:', err.message);
        res.redirect(`${FRONT_BASE()}/?gcal=erro`);
    }
});

// Desconecta a Google Agenda do tenant: zera o refresh_token + email (o painel volta a mostrar
// "conectar"). MANTÉM a config de booking (booking_ativo/horários) pra não perder ajuste feito via SQL —
// ao reconectar, o novo token é gravado por cima e o booking segue ligado. Use antes de reconectar
// quando precisar de um token com escopo novo (ex.: passou a exigir freebusy).
app.post('/api/google/disconnect', autenticarMiddleware, async (req, res) => {
    try {
        const { error } = await supabase.from('calendar_connections')
            .update({ refresh_token: null, google_email: null, confirmacao_ativa: false, updated_at: new Date().toISOString() })
            .eq('user_id', req.user.id);
        if (error) throw new Error(error.message);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Lista as agendas do tenant (pra ele escolher a de reuniões).
app.get('/api/google/calendars', autenticarMiddleware, async (req, res) => {
    try {
        res.json({ ok: true, calendars: await gcalIntegration.listarCalendarios(req.user.id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Lê a config atual da confirmação (sem devolver o refresh_token).
app.get('/api/google/confirmacao/config', autenticarMiddleware, async (req, res) => {
    try {
        // 'conectado' = existe refresh_token (a prova real da conexão OAuth). NÃO usar google_email:
        // quando só o escopo calendar.events é concedido, o email vem null e o painel dizia "desconectado"
        // mesmo com a agenda autorizada. O token nunca é devolvido ao cliente — só o booleano tem_token.
        const { data } = await supabase.from('calendar_connections')
            .select('google_email, calendar_id, confirmacao_ativa, confirmacao_hora, refresh_token, booking_ativo')
            .eq('user_id', req.user.id).maybeSingle();
        const conectado = !!(data?.refresh_token || data?.google_email);
        const config = data ? { ...data, refresh_token: undefined, tem_token: !!data.refresh_token } : null;
        res.json({ ok: true, conectado, config });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Grava a config: qual agenda, ligar/desligar, hora do disparo.
app.post('/api/google/confirmacao/config', autenticarMiddleware, express.json(), async (req, res) => {
    const updates = { updated_at: new Date().toISOString() };
    if (typeof req.body.calendar_id === 'string') updates.calendar_id = req.body.calendar_id || null;
    if (typeof req.body.confirmacao_ativa === 'boolean') updates.confirmacao_ativa = req.body.confirmacao_ativa;
    if (Number.isInteger(req.body.confirmacao_hora) && req.body.confirmacao_hora >= 0 && req.body.confirmacao_hora <= 23)
        updates.confirmacao_hora = req.body.confirmacao_hora;
    try {
        // Upsert garante a linha mesmo se o usuário configurar antes de reconectar (não deve, mas seguro).
        const { error } = await supabase.from('calendar_connections')
            .upsert({ user_id: req.user.id, ...updates }, { onConflict: 'user_id' });
        if (error) throw new Error(error.message);
        res.json({ ok: true, updates });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Dispara a confirmação AGORA (teste no staging — não espera as 11h).
app.post('/api/google/confirmacao/run-now', autenticarMiddleware, async (req, res) => {
    if (!sdr?.rodarConfirmacaoAgora)
        return res.status(503).json({ error: 'Motor SDR não inicializado.' });
    try {
        res.json({ ok: true, resultado: await sdr.rodarConfirmacaoAgora(req.user.id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 🧠 CÉREBRO DA CONVERSA — leitura/edição dos prompts de WhatsApp (tenant_prompts) pela conta.
// Antes só editáveis direto no Supabase na mão; agora self-service pelo dashboard.
// Chave: user_id (1 linha por conta). Os 3 especializados vazios = motor cai no system_prompt.
const CAMPOS_TENANT_PROMPTS = ['system_prompt', 'qualifier_prompt', 'closer_prompt', 'objection_prompt'];

app.get('/api/tenant-prompts', autenticarMiddleware, async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('tenant_prompts')
            .select('system_prompt, qualifier_prompt, closer_prompt, objection_prompt')
            .eq('user_id', req.user.id)
            .maybeSingle();
        if (error) throw new Error(error.message);
        // Sempre devolve as 4 chaves (string vazia quando null) pra simplificar o front.
        const prompts = {};
        for (const c of CAMPOS_TENANT_PROMPTS) prompts[c] = data?.[c] || '';
        res.json({ ok: true, prompts });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 🩺 PAINEL DE SAÚDE AO VIVO: estado de cada chip do tenant (conectado/caído, última msg recebida,
// há quanto tempo parado). Cruza os dados do DB (nome/status) com o snapshot runtime do motor SDR.
app.get('/api/health', autenticarMiddleware, async (req, res) => {
    try {
        const { data: insts, error } = await supabase
            .from('instances')
            .select('id, name, whatsapp_status, inbound_only, whatsapp_provider')
            .eq('user_id', req.user.id);
        if (error) throw new Error(error.message);
        const runtime = (sdr && sdr.snapshotSaude) ? sdr.snapshotSaude() : {};
        const chips = (insts || []).map((inst) => {
            const r = runtime[inst.id] || {};
            return {
                id: inst.id,
                name: inst.name,
                whatsapp_status: inst.whatsapp_status || 'UNKNOWN',
                inbound_only: inst.inbound_only === true,
                // Oficial (Cloud API) não tem socket na RAM — está pronto se está credenciado (não "caído").
                ready: r.ready === true || inst.whatsapp_provider === 'official',
                wsOpen: r.wsOpen === true,
                recon: r.recon || 0,
                abandonado: r.abandonado === true,
                paradoHaMin: r.paradoHaMin ?? null,
                ultimoInboundAt: r.ultimoInboundAt ?? null,
                ultimoInboundHaMin: r.ultimoInboundHaMin ?? null,
            };
        });
        // 👁️ Saúde do servidor: contagem de erros sempre; a LISTA só pro dono da plataforma
        // (erros são globais e podem conter dados de qualquer tenant — não vazar cross-tenant).
        const ehDono = req.user.id === OWNER_USER_ID;
        const saudeServidor = { erros: obs.contarUltimaHora(), ...(ehDono ? { recentes: obs.errosRecentes(15) } : {}) };
        res.json({ ok: true, geradoEm: Date.now(), chips, saudeServidor });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 💸 USO DE CUSTO DO DIA (por tenant) — quanto a conta já gastou hoje (BRT) por tipo.
// Lê os contadores do budgetGuard (Redis). Serve pra um card de custo no painel e pra
// você enxergar margem por cliente antes de escalar. Não bloqueia nada — só reporta.
app.get('/api/uso', autenticarMiddleware, async (req, res) => {
    try {
        const uid = req.user.id;
        const tipos = ['llm_cerebro', 'llm_rapido', 'llm_visao', 'email'];
        const usados = await Promise.all(tipos.map((t) => budgetGuard.consultar(uid, t)));
        const uso = {};
        tipos.forEach((t, i) => { uso[t] = usados[i] || 0; });
        // Tetos configurados (mesmos defaults do lib/llm; email é por-chip, não global).
        const limites = {
            llm_cerebro: parseInt(process.env.BUDGET_LLM_CEREBRO_DIA, 10) || 5000,
            llm_rapido:  parseInt(process.env.BUDGET_LLM_RAPIDO_DIA, 10)  || 12000,
            llm_visao:   parseInt(process.env.BUDGET_LLM_VISAO_DIA, 10)   || 2000,
        };
        res.json({ ok: true, geradoEm: Date.now(), diaBRT: true, uso, limites });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/tenant-prompts', autenticarMiddleware, express.json(), async (req, res) => {
    const updates = {};
    for (const campo of CAMPOS_TENANT_PROMPTS) {
        if (typeof req.body[campo] !== 'string') continue;
        const valor = req.body[campo].trim();
        if (valor.length > 8000) {
            return res.status(400).json({ error: `${campo}: máximo 8000 caracteres.` });
        }
        updates[campo] = valor || null; // vazio → null (cai no fallback do system_prompt)
    }
    if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: 'Nenhum prompt válido para atualizar.' });
    }
    // Aviso de segurança: system_prompt < 100 chars faz o motor abortar a resposta (guard do 4_sdr.js).
    if (typeof updates.system_prompt === 'string' && updates.system_prompt !== null && updates.system_prompt.length > 0 && updates.system_prompt.length < 100) {
        return res.status(400).json({ error: 'O System Prompt precisa ter pelo menos 100 caracteres (ou fique vazio). Abaixo disso o motor não responde.' });
    }
    try {
        // select-then-update/insert: não depende de constraint UNIQUE em user_id pro upsert.
        const { data: existente, error: selErr } = await supabase
            .from('tenant_prompts').select('user_id').eq('user_id', req.user.id).maybeSingle();
        if (selErr) throw new Error(selErr.message);

        if (existente) {
            const { error } = await supabase.from('tenant_prompts').update(updates).eq('user_id', req.user.id);
            if (error) throw new Error(error.message);
        } else {
            const { error } = await supabase.from('tenant_prompts').insert({ user_id: req.user.id, ...updates });
            if (error) throw new Error(error.message);
        }
        res.json({ ok: true, updates });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 📣 CAMPANHAS DE REAQUECIMENTO DE BASE (WhatsApp API oficial)
// Importa a base do cliente, lista templates aprovados, cria/inicia/pausa campanhas e mostra o
// funil. O envio em si roda no motor (lib/campanhaMotor.js, ligado no 4_sdr.js).
// ============================================================================
const regrasCampanha = require('./lib/campanhas');
const { cloudApiTransport } = require('./transports');

async function campanhaDoUsuario(campanhaId, userId) {
    if (!campanhaId || !userId) return null;
    const { data } = await supabase.from('campanhas').select('*').eq('id', campanhaId).eq('user_id', userId).maybeSingle();
    return data || null;
}
const _motorCampanhas = () => {
    if (!sdr?.campanhas) throw new Error('Motor ainda inicializando, tente em alguns segundos.');
    return sdr.campanhas;
};

// Chips da conta aptos a campanha (API oficial) + se a WABA já está configurada.
app.get('/api/campanhas/chips', autenticarMiddleware, async (req, res) => {
    try {
        const { data, error } = await supabase.from('instances')
            .select('id, name, agent_name, whatsapp_provider, waba_id').eq('user_id', req.user.id);
        if (error) throw new Error(error.message);
        res.json({ ok: true, chips: (data || []).map(c => ({
            id: c.id, nome: c.name || c.agent_name || c.id.slice(0, 8),
            oficial: c.whatsapp_provider === 'official', wabaConfigurada: !!c.waba_id,
        })) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Grava o id da WABA do chip (necessário pra listar os templates aprovados).
app.post('/api/instance/:instanceId/waba', autenticarMiddleware, async (req, res) => {
    const { instanceId } = req.params;
    if (!(await ehDonoDaInstancia(instanceId, req.user.id))) return res.status(403).json({ error: 'Acesso negado.' });
    const wabaId = String(req.body?.wabaId || '').replace(/\D/g, '');
    if (!wabaId) return res.status(400).json({ error: 'Informe o WABA ID (só números).' });
    const { error } = await supabase.from('instances').update({ waba_id: wabaId }).eq('id', instanceId);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
});

// 🔌 CONECTAR WHATSAPP OFICIAL pelo painel: confere token + IDs direto na Meta, inscreve o app na WABA e só
// então grava no chip (substitui o UPDATE manual de db/*_api_oficial.sql). O token nunca volta na resposta.
const conectarOficial = require('./lib/conectarOficial');
app.post('/api/instance/:instanceId/conectar-oficial', autenticarMiddleware, async (req, res) => {
    const { instanceId } = req.params;
    if (!(await ehDonoDaInstancia(instanceId, req.user.id))) return res.status(403).json({ error: 'Acesso negado.' });
    const limpo = conectarOficial.limparCredenciais(req.body || {});
    if (!limpo.ok) return res.status(400).json({ error: limpo.erro });
    const { phoneNumberId, wabaId, token, pin } = limpo.dados;
    try {
        // O mesmo número em dois chips faz o webhook cair no chip errado.
        const { data: candidatos } = await supabase.from('instances').select('id, name, cloud_base_url')
            .eq('whatsapp_provider', 'official').like('cloud_base_url', `%${phoneNumberId}%`).neq('id', instanceId);
        const outro = (candidatos || []).find(i => phoneNumberIdDaBaseUrl(i.cloud_base_url) === phoneNumberId);
        if (outro) return res.status(409).json({ error: `Esse número já está ligado ao chip "${outro.name}". Desligue lá antes.` });

        const r = await conectarOficial.validarEInscrever({ phoneNumberId, wabaId, token, pin });
        if (!r.ok) return res.status(400).json({ error: r.erro, etapa: r.etapa });

        // Número oficial é só receptivo: disparo frio na Cloud API = risco de ban da conta do cliente.
        const { error } = await supabase.from('instances').update({
            whatsapp_provider: 'official',
            cloud_api_key: token,
            cloud_base_url: conectarOficial.montarBaseUrl(phoneNumberId),
            waba_id: wabaId,
            inbound_only: true,
            firing_paused: true,
        }).eq('id', instanceId).eq('user_id', req.user.id);
        if (error) throw new Error(error.message);

        _cachePhoneId.delete(phoneNumberId); // um "não achei" de antes não pode segurar o webhook por 2 min
        if (sdr?.ativarOficial) await sdr.ativarOficial(instanceId).catch(e => console.warn(`⚠️ [OFICIAL] ativarOficial: ${e.message}`));
        console.log(`🔌 [OFICIAL] Chip ${instanceId.slice(0, 8)} conectado à Cloud API pelo painel (${r.numero || phoneNumberId}, "${r.nome || '?'}").`);
        res.json({ ok: true, numero: r.numero, nome: r.nome, qualidade: r.qualidade, registrado: r.registrado });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Botão "Testar conexão" de um chip oficial: token ainda vale e o app segue inscrito na WABA.
app.get('/api/instance/:instanceId/conectar-oficial', autenticarMiddleware, async (req, res) => {
    const { instanceId } = req.params;
    if (!(await ehDonoDaInstancia(instanceId, req.user.id))) return res.status(403).json({ error: 'Acesso negado.' });
    try {
        const { data: inst } = await supabase.from('instances')
            .select('whatsapp_provider, cloud_api_key, cloud_base_url, waba_id').eq('id', instanceId).maybeSingle();
        if (inst?.whatsapp_provider !== 'official') return res.json({ ok: false, conectado: false });
        const phoneNumberId = phoneNumberIdDaBaseUrl(inst.cloud_base_url);
        if (!phoneNumberId || !inst.cloud_api_key)
            return res.json({ ok: false, conectado: true, erro: 'Chip marcado como oficial, mas sem ID do número ou token salvos. Conecte de novo.' });
        const r = await conectarOficial.testarConexao({ phoneNumberId, wabaId: inst.waba_id, token: inst.cloud_api_key });
        res.json({ ...r, conectado: true, phoneNumberId, wabaId: inst.waba_id || null });
    } catch (err) {
        res.status(502).json({ error: err.message });
    }
});

// Templates APROVADOS da WABA deste chip.
app.get('/api/instance/:instanceId/templates', autenticarMiddleware, async (req, res) => {
    const { instanceId } = req.params;
    if (!(await ehDonoDaInstancia(instanceId, req.user.id))) return res.status(403).json({ error: 'Acesso negado.' });
    try {
        const { data: inst } = await supabase.from('instances')
            .select('cloud_api_key, cloud_base_url, waba_id, whatsapp_provider').eq('id', instanceId).maybeSingle();
        if (inst?.whatsapp_provider !== 'official') return res.status(400).json({ error: 'Este chip não está na API oficial da Meta.' });
        if (!inst?.waba_id) return res.status(400).json({ error: 'Configure o WABA ID deste chip primeiro.', precisaWaba: true });
        const templates = await cloudApiTransport.listarTemplates({ apiKey: inst.cloud_api_key, baseUrl: inst.cloud_base_url }, inst.waba_id);
        res.json({ ok: true, templates });
    } catch (err) { res.status(502).json({ error: err.message }); }
});

// 💲 Painel de custos (SÓ administrador da Antix: custo é informação interna, cliente não vê).
// ADMIN_USER_IDS = ids separados por vírgula; padrão = conta da Antix (dona da Sofia).
const ADMIN_USER_IDS = new Set(String(process.env.ADMIN_USER_IDS || 'f437f090-5fa0-4a94-b4aa-8c22998c9cf6').split(',').map(s => s.trim()).filter(Boolean));
app.get('/api/admin/eu', autenticarMiddleware, (req, res) => res.json({ admin: ADMIN_USER_IDS.has(req.user.id) }));
app.get('/api/admin/custos', autenticarMiddleware, async (req, res) => {
    if (!ADMIN_USER_IDS.has(req.user.id)) return res.status(403).json({ error: 'Só o administrador vê os custos.' });
    try {
        const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 180);
        const desde = new Date(Date.now() - dias * 86400000).toISOString();
        const todas = async (montar) => {
            const out = [];
            for (let de = 0; de < 200000; de += 1000) {
                const { data, error } = await montar().range(de, de + 999);
                if (error) throw new Error(error.message);
                out.push(...(data || []));
                if (!data || data.length < 1000) break;
            }
            return out;
        };
        const [eventos, mensagens, { data: instancias }] = await Promise.all([
            todas(() => supabase.from('custos_eventos').select('tipo, item, user_id, instance_id, qtd, usd, created_at').gte('created_at', desde).order('id'))
                .catch(e => { if (/custos_eventos/.test(e.message)) return null; throw e; }),
            todas(() => supabase.from('messages').select('instance_id, whatsapp_id, role, created_at').gte('created_at', desde).order('id')),
            supabase.from('instances').select('id, name, agent_name, user_id'),
        ]);
        let precosMeta = {};
        try { if (process.env.META_PRECOS) precosMeta = JSON.parse(process.env.META_PRECOS); } catch (_) {}
        const resumo = custos.resumirCustos({ eventos: eventos || [], mensagens, instancias: instancias || [], precosMeta });
        const inicioMedicao = (eventos || [])[0]?.created_at || null;
        res.json({ ok: true, dias, desde, tabelaExiste: eventos !== null, inicioMedicao, ...resumo });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Importação da base (linhas já mapeadas no navegador). Lotes de até 5000 linhas por chamada.
app.post('/api/bases/import', autenticarMiddleware, express.json({ limit: '8mb' }), async (req, res) => {
    try {
        const { instanceId, lote, consentimento, linhas } = req.body || {};
        if (!(await ehDonoDaInstancia(instanceId, req.user.id))) return res.status(403).json({ error: 'Acesso negado.' });
        if (!consentimento) return res.status(400).json({ error: 'Confirme a base legal (LGPD) para contatar estes clientes.' });
        const nomeLote = String(lote || '').trim().slice(0, 60);
        if (!nomeLote) return res.status(400).json({ error: 'Dê um nome para este lote (ex.: "clientes-inativos-2025").' });
        if (!Array.isArray(linhas) || linhas.length === 0) return res.status(400).json({ error: 'Nenhuma linha recebida.' });
        if (linhas.length > 5000) return res.status(400).json({ error: 'Máximo 5000 linhas por envio (o painel divide em lotes).' });

        const { validos, invalidos, duplicados } = regrasCampanha.prepararImportacao(linhas);
        const userId = req.user.id;
        let novos = 0, atualizados = 0, optoutMantidos = 0;

        for (let i = 0; i < validos.length; i += 300) {
            const fatia = validos.slice(i, i + 300);
            const { data: existentes, error: errSel } = await supabase.from('leads')
                .select('id, whatsapp_id, instance_id, dados_cliente, opt_out')
                .eq('user_id', userId).in('whatsapp_id', fatia.map(v => v.whatsapp_id));
            if (errSel) throw new Error(errSel.message);
            const porJid = new Map((existentes || []).map(e => [e.whatsapp_id, e]));

            const inserir = [];
            for (const v of fatia) {
                const ex = porJid.get(v.whatsapp_id);
                if (ex) {
                    if (ex.opt_out) optoutMantidos++;
                    const patch = {
                        dados_cliente: { ...(ex.dados_cliente || {}), ...v.dados },
                        base_lote: nomeLote, base_consentimento: String(consentimento).slice(0, 120),
                    };
                    if (!ex.instance_id) patch.instance_id = instanceId; // não "rouba" lead de outro chip
                    const { error } = await supabase.from('leads').update(patch).eq('id', ex.id);
                    if (!error) atualizados++;
                } else {
                    inserir.push({
                        whatsapp_id: v.whatsapp_id, user_id: userId, instance_id: instanceId,
                        name: v.nome || v.dados.empresa || 'Cliente da base', dono: v.nome,
                        phone: v.phone, email: v.email,
                        origin: 'base_import', status: 'base',
                        dados_cliente: v.dados, base_lote: nomeLote,
                        base_consentimento: String(consentimento).slice(0, 120),
                        first_touch_channel: 'base_import', first_touch_at: new Date().toISOString(),
                    });
                }
            }
            if (inserir.length) {
                const { data: ins, error: errIns } = await supabase.from('leads')
                    .upsert(inserir, { onConflict: 'whatsapp_id,user_id', ignoreDuplicates: true }).select('id');
                if (errIns) throw new Error(errIns.message);
                novos += (ins || []).length;
            }
        }
        console.log(`📥 [BASE] ${req.user.email}: lote "${nomeLote}" → ${novos} novos, ${atualizados} atualizados, ${invalidos.length} inválidos.`);
        res.json({ ok: true, lote: nomeLote, novos, atualizados, invalidos: invalidos.length, linhasInvalidas: invalidos.slice(0, 50), duplicados, optoutMantidos });
    } catch (err) {
        console.error('❌ [BASE] Importação falhou:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Lotes importados da conta (com contagem) — pra escolher o público da campanha.
app.get('/api/bases/lotes', autenticarMiddleware, async (req, res) => {
    try {
        const contagem = {};
        for (let de = 0; de < 200000; de += 1000) {
            const { data, error } = await supabase.from('leads').select('base_lote, instance_id')
                .eq('user_id', req.user.id).not('base_lote', 'is', null).order('id').range(de, de + 999);
            if (error) throw new Error(error.message);
            for (const l of data || []) {
                const k = `${l.instance_id}|${l.base_lote}`;
                contagem[k] = contagem[k] || { lote: l.base_lote, instanceId: l.instance_id, total: 0 };
                contagem[k].total++;
            }
            if (!data || data.length < 1000) break;
        }
        res.json({ ok: true, lotes: Object.values(contagem) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/campanhas', autenticarMiddleware, async (req, res) => {
    const { data, error } = await supabase.from('campanhas').select('*')
        .eq('user_id', req.user.id).order('criada_em', { ascending: false }).limit(100);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, campanhas: data || [] });
});

app.post('/api/campanhas', autenticarMiddleware, async (req, res) => {
    const b = req.body || {};
    const erro = regrasCampanha.validarCampanha(b);
    if (erro) return res.status(400).json({ error: erro });
    if (!(await ehDonoDaInstancia(b.instance_id, req.user.id))) return res.status(403).json({ error: 'Acesso negado.' });
    const linha = {
        user_id: req.user.id, instance_id: b.instance_id,
        nome: String(b.nome).trim().slice(0, 120), objetivo: b.objetivo || 'reativacao',
        filtro_segmento: b.filtro_segmento && typeof b.filtro_segmento === 'object' ? b.filtro_segmento : {},
        templates: b.templates.map(t => ({
            nome: String(t.nome).trim(), idioma: t.idioma || 'pt_BR', texto: String(t.texto || ''),
            variaveis: (t.variaveis || []).map(v => ({ campo: String(v?.campo || ''), padrao: String(v?.padrao || '') })),
            esperaDias: Math.max(1, Math.min(30, Number(t.esperaDias) || 2)),
        })),
        prompt_campanha: String(b.prompt_campanha || '').trim() || null,
        janela_inicio: Number(b.janela_inicio ?? 9), janela_fim: Number(b.janela_fim ?? 19),
        limite_diario: Number(b.limite_diario ?? 100),
        frequencia_dias: Math.max(0, Number(b.frequencia_dias ?? 30)),
        status: 'rascunho',
    };
    const { data, error } = await supabase.from('campanhas').insert(linha).select('*').single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true, campanha: data });
});

app.post('/api/campanhas/:campanhaId/iniciar', autenticarMiddleware, async (req, res) => {
    try {
        if (!(await campanhaDoUsuario(req.params.campanhaId, req.user.id))) return res.status(404).json({ error: 'Campanha não encontrada.' });
        const r = await _motorCampanhas().iniciarCampanha(req.params.campanhaId, req.user.id);
        res.json(r);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/campanhas/:campanhaId/pausar', autenticarMiddleware, async (req, res) => {
    try {
        if (!(await campanhaDoUsuario(req.params.campanhaId, req.user.id))) return res.status(404).json({ error: 'Campanha não encontrada.' });
        res.json(await _motorCampanhas().pausarPeloUsuario(req.params.campanhaId, req.user.id));
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.delete('/api/campanhas/:campanhaId', autenticarMiddleware, async (req, res) => {
    const c = await campanhaDoUsuario(req.params.campanhaId, req.user.id);
    if (!c) return res.status(404).json({ error: 'Campanha não encontrada.' });
    if (c.status !== 'rascunho') return res.status(400).json({ error: 'Só rascunhos podem ser excluídos (pause a campanha em vez disso).' });
    const { error } = await supabase.from('campanhas').delete().eq('id', c.id).eq('user_id', req.user.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
});

app.get('/api/campanhas/:campanhaId/metricas', autenticarMiddleware, async (req, res) => {
    try {
        if (!(await campanhaDoUsuario(req.params.campanhaId, req.user.id))) return res.status(404).json({ error: 'Campanha não encontrada.' });
        res.json({ ok: true, funil: await _motorCampanhas().metricas(req.params.campanhaId) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Contatos da campanha (quem respondeu/converteu primeiro) — pra agir rápido nos quentes.
app.get('/api/campanhas/:campanhaId/contatos', autenticarMiddleware, async (req, res) => {
    try {
        if (!(await campanhaDoUsuario(req.params.campanhaId, req.user.id))) return res.status(404).json({ error: 'Campanha não encontrada.' });
        const { data, error } = await supabase.from('campanha_contatos')
            .select('id, lead_id, status, passo, erro, ultimo_envio_at, respondeu_at, convertido_at, leads(name, dono, phone)')
            .eq('campanha_id', req.params.campanhaId)
            .in('status', ['respondeu', 'convertido', 'optout', 'falhou'])
            .order('respondeu_at', { ascending: false, nullsFirst: false }).limit(300);
        if (error) throw new Error(error.message);
        res.json({ ok: true, contatos: data || [] });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Conversão marcada pelo time (quando o fechamento aconteceu fora da conversa da IA).
app.post('/api/campanhas/:campanhaId/convertido', autenticarMiddleware, async (req, res) => {
    try {
        const { leadId } = req.body || {};
        if (!(await campanhaDoUsuario(req.params.campanhaId, req.user.id))) return res.status(404).json({ error: 'Campanha não encontrada.' });
        if (!(await ehDonoDoLead(leadId, req.user.id))) return res.status(403).json({ error: 'Acesso negado.' });
        const ok = await _motorCampanhas().marcarConvertido(leadId, req.params.campanhaId);
        res.json({ ok });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// 📇 Enriquece emails dos leads deste chip via WhatsApp Business Profile (usa o chip conectado).
// Fonte de alta confiança pra PME. Só grava email/website. Rodar em lotes (limite).
app.post('/api/instance/:instanceId/enrich-emails', autenticarMiddleware, async (req, res) => {
    const { instanceId } = req.params;
    if (!(await ehDonoDaInstancia(instanceId, req.user.id)))
        return res.status(403).json({ error: 'Acesso negado.' });
    if (!sdr?.enriquecerEmailsBusinessProfile)
        return res.status(503).json({ error: 'Motor SDR não inicializado.' });
    const limite = Math.min(parseInt(req.body?.limite) || 50, 300);
    try {
        const resultado = await sdr.enriquecerEmailsBusinessProfile(instanceId, limite);
        res.json({ ok: true, ...resultado });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 👁️ Preview do email ("Ver exemplo"): gera assunto+corpo com um lead fictício SEM enviar nada.
// Aceita campos do form no body pra prever edições ainda-não-salvas (email_prompt, owner_phone,
// email_website_url); o resto vem das regras salvas do chip.
app.post('/api/instance/:instanceId/preview-email', autenticarMiddleware, express.json(), async (req, res) => {
    const { instanceId } = req.params;
    if (!(await ehDonoDaInstancia(instanceId, req.user.id)))
        return res.status(403).json({ error: 'Acesso negado.' });
    try {
        const regras = (await db.getInstanceRules(instanceId)) || {};
        const pick = (campo) => (typeof req.body?.[campo] === 'string' ? req.body[campo] : regras[campo]);
        const instanceData = {
            ...regras,
            email_prompt: pick('email_prompt'),
            owner_phone: pick('owner_phone'),
            email_website_url: pick('email_website_url'),
        };
        const leadFake = { name: 'Empresa Exemplo Ltda', niche: instanceData.product_type || null, email: 'exemplo@empresa.com' };
        const copy = await emailService.gerarCopyOutbound(leadFake, instanceData);
        res.json({ ok: true, assunto: copy.assunto, corpo: copy.corpo });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/unpause-lead/:leadId', autenticarMiddleware, async (req, res) => {
    if (!sdr?.unpauseLead)
        return res.status(503).json({ error: 'Motor SDR não inicializado.' });
    const { leadId } = req.params;
    if (!(await ehDonoDoLead(leadId, req.user.id)))
        return res.status(403).json({ error: 'Acesso negado.' });
    try {
        const lead = await sdr.unpauseLead(leadId);
        res.json({ ok: true, lead });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/debug-chip/:instanceId', autenticarMiddleware, async (req, res) => {
    try {
        if (!sdr?.getDiagnosticoChip)
            return res.status(503).json({ error: 'Motor SDR não inicializado.' });

        if (!(await ehDonoDaInstancia(req.params.instanceId, req.user.id)))
            return res.status(403).json({ error: 'Acesso negado.' });

        const diagnostico = await sdr.getDiagnosticoChip(req.params.instanceId);
        const temProblema = Object.values(diagnostico.causas).some(Boolean);

        res.json({ ok: !temProblema, diagnostico });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================================
// 👤 CRIAÇÃO DE CONTA (ADMIN) — POST /api/admin/criar-conta
// ============================================================================
// Protegida por x-admin-secret. Usa service_role para chamar auth.admin.createUser,
// que cria o usuário sem precisar de confirmação de e-mail. Logo em seguida faz
// upsert explícito em public.profiles para contornar qualquer trigger ausente/defeituoso
// que causaria o erro "Database error creating new user".
// ----------------------------------------------------------------------------
app.post('/api/admin/criar-conta', adminLimiter, express.json(), async (req, res) => {
    try {
        // Guard: chave de master — define ADMIN_SECRET no Railway/env
        const secret = req.headers['x-admin-secret'];
        if (!secret || secret !== process.env.ADMIN_SECRET) {
            return res.status(403).json({ error: 'Acesso negado: x-admin-secret inválido.' });
        }

        const { email, password, nome_empresa, produto } = req.body;

        if (!email || !password) {
            return res.status(400).json({ error: 'Campos obrigatórios ausentes: email, password.' });
        }
        if (password.length < 8) {
            return res.status(400).json({ error: 'Senha precisa ter no mínimo 8 caracteres.' });
        }

        // 1. Criação do usuário no Supabase Auth via service_role (bypass de RLS + email confirm)
        const { data: authData, error: authError } = await supabase.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
        });

        if (authError) {
            // Loga o erro completo para diagnóstico — o campo authError.message normalmente
            // é genérico ("Database error creating new user") mas o .status e o .cause
            // revelam a causa real (trigger faltando coluna, FK violada, etc).
            console.error('[ADMIN] Falha ao criar usuário Auth:', {
                message: authError.message,
                status:  authError.status,
                cause:   authError.cause,
                raw:     JSON.stringify(authError),
            });
            return res.status(400).json({
                error:  authError.message,
                code:   authError.status,
                detail: authError.cause || 'Verifique se a tabela public.profiles tem todas as colunas esperadas pelo trigger handle_new_user (id, default_product_type, etc.) e se RLS não está bloqueando o INSERT do trigger.',
            });
        }

        const userId = authData.user.id;
        console.log(`✅ [ADMIN] Usuário Auth criado: ${email} → ${userId}`);

        // 2. Upsert explícito em public.profiles — tolera trigger já existente (onConflict: 'id')
        //    e garante que o perfil exista mesmo se o trigger estiver desabilitado/ausente.
        const { error: profileError } = await supabase.from('profiles').upsert({
            id:                   userId,
            default_company_name: nome_empresa || null,
            default_product_type: produto      || 'generico',
        }, { onConflict: 'id' });

        if (profileError) {
            console.error(`[ADMIN] Erro ao criar perfil para ${userId}:`, {
                message: profileError.message,
                code:    profileError.code,
                details: profileError.details,
                hint:    profileError.hint,
            });
            // Não faz rollback: usuário Auth foi criado com sucesso.
            // Perfil incompleto pode ser preenchido depois via settings.
            return res.status(207).json({
                ok:               false,
                user_id:          userId,
                email,
                aviso:            'Usuário criado no Auth, mas houve erro ao criar o perfil.',
                profile_error:    profileError.message,
                profile_hint:     profileError.hint,
            });
        }

        console.log(`✅ [ADMIN] Perfil criado para ${userId} (empresa: ${nome_empresa || '—'}, produto: ${produto || 'generico'})`);
        return res.status(201).json({ ok: true, user_id: userId, email });

    } catch (err) {
        console.error('[ADMIN] Falha crítica na rota de criação de conta:', err);
        return res.status(500).json({ error: 'Erro interno do servidor.', detail: err.message });
    }
});

// ============================================================================
// 📞 LIGAÇÕES DE VOZ IA — TwiML, status callback e disparo manual
// ============================================================================

// TwiML de conexão: o Twilio busca esta URL ao completar a chamada e recebe a
// instrução de abrir o Media Stream (áudio bidirecional) com nosso servidor.
app.all('/voice/twiml/:callId', (req, res) => {
    if (!voiceEngine) return res.status(503).send('Canal de voz não configurado.');
    const xml = voiceEngine.gerarTwiML(req.params.callId);
    if (!xml) return res.status(404).send('Chamada desconhecida.');
    res.type('text/xml').send(xml);
});

// Status callback do Twilio (form-encoded): initiated/ringing/answered/completed
// Quando a voz for ativada de fato, além de setar VOICE_WEBHOOK_SECRET, o token precisa
// ser incluído na URL de status_callback registrada no voiceEngine (senão o Twilio não o envia).
app.post('/voice/status/:callId', express.urlencoded({ extended: false }), async (req, res) => {
    try {
        if (!verificarWebhookSecret(req, 'VOICE_WEBHOOK_SECRET'))
            return res.status(403).send('não autorizado');
        if (voiceEngine) await voiceEngine.aoStatusCallback(req.params.callId, req.body);
    } catch (err) {
        console.error('❌ [VOICE STATUS] Erro:', err.message);
    }
    res.status(200).send('ok'); // sempre 200 pro Twilio não re-tentar
});

// Disparo manual do painel — mesmo formato de segurança do /api/send-message
app.post('/api/call-lead', autenticarMiddleware, async (req, res) => {
    try {
        if (!voiceEngine)
            return res.status(503).json({ success: false, error: "Canal de voz não configurado nesta build." });

        const { instanceId, leadId, force } = req.body;

        if (!instanceId || !leadId)
            return res.status(400).json({ success: false, error: "Faltam parâmetros obrigatórios (instanceId, leadId)." });

        // Verifica que o chip pertence ao usuário autenticado
        const instOwner = await db.getInstanceRules(instanceId);
        if (!instOwner || instOwner.user_id !== req.user.id)
            return res.status(403).json({ success: false, error: "Acesso negado." });

        console.log(`📞 [API] Ordem de ligação manual recebida para lead ${String(leadId).slice(0, 8)}`);
        const resultado = await voiceEngine.iniciarLigacao(instanceId, leadId, {
            trigger: 'manual',
            force: force === true,
        });

        return res.status(resultado.success ? 200 : 422).json(resultado);
    } catch (error) {
        console.error("❌ [API] Falha crítica na rota de ligação:", error);
        return res.status(500).json({ success: false, error: "Falha interna no servidor." });
    }
});

// 🌐 CHAT DO SITE (público): o widget do antix-ia.com conversa com a IA (persona Antix).
// Sem login (é o público do site). Protegido por rate-limit por IP + tetos dentro do sdr.
app.post('/api/web-chat', webChatLimiter, express.json(), async (req, res) => {
    try {
        if (!sdr?.responderWebChat) return res.status(503).json({ error: 'IA indisponível no momento.' });
        const { sessionId, message, visitorName, fbp, fbc } = req.body || {};
        // 📈 Match keys do Meta (CAPI): fbp/fbc vêm do widget (clique no anúncio); IP real atrás do
        // proxy do Railway via X-Forwarded-For. Sem trust proxy, req.ip viria errado.
        const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || null;
        const adAttrib = { fbp, fbc, ip, ua: req.headers['user-agent'] || null };
        const r = await sdr.responderWebChat({ sessionId, message, visitorName, adAttrib });
        if (!r?.ok) return res.status(400).json({ error: r?.motivo || 'falha' });
        return res.json({ reply: r.reply, handoff: !!r.handoff });
    } catch (err) {
        console.error('❌ [WEB-CHAT] Erro:', err.message);
        return res.status(500).json({ error: 'erro interno' });
    }
});

// 📊 TRACKING DO FUNIL DO SITE (público): o widget/site dispara eventos (pageview, chat_aberto,
// primeira_msg...) pra sabermos ONDE o lead some — o topo do funil que o backend não via.
// Fail-open: nunca quebra o site; se o insert falhar, responde 204 do mesmo jeito. Rate-limited.
const trackLimiter = rateLimit({
    windowMs: 60 * 1000, max: 60,   // generoso: 1 visitante dispara vários eventos
    standardHeaders: true, legacyHeaders: false, message: { ok: false },
});
app.post('/api/track', trackLimiter, express.json(), async (req, res) => {
    try {
        const b = req.body || {};
        const EVENTOS = ['pageview', 'chat_aberto', 'primeira_msg', 'qualificou', 'viu_horarios', 'agendou'];
        const event = String(b.event || '').slice(0, 40);
        if (!EVENTOS.includes(event)) return res.status(204).end();  // ignora evento desconhecido, sem erro
        const row = {
            session_id: b.sessionId ? String(b.sessionId).slice(0, 80) : null,
            event,
            path: b.path ? String(b.path).slice(0, 300) : null,
            referrer: b.referrer ? String(b.referrer).slice(0, 300) : null,
            utm_source: b.utm_source ? String(b.utm_source).slice(0, 80) : null,
            utm_campaign: b.utm_campaign ? String(b.utm_campaign).slice(0, 120) : null,
            user_agent: (req.headers['user-agent'] || '').slice(0, 300),
            meta: (b.meta && typeof b.meta === 'object') ? b.meta : {},
        };
        supabase.from('site_events').insert([row]).then(() => {}, () => {});  // fire-and-forget
        return res.status(204).end();
    } catch { return res.status(204).end(); }
});

// 📊 FUNIL DO SITE (autenticado): junta o topo (site_events: pageview/chat_aberto/primeira_msg)
// com o fundo (leads: qualificou/viu horários/agendou) e devolve as contagens + taxas. Mostra
// ONDE o lead some — do anúncio até o agendamento. Filtra os leads de teste (QA do operador).
const _RE_TESTE_WEB = /simtest|josiane|count_|e2e_|carlos_debug|patricia_|probe_|buildcheck|recov|smoke|triraw|ping_|ping2_|adal_|luis_|_fix_|_fix2|_dyn_|verif_|spin_|aceite_|horaex_|quinta_|math_|lucas_|josi_/i;
app.get('/api/metrics/funil', autenticarMiddleware, async (req, res) => {
    try {
        const dias = Math.min(Math.max(parseInt(req.query.dias, 10) || 7, 1), 90);
        const desde = new Date(Date.now() - dias * 864e5).toISOString();
        const uniq = (arr) => new Set(arr.filter(Boolean)).size;

        // Topo — eventos do site (pode vir vazio até o site novo deployar; aí só o fundo aparece)
        const { data: evs } = await supabase.from('site_events')
            .select('event, session_id').gte('created_at', desde).then(r => r, () => ({ data: [] }));
        const ev = evs || [];
        const pageviews   = ev.filter(e => e.event === 'pageview').length;
        const chatAberto  = uniq(ev.filter(e => e.event === 'chat_aberto').map(e => e.session_id));

        // Fundo — leads reais do site (exclui QA do operador)
        const { data: leads } = await supabase.from('leads')
            .select('whatsapp_id, current_stage, slots_propostos, gcal_event_id')
            .eq('first_touch_channel', 'web').gte('created_at', desde).then(r => r, () => ({ data: [] }));
        const reais = (leads || []).filter(l => !_RE_TESTE_WEB.test(l.whatsapp_id || ''));
        const conversas   = reais.length;                                                   // mandou 1ª msg (lead criado)
        const qualificou  = reais.filter(l => (l.current_stage || 0) >= 2).length;           // passou da acolhida
        const viuHorarios = reais.filter(l => (Array.isArray(l.slots_propostos) && l.slots_propostos.length) || l.gcal_event_id).length;
        const agendou     = reais.filter(l => !!l.gcal_event_id).length;                     // evento real criado

        const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : null);
        return res.json({
            dias,
            funil: [
                { etapa: 'Visitou o site',   valor: pageviews,   conv: null },
                { etapa: 'Abriu o chat',     valor: chatAberto,  conv: pct(chatAberto, pageviews) },
                { etapa: 'Mandou 1ª msg',    valor: conversas,   conv: pct(conversas, chatAberto || pageviews) },
                { etapa: 'Qualificou',       valor: qualificou,  conv: pct(qualificou, conversas) },
                { etapa: 'Viu horários',     valor: viuHorarios, conv: pct(viuHorarios, conversas) },
                { etapa: 'Agendou ✅',        valor: agendou,     conv: pct(agendou, conversas) },
            ],
            // taxa anúncio→agendamento (a métrica que importa pro pago), quando há tráfego medido
            visita_para_agendou: pct(agendou, pageviews),
        });
    } catch (err) {
        console.error('[METRICS] funil falhou:', err.message);
        return res.status(500).json({ error: 'erro' });
    }
});

// Entrega o Frontend (Sempre depois das rotas de API)
app.get(/.*/, (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'frontend', 'dist', 'index.html'));
});

    // ============================================================================
// 💬 ROTA DE DISPARO MANUAL (PAINEL FRONT-END -> WHATSAPP)
// ============================================================================
app.post('/api/send-message', autenticarMiddleware, async (req, res) => {
    try {
        const { instanceId, whatsappId, text } = req.body;

        if (!instanceId || !whatsappId || !text)
            return res.status(400).json({ success: false, error: "Faltam parâmetros obrigatórios." });

        if (!sdr || !sdr.enviarMensagemSDR)
            return res.status(500).json({ success: false, error: "Motor SDR não está pronto." });

        // Verifica que o chip pertence ao usuário autenticado
        const instOwner = await db.getInstanceRules(instanceId);
        if (!instOwner || instOwner.user_id !== req.user.id)
            return res.status(403).json({ success: false, error: "Acesso negado." });

        console.log(`📡 [API] Ordem de disparo manual recebida para: ${whatsappId}`);

        // 3. Chama a função que criamos no 4_sdr.js
        const resultado = await sdr.enviarMensagemSDR(instanceId, whatsappId, text);

        if (resultado.success) {
            return res.status(200).json(resultado);
        } else {
            return res.status(500).json(resultado);
        }

    } catch (error) {
        console.error("❌ [API] Falha crítica na rota de envio:", error);
        return res.status(500).json({ success: false, error: "Falha interna no servidor." });
    }
});

// 🔑 ESQUECI MINHA SENHA (pública). Gera o link de recuperação com a service key e envia o e-mail pelo
// Resend (domínio verificado) — o e-mail do Supabase nunca chegava. Resposta SEMPRE { ok: true }.
app.post('/api/auth/esqueci-senha', recuperarSenhaLimiter, express.json({ limit: '2kb' }), async (req, res) => {
    // Endereço do painel FIXO no servidor (APP_URL_PAINEL, senão o de produção). NUNCA derivar da requisição
    // (Host/Origin): daria pra forjar um link de redefinição apontando pra um site falso. Não usa
    // PUBLIC_BASE_URL de propósito (já apareceu apontando pra um host antigo).
    const base = process.env.APP_URL_PAINEL || 'https://antix.up.railway.app';
    const r = await solicitarRecuperacao({
        email: req.body?.email,
        baseUrl: base,
        supabase,
        enviarEmail: emailService.enviarEmailTransacional,
    });
    console.log(`🔑 [RECUPERAR-SENHA] pedido processado (enviado=${r.enviado}${r.motivo ? `, ${r.motivo}` : ''}).`);
    res.json({ ok: true });
});

// 👁️ ERROR-HANDLER GLOBAL do Express (4 args) — última linha de defesa: qualquer erro não
// tratado numa rota cai aqui, é REGISTRADO (visível no /api/health) e responde JSON seguro
// (nunca deixa a resposta pendurada). Deve vir DEPOIS de todas as rotas.
app.use((err, req, res, next) => {
    obs.registrarErro(`rota ${req.method} ${req.path}`, err);
    console.error(`❌ [ERRO-ROTA] ${req.method} ${req.path}:`, err.message);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'erro interno' });
});

// 👁️ Crashes do processo: sem estes handlers, uma exceção/rejeição solta derruba o servidor
// INTEIRO (todos os tenants) em silêncio. Aqui registramos + alertamos (Discord, com debounce
// de 5min pra não floodar) e mantemos o processo vivo — visibilidade sem downtime surpresa.
let _ultimoAlertaCrash = 0;
function _alertarCrash(origem, err) {
    obs.registrarErro(origem, err);
    console.error(`💥 [${origem}]`, err?.stack || err);
    const agora = Date.now();
    if (agora - _ultimoAlertaCrash > 300000) { // no máx 1 alerta a cada 5min
        _ultimoAlertaCrash = agora;
        enviarAlerta(`💥 *${origem}*`, String(err?.message || err).slice(0, 400), 16711680).catch(() => {});
    }
}
process.on('unhandledRejection', (reason) => _alertarCrash('unhandledRejection', reason));
process.on('uncaughtException', (err) => _alertarCrash('uncaughtException', err));

// LIGA O MOTOR (A última linha do sistema)
server.listen(PORT, () => {
    console.log(`\n🚀 SERVIDOR SDR RODANDO NA PORTA ${PORT}`);
});