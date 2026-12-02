// Seleção da coorte de leads sem abordagem. A lista de IDs abordados vem dos
// eventos outgoing_chat_message consultados no Kommo desde a criação de cada lead.
export function filtrarLeadsSemAbordagem(leads, { deTs, ateTs }, idsAbordados = new Set()) {
  const abordados = new Set([...idsAbordados].map(String));
  return leads.filter((lead) =>
    Number(lead.criadoEm) >= deTs &&
    Number(lead.criadoEm) <= ateTs &&
    lead.etapa !== "DESQUALIFICADO" &&
    !abordados.has(String(lead.id))
  );
}

// No retorno da consulta de eventos via "contacts", o Kommo informa o ID do
// lead em entity_id (entity_type = "lead"), não o ID do contato.
export function marcarLeadsAbordadosPorEventos(eventos, leads, idsAbordados = new Set()) {
  const porId = new Map(leads.map((lead) => [String(lead.id), lead]));
  for (const evento of eventos) {
    const lead = porId.get(String(evento.entity_id));
    if (lead && Number(evento.created_at) >= Number(lead.criadoEm)) {
      idsAbordados.add(String(lead.id));
    }
  }
  return idsAbordados;
}
