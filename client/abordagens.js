// Abordagens: leads para quem a equipe enviou mensagem de chat, por dia. As
// mensagens com autor no Kommo e as sem autor que não têm o rastro da automação
// por perto (provável mensagem enviada pelo celular) formam "Você (estimado)";
// as sem autor com o rastro da automação perto são da automação. Sem rastro nenhum
// no período, não há como separar e tudo fica junto. Os dados vêm de /abordagens
// (uma linha por lead e dia em cada grupo); os filtros de grupo e de campanha são
// feitos aqui, sem nova consulta.

let abordagens = null;
let chaveDasAbordagens = "";
let carregandoAbordagens = false;
let janelaDasAbordagens = 120;

const TODOS_OS_SDRS = "TODOS";
const SEM_SDR = "SEM_SDR";
const TODAS = "TODAS";
const VOCE = "VOCE";
const AUTOMACAO = "AUTOMACAO";

const rotuloDoDia = (dia) =>
  new Date(`${dia}T12:00:00-03:00`).toLocaleDateString("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit" });
const dataBrDoDia = (dia) => dia.split("-").reverse().join("/");

// Filtro da campanha escolhida na aba e do SDR responsável pelo lead. O número de
// WhatsApp é compartilhado, então a conversa é atribuída ao SDR do lead no Kommo.
function daCampanhaEscolhida(r) {
  const l = abordagens.leads[r.leadId];
  const sdr = $("sdrAbordagens").value || TODOS_OS_SDRS;
  const doSdr = sdr === TODOS_OS_SDRS || (l?.sdr || "") === (sdr === SEM_SDR ? "" : sdr);
  return doSdr && (campanhaSelecionada === "TODAS" || l?.campanha === campanhaSelecionada);
}
const separouAbordagens = () => Boolean(abordagens?.classificacao?.funcionou);

// Cada grupo devolve linhas { leadId, dia, mensagens, tipo }, já filtradas pela campanha.
function linhasDe(lista, tipo) {
  return (lista || []).filter(daCampanhaEscolhida).map((r) => ({ leadId: r.leadId, dia: r.dia, mensagens: r.mensagens, tipo: tipo || `Com autor (${r.pessoa})` }));
}
const linhasComAutor = () => linhasDe(abordagens.registros);
const linhasVoce = () => [...linhasComAutor(), ...linhasDe(abordagens.manualRegistros, "Você (estimado)")];
const linhasAutomacao = () => linhasDe(abordagens.automacaoRegistros, "Automação");
const linhasSemAutorJuntas = () => linhasDe(abordagens.semAutorRegistros, "Sem autor (você ou automação)");
const linhasTodas = () => (separouAbordagens() ? [...linhasVoce(), ...linhasAutomacao()] : [...linhasComAutor(), ...linhasSemAutorJuntas()]);

// Linhas do grupo escolhido no seletor.
function linhasDaEscolha() {
  const escolha = $("quemAbordou").value;
  if (!separouAbordagens() || escolha === TODAS) return linhasTodas();
  return escolha === VOCE ? linhasVoce() : linhasAutomacao();
}

async function carregarAbordagens(forcar = false) {
  if (carregandoAbordagens) return;
  const { inicio, fim } = periodoDoFiltro();
  const chave = `${inicio}|${fim}|${janelaDasAbordagens}|${dados?.geradoEm || ""}`;
  if (abordagens && chave === chaveDasAbordagens && !forcar) return renderizarAbordagens();
  carregandoAbordagens = true;
  try {
    abordagens = await chamarApi(`/abordagens?inicio=${inicio}&fim=${fim}&janela=${janelaDasAbordagens}`);
    chaveDasAbordagens = chave;
    const escolhida = $("quemAbordou").value || TODAS;
    $("quemAbordou").innerHTML = separouAbordagens()
      ? `<option value="${TODAS}">Todas (você e automação)</option><option value="${VOCE}">Você (estimado)</option><option value="${AUTOMACAO}">Automação</option>`
      : `<option value="${TODAS}">Todas (juntas)</option>`;
    $("quemAbordou").value = [...$("quemAbordou").options].some((o) => o.value === escolhida) ? escolhida : TODAS;
    // SDRs dos leads com mensagem, para filtrar.
    const sdrEscolhido = $("sdrAbordagens").value || TODOS_OS_SDRS;
    const sdrs = [...new Set(Object.values(abordagens.leads).map((l) => l.sdr || ""))];
    $("sdrAbordagens").innerHTML =
      `<option value="${TODOS_OS_SDRS}">Todos</option>` +
      sdrs.filter(Boolean).sort((a, b) => a.localeCompare(b, "pt-BR")).map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("") +
      (sdrs.includes("") ? `<option value="${SEM_SDR}">(sem SDR)</option>` : "");
    $("sdrAbordagens").value = [...$("sdrAbordagens").options].some((o) => o.value === sdrEscolhido) ? sdrEscolhido : TODOS_OS_SDRS;
    renderizarAbordagens();
  } catch (erro) {
    abordagens = null;
    $("corpoAbordagens").innerHTML = `<p class="text-[11px] text-negativo">${esc(erro.message)}</p>`;
  } finally {
    carregandoAbordagens = false;
  }
}

const FAIXAS = [
  ["ate5s", "até 5 s"],
  ["ate30s", "até 30 s"],
  ["ate2min", "até 2 min"],
  ["ate10min", "até 10 min"],
  ["mais10min", "mais de 10 min"],
  ["semRastro", "lead sem registro da automação"],
];

function renderizarAbordagens() {
  if (!abordagens) return;
  const separou = separouAbordagens();
  const voce = separou ? linhasVoce() : [];
  const automacao = separou ? linhasAutomacao() : [];
  const todas = linhasTodas();
  const leadsDe = (linhas) => new Set(linhas.map((r) => r.leadId));
  const mensagensDe = (linhas) => linhas.reduce((s, r) => s + r.mensagens, 0);

  // Por dia: leads distintos de cada dia, em cada grupo.
  const dias = new Map();
  const dia = (d) => {
    if (!dias.has(d)) dias.set(d, { voce: new Set(), automacao: new Set(), todas: new Set() });
    return dias.get(d);
  };
  for (const r of voce) dia(r.dia).voce.add(r.leadId);
  for (const r of automacao) dia(r.dia).automacao.add(r.leadId);
  for (const r of todas) dia(r.dia).todas.add(r.leadId);

  const celula = (valor, classe = "") => `<td class="py-1 px-3 text-right ${classe}">${valor}</td>`;
  const linhasDias = [...dias]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(
      ([d, x]) =>
        `<tr class="border-t border-line"><td class="py-1 pr-3">${esc(rotuloDoDia(d))}</td>${
          separou ? celula(numero(x.voce.size)) + celula(numero(x.automacao.size), "text-inkdim") + celula(numero(x.todas.size), "text-inkdim") : celula(numero(x.todas.size))
        }</tr>`,
    )
    .join("");
  const cabecalhoDias = separou
    ? `<th class="text-right font-normal px-3">Você (estimado)</th><th class="text-right font-normal px-3">Automação</th><th class="text-right font-normal px-3">Total</th>`
    : `<th class="text-right font-normal px-3">Leads com mensagem</th>`;

  // Um zero porque o Kommo não devolveu mensagens, ou porque nenhuma casou com os leads
  // do painel, não é o mesmo que "ninguém foi abordado".
  const nadaAchado = !todas.length && !abordagens.total && !abordagens.semAutor.mensagens;
  const avisoDoKommo =
    abordagens.eventosDoKommo === 0
      ? "O Kommo não devolveu nenhuma mensagem enviada neste período. Isso não quer dizer que ninguém foi abordado."
      : nadaAchado && abordagens.eventosSemLead === abordagens.eventosDoKommo
        ? `O Kommo devolveu ${numero(abordagens.eventosDoKommo)} eventos de mensagem, mas nenhum casou com os leads do painel, nem pedindo lead por lead.`
        : "";
  const consulta = abordagens.variante ? `Consulta feita: ${abordagens.variante}.` : "";
  const comAutor = abordagens.pessoas.length
    ? `Mensagens com autor no Kommo: ${abordagens.pessoas.map((p) => `${p.nome} (${numero(p.leads)} leads)`).join(", ")}.`
    : "";
  const r = abordagens.rastro || { campos: [], eventos: 0 };
  const dist = abordagens.classificacao?.distribuicao || {};
  const mostrarDiagnostico = nadaAchado || String(abordagens.variante || "").startsWith("lead por lead");

  const cartoes = separou
    ? `<div><p class="font-serif text-3xl font-semibold tabular text-ink">${numero(leadsDe(voce).size)}</p><p class="rotulo mt-1">Leads abordados por você</p>
        <p class="text-[10px] text-inkfaint">estimativa · ${numero(mensagensDe(voce))} mensagens</p></div>
       <div><p class="font-serif text-3xl font-semibold tabular text-inkdim">${numero(leadsDe(automacao).size)}</p><p class="rotulo mt-1">Leads com mensagem da automação</p>
        <p class="text-[10px] text-inkfaint">${numero(mensagensDe(automacao))} mensagens</p></div>
       <div><p class="font-serif text-3xl font-semibold tabular text-inkdim">${numero(leadsDe(todas).size)}</p><p class="rotulo mt-1">Total de leads com mensagem</p>
        <p class="text-[10px] text-inkfaint">você e automação juntos; um lead pode estar nos dois</p></div>`
    : `<div><p class="font-serif text-3xl font-semibold tabular text-ink">${numero(leadsDe(todas).size)}</p><p class="rotulo mt-1">Leads com mensagem</p>
        <p class="text-[10px] text-inkfaint">você e automação juntos · ${numero(mensagensDe(todas))} mensagens</p></div>`;

  $("corpoAbordagens").innerHTML = `
    <div class="grid grid-cols-2 sm:grid-cols-3 gap-4 items-start">${cartoes}</div>
    ${avisoDoKommo ? `<p class="mt-3 text-[11px] text-negativo leading-relaxed">${esc(avisoDoKommo)}</p>` : ""}
    ${
      !separou && !avisoDoKommo && abordagens.semAutor.mensagens
        ? `<p class="mt-3 text-[11px] text-goldbright leading-relaxed">Não encontrei registros da automação neste período para separar as mensagens do robô das suas, então os dois estão juntos. ${r.campos.length ? "" : "Nenhum campo de automação foi reconhecido na conta."}</p>`
        : ""
    }
    ${comAutor ? `<p class="mt-2 text-[10px] text-inkfaint">${esc(comAutor)}</p>` : ""}
    ${consulta ? `<p class="mt-1 text-[10px] text-inkfaint">${esc(consulta)}</p>` : ""}
    ${
      dias.size
        ? `<div class="mt-4 overflow-x-auto text-xs"><p class="rotulo mb-1">Por dia</p>
          <table class="w-full max-w-2xl"><thead><tr class="text-[10px] text-inkdim uppercase"><th class="text-left font-normal pr-3">Dia</th>${cabecalhoDias}</tr></thead>
          <tbody>${linhasDias}</tbody></table>
          <p class="mt-1 text-[10px] text-inkfaint">Cada lead conta uma vez por dia e uma só vez no total do período, mesmo que a conversa seja antiga.</p></div>`
        : `<p class="mt-3 text-[11px] text-inkdim">Nenhum lead com mensagem neste período${$("quemAbordou").value !== TODAS ? " neste grupo" : ""}.</p>`
    }
    <details class="mt-4 text-[11px] text-inkdim leading-relaxed">
      <summary class="cursor-pointer hover:text-ink">Como o painel separa você da automação</summary>
      <div class="mt-2 space-y-2 max-w-3xl">
        <p>O que você manda pelo WhatsApp do celular chega ao Kommo sem autor, igual ao que o robô manda. Para separar, o painel olha se a automação mexeu num campo do lead perto do horário da mensagem${r.campos.length ? ` (${esc(r.campos.join(", "))})` : ""}. Se mexeu, a mensagem é da automação. Se não, é provável que seja sua. <strong>É uma estimativa.</strong></p>
        <p>O filtro <strong>SDR do lead</strong> atribui a conversa ao SDR responsável pelo lead no Kommo, porque o número de WhatsApp é compartilhado. Mensagens de closers ou farmers em leads daquele SDR também entram na conta dele.</p>
        ${
          separou
            ? `<p>Registros da automação encontrados no período: ${numero(r.eventos)}. Conferência: escolha um dia em que você sabe quantos leads abordou e compare com "Você (estimado)". Se vier muito mais, aumente a janela; se vier menos, diminua.</p>
        <label class="flex items-center gap-2">Janela de comparação
          <select id="janelaAbordagens" class="bg-surface2 border border-line px-2 py-1 text-ink text-[11px]">
            ${[30, 60, 120, 300, 600].map((s) => `<option value="${s}" ${s === abordagens.classificacao.janelaSeg ? "selected" : ""}>${s < 120 || s % 60 ? s + " s" : s / 60 + " min"}</option>`).join("")}
          </select></label>
        <p>Distância entre cada mensagem sem autor e o registro da automação mais próximo no mesmo lead:</p>
        <p class="text-inkfaint">${FAIXAS.map(([k, rotulo]) => `${esc(rotulo)}: ${numero(dist[k] || 0)}`).join(" · ")}</p>`
            : `<p>Neste período não houve registro nenhum da automação, então não há como separar.</p>`
        }
      </div>
    </details>
    ${
      mostrarDiagnostico
        ? `<div class="mt-3"><button type="button" id="btnCopiarDiagnosticoAbordagens" class="border border-line hover:border-gold text-inkdim hover:text-ink text-[10px] px-2 py-1">Copiar diagnóstico</button>
            <span class="text-[10px] text-inkfaint ml-2">Cole numa conversa para eu ver o que o Kommo devolveu.</span></div>`
        : ""
    }`;
}

function copiarDiagnosticoAbordagens() {
  if (!abordagens) return;
  const { inicio, fim, eventosDoKommo, eventosSemLead, variante, leadsConsultados, casamento, total, semAutor, mensagens, rastro, classificacao } = abordagens;
  const texto = JSON.stringify({ inicio, fim, eventosDoKommo, eventosSemLead, variante, leadsConsultados, casamento, total, mensagens, semAutor, rastro, classificacao }, null, 2);
  navigator.clipboard.writeText(texto).then(
    () => ($("btnCopiarDiagnosticoAbordagens").textContent = "Copiado"),
    () => ($("btnCopiarDiagnosticoAbordagens").textContent = "Não foi possível copiar"),
  );
}

function abrirAbordados() {
  if (!abordagens) return;
  const porLead = new Map();
  for (const r of linhasDaEscolha()) porLead.set(r.leadId, (porLead.get(r.leadId) || 0) + r.mensagens);
  const lista = [...porLead]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => {
      const l = abordagens.leads[id];
      return { leadId: l.id, nome: l.nome, telefone: l.telefone, etapaMaisAvancada: nomeEtapa(l.etapa), marcaPre: l.marcaPre };
    });
  const escolha = $("quemAbordou").value;
  const grupo = !separouAbordagens() || escolha === TODAS ? "a equipe ou a automação" : escolha === VOCE ? "você (estimado)" : "a automação";
  const sdrSelecionado = $("sdrAbordagens").value || TODOS_OS_SDRS;
  const filtroSdr = sdrSelecionado === TODOS_OS_SDRS ? "Todos os SDRs." : sdrSelecionado === SEM_SDR ? "Somente leads sem SDR atribuído." : `Somente leads do SDR ${sdrSelecionado}.`;
  const filtroCampanha = campanhaSelecionada === "TODAS" ? "Todas as campanhas do núcleo." : `Campanha selecionada: ${campanhaSelecionada}.`;
  abrirLeadsDoGrupo(
    `Leads com mensagem (${numero(lista.length)})`,
    lista,
    `Leads para quem ${grupo} enviou mensagem entre ${dataBrDoDia(abordagens.inicio)} e ${dataBrDoDia(abordagens.fim)}. ${filtroCampanha} ${filtroSdr} A etapa mostrada é a de hoje.`,
  );
}

// CSV por dia: uma linha por lead, dia e tipo de mensagem, no grupo escolhido.
function baixarAbordagensCsv() {
  if (!abordagens) return;
  const linhas = linhasDaEscolha()
    .sort((a, b) => a.dia.localeCompare(b.dia) || a.tipo.localeCompare(b.tipo, "pt-BR"))
    .map((r) => {
      const l = abordagens.leads[r.leadId];
      return [dataBrDoDia(r.dia), l.id, l.nome, l.telefone, l.campanha, nomeEtapa(l.etapa), r.tipo, r.mensagens];
    });
  baixarCSV(`abordagens_${abordagens.inicio}_a_${abordagens.fim}.csv`, ["Dia", "ID", "Nome", "Telefone", "Campanha", "Etapa hoje", "Tipo", "Mensagens"], linhas);
}

$("quemAbordou").addEventListener("change", renderizarAbordagens);
$("sdrAbordagens").addEventListener("change", renderizarAbordagens);
$("btnVerAbordados").addEventListener("click", abrirAbordados);
$("btnCsvAbordagens").addEventListener("click", baixarAbordagensCsv);
$("corpoAbordagens").addEventListener("click", (e) => {
  if (e.target.id === "btnCopiarDiagnosticoAbordagens") copiarDiagnosticoAbordagens();
});
$("corpoAbordagens").addEventListener("change", (e) => {
  if (e.target.id !== "janelaAbordagens") return;
  janelaDasAbordagens = Number(e.target.value) || 120;
  carregarAbordagens(true);
});


// --- Leads recebidos sem abordagem -------------------------------------------

let leadsSemAbordagem = null;
let chaveSemAbordagem = "";
let carregandoSemAbordagem = false;

function filtrarLeadsSemAbordagem() {
  if (!leadsSemAbordagem) return [];
  const sdr = $("sdrSemAbordagem").value || TODOS_OS_SDRS;
  return leadsSemAbordagem.leads.filter((lead) => {
    const campanhaOk = campanhaSelecionada === "TODAS" || lead.campanha === campanhaSelecionada;
    const sdrOk = sdr === TODOS_OS_SDRS || (sdr === SEM_SDR ? !lead.sdr : lead.sdr === sdr);
    return !lead.abordado && campanhaOk && sdrOk;
  });
}

function renderizarLeadsSemAbordagem() {
  if (!leadsSemAbordagem) return;
  const lista = filtrarLeadsSemAbordagem();
  const sdr = $("sdrSemAbordagem").value || TODOS_OS_SDRS;
  const recebidos = leadsSemAbordagem.leads.filter((lead) => {
    const campanhaOk = campanhaSelecionada === "TODAS" || lead.campanha === campanhaSelecionada;
    const sdrOk = sdr === TODOS_OS_SDRS || (sdr === SEM_SDR ? !lead.sdr : lead.sdr === sdr);
    return campanhaOk && sdrOk;
  });
  const totalRecebidos = recebidos.length;
  const totalSemAbordagem = lista.length;
  const totalAbordados = recebidos.filter((lead) => lead.abordado).length;
  $("corpoLeadsSemAbordagem").innerHTML = `
    <div class="flex flex-wrap items-end gap-x-8 gap-y-3">
      <div>
        <p class="font-serif text-3xl font-semibold tabular text-ink">${numero(totalSemAbordagem)}</p>
        <p class="rotulo mt-1">Leads sem abordagem</p>
      </div>
      <div>
        <p class="font-serif text-xl font-semibold tabular text-inkdim">${numero(totalRecebidos)}</p>
        <p class="rotulo mt-1">Leads recebidos no período</p>
      </div>
      <div>
        <p class="font-serif text-xl font-semibold tabular text-inkdim">${numero(totalAbordados)}</p>
        <p class="rotulo mt-1">Já abordados</p>
      </div>
      <button type="button" id="btnAbrirListaSemAbordagem" class="border border-line hover:border-gold text-inkdim hover:text-ink text-[11px] font-semibold px-3 py-1">Abrir ${numero(totalSemAbordagem)} leads</button>
    </div>
    <p class="mt-2 text-[10px] text-inkfaint">Considera mensagens de saída desde a criação de cada lead, inclusive mensagens automáticas. Atualizado em ${new Date(leadsSemAbordagem.geradoEm).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}.</p>
  `;
}

async function carregarLeadsSemAbordagem(forcar = false) {
  if (carregandoSemAbordagem) return;
  const { inicio, fim } = periodoDoFiltro();
  if (!inicio || !fim) return;
  const chave = `${inicio}|${fim}|${dados?.geradoEm || ""}`;
  if (leadsSemAbordagem && chave === chaveSemAbordagem && !forcar) {
    renderizarLeadsSemAbordagem();
    return;
  }
  carregandoSemAbordagem = true;
  try {
    leadsSemAbordagem = await chamarApi(`/leads-sem-abordagem?inicio=${inicio}&fim=${fim}`);
    chaveSemAbordagem = chave;
    const selecionado = $("sdrSemAbordagem").value || TODOS_OS_SDRS;
    const sdrs = [...new Set(leadsSemAbordagem.leads.map((lead) => lead.sdr || ""))];
    $("sdrSemAbordagem").innerHTML =
      `<option value="${TODOS_OS_SDRS}">Todos</option>` +
      sdrs.filter(Boolean).sort((a, b) => a.localeCompare(b, "pt-BR")).map((nome) => `<option value="${esc(nome)}">${esc(nome)}</option>`).join("") +
      (sdrs.includes("") ? `<option value="${SEM_SDR}">(sem SDR)</option>` : "");
    $("sdrSemAbordagem").value = [...$("sdrSemAbordagem").options].some((op) => op.value === selecionado) ? selecionado : TODOS_OS_SDRS;
    renderizarLeadsSemAbordagem();
  } catch (erro) {
    leadsSemAbordagem = null;
    $("corpoLeadsSemAbordagem").innerHTML = `<p class="text-[11px] text-negativo">${esc(erro.message)}</p>`;
  } finally {
    carregandoSemAbordagem = false;
  }
}

function abrirListaSemAbordagem() {
  if (!leadsSemAbordagem) return;
  const lista = filtrarLeadsSemAbordagem().map((lead) => ({
    leadId: lead.leadId,
    nome: lead.nome,
    telefone: lead.telefone,
    etapaMaisAvancada: nomeEtapa(lead.etapa),
    marcaPre: lead.marcaPre,
  }));
  abrirLeadsDoGrupo(
    `Leads sem abordagem (${numero(lista.length)})`,
    lista,
    `Leads criados entre ${dataBrDoDia(leadsSemAbordagem.inicio)} e ${dataBrDoDia(leadsSemAbordagem.fim)} que não têm mensagem de saída registrada desde a criação. Mensagens da equipe e da automação são consideradas abordagens. Leads atualmente em Desqualificado foram excluídos. ${campanhaSelecionada === "TODAS" ? "Todas as campanhas do núcleo." : `Campanha selecionada: ${campanhaSelecionada}.`} ${$("sdrSemAbordagem").value === TODOS_OS_SDRS ? "Todos os SDRs." : $("sdrSemAbordagem").value === SEM_SDR ? "Somente leads sem SDR atribuído." : `Somente leads do SDR ${$("sdrSemAbordagem").value}.`}`,
  );
}

$("sdrSemAbordagem").addEventListener("change", renderizarLeadsSemAbordagem);
$("btnVerSemAbordagem").addEventListener("click", abrirListaSemAbordagem);
$("corpoLeadsSemAbordagem").addEventListener("click", (evento) => {
  if (evento.target.id === "btnAbrirListaSemAbordagem") abrirListaSemAbordagem();
});
