// API do Hub Comercial do Núcleo de Saúde.
//
// Consulta o Kommo, calcula os indicadores e os entrega ao painel. Todas as
// rotas /api exigem o token definido em API_TOKEN. O painel não chama este
// servidor diretamente: quem chama é o Worker do Cloudflare, que acrescenta o
// token depois que o usuário passou pelo Cloudflare Access.

import "dotenv/config";
import express from "express";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";

import {
  CAMPANHAS,
  ETAPAS,
  ETAPA_POR_CHAVE,
  FUSO_HORARIO,
  METAS_MENSAIS,
  TAXAS_DE_REFERENCIA,
  ETAPAS_REUNIAO_REALIZADA,
  CAMPANHAS_SEM_RASTREIO_DE_ANUNCIO,
  ROTULO_SEM_RASTREIO_DE_ANUNCIO,
  MOTIVOS_SEM_INTERESSE,
  CAMPOS,
  RESPONSAVEIS,
  AGENDA,
  FUNIS_VIGIADOS,
  CAMPOS_DE_AUTOMACAO,
} from "./config.js";
import * as kommo from "./kommo.js";
import * as google from "./google.js";
import { mensagensDosEventos, resumirMensagens } from "./mensagens.js";
import { eventosDeMensagemComAlternativas, abordagensDosEventos, localizarLeadDoEvento, resumoDoEvento } from "./abordagens.js";
import { filtrarLeadsSemAbordagem, marcarLeadsAbordadosPorEventos } from "./sem-abordagem.js";
import { montarMapeamento, nomeDaEtapa, resolverEtapa } from "./mapeamento.js";
import { nomeOficialDoResponsavel, numeroDoTexto, normalizarLeads, normalizarEvento, aplicarCorrecoes, idsCorrigidosParaDentroDoPeriodo, aplicarDatasDeCriacao, extrairNome, extrairTelefone, chaveDoTelefone, camposDeOrigemEquivalentes } from "./leads.js";
import { diasDeCalendario, calcularEscopo, etapasParaInterface, reunioesDoLead } from "./metricas.js";
import * as armazenamento from "./armazenamento.js";
import { situacaoDeHoje, analisarTrafego, consolidarLeads, agruparEComputar, agruparPorCampanhaDoNucleo, mesclarCusto, combinarSemanas, compararSemanas, associarGastoDoMeta, associarInvestimentoPorCampanha } from "./trafego.js";
import { metaConfigurado, buscarGastoDoMeta } from "./meta.js";
import { getLocalizacao } from "./localizacao.js";
import { analisarPreQualificacao, marcarPreQualificados } from "./prequalificacao.js";
import { marcarMesmaPessoaEmOutrasCampanhas } from "./leads.js";

const ETAPAS_ANTES_DA_REUNIAO = new Set(["CONTATO_INICIAL", "CONTATO_INICIADO", "EM_QUALIFICACAO", "LEAD_QUALIFICADO", "EM_AGENDAMENTO"]);
const ETAPAS_DEPOIS_DA_REUNIAO = new Set(["REUNIAO_REALIZADA", "PROTOCOLO_FARMER", "FECHADO"]);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3001;
const MODO_LOCAL = process.env.MODO_LOCAL === "true";
const API_TOKEN = process.env.API_TOKEN || "";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "100kb" }));

// --- Controle de acesso ---------------------------------------------------

function tokensIguais(recebido, esperado) {
  const a = crypto.createHash("sha256").update(String(recebido)).digest();
  const b = crypto.createHash("sha256").update(String(esperado)).digest();
  return crypto.timingSafeEqual(a, b);
}

app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (MODO_LOCAL) return next();
  if (!API_TOKEN) {
    // Sem token configurado o servidor não atende a API. Liberar o acesso
    // nessa situação exporia os dados dos leads.
    return res.status(503).json({ error: "Servidor sem API_TOKEN configurado." });
  }
  const recebido = req.get("x-api-token");
  if (!recebido || !tokensIguais(recebido, API_TOKEN)) {
    return res.status(401).json({ error: "Acesso não autorizado." });
  }
  next();
});

// --- Dados do Kommo, com cache curto em memória ----------------------------

const CACHE_FUNIS_MS = 15 * 60 * 1000;
const CACHE_DADOS_MS = 30 * 1000;
let cacheMapeamento = null; // { em, valor, funis }
const cacheDados = new Map(); // "de:ate" -> { em, promessa }

async function obterMapeamento() {
  if (cacheMapeamento && Date.now() - cacheMapeamento.em < CACHE_FUNIS_MS) return cacheMapeamento;
  const funis = await kommo.listarFunis();
  cacheMapeamento = { em: Date.now(), valor: montarMapeamento(funis), funis };
  return cacheMapeamento;
}

// Leads dos três funis e mudanças de etapa do período.
// Leads dos três funis. A consulta é a mais pesada e não depende do período,
// por isso tem cache próprio, compartilhado entre os períodos consultados.
let cacheLeads = null; // { em, promessa }
// Últimos leads carregados, mesmo com o cache vencido ou descartado. Servem só
// para sugerir nomes de responsáveis ao abrir a ficha, sem esperar nova consulta.
let leadsConhecidos = [];

function obterLeads() {
  if (cacheLeads && Date.now() - cacheLeads.em < CACHE_DADOS_MS) return cacheLeads.promessa;
  const promessa = (async () => {
    const { valor: mapeamento } = await obterMapeamento();
    if (!mapeamento.idsDosFunis.length) return { mapeamento, leads: [] };
    const leadsBrutos = await kommo.listarLeadsDosFunis(mapeamento.idsDosFunis);
    const idsDeContatos = leadsBrutos.map((l) => l._embedded?.contacts?.[0]?.id).filter(Boolean);
    const [contatosPorId, reunioes, datasDeCriacao, definicoes] = await Promise.all([
      kommo.listarContatosPorIds(idsDeContatos),
      armazenamento.lerReunioesDoPainel().catch(() => ({})),
      armazenamento.lerDatasDeCriacao().catch(() => ({})),
      // Sem a lista de campos da conta, o painel segue só com o que está em config.js.
      camposDaConta().catch(() => []),
    ]);
    // A data marcada pelo painel vale sobre o campo do Kommo.
    // A data de chegada (criação) definida pelo painel também vale sobre a do Kommo.
    const leads = aplicarDatasDeCriacao(
      normalizarLeads(leadsBrutos, contatosPorId, mapeamento, { camposDeOrigem: camposDeOrigemEquivalentes(definicoes) }).map((l) => {
        const r = reunioes[String(l.id)];
        return r ? { ...l, dataDaReuniao: r.inicio || l.dataDaReuniao, linkDaReuniao: r.link || "" } : l;
      }),
      datasDeCriacao,
    );
    // Marca de "(pré)" ao lado do nome: pré-qualificado pelo questionário.
    marcarPreQualificados(leads, definicoes, situacaoDeHoje);
    // "Mesma pessoa também em IR-Q": leads de outras campanhas com o mesmo telefone.
    marcarMesmaPessoaEmOutrasCampanhas(leads);
    leadsConhecidos = leads;
    return { mapeamento, leads };
  })();
  cacheLeads = { em: Date.now(), promessa };
  promessa.catch(() => (cacheLeads = null));
  return promessa;
}

// Leads e mudanças de etapa do período.
async function obterDados(deTs, ateTs) {
  const chave = `${deTs}:${ateTs}`;
  const emCache = cacheDados.get(chave);
  if (emCache && Date.now() - emCache.em < CACHE_DADOS_MS) return emCache.promessa;

  const promessa = (async () => {
    const { mapeamento, leads } = await obterLeads();
    if (!mapeamento.idsDosFunis.length) return { mapeamento, leads, eventosBrutos: [] };
    const eventosBrutos = await kommo.listarMudancasDeEtapa(deTs, ateTs);
    return { mapeamento, leads, eventosBrutos };
  })();

  cacheDados.set(chave, { em: Date.now(), promessa });
  promessa.catch(() => cacheDados.delete(chave));
  for (const [k, v] of cacheDados) if (Date.now() - v.em > CACHE_DADOS_MS) cacheDados.delete(k);
  return promessa;
}

function lerPeriodo(req) {
  const inicio = req.query.inicio;
  const fim = req.query.fim;
  const formato = /^\d{4}-\d{2}-\d{2}$/;
  if (!formato.test(inicio || "") || !formato.test(fim || "")) return null;
  const deTs = Math.floor(new Date(`${inicio}T00:00:00${FUSO_HORARIO}`).getTime() / 1000);
  const ateTs = Math.floor(new Date(`${fim}T23:59:59${FUSO_HORARIO}`).getTime() / 1000);
  if (Number.isNaN(deTs) || Number.isNaN(ateTs) || ateTs < deTs) return null;
  return { inicio, fim, deTs, ateTs };
}

function responderErro(res, erro, mensagem) {
  const status = erro.response?.status;
  console.error(`${mensagem}:`, erro.message);
  // Erros já preparados para exibição (por exemplo, os do Meta).
  if (erro.status && !erro.response) return res.status(erro.status).json({ error: erro.message });
  if (status === 401 || status === 403) {
    return res.status(502).json({ error: "O Kommo recusou o token de acesso. Verifique KOMMO_TOKEN e KOMMO_SUBDOMAIN." });
  }
  res.status(500).json({ error: mensagem });
}

const iso = (ts) => (ts ? new Date(ts * 1000).toISOString() : null);

// --- Rotas ----------------------------------------------------------------

// Em desenvolvimento local, o próprio servidor entrega a interface. Em
// produção quem entrega é o Cloudflare.
if (MODO_LOCAL) {
  app.use(express.static(path.join(__dirname, "..", "client"), { extensions: ["html"] }));
}

// Verificação de atividade, sem dados. Usada pelo Render e para "acordar" o
// servidor.
app.get("/", (req, res) => {
  res.type("text/plain").send("Hub Comercial - Núcleo de Saúde: servidor ativo.");
});

app.get("/api/situacao", async (req, res) => {
  const situacao = {
    kommoConfigurado: kommo.kommoConfigurado(),
    armazenamentoPersistente: armazenamento.armazenamentoPersistente(),
    metaConfigurado: metaConfigurado(),
    mapeamento: null,
  };
  if (situacao.kommoConfigurado) {
    try {
      const { valor } = await obterMapeamento();
      situacao.mapeamento = { completo: valor.completo, campanhas: valor.campanhas, pendencias: valor.pendencias };
    } catch (erro) {
      situacao.erroKommo = erro.response?.status
        ? `O Kommo respondeu com o código ${erro.response.status}.`
        : "Não foi possível contatar o Kommo.";
    }
  }
  res.json(situacao);
});

app.get("/api/etapas", (req, res) => {
  res.json({ etapas: ETAPAS.map((e) => ({ chave: e.chave, nome: e.nome, categoria: e.categoria })) });
});

// Eventos que uma correção manual passou para dentro do período, mas que o Kommo
// registrou em outra data. Uma falha aqui não derruba o cálculo: o período segue
// sem essas movimentações, como era antes.
async function eventosTrazidosPorCorrecoes(periodo, eventosBrutos, correcoesPorId, idsExcluidos) {
  const ids = idsCorrigidosParaDentroDoPeriodo({
    correcoesPorId,
    idsJaPresentes: new Set(eventosBrutos.map((ev) => String(ev.id))),
    idsExcluidos,
    deTs: periodo.deTs,
    ateTs: periodo.ateTs,
  });
  if (!ids.length) return [];
  try {
    return await kommo.listarMudancasDeEtapaPorIds(ids);
  } catch (erro) {
    console.error("Falha ao buscar as movimentações corrigidas para dentro do período:", erro.message);
    return [];
  }
}

// Leads e eventos do período prontos para cálculo: sem os eventos excluídos,
// com as correções aplicadas e agrupados por lead.
async function prepararPeriodo(periodo) {
  const { mapeamento, leads, eventosBrutos } = await obterDados(periodo.deTs, periodo.ateTs);

  const idsExcluidos = new Set((await armazenamento.lerExclusoes()).map((e) => String(e.eventId)));
  const correcoesPorId = new Map((await armazenamento.lerCorrecoes()).map((c) => [String(c.eventId), c]));

  const leadsPorId = new Map(leads.map((l) => [l.id, l]));
  const eventosPorLead = new Map();
  let eventosDeLeadsForaDaBase = 0;

  const trazidos = await eventosTrazidosPorCorrecoes(periodo, eventosBrutos, correcoesPorId, idsExcluidos);
  const eventos = aplicarCorrecoes(
    [...eventosBrutos, ...trazidos].filter((ev) => !idsExcluidos.has(String(ev.id))),
    correcoesPorId,
  ).map((ev) => normalizarEvento(ev, mapeamento));

  const chavesEncontradas = [];
  for (const ev of eventos) {
    // Eventos de outros funis da conta não pertencem a este painel.
    const pertenceAosFunis = mapeamento.campanhaPorFunil.has(Number(ev.funilId)) || leadsPorId.has(ev.leadId);
    if (!pertenceAosFunis) continue;
    // Lead excluído, mesclado ou removido por duplicidade de telefone.
    if (!leadsPorId.has(ev.leadId)) {
      eventosDeLeadsForaDaBase++;
      continue;
    }
    if (ev.ts < periodo.deTs || ev.ts > periodo.ateTs) continue; // correção moveu o evento para fora do período
    if (!eventosPorLead.has(ev.leadId)) eventosPorLead.set(ev.leadId, []);
    eventosPorLead.get(ev.leadId).push(ev);
    chavesEncontradas.push(ev.de, ev.para);
  }
  for (const lista of eventosPorLead.values()) lista.sort((a, b) => a.ts - b.ts);
  leads.forEach((l) => chavesEncontradas.push(l.etapa));

  return {
    mapeamento,
    leads,
    eventosPorLead,
    chavesEncontradas,
    avisos: { eventosDeLeadsForaDaBase, correcoesAtivas: correcoesPorId.size, exclusoesAtivas: idsExcluidos.size },
  };
}

// Data (AAAA-MM-DD) de um instante, no fuso do escritório.
const DESLOCAMENTO_DO_FUSO_S = -3 * 3600;
const dataLocal = (ts) => new Date((ts + DESLOCAMENTO_DO_FUSO_S) * 1000).toISOString().slice(0, 10);

// Reuniões com data marcada para hoje, pelo campo "Data da Reunião" do lead.
// Só totais e horários; nenhum dado pessoal. A etapa atual do lead diz em que
// pé está a reunião: em Agendado, ainda vai acontecer (ou está sem desfecho
// lançado); em Reunião Realizada, Protocolo Farmer, Reaquecimento ou Fechado, já aconteceu; em
// Remarcação, não aconteceu.
function reunioesDeHoje(leads, agora) {
  const hoje = dataLocal(agora);
  const doDia = leads.filter((l) => l.dataDaReuniao && dataLocal(l.dataDaReuniao) === hoje && l.etapa !== "DESQUALIFICADO");
  const hora = (ts) => new Date((ts + DESLOCAMENTO_DO_FUSO_S) * 1000).toISOString().slice(11, 16);
  // Campo só com a data, sem horário, chega como meia-noite.
  const temHorario = (l) => hora(l.dataDaReuniao) !== "00:00";
  const emAgendado = doDia.filter((l) => l.etapa === "AGENDADO").sort((a, b) => a.dataDaReuniao - b.dataDaReuniao);
  const futuras = emAgendado.filter((l) => !temHorario(l) || l.dataDaReuniao > agora);
  const proxima = futuras.find(temHorario);
  const porCampanha = {};
  for (const l of doDia) porCampanha[l.campanha] = (porCampanha[l.campanha] || 0) + 1;
  return {
    emUso: leads.some((l) => l.dataDaReuniao),
    total: doDia.length,
    porCampanha,
    aindaPorAcontecer: futuras.length,
    proxima: proxima ? hora(proxima.dataDaReuniao) : null,
    // Passou do horário e o lead continua em Agendado: falta lançar o desfecho.
    semDesfecho: emAgendado.length - futuras.length,
    realizadas: doDia.filter((l) => ETAPAS_REUNIAO_REALIZADA.includes(l.etapa)).length,
    naoRealizadas: doDia.filter((l) => l.etapa === "REMARCACAO").length,
  };
}

const PAPEIS = [
  { chave: "sdr", rotulo: "SDR" },
  { chave: "closer", rotulo: "Closer" },
  { chave: "farmer", rotulo: "Farmer" },
];

// Indicadores por responsável: os leads são agrupados pelo nome gravado no
// campo de cada papel, e cada grupo é calculado com as mesmas regras do funil.
function indicadoresPorPessoa(leadsDoEscopo, base) {
  const resultado = {};
  for (const papel of PAPEIS) {
    const grupos = new Map();
    for (const lead of leadsDoEscopo) {
      const nome = lead.responsaveis?.[papel.chave]?.trim();
      if (!nome) continue;
      if (!grupos.has(nome)) grupos.set(nome, []);
      grupos.get(nome).push(lead);
    }
    resultado[papel.chave] = [...grupos]
      .map(([nome, leadsDaPessoa]) => {
        const { volume, taxas, entradasPorEtapa, volumeAtual } = calcularEscopo({ ...base, leads: leadsDaPessoa });
        return {
          nome,
          leadsNaBase: leadsDaPessoa.length,
          // IDs dos leads da pessoa, para o detalhamento de cada número no painel.
          ids: leadsDaPessoa.map((l) => l.id),
          leadsRecebidos: volume.leadsRecebidos,
          qualificados: volume.qualificados,
          emAgendamento: entradasPorEtapa.EM_AGENDAMENTO || 0,
          // Retrato do momento, independente do período: a fila de trabalho.
          emAgendamentoAgora: volumeAtual.EM_AGENDAMENTO || 0,
          reunioesMarcadas: volume.reunioesMarcadas,
          reunioesEmAberto: volume.reunioesEmAberto,
          reunioesRealizadas: volume.reunioesRealizadas,
          naoRealizadas: volume.naoRealizadas,
          fechados: volume.fechados,
          comparecimento: taxas.comparecimento,
          reuniaoParaFechamento: taxas.reuniaoParaFechamento,
        };
      })
      .sort((a, b) => b.leadsNaBase - a.leadsNaBase);
  }
  return resultado;
}

// Volumes e taxas de cada escopo em um período, sem listas.
async function resumoDoPeriodo(periodo, agora) {
  const { leads, eventosPorLead } = await prepararPeriodo(periodo);
  const base = { eventosPorLead, deTs: periodo.deTs, ateTs: periodo.ateTs, agora };
  const resumir = (lista) => {
    const { volume, taxas } = calcularEscopo({ ...base, leads: lista });
    return { volume, taxas };
  };
  const resumo = { TODAS: resumir(leads) };
  for (const c of CAMPANHAS) resumo[c.codigo] = resumir(leads.filter((l) => l.campanha === c.codigo));
  return resumo;
}

// Período de comparação: as mesmas datas, um mês antes. O filtro de 16 a 30
// de setembro é comparado com 16 a 30 de agosto. Quando o dia não existe no
// mês anterior (31, ou 29 e 30 em fevereiro), ou quando o filtro termina no
// último dia do mês, usa-se o último dia do mês anterior.
function periodoAnteriorA(periodo) {
  const dois = (n) => String(n).padStart(2, "0");
  const ultimoDia = (ano, mes) => new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  const umMesAntes = (data, ateOFimDoMes) => {
    const [ano, mes, dia] = data.split("-").map(Number);
    const anoAnterior = mes === 1 ? ano - 1 : ano;
    const mesAnterior = mes === 1 ? 12 : mes - 1;
    const limite = ultimoDia(anoAnterior, mesAnterior);
    const ehFimDoMes = ateOFimDoMes && dia === ultimoDia(ano, mes);
    return `${anoAnterior}-${dois(mesAnterior)}-${dois(ehFimDoMes ? limite : Math.min(dia, limite))}`;
  };
  return periodoDe(umMesAntes(periodo.inicio, false), umMesAntes(periodo.fim, true));
}

app.get("/api/metrics", async (req, res) => {
  const periodo = lerPeriodo(req);
  if (!periodo) return res.status(400).json({ error: "Informe inicio e fim no formato AAAA-MM-DD." });

  try {
    const { mapeamento, leads, eventosPorLead, chavesEncontradas, avisos } = await prepararPeriodo(periodo);

    const agora = Math.floor(Date.now() / 1000);
    const base = { eventosPorLead, deTs: periodo.deTs, ateTs: periodo.ateTs, agora };

    const escopos = {};
    // resumo=1 (mural): só os totais, sem as listas de leads e sem o período de comparação.
    const resumo = req.query.resumo === "1";
    const todas = calcularEscopo({ ...base, leads, incluirListas: !resumo });
    const { listas, ...indicadoresGerais } = todas;
    escopos.TODAS = { ...indicadoresGerais, porPessoa: indicadoresPorPessoa(leads, base) };
    for (const campanha of CAMPANHAS) {
      const doEscopo = leads.filter((l) => l.campanha === campanha.codigo);
      escopos[campanha.codigo] = { ...calcularEscopo({ ...base, leads: doEscopo }), porPessoa: indicadoresPorPessoa(doEscopo, base) };
    }

    const anterior = periodoAnteriorA(periodo);
    const escoposAnteriores = resumo ? null : await resumoDoPeriodo(anterior, agora);

    // Metas: sempre sobre o mês corrente, independentemente do filtro.
    const hoje = dataLocal(agora);
    const mes = periodoDe(`${hoje.slice(0, 8)}01`, hoje);
    const doMes = (await resumoDoPeriodo(mes, agora)).TODAS.volume;

    res.json({
      periodo: { inicio: periodo.inicio, fim: periodo.fim },
      periodoAnterior: { inicio: anterior.inicio, fim: anterior.fim },
      motivosSemInteresse: MOTIVOS_SEM_INTERESSE,
      geradoEm: new Date().toISOString(),
      // Instante em que os dados usados nesta resposta foram lidos do Kommo.
      // Pode ser alguns segundos anterior à resposta, por causa do cache.
      dadosDe: new Date(
        Math.min(cacheLeads?.em ?? Date.now(), cacheDados.get(`${periodo.deTs}:${periodo.ateTs}`)?.em ?? Date.now()),
      ).toISOString(),
      campanhas: CAMPANHAS.map((c) => ({ codigo: c.codigo, nome: c.nome })),
      etapas: etapasParaInterface(chavesEncontradas),
      papeis: PAPEIS,
      mapeamento: { completo: mapeamento.completo, pendencias: mapeamento.pendencias },
      avisos,
      metas: await (async () => {
        const { valores, origem } = await metasDoMes(hoje.slice(0, 7));
        return { mes: hoje.slice(0, 7), origem, itens: METAS_MENSAIS.map((m) => ({ ...m, meta: valores[m.chave], atual: doMes[m.chave] })) };
      })(),
      reunioesDeHoje: reunioesDeHoje(leads, agora),
      escopos,
      escoposAnteriores,
      listas: resumo ? undefined : listas,
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao calcular os indicadores");
  }
});

// Histórico completo de mudanças de etapa do período, para auditoria. Os
// eventos excluídos do cálculo aparecem sinalizados, em vez de omitidos.
app.get("/api/historico-completo", async (req, res) => {
  const periodo = lerPeriodo(req);
  if (!periodo) return res.status(400).json({ error: "Informe inicio e fim no formato AAAA-MM-DD." });

  try {
    const { mapeamento, leads, eventosBrutos } = await obterDados(periodo.deTs, periodo.ateTs);
    const exclusoesPorId = new Map((await armazenamento.lerExclusoes()).map((e) => [String(e.eventId), e]));
    const correcoesPorId = new Map((await armazenamento.lerCorrecoes()).map((c) => [String(c.eventId), c]));
    const leadsPorId = new Map(leads.map((l) => [l.id, l]));

    const exclusoesIds = new Set(exclusoesPorId.keys());
    const trazidos = await eventosTrazidosPorCorrecoes(periodo, eventosBrutos, correcoesPorId, exclusoesIds);
    const eventos = aplicarCorrecoes([...eventosBrutos, ...trazidos], correcoesPorId)
      .map((ev) => normalizarEvento(ev, mapeamento))
      .filter((ev) => mapeamento.campanhaPorFunil.has(Number(ev.funilId)) || leadsPorId.has(ev.leadId))
      .sort((a, b) => a.ts - b.ts);

    // Primeira entrada de cada lead em Contato Inicial dentro do período.
    const chegadaEmContatoInicial = new Map();
    for (const ev of eventos) {
      if (ev.para === "CONTATO_INICIAL" && !chegadaEmContatoInicial.has(ev.leadId)) {
        chegadaEmContatoInicial.set(ev.leadId, ev.ts);
      }
    }

    const dadosDoLead = (lead) => ({
      nome: lead?.nome || "",
      telefone: lead?.telefone || "",
      campanha: lead?.campanha || "",
      tags: lead?.tags?.join("; ") || "",
      motivoPerda: lead?.motivoPerda || "",
      campanhaMeta: lead?.origem?.campanhaMeta || "",
      conjunto: lead?.origem?.conjunto || "",
      anuncio: lead?.origem?.anuncio || "",
      dataCriacaoLead: iso(lead?.criadoEm),
    });

    const linhasDeEventos = eventos.map((ev) => {
      const lead = leadsPorId.get(ev.leadId);
      const exclusao = exclusoesPorId.get(ev.id);
      const chegadaReal = chegadaEmContatoInicial.get(ev.leadId) || null;
      return {
        eventId: ev.id,
        leadId: ev.leadId,
        ...dadosDoLead(lead),
        nome: lead?.nome || `Lead ${ev.leadId} (fora da base atual)`,
        campanha: lead?.campanha || mapeamento.campanhaPorFunil.get(Number(ev.funilId)) || "",
        data: iso(ev.ts),
        etapaOrigem: nomeDaEtapa(ev.de),
        etapaDestino: nomeDaEtapa(ev.para),
        corrigido: ev.corrigido,
        motivoCorrecao: ev.corrigido ? correcoesPorId.get(ev.id)?.motivo || "" : "",
        excluidoDoCalculo: Boolean(exclusao),
        motivoExclusao: exclusao?.motivo || "",
        chegadaContatoInicial: iso(chegadaReal || lead?.criadoEm),
        chegadaContatoInicialEstimada: !chegadaReal && Boolean(lead?.criadoEm),
      };
    });

    // Leads criados no período que ainda não mudaram de etapa não têm evento.
    // Entram como uma linha de criação, para não ficarem fora da auditoria.
    const idsComEvento = new Set(eventos.map((ev) => ev.leadId));
    const linhasDeCriacao = leads
      .filter((l) => l.criadoEm >= periodo.deTs && l.criadoEm <= periodo.ateTs && !idsComEvento.has(l.id))
      .map((lead) => ({
        eventId: `criacao-${lead.id}`,
        leadId: lead.id,
        ...dadosDoLead(lead),
        data: iso(lead.criadoEm),
        etapaOrigem: "",
        etapaDestino: lead.etapaNome,
        corrigido: false,
        motivoCorrecao: "",
        excluidoDoCalculo: false,
        motivoExclusao: "",
        chegadaContatoInicial: iso(lead.criadoEm),
        chegadaContatoInicialEstimada: true,
      }));

    const historico = [...linhasDeEventos, ...linhasDeCriacao];
    res.json({
      periodo: { inicio: periodo.inicio, fim: periodo.fim },
      totalEventos: historico.length,
      totalExcluidos: historico.filter((h) => h.excluidoDoCalculo).length,
      historico,
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao montar o histórico");
  }
});

// --- Correção de movimentações indevidas -----------------------------------

// Mudanças de etapa de um lead, com o identificador de cada evento.
app.get("/api/eventos-lead/:id", async (req, res) => {
  const leadId = String(req.params.id);
  if (!/^\d+$/.test(leadId)) return res.status(400).json({ error: "ID de lead inválido." });
  try {
    const { valor: mapeamento } = await obterMapeamento();
    const brutos = await kommo.listarMudancasDeEtapaDoLead(leadId);
    const exclusoesPorId = new Map((await armazenamento.lerExclusoes()).map((e) => [String(e.eventId), e]));
    const idsExcluidos = new Set(exclusoesPorId.keys());
    const correcoesPorId = new Map((await armazenamento.lerCorrecoes()).map((c) => [String(c.eventId), c]));
    // Quem excluiu ou corrigiu a movimentação, quando e por quê.
    const marcacaoDe = (id) => {
      const m = exclusoesPorId.get(id) || correcoesPorId.get(id);
      return m ? { usuario: m.usuario || null, quando: m.criadoEm || null, motivo: m.motivo || "" } : null;
    };

    const eventos = aplicarCorrecoes(brutos, correcoesPorId)
      .map((ev) => normalizarEvento(ev, mapeamento))
      .sort((a, b) => a.tsOriginal - b.tsOriginal)
      .map((ev) => ({
        eventId: ev.id,
        dataOriginal: iso(ev.tsOriginal),
        dataEfetiva: iso(ev.ts),
        de: ev.de,
        para: ev.para,
        deNome: nomeDaEtapa(ev.de),
        paraNome: nomeDaEtapa(ev.para),
        deOriginalNome: nomeDaEtapa(ev.deOriginal),
        paraOriginalNome: nomeDaEtapa(ev.paraOriginal),
        jaExcluido: idsExcluidos.has(ev.id),
        jaCorrigido: correcoesPorId.has(ev.id),
        marcacao: marcacaoDe(ev.id),
      }));
    res.json({ leadId, eventos });
  } catch (erro) {
    responderErro(res, erro, "Falha ao buscar os eventos do lead");
  }
});

// --- Busca e ficha do lead ---------------------------------------------------

const semAcento = (texto) => String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// Estado e região prováveis, pelo DDD do telefone. É uma estimativa: o DDD
// indica onde a linha foi habilitada, não onde a pessoa mora hoje.
function localizacaoProvavel(telefone) {
  const l = getLocalizacao(telefone);
  return { ddd: l.ddd, estado: l.estado, regiao: l.regiao, reconhecido: l.formatoReconhecido };
}


// Leads que estão agora em uma etapa, para o relatório por etapa. Situação
// atual da base, independente do período do filtro.
app.get("/api/leads/etapa", async (req, res) => {
  const chave = String(req.query.chave || "");
  const campanha = String(req.query.campanha || "TODAS");
  if (!chave || chave.length > 120) return res.status(400).json({ error: "Informe a etapa." });
  try {
    const { leads } = await obterLeads();
    const agora = Math.floor(Date.now() / 1000);
    const naEtapa = leads
      .filter((l) => l.etapa === chave && (campanha === "TODAS" || l.campanha === campanha))
      .sort((a, b) => (a.atualizadoEm || 0) - (b.atualizadoEm || 0));
    res.json({
      etapa: chave,
      total: naEtapa.length,
      leads: naEtapa.map((l) => ({
        id: l.id,
        nome: l.nome,
        marcaPre: l.marcaPre || "",
        telefone: l.telefone,
        campanha: l.campanha,
        criadoEm: iso(l.criadoEm),
        atualizadoEm: iso(l.atualizadoEm),
        diasSemAtualizacao: l.atualizadoEm ? diasDeCalendario(l.atualizadoEm, agora) : null,
        tags: l.tags,
        origem: l.origem,
        sdr: l.responsaveis?.sdr || "",
        bancos: l.bancos || "",
        estado: getLocalizacao(l.telefone).estado || "",
      })),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao listar os leads da etapa");
  }
});

// Todos os leads atribuídos a uma pessoa num papel (SDR, Closer ou Farmer),
// pelo nome gravado no campo do Kommo, em qualquer etapa e sem filtro de
// período. A atribuição continua sendo feita no Kommo; aqui só se consulta.
app.get("/api/leads/responsavel", async (req, res) => {
  const papel = String(req.query.papel || "");
  const nome = String(req.query.nome || "").trim();
  const campanha = String(req.query.campanha || "TODAS");
  if (!PAPEIS.some((p) => p.chave === papel) || !nome || nome.length > 120) {
    return res.status(400).json({ error: "Informe o papel e o nome do responsável." });
  }
  try {
    const { leads } = await obterLeads();
    const agora = Math.floor(Date.now() / 1000);
    const ordem = new Map(ETAPAS.map((e, i) => [e.chave, i]));
    const alvo = semAcento(nome);
    const daPessoa = leads
      .filter((l) => semAcento(l.responsaveis?.[papel] || "").trim() === alvo && (campanha === "TODAS" || l.campanha === campanha))
      .sort((a, b) => (ordem.get(a.etapa) ?? 99) - (ordem.get(b.etapa) ?? 99) || (a.atualizadoEm || 0) - (b.atualizadoEm || 0));
    res.json({
      papel,
      nome,
      total: daPessoa.length,
      leads: daPessoa.map((l) => ({
        id: l.id,
        nome: l.nome,
        marcaPre: l.marcaPre || "",
        telefone: l.telefone,
        campanha: l.campanha,
        etapa: l.etapa,
        criadoEm: iso(l.criadoEm),
        atualizadoEm: iso(l.atualizadoEm),
        diasSemAtualizacao: l.atualizadoEm ? diasDeCalendario(l.atualizadoEm, agora) : null,
        tags: l.tags,
        origem: l.origem,
        estado: getLocalizacao(l.telefone).estado || "",
      })),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao listar os leads do responsável");
  }
});

// Busca por nome, telefone, título do lead no Kommo ou ID, nos três funis.
app.get("/api/leads/busca", async (req, res) => {
  const termo = String(req.query.q || "").trim().slice(0, 80);
  if (termo.length < 2) return res.json({ termo, total: 0, resultados: [] });
  try {
    const { leads } = await obterLeads();
    const texto = semAcento(termo);
    const digitos = termo.replace(/\D/g, "");
    const encontrados = leads.filter(
      (l) =>
        semAcento(l.nome).includes(texto) ||
        semAcento(l.titulo).includes(texto) ||
        (digitos.length >= 3 && (l.telefone.includes(digitos) || String(l.id).includes(digitos))),
    );
    encontrados.sort((a, b) => (b.atualizadoEm || 0) - (a.atualizadoEm || 0));
    res.json({
      termo,
      total: encontrados.length,
      resultados: encontrados.slice(0, 25).map((l) => ({
        id: l.id,
        nome: l.nome,
        marcaPre: l.marcaPre || "",
        tambemEm: l.tambemEm || [],
        telefone: l.telefone,
        campanha: l.campanha,
        etapa: l.etapaNome,
        estado: getLocalizacao(l.telefone).estado,
      })),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao buscar leads");
  }
});

// Ficha completa de um lead: dados atuais, origem, campos preenchidos,
// localização provável e histórico de movimentações.
// Campo "Descrição" do lead, localizado pelo nome na lista de campos da conta
// (o ID não consta da configuração). Fica em memória por uma hora.
let campoDeDescricaoEmCache = { valor: undefined, ate: 0 };
async function campoDeDescricao() {
  if (campoDeDescricaoEmCache.ate > Date.now()) return campoDeDescricaoEmCache.valor;
  const campos = await kommo.listarCamposDeLead();
  const campo = campos.find((c) => /^descri[cç][aã]o$/i.test(String(c.name || "").trim()));
  const valor = campo ? { id: Number(campo.id), nome: campo.name } : null;
  campoDeDescricaoEmCache = { valor, ate: Date.now() + 3600_000 };
  return valor;
}
const textoDoCampo = (bruto, campoId) =>
  String((bruto.custom_fields_values || []).find((c) => Number(c.field_id) === Number(campoId))?.values?.[0]?.value ?? "");
const textoComparavel = (t) => String(t ?? "").replace(/\r\n/g, "\n").trim();

app.get("/api/leads/:id", async (req, res) => {
  const leadId = String(req.params.id);
  if (!/^\d+$/.test(leadId)) return res.status(400).json({ error: "ID de lead inválido." });
  try {
    const { valor: mapeamento } = await obterMapeamento();
    const bruto = await kommo.buscarLead(leadId);
    const campanha = mapeamento.campanhaPorFunil.get(Number(bruto.pipeline_id));
    if (!campanha) return res.status(404).json({ error: "Lead fora dos funis acompanhados pelo painel." });

    const idContato = bruto._embedded?.contacts?.[0]?.id;
    const [contato, eventosBrutos, exclusoes, correcoes, campoDescricao, edicoesDeDescricao, reunioesDoPainel, datasDeCriacao] = await Promise.all([
      idContato ? kommo.buscarContato(idContato) : null,
      kommo.listarMudancasDeEtapaDoLead(leadId),
      armazenamento.lerExclusoes(),
      armazenamento.lerCorrecoes(),
      campoDeDescricao().catch(() => null),
      armazenamento.lerEdicoesDeDescricao().catch(() => ({})),
      armazenamento.lerReunioesDoPainel().catch(() => ({})),
      armazenamento.lerDatasDeCriacao().catch(() => ({})),
    ]);
    const contatosPorId = new Map(contato ? [[contato.id, contato]] : []);
    const [lead] = aplicarDatasDeCriacao(normalizarLeads([bruto], contatosPorId, mapeamento), datasDeCriacao);
    // A marca "(pré)" e o aviso de "mesma pessoa" vêm da lista completa de leads. A
    // ficha não espera por ela: usa a última carregada, se houver. A marca segue a
    // etapa em que o lead aberto está agora.
    const conhecido = leadsConhecidos.find((l) => String(l.id) === String(lead.id));
    lead.tambemEm = conhecido?.tambemEm || [];
    lead.marcaPre = conhecido?.preQualificado ? (situacaoDeHoje(lead) === "desqualificado" ? "descartado" : "ativo") : "";

    // Campos de data chegam do Kommo como número de segundos; são convertidos
    // para o horário do escritório.
    const funilDoLead = bruto.pipeline_id;
    const TIPOS_DE_DATA = { date: { dateStyle: "short" }, birthday: { dateStyle: "short" }, date_time: { dateStyle: "short", timeStyle: "short" } };
    const valorLegivel = (campo, v) => {
      const bruto = v?.value;
      const formato = TIPOS_DE_DATA[campo.field_type];
      if (formato && /^\d{9,10}$/.test(String(bruto))) {
        return new Date(Number(bruto) * 1000).toLocaleString("pt-BR", { ...formato, timeZone: "America/Recife" });
      }
      if (typeof bruto === "boolean") return bruto ? "Sim" : "Não";
      // Marcação das automações no formato "ID da coluna|data": é traduzida
      // para o nome da etapa, mantendo o registro original ao lado.
      const marcacao = /^(\d+)\|(\d{4})-(\d{2})-(\d{2})$/.exec(String(bruto ?? "").trim());
      if (marcacao) {
        const etapa = resolverEtapa(mapeamento, funilDoLead, marcacao[1]);
        if (etapa?.nome && !/^Coluna \d+$/.test(etapa.nome)) {
          return `${etapa.nome}, desde ${marcacao[4]}/${marcacao[3]}/${marcacao[2]} (registro: ${marcacao[0]})`;
        }
      }
      return String(bruto ?? "").trim();
    };
    const camposPreenchidos = (campos) =>
      (campos || [])
        .map((c) => ({
          nome: c.field_name || c.field_code || `Campo ${c.field_id}`,
          valor: (c.values || []).map((v) => valorLegivel(c, v)).filter(Boolean).join("; "),
          // Campos de controle usados pelas automações, sem leitura direta pela equipe.
          tecnico: /^cad[êe]ncia\s*:/i.test(c.field_name || ""),
        }))
        .filter((c) => c.valor);

    const exclusoesPorId = new Map(exclusoes.map((e) => [String(e.eventId), e]));
    const idsExcluidos = new Set(exclusoesPorId.keys());
    const correcoesPorId = new Map(correcoes.map((c) => [String(c.eventId), c]));
    const eventosDoLead = aplicarCorrecoes(eventosBrutos, correcoesPorId)
      .map((ev) => normalizarEvento(ev, mapeamento))
      .sort((a, b) => a.ts - b.ts);
    // As reuniões seguem o cálculo do painel: movimentações excluídas não contam.
    const reunioes = reunioesDoLead(lead, eventosDoLead.filter((ev) => !idsExcluidos.has(ev.id))).map((r) => ({
      agendadaEm: iso(r.agendadaEm),
      desfechoEm: iso(r.desfechoEm),
      destino: r.destino ? nomeDaEtapa(r.destino) : null,
      veioDeRemarcacao: r.veioDeRemarcacao,
      resultado: r.resultado,
      criterio: r.criterio,
      divergente: Boolean(r.divergente),
    }));
    // Na última movimentação, quando ela levou o lead à etapa de perda em que
    // ele está, o motivo registrado no Kommo aparece junto do nome da etapa.
    const ultimoEvento = eventosDoLead.at(-1);
    const comMotivo = (ev) =>
      ev === ultimoEvento && ev.para === lead.etapa && lead.etapa === "DESQUALIFICADO" && lead.motivoPerda ? `${nomeDaEtapa(ev.para)} · ${lead.motivoPerda}` : nomeDaEtapa(ev.para);
    const historico = eventosDoLead
      .map((ev) => ({
        data: iso(ev.ts),
        de: nomeDaEtapa(ev.de),
        para: comMotivo(ev),
        excluido: idsExcluidos.has(ev.id),
        corrigido: correcoesPorId.has(ev.id),
        // Foi de uma etapa anterior à reunião direto para uma posterior a ela,
        // sem passar por Agendado: a reunião não ficou registrada no funil.
        pulouAgendado: ETAPAS_ANTES_DA_REUNIAO.has(ev.de) && ETAPAS_DEPOIS_DA_REUNIAO.has(ev.para),
        // Quem excluiu ou corrigiu pelo painel, quando e por quê.
        marcacao: ((m) => (m ? { usuario: m.usuario || null, quando: m.criadoEm || null, motivo: m.motivo || "" } : null))(
          exclusoesPorId.get(ev.id) || correcoesPorId.get(ev.id),
        ),
      }));

    const agora = Math.floor(Date.now() / 1000);
    const ultimaMudanca = historico.length ? Date.parse(historico.at(-1).data) / 1000 : lead.criadoEm;
    res.json({
      id: lead.id,
      titulo: lead.titulo,
      nome: lead.nome,
      marcaPre: lead.marcaPre || "",
      tambemEm: lead.tambemEm || [],
      telefone: lead.telefone,
      localizacao: localizacaoProvavel(lead.telefone),
      campanha,
      etapa: lead.etapaNome,
      diasNaEtapa: ultimaMudanca ? Math.floor((agora - ultimaMudanca) / 86400) : null,
      criadoEm: iso(lead.criadoEm),
      // Preenchidos só quando a data de chegada foi alterada pelo painel.
      criadoEmOriginal: lead.criadoEmOriginal ? iso(lead.criadoEmOriginal) : null,
      criadoEmEditada: lead.criadoEmEditada || null,
      atualizadoEm: iso(lead.atualizadoEm),
      etiquetas: lead.tags,
      motivoPerda: lead.motivoPerda,
      origem: lead.origem,
      origemSemRastreio:
        CAMPANHAS_SEM_RASTREIO_DE_ANUNCIO.includes(campanha) && !lead.origem.conjunto && !lead.origem.anuncio
          ? ROTULO_SEM_RASTREIO_DE_ANUNCIO
          : null,
      responsaveis: lead.responsaveis,
      situacaoDaReuniao: lead.situacaoDaReuniao,
      substatusFarmer: lead.substatusFarmer,
      reunioes,
      camposDoLead: camposPreenchidos(bruto.custom_fields_values).filter((c) => !campoDescricao || c.nome !== campoDescricao.nome),
      // Reunião marcada pelo painel (data e link guardados só no painel).
      reuniaoDoPainel: reunioesDoPainel[leadId]
        ? { inicio: reunioesDoPainel[leadId].inicio ? iso(reunioesDoPainel[leadId].inicio) : null, link: reunioesDoPainel[leadId].link || "", usuario: reunioesDoPainel[leadId].usuario || null, quando: reunioesDoPainel[leadId].quando || null }
        : null,
      // Descrição editável pelo painel, com a última edição feita por ele.
      descricao: campoDescricao
        ? { nome: campoDescricao.nome, texto: textoDoCampo(bruto, campoDescricao.id), edicao: edicoesDeDescricao[leadId] || null }
        : null,
      camposDoContato: camposPreenchidos(contato?.custom_fields_values),
      historico,
      linkNoKommo: process.env.KOMMO_SUBDOMAIN ? `https://${process.env.KOMMO_SUBDOMAIN}.kommo.com/leads/detail/${lead.id}` : null,
    });
  } catch (erro) {
    if (erro.response?.status === 404 || erro.response?.status === 204) return res.status(404).json({ error: "Lead não encontrado no Kommo." });
    responderErro(res, erro, "Falha ao consultar o lead");
  }
});

// --- Usuário e registro de alterações ---------------------------------------

// E-mail de quem está logado, informado pelo Worker a partir do login no
// Cloudflare Access. Não vem do navegador, que poderia falsificá-lo.
const usuarioDa = (req) => String(req.get("x-usuario") || "").slice(0, 200) || null;

app.get("/api/eu", (req, res) => res.json({ usuario: usuarioDa(req) }));

// Anota uma alteração no registro. Uma falha aqui não desfaz a alteração, que
// já foi gravada; fica apenas no log do servidor.
async function registrarAlteracao(req, acao, detalhes = {}) {
  try {
    await armazenamento.acrescentarAoRegistro({ quando: new Date().toISOString(), usuario: usuarioDa(req), acao, ...detalhes });
  } catch (erro) {
    console.error("Falha ao anotar o registro de alterações:", erro.message);
  }
}

// Edição da descrição do lead pelo painel. Grava direto no Kommo, guarda quem
// editou e quando, e deixa uma nota no lead para a equipe ver no próprio
// Kommo. Para não sobrescrever o que alguém escreveu enquanto a ficha estava
// aberta, o texto anterior enviado pelo navegador precisa ser igual ao atual.
app.put("/api/leads/:id/descricao", async (req, res) => {
  const leadId = String(req.params.id);
  if (!/^\d+$/.test(leadId)) return res.status(400).json({ error: "ID de lead inválido." });
  const texto = textoComparavel(req.body?.texto);
  if (texto.length > 4000) return res.status(400).json({ error: "A descrição pode ter no máximo 4.000 caracteres." });
  const usuario = usuarioDa(req) || (MODO_LOCAL ? "modo local" : null);
  if (!usuario) return res.status(401).json({ error: "Não foi possível identificar quem está editando. Recarregue a página e entre novamente." });
  try {
    const campo = await campoDeDescricao();
    if (!campo) return res.status(409).json({ error: "O Kommo não tem um campo chamado Descrição nos leads." });
    const { valor: mapeamento } = await obterMapeamento();
    const bruto = await kommo.buscarLead(leadId);
    if (!mapeamento.campanhaPorFunil.get(Number(bruto.pipeline_id))) return res.status(404).json({ error: "Lead fora dos funis acompanhados pelo painel." });
    const atual = textoComparavel(textoDoCampo(bruto, campo.id));
    if (atual !== textoComparavel(req.body?.textoAnterior)) {
      return res.status(409).json({ error: "A descrição mudou no Kommo enquanto a ficha estava aberta.", textoAtual: atual });
    }
    if (atual === texto) return res.json({ texto, edicao: null, semMudanca: true });

    await kommo.gravarCampoDeTextoDoLead(leadId, campo.id, texto);
    const edicao = { usuario, quando: new Date().toISOString() };
    const quando = new Date().toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Recife" });
    await Promise.all([
      armazenamento.gravarEdicaoDeDescricao(leadId, edicao).catch((e) => console.error("Falha ao guardar a autoria da descrição:", e.message)),
      kommo.anotarNoLead(leadId, `Descrição ${texto ? "editada" : "apagada"} pelo painel por ${usuario} em ${quando}.`).catch((e) => console.error("Falha ao anotar no Kommo:", e.message)),
      registrarAlteracao(req, texto ? "Descrição do lead editada" : "Descrição do lead apagada", { leadId }),
    ]);
    atualizarEventoDoLead(leadId);
    res.json({ texto, edicao });
  } catch (erro) {
    if (erro.response?.status === 404 || erro.response?.status === 204) return res.status(404).json({ error: "Lead não encontrado no Kommo." });
    if (erro.response?.status === 403 || erro.response?.status === 401) return res.status(502).json({ error: "O Kommo recusou a gravação. O token do painel pode não ter permissão de escrita." });
    responderErro(res, erro, "Falha ao gravar a descrição no Kommo");
  }
});

// --- Etapa e responsáveis, editados pela ficha -------------------------------
//
// A ficha permite mudar a coluna do lead no Kommo e os campos de SDR, Closer e
// Farmer. É o mesmo que fazer no Kommo: as automações ligadas à coluna rodam
// normalmente. Cada mudança deixa uma nota no lead com quem fez e quando.

const STATUS_GANHO = 142;
const STATUS_PERDIDO = 143;
const CAMPO_DO_PAPEL = { sdr: CAMPOS.sdrResponsavel, closer: CAMPOS.closerResponsavel, farmer: CAMPOS.farmerResponsavel };
const ROTULO_DO_PAPEL = { sdr: "SDR", closer: "Closer", farmer: "Farmer" };

let camposDaContaEmCache = { valor: null, ate: 0 };
async function camposDaConta() {
  if (camposDaContaEmCache.ate > Date.now()) return camposDaContaEmCache.valor;
  const valor = await kommo.listarCamposDeLead();
  camposDaContaEmCache = { valor, ate: Date.now() + 3600_000 };
  return valor;
}

// Motivos de perda da conta: mudam raramente, então não vão ao Kommo a cada ficha aberta.
let motivosDePerdaEmCache = { valor: null, ate: 0 };
async function motivosDePerda() {
  if (motivosDePerdaEmCache.ate > Date.now()) return motivosDePerdaEmCache.valor;
  const valor = await kommo.listarMotivosDePerda();
  motivosDePerdaEmCache = { valor, ate: Date.now() + CACHE_FUNIS_MS };
  return valor;
}

function esquecerDadosEmCache() {
  cacheLeads = null;
  cacheDados.clear();
}

const valorDoCampoBruto = (bruto, campoId) => {
  const campo = (bruto.custom_fields_values || []).find((c) => Number(c.field_id) === Number(campoId));
  return String(campo?.values?.[0]?.value ?? "").trim();
};

async function opcoesDeEdicao(leadId) {
  // Não espera a lista completa de leads: ela só dava sugestões de nomes, que
  // saem dos leads já conhecidos. Assim a ficha abre e salva sem uma nova
  // carga do Kommo inteiro, que era o que fazia a edição demorar.
  const [{ valor: mapeamento, funis }, bruto, campos, reunioesDoPainel, datasDeCriacao] = await Promise.all([
    obterMapeamento(),
    kommo.buscarLead(leadId),
    camposDaConta(),
    armazenamento.lerReunioesDoPainel().catch(() => ({})),
    armazenamento.lerDatasDeCriacao().catch(() => ({})),
  ]);
  const leads = leadsConhecidos;
  const campanha = mapeamento.campanhaPorFunil.get(Number(bruto.pipeline_id));
  if (!campanha) return null;
  const funil = funis.find((f) => Number(f.id) === Number(bruto.pipeline_id));
  // A coluna de entrada do Kommo (tipo 1) recebe leads novos; não é destino de movimentação.
  const colunas = [...(funil?._embedded?.statuses || [])]
    .filter((c) => Number(c.type) !== 1 || Number(c.id) === Number(bruto.status_id))
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
    .map((c) => {
      const etapa = mapeamento.etapaPorColuna.get(`${bruto.pipeline_id}:${c.id}`);
      return {
        id: Number(c.id),
        nome: c.name,
        ganho: Number(c.id) === STATUS_GANHO,
        // Venda perdida: no Kommo é a coluna 143; o motivo de perda só vale nela.
        perdido: Number(c.id) === STATUS_PERDIDO || (etapa?.chave === "DESQUALIFICADO" && !etapa.extra && Number(c.id) !== STATUS_GANHO),
      };
    });
  const responsaveis = Object.entries(CAMPO_DO_PAPEL)
    .filter(([, campoId]) => campoId)
    .map(([papel, campoId]) => {
      const def = campos.find((c) => Number(c.id) === Number(campoId));
      const opcoes = (def?.enums || []).map((e) => ({ id: Number(e.id), valor: e.value }));
      // Sugestões para campo de texto: nomes oficiais e nomes já usados.
      const usados = new Set((RESPONSAVEIS[papel] || []).map((r) => r.nome));
      for (const l of leads) if (l.responsaveis?.[papel]) usados.add(l.responsaveis[papel]);
      return {
        papel,
        rotulo: ROTULO_DO_PAPEL[papel],
        campoId: Number(campoId),
        tipo: opcoes.length ? "lista" : "texto",
        opcoes,
        sugestoes: opcoes.length ? [] : [...usados].sort((a, b) => a.localeCompare(b, "pt-BR")),
        atual: valorDoCampoBruto(bruto, campoId),
      };
    });
  // Campo "Data da reunião" do Kommo, localizado pelo nome.
  const defData = campos.find((c) => /^data da reuni[aã]o$/i.test(String(c.name || "").trim()));
  const valorData = defData ? Number((bruto.custom_fields_values || []).find((c) => Number(c.field_id) === Number(defData.id))?.values?.[0]?.value) : NaN;
  // A data e o link da reunião ficam só no painel; o campo do Kommo serve
  // apenas de valor inicial, enquanto o painel não tiver um registro próprio.
  const doPainel = reunioesDoPainel[String(bruto.id)] || null;
  const doKommo = Number.isFinite(valorData) && valorData > 0 ? valorData : null;
  const dataDaReuniao = { nome: "Data da reunião", comHora: true, atual: doPainel?.inicio ?? doKommo, linkAtual: doPainel?.link || "", doPainel };
  // A data de chegada (criação) também fica só no painel; a do Kommo é a original.
  const edicaoDeCriacao = datasDeCriacao[String(bruto.id)] || null;
  const criadoNoKommo = Number(bruto.created_at) || null;
  const dataDeCriacao = { nome: "Data de chegada do lead", comHora: true, atual: edicaoDeCriacao?.criadoEm ?? criadoNoKommo, original: criadoNoKommo, editada: Boolean(edicaoDeCriacao) };
  return { bruto, campanha, colunas, statusAtual: Number(bruto.status_id), responsaveis, dataDaReuniao, dataDeCriacao };
}

// E-mail da agenda de cada closer: o de config.js ou, se faltar, o da
// variável AGENDAS_DAS_CLOSERS ({"Nome oficial": "email"}).
function emailDaAgenda(nomeOficial) {
  const daConfig = (RESPONSAVEIS.closer || []).find((c) => c.nome === nomeOficial)?.email;
  if (daConfig) return daConfig;
  try {
    return JSON.parse(process.env.AGENDAS_DAS_CLOSERS || "{}")[nomeOficial] || null;
  } catch {
    return null;
  }
}


// Cria, atualiza ou cancela o evento da reunião na agenda da closer. Uma
// falha no Google não desfaz o que já foi gravado no Kommo: volta como aviso.
async function sincronizarAgenda({ leadId, bruto, lead, campanha, closer, inicio, cancelar, pedido }) {
  if (!google.googleConfigurado()) return null;
  const eventos = await armazenamento.lerEventosDaAgenda();
  const existente = eventos[leadId] || null;
  try {
    if (cancelar) {
      if (!existente) return null;
      await google.apagarEvento(existente.email, existente.eventoId);
      await armazenamento.gravarEventoDaAgenda(leadId, null);

      return { ok: true, cancelado: true, mudanca: "evento removido do Google Agenda" };
    }
    if (!inicio) return null;
    const nomeOficial = nomeOficialDoResponsavel("closer", closer);
    const email = emailDaAgenda(nomeOficial);
    if (!email) {
      // A reunião saiu da closer que tinha o evento: ele não fica na agenda dela.
      let removido = "";
      if (existente) {
        await google.apagarEvento(existente.email, existente.eventoId);
        await armazenamento.gravarEventoDaAgenda(leadId, null);
        removido = `evento removido da agenda de ${existente.closer || existente.email}`;
      }
      return {
        ok: false,
        mudanca: removido || undefined,
        aviso: closer ? `A closer "${closer}" não tem agenda ligada ao painel; a reunião ficou só no Kommo.` : "Escolha a closer para criar o evento no Google Agenda.",
      };
    }
    const online = pedido.online ?? existente?.online ?? true;
    const duracaoMin = Math.min(Math.max(Number(pedido.duracaoMin) || existente?.duracaoMin || AGENDA.duracaoPadraoMin, 15), 480);
    const local = String(pedido.local ?? existente?.local ?? AGENDA.enderecoDoEscritorio).slice(0, 300);

    // Descrição do evento: dados do lead, descrição do Kommo e links.
    const campoDescricao = await campoDeDescricao().catch(() => null);
    const descricaoKommo = campoDescricao ? textoDoCampo(bruto, campoDescricao.id) : "";
    let anexos = [];
    try {
      anexos = await kommo.detalharArquivos(await kommo.listarUuidsDosArquivosDoLead(leadId));
    } catch {
      anexos = [];
    }
    const painel = AGENDA.enderecoDoPainel.replace(/\/+$/, "");
    const linhas = [
      `Lead: ${lead?.nome || bruto.name || leadId}`,
      lead?.telefone ? `Telefone: ${lead.telefone}` : "",
      `Campanha: ${campanha}`,
      descricaoKommo ? `\nDescrição:\n${descricaoKommo}` : "",
      `\nFicha do lead no painel (descrição, anexos e histórico): ${painel}/?lead=${leadId}`,
      anexos.length ? `\nAnexos (abrem pelo painel, com login):\n${anexos.map((a) => `- ${a.name}: ${painel}/api/leads/${leadId}/anexos/${a.uuid}`).join("\n")}` : "",
      process.env.KOMMO_SUBDOMAIN ? `\nLead no Kommo: https://${process.env.KOMMO_SUBDOMAIN}.kommo.com/leads/detail/${leadId}` : "",
    ].filter(Boolean);
    const evento = google.montarEvento({
      titulo: `Reunião ${campanha} · ${lead?.nome || bruto.name || `lead ${leadId}`}`,
      descricao: linhas.join("\n"),
      inicio,
      duracaoMin,
      online,
      local,
      leadId,
      idDaReuniao: `painel-${leadId}-${Date.now()}`,
    });

    let criado;
    if (existente && existente.email === email) {
      if (existente.meet && online) delete evento.conferenceData;
      if (!online) evento.conferenceData = null;
      criado = await google.atualizarEvento(email, existente.eventoId, evento);
    } else {
      if (existente) await google.apagarEvento(existente.email, existente.eventoId).catch(() => {});
      criado = await google.criarEvento(email, evento);
    }
    const meet = criado.hangoutLink || criado.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri || null;
    // O link do Meet fica como link da reunião no painel (não vai para o Kommo),
    // a menos que alguém já tenha colado outro link na ficha.
    if (online && meet) {
      const atual = (await armazenamento.lerReunioesDoPainel().catch(() => ({})))[String(leadId)] || {};
      if (!atual.link || atual.link === atual.meetAutomatico) {
        await armazenamento.gravarReuniaoDoPainel(leadId, { ...atual, inicio: atual.inicio ?? inicio, link: meet, meetAutomatico: meet }).catch(() => {});
      }
    }
    const registro = { email, closer: nomeOficial, eventoId: criado.id, link: criado.htmlLink || null, meet, online, local, duracaoMin, inicio };
    await armazenamento.gravarEventoDaAgenda(leadId, registro);
    const quando = new Date(inicio * 1000).toLocaleString("pt-BR", { timeZone: "America/Recife", dateStyle: "short", timeStyle: "short" });
    return {
      ok: true,
      ...registro,
      mudanca: `evento ${existente && existente.email === email ? "atualizado" : "criado"} no Google Agenda de ${nomeOficial} para ${quando}${online ? meet ? ` (Meet: ${meet})` : " (online)" : local ? ` (presencial: ${local})` : " (presencial)"}`,
    };
  } catch (erro) {
    console.error("Falha no Google Agenda:", erro.response?.status, JSON.stringify(erro.response?.data || erro.message).slice(0, 400));
    return { ok: false, aviso: google.explicarErroDoGoogle(erro) };
  }
}

// Depois de mudar a descrição ou os anexos, o evento já criado na agenda é
// refeito com o texto e os links novos. Falhas ficam só no log.
async function atualizarEventoDoLead(leadId) {
  if (!google.googleConfigurado()) return;
  try {
    const existente = (await armazenamento.lerEventosDaAgenda())[leadId];
    if (!existente) return;
    const [{ valor: mapeamento }, bruto, { leads }] = await Promise.all([obterMapeamento(), kommo.buscarLead(leadId), obterLeads()]);
    const campanha = mapeamento.campanhaPorFunil.get(Number(bruto.pipeline_id));
    if (!campanha) return;
    await sincronizarAgenda({
      leadId,
      bruto,
      lead: leads.find((l) => String(l.id) === leadId),
      campanha,
      closer: existente.closer,
      inicio: existente.inicio,
      cancelar: false,
      pedido: {},
    });
  } catch (erro) {
    console.error("Falha ao atualizar o evento do lead:", erro.message);
  }
}

app.get("/api/leads/:id/edicao", async (req, res) => {
  const leadId = String(req.params.id);
  if (!/^\d+$/.test(leadId)) return res.status(400).json({ error: "ID de lead inválido." });
  try {
    const [opcoes, motivos] = await Promise.all([opcoesDeEdicao(leadId), motivosDePerda().catch(() => [])]);
    if (!opcoes) return res.status(404).json({ error: "Lead fora dos funis acompanhados pelo painel." });
    const { bruto, ...resto } = opcoes;
    const eventos = google.googleConfigurado() ? await armazenamento.lerEventosDaAgenda().catch(() => ({})) : {};
    res.json({
      ...resto,
      agenda: {
        configurado: google.googleConfigurado(),
        closersComAgenda: (RESPONSAVEIS.closer || []).filter((c) => emailDaAgenda(c.nome)).map((c) => c.nome),
        evento: eventos[leadId] || null,
        duracaoPadraoMin: AGENDA.duracaoPadraoMin,
        enderecoPadrao: AGENDA.enderecoDoEscritorio,
      },
      motivoDePerdaAtual: bruto.loss_reason_id ? Number(bruto.loss_reason_id) : null,
      motivosDePerda: motivos.map((m) => ({ id: Number(m.id), nome: m.name })),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao carregar as opções de edição do lead");
  }
});

// Grava a nova etapa e/ou os responsáveis. O navegador envia também os
// valores que via ao abrir a ficha; se algum mudou no Kommo desde então, nada
// é gravado e a ficha é recarregada.
app.put("/api/leads/:id/edicao", async (req, res) => {
  const leadId = String(req.params.id);
  if (!/^\d+$/.test(leadId)) return res.status(400).json({ error: "ID de lead inválido." });
  const usuario = usuarioDa(req) || (MODO_LOCAL ? "modo local" : null);
  if (!usuario) return res.status(401).json({ error: "Não foi possível identificar quem está editando. Recarregue a página e entre novamente." });
  const corpo = req.body || {};
  try {
    const opcoes = await opcoesDeEdicao(leadId);
    if (!opcoes) return res.status(404).json({ error: "Lead fora dos funis acompanhados pelo painel." });
    const { bruto, colunas, statusAtual, responsaveis } = opcoes;
    const dados = {};
    const mudancas = [];

    if (corpo.etapa && Number(corpo.etapa.statusId) !== statusAtual) {
      if (Number(corpo.etapa.statusAnterior) !== statusAtual) {
        return res.status(409).json({ error: "O lead mudou de etapa no Kommo enquanto a ficha estava aberta. A ficha foi recarregada; confira antes de salvar." });
      }
      const destino = colunas.find((c) => c.id === Number(corpo.etapa.statusId));
      if (!destino) return res.status(400).json({ error: "Etapa inválida para o funil deste lead." });
      dados.status_id = destino.id;
      dados.pipeline_id = Number(bruto.pipeline_id);
      let motivoTexto = "";
      if (destino.perdido && corpo.etapa.motivoPerdaId) {
        const procurar = (lista) => lista.find((m) => Number(m.id) === Number(corpo.etapa.motivoPerdaId));
        let motivo = procurar(await motivosDePerda());
        // Motivo criado no Kommo há pouco: confere de novo, sem o cache.
        if (!motivo) {
          motivosDePerdaEmCache.ate = 0;
          motivo = procurar(await motivosDePerda());
        }
        if (!motivo) return res.status(400).json({ error: "Motivo de perda inválido." });
        dados.loss_reason_id = Number(motivo.id);
        motivoTexto = ` (motivo: ${motivo.name})`;
      }
      const origem = colunas.find((c) => c.id === statusAtual)?.nome || "etapa anterior";
      mudancas.push(`etapa: ${origem} → ${destino.nome}${motivoTexto}`);
    }

    const novosCampos = [];
    for (const r of responsaveis) {
      const pedido = corpo.responsaveis?.[r.papel];
      if (!pedido) continue;
      // Nome digitado que corresponde a um nome oficial é gravado no formato oficial.
      const digitado = String(pedido.valor ?? "").trim().slice(0, 120);
      const novo = r.tipo === "texto" ? nomeOficialDoResponsavel(r.papel, digitado) : digitado;
      if (novo === r.atual) continue;
      if (String(pedido.anterior ?? "").trim() !== r.atual) {
        return res.status(409).json({ error: `O campo ${r.rotulo} mudou no Kommo enquanto a ficha estava aberta. A ficha foi recarregada; confira antes de salvar.` });
      }
      if (r.tipo === "lista" && novo) {
        const opcao = r.opcoes.find((o) => o.valor === novo);
        if (!opcao) return res.status(400).json({ error: `Opção inválida para ${r.rotulo}.` });
        novosCampos.push({ field_id: r.campoId, values: [{ enum_id: opcao.id }] });
      } else {
        novosCampos.push({ field_id: r.campoId, values: novo ? [{ value: novo }] : null });
      }
      mudancas.push(`${r.rotulo}: ${r.atual || "vazio"} → ${novo || "vazio"}`);
    }
    // Data, hora e link da reunião: gravados só no painel. Não entram no
    // Kommo nem na nota do lead, para não alimentar as automações de lá.
    const mudancasDoPainel = [];
    let reuniaoNova = null;
    const pedidoData = corpo.dataDaReuniao;
    if (pedidoData && opcoes.dataDaReuniao) {
      const d = opcoes.dataDaReuniao;
      const novo = pedidoData.valor ? Math.floor(Number(pedidoData.valor)) : null;
      const anterior = pedidoData.anterior ? Math.floor(Number(pedidoData.anterior)) : null;
      const linkNovo = String(pedidoData.link ?? d.linkAtual).trim().slice(0, 500);
      if (linkNovo && !/^https?:\/\//i.test(linkNovo)) return res.status(400).json({ error: "O link da reunião precisa começar com https://." });
      if (novo !== d.atual || linkNovo !== d.linkAtual) {
        if (anterior !== d.atual) {
          return res.status(409).json({ error: "A data da reunião mudou enquanto a ficha estava aberta. A ficha foi recarregada; confira antes de salvar." });
        }
        if (novo !== null && (!Number.isFinite(novo) || novo < 946684800 || novo > 4102444800)) return res.status(400).json({ error: "Data da reunião inválida." });
        reuniaoNova = { inicio: novo, link: linkNovo, usuario, quando: new Date().toISOString() };
        const legivel = (ts) => (ts ? new Date(ts * 1000).toLocaleString("pt-BR", { timeZone: "America/Recife", dateStyle: "short", timeStyle: "short" }) : "vazio");
        if (novo !== d.atual) mudancasDoPainel.push(`data da reunião: ${legivel(d.atual)} → ${legivel(novo)}`);
        if (linkNovo !== d.linkAtual) mudancasDoPainel.push(`link da reunião: ${linkNovo ? "atualizado" : "apagado"}`);
      }
    }
    // Data de chegada (criação) do lead: gravada só no painel, como a da reunião.
    // undefined = sem mudança; null = volta à data original do Kommo.
    let criacaoNova;
    const pedidoCriacao = corpo.dataDeCriacao;
    if (pedidoCriacao && pedidoCriacao.valor && opcoes.dataDeCriacao?.atual) {
      const d = opcoes.dataDeCriacao;
      const novo = Math.floor(Number(pedidoCriacao.valor));
      if (!Number.isFinite(novo) || novo < 946684800 || novo > Math.floor(Date.now() / 1000) + 60) {
        return res.status(400).json({ error: "Data de chegada inválida: não pode ficar no futuro." });
      }
      // O campo de data do navegador não traz segundos: compara por minuto.
      const mesmoMinuto = (a, b) => Math.floor(a / 60) === Math.floor(b / 60);
      if (!mesmoMinuto(novo, d.atual)) {
        if (Math.floor(Number(pedidoCriacao.anterior)) !== d.atual) {
          return res.status(409).json({ error: "A data de chegada mudou enquanto a ficha estava aberta. A ficha foi recarregada; confira antes de salvar." });
        }
        criacaoNova = d.original && mesmoMinuto(novo, d.original) ? null : { criadoEm: novo, usuario, quando: new Date().toISOString() };
        const legivelCriacao = (ts) => new Date(ts * 1000).toLocaleString("pt-BR", { timeZone: "America/Recife", dateStyle: "short", timeStyle: "short" });
        mudancasDoPainel.push(`data de chegada do lead: ${legivelCriacao(d.atual)} → ${legivelCriacao(novo)}${criacaoNova === null ? " (original do Kommo)" : ""}`);
      }
    }
    if (novosCampos.length) dados.custom_fields_values = novosCampos;

    const pedidoAgenda = corpo.agenda && google.googleConfigurado() ? corpo.agenda : null;
    if (!mudancas.length && !mudancasDoPainel.length && !pedidoAgenda) return res.json({ ok: true, semMudanca: true });

    // Situação final do lead, depois desta alteração, para a agenda.
    const closerFinal = (() => {
      const r = responsaveis.find((x) => x.papel === "closer");
      const pedido = corpo.responsaveis?.closer;
      return pedido ? nomeOficialDoResponsavel("closer", String(pedido.valor ?? "").trim()) : r?.atual || "";
    })();
    const inicioFinal = opcoes.dataDaReuniao
      ? corpo.dataDaReuniao ? (corpo.dataDaReuniao.valor ? Math.floor(Number(corpo.dataDaReuniao.valor)) : null) : opcoes.dataDaReuniao.atual
      : null;
    const destinoPerdido = dados.status_id ? Boolean(colunas.find((c) => c.id === dados.status_id)?.perdido) : false;
    // A lista completa de leads só é preciso para a agenda; sem agenda, a
    // gravação não espera por ela.
    const precisaDaAgenda = google.googleConfigurado() && Boolean(pedidoAgenda || destinoPerdido || (corpo.dataDaReuniao && !inicioFinal));
    const leadNormalizado = precisaDaAgenda ? (await obterLeads()).leads.find((l) => String(l.id) === leadId) : null;

    if (mudancas.length) await kommo.atualizarLead(leadId, dados);
    if (reuniaoNova) await armazenamento.gravarReuniaoDoPainel(leadId, reuniaoNova);
    if (criacaoNova !== undefined) await armazenamento.gravarDataDeCriacao(leadId, criacaoNova);
    if (mudancas.length || reuniaoNova || criacaoNova !== undefined) esquecerDadosEmCache();

    let agenda = null;
    if (precisaDaAgenda) {
      agenda = await sincronizarAgenda({
        leadId,
        bruto,
        lead: leadNormalizado,
        campanha: opcoes.campanha,
        closer: closerFinal,
        inicio: inicioFinal,
        cancelar: destinoPerdido || !inicioFinal || pedidoAgenda?.sincronizar === false,
        pedido: pedidoAgenda || {},
      });
      if (agenda?.mudanca) mudancasDoPainel.push(agenda.mudanca);
    }
    const todas = [...mudancas, ...mudancasDoPainel];
    if (!todas.length) return res.json({ ok: true, semMudanca: true, agenda });

    // A nota no Kommo só fala do que mudou no Kommo (etapa e responsáveis).
    const quando = new Date().toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Recife" });
    await Promise.all([
      mudancas.length
        ? kommo.anotarNoLead(leadId, `Alterado pelo painel por ${usuario} em ${quando}: ${mudancas.join("; ")}.`).catch((e) => console.error("Falha ao anotar no Kommo:", e.message))
        : null,
      registrarAlteracao(req, "Lead alterado pela ficha", { leadId, detalhe: todas.join("; ") }),
    ]);
    res.json({ ok: true, mudancas: todas, agenda });
  } catch (erro) {
    if (erro.response?.status === 400) {
      console.error("Kommo recusou a alteração:", JSON.stringify(erro.response.data || {}).slice(0, 500));
      return res.status(400).json({ error: "O Kommo recusou a alteração. Se a etapa exige campos obrigatórios no Kommo, preencha-os lá." });
    }
    if (erro.response?.status === 403 || erro.response?.status === 401) return res.status(502).json({ error: "O Kommo recusou a gravação. O token do painel pode não ter permissão de escrita." });
    responderErro(res, erro, "Falha ao alterar o lead no Kommo");
  }
});

// --- Anexos do lead ------------------------------------------------------------
//
// Os arquivos ficam no Kommo (aba de mídia do lead). O painel lista, envia,
// abre, baixa e apaga, sempre deixando uma nota no lead com quem fez e quando.

const TAMANHO_MAXIMO_DO_ANEXO = 20 * 1024 * 1024;
// Só imagens comuns e PDF abrem dentro do navegador; o resto é baixado, para
// que um arquivo enviado (HTML, SVG) nunca rode como página do painel.
const ABRE_NO_NAVEGADOR = /^(image\/(png|jpe?g|gif|webp)|application\/pdf)$/i;

async function leadAcompanhado(leadId) {
  const { valor: mapeamento } = await obterMapeamento();
  const bruto = await kommo.buscarLead(leadId);
  return Boolean(mapeamento.campanhaPorFunil.get(Number(bruto.pipeline_id)));
}

function erroDeArquivos(res, erro, contexto) {
  const status = erro.response?.status;
  if (status === 401 || status === 403) {
    return res.status(502).json({ error: "O Kommo recusou o acesso aos arquivos. A integração do painel no Kommo precisa da permissão de acesso a arquivos (e de apagar arquivos, para excluir)." });
  }
  if (status === 404) return res.status(404).json({ error: "Lead ou arquivo não encontrado no Kommo." });
  return responderErro(res, erro, contexto);
}

const nomeSeguro = (nome) => String(nome || "arquivo").replace(/[\r\n"\\/]/g, "_").slice(0, 180) || "arquivo";
const arquivoParaPainel = (f, autoria) => ({
  uuid: String(f.uuid),
  nome: f.name || f.sanitized_name || "arquivo",
  tamanho: Number(f.size) || 0,
  tipo: f.metadata?.mime_type || "",
  extensao: f.metadata?.extension || "",
  criadoEm: f.created_at ? new Date(f.created_at * 1000).toISOString() : null,
  abreNoNavegador: ABRE_NO_NAVEGADOR.test(f.metadata?.mime_type || ""),
  autoria: autoria || null,
});

app.get("/api/leads/:id/anexos", async (req, res) => {
  const leadId = String(req.params.id);
  if (!/^\d+$/.test(leadId)) return res.status(400).json({ error: "ID de lead inválido." });
  try {
    if (!(await leadAcompanhado(leadId))) return res.status(404).json({ error: "Lead fora dos funis acompanhados pelo painel." });
    const uuids = await kommo.listarUuidsDosArquivosDoLead(leadId);
    const [arquivos, autorias] = await Promise.all([kommo.detalharArquivos(uuids), armazenamento.lerAutoriaDosAnexos().catch(() => ({}))]);
    const ativos = arquivos.filter((f) => !f.deleted_at && !f.is_trashed);
    ativos.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    res.json({ total: ativos.length, arquivos: ativos.map((f) => arquivoParaPainel(f, autorias[String(f.uuid)])), tamanhoMaximo: TAMANHO_MAXIMO_DO_ANEXO });
  } catch (erro) {
    erroDeArquivos(res, erro, "Falha ao listar os anexos do lead");
  }
});

app.post("/api/leads/:id/anexos", express.raw({ type: () => true, limit: TAMANHO_MAXIMO_DO_ANEXO }), async (req, res) => {
  const leadId = String(req.params.id);
  if (!/^\d+$/.test(leadId)) return res.status(400).json({ error: "ID de lead inválido." });
  const conteudo = Buffer.isBuffer(req.body) ? req.body : null;
  if (!conteudo || !conteudo.length) return res.status(400).json({ error: "Arquivo vazio." });
  let nome;
  try {
    nome = nomeSeguro(decodeURIComponent(String(req.get("x-nome-arquivo") || "")));
  } catch {
    nome = "arquivo";
  }
  const tipo = String(req.get("x-tipo-arquivo") || "").slice(0, 120);
  const usuario = usuarioDa(req) || (MODO_LOCAL ? "modo local" : null);
  if (!usuario) return res.status(401).json({ error: "Não foi possível identificar quem está enviando. Recarregue a página e entre novamente." });
  try {
    if (!(await leadAcompanhado(leadId))) return res.status(404).json({ error: "Lead fora dos funis acompanhados pelo painel." });
    const arquivo = await kommo.enviarArquivo(nome, tipo, conteudo);
    await kommo.ligarArquivoAoLead(leadId, arquivo.uuid);
    const autoria = { usuario, quando: new Date().toISOString() };
    const quando = new Date().toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Recife" });
    await Promise.all([
      armazenamento.gravarAutoriaDoAnexo(arquivo.uuid, autoria).catch((e) => console.error("Falha ao guardar a autoria do anexo:", e.message)),
      kommo.anotarNoLead(leadId, `Arquivo "${nome}" anexado pelo painel por ${usuario} em ${quando}.`).catch((e) => console.error("Falha ao anotar no Kommo:", e.message)),
      registrarAlteracao(req, "Arquivo anexado ao lead", { leadId, detalhe: nome }),
    ]);
    atualizarEventoDoLead(leadId);
    res.json({ arquivo: arquivoParaPainel({ ...arquivo, metadata: arquivo.metadata || { mime_type: tipo } }, autoria) });
  } catch (erro) {
    erroDeArquivos(res, erro, "Falha ao enviar o arquivo ao Kommo");
  }
});

// Abre (imagens e PDF) ou baixa o arquivo. Só serve arquivos ligados ao lead.
app.get("/api/leads/:id/anexos/:uuid", async (req, res) => {
  const leadId = String(req.params.id);
  const uuid = String(req.params.uuid);
  if (!/^\d+$/.test(leadId) || !/^[\w-]{8,64}$/.test(uuid)) return res.status(400).json({ error: "Arquivo inválido." });
  try {
    if (!(await leadAcompanhado(leadId))) return res.status(404).json({ error: "Lead fora dos funis acompanhados pelo painel." });
    const uuids = await kommo.listarUuidsDosArquivosDoLead(leadId);
    if (!uuids.includes(uuid)) return res.status(404).json({ error: "Arquivo não encontrado neste lead." });
    const [arquivo] = await kommo.detalharArquivos([uuid]);
    const link = arquivo?._links?.download?.href || arquivo?._links?.download_version?.href;
    if (!link) return res.status(502).json({ error: "O Kommo não informou o link de download do arquivo." });
    const resposta = await kommo.baixarArquivo(link);
    const tipo = arquivo.metadata?.mime_type || resposta.headers["content-type"] || "application/octet-stream";
    const abrir = ABRE_NO_NAVEGADOR.test(tipo) && req.query.baixar !== "1";
    const nome = nomeSeguro(arquivo.name);
    res.set("Content-Type", abrir ? tipo : "application/octet-stream");
    res.set("Content-Disposition", `${abrir ? "inline" : "attachment"}; filename="${nome.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(nome)}`);
    res.set("X-Content-Type-Options", "nosniff");
    if (resposta.headers["content-length"]) res.set("Content-Length", resposta.headers["content-length"]);
    resposta.data.pipe(res);
  } catch (erro) {
    erroDeArquivos(res, erro, "Falha ao baixar o arquivo do Kommo");
  }
});

// Apaga o anexo: desliga do lead e manda o arquivo para a lixeira do Kommo,
// onde ele ainda pode ser recuperado por 30 dias.
app.delete("/api/leads/:id/anexos/:uuid", async (req, res) => {
  const leadId = String(req.params.id);
  const uuid = String(req.params.uuid);
  if (!/^\d+$/.test(leadId) || !/^[\w-]{8,64}$/.test(uuid)) return res.status(400).json({ error: "Arquivo inválido." });
  const usuario = usuarioDa(req) || (MODO_LOCAL ? "modo local" : null);
  if (!usuario) return res.status(401).json({ error: "Não foi possível identificar quem está apagando. Recarregue a página e entre novamente." });
  try {
    if (!(await leadAcompanhado(leadId))) return res.status(404).json({ error: "Lead fora dos funis acompanhados pelo painel." });
    const uuids = await kommo.listarUuidsDosArquivosDoLead(leadId);
    if (!uuids.includes(uuid)) return res.status(404).json({ error: "Arquivo não encontrado neste lead." });
    const [arquivo] = await kommo.detalharArquivos([uuid]).catch(() => []);
    const nome = arquivo?.name || "arquivo";
    await kommo.desligarArquivoDoLead(leadId, uuid);
    let naLixeira = true;
    try {
      await kommo.apagarArquivoDoDrive(uuid);
    } catch (erro) {
      naLixeira = false;
      console.error("Arquivo desligado do lead, mas não foi para a lixeira do Kommo:", erro.response?.status || erro.message);
    }
    const quando = new Date().toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Recife" });
    await Promise.all([
      armazenamento.gravarAutoriaDoAnexo(uuid, null).catch(() => {}),
      kommo.anotarNoLead(leadId, `Arquivo "${nome}" apagado pelo painel por ${usuario} em ${quando}.`).catch((e) => console.error("Falha ao anotar no Kommo:", e.message)),
      registrarAlteracao(req, "Arquivo do lead apagado", { leadId, detalhe: nome }),
    ]);
    atualizarEventoDoLead(leadId);
    res.json({ ok: true, naLixeira });
  } catch (erro) {
    erroDeArquivos(res, erro, "Falha ao apagar o arquivo no Kommo");
  }
});

const leadInformado = (req) => (/^\d{1,15}$/.test(String(req.body?.leadId ?? req.query?.leadId ?? "")) ? String(req.body?.leadId ?? req.query?.leadId) : null);

app.get("/api/registro", async (req, res) => {
  try {
    const lista = await armazenamento.lerRegistroDeAlteracoes();
    res.json({ total: lista.length, entradas: lista.slice(-300).reverse() });
  } catch (erro) {
    responderErro(res, erro, "Falha ao ler o registro de alterações");
  }
});

app.get("/api/exclusoes", async (req, res) => {
  try {
    res.json(await armazenamento.lerExclusoes());
  } catch (erro) {
    responderErro(res, erro, "Falha ao ler as exclusões");
  }
});

app.post("/api/excluir-evento", async (req, res) => {
  const eventId = req.body?.eventId ? String(req.body.eventId) : "";
  if (!eventId) return res.status(400).json({ error: "eventId é obrigatório." });
  try {
    const lista = await armazenamento.lerExclusoes();
    if (!lista.some((e) => String(e.eventId) === eventId)) {
      lista.push({
        eventId,
        motivo: String(req.body.motivo || "Movimentação indevida, excluída do cálculo pelo painel").slice(0, 300),
        criadoEm: new Date().toISOString(),
        usuario: req.get("x-usuario") || null,
      });
      await armazenamento.gravarExclusoes(lista);
      // A exclusão e a correção de um mesmo evento são mutuamente exclusivas.
      const correcoes = await armazenamento.lerCorrecoes();
      const semEste = correcoes.filter((c) => String(c.eventId) !== eventId);
      if (semEste.length !== correcoes.length) await armazenamento.gravarCorrecoes(semEste);
      await registrarAlteracao(req, "Movimentação excluída do cálculo", { leadId: leadInformado(req), eventId, motivo: lista.at(-1).motivo });
    }
    res.json({ ok: true });
  } catch (erro) {
    responderErro(res, erro, "Falha ao gravar a exclusão");
  }
});

app.delete("/api/excluir-evento/:eventId", async (req, res) => {
  try {
    const eventId = String(req.params.eventId);
    const lista = (await armazenamento.lerExclusoes()).filter((e) => String(e.eventId) !== eventId);
    await armazenamento.gravarExclusoes(lista);
    await registrarAlteracao(req, "Exclusão revertida", { leadId: leadInformado(req), eventId });
    res.json({ ok: true });
  } catch (erro) {
    responderErro(res, erro, "Falha ao reverter a exclusão");
  }
});

app.get("/api/correcoes", async (req, res) => {
  try {
    res.json(await armazenamento.lerCorrecoes());
  } catch (erro) {
    responderErro(res, erro, "Falha ao ler as correções");
  }
});

// Reescreve, para efeito de cálculo, a etapa de destino de um evento
// (obrigatória), a de origem e a data e hora (opcionais).
app.post("/api/corrigir-evento", async (req, res) => {
  const { novaEtapaOrigem, novaEtapaDestino, novaDataHora, motivo } = req.body || {};
  const eventId = req.body?.eventId ? String(req.body.eventId) : "";
  if (!eventId) return res.status(400).json({ error: "eventId é obrigatório." });
  if (!ETAPA_POR_CHAVE.has(novaEtapaDestino)) return res.status(400).json({ error: "Etapa de destino inválida." });
  if (novaEtapaOrigem && !ETAPA_POR_CHAVE.has(novaEtapaOrigem)) {
    return res.status(400).json({ error: "Etapa de origem inválida." });
  }
  if (novaDataHora && Number.isNaN(new Date(novaDataHora).getTime())) {
    return res.status(400).json({ error: "Data e hora inválidas." });
  }
  try {
    const exclusoes = await armazenamento.lerExclusoes();
    const semEste = exclusoes.filter((e) => String(e.eventId) !== eventId);
    if (semEste.length !== exclusoes.length) await armazenamento.gravarExclusoes(semEste);

    const lista = (await armazenamento.lerCorrecoes()).filter((c) => String(c.eventId) !== eventId);
    lista.push({
      eventId,
      novaEtapaOrigem: novaEtapaOrigem || null,
      novaEtapaDestino,
      novaDataHora: novaDataHora || null,
      motivo: String(motivo || "Etapa ou horário ajustados pelo painel").slice(0, 300),
      criadoEm: new Date().toISOString(),
      usuario: req.get("x-usuario") || null,
    });
    await armazenamento.gravarCorrecoes(lista);
    await registrarAlteracao(req, "Movimentação corrigida", {
      leadId: leadInformado(req),
      eventId,
      motivo: lista.at(-1).motivo,
      detalhe: `${novaEtapaOrigem ? `${nomeDaEtapa(novaEtapaOrigem)} para ` : "Destino: "}${nomeDaEtapa(novaEtapaDestino)}`,
    });
    res.json({ ok: true });
  } catch (erro) {
    responderErro(res, erro, "Falha ao gravar a correção");
  }
});

app.delete("/api/corrigir-evento/:eventId", async (req, res) => {
  try {
    const eventId = String(req.params.eventId);
    const lista = (await armazenamento.lerCorrecoes()).filter((c) => String(c.eventId) !== eventId);
    await armazenamento.gravarCorrecoes(lista);
    await registrarAlteracao(req, "Correção revertida", { leadId: leadInformado(req), eventId });
    res.json({ ok: true });
  } catch (erro) {
    responderErro(res, erro, "Falha ao reverter a correção");
  }
});

// --- Metas mensais -------------------------------------------------------------

const CHAVES_DE_META = METAS_MENSAIS.map((m) => m.chave);
const metasPadrao = () => Object.fromEntries(METAS_MENSAIS.map((m) => [m.chave, m.meta]));
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;

// Metas de um mês: as definidas para ele ou, sem elas, as do mês definido mais
// recente anterior a ele. Sem nenhuma definição, valem as metas padrão.
async function metasDoMes(mes) {
  const definidas = await armazenamento.lerMetasDefinidas();
  if (definidas[mes]) return { valores: { ...metasPadrao(), ...definidas[mes] }, origem: "definida" };
  const anterior = Object.keys(definidas).filter((m) => m < mes).sort().at(-1);
  if (anterior) return { valores: { ...metasPadrao(), ...definidas[anterior] }, origem: `herdada de ${anterior}` };
  return { valores: metasPadrao(), origem: "padrão" };
}

app.get("/api/metas", async (req, res) => {
  const mes = String(req.query.mes || "");
  if (!MES.test(mes)) return res.status(400).json({ error: "Informe o mês no formato AAAA-MM." });
  try {
    const { valores, origem } = await metasDoMes(mes);
    res.json({
      mes,
      origem,
      itens: METAS_MENSAIS.map((m) => ({ chave: m.chave, rotulo: m.rotulo, meta: valores[m.chave] })),
      taxasDeReferencia: TAXAS_DE_REFERENCIA,
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao ler as metas");
  }
});

app.put("/api/metas", async (req, res) => {
  const mes = String(req.body?.mes || "");
  if (!MES.test(mes)) return res.status(400).json({ error: "Informe o mês no formato AAAA-MM." });
  const novas = {};
  for (const chave of CHAVES_DE_META) {
    const valor = Number(req.body?.[chave]);
    if (!Number.isInteger(valor) || valor < 0 || valor > 100000) {
      return res.status(400).json({ error: "Cada meta deve ser um número inteiro entre 0 e 100.000." });
    }
    novas[chave] = valor;
  }
  try {
    const { valores: antes } = await metasDoMes(mes);
    const definidas = await armazenamento.lerMetasDefinidas();
    definidas[mes] = novas;
    await armazenamento.gravarMetasDefinidas(definidas);
    const resumo = (v) => METAS_MENSAIS.map((m) => `${m.rotulo.toLowerCase()} ${v[m.chave]}`).join(", ");
    await registrarAlteracao(req, "Metas do mês alteradas", { detalhe: `${mes}: ${resumo(antes)} → ${resumo(novas)}` });
    res.json({ ok: true, mes, ...novas });
  } catch (erro) {
    responderErro(res, erro, "Falha ao gravar as metas");
  }
});

// --- Acontecimentos do dia -----------------------------------------------------

// Agendamentos, reuniões realizadas e não realizadas, remarcações e contratos
// de um dia, em ordem de horário. As regras são as mesmas dos cartões.
app.get("/api/acontecimentos", async (req, res) => {
  const dia = String(req.query.dia || "");
  const periodo = lerPeriodo({ query: { inicio: dia, fim: dia } });
  if (!periodo) return res.status(400).json({ error: "Informe o dia no formato AAAA-MM-DD." });
  try {
    const { leads, eventosPorLead } = await prepararPeriodo(periodo);
    const agora = Math.floor(Date.now() / 1000);
    const { acontecimentos } = calcularEscopo({
      leads,
      eventosPorLead,
      deTs: periodo.deTs,
      ateTs: periodo.ateTs,
      agora,
      incluirAcontecimentos: true,
    });
    const porId = new Map(leads.map((l) => [l.id, l]));
    const lista = acontecimentos.map((a) => {
      const lead = porId.get(a.leadId);
      return {
        em: iso(a.ts),
        tipo: a.tipo,
        detalhe: a.detalhe,
        de: a.de ? nomeDaEtapa(a.de) : null,
        para: nomeDaEtapa(a.para),
        lead: { id: lead.id, nome: lead.nome, campanha: lead.campanha },
        responsaveis: lead.responsaveis,
      };
    });
    const totais = {};
    for (const a of lista) totais[a.tipo] = (totais[a.tipo] || 0) + 1;
    res.json({ dia, totais, acontecimentos: lista });
  } catch (erro) {
    responderErro(res, erro, "Falha ao listar os acontecimentos do dia");
  }
});

// --- Tráfego e campanhas -------------------------------------------------------

const DATA = /^\d{4}-\d{2}-\d{2}$/;

function periodoDe(inicio, fim) {
  return lerPeriodo({ query: { inicio, fim } });
}

// Análise de tráfego de um período, opcionalmente restrita a uma campanha.
async function baseDoTrafego(periodo, { apenasNovos, campanha }) {
  // Com apenasNovos, a análise acompanha os leads que chegaram no período até
  // hoje: entram só os criados entre o início e o fim, mas as movimentações
  // consideradas vão até a data atual. Assim, um lead que chegou na semana e
  // fechou contrato na semana seguinte aparece como fechado na sua semana de
  // chegada. Sem apenasNovos, valem só as movimentações do período.
  const hoje = dataLocal(Math.floor(Date.now() / 1000));
  const periodoDosEventos = apenasNovos && periodo.fim < hoje ? lerPeriodo({ query: { inicio: periodo.inicio, fim: hoje } }) : periodo;
  const { leads, eventosPorLead } = await prepararPeriodo(periodoDosEventos);
  const doEscopo = campanha && campanha !== "TODAS" ? leads.filter((l) => l.campanha === campanha) : leads;
  return { leads: doEscopo, eventosPorLead };
}

async function calcularAnaliseDeTrafego(periodo, opcoes) {
  const { leads, eventosPorLead } = await baseDoTrafego(periodo, opcoes);
  return analisarTrafego({ leads, eventosPorLead, deTs: periodo.deTs, ateTs: periodo.ateTs, apenasNovos: opcoes.apenasNovos });
}

// Semanas salvas guardam o orçamento, as decisões e as observações; os números
// dos leads são sempre recalculados, com os leads que chegaram em cada semana
// acompanhados até hoje. Uma única leitura do Kommo atende todas as semanas.
async function comAnaliseAtual(registros) {
  if (!registros.length) return registros;
  const hoje = dataLocal(Math.floor(Date.now() / 1000));
  const inicio = registros.map((r) => r.inicio).sort()[0];
  const fim = [hoje, ...registros.map((r) => r.fim)].sort().at(-1);
  const { leads, eventosPorLead } = await prepararPeriodo(lerPeriodo({ query: { inicio, fim } }));
  return registros.map((r) => {
    const semana = lerPeriodo({ query: { inicio: r.inicio, fim: r.fim } });
    const apenasNovos = r.analise?.apenasNovos ?? true;
    return { ...r, analise: analisarTrafego({ leads, eventosPorLead, deTs: semana.deTs, ateTs: semana.ateTs, apenasNovos }) };
  });
}

// Resumo para o núcleo: um quadro por campanha do núcleo, com as campanhas
// do Meta lado a lado, no formato da planilha da coordenação. O valor
// investido vem do Meta quando o token está configurado; sem ele, vale o valor
// digitado no próprio resumo para aquele período.
// Quadros do resumo. "ir" junta as campanhas cujo código começa com IR
// (formulário e WhatsApp); "todas" junta as três. O código de um quadro
// unificado é a junção dos códigos, usada também para guardar o valor digitado.
function quadrosDoResumo(juntar) {
  const unico = (c) => ({ codigo: c.codigo, codigos: [c.codigo], titulo: c.tituloNoResumo || c.nome || c.codigo });
  const unido = (lista, titulo) => ({ codigo: lista.map((c) => c.codigo).join("+"), codigos: lista.map((c) => c.codigo), titulo });
  if (juntar === "todas") return [unido(CAMPANHAS, "Todas as campanhas do núcleo")];
  if (juntar === "ir") {
    const ir = CAMPANHAS.filter((c) => /^IR\b/i.test(c.codigo));
    if (ir.length < 2) return CAMPANHAS.map(unico);
    const quadros = [];
    for (const c of CAMPANHAS) {
      if (!ir.includes(c)) quadros.push(unico(c));
      else if (c === ir[0]) quadros.push(unido(ir, "IR · formulário e WhatsApp"));
    }
    return quadros;
  }
  return CAMPANHAS.map(unico);
}

app.get("/api/trafego/resumo-nucleo", async (req, res) => {
  const periodo = lerPeriodo(req);
  if (!periodo) return res.status(400).json({ error: "Informe inicio e fim no formato AAAA-MM-DD." });
  const apenasNovos = req.query.apenasNovos === "true";
  // Colunas de cada quadro: campanha do Meta, conjunto de anúncios ou anúncio.
  // "todos": uma coluna por combinação campanha + conjunto + anúncio.
  // "nucleo": uma coluna por campanha do núcleo (IR, IR - WhatsApp, Reajuste).
  const nivel = ["conjunto", "anuncio", "todos", "nucleo"].includes(req.query.colunas) ? req.query.colunas : "campanha";
  // Quadros: um por campanha, os dois de IR juntos, ou as três juntas. Com as
  // campanhas do núcleo nas colunas, o quadro é um só: um quadro por campanha
  // teria uma coluna única.
  const juntar = nivel === "nucleo" ? "todas" : ["ir", "todas"].includes(req.query.juntar) ? req.query.juntar : "nao";
  const SEPARADOR = "\u241f";
  try {
    const hoje = dataLocal(Math.floor(Date.now() / 1000));
    const periodoDosEventos = apenasNovos && periodo.fim < hoje ? lerPeriodo({ query: { inicio: periodo.inicio, fim: hoje } }) : periodo;
    const [{ leads, eventosPorLead }, valores] = await Promise.all([prepararPeriodo(periodoDosEventos), armazenamento.lerValoresDoResumo().catch(() => ({}))]);
    const meta = { configurado: metaConfigurado(), erro: null };
    let linhasDoMeta = null;
    if (meta.configurado) {
      try {
        linhasDoMeta = await buscarGastoDoMeta(periodo.inicio, periodo.fim);
      } catch (erro) {
        meta.erro = erro.message || "Falha ao consultar o Meta.";
      }
    }
    const chaveDoPeriodo = `${periodo.inicio}|${periodo.fim}`;
    const blocos = quadrosDoResumo(juntar).map((c) => {
      const doQuadro = leads.filter((l) => c.codigos.includes(l.campanha));
      const analise = analisarTrafego({ leads: doQuadro, eventosPorLead, deTs: periodo.deTs, ateTs: periodo.ateTs, apenasNovos });
      const consolidadosDoQuadro = () => consolidarLeads({ leads: doQuadro, eventosPorLead, deTs: periodo.deTs, ateTs: periodo.ateTs, apenasNovos });
      const doNivel =
        nivel === "nucleo"
          ? agruparPorCampanhaDoNucleo(consolidadosDoQuadro())
          : nivel === "todos"
          ? agruparEComputar(
              consolidarLeads({ leads: doQuadro, eventosPorLead, deTs: periodo.deTs, ateTs: periodo.ateTs, apenasNovos }),
              (l) => [l.campanhaMeta, l.conjunto, l.anuncio].map((x) => x || "(não informado)").join(SEPARADOR),
            )
          : { campanha: analise.porCampanhaMeta, conjunto: analise.porConjunto, anuncio: analise.porAnuncio }[nivel];
      // O gasto do Meta só é associado por campanha; nos outros níveis, o valor é digitado.
      const grupos = linhasDoMeta && nivel === "campanha" ? associarInvestimentoPorCampanha(doNivel, linhasDoMeta) : doNivel;
      // Valor digitado: o do próprio quadro; num quadro unificado sem valor
      // próprio, a soma do que foi digitado em cada campanha que ele reúne.
      const doPeriodo = valores[chaveDoPeriodo] || {};
      const digitadoNo = (codigo, chave) => doPeriodo[codigo]?.[chave] ?? null;
      const valorDigitado = (chave) => {
        const proprio = digitadoNo(c.codigo, chave);
        if (proprio !== null || c.codigos.length === 1) return proprio;
        const partes = c.codigos.map((codigo) => digitadoNo(codigo, chave)).filter((v) => v !== null);
        return partes.length ? Math.round(partes.reduce((a, b) => a + b, 0) * 100) / 100 : null;
      };
      // As campanhas do núcleo ficam na ordem da configuração; os demais, por nome.
      const campanhas = (nivel === "nucleo" ? [...grupos] : [...grupos].sort((a, b) => String(a.grupo).localeCompare(String(b.grupo), "pt-BR", { numeric: true })))
        .map((g) => {
          const doMeta = g.investido ?? null;
          // Por campanha do núcleo não há valor próprio: ele é digitado por campanha do Meta, conjunto ou anúncio.
          const digitado = nivel === "nucleo" ? null : valorDigitado(nivel === "campanha" ? g.grupo : `${nivel}:${g.grupo}`);
          return {
            grupo: g.grupo,
            ...(nivel === "todos" ? { partes: String(g.grupo).split(SEPARADOR) } : {}),
            valor: doMeta ?? digitado,
            origemDoValor: doMeta !== null ? "meta" : digitado !== null ? "digitado" : null,
            leads: g.totalLeads,
            qualificados: g.qualificados,
            reunioesMarcadas: g.reuniao,
            reunioesRealizadas: g.realizadas,
            contratosFechados: g.contratoFechado,
            listas: { leads: g.leads, qualificados: g.leadsQualificados, reunioesMarcadas: g.leadsReuniao, reunioesRealizadas: g.leadsRealizadas, contratosFechados: g.leadsFechados },
            saidas: g.saidas,
          };
        });
      return { codigo: c.codigo, titulo: c.titulo, campanhas };
    });
    res.json({ inicio: periodo.inicio, fim: periodo.fim, apenasNovos, nivel, juntar, meta, blocos });
  } catch (erro) {
    responderErro(res, erro, "Falha ao montar o resumo para o núcleo");
  }
});

app.put("/api/trafego/resumo-nucleo/valor", async (req, res) => {
  const { inicio, fim, campanha } = req.body || {};
  const nivelDoValor = ["conjunto", "anuncio", "todos"].includes(req.body?.nivel) ? req.body.nivel : "campanha";
  const grupo = req.body?.grupo && nivelDoValor !== "campanha" ? `${nivelDoValor}:${req.body.grupo}` : req.body?.grupo;
  const periodo = lerPeriodo({ query: { inicio, fim } });
  const codigosValidos = String(campanha || "").split("+");
  if (!periodo || !campanha || !codigosValidos.every((k) => CAMPANHAS.some((c) => c.codigo === k)) || !grupo || String(grupo).length > 300) {
    return res.status(400).json({ error: "Dados inválidos." });
  }
  const bruto = req.body.valor;
  const valor = bruto === null || bruto === "" ? null : Math.round(Number(bruto) * 100) / 100;
  if (valor !== null && (!Number.isFinite(valor) || valor < 0 || valor > 10_000_000)) return res.status(400).json({ error: "Valor inválido." });
  try {
    await armazenamento.gravarValorDoResumo(`${periodo.inicio}|${periodo.fim}`, campanha, String(grupo), valor);
    await registrarAlteracao(req, "Valor investido digitado no resumo do núcleo", {
      detalhe: `${campanha} · ${grupo} · ${periodo.inicio} a ${periodo.fim}: ${valor === null ? "apagado" : valor.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}`,
    });
    res.json({ ok: true, valor });
  } catch (erro) {
    responderErro(res, erro, "Falha ao gravar o valor");
  }
});

app.get("/api/analise-trafego", async (req, res) => {
  const periodo = lerPeriodo(req);
  if (!periodo) return res.status(400).json({ error: "Informe inicio e fim no formato AAAA-MM-DD." });
  try {
    const apenasNovos = req.query.apenasNovos === "true";
    const analise = await calcularAnaliseDeTrafego(periodo, {
      apenasNovos,
      campanha: req.query.campanha,
    });
    // resumo=1 (mural): só as contagens por estado e por região, sem leads.
    if (req.query.resumo === "1") {
      const contagens = (lista) => (lista || []).map((g) => ({ grupo: g.grupo, totalLeads: g.totalLeads }));
      return res.json({ totalLeads: analise.totalLeads, porEstado: contagens(analise.porEstado), porRegiao: contagens(analise.porRegiao) });
    }
    // Os indicadores de aquisição e de atividade são independentes do filtro.
    // Quando a tela acompanha só os contatos novos até hoje, calcula-se também
    // a atividade estrita do período para exibir os leads antigos movimentados
    // sem misturá-los à contagem de novos leads.
    const atividade = apenasNovos
      ? await calcularAnaliseDeTrafego(periodo, { apenasNovos: false, campanha: req.query.campanha })
      : analise;
    Object.assign(analise, {
      totalLeadsNoPeriodo: atividade.totalLeads,
      totalNovosContatos: atividade.totalNovosContatos,
      totalCriadosEmOutraEtapa: atividade.totalCriadosEmOutraEtapa,
      totalAntigosMovimentados: atividade.totalAntigosMovimentados,
      totalMovimentadosSemDataCriacao: atividade.totalMovimentadosSemDataCriacao,
      leadsNovosContatos: atividade.leadsNovosContatos,
      leadsCriadosEmOutraEtapa: atividade.leadsCriadosEmOutraEtapa,
      leadsAntigosMovimentados: atividade.leadsAntigosMovimentados,
      leadsMovimentadosSemDataCriacao: atividade.leadsMovimentadosSemDataCriacao,
      todosOsLeadsNoPeriodo: atividade.todosOsLeads,
    });
    // Valor investido por campanha, lido do Meta quando o token está
    // configurado. Uma falha do Meta não impede a resposta: o valor fica vazio.
    analise.investimento = { configurado: metaConfigurado(), erro: null };
    if (metaConfigurado()) {
      try {
        const linhas = await buscarGastoDoMeta(periodo.inicio, periodo.fim);
        analise.porCampanhaMeta = associarInvestimentoPorCampanha(analise.porCampanhaMeta, linhas);
      } catch (erro) {
        analise.investimento.erro = erro.message || "Falha ao consultar o Meta.";
      }
    }
    res.json(analise);
  } catch (erro) {
    responderErro(res, erro, "Falha ao montar a análise de tráfego");
  }
});

// Pré-qualificados pelo questionário: classifica os leads do período pelas
// respostas gravadas nos campos do Kommo (regras em PRE_QUALIFICACAO, no
// config.js), por anúncio, conjunto ou campanha do Meta. Não altera nada no
// Kommo e não muda a contagem de "qualificados", que continua sendo só a da equipe.
app.get("/api/trafego/pre-qualificados", async (req, res) => {
  const periodo = lerPeriodo(req);
  if (!periodo) return res.status(400).json({ error: "Informe inicio e fim no formato AAAA-MM-DD." });
  try {
    const apenasNovos = req.query.apenasNovos === "true";
    const { leads, eventosPorLead } = await baseDoTrafego(periodo, { apenasNovos, campanha: req.query.campanha });
    const consolidados = consolidarLeads({ leads, eventosPorLead, deTs: periodo.deTs, ateTs: periodo.ateTs, apenasNovos });
    // Sem a lista de campos da conta não dá para localizar as respostas pelo nome.
    const definicoes = await camposDaConta();
    res.json({ ...analisarPreQualificacao({ consolidados, leads, definicoes, agruparPor: req.query.agruparPor }), apenasNovos });
  } catch (erro) {
    responderErro(res, erro, "Falha ao montar os pré-qualificados");
  }
});

// Lê a semana indicada na requisição (query ou corpo). Responde 400 ou 404 e
// devolve null quando não há o que processar.
async function semanaDaRequisicao(req, res) {
  const inicio = req.body?.inicio || req.query.inicio;
  const fim = req.body?.fim || req.query.fim;
  if (!DATA.test(inicio || "") || !DATA.test(fim || "")) {
    res.status(400).json({ error: "Informe inicio e fim no formato AAAA-MM-DD." });
    return null;
  }
  const registro = await armazenamento.lerSemana(inicio, fim);
  if (!registro) {
    res.status(404).json({ error: "Semana não encontrada. Salve a semana antes." });
    return null;
  }
  return registro;
}

const texto = (valor, limite = 1000) => String(valor ?? "").trim().slice(0, limite);

// Salva o período como uma semana do histórico. Regravar a mesma semana
// atualiza a análise e preserva custo, decisões e observações.
app.post("/api/trafego/salvar-semana", async (req, res) => {
  const periodo = periodoDe(req.body?.inicio, req.body?.fim);
  if (!periodo) return res.status(400).json({ error: "Informe inicio e fim no formato AAAA-MM-DD." });
  try {
    const analise = await calcularAnaliseDeTrafego(periodo, { apenasNovos: Boolean(req.body.apenasNovos) });
    const existente = await armazenamento.lerSemana(periodo.inicio, periodo.fim);
    const registro = await armazenamento.gravarSemana({
      inicio: periodo.inicio,
      fim: periodo.fim,
      analise,
      custo: existente?.custo || null,
      decisoes: existente?.decisoes || [],
      observacoes: existente?.observacoes || [],
      criadoEm: existente?.criadoEm || new Date().toISOString(),
    });
    res.json(registro);
  } catch (erro) {
    responderErro(res, erro, "Falha ao salvar a semana");
  }
});

app.get("/api/trafego/semanas", async (req, res) => {
  try {
    res.json(await armazenamento.lerListaDeSemanas());
  } catch (erro) {
    responderErro(res, erro, "Falha ao listar as semanas salvas");
  }
});

app.get("/api/trafego/semana", async (req, res) => {
  try {
    const registro = await semanaDaRequisicao(req, res);
    if (registro) res.json(registro);
  } catch (erro) {
    responderErro(res, erro, "Falha ao ler a semana");
  }
});

app.delete("/api/trafego/semana", async (req, res) => {
  try {
    const registro = await semanaDaRequisicao(req, res);
    if (!registro) return;
    await armazenamento.removerSemana(registro.inicio, registro.fim);
    await registrarAlteracao(req, "Semana de tráfego apagada", { detalhe: `${registro.inicio} a ${registro.fim}` });
    res.json({ ok: true });
  } catch (erro) {
    responderErro(res, erro, "Falha ao excluir a semana");
  }
});

// Orçamento da semana. Só valores de custo: leads e qualificados vêm do Kommo.
app.post("/api/trafego/custo", async (req, res) => {
  try {
    const registro = await semanaDaRequisicao(req, res);
    if (!registro) return;
    const custo = req.body.custo || {};
    const valor = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== "" ? Number(v) : null);
    registro.custo = {
      orcamentoMensal: valor(custo.orcamentoMensal),
      orcamentoDiarioTotal: valor(custo.orcamentoDiarioTotal),
      brandingDiario: valor(custo.brandingDiario),
      porAnuncio: juntarCusto(
        (Array.isArray(custo.porAnuncio) ? custo.porAnuncio : []).map((c) => ({ grupo: texto(c.grupo, 300), orcamentoDiario: valor(c.orcamentoDiario) })),
        (registro.custo?.porAnuncio || []).map((c) => ({ grupo: c.grupo, gastoReal: c.gastoReal ?? null })),
      ),
      meta: registro.custo?.meta || null,
    };
    await registrarAlteracao(req, "Orçamento da semana alterado", { detalhe: `${registro.inicio} a ${registro.fim}` });
    res.json(await armazenamento.gravarSemana(registro));
  } catch (erro) {
    responderErro(res, erro, "Falha ao salvar o custo");
  }
});

// Une, por grupo, o orçamento diário digitado e o valor investido importado do
// Meta. Ficam só os grupos com pelo menos um dos dois valores.
function juntarCusto(orcamentos, gastos) {
  const porGrupo = new Map();
  const item = (grupo) => porGrupo.get(grupo) || porGrupo.set(grupo, { grupo, orcamentoDiario: null, gastoReal: null }).get(grupo);
  for (const o of orcamentos) if (o.grupo) item(o.grupo).orcamentoDiario = o.orcamentoDiario ?? null;
  for (const g of gastos) if (g.grupo) item(g.grupo).gastoReal = g.gastoReal ?? null;
  return [...porGrupo.values()].filter((c) => c.orcamentoDiario !== null || c.gastoReal !== null);
}

// Importa do Meta o valor investido na semana e o associa aos anúncios e
// conjuntos dos leads. O orçamento digitado é preservado; onde houver valor
// importado, é ele que entra no cálculo do custo.
app.post("/api/trafego/importar-gasto-meta", async (req, res) => {
  try {
    if (!metaConfigurado()) {
      return res.status(400).json({ error: "Integração com o Meta não configurada. Defina META_TOKEN e META_CONTA_ANUNCIOS no servidor." });
    }
    const registro = await semanaDaRequisicao(req, res);
    if (!registro) return;
    const linhas = await buscarGastoDoMeta(registro.inicio, registro.fim);
    const associacao = associarGastoDoMeta(registro.analise?.porAnuncioEConjunto || [], linhas);
    registro.custo = {
      orcamentoMensal: registro.custo?.orcamentoMensal ?? null,
      orcamentoDiarioTotal: registro.custo?.orcamentoDiarioTotal ?? null,
      brandingDiario: registro.custo?.brandingDiario ?? null,
      porAnuncio: juntarCusto(
        (registro.custo?.porAnuncio || []).map((c) => ({ grupo: c.grupo, orcamentoDiario: c.orcamentoDiario ?? null })),
        associacao.porGrupo,
      ),
      meta: {
        importadoEm: new Date().toISOString(),
        gastoTotal: associacao.gastoTotal,
        gastoAssociado: associacao.gastoAssociado,
        semLeads: associacao.semLeads.slice(0, 50),
      },
    };
    await registrarAlteracao(req, "Valor investido importado do Meta", { detalhe: `${registro.inicio} a ${registro.fim}` });
    res.json(await armazenamento.gravarSemana(registro));
  } catch (erro) {
    responderErro(res, erro, "Falha ao importar o valor investido do Meta");
  }
});

// Decisões e observações de uma semana: incluir, editar e excluir.
function rotasDeAnotacao(caminho, lista, nomeDoId, montar) {
  app.post(caminho, async (req, res) => {
    try {
      const registro = await semanaDaRequisicao(req, res);
      if (!registro) return;
      const item = montar(req.body);
      if (!item) return res.status(400).json({ error: "Texto obrigatório." });
      registro[lista].push({ id: crypto.randomUUID(), ...item, criadoEm: new Date().toISOString(), usuario: req.get("x-usuario") || null });
      res.json(await armazenamento.gravarSemana(registro));
    } catch (erro) {
      responderErro(res, erro, "Falha ao gravar");
    }
  });
  app.put(caminho, async (req, res) => {
    try {
      const registro = await semanaDaRequisicao(req, res);
      if (!registro) return;
      const item = registro[lista].find((x) => x.id === req.body[nomeDoId]);
      if (!item) return res.status(404).json({ error: "Registro não encontrado nesta semana." });
      const novo = montar({ ...item, ...req.body });
      if (!novo) return res.status(400).json({ error: "Texto obrigatório." });
      Object.assign(item, novo, { editadoEm: new Date().toISOString() });
      res.json(await armazenamento.gravarSemana(registro));
    } catch (erro) {
      responderErro(res, erro, "Falha ao editar");
    }
  });
  app.delete(caminho, async (req, res) => {
    try {
      const registro = await semanaDaRequisicao(req, res);
      if (!registro) return;
      registro[lista] = registro[lista].filter((x) => x.id !== req.query[nomeDoId]);
      res.json(await armazenamento.gravarSemana(registro));
    } catch (erro) {
      responderErro(res, erro, "Falha ao excluir");
    }
  });
}

rotasDeAnotacao("/api/trafego/decisao", "decisoes", "decisaoId", (corpo) => {
  const decisao = texto(corpo.decisao);
  return decisao ? { assunto: texto(corpo.assunto, 120), decisao } : null;
});
rotasDeAnotacao("/api/trafego/observacao", "observacoes", "observacaoId", (corpo) => {
  const conteudo = texto(corpo.texto);
  return conteudo ? { texto: conteudo } : null;
});

// Análise da semana salva, com o custo cruzado quando houver orçamento.
app.get("/api/trafego/analise-com-custo", async (req, res) => {
  try {
    const { inicio, fim } = req.query;
    if (!DATA.test(inicio || "") || !DATA.test(fim || "")) {
      return res.status(400).json({ error: "Informe inicio e fim no formato AAAA-MM-DD." });
    }
    // Período ainda não salvo como semana é uma situação normal, não um erro.
    const salvo = await armazenamento.lerSemana(inicio, fim);
    if (!salvo) return res.json({ semanaSalva: false, porAnuncioEConjunto: [] });
    const [registro] = await comAnaliseAtual([salvo]);
    const grupos = registro.analise.porAnuncioEConjunto || [];
    res.json({
      ...registro.analise,
      semanaSalva: true,
      custo: registro.custo,
      porAnuncioEConjunto: registro.custo
        ? mesclarCusto(grupos, registro.custo.porAnuncio, registro.inicio, registro.fim)
        : grupos,
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao calcular o custo");
  }
});

app.get("/api/trafego/comparar-semana-anterior", async (req, res) => {
  try {
    const atual = await semanaDaRequisicao(req, res);
    if (!atual) return;
    const anteriores = (await armazenamento.lerListaDeSemanas()).filter((s) => s.fim < atual.inicio);
    const referencia = anteriores[anteriores.length - 1];
    const anteriorSalva = referencia ? await armazenamento.lerSemana(referencia.inicio, referencia.fim) : null;
    if (!anteriorSalva) return res.json({ semAnterior: true, mensagem: "Não há semana salva anterior a esta para comparar." });
    const [atualRecalculada, anterior] = await comAnaliseAtual([atual, anteriorSalva]);
    res.json({ semAnterior: false, ...compararSemanas(atualRecalculada, anterior) });
  } catch (erro) {
    responderErro(res, erro, "Falha ao comparar as semanas");
  }
});

// Soma várias semanas salvas em um relatório único.
app.post("/api/trafego/rollup", async (req, res) => {
  const semanas = Array.isArray(req.body?.semanas) ? req.body.semanas.slice(0, 60) : [];
  if (semanas.length < 2) return res.status(400).json({ error: "Selecione ao menos duas semanas." });
  try {
    const registros = [];
    for (const s of semanas) {
      const registro = DATA.test(s.inicio || "") && DATA.test(s.fim || "") ? await armazenamento.lerSemana(s.inicio, s.fim) : null;
      if (!registro) return res.status(404).json({ error: `Semana ${s.inicio} a ${s.fim} não encontrada.` });
      registros.push(registro);
    }
    registros.sort((a, b) => a.inicio.localeCompare(b.inicio));
    res.json({
      periodo: { inicio: registros[0].inicio, fim: registros[registros.length - 1].fim },
      semanasIncluidas: registros.length,
      ...combinarSemanas(await comAnaliseAtual(registros)),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao somar as semanas");
  }
});

// --- Diagnóstico: apoio à configuração de server/config.js -----------------

// Funis e colunas da conta, com os IDs e a etapa do painel a que cada coluna
// foi associada.
// Leads que chegaram em funis da conta fora das três campanhas (por exemplo,
// o "Funil de vendas" padrão do Kommo). Serve para investigar por onde eles
// entraram: quem criou, etiquetas, UTMs e campos preenchidos, e se a mesma
// pessoa também está num dos funis do núcleo.
// --- Base de leads: todos os leads com os campos do Kommo, para filtrar ------

// Tipo de cada campo, para os filtros: número, data, lista ou texto. Campos de
// texto em que quase todos os valores são números (por exemplo, mensalidade
// digitada no formulário) são tratados como número.
const TIPOS_DE_DATA = new Set(["date", "date_time", "birthday"]);
const TIPOS_DE_LISTA = new Set(["select", "multiselect", "radiobutton", "checkbox", "category"]);
const TIPOS_DE_NUMERO = new Set(["numeric", "price", "monetary"]);


app.get("/api/base-de-leads", async (req, res) => {
  try {
    const [{ leads }, definicoes] = await Promise.all([obterLeads(), camposDaConta().catch(() => [])]);
    const porId = new Map(definicoes.map((d) => [String(d.id), d]));
    const usados = new Map(); // id -> valores
    for (const l of leads) for (const [id, v] of Object.entries(l.campos || {})) if (v) (usados.get(id) || usados.set(id, []).get(id)).push(v);
    const campos = [];
    for (const [id, valores] of usados) {
      const def = porId.get(id);
      const nome = def?.name || `Campo ${id}`;
      // Fora da base: controles internos das automações (JSON, cadência).
      if (/^cad[êe]ncia/i.test(nome) || valores.every((v) => /^\s*[{[]/.test(String(v)))) continue;
      let tipo = "texto";
      if (TIPOS_DE_DATA.has(def?.type)) tipo = "data";
      else if (TIPOS_DE_NUMERO.has(def?.type)) tipo = "numero";
      else if (TIPOS_DE_LISTA.has(def?.type)) tipo = "lista";
      else if (valores.filter((v) => numeroDoTexto(v) !== null).length >= valores.length * 0.8 && !/telefone|phone|cpf|cep|whats/i.test(nome)) tipo = "numero";
      else if (new Set(valores).size <= 15 && valores.length >= 5) tipo = "lista";
      campos.push({ chave: `c${id}`, nome, tipo, preenchidos: valores.length });
    }
    campos.sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
    const tipoDe = new Map(campos.map((c) => [c.chave, c.tipo]));
    res.json({
      geradoEm: new Date().toISOString(),
      campos,
      leads: leads.map((l) => {
        const valores = {};
        for (const [id, v] of Object.entries(l.campos || {})) {
          const chave = `c${id}`;
          const tipo = tipoDe.get(chave);
          if (!tipo || !v) continue;
          if (tipo === "data") valores[chave] = /^\d{9,11}$/.test(String(v)) ? iso(Number(v)) : String(v);
          else if (tipo === "numero") valores[chave] = numeroDoTexto(v);
          else valores[chave] = String(v);
        }
        return {
          id: l.id,
          nome: l.nome,
          marcaPre: l.marcaPre || "",
          telefone: l.telefone,
          campanha: l.campanha,
          etapa: l.etapaNome,
          criadoEm: iso(l.criadoEm),
          atualizadoEm: iso(l.atualizadoEm),
          sdr: l.responsaveis?.sdr || "",
          closer: l.responsaveis?.closer || "",
          farmer: l.responsaveis?.farmer || "",
          etiquetas: l.tags,
          valores,
        };
      }),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao montar a base de leads");
  }
});

// --- Mensagens de chat (sem o texto) ----------------------------------------

let usuariosEmCache = { valor: null, ate: 0 };
async function nomesDosUsuarios() {
  if (usuariosEmCache.ate > Date.now()) return usuariosEmCache.valor;
  const valor = await kommo.listarUsuarios().catch(() => new Map());
  usuariosEmCache = { valor, ate: Date.now() + 3600_000 };
  return valor;
}

// Linha do tempo das mensagens de um lead: eventos do lead e do contato.
app.get("/api/leads/:id/mensagens", async (req, res) => {
  const leadId = String(req.params.id);
  if (!/^\d+$/.test(leadId)) return res.status(400).json({ error: "ID de lead inválido." });
  try {
    const bruto = await kommo.buscarLead(leadId);
    const contatoId = bruto._embedded?.contacts?.[0]?.id;
    const [doLead, doContato, usuarios] = await Promise.all([
      kommo.listarEventosDeMensagem("leads", { ids: [leadId] }),
      contatoId ? kommo.listarEventosDeMensagem("contacts", { ids: [contatoId] }) : [],
      nomesDosUsuarios(),
    ]);
    const mensagens = mensagensDosEventos([...doLead, ...doContato], usuarios);
    const agora = Math.floor(Date.now() / 1000);
    res.json({
      resumo: resumirMensagens(mensagens, agora),
      mensagens: mensagens.slice(-200).map((m) => ({ ...m, em: iso(m.ts) })),
      total: mensagens.length,
    });
  } catch (erro) {
    if (erro.response?.status === 404 || erro.response?.status === 204) return res.status(404).json({ error: "Lead não encontrado no Kommo." });
    responderErro(res, erro, "Falha ao consultar as mensagens do lead");
  }
});

// Leads ativos cuja última mensagem é do cliente, sem resposta há mais de
// "horas" horas (eventos dos últimos 14 dias).
app.get("/api/mensagens/sem-resposta", async (req, res) => {
  const horas = Math.min(Math.max(Number(req.query.horas) || 2, 0), 720);
  try {
    const agora = Math.floor(Date.now() / 1000);
    const desde = agora - 14 * 86400;
    const [{ leads }, doLead, doContato] = await Promise.all([
      obterLeads(),
      kommo.listarEventosDeMensagem("leads", { desdeTs: desde }),
      kommo.listarEventosDeMensagem("contacts", { desdeTs: desde }),
    ]);
    const porLead = new Map(leads.map((l) => [String(l.id), l]));
    const leadDoContato = new Map();
    for (const l of leads) if (l.contatoId && !leadDoContato.has(String(l.contatoId))) leadDoContato.set(String(l.contatoId), l);
    const eventosPorLead = new Map();
    const juntar = (lead, ev) => {
      if (!lead) return;
      if (!eventosPorLead.has(lead.id)) eventosPorLead.set(lead.id, []);
      eventosPorLead.get(lead.id).push(ev);
    };
    for (const ev of doLead) juntar(porLead.get(String(ev.entity_id)), ev);
    for (const ev of doContato) juntar(leadDoContato.get(String(ev.entity_id)), ev);
    const ENCERRADOS = new Set(["FECHADO", "DESQUALIFICADO"]);
    const aguardando = [];
    for (const [id, eventos] of eventosPorLead) {
      const lead = porLead.get(String(id));
      if (!lead || ENCERRADOS.has(lead.etapa)) continue;
      const r = resumirMensagens(mensagensDosEventos(eventos), agora);
      if (r.aguardandoSeg !== null && r.aguardandoSeg >= horas * 3600) {
        aguardando.push({ id: lead.id, nome: lead.nome, marcaPre: lead.marcaPre || "", telefone: lead.telefone, campanha: lead.campanha, etapaAtual: lead.etapa, sdr: lead.responsaveis?.sdr || "", aguardandoDesde: iso(r.aguardandoDesde), aguardandoSeg: r.aguardandoSeg });
      }
    }
    aguardando.sort((a, b) => b.aguardandoSeg - a.aguardandoSeg);
    res.json({ horas, total: aguardando.length, leads: aguardando });
  } catch (erro) {
    responderErro(res, erro, "Falha ao verificar as mensagens sem resposta");
  }
});

// Abordagens: leads para quem uma pessoa da equipe enviou mensagem no período,
// por dia (horário de Recife) e por pessoa. Cada consulta vai buscar as
// mensagens enviadas do período; o resultado fica um minuto em memória.
// Plano B das abordagens: pede as mensagens enviadas lead por lead (e contato por
// contato), em blocos, só para os leads que podem ter sido abordados no período:
// os que não estão encerrados e os mexidos no período, no máximo 600.
async function eventosDeMensagemLeadPorLead(leads, { desdeTs, ateTs }) {
  const encerrado = (l) => l.etapa === "DESQUALIFICADO" || l.etapa === "FECHADO";
  const candidatos = leads
    .filter((l) => !encerrado(l) || Number(l.atualizadoEm) >= desdeTs)
    .sort((a, b) => Number(b.atualizadoEm) - Number(a.atualizadoEm))
    .slice(0, 600);
  const eventosPorLead = new Map();
  let total = 0;
  const consulta = { desdeTs, ateTs, tipos: "outgoing_chat_message" };
  for (let i = 0; i < candidatos.length; i += 40) {
    const lote = candidatos.slice(i, i + 40);
    const donoDoContato = new Map(lote.filter((l) => l.contatoId).map((l) => [String(l.contatoId), l]));
    const donoDoLead = new Map(lote.map((l) => [String(l.id), l]));
    const [dosLeads, dosContatos] = await Promise.all([
      kommo.listarEventosDeMensagem("leads", { ...consulta, ids: lote.map((l) => l.id) }),
      donoDoContato.size ? kommo.listarEventosDeMensagem("contacts", { ...consulta, ids: [...donoDoContato.keys()] }) : [],
    ]);
    const guardar = (lead, ev) => {
      if (!lead) return;
      if (!eventosPorLead.has(String(lead.id))) eventosPorLead.set(String(lead.id), []);
      eventosPorLead.get(String(lead.id)).push(ev);
      total++;
    };
    for (const ev of dosLeads) guardar(donoDoLead.get(String(ev.entity_id)), ev);
    for (const ev of dosContatos) guardar(donoDoContato.get(String(ev.entity_id)), ev);
  }
  return { eventosPorLead, total, consultados: candidatos.length };
}

// Rastro da automação: mudanças, no período, nos campos que só ela mexe (cadência,
// aviso fora do expediente, controles do sistema...). Uma falha aqui não derruba as
// abordagens: sem rastro, as mensagens sem autor só ficam juntas.
async function rastroDaAutomacao(periodo) {
  try {
    const campos = (await camposDaConta()).filter((c) => CAMPOS_DE_AUTOMACAO.some((re) => re.test(c.name || "")));
    if (!campos.length) return { campos: [], eventos: [] };
    const eventos = await kommo.listarMudancasDeCampos(campos.map((c) => c.id), { desdeTs: periodo.deTs, ateTs: periodo.ateTs });
    return { campos, eventos };
  } catch (erro) {
    console.error("Falha ao buscar o rastro da automação:", erro.message);
    return { campos: [], eventos: [] };
  }
}

// Resultado das abordagens a partir do que veio do Kommo e da janela escolhida.
function montarAbordagens(base, janelaSeg) {
  return {
    inicio: base.periodo.inicio,
    fim: base.periodo.fim,
    // O que o Kommo devolveu, para o painel explicar um zero: nenhum evento, ou
    // eventos que não casam com os leads do painel.
    eventosDoKommo: base.eventosDoKommo,
    eventosSemLead: base.eventosSemLead,
    variante: base.variante,
    leadsConsultados: base.leadsConsultados,
    casamento: base.casamento,
    rastro: base.rastro,
    ...abordagensDosEventos({
      eventosPorLead: base.eventosPorLead,
      leadsPorId: base.porLead,
      deTs: base.periodo.deTs,
      ateTs: base.periodo.ateTs,
      nomesDosUsuarios: base.usuarios,
      rastrosPorLead: base.rastrosPorLead,
      janelaSeg,
    }),
  };
}

// Leads criados no período que ainda não receberam nenhuma mensagem de saída.
// A consulta começa na criação de cada lead, então mensagens anteriores ao
// nascimento do registro não o desqualificam. Mensagens humanas e automáticas
// contam igualmente, inclusive quando foram enviadas pelo contato vinculado.
const cacheLeadsSemAbordagem = new Map();
app.get("/api/leads-sem-abordagem", async (req, res) => {
  const periodo = lerPeriodo(req);
  if (!periodo) return res.status(400).json({ error: "Informe inicio e fim (AAAA-MM-DD)." });
  try {
    const chave = `${periodo.deTs}-${periodo.ateTs}`;
    const guardado = cacheLeadsSemAbordagem.get(chave);
    if (guardado && guardado.ate > Date.now()) return res.json(guardado.resultado);

    const { leads } = await obterLeads();
    const candidatos = leads.filter((lead) =>
      lead.criadoEm >= periodo.deTs &&
      lead.criadoEm <= periodo.ateTs &&
      lead.etapa !== "DESQUALIFICADO"
    );
    const abordados = new Set();
    const agora = Math.floor(Date.now() / 1000);

    // O diagnóstico da conta mostrou que o Kommo devolve 204 quando a
    // entidade é "leads", mas retorna os eventos de saída ao consultar
    // "contacts". Nessa resposta, entity_type e entity_id identificam o LEAD,
    // não o contato. Por isso consultamos uma vez, sem filtro de IDs, e cruzamos
    // os eventos retornados com a coorte local.
    if (candidatos.length) {
      const desdeTs = Math.min(...candidatos.map((lead) => lead.criadoEm));
      const eventos = await kommo.listarEventosDeMensagem("contacts", {
        desdeTs,
        ateTs: agora,
        tipos: "outgoing_chat_message",
      });
      marcarLeadsAbordadosPorEventos(eventos, candidatos, abordados);
    }

    const pendentes = filtrarLeadsSemAbordagem(candidatos, periodo, abordados);
    const registros = candidatos.map((lead) => ({
      leadId: String(lead.id),
      nome: lead.nome,
      telefone: lead.telefone,
      campanha: lead.campanha,
      etapa: lead.etapa,
      sdr: lead.responsaveis?.sdr || "",
      criadoEm: lead.criadoEm,
      marcaPre: lead.marcaPre || "",
      abordado: abordados.has(String(lead.id)),
    }));
    const resultado = {
      inicio: periodo.inicio,
      fim: periodo.fim,
      totalRecebidos: candidatos.length,
      totalAbordados: abordados.size,
      totalSemAbordagem: pendentes.length,
      leads: registros,
      geradoEm: new Date().toISOString(),
    };
    cacheLeadsSemAbordagem.set(chave, { resultado, ate: Date.now() + 60 * 1000 });
    if (cacheLeadsSemAbordagem.size > 20) cacheLeadsSemAbordagem.delete(cacheLeadsSemAbordagem.keys().next().value);
    res.json(resultado);
  } catch (erro) {
    responderErro(res, erro, "Falha ao verificar leads sem abordagem");
  }
});

const cacheAbordagens = new Map();
app.get("/api/abordagens", async (req, res) => {
  const periodo = lerPeriodo(req);
  if (!periodo) return res.status(400).json({ error: "Informe inicio e fim (AAAA-MM-DD)." });
  if (periodo.ateTs - periodo.deTs > 62 * 86400) return res.status(400).json({ error: "Para as abordagens, escolha um período de até 62 dias." });
  try {
    // Janela, em segundos, para uma mensagem sem autor valer como da automação.
    const janelaSeg = Math.min(900, Math.max(10, Math.round(Number(req.query.janela)) || 120));
    const chave = `${periodo.deTs}-${periodo.ateTs}`;
    const guardado = cacheAbordagens.get(chave);
    // O que veio do Kommo fica em memória; trocar a janela só refaz a conta.
    if (guardado && guardado.ate > Date.now()) return res.json(montarAbordagens(guardado.base, janelaSeg));
    const [{ leads }, usuarios, rastro] = await Promise.all([obterLeads(), nomesDosUsuarios(), rastroDaAutomacao(periodo)]);
    // Se o Kommo não aceitar o pedido mais específico e devolver vazio, tenta os
    // parecidos com o da rota "sem resposta".
    const { doLead, doContato, variante } = await eventosDeMensagemComAlternativas((entidade, consulta) => kommo.listarEventosDeMensagem(entidade, consulta), {
      desdeTs: periodo.deTs,
      ateTs: periodo.ateTs,
    });
    const porLead = new Map(leads.map((l) => [String(l.id), l]));
    const leadDoContato = new Map();
    for (const l of leads) if (l.contatoId && !leadDoContato.has(String(l.contatoId))) leadDoContato.set(String(l.contatoId), l);
    const eventosPorLead = new Map();
    const juntar = (lead, ev) => {
      if (!lead) return;
      if (!eventosPorLead.has(String(lead.id))) eventosPorLead.set(String(lead.id), []);
      eventosPorLead.get(String(lead.id)).push(ev);
    };
    // Como os eventos casaram com os leads, para o painel explicar um zero.
    const casamento = { porCaminho: { entity_id: 0, element_id: 0, contact_id: 0 }, porTipoDeEntidade: {}, amostraSemLead: [] };
    let eventosSemLead = 0;
    const casar = (eventos, origem) => {
      for (const ev of eventos) {
        const tipo = ev.entity_type || "(sem tipo)";
        casamento.porTipoDeEntidade[tipo] = (casamento.porTipoDeEntidade[tipo] || 0) + 1;
        const { lead, chave } = localizarLeadDoEvento(ev, origem, porLead, leadDoContato);
        if (lead) {
          casamento.porCaminho[chave]++;
          juntar(lead, ev);
        } else {
          eventosSemLead++;
          if (casamento.amostraSemLead.length < 5) casamento.amostraSemLead.push(resumoDoEvento(ev));
        }
      }
    };
    casar(doLead, "leads");
    casar(doContato, "contacts");
    const eventosDoKommo = doLead.length + doContato.length;

    // Plano B: se nenhum evento casou com os leads do painel, pede as mensagens
    // lead por lead, como a ficha faz, só para os leads que podem ter sido abordados.
    let varianteFinal = variante;
    let leadsConsultados = null;
    if (eventosDoKommo > 0 && eventosSemLead === eventosDoKommo) {
      const alternativo = await eventosDeMensagemLeadPorLead(leads, { desdeTs: periodo.deTs, ateTs: periodo.ateTs });
      leadsConsultados = alternativo.consultados;
      if (alternativo.total > 0) {
        eventosPorLead.clear();
        for (const [id, evs] of alternativo.eventosPorLead) eventosPorLead.set(id, evs);
        varianteFinal = `lead por lead (${alternativo.consultados} leads consultados)`;
      }
    }
    // Instantes em que a automação mexeu num campo de cada lead, em ordem.
    const rastrosPorLead = new Map();
    for (const ev of rastro.eventos) {
      const lead = porLead.get(String(ev.entity_id));
      if (!lead) continue;
      if (!rastrosPorLead.has(String(lead.id))) rastrosPorLead.set(String(lead.id), []);
      rastrosPorLead.get(String(lead.id)).push(Number(ev.created_at));
    }
    for (const lista of rastrosPorLead.values()) lista.sort((x, y) => x - y);
    const base = {
      periodo,
      porLead,
      usuarios,
      eventosPorLead,
      rastrosPorLead,
      eventosDoKommo,
      eventosSemLead,
      variante: varianteFinal,
      leadsConsultados,
      casamento,
      rastro: { campos: rastro.campos.map((c) => c.name), eventos: rastro.eventos.length },
    };
    const minutosEmMemoria = leadsConsultados ? 5 : 1;
    cacheAbordagens.set(chave, { base, ate: Date.now() + minutosEmMemoria * 60 * 1000 });
    if (cacheAbordagens.size > 20) cacheAbordagens.delete(cacheAbordagens.keys().next().value);
    res.json(montarAbordagens(base, janelaSeg));
  } catch (erro) {
    responderErro(res, erro, "Falha ao calcular as abordagens");
  }
});

// Diagnóstico das mensagens: testa, contra o Kommo, os jeitos de pedir os eventos
// de mensagem e mostra, para cada um, quantos vieram. Serve para achar por que
// "Abordagens no período" vem zerado. Uma página de cada (até 50 eventos).
app.get("/api/diagnostico/mensagens", async (req, res) => {
  const dias = Math.min(Math.max(parseInt(req.query.dias, 10) || 3, 1), 30);
  try {
    const ate = Math.floor(Date.now() / 1000);
    const de = ate - dias * 86400;
    const periodo = { "filter[created_at][from]": de, "filter[created_at][to]": ate };
    const saida = "outgoing_chat_message";
    const ambos = "incoming_chat_message,outgoing_chat_message";
    const testes = [
      ["leads, só enviadas, com data final (como o painel pede)", { "filter[entity]": "leads", "filter[type]": saida, ...periodo }],
      ["leads, enviadas e recebidas, com data final", { "filter[entity]": "leads", "filter[type]": ambos, ...periodo }],
      ["leads, enviadas e recebidas, sem data final (como a rota sem resposta)", { "filter[entity]": "leads", "filter[type]": ambos, "filter[created_at][from]": de }],
      ["entidade no singular (lead), só enviadas", { "filter[entity]": "lead", "filter[type]": saida, ...periodo }],
      ["contatos, só enviadas", { "filter[entity]": "contacts", "filter[type]": saida, ...periodo }],
      ["sem filtro de entidade, só enviadas", { "filter[type]": saida, ...periodo }],
      ["tipo em formato de lista, só enviadas", { "filter[entity]": "leads", "filter[type][0]": saida, ...periodo }],
      ["sem filtro de tipo (que tipos existem nesse período?)", { "filter[entity]": "leads", ...periodo }],
    ];
    const resultados = [];
    for (const [nome, params] of testes) resultados.push({ teste: nome, ...(await kommo.amostraDeEventos(params)) });
    // Quem enviou as mensagens: mensagens com o nome de uma pessoa e mensagens sem
    // autor. Mostra se o que a equipe fala pelo WhatsApp chega ao Kommo com autor.
    const consulta = { desdeTs: de, ateTs: ate, tipos: saida };
    const [doLead, doContato, usuarios] = await Promise.all([
      kommo.listarEventosDeMensagem("leads", consulta),
      kommo.listarEventosDeMensagem("contacts", consulta),
      nomesDosUsuarios(),
    ]);
    const autores = {};
    const canais = {};
    for (const ev of [...doLead, ...doContato]) {
      const id = Number(ev.created_by);
      const quem = id ? usuarios.get(id) || `usuário ${id}` : "sem autor (robô, automação ou celular)";
      autores[quem] = (autores[quem] || 0) + 1;
      const canal = ev.value_after?.[0]?.message?.origin || "(sem canal)";
      canais[canal] = (canais[canal] || 0) + 1;
    }
    res.json({ dias, de: iso(de), ate: iso(ate), mensagensEnviadas: { total: doLead.length + doContato.length, porAutor: autores, porCanal: canais }, resultados });
  } catch (erro) {
    responderErro(res, erro, "Falha ao diagnosticar as mensagens");
  }
});

app.get("/api/fora-dos-funis", async (req, res) => {
  const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 180);
  try {
    const { valor: mapeamento, funis } = await obterMapeamento();
    const acompanhados = new Set(mapeamento.idsDosFunis.map(Number));
    // Só os funis vigiados (config.js); a conta pode ter funis de outros núcleos.
    const semAcentoNome = (n) => String(n || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
    const vigiados = new Set(FUNIS_VIGIADOS.map(semAcentoNome));
    const foraDoNucleo = funis.filter((f) => !acompanhados.has(Number(f.id)));
    const outros = foraDoNucleo.filter((f) => vigiados.has(semAcentoNome(f.name)));
    if (!outros.length) return res.json({ dias, funis: [], funisDaConta: foraDoNucleo.map((f) => f.name), total: 0, leads: [] });
    const desde = Math.floor(Date.now() / 1000) - dias * 86400;
    const [brutos, { leads: doNucleo }] = await Promise.all([kommo.listarLeadsCriadosDesde(outros.map((f) => f.id), desde), obterLeads()]);
    const idsDeContatos = brutos.map((l) => l._embedded?.contacts?.[0]?.id).filter(Boolean);
    const contatos = idsDeContatos.length ? await kommo.listarContatosPorIds(idsDeContatos) : new Map();
    const porTelefone = new Map();
    for (const l of doNucleo) if (l.telefone) porTelefone.set(chaveDoTelefone(l.telefone), l);
    const nomeDaColuna = (funil, statusId) => funil?._embedded?.statuses?.find((c) => Number(c.id) === Number(statusId))?.name || `Coluna ${statusId}`;
    const usuarios = await kommo.listarUsuarios().catch(() => new Map());
    const leads = brutos
      .sort((a, b) => b.created_at - a.created_at)
      .map((l) => {
        const funil = outros.find((f) => Number(f.id) === Number(l.pipeline_id));
        const contato = contatos.get(l._embedded?.contacts?.[0]?.id) || null;
        const telefone = extrairTelefone(l, contato) || "";
        const noNucleo = telefone ? porTelefone.get(chaveDoTelefone(telefone)) : null;
        const campos = (l.custom_fields_values || [])
          .map((c) => ({ nome: c.field_name || c.field_code || `Campo ${c.field_id}`, valor: (c.values || []).map((v) => v.value).filter((v) => v !== null && v !== undefined).join("; ") }))
          .filter((c) => c.valor !== "" && !/^\s*[{[]/.test(String(c.valor)));
        const utm = (codigo) => campos.find((c) => c.nome.toUpperCase().replace(/\s+/g, "_") === codigo)?.valor || "";
        return {
          id: l.id,
          nome: extrairNome(l, contato) || l.name || `Lead ${l.id}`,
          telefone,
          funil: funil?.name || `Funil ${l.pipeline_id}`,
          etapa: nomeDaColuna(funil, l.status_id),
          criadoEm: iso(l.created_at),
          criadoPor:
            l.created_by === undefined || l.created_by === null
              ? "não informado"
              : Number(l.created_by) === 0
                ? "robô ou integração (formulário, WhatsApp, Make)"
                : usuarios.get(Number(l.created_by)) || `usuário ${l.created_by}`,
          etiquetas: (l._embedded?.tags || []).map((t) => t.name),
          utm: { campanha: utm("UTM_CAMPAIGN"), origem: utm("UTM_SOURCE"), conteudo: utm("UTM_CONTENT"), termo: utm("UTM_TERM") },
          campos: campos.slice(0, 15),
          noNucleo: noNucleo ? { id: noNucleo.id, campanha: noNucleo.campanha, etapa: noNucleo.etapaNome } : null,
          linkNoKommo: process.env.KOMMO_SUBDOMAIN ? `https://${process.env.KOMMO_SUBDOMAIN}.kommo.com/leads/detail/${l.id}` : null,
        };
      });
    res.json({ dias, funis: outros.map((f) => f.name), total: leads.length, leads });
  } catch (erro) {
    responderErro(res, erro, "Falha ao procurar leads fora dos funis");
  }
});

app.get("/api/diagnostico/funis", async (req, res) => {
  try {
    cacheMapeamento = null;
    const { valor: mapeamento, funis } = await obterMapeamento();
    res.json({
      completo: mapeamento.completo,
      pendencias: mapeamento.pendencias,
      funis: funis.map((f) => ({
        id: f.id,
        nome: f.name,
        campanha: mapeamento.campanhaPorFunil.get(Number(f.id)) || null,
        colunas: (f._embedded?.statuses || []).map((s) => {
          const registro = mapeamento.etapaPorColuna.get(`${f.id}:${s.id}`);
          return { id: s.id, nome: s.name, etapa: registro?.mapeada ? registro.chave : null };
        }),
      })),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao consultar os funis");
  }
});

// Campos personalizados de lead, com os IDs.
app.get("/api/diagnostico/campos", async (req, res) => {
  try {
    const campos = await kommo.listarCamposDeLead();
    res.json({ total: campos.length, campos: campos.map((c) => ({
        id: c.id,
        nome: c.name,
        codigo: c.code,
        tipo: c.type,
        // Opções dos campos de seleção, necessárias para ligar um indicador a um valor específico.
        opcoes: c.enums ? c.enums.map((o) => ({ id: o.id, valor: o.value })) : undefined,
      })) });
  } catch (erro) {
    responderErro(res, erro, "Falha ao consultar os campos");
  }
});

// Origem dos leads recentes, dia a dia: quantos chegaram com campanha do Meta,
// conjunto e anúncio, e em quais campos do Kommo a informação está. Serve para
// descobrir por que a campanha aparece como "(não informado)" no painel: se o
// campo configurado ficou vazio e outro campo passou a trazer a campanha, ele
// aparece em "candidatos" com a contagem de leads preenchidos.
app.get("/api/diagnostico/origem", async (req, res) => {
  const dias = Math.min(Math.max(parseInt(req.query.dias, 10) || 14, 1), 90);
  try {
    const [{ leads }, definicoes] = await Promise.all([obterLeads(), camposDaConta()]);
    const nomeDoCampo = new Map(definicoes.map((d) => [String(d.id), d.name]));
    const desde = Math.floor(Date.now() / 1000) - dias * 86400;
    const recentes = leads.filter((l) => (l.criadoEm || 0) >= desde);

    const porDia = new Map();
    for (const l of recentes) {
      const dia = dataLocal(l.criadoEm);
      const d = porDia.get(dia) || { dia, leads: 0, comCampanha: 0, semCampanha: 0, comConjunto: 0, comAnuncio: 0 };
      d.leads++;
      if (l.origem.campanhaMeta) d.comCampanha++;
      else d.semCampanha++;
      if (l.origem.conjunto) d.comConjunto++;
      if (l.origem.anuncio) d.comAnuncio++;
      porDia.set(dia, d);
    }

    const parecemOrigem = /campanh|conjunto|an[uú]ncio|utm|origem|adset|ad set|criativo|fonte/i;
    const preenchidosPorCampo = new Map();
    for (const l of recentes) {
      for (const [id, valor] of Object.entries(l.campos || {})) {
        if (String(valor ?? "").trim()) preenchidosPorCampo.set(id, (preenchidosPorCampo.get(id) || 0) + 1);
      }
    }
    const configurados = Object.fromEntries(
      ["campanhaMeta", "conjunto", "anuncio"].map((chave) => [
        chave,
        { id: CAMPOS[chave], nome: nomeDoCampo.get(String(CAMPOS[chave])) || "(campo não encontrado na conta)", preenchidos: preenchidosPorCampo.get(String(CAMPOS[chave])) || 0 },
      ]),
    );
    const candidatos = definicoes
      .filter((d) => parecemOrigem.test(d.name || ""))
      .map((d) => ({ id: d.id, nome: d.name, tipo: d.type, preenchidos: preenchidosPorCampo.get(String(d.id)) || 0, configurado: Object.values(CAMPOS).includes(Number(d.id)) }))
      .sort((a, b) => b.preenchidos - a.preenchidos);

    const semCampanha = recentes.filter((l) => !l.origem.campanhaMeta);
    res.json({
      dias,
      totalRecentes: recentes.length,
      semCampanha: semCampanha.length,
      camposConfigurados: configurados,
      camposComMesmoNome: camposDeOrigemEquivalentes(definicoes),
      porDia: [...porDia.values()].sort((a, b) => a.dia.localeCompare(b.dia)),
      candidatos,
      // Até 8 leads recentes sem campanha, com os campos que eles têm preenchidos.
      exemplosSemCampanha: semCampanha.slice(0, 8).map((l) => ({
        id: l.id,
        campanha: l.campanha,
        criadoEm: iso(l.criadoEm),
        camposPreenchidos: Object.entries(l.campos || {})
          .filter(([, valor]) => String(valor ?? "").trim())
          .slice(0, 30)
          .map(([id, valor]) => ({ id: Number(id), campo: nomeDoCampo.get(id) || `Campo ${id}`, valor: String(valor).slice(0, 80) })),
      })),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao diagnosticar a origem dos leads");
  }
});

// Campos brutos de um lead, para conferir como nome, telefone e motivo de
// perda estão gravados na conta.
app.get("/api/diagnostico/lead/:id", async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: "ID de lead inválido." });
  try {
    const lead = await kommo.buscarLead(req.params.id);
    const idContato = lead._embedded?.contacts?.[0]?.id;
    const contato = idContato ? await kommo.buscarContato(idContato) : null;
    res.json({
      id: lead.id,
      titulo: lead.name,
      funilId: lead.pipeline_id,
      colunaId: lead.status_id,
      etiquetas: lead._embedded?.tags?.map((t) => t.name) || [],
      motivoDePerdaNativo: lead._embedded?.loss_reason?.[0]?.name || null,
      camposDoLead: lead.custom_fields_values,
      contato: contato && { id: contato.id, nome: contato.name, campos: contato.custom_fields_values },
      nomeExtraido: extrairNome(lead, contato),
      telefoneExtraido: extrairTelefone(lead, contato),
    });
  } catch (erro) {
    responderErro(res, erro, "Falha ao consultar o lead");
  }
});

app.use("/api", (req, res) => res.status(404).json({ error: "Rota inexistente." }));

// Erros de leitura do corpo (arquivo grande demais, JSON malformado) também
// respondem em JSON, que é o que o painel entende.
app.use((erro, req, res, next) => {
  if (res.headersSent) return next(erro);
  if (erro.type === "entity.too.large") return res.status(413).json({ error: "Arquivo grande demais. O limite é de 20 MB." });
  if (erro.type === "entity.parse.failed") return res.status(400).json({ error: "Dados inválidos." });
  console.error(erro);
  res.status(500).json({ error: "Erro interno do servidor." });
});

app.listen(PORT, () => {
  console.log(`Hub Comercial - Núcleo de Saúde: servidor ativo na porta ${PORT}`);
  if (MODO_LOCAL) console.log("MODO_LOCAL ativo: API sem token e interface servida por este servidor. Não usar em produção.");
  else if (!API_TOKEN) console.warn("API_TOKEN não configurado: a API recusará todas as requisições.");
  if (!kommo.kommoConfigurado()) console.warn("KOMMO_TOKEN ou KOMMO_SUBDOMAIN não configurados.");
  if (!armazenamento.armazenamentoPersistente()) {
    console.warn("Upstash não configurado: exclusões e correções ficarão apenas em memória.");
  }
});
