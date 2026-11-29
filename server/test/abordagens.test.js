import test from "node:test";
import assert from "node:assert/strict";
import { abordagensDosEventos, diaDeRecife, situacaoDoLead } from "../abordagens.js";

const ts = (iso) => Math.floor(new Date(iso).getTime() / 1000);
const DE = ts("2026-11-02T00:00:00-03:00");
const ATE = ts("2026-11-08T23:59:59-03:00");

let seq = 0;
// Evento de mensagem enviada; autor 0 = robô ou automação.
const envio = (iso, autor, idDaMensagem) => ({
  id: ++seq,
  type: "outgoing_chat_message",
  created_by: autor,
  created_at: ts(iso),
  value_after: [{ message: { id: idDaMensagem || `m${seq}`, origin: "waba" } }],
});
const lead = (id, extra = {}) => ({ id, nome: `Lead ${id}`, telefone: `819999000${id}`, campanha: "IR-Q", etapa: "CONTATO_INICIADO", ...extra });
const usuarios = new Map([[7, "Diogo"], [8, "Fabiana"]]);
const calcular = (porLead, leads = [lead(1), lead(2), lead(3)]) =>
  abordagensDosEventos({ eventosPorLead: new Map(Object.entries(porLead)), leadsPorId: new Map(leads.map((l) => [String(l.id), l])), deTs: DE, ateTs: ATE, nomesDosUsuarios: usuarios });

test("só mensagem enviada por uma pessoa conta; a de robô ou automação não", () => {
  const r = calcular({ 1: [envio("2026-11-03T10:00:00-03:00", 7)], 2: [envio("2026-11-03T10:05:00-03:00", 0)] });
  assert.equal(r.total, 1);
  assert.equal(r.registros[0].pessoa, "Diogo");
  assert.deepEqual(r.semAutor, { mensagens: 1, leads: 1 });
});

test("várias mensagens do mesmo lead no mesmo dia contam como um lead abordado", () => {
  const r = calcular({ 1: [envio("2026-11-03T09:00:00-03:00", 7), envio("2026-11-03T15:00:00-03:00", 7), envio("2026-11-03T16:00:00-03:00", 7)] });
  assert.equal(r.total, 1);
  assert.equal(r.mensagens, 3);
  assert.deepEqual(r.dias, [{ dia: "2026-11-03", leads: 1, mensagens: 3 }]);
});

test("o mesmo lead abordado em dias diferentes conta em cada dia e uma só vez no período", () => {
  const r = calcular({ 1: [envio("2026-11-03T09:00:00-03:00", 7), envio("2026-11-05T09:00:00-03:00", 7)] });
  assert.equal(r.total, 1);
  assert.deepEqual(r.dias.map((d) => [d.dia, d.leads]), [["2026-11-03", 1], ["2026-11-05", 1]]);
});

test("mensagem fora do período é ignorada", () => {
  const r = calcular({ 1: [envio("2026-11-01T22:00:00-03:00", 7), envio("2026-11-09T00:30:00-03:00", 7)] });
  assert.equal(r.total, 0);
  assert.equal(r.mensagens, 0);
});

test("o dia vale no horário de Recife, não em UTC", () => {
  // 02:30 UTC de 09/11 ainda é 23:30 de 08/11 em Recife.
  assert.equal(diaDeRecife(ts("2026-11-09T02:30:00Z")), "2026-11-08");
  const r = calcular({ 1: [envio("2026-11-09T02:30:00Z", 7)] });
  assert.equal(r.total, 1);
  assert.equal(r.dias[0].dia, "2026-11-08");
});

test("duas pessoas falando com leads diferentes aparecem separadas, e o total não soma duas vezes", () => {
  const r = calcular({
    1: [envio("2026-11-03T09:00:00-03:00", 7), envio("2026-11-03T11:00:00-03:00", 8)],
    2: [envio("2026-11-03T09:30:00-03:00", 7)],
  });
  assert.equal(r.total, 2);
  assert.deepEqual(r.pessoas.map((p) => [p.nome, p.leads]), [["Diogo", 2], ["Fabiana", 1]]);
  assert.equal(r.dias[0].leads, 2);
});

test("a mesma mensagem registrada no lead e no contato não conta duas vezes", () => {
  const r = calcular({ 1: [envio("2026-11-03T09:00:00-03:00", 7, "igual"), envio("2026-11-03T09:00:00-03:00", 7, "igual")] });
  assert.equal(r.mensagens, 1);
});

test("lead que não está nos funis monitorados é ignorado", () => {
  const r = calcular({ 99: [envio("2026-11-03T09:00:00-03:00", 7)] });
  assert.equal(r.total, 0);
});

test("a situação do lead hoje: agendou, desqualificado ou em andamento", () => {
  assert.equal(situacaoDoLead("AGENDADO"), "agendou");
  assert.equal(situacaoDoLead("PROTOCOLO_FARMER"), "agendou");
  assert.equal(situacaoDoLead("DESQUALIFICADO"), "desqualificado");
  assert.equal(situacaoDoLead("EM_QUALIFICACAO"), "andamento");
  const r = calcular({ 1: [envio("2026-11-03T09:00:00-03:00", 7)] }, [lead(1, { etapa: "AGENDADO" })]);
  assert.equal(r.leads["1"].situacao, "agendou");
});

// --- Alternativas de consulta ao Kommo ---------------------------------------------------

import { eventosDeMensagemComAlternativas, VARIANTES_DA_CONSULTA } from "../abordagens.js";

function buscaDeMentira(respostas) {
  const chamadas = [];
  const buscar = async (entidade, consulta) => {
    chamadas.push({ entidade, consulta });
    const quando = respostas[chamadas.filter((c) => c.entidade === entidade).length - 1] || {};
    return quando[entidade] || [];
  };
  return { buscar, chamadas };
}

test("usa o primeiro pedido que trouxer eventos e para ali", async () => {
  const { buscar, chamadas } = buscaDeMentira([{ leads: [{ id: 1 }], contacts: [] }]);
  const r = await eventosDeMensagemComAlternativas(buscar, { desdeTs: 10, ateTs: 20 });
  assert.equal(r.variante, "só enviadas");
  assert.equal(r.doLead.length, 1);
  assert.equal(chamadas.length, 2); // lead e contato, só da primeira variante
  assert.deepEqual(chamadas[0].consulta, { desdeTs: 10, ateTs: 20, tipos: "outgoing_chat_message" });
});

test("pedido vazio: tenta o seguinte, como a rota que funciona (os dois tipos, depois sem data final)", async () => {
  const { buscar, chamadas } = buscaDeMentira([{}, {}, { contacts: [{ id: 7 }] }]);
  const r = await eventosDeMensagemComAlternativas(buscar, { desdeTs: 10, ateTs: 20 });
  assert.equal(r.variante, "sem data final");
  assert.equal(r.doContato.length, 1);
  assert.deepEqual(chamadas.map((c) => c.consulta).filter((_, i) => i % 2 === 0), [
    { desdeTs: 10, ateTs: 20, tipos: "outgoing_chat_message" },
    { desdeTs: 10, ateTs: 20 }, // sem "tipos": a busca usa os dois tipos, como a rota "sem resposta"
    { desdeTs: 10 },
  ]);
});

test("nenhuma variante traz eventos: devolve vazio e o nome da última tentada", async () => {
  const { buscar, chamadas } = buscaDeMentira([]);
  const r = await eventosDeMensagemComAlternativas(buscar, { desdeTs: 1, ateTs: 2 });
  assert.deepEqual([r.doLead, r.doContato, r.variante], [[], [], VARIANTES_DA_CONSULTA.at(-1).nome]);
  assert.equal(chamadas.length, VARIANTES_DA_CONSULTA.length * 2);
});

// ---- ligação do evento ao lead, e separação das mensagens sem autor ----
import { localizarLeadDoEvento, resumoDoEvento } from "../abordagens.js";

const mapas = () => {
  const l1 = lead(1, { contatoId: 501 });
  return { l1, leadsPorId: new Map([["1", l1]]), leadDoContato: new Map([["501", l1]]) };
};

test("o evento casa pelo id da entidade, seja lead ou contato", () => {
  const { l1, leadsPorId, leadDoContato } = mapas();
  assert.deepEqual(localizarLeadDoEvento({ entity_type: "lead", entity_id: 1 }, "leads", leadsPorId, leadDoContato), { lead: l1, chave: "entity_id" });
  assert.deepEqual(localizarLeadDoEvento({ entity_type: "contact", entity_id: 501 }, "contacts", leadsPorId, leadDoContato), { lead: l1, chave: "entity_id" });
});

test("sem o tipo da entidade, vale a consulta de onde o evento veio", () => {
  const { l1, leadsPorId, leadDoContato } = mapas();
  assert.equal(localizarLeadDoEvento({ entity_id: 501 }, "contacts", leadsPorId, leadDoContato).lead, l1);
  assert.equal(localizarLeadDoEvento({ entity_id: 501 }, "leads", leadsPorId, leadDoContato).lead, null);
});

test("quando o id da entidade não casa, tenta o lead e o contato indicados dentro da mensagem", () => {
  const { l1, leadsPorId, leadDoContato } = mapas();
  const porLead = { entity_type: "talk", entity_id: 999, value_after: [{ message: { element_id: 1, element_type: 2 } }] };
  assert.deepEqual(localizarLeadDoEvento(porLead, "leads", leadsPorId, leadDoContato), { lead: l1, chave: "element_id" });
  const porContato = { entity_type: "talk", entity_id: 999, value_after: [{ message: { contact_id: 501 } }] };
  assert.deepEqual(localizarLeadDoEvento(porContato, "leads", leadsPorId, leadDoContato), { lead: l1, chave: "contact_id" });
  assert.deepEqual(localizarLeadDoEvento({ entity_type: "talk", entity_id: 999 }, "leads", leadsPorId, leadDoContato), { lead: null, chave: null });
});

test("o resumo do evento para diagnóstico não leva texto de conversa", () => {
  const r = resumoDoEvento({ type: "outgoing_chat_message", entity_type: "lead", entity_id: 7, created_by: 0, value_after: [{ message: { id: "m", talk_id: 3, origin: "waba", text: "segredo" } }] });
  assert.equal(JSON.stringify(r).includes("segredo"), false);
  assert.equal(r.mensagem.origem, "waba");
});

test("as mensagens sem autor ficam separadas por lead e dia, sem entrar na conta das pessoas", () => {
  const r = calcular({
    1: [envio("2026-11-03T09:00:00-03:00", 7), envio("2026-11-03T09:05:00-03:00", 0), envio("2026-11-03T09:06:00-03:00", 0)],
    2: [envio("2026-11-04T10:00:00-03:00", 0)],
  });
  assert.equal(r.total, 1);
  assert.deepEqual(r.semAutorRegistros, [
    { leadId: "1", dia: "2026-11-03", mensagens: 2 },
    { leadId: "2", dia: "2026-11-04", mensagens: 1 },
  ]);
  assert.deepEqual(r.semAutor, { mensagens: 3, leads: 2 });
  assert.ok(r.leads["2"], "o lead só com mensagem sem autor também tem os dados de campanha e etapa");
});

// ---- separação das mensagens sem autor pelo rastro da automação ----
import { distanciaAoMaisProximo } from "../abordagens.js";

test("distância ao registro mais próximo: antes, depois, entre dois e lista vazia", () => {
  assert.equal(distanciaAoMaisProximo([], 100), null);
  assert.equal(distanciaAoMaisProximo(undefined, 100), null);
  assert.equal(distanciaAoMaisProximo([100, 200, 400], 90), 10);
  assert.equal(distanciaAoMaisProximo([100, 200, 400], 450), 50);
  assert.equal(distanciaAoMaisProximo([100, 200, 400], 290), 90);
  assert.equal(distanciaAoMaisProximo([100, 200, 400], 200), 0);
});

const comRastro = (porLead, rastros, janelaSeg) =>
  abordagensDosEventos({
    eventosPorLead: new Map(Object.entries(porLead)),
    leadsPorId: new Map([lead(1), lead(2), lead(3)].map((l) => [String(l.id), l])),
    deTs: DE,
    ateTs: ATE,
    nomesDosUsuarios: usuarios,
    rastrosPorLead: new Map(Object.entries(rastros).map(([id, lista]) => [id, lista.map(ts).sort((a, b) => a - b)])),
    janelaSeg,
  });

test("mensagem sem autor perto de um rastro da automação é da automação; a sem rastro é provável celular", () => {
  const r = comRastro(
    {
      1: [envio("2026-11-03T10:00:00-03:00", 0), envio("2026-11-03T15:00:00-03:00", 0)],
    },
    { 1: ["2026-11-03T10:00:08-03:00"] },
    120,
  );
  assert.deepEqual(r.automacaoRegistros, [{ leadId: "1", dia: "2026-11-03", mensagens: 1 }]);
  assert.deepEqual(r.manualRegistros, [{ leadId: "1", dia: "2026-11-03", mensagens: 1 }]);
  assert.equal(r.classificacao.funcionou, true);
  assert.equal(r.semAutorRegistros[0].mensagens, 2, "a união continua somando as duas");
});

test("a janela decide: o mesmo rastro a 90 s conta como automação com 120 s e não com 60 s", () => {
  const eventos = { 1: [envio("2026-11-03T10:00:00-03:00", 0)] };
  const rastros = { 1: ["2026-11-03T10:01:30-03:00"] };
  assert.equal(comRastro(eventos, rastros, 120).automacaoRegistros.length, 1);
  const estreita = comRastro(eventos, rastros, 60);
  assert.equal(estreita.automacaoRegistros.length, 0);
  assert.equal(estreita.manualRegistros.length, 1);
});

test("o rastro de outro lead não vale: só conta o do próprio lead", () => {
  const r = comRastro({ 1: [envio("2026-11-03T10:00:00-03:00", 0)] }, { 2: ["2026-11-03T10:00:05-03:00"] }, 120);
  assert.equal(r.automacaoRegistros.length, 0);
  assert.equal(r.manualRegistros.length, 1);
});

test("sem nenhum rastro no período, não há como separar: as sem autor ficam só na união", () => {
  const r = comRastro({ 1: [envio("2026-11-03T10:00:00-03:00", 0)] }, {}, 120);
  assert.equal(r.classificacao.funcionou, false);
  assert.deepEqual([r.automacaoRegistros.length, r.manualRegistros.length], [0, 0]);
  assert.equal(r.semAutorRegistros.length, 1);
});

test("o histograma mostra a que distância da automação cada mensagem sem autor está", () => {
  const r = comRastro(
    { 1: [envio("2026-11-03T10:00:00-03:00", 0), envio("2026-11-03T11:00:00-03:00", 0), envio("2026-11-03T14:00:00-03:00", 0)], 2: [envio("2026-11-03T10:00:00-03:00", 0)] },
    { 1: ["2026-11-03T10:00:03-03:00", "2026-11-03T11:00:50-03:00"] },
    120,
  );
  assert.deepEqual(r.classificacao.distribuicao, { ate5s: 1, ate30s: 0, ate2min: 1, ate10min: 0, mais10min: 1, semRastro: 1 });
});

test("mensagem de pessoa com autor continua só nas pessoas, e não entra na separação", () => {
  const r = comRastro({ 1: [envio("2026-11-03T10:00:00-03:00", 7)] }, { 1: ["2026-11-03T10:00:02-03:00"] }, 120);
  assert.equal(r.total, 1);
  assert.equal(r.automacaoRegistros.length + r.manualRegistros.length, 0);
});

test("o SDR responsável do lead vai junto, para filtrar as abordagens por SDR", () => {
  const r = calcular({ 1: [envio("2026-11-03T09:00:00-03:00", 7)], 2: [envio("2026-11-03T09:00:00-03:00", 7)] }, [
    lead(1, { responsaveis: { sdr: "Diogo", closer: "Gabriel" } }),
    lead(2),
  ]);
  assert.equal(r.leads["1"].sdr, "Diogo");
  assert.equal(r.leads["2"].sdr, "", "sem SDR no lead, fica vazio");
});
