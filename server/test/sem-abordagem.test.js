import test from "node:test";
import assert from "node:assert/strict";
import { filtrarLeadsSemAbordagem, marcarLeadsAbordadosPorEventos } from "../sem-abordagem.js";

const periodo = { deTs: 100, ateTs: 200 };
const lead = (id, criadoEm, etapa = "CONTATO_INICIAL") => ({ id, criadoEm, etapa });

test("considera os limites do período de criação", () => {
  const resultado = filtrarLeadsSemAbordagem([
    lead(1, 99), lead(2, 100), lead(3, 200), lead(4, 201),
  ], periodo);
  assert.deepEqual(resultado.map((l) => l.id), [2, 3]);
});

test("remove leads que já receberam mensagem de saída", () => {
  const resultado = filtrarLeadsSemAbordagem([lead(1, 120), lead(2, 130)], periodo, new Set(["1"]));
  assert.deepEqual(resultado.map((l) => l.id), [2]);
});

test("não inclui leads atualmente desqualificados", () => {
  const resultado = filtrarLeadsSemAbordagem([
    lead(1, 120, "DESQUALIFICADO"), lead(2, 130, "CONTATO_INICIAL"),
  ], periodo);
  assert.deepEqual(resultado.map((l) => l.id), [2]);
});

test("aceita IDs abordados em array e compara como texto", () => {
  const resultado = filtrarLeadsSemAbordagem([lead(123, 120)], periodo, [123]);
  assert.equal(resultado.length, 0);
});

test("associa eventos consultados via contacts pelo ID do lead em entity_id", () => {
  const leads = [lead(123, 120), lead(456, 130)];
  const eventos = [
    { entity_type: "lead", entity_id: 123, created_at: 125 },
    { entity_type: "lead", entity_id: 456, created_at: 129 },
    { entity_type: "lead", entity_id: 999, created_at: 140 },
  ];
  assert.deepEqual(
    [...marcarLeadsAbordadosPorEventos(eventos, leads)],
    ["123"],
  );
});

test("não marca lead por mensagem anterior à criação", () => {
  const eventos = [{ entity_type: "lead", entity_id: 123, created_at: 119 }];
  assert.equal(marcarLeadsAbordadosPorEventos(eventos, [lead(123, 120)]).size, 0);
});
