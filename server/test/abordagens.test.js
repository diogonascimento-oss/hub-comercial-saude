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
