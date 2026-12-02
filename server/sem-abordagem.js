// Seleção da coorte de leads sem abordagem. A lista de IDs abordados vem dos
// eventos outgoing_chat_message consultados no Kommo desde a criação de cada lead.
export function filtrarLeadsSemAbordagem(leads, { deTs, ateTs }, idsAbordados = new Set()) {
  const abordados = idsAbordados instanceof Set ? idsAbordados : new Set(idsAbordados);
  return leads.filter((lead) =>
    Number(lead.criadoEm) >= deTs &&
    Number(lead.criadoEm) <= ateTs &&
    lead.etapa !== "DESQUALIFICADO" &&
    !abordados.has(String(lead.id))
  );
}
