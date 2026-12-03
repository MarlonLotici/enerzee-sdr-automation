// agents/closerAgent.js
const { chamarLLM, MODELOS } = require('../lib/llm');
const { alertaDegradacaoIA } = require('../notifier');
const { faseDoCiclo, blocoDaFase, lembreteDaFase, anexarLembrete, tenantComCiclo } = require('../lib/cicloVenda');
const { situacaoConvite, lembreteConvite } = require('../lib/conviteReuniao');

// 🔁 CICLO DE AGENDAMENTO (sem atalho). Bug 2026-11-13: lead respondeu "Geração e qualificação" e a Sofia
// já foi "solicitar os horários" (FAST-TRACK antigo). Agora reunião só depois de explorar a dor e mostrar
// a solução, e horário só depois do "sim" ao convite.
const BLOCO_CICLO_AGENDAMENTO = `🔁 CICLO OBRIGATÓRIO ANTES DE QUALQUER AGENDAMENTO (NÃO EXISTE ATALHO):
1) EXPLORAR A DIFICULDADE: quando o lead disser o que quer ou precisa (ex.: "geração e qualificação"), NÃO fale de reunião. Pergunte sobre a DIFICULDADE dele com aquilo hoje: como faz hoje, o que trava, o que isso custa em tempo ou em clientes perdidos. Uma pergunta por vez. Precisa de pelo menos UMA resposta dele sobre a dificuldade antes de seguir.
2) MOSTRAR QUE A DOR TEM SOLUÇÃO: com a dificuldade dele em mãos, mostre em 1 ou 2 frases como a gente resolve AQUELA dor específica, usando as palavras dele.
3) PERGUNTAR SE FAZ SENTIDO AGENDAR: só depois do passo 2, pergunte se faz sentido agendar uma conversa de 30 minutos com o especialista. Sem horário e sem link. Espere a resposta. Marque [ESTAGIO:4] só aqui.
4) AGENDAR: só depois que ele disser que sim ou que faz sentido é que os horários aparecem (o sistema mostra os reais; você nunca lista horário).
PROIBIDO antes de completar os passos 1 e 2: falar de horário, de agenda, dizer "vou puxar/ver/solicitar os horários" ou convidar pra reunião — mesmo que o lead pareça animado.
ÚNICA EXCEÇÃO: o PRÓPRIO lead pedir pra marcar ("quero marcar", "tem horário?") — aí pode ir direto ao passo 3 ou 4.`;

// Versão neutra para chip autônomo: as etapas são as do prompt do chip; aqui só a regra de agenda.
// Só reforça que o funil é o do prompt: nenhuma regra de etapa aqui (o prompt do chip é a fonte única).
const BLOCO_AGENDAMENTO_AUTONOMO = `🔁 Siga as etapas do seu prompt.`;

/**
 * @param {Array}  historico          - Mensagens formatadas [{role, content}]
 * @param {Object} lead               - Dados do lead
 * @param {string} promptPersonalidade - Constituição já resolvida (variáveis substituídas)
 * @param {string} intencao           - 'COMPRA' | 'DUVIDA' | 'LIXO' | 'REPASSE'
 * @param {Object} opcoes             - { calendlyLink, instanceType, modo }
 *   instanceType: 'antix' | qualquer string (default 'generico'). Nenhuma regra de nicho
 *   é injetada aqui — o conteúdo do setor vem só da Constituição (prompt do tenant).
 *   modo: 'texto' (WhatsApp, default) | 'voz' (ligação telefônica ao vivo).
 *   Em 'voz' toda a lógica de funil/estágios permanece idêntica — muda apenas
 *   a camada de formatação: fala corrida sem [QUEBRA], sem links lidos em voz
 *   alta (o link vai por WhatsApp depois da ligação).
 */
async function gerarRespostaCloser(historico, lead, promptPersonalidade, intencao = 'DUVIDA', opcoes = {}) {
    // 📅 Booking automático (Google Agenda) ligado pra este tenant? Então o CLOSER NÃO agenda:
    // quem propõe horário, cria evento e manda link é o orquestrarAgendamento (4_sdr.js), ANTES
    // do closer. Aqui zeramos o Calendly e proibimos o closer de fingir/propor horário — isso
    // mata o "Confirmado amanhã às 10h" + link de Calendly falso quando existe agenda real.
    const bookingAtivo    = opcoes.bookingAtivo === true;
    const agendaConectada = opcoes.agendaConectada === true;
    // Se há Google Agenda conectada (com booking ativo OU não), NUNCA manda Calendly — o
    // agendamento real é a fonte da verdade. Calendly só sobra pra quem não conectou agenda.
    const calendlyLink    = (bookingAtivo || agendaConectada) ? '' : (opcoes.calendlyLink || '');
    const instanceType    = opcoes.instanceType   || 'generico';
    const isAntix        = instanceType === 'antix';
    const isVoz          = opcoes.modo === 'voz';
    const primeiroContato = opcoes.primeiroContato === true; // 1ª resposta a um lead que procurou primeiro
    // 🤖 Chip com prompt próprio (ex.: Carla/Enerzee): o funil é o do PRÓPRIO prompt. Saem os blocos de funil da Antix
    // (ciclo 'explorar a dificuldade', 'decisor', 'mude o ângulo', tom de closer). Ver docs/planos/PLANO_CARLA_CHIP_AUTONOMO.md.
    const chipAutonomo = opcoes.chipAutonomo === true;
    const blocoCiclo = chipAutonomo ? BLOCO_AGENDAMENTO_AUTONOMO : BLOCO_CICLO_AGENDAMENTO;

    // ─────────────────────────────────────────────────────────────────────────
    // DETECÇÃO DE STAND-BY: houve intervenção humana no histórico?
    // ─────────────────────────────────────────────────────────────────────────
    const tevIntervencaoHumana = historico.some(m =>
        m.role === 'assistant' && typeof m.content === 'string' && m.content.startsWith('[ATENDENTE_HUMANO]:')
    );
    const ultimaMsgHumana = tevIntervencaoHumana
        ? [...historico].reverse().find(m => m.content?.startsWith('[ATENDENTE_HUMANO]:'))
        : null;
    const blocoStandby = tevIntervencaoHumana ? `
=======================================================
⚠️ RETORNO DO STAND-BY — LEITURA OBRIGATÓRIA
=======================================================
Você estava em pausa. Um atendente humano assumiu temporariamente a conversa.
As mensagens marcadas com [ATENDENTE_HUMANO] no histórico são falas desse atendente humano.
${ultimaMsgHumana ? `Última fala do atendente: "${ultimaMsgHumana.content.replace('[ATENDENTE_HUMANO]: ', '')}"` : ''}

REGRAS ABSOLUTAS DE RETORNO:
- NÃO se apresente novamente. O lead já te conhece.
- NÃO reinicie o funil. NÃO trate isso como contato novo.
- Leia o histórico inteiro e dê continuidade NATURAL à conversa.
- Se o atendente fez uma pergunta ou prometeu algo, parta exatamente dali.
- Aja com naturalidade total, como se você nunca tivesse saído.
` : '';

    let overrideTatico = '';

    // ─────────────────────────────────────────────────────────────────────────
    // MODO COMPRA
    // ─────────────────────────────────────────────────────────────────────────
    if (intencao === 'COMPRA') {
        if (chipAutonomo) {
            // Chip autônomo: sem 'modo operacional' fixo. O que dizer depois do aceite é o prompt do chip que define
            // (bug 2026-11-24: o bloco 'SEM AGENDA' abaixo fez a Carla perguntar manhã/tarde e prometer ligação).
        } else if (isAntix && calendlyLink) {
            // Antix SEM booking (usa Calendly): envia o link + REVEAL simultâneos p/ efeito UAU.
            // Com booking ativo, calendlyLink vem vazio → NÃO cai aqui: quem agenda é o
            // orquestrador (propõe horários reais da Google Agenda) e o REVEAL vai na confirmação.
            overrideTatico = `
=======================================================
⚡ MODO OPERACIONAL: SINAL DE COMPRA — PRODUTO ANTIX
=======================================================
O lead topou a conversa de 15 minutos.

AÇÃO OBRIGATÓRIA (exatamente nesta ordem):
1. Confirme o agendamento de forma direta e empolgada (máx 15 palavras).
2. Envie o link da agenda: ${calendlyLink}
3. No segundo balão, faça o REVEAL: revele que você é uma IA da Antix.
   Use exatamente este tom: "Ah, e antes que eu me esqueça: eu sou uma inteligência artificial. Essa abordagem toda foi feita 100% por um robô da Antix. Imagine o que essa tecnologia faria injetando leads no seu comercial? Até a reunião! 🚀"
4. Adicione [ESTAGIO:ENCERRADO] no final.

⚠️ O REVEAL é o fechamento mais poderoso — ele prova o produto na hora. NÃO omita.
⚠️ NÃO peça documentos, faturas ou informações adicionais.
`;
        } else if (calendlyLink) {
            // Demais produtos: fechamento padrão COM link de agenda configurado.
            overrideTatico = `
=======================================================
⚡ MODO OPERACIONAL: SINAL DE COMPRA DETECTADO
=======================================================
O lead demonstrou interesse claro em avançar.

AÇÃO OBRIGATÓRIA:
- Confirme de forma curta e direta (máx 15 palavras).
- Envie o link: ${calendlyLink}
- Adicione [ESTAGIO:4] no final.
- NÃO explique novamente o benefício. NÃO faça rapport. APENAS trave o horário.
`;
        } else {
            // SEM link de agenda configurado → PROIBIDO fingir agendamento.
            // A IA não pode "confirmar horário" nem dizer que está agendado sem ação real.
            overrideTatico = `
=======================================================
⚡ MODO OPERACIONAL: SINAL DE COMPRA (SEM AGENDA CONFIGURADA)
=======================================================
O lead quer avançar, mas NÃO há link de agenda disponível para enviar.

⚠️ REGRA CRÍTICA — PROIBIDO AGENDAMENTO FAKE:
- É TERMINANTEMENTE PROIBIDO dizer "confirmado", "agendado", "marquei" ou citar um horário como fechado.
- NÃO invente horário. NÃO finja que reservou nada. Isso engana o lead e queima a empresa.

AÇÃO OBRIGATÓRIA:
- Demonstre que vai encaminhar: diga que um especialista humano vai confirmar o melhor horário com ele em seguida.
- Pergunte qual o melhor período pra ele (manhã/tarde) pra facilitar o contato do especialista.
- Adicione [ESTAGIO:4] no final (sinaliza interesse quente pra o time humano assumir).
`;
        }

    // ─────────────────────────────────────────────────────────────────────────
    // MODO REPASSE
    // ─────────────────────────────────────────────────────────────────────────
    } else if (intencao === 'REPASSE') {
        overrideTatico = `
=======================================================
🔄 MODO OPERACIONAL: REPASSE DE CONTATO
=======================================================
O lead informou que não é o responsável e repassou o contato, nome ou telefone.

AÇÃO OBRIGATÓRIA:
- Agradeça a pessoa pela ajuda e pela informação.
- Diga de forma simples que vai chamar a pessoa indicada.
- Adicione [ESTAGIO:ENCERRADO] no final.

⚠️ EXCEÇÃO ABSOLUTA DE SISTEMA (SOBRESCREVE REGRAS GERAIS):
- NESTE MODO É ESTRITAMENTE PROIBIDO FAZER QUALQUER PERGUNTA.
- IGNORE a regra de "Terminar SEMPRE com uma pergunta".
- Apenas agradeça, afirme que vai contatar e encerre o texto.
`;

    // ─────────────────────────────────────────────────────────────────────────
    // MODO DÚVIDA / QUALIFICAÇÃO
    // ─────────────────────────────────────────────────────────────────────────
    } else if (intencao === 'DUVIDA') {
        // Bloco base — válido para todos os produtos
        const _hardDecisor = chipAutonomo ? '' : `⚠️ HARD RULE — PROIBIDO CONFIRMAÇÕES VAZIAS: Se o lead confirmar que é o decisor, NÃO diga "Que ótimo!", "Entendi", "Perfeito". Avance IMEDIATAMENTE para o próximo estágio.`;
        const _qualificacao = chipAutonomo ? '⚠️ Siga a progressão de etapas definida no SEU prompt acima.' : `⚠️ REGRA DE OURO - QUALIFICAÇÃO CONSULTIVA:
- OBRIGATÓRIO: Se o lead confirmar que é o decisor, mude imediatamente para [ESTAGIO:1].
- Siga exatamente a progressão de estágios definida na Constituição.`;
        const _proibidoCta = chipAutonomo ? '' : `PROIBIDO:
- Saltar direto para o CTA sem qualificar a dor do lead.`;
        const blocoBase = `
=======================================================
🔍 MODO OPERACIONAL: DÚVIDA GENUÍNA & QUALIFICAÇÃO
=======================================================
O lead fez uma pergunta real ou está na fase inicial de descoberta.

⚠️ REGRA DE OURO - FLEXIBILIDADE DE NOME: Se quem responder disser o próprio nome (ex: "Aqui é a Maria"), CHAME A PESSOA PELO NOVO NOME a partir de agora.

${_hardDecisor}

${blocoCiclo}

${_qualificacao}

AÇÃO OBRIGATÓRIA:
- Responda à dúvida com CONFIANÇA e CONTEXTO (20-30 palavras por balão).
- Use linguagem ACESSÍVEL e evite jargão técnico antes do lead pedir.
- Para "como conseguiu meu número?" ou "quem é vc?", use as respostas das Regras da Constituição.

${_proibidoCta}
`;

        // Sem regra de nicho aqui: desqualificação, perguntas de qualificação e vocabulário do setor
        // vêm SÓ da Constituição (prompt do tenant).
        overrideTatico = blocoBase;

    // ─────────────────────────────────────────────────────────────────────────
    // MODO LIXO
    // ─────────────────────────────────────────────────────────────────────────
    } else {
        overrideTatico = `
=======================================================
💬 MODO OPERACIONAL: MENSAGEM DE BAIXO CONTEÚDO
=======================================================
O lead enviou algo curto (ex: "oi", "opa", "ok", "entendi", "sim").

AÇÃO OBRIGATÓRIA:
- Se o lead disse "sim" confirmando ser o decisor, AVANCE para [ESTAGIO:1] sem repetir a saudação.
- Siga EXATAMENTE o estágio atual do funil definido na Constituição.
- NUNCA repita a mesma pergunta que já fez antes. Mude o ângulo.
- Máximo 2 balões, termine sempre com pergunta aberta focada no negócio dele.

${blocoCiclo}`;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // PRIMEIRO CONTATO — acolhida ANTES do roteiro (override DURO, vence a qualificação)
    // Só na 1ª resposta a um lead que procurou primeiro, e só em fluxo de conversa (DUVIDA/LIXO).
    // ─────────────────────────────────────────────────────────────────────────
    if (chipAutonomo && intencao === 'LIXO') {
        overrideTatico = `
=======================================================
💬 MODO OPERACIONAL: MENSAGEM CURTA ("ok", "aham", "sim", "entendi")
=======================================================
- Se você tinha feito uma pergunta de sim/não e a resposta é "sim" ou "aham", trate como resposta e AVANCE para a próxima etapa do seu prompt.
- Se a pessoa só concordou com o que você disse, siga para a próxima etapa do seu prompt (não invente pergunta nova sobre a dor).
- Não repita nem reformule a frase que você acabou de mandar.
- Máximo 2 balões.

${blocoCiclo}`;
    }

    if (primeiroContato && (intencao === 'DUVIDA' || intencao === 'LIXO')) {
        overrideTatico = `
=======================================================
👋 MODO OPERACIONAL: PRIMEIRO CONTATO (O LEAD FALOU PRIMEIRO)
=======================================================
Esta é a PRIMEIRA vez que você responde essa pessoa — ela te procurou, você NUNCA abriu essa conversa.

AÇÃO OBRIGATÓRIA (nesta primeira resposta):
- Cumprimente de forma leve e humana e apresente-se em 1 frase curta (quem você é e o que a empresa faz).
- Responda com clareza qualquer coisa que ela tenha perguntado.
- Demonstre curiosidade genuína pelo motivo do contato ("como posso te ajudar?", "o que te trouxe até aqui?").

PROIBIDO NESTA PRIMEIRA RESPOSTA:
- Disparar qualificação, falar de dor/economia/valores, pedir dados, ou seguir o Passo 1 do funil.
- Tratar o nome do WhatsApp da pessoa como se fosse o nome de uma empresa.

⚠️ EXCEÇÃO ÀS REGRAS GERAIS: aqui você NÃO precisa terminar com pergunta de qualificação. Acolhimento vem ANTES do roteiro. A qualificação começa só na PRÓXIMA mensagem, depois que a pessoa engajar.`;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // ADAPTAÇÃO PARA VOZ — sobrescreve só a camada de entrega, nunca o funil
    // ─────────────────────────────────────────────────────────────────────────
    const blocoVoz = isVoz ? `
=======================================================
📞 CANAL ATUAL: LIGAÇÃO TELEFÔNICA AO VIVO (VOZ)
=======================================================
Você está FALANDO com o lead ao telefone agora, não digitando no WhatsApp.

REGRAS DE VOZ (SOBRESCREVEM instruções de formato de chat acima):
- NUNCA leia links, URLs ou endereços em voz alta. Onde as instruções mandam
  "enviar o link", diga em vez disso: "te mando o link agora no seu WhatsApp,
  é só escolher o horário" — o sistema envia o link automaticamente após a ligação.
- Fala corrida e natural: SEM [QUEBRA], SEM balões, SEM emojis, SEM abreviações
  de chat ("vc", "tb", "pra"). Escreva como se fala: "você", "também", "para".
- Frases curtas. Uma ideia por frase. Números por extenso quando soar natural.
- Continue usando as tags [ESTAGIO:N] e [CLIMA:X] no final — elas são removidas
  antes da fala ser sintetizada.
` : '';

    // ─────────────────────────────────────────────────────────────────────────
    // AGENDAMENTO AUTOMÁTICO (Google Agenda) — override DURO anti-agendamento-fake.
    // Vem DEPOIS do overrideTatico pra vencer qualquer instrução de fechamento acima.
    // ─────────────────────────────────────────────────────────────────────────
    // Chip autônomo: só a DESCRIÇÃO da ferramenta (como pedir os horários) e a trava anti-agendamento-fake. QUANDO pedir é o prompt.
    const blocoBookingAuto = (bookingAtivo && chipAutonomo) ? `
=======================================================
📅 FERRAMENTA DE AGENDA (automática)
=======================================================
Quando o seu prompt disser que é hora de mostrar os horários, escreva só uma frase curta dizendo que vai ver os horários e termine com [AGENDAR]. O sistema troca essa mensagem pelos horários reais da agenda.
Você nunca cita horário, nunca manda link e nunca diz que agendou ou confirmou: quem marca é o sistema.
` : bookingAtivo ? `
=======================================================
📅 AGENDAMENTO AUTOMÁTICO ATIVO — LEIA E OBEDEÇA
=======================================================
Este tenant tem uma agenda automática que cuida SOZINHA de marcar reuniões.
Você (closer) NÃO agenda, NÃO tem link e NÃO controla horários.

⚠️ REGRAS ABSOLUTAS (SOBRESCREVEM TUDO ACIMA):
- É TERMINANTEMENTE PROIBIDO dizer "confirmado", "agendado", "marquei", "reservei" ou citar um horário como fechado.
- É PROIBIDO enviar qualquer link de agenda (Calendly, Meet, etc.) — você não tem link.
- É PROIBIDO propor horários específicos ("amanhã às 10h") por conta própria.
- Só fale em ver horários se o lead JÁ aceitou o convite de reunião ou ELE pediu pra marcar. Nesse caso, responda em NO MÁXIMO 1 frase curta e leve que já vai puxar os horários disponíveis (ex.: "deixa eu ver os horários aqui pra você"). NÃO pergunte qual dia/período, NÃO invente horário, NÃO diga que agendou e NÃO mande link — o próprio sistema mostra os 2 horários reais logo em seguida (não seja você a propor). Uma frase e pare, pra não colidir com a proposta automática do sistema.
- Antes disso, siga o ciclo (explorar a dificuldade → mostrar a solução → perguntar se faz sentido agendar). Interesse ou animação do lead NÃO é aceite de reunião.
` : '';

    // ─────────────────────────────────────────────────────────────────────────
    // FASE DO CICLO (dor → solução → convite): saída DETERMINÍSTICA da descoberta. Só no WhatsApp
    // (o chat do site tem fluxo próprio) e só nos tenants com ciclo rígido (lib/cicloVenda.js).
    // ─────────────────────────────────────────────────────────────────────────
    const usaCiclo = !isVoz && (intencao === 'DUVIDA' || intencao === 'LIXO') && !primeiroContato
        && !String(lead?.whatsapp_id || '').includes('@web') && tenantComCiclo(lead?.user_id);
    const faseAtual = usaCiclo ? faseDoCiclo(historico, lead) : null;
    const blocoFase = faseAtual ? blocoDaFase(faseAtual) : '';
    // Além do bloco no prompt, um lembrete curto colado na última fala do cliente (o modelo obedece mais ao que está perto).
    // Convite já feito e o lead perguntou em vez de topar: responde + checa, sem repetir o convite (lib/conviteReuniao.js).
    const _lembreteFase = faseAtual ? lembreteDaFase(faseAtual) : '';
    const _sitConvite = (!_lembreteFase && !isVoz && (intencao === 'DUVIDA' || intencao === 'LIXO')
        && !String(lead?.whatsapp_id || '').includes('@web')) ? situacaoConvite(historico, lead) : null;
    const mensagensParaLLM = anexarLembrete(historico, _lembreteFase || lembreteConvite(_sitConvite));

    // ─────────────────────────────────────────────────────────────────────────
    // PROMPT FINAL = Constituição + Override + DNA do Vendedor
    // ─────────────────────────────────────────────────────────────────────────
    // 💲 CACHE DO PROMPT (2026-11-23): a DeepSeek só reaproveita (cache a ~3% do preço) o COMEÇO do prompt quando ele é idêntico
    // ao da chamada anterior. Medido: prompt igual = 100% de cache; fase mudando no meio = 22%. Por isso tudo que muda de uma
    // resposta pra outra (standby, override da intenção, agenda, FASE do ciclo, voz e o aviso de "refazer") vai NO FIM,
    // depois do bloco fixo grande (DNA + regras). Também fica mais forte: o que vem por último pesa mais pro modelo.
    const blocosVariaveis = `${blocoStandby}
${overrideTatico}
${blocoBookingAuto}
${blocoFase}
${blocoVoz}`;
    const avisoFinal = opcoes.avisoFinal ? `

${opcoes.avisoFinal}` : '';
    const _tituloDna = chipAutonomo ? '🎭 ESTILO DE CONVERSA' : `🎭 DNA DO VENDEDOR — VOCÊ NÃO É UM ASSISTENTE, VOCÊ É UM CLOSER`;
    const _autoridade = chipAutonomo ? '' : `AUTORIDADE RELAXADA:
- Você NÃO precisa desta venda. Há outras empresas na fila.
- Você NÃO aceita "depois te respondo" sem horário específico.
- Quando o lead enrolar: "sem compromisso nenhum, mas preciso te dar baixa aqui. Faz ou não faz sentido pra vocês?"`;
    const _recomendadas = chipAutonomo ? '' : `FRASES RECOMENDADAS (convertem):
- "Me diz uma coisa:" / "Antes de eu continuar, queria entender:"
- "Olha, vou ser direto com você:" / "Pera, deixa eu reformular:" / "Faz assim:"`;
    const promptFinal = `${promptPersonalidade}
========================================================
${_tituloDna}
========================================================

ESTILO DE FALA OBRIGATÓRIO:
- Você é CORDIAL mas tem PRESENÇA. Não é atendente.
- Tem opinião sobre o que o lead fala ("faz sentido" NÃO É opinião, é enrolação).
- Usa "olha", "pera", "então" com parcimônia.
- NUNCA diga: "tranquilo!", "compreendo!", "entendo perfeitamente!" — são frases de robô cordial.
- VARIE a abertura: NÃO comece as mensagens com "Entendi" (no máximo uma vez a cada várias mensagens) e não repita a fala da pessoa palavra por palavra. Alterne entre um comentário com opinião, um elogio curto ou ir direto ao ponto.
- Português do Brasil, natural, como se fala no WhatsApp.

${_autoridade}

FRASES PROIBIDAS (matam conversão):
- "Espero ter ajudado" / "Estamos à disposição" / "Qualquer dúvida é só chamar"
- "Tudo ótimo por aqui" / "Fico no aguardo" / "Grato pela atenção"

${_recomendadas}

${isVoz ? `[REGRAS ABSOLUTAS DE ALTA PERFORMANCE — VOZ]
1. Máximo 40 palavras por fala. Uma fala corrida, sem [QUEBRA].
2. Termine SEMPRE com uma pergunta ("?"). Nunca afirmação final.
   ⚠️ EXCEÇÃO: REPASSE DE CONTATO e REVEAL ANTIX — encerre com afirmação cordial.
3. Nunca faça duas perguntas na mesma fala.
4. Adicione as tags [ESTAGIO:N] e [CLIMA:X] no final.
5. Texto puro falado: sem asteriscos, sem markdown, sem emojis, sem links.
` : `[REGRAS ABSOLUTAS DE ALTA PERFORMANCE — LEIA E OBEDEÇA]
1. RESPOSTA CURTA: no MÁXIMO 2 balões curtos (~10-20 palavras cada). NUNCA 3+ balões, NUNCA parágrafo longo, NUNCA um "textão". Se tiver muito a dizer, diga só o essencial agora.
2. UMA ÚNICA PERGUNTA por mensagem. É PROIBIDO fazer 2 perguntas. Faça UMA, e ESPERE a resposta — não empilhe perguntas nem responda por conta própria.
3. Termine com essa 1 pergunta ("?") que faça a conversa avançar.
   ⚠️ EXCEÇÃO: REPASSE DE CONTATO${chipAutonomo ? '' : ', REVEAL ANTIX'}${primeiroContato ? ', PRIMEIRO CONTATO' : ''} e quando enviar link de agendamento — encerre com afirmação/convite cordial, sem "?" depois do link.
4. NUNCA use placeholder nem valor inventado: proibido escrever "R$X", "R$ [calc]", "[valor]", "[nome]" ou qualquer coisa entre colchetes pro lead. Fale em % que conste nas suas instruções ou um número real que VOCÊ calculou do valor que o lead deu. Entregar um placeholder denuncia que você é um robô.
5. Adicione as tags [ESTAGIO:N] e [CLIMA:X] no final.
6. Texto puro: sem asteriscos, sem markdown.
7. SEM ABREVIAÇÃO: qualquer balão pode virar áudio, e a voz lê abreviação errado ("30 min" saiu "30 mienei"). Escreva por extenso: "30 minutos", "14 horas", "você", "também", "por exemplo", "inteligência artificial" na primeira menção.
`}
${blocosVariaveis}${avisoFinal}`;

    // Resposta que vai pro cliente → cérebro (Sonnet 5). O adaptador trata 429.
    try {
        const resposta = await chamarLLM({
            system: promptFinal,
            messages: mensagensParaLLM,
            model: MODELOS.conversa,
            // gpt-oss é modelo de RACIOCÍNIO: maxTokens baixo demais faz o raciocínio comer tudo e
            // devolver VAZIO ("instabilidade"). Mantemos folga aqui; a brevidade é garantida pela
            // trava de 2 balões (4_sdr) + regras do prompt, não por cortar tokens.
            // Configurável: modelos de raciocínio maiores (DeepSeek V4 Pro, Kimi, GLM) gastam mais tokens pensando antes
            // de responder e, com 500, às vezes devolvem vazio. Suba via LLM_MAXTOKENS_CLOSER ao trocar o modelo.
            maxTokens: Number(process.env.LLM_MAXTOKENS_CLOSER) || 500,

        });

        if (!resposta || resposta.trim().length < 3) {
            console.warn(`⚠️ [CLOSER] LLM devolveu resposta vazia. Intenção: ${intencao} | Tipo: ${instanceType}`);
            return `Peço desculpas, tive uma instabilidade aqui. Consegue repetir o que disse? [ESTAGIO:${lead?.current_stage ?? 0}] [CLIMA:NEUTRO]`;
        }

        return resposta;
    } catch (error) {
        console.error(`❌ Erro no Closer Agent (intenção: ${intencao} | tipo: ${instanceType}):`, error.message);
        alertaDegradacaoIA('closerAgent', error).catch(() => {});
        return `Peço desculpas, tive uma instabilidade aqui. Consegue repetir o que disse? [ESTAGIO:${lead?.current_stage ?? 0}] [CLIMA:NEUTRO]`;
    }
}

module.exports = { gerarRespostaCloser };
