// Abordagens: leads para quem alguém da equipe enviou mensagem de chat, por dia
// e por pessoa. Parte dos eventos de mensagem do Kommo (ver mensagens.js): conta
// só as mensagens enviadas por uma pessoa (com autor); as sem autor são de robô,
// de automação ou, se a equipe fala pelo celular, de número compartilhado.
// Funções puras, testadas em test/abordagens.test.js.

import { mensagensDosEventos } from "./mensagens.js";

const FORMATO_DO_DIA = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Recife", year: "numeric", month: "2-digit", day: "2-digit" });

// Dia (AAAA-MM-DD) em que o instante cai, no horário de Recife.
export const diaDeRecife = (ts) => FORMATO_DO_DIA.format(new Date(Number(ts) * 1000));

const AVANCARAM = new Set(["AGENDADO", "REMARCACAO", "REUNIAO_REALIZADA", "PROTOCOLO_FARMER", "REAQUECIMENTO", "FECHADO"]);

// Jeitos de pedir ao Kommo os eventos de mensagem enviada, do mais específico ao
// mais parecido com o da rota "sem resposta". Usa o primeiro que devolver algum
// evento: se o Kommo não aceitar um filtro (só o tipo "enviada", a data final), o
// resultado vem vazio, sem erro, e o painel mostraria zero abordagens.
export const VARIANTES_DA_CONSULTA = [
  { nome: "só enviadas", montar: ({ desdeTs, ateTs }) => ({ desdeTs, ateTs, tipos: "outgoing_chat_message" }) },
  { nome: "enviadas e recebidas", montar: ({ desdeTs, ateTs }) => ({ desdeTs, ateTs }) },
  { nome: "sem data final", montar: ({ desdeTs }) => ({ desdeTs }) },
];

// buscar(entidade, consulta) -> eventos. Devolve os eventos do lead e do contato
// da primeira variante que trouxer algum, e o nome dela (ou da última, se nenhuma).
export async function eventosDeMensagemComAlternativas(buscar, { desdeTs, ateTs }) {
  let ultimo = { doLead: [], doContato: [], variante: null };
  for (const v of VARIANTES_DA_CONSULTA) {
    const consulta = v.montar({ desdeTs, ateTs });
    const [doLead, doContato] = await Promise.all([buscar("leads", consulta), buscar("contacts", consulta)]);
    ultimo = { doLead, doContato, variante: v.nome };
    if (doLead.length + doContato.length > 0) return ultimo;
  }
  return ultimo;
}

// Acha o lead de um evento de mensagem. Tenta, nesta ordem: o id da entidade do
// evento (lead ou contato, conforme o tipo dele), o lead indicado dentro da
// própria mensagem (element_id) e o contato indicado nela (contact_id).
// origem: "leads" ou "contacts", a consulta de onde o evento veio, usada quando
// o evento não diz o tipo da entidade. Devolve também qual caminho casou.
export function localizarLeadDoEvento(ev, origem, leadsPorId, leadDoContato) {
  const msg = ev.value_after?.[0]?.message || {};
  const tipo = String(ev.entity_type || "");
  const ehContato = tipo ? tipo.startsWith("contact") : origem === "contacts";
  const tentativas = [
    ["entity_id", ehContato ? leadDoContato.get(String(ev.entity_id)) : leadsPorId.get(String(ev.entity_id))],
  ];
  if (msg.element_id && (msg.element_type == null || Number(msg.element_type) === 2)) tentativas.push(["element_id", leadsPorId.get(String(msg.element_id))]);
  if (msg.contact_id) tentativas.push(["contact_id", leadDoContato.get(String(msg.contact_id))]);
  for (const [chave, lead] of tentativas) if (lead) return { lead, chave };
  return { lead: null, chave: null };
}

// O que um evento traz, em poucas linhas, para o diagnóstico (sem texto de conversa).
export function resumoDoEvento(ev) {
  const msg = ev.value_after?.[0]?.message || {};
  return {
    tipo: ev.type,
    entity_type: ev.entity_type ?? null,
    entity_id: ev.entity_id ?? null,
    created_by: ev.created_by ?? null,
    mensagem: { id: msg.id ?? null, talk_id: msg.talk_id ?? null, contact_id: msg.contact_id ?? null, element_id: msg.element_id ?? null, element_type: msg.element_type ?? null, origem: msg.origin ?? null },
  };
}

// Distância, em segundos, do registro mais próximo de uma lista ordenada de
// instantes; null se a lista estiver vazia ou não existir.
export function distanciaAoMaisProximo(ordenados, t) {
  if (!ordenados?.length) return null;
  let a = 0;
  let b = ordenados.length;
  while (a < b) {
    const meio = (a + b) >> 1;
    if (ordenados[meio] < t) a = meio + 1;
    else b = meio;
  }
  const depois = a < ordenados.length ? Math.abs(ordenados[a] - t) : Infinity;
  const antes = a > 0 ? Math.abs(t - ordenados[a - 1]) : Infinity;
  return Math.min(antes, depois);
}

const FAIXAS_DE_DISTANCIA = [[5, "ate5s"], [30, "ate30s"], [120, "ate2min"], [600, "ate10min"]];
const faixaDaDistancia = (d) => (d === null ? "semRastro" : FAIXAS_DE_DISTANCIA.find(([limite]) => d <= limite)?.[1] || "mais10min");

// Onde o lead está hoje, em três grupos: já agendou (ou foi além), foi
// desqualificado ou segue em andamento.
export function situacaoDoLead(etapa) {
  if (etapa === "DESQUALIFICADO") return "desqualificado";
  return AVANCARAM.has(etapa) ? "agendou" : "andamento";
}

// eventosPorLead: Map(idDoLead -> eventos de mensagem enviada do lead e do contato).
// Um lead conta uma vez por dia e por pessoa, qualquer que seja o número de
// mensagens, e mesmo que tenha sido abordado em outros dias.
// rastrosPorLead: Map(idDoLead -> instantes ordenados em que a automação mexeu num
// campo do lead). Com ele, a mensagem sem autor enviada a até janelaSeg de um
// desses instantes é da automação; a que não tem rastro por perto é tratada como
// de uma pessoa falando pelo celular (estimativa). Sem rastro nenhum no período,
// não há como separar e as mensagens sem autor ficam juntas.
export function abordagensDosEventos({ eventosPorLead, leadsPorId, deTs, ateTs, nomesDosUsuarios = new Map(), rastrosPorLead = new Map(), janelaSeg = 120 }) {
  const registros = []; // um por lead, dia e pessoa
  const registrosSemAutor = []; // um por lead e dia, das mensagens sem autor
  const registrosAutomacao = []; // idem, das que têm o rastro da automação por perto
  const registrosManual = []; // idem, das sem autor e sem rastro (provável celular)
  const separa = [...rastrosPorLead.values()].some((lista) => lista.length > 0);
  const distribuicao = { ate5s: 0, ate30s: 0, ate2min: 0, ate10min: 0, mais10min: 0, semRastro: 0 };
  let mensagensSemAutor = 0;
  const leadsSemAutor = new Set();
  for (const [leadId, eventos] of eventosPorLead) {
    if (!leadsPorId.get(String(leadId))) continue;
    const agrupadas = new Map();
    const semAutorDoLead = new Map();
    const automacaoDoLead = new Map();
    const manualDoLead = new Map();
    const somarNoDia = (mapa, dia) => {
      const x = mapa.get(dia) || { leadId: String(leadId), dia, mensagens: 0 };
      x.mensagens++;
      mapa.set(dia, x);
    };
    for (const m of mensagensDosEventos(eventos, nomesDosUsuarios)) {
      if (m.direcao !== "enviada" || m.ts < deTs || m.ts > ateTs) continue;
      if (!m.daEquipe) {
        mensagensSemAutor++;
        leadsSemAutor.add(String(leadId));
        const diaSemAutor = diaDeRecife(m.ts);
        somarNoDia(semAutorDoLead, diaSemAutor);
        const distancia = distanciaAoMaisProximo(rastrosPorLead.get(String(leadId)), m.ts);
        distribuicao[faixaDaDistancia(distancia)]++;
        if (separa) somarNoDia(distancia !== null && distancia <= janelaSeg ? automacaoDoLead : manualDoLead, diaSemAutor);
        continue;
      }
      const dia = diaDeRecife(m.ts);
      const chave = `${dia}|${m.autor}`;
      const r = agrupadas.get(chave) || { leadId: String(leadId), dia, pessoa: m.autor, mensagens: 0 };
      r.mensagens++;
      agrupadas.set(chave, r);
    }
    registros.push(...agrupadas.values());
    registrosSemAutor.push(...semAutorDoLead.values());
    registrosAutomacao.push(...automacaoDoLead.values());
    registrosManual.push(...manualDoLead.values());
  }
  const porDiaELead = (a, b) => a.dia.localeCompare(b.dia) || a.leadId.localeCompare(b.leadId);
  registrosSemAutor.sort(porDiaELead);
  registrosAutomacao.sort(porDiaELead);
  registrosManual.sort(porDiaELead);
  registros.sort((a, b) => a.dia.localeCompare(b.dia) || a.pessoa.localeCompare(b.pessoa, "pt-BR") || a.leadId.localeCompare(b.leadId));

  const somar = (chaveDe) => {
    const grupos = new Map();
    for (const r of registros) {
      const k = chaveDe(r);
      const g = grupos.get(k) || { leads: new Set(), mensagens: 0 };
      g.leads.add(r.leadId);
      g.mensagens += r.mensagens;
      grupos.set(k, g);
    }
    return grupos;
  };
  const dias = [...somar((r) => r.dia)].map(([dia, g]) => ({ dia, leads: g.leads.size, mensagens: g.mensagens }));
  const pessoas = [...somar((r) => r.pessoa)]
    .map(([nome, g]) => ({ nome, leads: g.leads.size, mensagens: g.mensagens }))
    .sort((a, b) => b.leads - a.leads || a.nome.localeCompare(b.nome, "pt-BR"));

  const abordados = new Set(registros.map((r) => r.leadId));
  const leads = {};
  // Os leads dos dois grupos (com autor e sem autor), para a campanha e a etapa.
  for (const id of new Set([...abordados, ...registrosSemAutor.map((r) => r.leadId)])) {  // os três grupos, sem repetir
    const l = leadsPorId.get(id);
    leads[id] = { id: l.id, nome: l.nome, telefone: l.telefone, campanha: l.campanha, sdr: l.responsaveis?.sdr || "", etapa: l.etapa, situacao: situacaoDoLead(l.etapa), marcaPre: l.marcaPre || "" };
  }
  return {
    total: abordados.size,
    mensagens: registros.reduce((s, r) => s + r.mensagens, 0),
    semAutor: { mensagens: mensagensSemAutor, leads: leadsSemAutor.size },
    // Por lead e dia: mensagens enviadas sem autor (robô, automação ou celular).
    semAutorRegistros: registrosSemAutor,
    // As mesmas mensagens sem autor, separadas (só se houve rastro da automação).
    automacaoRegistros: registrosAutomacao,
    manualRegistros: registrosManual,
    classificacao: { funcionou: separa, janelaSeg, distribuicao },
    pessoas,
    dias,
    registros,
    leads,
  };
}
