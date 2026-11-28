// Abordagens: leads para quem alguém da equipe enviou mensagem, por dia e por
// pessoa, e, em separado, os que receberam mensagem sem autor (robô, automação
// ou mensagem enviada pelo celular: o Kommo não diz qual). Os dados vêm de
// /abordagens (uma linha por lead, dia e pessoa); os filtros de pessoa e de
// campanha são feitos aqui, sem nova consulta.

let abordagens = null;
let chaveDasAbordagens = "";
let carregandoAbordagens = false;

const SEM_AUTOR = "SEM_AUTOR";
const ROTULO_SEM_AUTOR = "Sem autor (robô, automação ou celular)";

const rotuloDoDia = (dia) =>
  new Date(`${dia}T12:00:00-03:00`).toLocaleDateString("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit" });
const dataBrDoDia = (dia) => dia.split("-").reverse().join("/");

const daCampanhaEscolhida = (r) => campanhaSelecionada === "TODAS" || abordagens.leads[r.leadId]?.campanha === campanhaSelecionada;

// Registros das mensagens sem autor, já filtrados pela campanha.
function registrosSemAutorDasAbordagens() {
  return (abordagens.semAutorRegistros || []).filter(daCampanhaEscolhida).map((r) => ({ ...r, pessoa: ROTULO_SEM_AUTOR }));
}

// Registros do período, filtrados pela campanha e, se pedido, pela pessoa. Com
// "Sem autor" escolhido, são os das mensagens sem autor.
function registrosDasAbordagens(comPessoa = true) {
  const pessoa = $("quemAbordou").value;
  if (comPessoa && pessoa === SEM_AUTOR) return registrosSemAutorDasAbordagens();
  return abordagens.registros.filter((r) => daCampanhaEscolhida(r) && (!comPessoa || pessoa === "TODAS" || r.pessoa === pessoa));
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
      abordagens.pessoas.map((p) => `<option value="${esc(p.nome)}">${esc(p.nome)}</option>`).join("") +
      `<option value="${SEM_AUTOR}">${esc(ROTULO_SEM_AUTOR)}</option>`;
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
  const pessoaEscolhida = $("quemAbordou").value;
  // Os números de "abordados por pessoas" ignoram a escolha de "Sem autor".
  const regsPessoas = pessoaEscolhida === SEM_AUTOR ? registrosDasAbordagens(false) : registrosDasAbordagens();
  const regsSemAutor = registrosSemAutorDasAbordagens();
  const leadsPessoas = new Set(regsPessoas.map((r) => r.leadId));
  const leadsSemAutor = new Set(regsSemAutor.map((r) => r.leadId));
  const mensagens = regsPessoas.reduce((s, r) => s + r.mensagens, 0);

  // Por dia: leads distintos de cada dia, das pessoas e sem autor.
  const dias = new Map();
  const dia = (d) => {
    if (!dias.has(d)) dias.set(d, { pessoas: new Set(), mensagens: 0, semAutor: new Set() });
    return dias.get(d);
  };
  for (const r of regsPessoas) {
    dia(r.dia).pessoas.add(r.leadId);
    dia(r.dia).mensagens += r.mensagens;
  }
  for (const r of regsSemAutor) dia(r.dia).semAutor.add(r.leadId);
  // Por pessoa: ignora o filtro de pessoa, para comparar todos.
  const pessoas = new Map();
  for (const r of registrosDasAbordagens(false)) {
    const p = pessoas.get(r.pessoa) || { leads: new Set(), mensagens: 0 };
    p.leads.add(r.leadId);
    p.mensagens += r.mensagens;
    pessoas.set(r.pessoa, p);
  }
  // Onde os abordados por pessoas estão hoje.
  const situacao = { agendou: 0, desqualificado: 0, andamento: 0 };
  for (const id of leadsPessoas) situacao[abordagens.leads[id].situacao]++;

  const celula = (valor, classe = "") => `<td class="py-1 px-3 text-right ${classe}">${valor}</td>`;
  const linhasDias = [...dias]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(
      ([d, x]) => `<tr class="border-t border-line"><td class="py-1 pr-3">${esc(rotuloDoDia(d))}</td>
        ${celula(numero(x.pessoas.size))}${celula(numero(x.mensagens), "text-inkdim")}${celula(numero(x.semAutor.size), "text-inkdim")}</tr>`,
    )
    .join("");
  const linhasPessoas =
    [...pessoas]
      .sort((a, b) => b[1].leads.size - a[1].leads.size)
      .map(([nome, p]) => `<tr class="border-t border-line"><td class="py-1 pr-3">${esc(nome)}</td>${celula(numero(p.leads.size))}${celula(numero(p.mensagens), "text-inkdim")}</tr>`)
      .join("") +
    `<tr class="border-t border-line text-inkdim"><td class="py-1 pr-3">${esc(ROTULO_SEM_AUTOR)}</td>${celula(numero(leadsSemAutor.size))}${celula(numero(regsSemAutor.reduce((s, r) => s + r.mensagens, 0)))}</tr>`;

  // Um zero porque o Kommo não devolveu mensagens, ou porque nenhuma casou com os leads
  // do painel, não é o mesmo que "ninguém foi abordado".
  const nadaAchado = !leadsPessoas.size && !leadsSemAutor.size && !abordagens.total && !abordagens.semAutor.mensagens;
  const avisoDoKommo =
    abordagens.eventosDoKommo === 0
      ? "O Kommo não devolveu nenhuma mensagem enviada neste período. Isso não quer dizer que ninguém foi abordado."
      : nadaAchado && abordagens.eventosSemLead === abordagens.eventosDoKommo
        ? `O Kommo devolveu ${numero(abordagens.eventosDoKommo)} eventos de mensagem, mas nenhum casou com os leads do painel, nem pedindo lead por lead.`
        : "";
  const consulta = abordagens.variante ? `Consulta feita: ${abordagens.variante}.` : "";
  const mostrarDiagnostico = nadaAchado || String(abordagens.variante || "").startsWith("lead por lead");
  const semAutorNaoVazio = abordagens.semAutor.mensagens > 0;

  $("corpoAbordagens").innerHTML = `
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-4 items-start">
      <div><p class="font-serif text-3xl font-semibold tabular text-ink">${numero(leadsPessoas.size)}</p><p class="rotulo mt-1">Leads abordados por pessoas</p>
        <p class="text-[10px] text-inkfaint">${numero(mensagens)} mensagens com autor</p></div>
      <div><p class="font-serif text-3xl font-semibold tabular text-inkdim">${numero(leadsSemAutor.size)}</p><p class="rotulo mt-1">Leads com mensagem sem autor</p>
        <p class="text-[10px] text-inkfaint">robô, automação ou celular</p></div>
      <div><p class="font-serif text-2xl font-semibold tabular text-positivo">${numero(situacao.agendou)}</p><p class="rotulo mt-1">Agendaram ou avançaram</p><p class="text-[10px] text-inkfaint">dos abordados por pessoas, hoje</p></div>
      <div><p class="font-serif text-2xl font-semibold tabular text-negativo">${numero(situacao.desqualificado)}</p><p class="rotulo mt-1">Desqualificados</p><p class="text-[10px] text-inkfaint">dos abordados por pessoas, hoje</p></div>
    </div>
    ${avisoDoKommo ? `<p class="mt-3 text-[11px] text-negativo leading-relaxed">${esc(avisoDoKommo)}</p>` : ""}
    ${
      !leadsPessoas.size && semAutorNaoVazio && !avisoDoKommo
        ? `<p class="mt-3 text-[11px] text-goldbright leading-relaxed">Nenhuma mensagem com o nome de uma pessoa foi encontrada: todas as ${numero(abordagens.semAutor.mensagens)} enviadas vieram sem autor. Se a equipe fala pelo WhatsApp do celular, o Kommo pode registrar a mensagem sem dizer quem enviou, e então não dá para separar você do robô só por este dado.</p>`
        : ""
    }
    ${consulta ? `<p class="mt-2 text-[10px] text-inkfaint">${esc(consulta)}</p>` : ""}
    ${
      dias.size
        ? `<div class="mt-4 grid grid-cols-1 lg:grid-cols-2 gap-6 text-xs">
        <div class="overflow-x-auto"><p class="rotulo mb-1">Por dia</p>
          <table class="w-full"><thead><tr class="text-[10px] text-inkdim uppercase"><th class="text-left font-normal pr-3">Dia</th><th class="text-right font-normal px-3">Abordados por pessoas</th><th class="text-right font-normal px-3">Mensagens</th><th class="text-right font-normal px-3">Sem autor</th></tr></thead>
          <tbody>${linhasDias}</tbody></table>
          <p class="mt-1 text-[10px] text-inkfaint">O mesmo lead abordado em dois dias aparece nos dois e conta uma vez no total. "Sem autor" são leads com mensagem de robô, de automação ou enviada pelo celular.</p></div>
        <div class="overflow-x-auto"><p class="rotulo mb-1">Por pessoa</p>
          <table class="w-full"><thead><tr class="text-[10px] text-inkdim uppercase"><th class="text-left font-normal pr-3">Quem enviou</th><th class="text-right font-normal px-3">Leads</th><th class="text-right font-normal px-3">Mensagens</th></tr></thead>
          <tbody>${linhasPessoas}</tbody></table>
          <p class="mt-1 text-[10px] text-inkfaint">A pessoa é o autor da mensagem no Kommo, não o número de WhatsApp.</p></div>
      </div>`
        : `<p class="mt-3 text-[11px] text-inkdim">Nenhum lead abordado neste período${pessoaEscolhida !== "TODAS" ? " com este filtro" : ""}.</p>`
    }
    ${
      mostrarDiagnostico
        ? `<div class="mt-3"><button type="button" id="btnCopiarDiagnosticoAbordagens" class="border border-line hover:border-gold text-inkdim hover:text-ink text-[10px] px-2 py-1">Copiar diagnóstico</button>
            <span class="text-[10px] text-inkfaint ml-2">Cole numa conversa para eu ver o que o Kommo devolveu.</span></div>`
        : ""
    }`;
}

function copiarDiagnosticoAbordagens() {
  if (!abordagens) return;
  const { inicio, fim, eventosDoKommo, eventosSemLead, variante, leadsConsultados, casamento, total, semAutor, mensagens } = abordagens;
  const texto = JSON.stringify({ inicio, fim, eventosDoKommo, eventosSemLead, variante, leadsConsultados, casamento, total, mensagens, semAutor }, null, 2);
  navigator.clipboard.writeText(texto).then(
    () => ($("btnCopiarDiagnosticoAbordagens").textContent = "Copiado"),
    () => ($("btnCopiarDiagnosticoAbordagens").textContent = "Não foi possível copiar"),
  );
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
  const quem = pessoa === "TODAS" ? "alguém da equipe" : pessoa === SEM_AUTOR ? "robô, automação ou celular (sem autor)" : pessoa;
  abrirLeadsDoGrupo(
    `Leads abordados (${numero(lista.length)})`,
    lista,
    `Leads para quem ${quem} enviou mensagem entre ${dataBrDoDia(abordagens.inicio)} e ${dataBrDoDia(abordagens.fim)}. A etapa mostrada é a de hoje.`,
  );
}

// CSV por dia: uma linha por lead, dia e quem enviou. Com "Todas as pessoas",
// inclui também as linhas sem autor, marcadas como tal, para comparar.
function baixarAbordagensCsv() {
  if (!abordagens) return;
  const pessoa = $("quemAbordou").value;
  const regs = pessoa === "TODAS" ? [...registrosDasAbordagens(), ...registrosSemAutorDasAbordagens()] : registrosDasAbordagens();
  regs.sort((a, b) => a.dia.localeCompare(b.dia) || a.pessoa.localeCompare(b.pessoa, "pt-BR"));
  const linhas = regs.map((r) => {
    const l = abordagens.leads[r.leadId];
    return [dataBrDoDia(r.dia), l.id, l.nome, l.telefone, l.campanha, nomeEtapa(l.etapa), r.pessoa, r.mensagens];
  });
  baixarCSV(`abordagens_${abordagens.inicio}_a_${abordagens.fim}.csv`, ["Dia", "ID", "Nome", "Telefone", "Campanha", "Etapa hoje", "Quem enviou", "Mensagens"], linhas);
}

$("quemAbordou").addEventListener("change", renderizarAbordagens);
$("btnVerAbordados").addEventListener("click", abrirAbordados);
$("btnCsvAbordagens").addEventListener("click", baixarAbordagensCsv);
$("corpoAbordagens").addEventListener("click", (e) => {
  if (e.target.id === "btnCopiarDiagnosticoAbordagens") copiarDiagnosticoAbordagens();
});
