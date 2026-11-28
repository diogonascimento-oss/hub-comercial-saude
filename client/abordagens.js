// Abordagens: leads para quem uma pessoa da equipe enviou mensagem, por dia e
// por pessoa. Os dados vêm de /api/abordagens (uma linha por lead, dia e
// pessoa); o filtro por pessoa e por campanha é feito aqui, sem nova consulta.

let abordagens = null;
let chaveDasAbordagens = "";
let carregandoAbordagens = false;

const rotuloDoDia = (dia) =>
  new Date(`${dia}T12:00:00-03:00`).toLocaleDateString("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit" });

// Registros do período, já filtrados pela campanha escolhida e, se pedido, pela pessoa.
function registrosDasAbordagens(comPessoa = true) {
  const pessoa = $("quemAbordou").value;
  return abordagens.registros.filter(
    (r) =>
      (campanhaSelecionada === "TODAS" || abordagens.leads[r.leadId]?.campanha === campanhaSelecionada) &&
      (!comPessoa || pessoa === "TODAS" || r.pessoa === pessoa),
  );
}

async function carregarAbordagens(forcar = false) {
  if (carregandoAbordagens) return;
  const { inicio, fim } = periodoDoFiltro();
  const chave = `${inicio}|${fim}|${dados?.geradoEm || ""}`;
  if (abordagens && chave === chaveDasAbordagens && !forcar) return renderizarAbordagens();
  carregandoAbordagens = true;
  try {
abordagens = await chamarApi(`/abordagens?inicio=${inicio}&fim=${fim}`);
    chaveDasAbordagens = chave;
    const escolhida = $("quemAbordou").value || "TODAS";
    $("quemAbordou").innerHTML =
      `<option value="TODAS">Todas as pessoas</option>` +
      abordagens.pessoas.map((p) => `<option value="${esc(p.nome)}">${esc(p.nome)}</option>`).join("");
    $("quemAbordou").value = [...$("quemAbordou").options].some((o) => o.value === escolhida) ? escolhida : "TODAS";
    renderizarAbordagens();
  } catch (erro) {
    abordagens = null;
    $("corpoAbordagens").innerHTML = `<p class="text-[11px] text-negativo">${esc(erro.message)}</p>`;
  } finally {
    carregandoAbordagens = false;
  }
}

function renderizarAbordagens() {
  if (!abordagens) return;
  const regs = registrosDasAbordagens();
  const leadsAbordados = new Set(regs.map((r) => r.leadId));
  const mensagens = regs.reduce((s, r) => s + r.mensagens, 0);

  // Por dia: leads distintos de cada dia (com o filtro de pessoa).
  const dias = new Map();
  for (const r of regs) {
    const d = dias.get(r.dia) || { leads: new Set(), mensagens: 0 };
    d.leads.add(r.leadId);
    d.mensagens += r.mensagens;
    dias.set(r.dia, d);
  }
  // Por pessoa: ignora o filtro de pessoa, para comparar todos.
  const pessoas = new Map();
  for (const r of registrosDasAbordagens(false)) {
    const p = pessoas.get(r.pessoa) || { leads: new Set(), mensagens: 0 };
    p.leads.add(r.leadId);
    p.mensagens += r.mensagens;
    pessoas.set(r.pessoa, p);
  }
  // Onde os abordados estão hoje.
  const situacao = { agendou: 0, desqualificado: 0, andamento: 0 };
  for (const id of leadsAbordados) situacao[abordagens.leads[id].situacao]++;

  const linhasDias = [...dias]
    .map(
      ([dia, d]) => `<tr class="border-t border-line"><td class="py-1 pr-3">${esc(rotuloDoDia(dia))}</td>
        <td class="py-1 px-3 text-right">${numero(d.leads.size)}</td>
        <td class="py-1 pl-3 text-right text-inkdim">${numero(d.mensagens)}</td></tr>`,
    )
    .join("");
  const linhasPessoas = [...pessoas]
    .sort((a, b) => b[1].leads.size - a[1].leads.size)
    .map(
      ([nome, p]) => `<tr class="border-t border-line"><td class="py-1 pr-3">${esc(nome)}</td>
        <td class="py-1 px-3 text-right">${numero(p.leads.size)}</td>
        <td class="py-1 pl-3 text-right text-inkdim">${numero(p.mensagens)}</td></tr>`,
    )
    .join("");
  const sa = abordagens.semAutor;
  // Zero porque o Kommo não devolveu nenhuma mensagem (ou nenhuma que case com os leads
  // do painel) não é o mesmo que "ninguém foi abordado".
  const avisoDoKommo =
    abordagens.eventosDoKommo === 0
      ? "O Kommo não devolveu nenhuma mensagem enviada neste período. Isso não quer dizer que ninguém foi abordado; para ver o que o Kommo responde, abra /api/diagnostico/mensagens."
      : abordagens.eventosDoKommo > 0 && abordagens.eventosSemLead === abordagens.eventosDoKommo
        ? `O Kommo devolveu ${numero(abordagens.eventosDoKommo)} eventos de mensagem, mas nenhum casou com os leads do painel. Para ver o que ele responde, abra /api/diagnostico/mensagens.`
        : "";
  const avisoSemAutor = !abordagens.total && sa.mensagens
    ? `Nenhuma mensagem com autor foi encontrada, só ${numero(sa.mensagens)} sem autor (robô, automação ou número compartilhado). Se a equipe fala pelo celular com o mesmo número, o Kommo pode não registrar quem enviou, e nesse caso esta contagem não enxerga essas conversas.`
    : sa.mensagens
      ? `${numero(sa.mensagens)} mensagens de ${numero(sa.leads)} leads não têm autor (robô, automação ou número compartilhado) e não entram na conta.`
      : "";

  $("corpoAbordagens").innerHTML = `
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-4 items-start">
      <div><p class="font-serif text-3xl font-semibold tabular text-ink">${numero(leadsAbordados.size)}</p><p class="rotulo mt-1">Leads abordados</p>
        <p class="text-[10px] text-inkfaint">${numero(mensagens)} mensagens enviadas</p></div>
      <div><p class="font-serif text-2xl font-semibold tabular text-positivo">${numero(situacao.agendou)}</p><p class="rotulo mt-1">Agendaram ou avançaram</p><p class="text-[10px] text-inkfaint">situação de hoje</p></div>
      <div><p class="font-serif text-2xl font-semibold tabular text-negativo">${numero(situacao.desqualificado)}</p><p class="rotulo mt-1">Desqualificados</p><p class="text-[10px] text-inkfaint">situação de hoje</p></div>
      <div><p class="font-serif text-2xl font-semibold tabular text-ink">${numero(situacao.andamento)}</p><p class="rotulo mt-1">Ainda em andamento</p><p class="text-[10px] text-inkfaint">situação de hoje</p></div>
    </div>
    ${avisoDoKommo ? `<p class="mt-3 text-[11px] text-negativo leading-relaxed">${esc(avisoDoKommo)}</p>` : ""}
    ${avisoSemAutor ? `<p class="mt-3 text-[11px] text-goldbright leading-relaxed">${esc(avisoSemAutor)}</p>` : ""}
    ${
      regs.length
        ? `<div class="mt-4 grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
        <div class="overflow-x-auto"><p class="rotulo mb-1">Por dia</p>
          <table class="w-full"><thead><tr class="text-[10px] text-inkdim uppercase"><th class="text-left font-normal pr-3">Dia</th><th class="text-right font-normal px-3">Leads abordados</th><th class="text-right font-normal pl-3">Mensagens</th></tr></thead>
          <tbody>${linhasDias}</tbody></table>
          <p class="mt-1 text-[10px] text-inkfaint">O mesmo lead abordado em dois dias aparece nos dois, e conta uma vez no total do período.</p></div>
        <div class="overflow-x-auto"><p class="rotulo mb-1">Por pessoa</p>
          <table class="w-full"><thead><tr class="text-[10px] text-inkdim uppercase"><th class="text-left font-normal pr-3">Pessoa</th><th class="text-right font-normal px-3">Leads abordados</th><th class="text-right font-normal pl-3">Mensagens</th></tr></thead>
          <tbody>${linhasPessoas}</tbody></table>
          <p class="mt-1 text-[10px] text-inkfaint">Pelo autor da mensagem no Kommo, não pelo número de WhatsApp.</p></div>
      </div>`
        : `<p class="mt-3 text-[11px] text-inkdim">Nenhum lead abordado neste período${$("quemAbordou").value !== "TODAS" ? " por esta pessoa" : ""}.</p>`
    }`;
}

function abrirAbordados() {
  if (!abordagens) return;
  const regs = registrosDasAbordagens();
  const porLead = new Map();
  for (const r of regs) {
    const l = porLead.get(r.leadId) || { mensagens: 0 };
    l.mensagens += r.mensagens;
    porLead.set(r.leadId, l);
  }
  const lista = [...porLead]
    .sort((a, b) => b[1].mensagens - a[1].mensagens)
    .map(([id]) => {
      const l = abordagens.leads[id];
      return { leadId: l.id, nome: l.nome, telefone: l.telefone, etapaMaisAvancada: nomeEtapa(l.etapa), marcaPre: l.marcaPre };
    });
  const pessoa = $("quemAbordou").value;
  abrirLeadsDoGrupo(
    `Leads abordados (${numero(lista.length)})`,
    lista,
    `Leads para quem ${pessoa === "TODAS" ? "alguém da equipe" : pessoa} enviou mensagem entre ${abordagens.inicio.split("-").reverse().join("/")} e ${abordagens.fim.split("-").reverse().join("/")}. A etapa mostrada é a de hoje.`,
  );
}

function baixarAbordagensCsv() {
  if (!abordagens) return;
  const linhas = registrosDasAbordagens().map((r) => {
    const l = abordagens.leads[r.leadId];
    return [r.dia.split("-").reverse().join("/"), l.id, l.nome, l.telefone, l.campanha, nomeEtapa(l.etapa), r.pessoa, r.mensagens];
  });
  baixarCSV(`abordagens_${abordagens.inicio}_a_${abordagens.fim}.csv`, ["Dia", "ID", "Nome", "Telefone", "Campanha", "Etapa hoje", "Quem abordou", "Mensagens"], linhas);
}

$("quemAbordou").addEventListener("change", renderizarAbordagens);
$("btnVerAbordados").addEventListener("click", abrirAbordados);
$("btnCsvAbordagens").addEventListener("click", baixarAbordagensCsv);
