/* =========================================================================
   CONTROLE DE OBRAS — APLICATIVO (PWA)
   • Dados oficiais ficam no Google Drive (servidor Apps Script).
   • O aparelho guarda uma cópia (IndexedDB) e uma FILA de operações;
     sem internet, tudo é lançado normalmente e enviado depois.
   ========================================================================= */
'use strict';
const VERSAO_APP = '1.6.0 · KMJ Engenharia';
const FORMA_PEND = 'A pagar';   // forma de pagamento que deixa o item pendente até a baixa

/* =====================================================================
   NÚCLEO — regras de negócio (iguais às do servidor)
   ===================================================================== */
const CATS = {
  cliente:  {nome:'Valor pago pelo cliente', cor:'#0a7a3d'},
  enviado:  {nome:'Valor enviado (antigo)', cor:'#8a8f96'},
  mo:       {nome:'Mão de Obra',      cor:'#1D3461'},
  material: {nome:'Material',         cor:'#7b1fa2'},
  dia:      {nome:'Custos dia a dia', cor:'#b84300'},
  salario:  {nome:'Salário',          cor:'#00838f'},
  apagar:   {nome:'Valor a pagar',    cor:'#c62828'}
};
const CAT_ORDER = ['cliente','mo','material','dia','salario','apagar'];   // v1.6: "Valor enviado" removido
const CAT_CUSTO = ['mo','material','dia','salario'];             // custos lançados
const CAT_TOTAL = ['mo','material','dia','salario','apagar'];    // custo total da obra
const CAT_PROPRIETARIO = ['cliente','mo','material','salario','apagar'];
const ORC_CATS = CAT_CUSTO;
const TIPOS = {enviado:['Adiantamento para custos','Reembolso recebido'], cliente:['Sinal / entrada','Medição','Parcela','Aditivo','Outros']};
const RE_PREVISTO = /Previsto em "A pagar"|\(previsto para /;
/** Item lançado para pagar depois (categoria "Valor a pagar" ou forma "A pagar"), pago ou não. */
const ehPrevistoAPagar = l => l.categoria==='apagar' || l.status==='Pendente' || l.forma==='A pagar' || !!l.venc || RE_PREVISTO.test(l.obs||'');
const ehPendente = l => !l.cancelado && l.status==='Pendente';
/** v1.6: Mão de Obra ainda não paga conta em "Valor a pagar"; depois de paga, em Mão de Obra. */
const catEf = l => (l.categoria==='mo' && l.status==='Pendente') ? 'apagar' : l.categoria;
/** Diárias trabalhadas e ainda sem lançamento: entram em "Valor a pagar" como itens calculados (um por funcionário). */
function diariasVirtuais(obraId, ini, fim){
  const P = ((typeof S!=='undefined' && S && S.presencas) || []).filter(p=>p.obraId===obraId && !p.lancId && +p.fracao>0 && (!ini || p.data>=ini) && (!fim || p.data<=fim));
  const por = {};
  P.forEach(p=>{ (por[p.funcId] = por[p.funcId] || []).push(p); });
  return Object.keys(por).map(fid=>{
    const dias = por[fid].sort((a,b)=>a.data.localeCompare(b.data)), f = ((S && S.func) || []).find(x=>x.id===fid) || {nome:'Funcionário'}, r = resumoDiarias(dias);
    return {id:'virt-'+fid, _virt:true, obraId, categoria:'apagar', data:dias[0].data, descricao:`Diárias a pagar — ${f.nome}${f.funcao?` (${f.funcao})`:''}`,
      fornecedor:f.nome, unidade:r.unidade, qtd:r.qtd, vu:r.vu, total:r.total, forma:'—', status:'Pendente', venc:'', subcat:'', tipo:'', etapa:'', doc:'',
      mesRef:mesRefDe(dias[0].data), obs:'Dias trabalhados ainda sem pagamento (aba Equipe). ' + r.obs.replace('Folha de diárias: ',''), cancelado:false};
  });
}
const comDiarias = (L, obraId, ini, fim) => L.concat(diariasVirtuais(obraId, ini, fim));
const PERFIL_NOME = {admin:'Administrador', engenheiro:'Engenheiro', proprietario:'Proprietário'};
const FMT_BRL = '"R$" #,##0.00;[Red]-"R$" #,##0.00';
const UN_DESC = {
  'vb':'verba', 'und':'unidade', 'pç':'peça', 'm':'metro linear', 'm²':'metro quadrado', 'm³':'metro cúbico',
  'kg':'quilograma', 't':'tonelada', 'saco':'saco (cimento, argamassa, cal)', 'mil':'milheiro (tijolo, bloco, telha)',
  'barra':'barra (aço, tubo, perfil)', 'rolo':'rolo (fio, cabo, manta, tela)', 'lata':'lata (tinta, 18 L)', 'galão':'galão (3,6 L)',
  'balde':'balde', 'L':'litro', 'cx':'caixa', 'pct':'pacote', 'par':'par', 'conj':'conjunto', 'dz':'dúzia',
  'tubo':'tubo/vara (6 m)', 'folha':'folha (chapa, compensado)', 'h':'hora', 'dia':'diária', 'mês':'mês',
  'viagem':'viagem / carrada', 'km':'quilômetro'
};

const round2 = n => Math.round(((+n)||0)*100 + (n>=0?1e-9:-1e-9))/100;
function parseNum(s){
  if (typeof s === 'number') return s;
  s = String(s ?? '').trim().replace(/\s|R\$/g,'');
  if (!s) return NaN;
  if (s.includes(',')) s = s.replace(/\./g,'').replace(',','.');          // 1.234,56 → 1234.56
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g,'');      // 120.000 → 120000 (ponto de milhar)
  return Number(s);
}
const fmtBRL = n => ((+n)||0).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
const fmtNum = n => ((+n)||0).toLocaleString('pt-BR',{maximumFractionDigits:3});
function fmtData(iso){ if(!iso) return ''; const [y,m,d]=String(iso).slice(0,10).split('-'); return `${d}/${m}/${y}`; }
function fmtDataHora(iso){ if(!iso) return ''; const d=new Date(iso); return isNaN(d)?'':d.toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}); }
const mesRefDe = iso => iso ? iso.slice(0,7) : '';
function fmtMes(mr){ if(!mr) return ''; const [y,m]=mr.split('-'); return `${m}/${y}`; }
function isoToDate(iso){ const [y,m,d]=iso.split('-').map(Number); return new Date(y,m-1,d); }
function dateToIso(dt){ return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`; }
const hojeIso = () => dateToIso(new Date());
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g,c=>(c^crypto.getRandomValues(new Uint8Array(1))[0]&15>>c/4).toString(16)));
const clone = o => JSON.parse(JSON.stringify(o));

/* ---------------------------------------------------------------------
   Modelo financeiro (v1.3; v1.6: Mão de Obra pendente e diárias não pagas ficam em "Valor a pagar")
   • Custos lançados   = Mão de Obra + Material + Custos dia a dia + Salário
   • Custo total       = Custos lançados + "Valor a pagar" ainda sem categoria
   • Resultado atual   = Valor pago pelo cliente − Custos lançados
   • Lucro esperado    = Valor pago pelo cliente − Custo total
   • Valor a pagar (previsto) = tudo que foi lançado para pagar depois,
     separado em já pago e pendente — continua visível depois da baixa.
   --------------------------------------------------------------------- */
function totais(list){
  const t = {diarias:0,cliente:0,enviado:0,mo:0,material:0,dia:0,salario:0,apagar:0,adiant:0,reembRec:0,pend:0,diaPend:0,qPend:0,
    prevAPagar:0,pagoAPagar:0,qPrev:0,vencido:0,qVencido:0,qCliente:0};
  const hoje = hojeIso(); let prox = null;
  for (const l of list){
    if (l.cancelado) continue;
    const v = +l.total||0;
    const c = catEf(l);
    t[c] = (t[c]||0) + v;
    if (l._virt) t.diarias = (t.diarias||0) + v;
    if (l.categoria==='cliente') t.qCliente++;
    if (l.status==='Pendente'){
      t.pend += v; t.qPend++;
      if (l.categoria==='dia') t.diaPend += v;
      if (l.venc && (!prox || l.venc < prox.venc)) prox = l;
      if (l.venc && l.venc < hoje){ t.vencido += v; t.qVencido++; }
    }
    if (ehPrevistoAPagar(l)){ t.prevAPagar += v; t.qPrev++; if (l.status!=='Pendente') t.pagoAPagar += v; }
    if (l.categoria==='enviado'){ if (l.tipo==='Reembolso recebido') t.reembRec += v; else t.adiant += v; }
  }
  for (const k in t) if (!/^q/.test(k)) t[k] = round2(t[k]);
  t.proxVenc = prox ? prox.venc : '';
  t.reembolso = round2(t.dia - t.diaPend - t.enviado);   // custos dia a dia ainda "A pagar" não entram no reembolso
  t.custoLancado = round2(CAT_CUSTO.reduce((a,k)=>a+t[k],0));
  t.custoTotal = round2(t.custoLancado + t.apagar);
  t.total = t.custoTotal;
  t.resultadoAtual = round2(t.cliente - t.custoLancado);
  t.lucro = round2(t.cliente - t.custoTotal);
  t.margem = t.cliente > 0 ? t.lucro / t.cliente : null;
  t.situacao = t.lucro > 0.004 ? 'lucro' : t.lucro < -0.004 ? 'prejuizo' : 'equilibrio';
  return t;
}
const SITUACAO = {lucro:'Lucro', prejuizo:'Prejuízo', equilibrio:'Equilíbrio'};

/* ---------------------------------------------------------------------
   Equipe (v1.4; v1.6): presença diária; diárias pagas vão para "Mão de Obra", não pagas ficam em "Valor a pagar"
   --------------------------------------------------------------------- */
const FUNCOES = ['Mestre de obras','Encarregado','Pedreiro','Servente','Carpinteiro','Armador','Eletricista','Encanador','Pintor','Gesseiro',
  'Operador de máquina','Motorista','Vigia','Ajudante','Outros'];
const PRES = {'1':{rot:'Presente', curto:'P', cls:'p1'}, '0.5':{rot:'½ dia', curto:'½', cls:'p05'}, '0':{rot:'Falta', curto:'F', cls:'p0'}};
const valorDia = p => round2((+p.fracao||0) * (+p.diaria||0));
/** Quantidade, valor e observação do pagamento (mesma regra do servidor). */
function resumoDiarias(dias){
  let qtd = 0, total = 0; const vals = new Set();
  dias.forEach(p=>{ qtd += +p.fracao; total += (+p.fracao)*(+p.diaria); vals.add(+p.diaria); });
  qtd = Math.round(qtd*10)/10; total = round2(total);
  const lista = dias.map(p=>fmtData(p.data).slice(0,5) + (+p.fracao===0.5 ? ' (½)' : '')).join(', ');
  const uma = vals.size === 1;
  return {qtd: uma ? qtd : 1, vu: uma ? [...vals][0] : total, unidade: uma ? 'dia' : 'vb', total, dias: qtd,
    obs: ('Folha de diárias: ' + String(qtd).replace('.', ',') + ' dia(s) — ' + lista).slice(0,500)};
}
const descFolha = (f, ini, fim) => `Diárias — ${f.nome}${f.funcao?` (${f.funcao})`:''} — ${fmtData(ini).slice(0,5)} a ${fmtData(fim)}`;
function equipeTotais(obraId){
  const P = ((S && S.presencas) || []).filter(p=>p.obraId===obraId && +p.fracao>0), ap = P.filter(p=>!p.lancId);
  return {aPagar: round2(ap.reduce((s,p)=>s+valorDia(p),0)), diasAPagar: ap.reduce((s,p)=>s+(+p.fracao),0), funcAPagar: new Set(ap.map(p=>p.funcId)).size,
    pago: round2(P.filter(p=>p.lancId).reduce((s,p)=>s+valorDia(p),0)), dias: P.reduce((s,p)=>s+(+p.fracao),0),
    maisAntigo: ap.reduce((m,p)=>!m||p.data<m?p.data:m,'')};
}
const pct = x => (x==null || !isFinite(x)) ? '—' : (x*100).toLocaleString('pt-BR',{maximumFractionDigits:1}) + '%';

/** Contrato, orçamento, prazo e alertas da obra (sempre sobre a obra inteira). */
function analise(o, t, eq){
  const a = {alertas:[]}, orc = (o && o.orcamento) || {};
  const alerta = (nivel, texto) => a.alertas.push({nivel, texto});
  a.contrato = +(o && o.contrato) || 0; a.area = +(o && o.area) || 0;
  a.orcTotal = round2(ORC_CATS.reduce((s,k)=>s+(+orc[k]||0),0)); a.temOrc = a.orcTotal > 0;
  if (a.contrato > 0){
    a.aReceber = round2(a.contrato - t.cliente); a.pctRecebido = t.cliente / a.contrato;
    a.margemPrevista = a.temOrc ? round2(a.contrato - a.orcTotal) : null;
    a.margemProjetada = round2(a.contrato - Math.max(a.orcTotal, t.custoTotal));
  }
  if (a.temOrc){
    a.pctOrc = t.custoTotal / a.orcTotal; a.saldoOrc = round2(a.orcTotal - t.custoTotal);
    a.porCat = ORC_CATS.map(k=>({k, prev:+orc[k]||0, real:t[k], pct:(+orc[k]>0 ? t[k]/orc[k] : null)}));
  }
  if (a.area > 0){ a.custoM2 = t.custoTotal / a.area; if (a.temOrc) a.orcM2 = a.orcTotal / a.area; if (a.contrato) a.contratoM2 = a.contrato / a.area; }
  if (o && o.ini && o.fim && o.fim > o.ini){
    const ini = isoToDate(o.ini), fim = isoToDate(o.fim), h = isoToDate(hojeIso());
    a.pctPrazo = Math.min(1, Math.max(0, (h-ini)/(fim-ini))); a.diasRestantes = Math.round((fim-h)/864e5);
  }
  if (a.contrato > 0 && t.custoTotal > a.contrato) alerta('crit', `O custo total (${fmtBRL(t.custoTotal)}) já passou o valor do contrato (${fmtBRL(a.contrato)}).`);
  if (a.temOrc) a.porCat.forEach(c=>{
    if (c.pct===null) return;
    if (c.pct > 1) alerta('crit', `${CATS[c.k].nome} estourou o orçamento: ${pct(c.pct)} (${fmtBRL(c.real)} de ${fmtBRL(c.prev)}).`);
    else if (c.pct >= 0.9) alerta('aviso', `${CATS[c.k].nome} já usou ${pct(c.pct)} do orçamento (${fmtBRL(c.real)} de ${fmtBRL(c.prev)}).`);
  });
  if (a.temOrc && a.pctPrazo!=null && a.pctOrc - a.pctPrazo > 0.15)
    alerta('aviso', `Custos à frente do prazo: ${pct(a.pctOrc)} do orçamento gasto com ${pct(a.pctPrazo)} do prazo decorrido.`);
  if (t.qVencido) alerta('aviso', `${t.qVencido} pagamento(s) vencido(s), somando ${fmtBRL(t.vencido)}.`);
  if (a.diasRestantes!=null && a.diasRestantes < 0) alerta('aviso', `O prazo previsto terminou há ${-a.diasRestantes} dia(s).`);
  if (eq && eq.aPagar > 0.004) alerta('info', `Diárias da equipe ainda não pagas: ${fmtBRL(eq.aPagar)} (${fmtNum(eq.diasAPagar)} dia(s) de ${eq.funcAPagar} funcionário(s), desde ${fmtData(eq.maisAntigo)}). Já somadas em Valor a pagar; ao pagar, vão para Mão de Obra (aba Equipe → Pagar diárias).`);
  if (a.contrato > 0 && a.aReceber > 0.004 && !a.alertas.some(x=>x.nivel==='crit')) alerta('ok', `Contrato de ${fmtBRL(a.contrato)}: recebido ${pct(a.pctRecebido)}, faltam ${fmtBRL(a.aReceber)}.`);
  return a;
}
function interpretaReemb(v){
  if (v > 0.004)  return 'A reembolsar ao engenheiro';
  if (v < -0.004) return 'Saldo em caixa com o engenheiro';
  return 'Quitado — sem saldo';
}
function grupoDe(iso, modo, periodos){
  if (modo==='personalizado'){
    const p = (periodos||[]).find(p => p.ini<=iso && iso<=p.fim);
    if (p) return {key:p.ini+'|'+p.id, nome:`${p.nome} (${fmtData(p.ini).slice(0,5)} – ${fmtData(p.fim)})`};
    return {key:'9999|fora', nome:'Fora dos períodos cadastrados'};
  }
  if (modo==='mes') return {key:iso.slice(0,7), nome:'Mês '+fmtMes(iso.slice(0,7))};
  if (modo==='quinzena'){ const q = +iso.slice(8,10) <= 15 ? 1 : 2; return {key:iso.slice(0,7)+'-'+q, nome:`${q}ª quinzena de ${fmtMes(iso.slice(0,7))}`}; }
  const dt = isoToDate(iso), dow = (dt.getDay()+6)%7;
  const ini = new Date(dt); ini.setDate(dt.getDate()-dow);
  const fim = new Date(ini); fim.setDate(ini.getDate()+6);
  const a = dateToIso(ini), b = dateToIso(fim);
  return {key:a, nome:`Semana ${fmtData(a).slice(0,5)} – ${fmtData(b)}`};
}
function agrupar(list, modo, periodos){
  const m = new Map();
  for (const l of list){ const g = grupoDe(l.data, modo, periodos); if (!m.has(g.key)) m.set(g.key, {...g, itens:[]}); m.get(g.key).itens.push(l); }
  return [...m.values()].sort((a,b)=> a.key<b.key ? -1 : 1);
}
const porData = (a,b) => (a.data||'').localeCompare(b.data||'') || String(a.criadoEm||'').localeCompare(String(b.criadoEm||''));

/* =====================================================================
   EXPORTAÇÃO EXCEL (relatório individual da obra)
   ===================================================================== */
function xlSerial(iso){ const [y,m,d]=iso.split('-').map(Number); return (Date.UTC(y,m-1,d)-Date.UTC(1899,11,30))/86400000; }
const XB = {style:'thin', color:{rgb:'BFBFBF'}};
const BORDA = {top:XB,bottom:XB,left:XB,right:XB};
const fill = rgb => ({patternType:'solid', fgColor:{rgb}});
const XS = {
  title:{font:{bold:true,sz:14,color:{rgb:'1D3461'}}}, info:{font:{italic:true,sz:10,color:{rgb:'595959'}}}, lbl:{font:{bold:true},border:BORDA},
  head:{font:{bold:true,color:{rgb:'FFFFFF'}},fill:fill('1D3461'),alignment:{horizontal:'center',vertical:'center',wrapText:true},border:BORDA},
  txt:{border:BORDA}, num:{border:BORDA,alignment:{horizontal:'center'}}, date:{border:BORDA,alignment:{horizontal:'center'},numFmt:'dd/mm/yyyy'},
  money:{border:BORDA,numFmt:FMT_BRL}, pct:{border:BORDA,numFmt:'0.0%',alignment:{horizontal:'center'}},
  totLbl:{font:{bold:true},fill:fill('F3ECDA'),border:BORDA,alignment:{horizontal:'right'}}, totVal:{font:{bold:true},fill:fill('F3ECDA'),border:BORDA,numFmt:FMT_BRL},
  bloco:{font:{bold:true,color:{rgb:'1D3461'}},fill:fill('E2E8F2'),border:BORDA},
  grandLbl:{font:{bold:true,sz:12,color:{rgb:'FFFFFF'}},fill:fill('8F7030'),border:BORDA}, grand:{font:{bold:true,sz:12,color:{rgb:'FFFFFF'}},fill:fill('8F7030'),border:BORDA,numFmt:FMT_BRL}
};
const cT = (v,s=XS.txt) => ({t:'s', v:v==null?'':String(v), s});
const cN = (v,s=XS.num) => ({t:'n', v:+v||0, s});
const cM = (v,s=XS.money) => ({t:'n', v:round2(v), z:FMT_BRL, s});
const cD = (iso,s=XS.date) => iso ? {t:'n', v:xlSerial(iso), z:'dd/mm/yyyy', s} : cT('',s);
const cF = (f,v,s=XS.money) => ({t:'n', f, v:round2(v), z:FMT_BRL, s});
const cFs = (f,v,s=XS.txt) => ({t:'s', f, v:String(v), s});
const colL = i => XLSX.utils.encode_col(i);
function montarAba(M, larguras, merges){
  const ws = {}; let maxC = larguras.length-1;
  M.forEach((row,r)=>{ (row||[]).forEach((c,ci)=>{ if(!c) return; ws[XLSX.utils.encode_cell({r,c:ci})]=c; if(ci>maxC) maxC=ci; }); });
  ws['!ref'] = XLSX.utils.encode_range({s:{r:0,c:0}, e:{r:Math.max(M.length-1,0), c:maxC}});
  ws['!cols'] = larguras.map(w=>({wch:w}));
  if (merges && merges.length) ws['!merges'] = merges;
  return ws;
}
const G = { data:l=>l.data, doc:l=>l.doc, forn:l=>l.fornecedor, desc:l=>l.descricao, etapa:l=>l.etapa, forma:l=>l.forma, qtd:l=>l.qtd, un:l=>l.unidade,
  vu:l=>l.vu, mes:l=>fmtMes(l.mesRef), obs:l=>l.obs, sub:l=>l.subcat, status:l=>l.status, venc:l=>l.venc, tipo:l=>l.tipo, total:l=>l.total,
  por:l=>nomeUsuario(l.criadoPor), comp:l=>l.comprovanteId?'Sim':'', catNome:l=>CATS[catEf(l)]?CATS[catEf(l)].nome:l.categoria };
const TIPO = {data:'date',venc:'date',qtd:'num',vu:'money'};
const col = (h,k,w) => ({h,k,w,t:TIPO[k]||'txt',get:G[k]});
function abaSimples(nome, titulo, info, cols, itens){
  const tc = cols.findIndex(c=>c.k==='total'), qc = cols.findIndex(c=>c.k==='qtd'), vc = cols.findIndex(c=>c.k==='vu');
  const R0 = 5, RN = R0 + itens.length - 1;
  const soma = round2(itens.reduce((a,l)=>a+(+l.total||0),0));
  const r3 = []; r3[tc-1] = cT('TOTAL', XS.totLbl);
  r3[tc] = itens.length ? cF(`SUBTOTAL(9,${colL(tc)}${R0}:${colL(tc)}${RN})`, soma, XS.totVal) : cM(0, XS.totVal);
  const M = [[cT(titulo,XS.title)], [cT(info,XS.info)], r3, cols.map(c=>cT(c.h,XS.head))];
  itens.forEach((l,i)=>{ const r = R0+i; M.push(cols.map(c=>{
    if (c.k==='total') return cF(`${colL(qc)}${r}*${colL(vc)}${r}`, l.total);
    const v = c.get(l); return c.t==='date' ? cD(v) : c.t==='money' ? cM(v) : c.t==='num' ? cN(v) : cT(v); })); });
  const last = cols.length-1;
  const ws = montarAba(M, cols.map(c=>c.w), [{s:{r:0,c:0},e:{r:0,c:last}},{s:{r:1,c:0},e:{r:1,c:last}}]);
  if (itens.length) ws['!autofilter'] = {ref:`A4:${colL(last)}${RN}`};
  return {ws, ref:`'${nome}'!${colL(tc)}3`, soma, R0, RN};
}
function abaCustos(nome, titulo, info, itens, modo, periodos){
  const cols = [col('Data','data',11),col('Nº NF / Recibo','doc',14),col('Fornecedor','forn',26),col('Descrição do item / serviço','desc',32),
    col('Subcategoria','sub',24),col('Etapa da obra','etapa',16),col('Qtd.','qtd',7),col('Unid.','un',7),col('Valor unitário (R$)','vu',15),
    col('Valor total (R$)','total',16),col('Forma de pagamento','forma',14),col('Comprovante','comp',12),col('Mês ref.','mes',9),col('Lançado por','por',18),col('Observações','obs',30),col('Situação','status',10),col('Vencimento','venc',11)];
  const TC = 9, last = cols.length-1, J = colL(TC);
  const M = [[cT(titulo,XS.title)], [cT(info,XS.info)], [], []];
  const merges = [{s:{r:0,c:0},e:{r:0,c:last}},{s:{r:1,c:0},e:{r:1,c:last}}];
  const grupos = modo==='nenhum' ? (itens.length?[{nome:'Todos os lançamentos',itens}]:[]) : agrupar(itens, modo, periodos);
  const totRefs = []; let firstData = null, lastData = null;
  for (const g of grupos){
    merges.push({s:{r:M.length,c:0},e:{r:M.length,c:last}});
    M.push([cT(g.nome.toUpperCase(), XS.bloco)]); M.push(cols.map(c=>cT(c.h,XS.head)));
    const ini = M.length+1;
    for (const l of g.itens){ const r = M.length+1; M.push(cols.map(c=>{
      if (c.k==='total') return cF(`G${r}*I${r}`, l.total);
      const v = c.get(l); return c.t==='date' ? cD(v) : c.t==='money' ? cM(v) : c.t==='num' ? cN(v) : cT(v); })); }
    const fim = M.length; if (firstData===null) firstData = ini; lastData = fim;
    const sub = round2(g.itens.reduce((a,l)=>a+(+l.total||0),0));
    const tr = []; tr[TC-1] = cT('TOTAL',XS.totLbl); tr[TC] = cF(`SUM(${J}${ini}:${J}${fim})`, sub, XS.totVal);
    M.push(tr); totRefs.push(`${J}${M.length}`); M.push([]);
  }
  const soma = round2(itens.reduce((a,l)=>a+(+l.total||0),0));
  M[2][TC-1] = cT('TOTAL GERAL', XS.grandLbl);
  M[2][TC] = totRefs.length ? cF(totRefs.join('+'), soma, XS.grand) : cM(0, XS.grand);
  const subs = [...new Set(itens.map(l=>l.subcat||'Outros'))].sort();
  if (subs.length){
    M.push([]);
    const rh = []; rh[3] = cT('RESUMO POR SUBCATEGORIA', XS.bloco); M.push(rh);
    const hh = []; hh[3] = cT('Subcategoria',XS.head); hh[TC] = cT('Valor (R$)',XS.head); hh[TC+1] = cT('% do total',XS.head); M.push(hh);
    for (const s of subs){
      const r = M.length+1, v = round2(itens.filter(l=>(l.subcat||'Outros')===s).reduce((a,l)=>a+(+l.total||0),0));
      const row = []; row[3] = cT(s, XS.lbl);
      row[TC] = cF(`SUMIF(E${firstData}:E${lastData},D${r},${J}${firstData}:${J}${lastData})`, v);
      row[TC+1] = {t:'n', f:`IF($${J}$3=0,0,${J}${r}/$${J}$3)`, v: soma? v/soma : 0, z:'0.0%', s:XS.pct};
      M.push(row);
    }
  }
  return {ws: montarAba(M, cols.map(c=>c.w), merges), ref:`'${nome}'!${J}3`, soma};
}
function construirWorkbook(obra, L, agrupamento, periodos, eq){   // v1.6: L recebe as diárias não pagas
  const wb = XLSX.utils.book_new();
  const gerado = new Date().toLocaleString('pt-BR');
  const info = `Obra: ${obra.nome}${obra.cidade?' — '+obra.cidade:''}  |  Gerado em ${gerado} por ${S.usuario.nome}`;
  const L0 = L; L = comDiarias(L0, obra.id);
  const de = k => L.filter(l=>catEf(l)===k && !l._virt).sort(porData);
  const t = totais(L), a = analise(obra, t);
  const comuns = [col('Forma de pagamento','forma',14),col('Qtd.','qtd',7),col('Unid.','un',7),col('Valor unitário (R$)','vu',15),col('Valor total (R$)','total',16),col('Mês ref.','mes',9),col('Comprovante','comp',12),col('Lançado por','por',18),col('Observações','obs',30),col('Situação','status',10),col('Vencimento','venc',11)];
  const cli = abaSimples('Recebido do cliente','VALOR PAGO PELO CLIENTE',info,[col('Data','data',11),col('Nº NF / Recibo / Medição','doc',16),col('Tipo','tipo',18),col('Pagador','forn',26),col('Descrição','desc',34),...comuns], de('cliente'));
  const mo  = abaSimples('Mão de Obra','MÃO DE OBRA (PAGA) — INCLUI AS DIÁRIAS DA EQUIPE',info,[col('Data','data',11),col('Nº documento','doc',14),col('Beneficiário','forn',24),col('Descrição','desc',34),col('Etapa da obra','etapa',16),...comuns], de('mo'));
  const mat = abaSimples('Material','MATERIAL',info,[col('Data','data',11),col('Nº NF / Recibo','doc',14),col('Fornecedor','forn',24),col('Material','desc',34),col('Etapa da obra','etapa',16),...comuns], de('material'));
  const dia = abaCustos('Custos dia a dia','CUSTOS DIA A DIA',info, de('dia'), agrupamento||'semana', periodos);
  const sal = abaSimples('Salário','SALÁRIO',info,[col('Data','data',11),col('Nº documento','doc',14),col('Beneficiário / origem','forn',24),col('Descrição','desc',40),...comuns], de('salario'));
  // "A pagar": tudo que foi lançado para pagar depois — pago ou pendente — e as diárias ainda não pagas. Colunas C (categoria), J (total) e K (situação) entram nas fórmulas.
  const prev = L.filter(ehPrevistoAPagar).sort((x,y)=>(x.venc||x.data||'').localeCompare(y.venc||y.data||''));
  const pag = abaSimples('A pagar','VALORES A PAGAR — PAGOS E PENDENTES (INCLUI DIÁRIAS DA EQUIPE AINDA NÃO PAGAS)',info,[col('Data','data',11),col('Vencimento','venc',11),col('Categoria atual','catNome',18),
    col('Fornecedor / Beneficiário','forn',24),col('Descrição','desc',36),col('Etapa da obra','etapa',16),col('Qtd.','qtd',7),col('Unid.','un',7),col('Valor unitário (R$)','vu',15),
    col('Valor total (R$)','total',16),col('Situação','status',10),col('Forma','forma',12),col('Lançado por','por',18),col('Observações','obs',34)], prev);
  const semCat = `SUMIF('A pagar'!C:C,"${CATS.apagar.nome}",'A pagar'!J:J)`;

  // ---------- Resultado (v1.6: sem lucro; custo total × contrato) ----------
  const R = [[cT('CUSTOS E CONTRATO DA OBRA',XS.title)], [cT(info,XS.info)], [],
    [cT('Composição do custo',XS.head), cT('Valor (R$)',XS.head), cT('% do custo total',XS.head)]];
  const linha = (rotulo, cel, estilo) => { R.push([cT(rotulo, estilo||XS.lbl), cel]); return R.length; };
  const rMo  = linha('Mão de Obra (paga, inclui diárias pagas)', cF(mo.ref, t.mo));
  const rMat = linha('Material', cF(mat.ref, t.material));
  const rDia = linha('Custos dia a dia', cF(dia.ref, t.dia));
  const rSal = linha('Salário', cF(sal.ref, t.salario));
  const rPag = linha('Valor a pagar (pendentes, sem categoria e diárias não pagas)', cF(semCat, t.apagar));
  const rCT  = linha('CUSTO TOTAL DA OBRA', cF(`SUM(B${rMo}:B${rPag})`, t.custoTotal, XS.grand), XS.grandLbl);
  [[rMo,t.mo],[rMat,t.material],[rDia,t.dia],[rSal,t.salario],[rPag,t.apagar]].forEach(([r,v])=>{ R[r-1][2] = {t:'n', f:`IF($B$${rCT}=0,0,B${r}/$B$${rCT})`, v:t.custoTotal? v/t.custoTotal : 0, z:'0.0%', s:XS.pct}; });
  R.push([], [cT('Contrato',XS.head), cT('Valor (R$)',XS.head), cT('%',XS.head)]);
  const rCon = linha('VALOR DO CONTRATO', cM(a.contrato, XS.totVal), XS.totLbl);
  const rCli = linha('Recebido do cliente', cF(cli.ref, t.cliente));
  R[rCli-1][2] = {t:'n', f:`IF(B${rCon}=0,0,B${rCli}/B${rCon})`, v:a.contrato? t.cliente/a.contrato : 0, z:'0.0%', s:XS.pct};
  linha('A receber', cF(`MAX(0,B${rCon}-B${rCli})`, Math.max(0, a.contrato - t.cliente)));
  const rCC = linha('Custo total da obra', cF(`B${rCT}`, t.custoTotal));
  R[rCC-1][2] = {t:'n', f:`IF(B${rCon}=0,0,B${rCC}/B${rCon})`, v:a.contrato? t.custoTotal/a.contrato : 0, z:'0.0%', s:XS.pct};
  if (!(a.contrato > 0)) R.push([cT('Valor do contrato não cadastrado: preencha em Dados da obra.',XS.info)]);
  R.push([], [cT('Valores a pagar',XS.head), cT('Valor (R$)',XS.head)]);
  linha('Total lançado para pagar depois (inclui diárias não pagas)', cF(pag.ref, t.prevAPagar));
  linha('Já pago', cF(`SUMIF('A pagar'!K:K,"Pago",'A pagar'!J:J)`, t.pagoAPagar));
  linha('Pendente', cF(`SUMIF('A pagar'!K:K,"Pendente",'A pagar'!J:J)`, t.pend));
  if (t.diarias) linha('   das quais: diárias da equipe ainda não pagas', cM(t.diarias));
  if (a.temOrc){
    R.push([], [cT('Orçamento × realizado',XS.head), cT('Previsto (R$)',XS.head), cT('Realizado (R$)',XS.head), cT('% usado',XS.head), cT('Saldo (R$)',XS.head)]);
    const r0 = R.length + 1;
    a.porCat.forEach((c,i)=>{ const r = R.length + 1, ref = [rMo,rMat,rDia,rSal][i];
      R.push([cT(CATS[c.k].nome,XS.lbl), cM(c.prev), cF(`B${ref}`, c.real), {t:'n', f:`IF(B${r}=0,0,C${r}/B${r})`, v:c.pct||0, z:'0.0%', s:XS.pct}, cF(`B${r}-C${r}`, c.prev-c.real)]); });
    const r1 = R.length, rt = R.length + 1;
    R.push([cT('TOTAL',XS.totLbl), cF(`SUM(B${r0}:B${r1})`, a.orcTotal, XS.totVal), cF(`SUM(C${r0}:C${r1})+B${rPag}`, t.custoTotal, XS.totVal),
      {t:'n', f:`IF(B${rt}=0,0,C${rt}/B${rt})`, v:a.pctOrc||0, z:'0.0%', s:XS.pct}, cF(`B${rt}-C${rt}`, a.saldoOrc, XS.totVal)]);
    R.push([cT('O total realizado inclui os valores a pagar.',XS.info)]);
  }
  if (a.area > 0){
    R.push([], [cT('Indicadores por m²',XS.head), cT('R$/m²',XS.head)]);
    R.push([cT(`Área: ${fmtNum(a.area)} m²`,XS.info)]);
    linha('Custo total por m²', cF(`B${rCT}/${a.area}`, a.custoM2));
    if (a.temOrc) linha('Orçamento por m²', cM(a.orcM2));
    if (a.contrato > 0) linha('Contrato por m²', cM(a.contratoM2));
  }
  R.push([], [cT('Custo total = Mão de Obra paga + Material + Custos dia a dia + Salário + Valor a pagar.',XS.info)],
    [cT('Mão de obra ainda não paga (inclusive as diárias da equipe) fica em Valor a pagar e passa para Mão de Obra quando é paga.',XS.info)]);
  const resultado = montarAba(R,[56,18,16,12,16],[{s:{r:0,c:0},e:{r:0,c:4}},{s:{r:1,c:0},e:{r:1,c:4}}]);

  // ---------- Início ----------
  const IM = [[cT(`CONTROLE DE OBRA — ${obra.nome.toUpperCase()}`,XS.title)],
    [cT('Cidade/UF',XS.lbl), cT(obra.cidade||'')], [cT('Proprietário / Contratante',XS.lbl), cT(obra.prop||'')],
    [cT('Engenheiro responsável',XS.lbl), cT(obra.eng||'')], [cT('Início / término previsto',XS.lbl), cT([fmtData(obra.ini), fmtData(obra.fim)].filter(Boolean).join(' — '))],
    [cT('Gerado em',XS.lbl), cT(`${gerado} — ${S.usuario.nome}`)], [],
    [cT('Item',XS.head), cT('Valor (R$)',XS.head), cT('% do custo total',XS.head)]];
  const rIniCT = IM.length + 8;   // linha do CUSTO TOTAL (ver ordem abaixo)
  const pctCel = (r,v) => ({t:'n', f:`IF($B$${rIniCT}=0,0,B${r}/$B$${rIniCT})`, v:t.custoTotal? v/t.custoTotal:0, z:'0.0%', s:XS.pct});
  const add = (rot, cel, terc, est) => { IM.push([cT(rot, est||XS.lbl), cel, terc]); return IM.length; };
  add('VALOR DO CONTRATO', cF(`'Resultado'!B${rCon}`, a.contrato, XS.totVal), cT(a.contrato>0 ? '' : 'não cadastrado', XS.info), XS.totLbl);
  add('Valor pago pelo cliente', cF(cli.ref, t.cliente), cT('receita — não compõe o custo',XS.info));
  [['Mão de Obra (paga)', mo.ref, t.mo], ['Material', mat.ref, t.material], ['Custos dia a dia', dia.ref, t.dia], ['Salário', sal.ref, t.salario]]
    .forEach(([n,ref,v])=>{ const r = IM.length + 1; add(n, cF(ref, v), pctCel(r, v)); });
  { const r = IM.length + 1; add('Valor a pagar', cF(`'Resultado'!B${rPag}`, t.apagar), pctCel(r, t.apagar)); }
  const rCTi = add('CUSTO TOTAL DA OBRA', cF(`SUM(B${rIniCT-5}:B${rIniCT-1})`, t.custoTotal, XS.grand), cT('',XS.grandLbl), XS.grandLbl);
  add('A receber do contrato', cF(`MAX(0,B${rIniCT-7}-B${rIniCT-6})`, Math.max(0, a.contrato - t.cliente)), cT('',XS.txt));
  IM.push([], [cT('Valores a pagar',XS.lbl), cM(t.prevAPagar), cT(`já pago ${fmtBRL(t.pagoAPagar)} · pendente ${fmtBRL(t.pend)}${t.diarias?` (diárias não pagas ${fmtBRL(t.diarias)})`:''}${t.proxVenc?' · próximo vencimento '+fmtData(t.proxVenc):''}`,XS.txt)]);
  if (a.alertas.length){ IM.push([], [cT('ALERTAS',XS.bloco)]); a.alertas.forEach(x=>IM.push([cT(x.texto,XS.txt)])); }
  IM.push([], [cT('Custo total = Mão de Obra paga + Material + Custos dia a dia + Salário + Valor a pagar.',XS.info)],
    [cT('Lançamentos cancelados não entram no relatório.',XS.info)]);
  if (rCTi !== rIniCT) throw new Error('Início: linha do custo total fora do lugar');
  const inicio = montarAba(IM,[40,22,40],[{s:{r:0,c:0},e:{r:0,c:2}}]);
  const abas = [['Início',inicio],['Resultado',resultado],['Recebido do cliente',cli.ws],['Mão de Obra',mo.ws],['Material',mat.ws],
   ['Custos dia a dia',dia.ws],['Salário',sal.ws]];
  if (eq && eq.func.length) abas.push(['Equipe', abaEquipe(info, eq, L)]);
  if (eq && eq.rdos && eq.rdos.length) abas.push(['Diário de Obra', abaRdo(info, eq.rdos)]);
  abas.push(['A pagar',pag.ws]);
  const antigos = L.filter(l=>l.categoria==='enviado').sort(porData);
  if (antigos.length) abas.push(['Valor enviado (antigo)', abaSimples('Valor enviado (antigo)','VALOR ENVIADO — REGISTROS ANTERIORES À VERSÃO 1.6 (NÃO ENTRAM NO CUSTO)',info,[col('Data','data',11),col('Nº documento','doc',14),col('Tipo','tipo',24),col('Origem do recurso','forn',26),col('Descrição','desc',34),...comuns], antigos).ws]);
  abas.forEach(([n,ws])=>XLSX.utils.book_append_sheet(wb, ws, n));
  return wb;
}

/** Aba "Equipe": resumo por funcionário + registro diário de presença (valor = fração × diária). */
function abaEquipe(info, eq, L){
  const stLanc = new Map(L.filter(l=>!l.cancelado).map(l=>[l.id, l.status]));
  const pago = p => p.lancId && stLanc.has(p.lancId);
  const sitDia = p => !pago(p) ? 'A pagar' : stLanc.get(p.lancId)==='Pendente' ? 'Em Valor a pagar (com vencimento)' : 'Pago (Mão de Obra)';
  const nomeF = id => (eq.func.find(f=>f.id===id)||{}).nome || '';
  const funcF = id => (eq.func.find(f=>f.id===id)||{}).funcao || '';
  const M = [[cT('EQUIPE E PRESENÇA DIÁRIA',XS.title)], [cT(info,XS.info)], [],
    ['Funcionário','Função','Diária atual (R$)','Dias trabalhados','Valor trabalhado (R$)','Lançado para pagamento (R$)','Ainda sem lançamento (R$)','PIX','Telefone','Situação'].map(h=>cT(h,XS.head))];
  const f0 = M.length + 1;
  eq.func.slice().sort((a,b)=>a.nome.localeCompare(b.nome,'pt-BR')).forEach(f=>{
    const P = eq.pres.filter(p=>p.funcId===f.id && +p.fracao>0);
    const vt = round2(P.reduce((s,p)=>s+valorDia(p),0)), vp = round2(P.filter(pago).reduce((s,p)=>s+valorDia(p),0)), r = M.length + 1;
    M.push([cT(f.nome,XS.lbl), cT(f.funcao||''), cM(f.diaria), cN(P.reduce((s,p)=>s+(+p.fracao),0)), cM(vt), cM(vp), cF(`E${r}-F${r}`, vt-vp), cT(f.pix||''), cT(f.telefone||''), cT(f.ativo===false?'Inativo':'Ativo')]);
  });
  const f1 = M.length, rt = M.length + 1;
  const tot = c => eq.func.length ? cF(`SUM(${c}${f0}:${c}${f1})`, 0, XS.totVal) : cM(0, XS.totVal);
  const tr = [cT('TOTAL',XS.totLbl), cT('',XS.totLbl), cT('',XS.totLbl), {t:'n', f:`SUM(D${f0}:D${f1})`, v:0, s:XS.totVal}, tot('E'), tot('F'), tot('G')];
  M.push(tr);
  M.push([], [cT('REGISTRO DE PRESENÇA (P = presente, ½ = meio dia, F = falta)',XS.bloco)],
    ['Data','Funcionário','Função','Presença','Fração do dia','Diária (R$)','Valor (R$)','Situação','Observação'].map(h=>cT(h,XS.head)));
  const p0 = M.length + 1;
  const reg = eq.pres.slice().sort((a,b)=>a.data.localeCompare(b.data) || nomeF(a.funcId).localeCompare(nomeF(b.funcId),'pt-BR'));
  reg.forEach(p=>{ const r = M.length + 1;
    M.push([cD(p.data), cT(nomeF(p.funcId)), cT(funcF(p.funcId)), cT((PRES[String(+p.fracao)]||{}).rot||''), {t:'n', v:+p.fracao, s:XS.num}, cM(p.diaria),
      cF(`E${r}*F${r}`, valorDia(p)), cT(+p.fracao>0 ? sitDia(p) : '—'), cT(p.obs||'')]); });
  // valores em cache dos totais do resumo
  const somaCol = i => round2(M.slice(f0-1, f1).reduce((s,row)=>s+(+(row[i]&&row[i].v)||0),0));
  tr[3].v = somaCol(3); tr[4].v = somaCol(4); tr[5].v = somaCol(5); tr[6].v = somaCol(6);
  const ws = montarAba(M,[26,18,14,12,16,14,14,22,16,10],[{s:{r:0,c:0},e:{r:0,c:9}},{s:{r:1,c:0},e:{r:1,c:9}}]);
  if (reg.length) ws['!autofilter'] = {ref:`A${p0-1}:I${M.length}`};
  return ws;
}

/* =====================================================================
   ARMAZENAMENTO LOCAL (IndexedDB)
   ===================================================================== */
const kv = {
  db: null,
  abrir(){ return new Promise((ok, falha)=>{ const r = indexedDB.open('controleObras', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => { this.db = r.result; ok(); }; r.onerror = () => falha(r.error); }); },
  get(k){ return new Promise((ok, falha)=>{ const r = this.db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => ok(r.result); r.onerror = () => falha(r.error); }); },
  set(k, v){ return new Promise((ok, falha)=>{ const tx = this.db.transaction('kv','readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = () => ok(); tx.onerror = () => falha(tx.error); }); },
  del(k){ return new Promise((ok)=>{ const tx = this.db.transaction('kv','readwrite'); tx.objectStore('kv').delete(k); tx.oncomplete = () => ok(); }); }
};
let PREFS = {};
function lerPrefs(){ try { PREFS = JSON.parse(localStorage.getItem('co_prefs')||'{}'); } catch(e){ PREFS = {}; } }
function salvarPrefs(){ try { localStorage.setItem('co_prefs', JSON.stringify(PREFS)); } catch(e){ /* sem armazenamento */ } }

/* =====================================================================
   SESSÃO, SERVIDOR E SINCRONIZAÇÃO
   ===================================================================== */
let CONF = {};          // {api}
let SESSAO = null;      // {token, usuario}
let BASE = null;        // último retrato vindo do servidor
let S = null;           // estado exibido = BASE + operações pendentes
let FILA = [];          // operações aguardando envio
let REJ = [];           // operações recusadas pelo servidor
let sincronizando = false, ultimoErroSync = '', ultimoSyncOk = 0;

class ErroRede extends Error {}
async function api(acao, dados, semToken){
  if (window.__DEMO__) return window.__DEMO__.api(acao, dados||{});
  if (!CONF.api) throw new Error('Servidor não configurado.');
  let r;
  try {
    r = await fetch(CONF.api, { method:'POST', headers:{'Content-Type':'text/plain;charset=utf-8'}, redirect:'follow', cache:'no-store',
      body: JSON.stringify({acao, dados: dados||{}, token: semToken ? undefined : SESSAO && SESSAO.token}) });
  } catch(e){ throw new ErroRede('Sem conexão com o servidor.'); }
  if (!r.ok) throw new ErroRede('O servidor respondeu com erro ' + r.status + '.');
  let j; try { j = await r.json(); } catch(e){ throw new ErroRede('Resposta inválida do servidor. Confira o endereço.'); }
  if (!j.ok){ const e = new Error(j.erro || 'Erro no servidor.'); e.codigo = j.codigo; throw e; }
  return j;
}

function reconstruir(){
  S = BASE ? clone(BASE) : {usuario:SESSAO.usuario, cfg:{formas:['PIX'],unidades:['vb'],subcats:['Outros'],etapas:[]}, obras:[], lanc:[], periodos:[], nomes:{}};
  S.func = S.func || []; S.presencas = S.presencas || []; S.rdos = S.rdos || [];
  S.usuario = SESSAO.usuario;
  for (const op of FILA) aplicarLocal(op);
}

function aplicarLocal(op){
  const d = op.dados || {};
  const achar = (arr, id) => arr.find(x=>x.id===id);
  switch (op.tipo){
    case 'obra.salvar': {
      const campos = {nome:d.nome, cidade:d.cidade, prop:d.prop, eng:d.eng, ini:d.ini};
      ['contrato','area','fim','orcamento'].forEach(k=>{ if (k in d) campos[k] = d[k]; });
      const o = achar(S.obras, d.id);
      if (o) Object.assign(o, campos, {_pend:true}); else S.obras.push({id:d.id, ...campos, _pend:true});
      break; }
    case 'obra.arquivar': S.obras = S.obras.filter(o=>o.id!==d.id); break;
    case 'lanc.salvar': {
      const rec = {...d, vu:round2(d.vu), total:round2(d.qtd*round2(d.vu)), status:(d.categoria==='apagar'||d.forma===FORMA_PEND)?'Pendente':'Pago', _pend:true};
      if (d.categoria!=='dia') rec.subcat=''; if (!TIPOS[d.categoria]) rec.tipo=''; if (rec.status!=='Pendente') rec.venc='';
      const l = achar(S.lanc, d.id);
      if (l) Object.assign(l, rec);
      else S.lanc.push({...rec, comprovanteId:'', criadoPor:S.usuario.id, criadoEm:new Date(op.criadoEm).toISOString(), cancelado:false, motivoCancel:''});
      break; }
    case 'lanc.cancelar': { const l = achar(S.lanc, d.id); if (l) Object.assign(l, {cancelado:true, motivoCancel:d.motivo, _pend:true});
      if (l) S.presencas.forEach(p=>{ if (p.lancId===l.id){ p.lancId=''; p._pend=true; } }); break; }
    case 'lanc.pagar': { const l = achar(S.lanc, d.id);
      if (l && l.categoria!=='apagar' && l.forma===FORMA_PEND && l.status==='Pendente'){
        const nota = `Pago em ${fmtData(d.data)} via ${d.forma} (previsto para ${fmtData(l.venc)})`;
        Object.assign(l, {forma:d.forma, status:'Pago', obs:l.obs?l.obs+' | '+nota:nota, _pend:true}); break; }
      if (l && l.categoria==='apagar'){
      const nota = `Previsto em "A pagar" (venc. ${fmtData(l.venc)})`;
      Object.assign(l, {categoria:d.categoria, data:d.data, forma:d.forma, status:'Pago', subcat:d.categoria==='dia'?d.subcat:'', mesRef:mesRefDe(d.data), obs:l.obs?l.obs+' | '+nota:nota, _pend:true}); } break; }
    case 'periodo.salvar': { const p = achar(S.periodos, d.id); if (p) Object.assign(p, d); else S.periodos.push({...d}); break; }
    case 'periodo.excluir': S.periodos = S.periodos.filter(p=>p.id!==d.id); break;
    case 'comprovante.enviar': { const l = achar(S.lanc, d.lancId); if (l){ l._compPend = op.opId; l._pend = true; } break; }
    case 'func.salvar': {
      const campos = {nome:d.nome, funcao:d.funcao||'', diaria:round2(d.diaria), pix:d.pix||'', telefone:d.telefone||'', ativo:d.ativo!==false, _pend:true};
      const f = achar(S.func, d.id);
      if (f) Object.assign(f, campos); else S.func.push({id:d.id, obraId:d.obraId, ...campos, criadoEm:new Date(op.criadoEm).toISOString()});
      break; }
    case 'presenca.salvar': {
      for (const it of d.itens||[]){
        const f = achar(S.func, it.funcId); if (!f) continue;
        const fr = +it.fracao, p = S.presencas.find(x=>x.obraId===d.obraId && x.funcId===it.funcId && x.data===d.data);
        if (p){ if (p.lancId) continue; Object.assign(p, {fracao:fr, obs:it.obs||'', diaria: fr ? (+p.diaria||f.diaria) : f.diaria, _pend:true}); }
        else S.presencas.push({id:'tmp-'+op.opId+'-'+it.funcId, obraId:d.obraId, funcId:it.funcId, data:d.data, fracao:fr, diaria:f.diaria, obs:it.obs||'', lancId:'', _pend:true});
      }
      break; }
    case 'folha.gerar': {
      for (const it of d.itens||[]){
        if (achar(S.lanc, it.lancId)) continue;
        const f = achar(S.func, it.funcId); if (!f) continue;
        const dias = S.presencas.filter(p=>p.obraId===d.obraId && p.funcId===f.id && !p.lancId && +p.fracao>0 && p.data>=d.ini && p.data<=d.fim).sort((a,b)=>a.data.localeCompare(b.data));
        if (!dias.length) continue;
        const r = resumoDiarias(dias), pend = d.forma===FORMA_PEND;
        S.lanc.push({id:it.lancId, obraId:d.obraId, categoria:pend?'apagar':'mo', data:d.data, descricao:descFolha(f, d.ini, d.fim), forma:d.forma, unidade:r.unidade, qtd:r.qtd, vu:round2(r.vu),
          total:round2(r.qtd*round2(r.vu)), subcat:'', tipo:'', venc:pend?d.venc:'', status:pend?'Pendente':'Pago', fornecedor:f.nome, doc:'', etapa:'', mesRef:mesRefDe(d.data), obs:r.obs,
          comprovanteId:'', criadoPor:S.usuario.id, criadoEm:new Date(op.criadoEm).toISOString(), alteradoPor:'', alteradoEm:'', cancelado:false, motivoCancel:'', _pend:true});
        dias.forEach(p=>{ p.lancId = it.lancId; p._pend = true; });
      }
      break; }
    case 'rdo.salvar': {
      const campos = {data:d.data, horaIni:d.horaIni||'', horaFim:d.horaFim||'', climaManha:d.climaManha||'', climaTarde:d.climaTarde||'', condicao:d.condicao||'',
        efetivo:clone(d.efetivo||{equipe:[],terceiros:[]}), atividades:clone(d.atividades||[]), equipamentos:clone(d.equipamentos||[]),
        ocorrencias:d.ocorrencias||'', visitas:d.visitas||'', materiais:d.materiais||'', obs:d.obs||'', _pend:true};
      const r = achar(S.rdos, d.id);
      if (r){ if (r.status==='finalizado') break; Object.assign(r, campos); const leg = d.legendas||{}; (r.fotos||[]).forEach(f=>{ if (f.fotoId in leg) f.legenda = leg[f.fotoId]; }); }
      else if (!S.rdos.some(x=>x.obraId===d.obraId && x.data===d.data))
        S.rdos.push({id:d.id, obraId:d.obraId, ...campos, fotos:[], status:'rascunho', criadoPor:S.usuario.id, criadoEm:new Date(op.criadoEm).toISOString(), finalizadoPor:'', finalizadoEm:'', ciente:null});
      break; }
    case 'rdo.finalizar': { const r = achar(S.rdos, d.id); if (r && r.status!=='finalizado') Object.assign(r, {status:'finalizado', finalizadoPor:S.usuario.id, finalizadoEm:new Date(op.criadoEm).toISOString(), _pend:true}); break; }
    case 'rdo.reabrir': { const r = achar(S.rdos, d.id); if (r) Object.assign(r, {status:'rascunho', finalizadoPor:'', finalizadoEm:'', ciente:null, _pend:true}); break; }
    case 'rdo.ciente': { const r = achar(S.rdos, d.id); if (r && r.status==='finalizado') Object.assign(r, {ciente:{por:S.usuario.id, nome:S.usuario.nome, em:new Date(op.criadoEm).toISOString(), comentario:d.comentario||''}, _pend:true}); break; }
    case 'rdo.foto': { const r = achar(S.rdos, d.rdoId); if (r && r.status!=='finalizado' && !(r.fotos||[]).some(f=>f.fotoId===d.fotoId)){ r.fotos = r.fotos||[]; r.fotos.push({fotoId:d.fotoId, fileId:'', legenda:d.legenda||'', _pend:op.opId}); r._pend = true; } break; }
    case 'rdo.fotoRemover': { const r = achar(S.rdos, d.rdoId); if (r){ r.fotos = (r.fotos||[]).filter(f=>f.fotoId!==d.fotoId); r._pend = true; } break; }
    default: break;
  }
}

async function enfileirar(tipo, dados){
  const op = {opId:uid(), tipo, dados, criadoEm:Date.now(), usuario:SESSAO.usuario.id};
  FILA.push(op);
  await kv.set('fila', FILA);
  aplicarLocal(op);
  return op;
}

function montarLote(fila){
  const lote = []; let tam = 0;
  for (const op of fila){
    const t = JSON.stringify(op).length;
    if (lote.length && (tam + t > 12e6 || lote.length >= 100)) break;
    lote.push(op); tam += t;
  }
  return lote;
}

async function sincronizar(manual){
  if (sincronizando || !SESSAO || !CONF.api) return;
  if (!navigator.onLine && !manual){ statusSync(); return; }
  sincronizando = true; statusSync();
  try {
    const lote = montarLote(FILA);
    const r = await api('sync', {ops: lote});
    const resp = new Map((r.resultados||[]).map(x=>[x.opId, x]));
    const recusadas = lote.filter(op=>resp.has(op.opId) && !resp.get(op.opId).ok);
    if (recusadas.length){
      for (const op of recusadas) REJ.unshift({quando:new Date().toISOString(), resumo:resumoOp(op), erro:resp.get(op.opId).erro});
      REJ = REJ.slice(0,50); await kv.set('rejeitados', REJ);
      toast(`${recusadas.length} operação(ões) recusada(s) pelo servidor — veja o aviso no Início.`);
    }
    FILA = FILA.filter(op=>!resp.has(op.opId));
    await kv.set('fila', FILA);
    BASE = {api:r.api||1, usuario:r.usuario, cfg:r.cfg, obras:r.obras, lanc:r.lanc, periodos:r.periodos, func:r.func||[], presencas:r.presencas||[], rdos:r.rdos||[], nomes:r.nomes||{}};
    SESSAO.usuario = r.usuario; await kv.set('sessao', SESSAO);
    await kv.set('cache', BASE);
    ultimoErroSync = ''; ultimoSyncOk = Date.now();
    reconstruir();
    sincronizando = false;
    rotear(true);
    if (FILA.length) setTimeout(()=>sincronizar(), 200);
  } catch(e){
    sincronizando = false;
    if (e.codigo==='SESSAO'){ ultimoErroSync = e.message; await expirarSessao(e.message); return; }
    if (e.codigo==='TROCAR_SENHA'){ mostrarLogin('troca'); return; }
    ultimoErroSync = e instanceof ErroRede ? '' : e.message;
    if (manual) toast(e instanceof ErroRede ? 'Sem conexão. Os lançamentos ficam guardados no aparelho.' : e.message);
  } finally { sincronizando = false; statusSync(); }
}

function resumoOp(op){
  const d = op.dados||{};
  const nomes = {'obra.salvar':'Obra', 'obra.arquivar':'Arquivar obra', 'lanc.salvar':'Lançamento', 'lanc.cancelar':'Cancelamento', 'lanc.pagar':'Pagamento',
    'periodo.salvar':'Período', 'periodo.excluir':'Excluir período', 'comprovante.enviar':'Comprovante', 'relatorio.salvar':'Relatório no Drive',
    'func.salvar':'Funcionário', 'presenca.salvar':'Chamada de '+fmtData(d.data), 'folha.gerar':'Pagamento de diárias',
    'rdo.salvar':'Diário de obra de '+fmtData(d.data), 'rdo.finalizar':'Finalizar diário', 'rdo.reabrir':'Reabrir diário', 'rdo.ciente':'Ciente do diário',
    'rdo.foto':'Foto do diário', 'rdo.fotoRemover':'Remover foto do diário'};
  const l = S && S.lanc.find(x=>x.id===(d.id||d.lancId));
  const desc = d.descricao || d.nome || (l && l.descricao) || '';
  const val = d.qtd && d.vu ? ' — ' + fmtBRL(d.qtd*d.vu) : '';
  return `${nomes[op.tipo]||op.tipo}: ${desc}${val}`;
}

function statusSync(){
  let txt, tit;
  const n = FILA.length;
  if (sincronizando){ txt = '↻ Sincronizando…'; tit = 'Enviando ao Drive'; }
  else if (!navigator.onLine){ txt = n ? `📴 Offline · ${n} pendente(s)` : '📴 Offline'; tit = 'Sem internet. Tudo continua funcionando e será enviado depois.'; }
  else if (ultimoErroSync){ txt = '⚠ Erro ao sincronizar'; tit = ultimoErroSync; }
  else if (n){ txt = `⏳ ${n} pendente(s)`; tit = 'Toque para enviar agora'; }
  else { txt = '✓ Sincronizado'; tit = ultimoSyncOk ? 'Última sincronização: ' + new Date(ultimoSyncOk).toLocaleTimeString('pt-BR') : ''; }
  document.querySelectorAll('.sync').forEach(b=>{ b.textContent = txt; b.title = tit; });
}

async function expirarSessao(msg){
  SESSAO.token = null; await kv.set('sessao', SESSAO);
  mostrarLogin('login', msg + (FILA.length ? ` Há ${FILA.length} operação(ões) guardada(s) que serão enviadas após entrar.` : ''));
}

/* =====================================================================
   INTERFACE — utilitários
   ===================================================================== */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let editingId = null, listaCat = 'todas', sortK = 'data', sortD = -1, pagandoId = null, cancelandoId = null, compArquivo = null, usuarioEditando = null;
const charts = {};
const nomeUsuario = id => (S && S.nomes && S.nomes[id]) || (S && S.usuario && id===S.usuario.id ? S.usuario.nome : '');

function toast(msg){ const t=$('toast'); t.textContent=msg; t.classList.add('on'); clearTimeout(toast._t); toast._t=setTimeout(()=>t.classList.remove('on'),3200); }
function fillSelect(el, arr, vazio){
  const v = el.value;
  el.innerHTML = (vazio!==undefined ? `<option value="">${esc(vazio)}</option>` : '') + arr.map(x=>`<option>${esc(x)}</option>`).join('');
  if ([...el.options].some(o=>o.value===v)) el.value = v;
}
const badge = k => `<span class="badge" style="--c:${CATS[k].cor}">${esc(CATS[k].nome)}</span>`;
const chipSit = sit => `<span class="sit sit-${sit}">${SITUACAO[sit]}</span>`;

/* ---------- permissões (espelham o servidor) ---------- */
const perfil = () => S.usuario.perfil;
const ehAdmin = () => perfil()==='admin';
const ehProp = () => perfil()==='proprietario';
const catsPermitidas = () => ehProp() ? CAT_PROPRIETARIO : CAT_ORDER;
const podePagar = l => ehPendente(l) && !(ehProp() && l.categoria==='dia');
const podeEditar = l => !l.cancelado && (ehAdmin() || l.criadoPor===S.usuario.id);

/* ---------- tema ---------- */
const nomeTema = () => ({claro:'Claro', escuro:'Escuro', auto:'Automático'})[PREFS.tema||'claro'];
function aplicarTema(){
  if (PREFS.temaV !== 6){ PREFS.tema = 'claro'; PREFS.temaV = 6; salvarPrefs(); }   // v1.6: cores KMJ começam no claro
  const t = PREFS.tema||'claro', r = document.documentElement;
  r.dataset.theme = t==='claro' ? 'light' : t==='auto' ? 'auto' : 'dark';
  const mt = document.querySelector('meta[name=theme-color]'); if (mt) mt.content = getComputedStyle(r).getPropertyValue('--hdr').trim() || '#1F2229';
  document.querySelectorAll('.btnTema').forEach(b=>b.textContent = t==='claro' ? '☀️ Claro' : t==='escuro' ? '🌙 Escuro' : '🖥️ Auto');
  document.querySelectorAll('.btnTema').forEach(b=>b.title='Tema: toque para alternar entre claro, escuro e automático');
}
function alternarTema(){
  const ord = ['claro','escuro','auto'];
  PREFS.tema = ord[(ord.indexOf(PREFS.tema||'claro')+1)%3]; salvarPrefs(); aplicarTema();
  if (S && obraAtualId()) renderResumo();
}

/* ---------- navegação ---------- */
function mostrarView(v){ ['login','home','obra','admin'].forEach(x=>$('view-'+x).hidden = x!==v); }
function obraAtualId(){ const m = location.hash.match(/^#\/obra\/([\w-]+)/); return m && S && S.obras.some(o=>o.id===m[1]) ? m[1] : null; }
const obraAtual = () => S.obras.find(o=>o.id===obraAtualId());
const lancObra = () => S.lanc.filter(l=>l.obraId===obraAtualId());
const ativos = () => lancObra().filter(l=>!l.cancelado);
const perObra = () => S.periodos.filter(p=>p.obraId===obraAtualId()).sort((a,b)=>a.ini.localeCompare(b.ini));
const irObra = id => { location.hash = '#/obra/'+id; };
const irInicio = () => { location.hash = '#/'; };
let viewAnterior = null, obraAnterior = null;

function rotear(soAtualizar){
  if (!SESSAO || !SESSAO.token || !S){ return; }
  const h = location.hash;
  if (h.startsWith('#/obra/') && !obraAtualId()){ history.replaceState(null,'','#/'); }
  const id = obraAtualId();
  if (h==='#/admin' && ehAdmin()){
    mostrarView('admin');
    if (viewAnterior!=='admin'){ abrirAbaAdmin(abaAdmin); carregarObrasAdmin(); carregarUsuarios(); }
    viewAnterior = 'admin'; return;
  }
  if (h==='#/admin') history.replaceState(null,'','#/');
  if (id){
    mostrarView('obra');
    if (!soAtualizar || obraAnterior!==id){
      listaCat='todas'; ['r-ini','r-fim','l-ini','l-fim','l-txt','l-sit','l-etapa'].forEach(x=>$(x).value=''); $('histBody').innerHTML='';
      chamada = {data:hojeIso(), marcas:{}}; folhaSel = {}; funcEditando = null; ['fo-ini','fo-fim','fo-data','mp-mes','rdo-mes'].forEach(x=>$(x).value='');
      rdoData = ''; rdoEd = null; rdoSujo = false;
      renderListas(); limparForm(false); abrirTab('painel'); window.scrollTo(0,0); preencherDadosObra(); limparFunc();
    }
    obraAnterior = id; viewAnterior = 'obra';
    document.title = `${obraAtual().nome} — KMJ - Obras`;
    renderObra();
  } else {
    mostrarView('home'); obraAnterior = null;
    if (viewAnterior!=='home') window.scrollTo(0,0);
    viewAnterior = 'home'; document.title = 'KMJ - Obras';
    renderHome();
  }
  statusSync();
  if (!soAtualizar) sincronizar();       // ao abrir uma tela, busca o que outros usuários lançaram
}

/* =====================================================================
   LOGIN
   ===================================================================== */
function mostrarLogin(etapa, aviso){
  mostrarView('login'); viewAnterior = 'login';
  $('boxServidor').hidden = etapa!=='servidor'; $('boxLogin').hidden = etapa!=='login'; $('boxTroca').hidden = etapa!=='troca';
  if (etapa==='servidor'){ $('s-url').value = CONF.api||''; $('s-erro').textContent=''; }
  if (etapa==='login'){ $('lg-erro').textContent=''; $('lg-pass').value=''; $('lg-aviso').textContent = aviso||''; if (SESSAO && SESSAO.usuario) $('lg-user').value = SESSAO.usuario.login; }
  if (etapa==='troca'){ ['tr-atual','tr-nova','tr-conf'].forEach(i=>$(i).value=''); $('tr-erro').textContent=''; }
}
async function conectarServidor(){
  const url = $('s-url').value.trim();
  if (!/^https:\/\/script\.google(usercontent)?\.com\/.+/.test(url) && !/^http:\/\/localhost(:\d+)?\//.test(url)){
    $('s-erro').textContent = 'Endereço inválido. Deve começar com https://script.google.com/'; return; }
  $('s-ok').disabled = true; $('s-erro').textContent = 'Testando conexão…';
  const antigo = CONF.api; CONF.api = url;
  try {
    const r = await api('ping', {}, true);
    if (!r.instalado){ $('s-erro').textContent = 'Servidor encontrado, mas ainda não instalado (rode instalar() no Apps Script).'; CONF.api = antigo; return; }
    await kv.set('conf', CONF); mostrarLogin('login');
  } catch(e){ CONF.api = antigo; $('s-erro').textContent = e.message; }
  finally { $('s-ok').disabled = false; }
}
async function entrar(){
  const login = $('lg-user').value.trim(), senha = $('lg-pass').value;
  if (!login || !senha){ $('lg-erro').textContent = 'Informe usuário e senha.'; return; }
  $('lg-ok').disabled = true; $('lg-erro').textContent = 'Entrando…';
  try {
    const r = await api('login', {login, senha}, true);
    if (FILA.length && FILA[0].usuario !== r.usuario.id){
      if (!confirm(`Existem ${FILA.length} operação(ões) não enviadas de outro usuário neste aparelho. Entrar descarta essas operações. Continuar?`)){ $('lg-erro').textContent=''; return; }
      FILA = []; await kv.set('fila', FILA); BASE = null; await kv.del('cache');
    }
    if (SESSAO && SESSAO.usuario && SESSAO.usuario.id !== r.usuario.id){ BASE = null; await kv.del('cache'); }
    SESSAO = {token:r.token, usuario:r.usuario}; await kv.set('sessao', SESSAO);
    $('lg-pass').value = ''; $('lg-erro').textContent = '';
    if (r.usuario.trocarSenha){ mostrarLogin('troca'); return; }
    await iniciarSessao();
  } catch(e){ $('lg-erro').textContent = e instanceof ErroRede ? 'Sem conexão. O primeiro acesso precisa de internet.' : e.message; }
  finally { $('lg-ok').disabled = false; }
}
function validarSenhaNova(nova, conf){
  if (nova.length < 8) return 'A nova senha deve ter pelo menos 8 caracteres.';
  if (!/[A-Za-z]/.test(nova) || !/\d/.test(nova)) return 'Use letras e números na nova senha.';
  if (nova !== conf) return 'A confirmação não confere.';
  return '';
}
async function trocarSenha(atual, nova, conf, elErro){
  const msg = validarSenhaNova(nova, conf); if (msg){ elErro.textContent = msg; return false; }
  elErro.textContent = 'Salvando…';
  try {
    const r = await api('trocarSenha', {atual, nova});
    SESSAO = {token:r.token, usuario:r.usuario}; await kv.set('sessao', SESSAO);
    elErro.textContent = ''; toast('Senha alterada. Outras sessões foram encerradas.'); return true;
  } catch(e){ elErro.textContent = e instanceof ErroRede ? 'Sem conexão. Trocar a senha requer internet.' : e.message; return false; }
}
async function sair(){
  if (FILA.length && !confirm(`Atenção: ${FILA.length} operação(ões) ainda não foram enviadas ao Drive e serão PERDIDAS se você sair agora.\n\nConecte-se à internet e aguarde "✓ Sincronizado" antes de sair.\n\nSair mesmo assim?`)) return;
  FILA = []; BASE = null; S = null; SESSAO = null;
  await kv.set('fila', []); await kv.del('cache'); await kv.del('sessao');
  history.replaceState(null,'','#/'); mostrarLogin('login');
}
async function iniciarSessao(){
  REJ = (await kv.get('rejeitados')) || [];
  BASE = (await kv.get('cache')) || null;
  reconstruir();
  history.replaceState(null,'', location.hash || '#/');
  viewAnterior = null;
  if (BASE) rotear(); else { mostrarView('home'); $('obrasGrid').innerHTML = '<div class="vazio">Carregando dados do servidor…</div>'; }
  await sincronizar(true);
  if (!BASE && !navigator.onLine) $('obrasGrid').innerHTML = '<div class="vazio">Sem internet. Conecte-se uma vez para baixar os dados.</div>';
}

/* =====================================================================
   INÍCIO
   ===================================================================== */
function renderHome(){
  $('homeUser').textContent = `${S.usuario.nome} · ${PERFIL_NOME[perfil()]}`;
  $('contaInfo').textContent = `Usuário: ${S.usuario.login} · Perfil: ${PERFIL_NOME[perfil()]}`;
  $('cardCadastro').hidden = ehProp();
  $('cardAdmin').hidden = !ehAdmin();
  const obras = S.obras.slice().sort((a,b)=>a.nome.localeCompare(b.nome,'pt-BR'));
  $('obrasGrid').className = obras.length ? 'obras-grid' : '';
  $('obrasGrid').innerHTML = obras.length ? obras.map(o=>{
    const L = S.lanc.filter(l=>l.obraId===o.id && !l.cancelado), t = totais(comDiarias(L, o.id)), ult = L.reduce((m,l)=>l.data>m?l.data:m,'');
    const pend = L.filter(ehPendente), eq = equipeTotais(o.id), an = analise(o, t, eq), crit = an.alertas.filter(x=>x.nivel==='crit');
    const sub = [o.cidade, o.prop && 'Prop.: '+o.prop, o.ini && 'Início: '+fmtData(o.ini)].filter(Boolean).map(esc).join(' · ');
    return `<div class="obra-card">
      <div><h3>${esc(o.nome)} ${o._pend?'<span class="tag">⏳ não enviada</span>':''}</h3><div class="muted">${sub || 'Sem dados complementares'}</div></div>
      <div class="oc-nums">
        <div><span>Pago pelo cliente</span><b>${fmtBRL(t.cliente)}</b></div>
        <div><span>Custo total</span><b>${fmtBRL(t.custoTotal)}</b></div>
        <div class="oc-res oc-contrato"><span>Valor do contrato</span><b>${an.contrato>0 ? fmtBRL(an.contrato) : '—'}</b>${an.contrato>0?`<small>${pct(an.pctRecebido)} recebido</small>`:''}</div>
        <div><span>Lançamentos · último</span><b>${L.length} · ${ult ? fmtData(ult).slice(0,5) : '—'}</b></div>
      </div>
      ${crit.length ? `<div class="alerta alerta-crit">⚠ ${esc(crit[0].texto)}</div>` : ''}
      ${pend.length ? `<div class="aviso">⏰ ${pend.length} pagamento(s) pendente(s): ${fmtBRL(t.pend)}${t.proxVenc?` · próximo ${fmtData(t.proxVenc).slice(0,5)}`:''}</div>` : ''}
      ${eq.aPagar ? `<div class="aviso info">👷 Diárias da equipe a pagar: ${fmtBRL(eq.aPagar)} (${fmtNum(eq.diasAPagar)} dia(s)) — já em Valor a pagar</div>` : ''}
      <div class="row"><button class="btn pri" data-open="${o.id}" type="button">Abrir obra →</button>
        <a class="btn" href="#/obra/${o.id}" target="_blank" rel="noopener" title="Abrir em outra aba">↗ Nova aba</a></div></div>`;
  }).join('') : `<div class="vazio"><b>Nenhuma obra disponível.</b><br>${ehProp() ? 'Peça ao administrador para liberar o acesso à sua obra.' : 'Cadastre a primeira obra abaixo.'}</div>`;
  $('boxRejeitados').hidden = !REJ.length;
  if (REJ.length) $('boxRejeitados').innerHTML = `<h2>⚠ ${REJ.length} operação(ões) recusada(s) pelo servidor</h2>
    <p class="muted">Estas operações não foram gravadas no Drive. Confira e lance novamente se necessário.</p>
    <div class="tbl-wrap"><table><tbody>${REJ.map(r=>`<tr><td>${fmtDataHora(r.quando)}</td><td class="wrap">${esc(r.resumo)}</td><td class="wrap venc-atraso">${esc(r.erro)}</td></tr>`).join('')}</tbody></table></div>
    <div class="row" style="margin-top:10px"><button class="btn" id="btnLimparRej" type="button">Limpar aviso</button></div>`;
}
function preencherListas(){
  $('c-formas').value=S.cfg.formas.join('\n'); $('c-un').value=S.cfg.unidades.join('\n'); $('c-sub').value=S.cfg.subcats.join('\n'); $('c-etapas').value=S.cfg.etapas.join('\n');
}
async function cadastrarObra(abrir){
  const nome = $('n-nome').value.trim();
  if (!nome){ $('n-erro').textContent='Informe o nome da obra.'; $('n-nome').focus(); return; }
  if (S.obras.some(o=>o.nome.toLowerCase()===nome.toLowerCase()) && !confirm(`Já existe uma obra chamada "${nome}". Cadastrar mesmo assim?`)) return;
  const id = uid();
  await enfileirar('obra.salvar', {id, nome, cidade:$('n-cidade').value.trim(), prop:$('n-prop').value.trim(), eng:$('n-eng').value.trim(), ini:$('n-ini').value});
  ['n-nome','n-cidade','n-prop','n-eng','n-ini'].forEach(i=>$(i).value=''); $('n-erro').textContent='';
  toast(`Obra "${nome}" cadastrada`);
  sincronizar();
  if (abrir) irObra(id); else renderHome();
}

/* =====================================================================
   OBRA
   ===================================================================== */
function renderObra(){
  const o = obraAtual(); if (!o) return;
  $('obraTitulo').textContent = o.nome;
  $('obraSub').textContent = [o.cidade, o.prop && 'Prop.: '+o.prop, `${S.usuario.nome} (${PERFIL_NOME[perfil()]})`].filter(Boolean).join(' · ');
  renderListas(); renderMini(); renderResumo(); renderLista(); renderDadosObra(); renderEquipe(); renderPainel();
  if ($('tab-rdo').classList.contains('on')) renderRdo();
}
function renderListas(){
  const catAtual = $('f-cat').value || (ehProp() ? 'cliente' : 'dia');
  $('f-cat').innerHTML = catsPermitidas().map(k=>`<option value="${k}">${CATS[k].nome}</option>`).join('');
  $('f-cat').value = catsPermitidas().includes(catAtual) ? catAtual : catsPermitidas()[0];
  const unAtual = $('f-un').value;
  $('f-un').innerHTML = S.cfg.unidades.map(u=>`<option value="${esc(u)}">${esc(u)}${UN_DESC[u]?' — '+esc(UN_DESC[u]):''}</option>`).join('') + '<option value="__outra">Outra (digitar)…</option>';
  if (unAtual) $('f-un').value = unAtual;
  fillSelect($('f-forma'), S.cfg.formas); fillSelect($('f-subcat'), S.cfg.subcats, 'Selecione...');
  fillSelect($('pg-sub'), S.cfg.subcats, 'Selecione...'); fillSelect($('pg-forma'), S.cfg.formas.filter(f=>f!==FORMA_PEND));
  fillSelect($('l-sub'), S.cfg.subcats, 'Todas'); fillSelect($('l-forma'), S.cfg.formas, 'Todas');
  $('pg-cat').innerHTML = (ehProp() ? ['mo','material'] : ['mo','material','dia']).map(k=>`<option value="${k}">${CATS[k].nome}</option>`).join('');
  $('dl-etapa').innerHTML = S.cfg.etapas.map(u=>`<option value="${esc(u)}">`).join('');
  $('dl-forn').innerHTML = [...new Set(lancObra().map(l=>l.fornecedor).filter(Boolean))].sort().map(u=>`<option value="${esc(u)}">`).join('');
  $('dl-desc').innerHTML = [...new Set(ativos().slice().sort(porData).reverse().map(l=>l.descricao))].slice(0,300).map(u=>`<option value="${esc(u)}">`).join('');
  fillSelect($('l-etapa'), [...new Set([...S.cfg.etapas, ...lancObra().map(l=>l.etapa).filter(Boolean)])], 'Todas');
  $('f-catPick').innerHTML = catsPermitidas().map(k=>`<button type="button" class="pick" data-pick="${k}" style="--c:${CATS[k].cor}" aria-pressed="false">${esc(CATS[k].nome)}</button>`).join('');
  updateFormVisibility();
}

/* ---------- formulário ---------- */
const PLACEHOLDER = {cliente:'Ex.: Sinal do contrato, Medição 02, Parcela 3/6', enviado:'Ex.: Pix para custos da semana', mo:'Ex.: Quinzena pedreiros, Diária servente',
  material:'Ex.: Cimento CP II 50 kg, Milheiro de tijolo', dia:'Ex.: Abastecimento, Almoço da equipe, Uber', salario:'Ex.: Salário de outubro', apagar:'Ex.: Aluguel de escavadeira, Medição do empreiteiro'};
function updateFormVisibility(){
  const cat = $('f-cat').value, recebimento = cat==='enviado' || cat==='cliente';
  document.querySelectorAll('#tab-lancar [data-show]').forEach(el=>{ el.hidden = !el.dataset.show.split(',').includes(cat); });
  document.querySelectorAll('#f-catPick .pick').forEach(b=>{ const on = b.dataset.pick===cat; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  if (TIPOS[cat]){
    const atual = $('f-tipo').value;
    if ($('f-tipo').dataset.cat !== cat){ $('f-tipo').innerHTML = TIPOS[cat].map(x=>`<option>${esc(x)}</option>`).join(''); $('f-tipo').dataset.cat = cat; }
    if (TIPOS[cat].includes(atual)) $('f-tipo').value = atual;
    $('lbl-tipo').textContent = cat==='cliente' ? 'Tipo do recebimento' : 'Tipo do envio';
  }
  $('f-desc').placeholder = PLACEHOLDER[cat] || '';
  const optPend = [...$('f-forma').options].find(o=>o.value===FORMA_PEND);
  if (optPend){ optPend.disabled = optPend.hidden = recebimento; if (recebimento && $('f-forma').value===FORMA_PEND) $('f-forma').value = S.cfg.formas[0]; }
  const aPrazo = $('f-forma').value===FORMA_PEND && cat!=='apagar';
  $('f-venc').closest('.fld').hidden = !(cat==='apagar' || aPrazo);
  document.querySelector('label[for=f-venc]').textContent = aPrazo ? (cat==='mo' ? 'Data prevista de pagamento (fica em Valor a pagar até ser pago)' : 'Data prevista de pagamento') : 'Vencimento';
  $('lbl-forn').textContent = cat==='enviado' ? 'Origem do recurso (quem enviou)' : cat==='cliente' ? 'Pagador (cliente)' : cat==='mo' ? 'Beneficiário' : cat==='salario' ? 'Origem' : 'Fornecedor / Beneficiário';
  $('lbl-doc').textContent = cat==='cliente' ? 'Nº NF / Recibo / Medição' : 'Nº NF / Recibo / Documento';
  $('f-un-outra').hidden = $('f-un').value !== '__outra';
}
const getUnidade = () => $('f-un').value==='__outra' ? $('f-un-outra').value.trim() : $('f-un').value;
function setUnidade(u){
  if (S.cfg.unidades.includes(u)){ $('f-un').value=u; $('f-un-outra').value=''; } else { $('f-un').value='__outra'; $('f-un-outra').value=u||''; }
  updateFormVisibility();
}
function calcTotal(){ const q = parseNum($('f-qtd').value), v = parseNum($('f-vu').value); $('f-total').value = (isFinite(q) && isFinite(v)) ? fmtBRL(round2(q*round2(v))) : ''; }
function limparComp(){ compArquivo = null; $('f-comp').value=''; $('f-compPrev').hidden = true; }
function limparForm(manter){
  const keep = manter ? {data:$('f-data').value, forma:$('f-forma').value, cat:$('f-cat').value, sub:$('f-subcat').value, un:getUnidade(), etapa:$('f-etapa').value, mes:$('f-mes').value} : null;
  ['f-desc','f-vu','f-total','f-forn','f-doc','f-obs','f-venc','f-etapa','f-mes'].forEach(id=>$(id).value='');
  $('f-qtd').value = '1'; $('f-tipo').selectedIndex = 0; limparComp();
  [...$('f-cat').options].filter(o=>o.dataset.antigo).forEach(o=>o.remove());
  $('f-data').value = hojeIso(); $('f-cat').value = ehProp() ? 'cliente' : 'dia'; $('f-subcat').value = ''; $('f-forma').value = S.cfg.formas[0]||'';
  setUnidade('vb');
  if (keep){ $('f-data').value=keep.data; $('f-forma').value=keep.forma; $('f-cat').value=keep.cat; $('f-subcat').value=keep.sub; setUnidade(keep.un); $('f-etapa').value=keep.etapa; $('f-mes').value=keep.mes; }
  $('f-mes').value = $('f-mes').value || mesRefDe($('f-data').value);
  editingId = null; $('formTitulo').textContent='Novo lançamento'; $('btnCancelar').hidden=true; $('btnSalvar').textContent='Salvar';
  $('f-erro').textContent = ''; $('f-dica').hidden = true; updateFormVisibility();
}
function preencherForm(l, editar){
  $('f-desc').value=l.descricao; $('f-data').value=l.data;
  [...$('f-cat').options].filter(o=>o.dataset.antigo).forEach(o=>o.remove());
  if (editar && l.categoria==='enviado'){ const o = new Option(CATS.enviado.nome, 'enviado'); o.dataset.antigo = '1'; $('f-cat').add(o); }   // edição de registro antigo
  $('f-cat').value = (catsPermitidas().includes(l.categoria) || $('f-cat').querySelector(`option[value="${l.categoria}"]`)) ? l.categoria : catsPermitidas()[0]; $('f-forma').value=l.forma;
  updateFormVisibility(); $('f-subcat').value=l.subcat||''; if (TIPOS[l.categoria]) $('f-tipo').value = l.tipo || TIPOS[l.categoria][0]; $('f-venc').value=l.venc||'';
  $('f-qtd').value=String(l.qtd).replace('.',','); $('f-vu').value=String(l.vu).replace('.',',');
  $('f-forn').value=l.fornecedor||''; $('f-doc').value=l.doc||''; $('f-etapa').value=l.etapa||''; $('f-mes').value=l.mesRef||''; $('f-obs').value=l.obs||'';
  setUnidade(l.unidade); calcTotal(); limparComp();
}
function coletarForm(){
  const cat = $('f-cat').value, q = parseNum($('f-qtd').value), v = parseNum($('f-vu').value), un = getUnidade();
  const erros = [];
  if (!$('f-desc').value.trim()) erros.push('descrição');
  if (!$('f-data').value) erros.push('data');
  if (!$('f-forma').value) erros.push('forma de pagamento');
  if (!un) erros.push('unidade');
  if (!(q>0)) erros.push('quantitativo (maior que zero)');
  if (!(v>0)) erros.push('valor unitário (maior que zero)');
  if (cat==='dia' && !$('f-subcat').value) erros.push('subcategoria');
  const pendente = cat==='apagar' || $('f-forma').value===FORMA_PEND;
  if (pendente && !$('f-venc').value) erros.push(cat==='apagar' ? 'vencimento' : 'data prevista de pagamento');
  if (erros.length){ $('f-erro').textContent = 'Preencha: ' + erros.join(', ') + '.'; return null; }
  $('f-erro').textContent = '';
  const data = $('f-data').value;
  return { obraId:obraAtualId(), descricao:$('f-desc').value.trim(), data, forma:$('f-forma').value, categoria:cat, unidade:un, qtd:q, vu:round2(v),
    subcat: cat==='dia' ? $('f-subcat').value : '', tipo: TIPOS[cat] ? $('f-tipo').value : '', venc: pendente ? $('f-venc').value : '',
    fornecedor:$('f-forn').value.trim(), doc:$('f-doc').value.trim(), etapa:$('f-etapa').value.trim(), mesRef:$('f-mes').value || mesRefDe(data), obs:$('f-obs').value.trim() };
}
function possivelDuplicado(o, id){
  const n = s => (s||'').trim().toLowerCase(), tot = round2(o.qtd*o.vu);
  return ativos().find(l => l.id!==id && l.data===o.data && l.categoria===o.categoria && round2(l.total)===tot &&
    (n(l.descricao)===n(o.descricao) || (o.fornecedor && n(l.fornecedor)===n(o.fornecedor))));
}
async function salvar(continuar){
  const o = coletarForm(); if (!o) return;
  if (o.categoria==='cliente' && BASE && (BASE.api||1) < 3){ $('f-erro').textContent = 'O servidor ainda não aceita "Valor pago pelo cliente". O administrador precisa concluir a Parte 1 da atualização (Google).'; return; }
  if (o.forma===FORMA_PEND && BASE && (BASE.api||1) < 2){ $('f-erro').textContent = 'O servidor ainda não aceita a forma "A pagar". O administrador precisa concluir a Parte 1 da atualização (Google).'; return; }
  const id = editingId || uid();
  const dup = possivelDuplicado(o, id);
  if (dup && !confirm(`Possível duplicidade:\n\n${fmtData(dup.data)} — ${dup.descricao} — ${fmtBRL(dup.total)} (${CATS[dup.categoria].nome})\n\nSalvar mesmo assim?`)) return;
  const comp = compArquivo;
  await enfileirar('lanc.salvar', {...o, id});
  if (comp) await enfileirar('comprovante.enviar', {lancId:id, mime:comp.mime, base64:comp.base64, nome:comp.nome});
  toast((editingId ? 'Lançamento atualizado' : 'Lançamento salvo — ' + fmtBRL(o.qtd*o.vu)) + (navigator.onLine ? '' : ' (será enviado quando houver internet)'));
  limparForm(continuar); renderObra();
  if (continuar) $('f-desc').focus();
  sincronizar();
}

/* ---------- preenchimento pelo histórico e comparação de preço ---------- */
function ultimoIgual(){
  const d = $('f-desc').value.trim().toLowerCase(), cat = $('f-cat').value;
  if (!d) return null;
  return ativos().filter(l=>l.id!==editingId && l.categoria===cat && l.descricao.trim().toLowerCase()===d).sort(porData).pop() || null;
}
function sugerirPorDescricao(){
  const ant = ultimoIgual();
  if (ant && !editingId){
    if (!$('f-vu').value) $('f-vu').value = String(ant.vu).replace('.',',');
    setUnidade(ant.unidade);
    if (!$('f-forn').value) $('f-forn').value = ant.fornecedor||'';
    if (ant.categoria==='dia' && !$('f-subcat').value) $('f-subcat').value = ant.subcat||'';
    if (!$('f-etapa').value) $('f-etapa').value = ant.etapa||'';
    calcTotal();
  }
  dicaPreco();
}
function dicaPreco(){
  const ant = ultimoIgual(), el = $('f-dica');
  if (!ant || !['material','mo','dia','apagar'].includes(ant.categoria)){ el.hidden = true; return; }
  const vu = parseNum($('f-vu').value);
  let txt = `Última vez: ${fmtBRL(ant.vu)} por ${ant.unidade} em ${fmtData(ant.data)}${ant.fornecedor?` (${ant.fornecedor})`:''}.`, nivel = 'info';
  if (vu > 0 && ant.vu > 0){
    const v = (vu - ant.vu) / ant.vu;
    if (Math.abs(v) >= 0.05){ txt += ` O valor informado está ${pct(Math.abs(v))} ${v>0?'acima':'abaixo'}.`; if (v >= 0.10) nivel = 'aviso'; }
    else txt += ' Mesmo preço.';
  }
  el.className = `alerta alerta-${nivel}`; el.textContent = txt; el.hidden = false;
}

/* ---------- comprovante: reduz fotos para economizar dados ---------- */
function lerArquivo(file){ return new Promise((ok, falha)=>{ const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => falha(r.error); r.readAsDataURL(file); }); }
async function prepararComprovante(file){
  if (file.type === 'application/pdf'){
    if (file.size > 8*1024*1024) throw new Error('PDF maior que 8 MB.');
    const url = await lerArquivo(file);
    return {mime:'application/pdf', base64:url.split(',')[1], nome:file.name, tamanho:file.size};
  }
  if (!file.type.startsWith('image/')) throw new Error('Use uma foto ou um PDF.');
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, falha)=>{ const i = new Image(); i.onload = () => ok(i); i.onerror = () => falha(new Error('Não foi possível ler a imagem.')); i.src = url; });
    const max = 1600, esc = Math.min(1, max/Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth*esc); c.height = Math.round(img.naturalHeight*esc);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const dataUrl = c.toDataURL('image/jpeg', 0.72);
    const base64 = dataUrl.split(',')[1];
    return {mime:'image/jpeg', base64, nome:file.name.replace(/\.\w+$/,'')+'.jpg', tamanho:Math.round(base64.length*0.75), preview:dataUrl};
  } finally { URL.revokeObjectURL(url); }
}
async function aoEscolherComprovante(){
  const f = $('f-comp').files[0]; if (!f) return limparComp();
  try {
    compArquivo = await prepararComprovante(f);
    $('f-compPrev').hidden = false;
    $('f-compInfo').innerHTML = (compArquivo.preview ? `<img src="${compArquivo.preview}" alt="">` : '📄 ') + ` ${esc(compArquivo.nome)} · ${(compArquivo.tamanho/1024).toFixed(0)} KB`;
  } catch(e){ limparComp(); toast(e.message); }
}
async function verComprovante(id){
  const l = S.lanc.find(x=>x.id===id); if (!l) return;
  $('cp-visor').innerHTML = '<p class="muted">Carregando…</p>'; $('dlgComp').showModal();
  let mime, base64;
  try {
    const opPend = FILA.find(op=>op.tipo==='comprovante.enviar' && op.dados.lancId===id);
    if (opPend){ mime = opPend.dados.mime; base64 = opPend.dados.base64; }
    else { const r = await api('comprovante', {id}); mime = r.mime; base64 = r.base64; }
  } catch(e){ $('cp-visor').innerHTML = `<p class="erro">${esc(e instanceof ErroRede ? 'Sem conexão. O comprovante fica no Drive e aparece quando houver internet.' : e.message)}</p>`; return; }
  if (mime.startsWith('image/')) $('cp-visor').innerHTML = `<img src="data:${esc(mime)};base64,${base64}" alt="Comprovante">`;
  else {
    const bytes = Uint8Array.from(atob(base64), c=>c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], {type:'application/pdf'}));
    $('cp-visor').innerHTML = `<p>Comprovante em PDF.</p><a class="btn pri" href="${url}" download="comprovante-${esc(l.descricao.slice(0,30))}.pdf">Baixar PDF</a>`;
  }
}

/* ---------- mini resumo ---------- */
function kpiHTML(lbl, v, cor, sub, cls){
  return `<div class="kpi ${cls||''}" style="--c:${cor}"><div class="l">${esc(lbl)}</div><div class="v">${fmtBRL(v)}</div>${sub?`<div class="s">${esc(sub)}</div>`:''}</div>`;
}
function kpisFull(t){
  const pc = k => t.custoTotal ? ` · ${pct(t[k]/t.custoTotal)} do custo` : '';
  return CAT_CUSTO.map(k=>kpiHTML(CATS[k].nome, t[k], CATS[k].cor, `${k==='dia'&&t.diaPend?`${fmtBRL(t.diaPend)} ainda a pagar`:k==='mo'?'já paga (inclui diárias pagas)':'custo lançado'}${pc(k)}`)).join('') +
    `<div class="kpi" style="--c:${CATS.apagar.cor}"><div class="l">Valor a pagar</div><div class="v">${fmtBRL(t.prevAPagar)}</div>
      <div class="s">Já pago <b>${fmtBRL(t.pagoAPagar)}</b> · pendente <b>${fmtBRL(t.pend)}</b>${t.diarias?` (diárias da equipe ${fmtBRL(t.diarias)})`:''}${t.proxVenc?` · próximo ${fmtData(t.proxVenc)}`:''}</div>
      ${t.prevAPagar>0?`<div class="barra-mini" title="Já pago ${pct(t.pagoAPagar/t.prevAPagar)}"><i style="width:${Math.min(100,t.pagoAPagar/t.prevAPagar*100)}%"></i></div>`:''}</div>` +
    (S.func.some(f=>f.obraId===obraAtualId()) ? (eq=>kpiHTML('Diárias da equipe a pagar', eq.aPagar, CATS.apagar.cor, eq.aPagar ? `${fmtNum(eq.diasAPagar)} dia(s) sem pagamento · já somadas em Valor a pagar` : 'nenhuma diária pendente'))(equipeTotais(obraAtualId())) : '');
}
/** v1.6: o destaque principal é o valor do contrato (substitui o lucro esperado). */
function tileContrato(t, an, extra){
  if (!(an && an.contrato > 0)) return `<div class="kpi contrato ${extra||''}"><div class="l">Valor do contrato</div><div class="v">—</div>
    <div class="s">${ehProp() ? 'Ainda não cadastrado.' : 'Cadastre em <b>Mais → Dados da obra</b>.'}</div></div>`;
  return `<div class="kpi contrato ${extra||''}"><div class="l">Valor do contrato</div><div class="v">${fmtBRL(an.contrato)}</div>
    <div class="s">Recebido <b>${fmtBRL(t.cliente)}</b> (${pct(an.pctRecebido)}) · falta <b>${fmtBRL(Math.max(0,an.aReceber))}</b></div>${barra(an.pctRecebido,'ok')}</div>`;
}
function renderMini(){
  const L = ativos(), t = totais(comDiarias(L, obraAtualId())), pend = lancObra().filter(l=>l._pend).length, an = analise(obraAtual(), t, equipeTotais(obraAtualId()));
  const al = an.alertas.find(x=>x.nivel==='crit') || an.alertas.find(x=>x.nivel==='aviso');
  $('miniKpis').innerHTML = tileContrato(t, an, 'span2') +
    kpiHTML('Pago pelo cliente', t.cliente, CATS.cliente.cor, `${t.qCliente} recebimento(s)`) +
    kpiHTML('Custo total da obra', t.custoTotal, '#1D3461', `${L.length} lançamento(s)${pend?` · ${pend} a enviar`:''}`) +
    kpiHTML('Valor a pagar pendente', t.pend, CATS.apagar.cor, t.qPend ? `${t.qPend} item(ns)${t.proxVenc?` · próximo ${fmtData(t.proxVenc)}`:''}` : 'nada pendente', 'span2') +
    (al ? `<button class="alerta alerta-${al.nivel} span2" type="button" data-irtab="resumo">${al.nivel==='crit'?'⚠':'!'} ${esc(al.texto)} <u>Ver resumo</u></button>` : '');
  const ult = lancObra().slice().sort((a,b)=>String(b.criadoEm||'').localeCompare(String(a.criadoEm||''))).slice(0,6);
  $('ultimos').innerHTML = ult.length ? ult.map(l=>`<tr class="${l.cancelado?'cancel':''}"><td title="${fmtData(l.data)}">${fmtData(l.data).slice(0,5)}</td><td>${badge(l.categoria)}</td><td>${esc(l.descricao)} ${l._pend?'<span class="tag">⏳</span>':''}</td><td class="n">${fmtBRL(l.total)}</td>
    <td>${podeEditar(l)?`<button class="btn sm" data-act="edit" data-id="${l.id}" type="button" title="Editar" aria-label="Editar">✎</button>`:''}</td></tr>`).join('')
    : `<tr><td class="muted">Nenhum lançamento nesta obra ainda.</td></tr>`;
}

/* ---------- resumo ---------- */
function barra(frac, nivel){ const w = Math.max(0, Math.min(1, frac||0))*100; return `<div class="barra-h ${nivel?'b-'+nivel:''}"><i style="width:${w}%"></i></div>`; }
const nivelPct = x => x==null ? '' : x > 1 ? 'crit' : x >= 0.9 ? 'aviso' : 'ok';
function renderResumo(){
  if (!obraAtualId()) return;
  const ini=$('r-ini').value, fim=$('r-fim').value, filtrado = !!(ini||fim);
  const obra = obraAtual(), todos = ativos();
  const L = comDiarias(todos.filter(l => (!ini || l.data>=ini) && (!fim || l.data<=fim)), obra.id, ini, fim), t = totais(L);
  const tObra = filtrado ? totais(comDiarias(todos, obra.id)) : t, an = analise(obra, tObra, equipeTotais(obra.id));
  $('r-nota').textContent = filtrado ? 'Valores do período escolhido. Contrato, orçamento, prazo e alertas consideram a obra inteira.' : '';
  // alertas
  $('alertas').innerHTML = an.alertas.map(x=>`<div class="alerta alerta-${x.nivel}" role="${x.nivel==='crit'?'alert':'status'}">${{crit:'⚠',aviso:'!',info:'i',ok:'✓'}[x.nivel]} ${esc(x.texto)}</div>`).join('');
  // painel de resultado
  $('painelRes').innerHTML =
    kpiHTML('Valor pago pelo cliente', t.cliente, CATS.cliente.cor, an.contrato>0 && !filtrado ? `${pct(an.pctRecebido)} do contrato de ${fmtBRL(an.contrato)}` : `${t.qCliente} recebimento(s)`) +
    kpiHTML('Custo total da obra', t.custoTotal, '#1D3461', `${fmtBRL(t.custoLancado)} pagos/lançados + ${fmtBRL(t.apagar)} a pagar`) +
    tileContrato(tObra, an) +
    kpiHTML('Valor a pagar pendente', t.pend, CATS.apagar.cor, t.diarias ? `inclui ${fmtBRL(t.diarias)} de diárias da equipe` : (t.qPend ? `${t.qPend} item(ns)` : 'nada pendente'));
  // demonstrativo
  const linhaD = (sinal, rot, v, cls, extra) => `<tr class="${cls||''}"><td class="sinal">${sinal}</td><td>${rot}</td><td class="n">${fmtBRL(v)}</td><td class="n muted">${extra??''}</td></tr>`;
  const pc = v => t.custoTotal ? pct(v/t.custoTotal) : '';
  $('dre').innerHTML =
    CAT_CUSTO.map(k=>linhaD('+', k==='mo' ? 'Mão de Obra (paga)' : CATS[k].nome, t[k], '', pc(t[k]))).join('') +
    linhaD('+', `Valor a pagar${t.diarias?` <small class="muted">(inclui ${fmtBRL(t.diarias)} de diárias não pagas)</small>`:''}`, t.apagar, '', pc(t.apagar)) +
    `<tr class="dre-final dre-total"><td class="sinal">=</td><td><b>Custo total da obra</b></td><td class="n"><b>${fmtBRL(t.custoTotal)}</b></td><td class="n">${an.contrato>0 && !filtrado ? pct(t.custoTotal/an.contrato)+' do contrato' : ''}</td></tr>` +
    `<tr class="dre-nota"><td></td><td colspan="3">Mão de obra ainda não paga (inclusive as diárias da equipe) fica em Valor a pagar e passa para Mão de Obra quando é paga.</td></tr>`;
  // contrato, orçamento e prazo
  let h = '';
  if (an.contrato > 0){
    h += `<div class="bloco"><h3>Contrato</h3>
      <div class="lin"><span>Valor do contrato</span><b>${fmtBRL(an.contrato)}</b></div>
      <div class="lin"><span>Pago pelo cliente</span><b>${fmtBRL(tObra.cliente)} <small>(${pct(an.pctRecebido)})</small></b></div>${barra(an.pctRecebido,'ok')}
      <div class="lin"><span>Falta receber</span><b>${fmtBRL(an.aReceber)}</b></div>
      <div class="lin"><span>Custo total da obra</span><b>${fmtBRL(tObra.custoTotal)} <small>(${pct(tObra.custoTotal/an.contrato)} do contrato)</small></b></div>${barra(tObra.custoTotal/an.contrato, nivelPct(tObra.custoTotal/an.contrato))}</div>`;
  }
  if (an.temOrc){
    h += `<div class="bloco"><h3>Orçamento × realizado</h3>` + an.porCat.map(c=>`
      <div class="lin"><span>${CATS[c.k].nome}</span><b>${fmtBRL(c.real)} <small>de ${fmtBRL(c.prev)} · ${pct(c.pct)}</small></b></div>${barra(c.pct, nivelPct(c.pct))}`).join('') +
      `<div class="lin tot"><span>Custo total × orçamento</span><b>${fmtBRL(tObra.custoTotal)} <small>de ${fmtBRL(an.orcTotal)} · ${pct(an.pctOrc)}</small></b></div>${barra(an.pctOrc, nivelPct(an.pctOrc))}
      <div class="lin"><span>Saldo do orçamento</span><b class="${an.saldoOrc<0?'neg':''}">${fmtBRL(an.saldoOrc)}</b></div></div>`;
  }
  if (an.pctPrazo!=null){
    h += `<div class="bloco"><h3>Prazo</h3>
      <div class="lin"><span>${fmtData(obra.ini)} → ${fmtData(obra.fim)}</span><b>${an.diasRestantes>=0?`faltam ${an.diasRestantes} dia(s)`:`encerrado há ${-an.diasRestantes} dia(s)`}</b></div>
      <div class="lin"><span>Prazo decorrido</span><b>${pct(an.pctPrazo)}</b></div>${barra(an.pctPrazo)}
      ${an.temOrc?`<div class="lin"><span>Orçamento consumido</span><b>${pct(an.pctOrc)}</b></div>${barra(an.pctOrc, an.pctOrc-an.pctPrazo>0.15?'aviso':'ok')}`:''}</div>`;
  }
  if (an.area > 0){
    h += `<div class="bloco"><h3>Por m² <small>(${fmtNum(an.area)} m²)</small></h3>
      <div class="lin"><span>Custo total por m²</span><b>${fmtBRL(an.custoM2)}</b></div>
      ${an.orcM2?`<div class="lin"><span>Orçamento por m²</span><b>${fmtBRL(an.orcM2)}</b></div>`:''}
      ${an.contratoM2?`<div class="lin"><span>Contrato por m²</span><b>${fmtBRL(an.contratoM2)}</b></div>`:''}</div>`;
  }
  $('contratoBox').innerHTML = h || `<div class="vazio-mini"><p>Cadastre o <b>valor do contrato</b>, a <b>área</b>, o <b>término previsto</b> e o <b>orçamento</b> em Dados da obra para ver aqui: quanto falta receber, previsto × realizado, custo por m² e o andamento do prazo.</p>
    ${!ehProp()?'<button class="btn" type="button" data-irtab="obra">Preencher em Dados da obra</button>':''}</div>`;
  $('kpis').innerHTML = kpisFull(t);
  // vencimentos
  const hoje = hojeIso();
  const pend = todos.filter(ehPendente).sort((a,b)=>(a.venc||'').localeCompare(b.venc||''));
  $('vencs').innerHTML = pend.length ? pend.map(l=>`<tr><td class="${l.venc<hoje?'venc-atraso':''}">${fmtData(l.venc)}${l.venc<hoje?' (vencido)':''}</td><td class="wrap">${badge(l.categoria)} ${esc(l.descricao)}</td>
    <td>${esc(l.fornecedor)}</td><td class="n">${fmtBRL(l.total)}</td><td>${podePagar(l)?`<button class="btn sm pri" data-act="pagar" data-id="${l.id}" type="button">✓ Pago</button>`:''}</td></tr>`).join('')
    : `<tr><td colspan="5" class="muted">Nenhum pagamento pendente.</td></tr>`;
  rotular($('vencs'));
  if (typeof Chart === 'undefined' || !$('tab-resumo').classList.contains('on')) return;
  const css = getComputedStyle(document.documentElement), cv = n => css.getPropertyValue(n).trim();
  const cTxt = cv('--txt'), cBd = cv('--bd'), cCard = cv('--dlg');
  Chart.defaults.color = cTxt; Chart.defaults.borderColor = cBd;
  const eixoR$ = {ticks:{color:cTxt, callback:v=>'R$ '+(+v).toLocaleString('pt-BR',{notation:'compact'})}, grid:{color:cBd}};
  const graf = (id, vazioId, tem, cfg) => { $(vazioId).hidden = tem; $(id).parentElement.hidden = !tem; charts[id] && charts[id].destroy(); charts[id] = tem ? new Chart($(id), cfg) : null; };
  // composição do custo total
  const comp = CAT_TOTAL.filter(k=>t[k]>0), nomeComp = k => k==='mo' ? 'Mão de Obra (paga)' : CATS[k].nome;
  graf('chComp', 'compVazio', comp.length>0, {type:'doughnut',
    data:{labels:comp.map(nomeComp), datasets:[{data:comp.map(k=>t[k]), backgroundColor:comp.map(k=>CATS[k].cor), borderColor:cCard, borderWidth:2}]},
    options:{animation:false, maintainAspectRatio:false, plugins:{legend:{position:'bottom', labels:{color:cTxt}}, tooltip:{callbacks:{label:c=>`${c.label}: ${fmtBRL(c.raw)} (${pct(c.raw/t.custoTotal)})`}}}}});
  // evolução mensal acumulada: custo × valor pago pelo cliente
  const meses = [...new Set(L.map(l=>(l.categoria==='apagar' ? (l.venc||l.data) : l.data).slice(0,7)))].sort();
  let ac = 0, ar = 0;
  const custoAc = meses.map(m=>{ ac += L.filter(l=>CAT_TOTAL.includes(catEf(l)) && (l.categoria==='apagar'?(l.venc||l.data):l.data).slice(0,7)===m).reduce((s,l)=>s+l.total,0); return round2(ac); });
  const recAc = meses.map(m=>{ ar += L.filter(l=>l.categoria==='cliente' && l.data.slice(0,7)===m).reduce((s,l)=>s+l.total,0); return round2(ar); });
  graf('chMes', 'mesVazio', meses.length>0, {type:'line',
    data:{labels:meses.map(fmtMes), datasets:[
      {label:'Custo acumulado', data:custoAc, borderColor:cv('--acc'), backgroundColor:cv('--acc'), tension:.25, pointRadius:3},
      {label:'Pago pelo cliente (acumulado)', data:recAc, borderColor:CATS.cliente.cor, backgroundColor:CATS.cliente.cor, tension:.25, pointRadius:3}]},
    options:{animation:false, maintainAspectRatio:false, interaction:{mode:'index', intersect:false},
      plugins:{legend:{position:'bottom', labels:{color:cTxt}}, tooltip:{callbacks:{label:c=>`${c.dataset.label}: ${fmtBRL(c.raw)}`}}}, scales:{y:eixoR$, x:{ticks:{color:cTxt}, grid:{color:cBd}}}}});
  // custo por etapa
  const et = {}; L.filter(l=>CAT_TOTAL.includes(l.categoria)).forEach(l=>{ const e = l.etapa||'Sem etapa'; et[e] = (et[e]||0) + l.total; });
  const ek = Object.keys(et).sort((a,b)=>et[b]-et[a]);
  graf('chEtapa', 'etapaVazio', ek.length>0, {type:'bar',
    data:{labels:ek, datasets:[{data:ek.map(k=>round2(et[k])), backgroundColor:cv('--jeans'), borderRadius:6}]},
    options:{animation:false, indexAxis:'y', maintainAspectRatio:false, plugins:{legend:{display:false}, tooltip:{callbacks:{label:c=>`${fmtBRL(c.raw)} (${pct(c.raw/t.custoTotal)})`}}},
      scales:{x:eixoR$, y:{ticks:{color:cTxt}, grid:{color:cBd}}}}});
  // custos dia a dia por subcategoria
  const subs = {}; L.filter(l=>l.categoria==='dia').forEach(l=>{ const s=l.subcat||'Outros'; subs[s]=(subs[s]||0)+l.total; });
  const sk = Object.keys(subs).sort((a,b)=>subs[b]-subs[a]);
  graf('chSub', 'subVazio', sk.length>0, {type:'bar',
    data:{labels:sk, datasets:[{data:sk.map(k=>round2(subs[k])), backgroundColor:CATS.dia.cor, borderRadius:6}]},
    options:{animation:false, indexAxis:'y', maintainAspectRatio:false, plugins:{legend:{display:false}, tooltip:{callbacks:{label:c=>fmtBRL(c.raw)}}},
      scales:{x:eixoR$, y:{ticks:{color:cTxt}, grid:{color:cBd}}}}});
}

/* ---------- lista ---------- */
const COLS_LISTA = [
  {k:'data',h:'Data',f:l=>fmtData(l.data)}, {k:'categoria',h:'Categoria',f:l=>badge(l.categoria)},
  {k:'descricao',h:'Descrição',f:l=>`${esc(l.descricao)}${l._pend?' <span class="tag" title="Ainda não enviado ao Drive">⏳</span>':''}${l.cancelado?` <span class="tag" title="${esc(l.motivoCancel)}">cancelado</span>`:''}`},
  {k:'fornecedor',h:'Fornecedor',f:l=>esc(l.fornecedor)},
  {k:'subcat',h:'Subcat./Tipo',o:1,f:l=>esc(l.subcat||l.tipo||'')}, {k:'etapa',h:'Etapa',o:1,f:l=>esc(l.etapa||'')}, {k:'forma',h:'Forma',f:l=>esc(l.forma)},
  {k:'qtd',h:'Qtd.',n:1,f:l=>fmtNum(l.qtd)}, {k:'unidade',h:'Un.',f:l=>esc(l.unidade)},
  {k:'vu',h:'V. unit.',n:1,o:1,f:l=>fmtBRL(l.vu)}, {k:'total',h:'Total',n:1,f:l=>`<b>${fmtBRL(l.total)}</b>`},
  {k:'venc',h:'Venc./Status',f:l=>ehPendente(l)?`<span class="${l.venc<hojeIso()?'venc-atraso':''}">${fmtData(l.venc)}</span> · <span class="tag">Pendente</span>`:ehPrevistoAPagar(l)?`${esc(l.status)} <span class="tag ok" title="Lançado para pagar depois">a pagar · pago</span>`:esc(l.status)},
  {k:'criadoPor',h:'Lançado por',o:1,f:l=>esc(nomeUsuario(l.criadoPor))}
];
function acoesLinha(l){
  let h = '';
  if (l.comprovanteId || l._compPend) h += `<button class="btn sm" data-act="comp" data-id="${l.id}" type="button" title="Ver comprovante">📎</button> `;
  if (l.cancelado) return h;
  if (podePagar(l)) h += `<button class="btn sm pri" data-act="pagar" data-id="${l.id}" type="button">✓ Pago</button> `;
  if (podeEditar(l)) h += `<button class="btn sm" data-act="edit" data-id="${l.id}" type="button" title="Editar">✎</button> `;
  if (catsPermitidas().includes(l.categoria)) h += `<button class="btn sm" data-act="dup" data-id="${l.id}" type="button" title="Duplicar">⧉</button> `;
  if (podeEditar(l)) h += `<button class="btn sm danger" data-act="cancel" data-id="${l.id}" type="button" title="Cancelar lançamento">✕</button>`;
  return h;
}
function renderLista(){
  $('catChips').innerHTML = ['todas',...CAT_ORDER, ...(lancObra().some(l=>l.categoria==='enviado')?['enviado']:[])].map(k=>`<button class="chip ${listaCat===k?'on':''}" data-cat="${k}" type="button">${k==='todas'?'Todas':CATS[k].nome}</button>`).join('');
  $('l-agrWrap').hidden = listaCat!=='dia';
  $('l-agr').value = PREFS.agrupamento || 'semana';
  const agr = PREFS.agrupamento || 'semana';
  const ini=$('l-ini').value, fim=$('l-fim').value, sub=$('l-sub').value, forma=$('l-forma').value, q=$('l-txt').value.trim().toLowerCase(), canc=$('l-canc').checked;
  const sit=$('l-sit').value, etapa=$('l-etapa').value;
  const nf = [ini, fim, sub, forma, sit, etapa, canc].filter(Boolean).length + (listaCat==='dia' ? 0 : 0);
  $('l-nfiltros').innerHTML = nf ? `<span class="tag info">${nf} ativo(s)</span>` : '';
  if (nf && !$('l-filtros').open && !renderLista._abriu){ $('l-filtros').open = true; renderLista._abriu = true; }
  if (!nf) renderLista._abriu = false;
  const okSit = l => !sit || (sit==='pendente' ? l.status==='Pendente' : sit==='pago' ? l.status!=='Pendente' : ehPrevistoAPagar(l));
  let L = lancObra().filter(l => (canc || !l.cancelado) && (listaCat==='todas'||l.categoria===listaCat) && (!ini||l.data>=ini) && (!fim||l.data<=fim) &&
    (!sub||l.subcat===sub) && (!forma||l.forma===forma) && okSit(l) && (!etapa||l.etapa===etapa) && (!q || [l.descricao,l.fornecedor,l.doc,l.obs,l.etapa].join(' ').toLowerCase().includes(q)));
  L.sort((a,b)=>{ const x=a[sortK], y=b[sortK]; const r = (typeof x==='number'&&typeof y==='number') ? x-y : String(x||'').localeCompare(String(y||''),'pt-BR'); return r*sortD || porData(a,b); });
  $('listaHead').innerHTML = COLS_LISTA.map(c=>`<th class="${c.n?'n':''}" data-sort="${c.k}">${c.h}${sortK===c.k?(sortD>0?' ▲':' ▼'):''}</th>`).join('') + '<th>Ações</th>';
  const linha = l => `<tr class="${l.cancelado?'cancel':''}">${COLS_LISTA.map(c=>`<td class="${c.n?'n':''} ${c.o?'opc':''}">${c.f(l)}</td>`).join('')}<td>${acoesLinha(l)}</td></tr>`;
  const nc = COLS_LISTA.length + 1;
  const somaAt = arr => round2(arr.filter(l=>!l.cancelado).reduce((a,l)=>a+l.total,0));
  let html = '';
  if (!L.length) html = `<tr><td colspan="${nc}" class="muted">Nenhum lançamento encontrado.</td></tr>`;
  else if (listaCat==='dia' && agr!=='nenhum'){
    for (const g of agrupar(L, agr, perObra())){
      const st = somaAt(g.itens);
      html += `<tr class="grp"><td colspan="${nc}">${esc(g.nome)} — ${fmtBRL(st)} <span class="muted">(${g.itens.length} item(ns))</span></td></tr>` + g.itens.map(linha).join('') +
        `<tr class="sub"><td colspan="10" class="n">Subtotal do período</td><td class="n">${fmtBRL(st)}</td><td colspan="3"></td></tr>`;
    }
  } else html = L.map(linha).join('');
  $('listaBody').innerHTML = html;
  $('listaFoot').innerHTML = `<tr><td colspan="10" class="n">${L.filter(l=>!l.cancelado).length} lançamento(s) — Total filtrado</td><td class="n">${fmtBRL(somaAt(L))}</td><td colspan="3"></td></tr>`;
  rotular($('listaBody'));
}

/* ---------- histórico ---------- */
const ACAO_NOME = {'lanc.criar':'Lançou', 'lanc.alterar':'Alterou', 'lanc.cancelar':'Cancelou', 'lanc.pagar':'Registrou pagamento', 'comprovante.anexar':'Anexou comprovante',
  'obra.criar':'Cadastrou a obra', 'obra.alterar':'Alterou dados da obra', 'obra.arquivar':'Arquivou a obra', 'periodo.salvar':'Salvou período', 'periodo.excluir':'Excluiu período', 'relatorio.gerar':'Gerou relatório',
  'func.criar':'Cadastrou funcionário', 'func.alterar':'Alterou funcionário', 'presenca.salvar':'Fez a chamada', 'folha.gerar':'Lançou pagamento de diárias',
  'obra.excluir':'Excluiu a obra', 'obra.restaurar':'Restaurou a obra', 'obra.reativar':'Reativou a obra',
  'rdo.criar':'Criou diário de obra', 'rdo.alterar':'Alterou diário de obra', 'rdo.finalizar':'Finalizou diário de obra', 'rdo.reabrir':'Reabriu diário de obra',
  'rdo.ciente':'Marcou ciente no diário', 'rdo.foto':'Anexou foto ao diário', 'rdo.fotoRemover':'Removeu foto do diário'};
const CAMPO_NOME = {data:'data', descricao:'descrição', categoria:'categoria', forma:'forma', unidade:'unidade', qtd:'qtd.', vu:'valor unit.', total:'total', subcat:'subcategoria', tipo:'tipo', venc:'vencimento', fornecedor:'fornecedor', doc:'documento', etapa:'etapa', obs:'observações', nome:'nome', cidade:'cidade', prop:'proprietário', eng:'engenheiro', ini:'início'};
async function carregarHistorico(){
  const obraId = obraAtualId();
  $('histBody').innerHTML = '<tr><td colspan="5" class="muted">Carregando…</td></tr>';
  try {
    const r = await api('auditoria', {obraId});
    if (obraId !== obraAtualId()) return;
    $('histBody').innerHTML = r.registros.length ? r.registros.map(a=>{
      let antes={}, depois={}; try { antes = a.antes?JSON.parse(a.antes):{}; } catch(e){} try { depois = a.depois?JSON.parse(a.depois):{}; } catch(e){}
      const reg = depois.descricao || antes.descricao || depois.arquivo || depois.nome || antes.nome || (a.acao.startsWith('rdo.') && depois.data ? 'Diário de ' + fmtData(depois.data) : '') || '';
      let det = '';
      if (a.acao==='lanc.criar') det = `${CATS[depois.categoria]?CATS[depois.categoria].nome:''} · ${fmtBRL(depois.total)}`;
      else if (a.acao==='lanc.cancelar') det = `Motivo: ${depois.motivoCancel||''}`;
      else if (a.acao==='lanc.pagar') det = antes.categoria==='apagar' ? `→ ${CATS[depois.categoria]?CATS[depois.categoria].nome:''} em ${fmtData(depois.data)}` : `Pago via ${depois.forma} · ${fmtBRL(depois.total)}`;
      else if (a.acao==='lanc.alterar' || a.acao==='obra.alterar') det = Object.keys(CAMPO_NOME).filter(k=>k in depois && String(antes[k]??'')!==String(depois[k]??''))
        .map(k=>`${CAMPO_NOME[k]}: ${k==='total'||k==='vu'?fmtBRL(antes[k]):esc(antes[k]??'')} → ${k==='total'||k==='vu'?fmtBRL(depois[k]):esc(depois[k]??'')}`).join('; ');
      return `<tr><td>${fmtDataHora(a.quando)}</td><td>${esc(a.usuario)}</td><td>${esc(ACAO_NOME[a.acao]||a.acao)}</td><td class="wrap">${esc(reg)}</td><td class="wrap">${a.acao.endsWith('alterar')?det:esc(det)}</td></tr>`;
    }).join('') : '<tr><td colspan="5" class="muted">Sem registros ainda (lançamentos ainda não enviados não aparecem aqui).</td></tr>';
    rotular($('histBody'));
  } catch(e){ $('histBody').innerHTML = `<tr><td colspan="5" class="muted">${esc(e instanceof ErroRede ? 'Sem conexão. O histórico é consultado direto no servidor.' : e.message)}</td></tr>`; }
}

/* ---------- dados da obra ---------- */
const fmtValor = n => (+n) ? (+n).toLocaleString('pt-BR',{minimumFractionDigits:2, maximumFractionDigits:2}) : '';
const CAMPOS_OBRA = ['o-nome','o-cidade','o-prop','o-eng','o-ini','o-fim','o-contrato','o-area','o-orc-mo','o-orc-material','o-orc-dia','o-orc-salario'];
function preencherDadosObra(){
  const o = obraAtual(); if (!o) return;
  $('o-nome').value=o.nome; $('o-cidade').value=o.cidade||''; $('o-prop').value=o.prop||''; $('o-eng').value=o.eng||''; $('o-ini').value=o.ini||'';
  $('o-fim').value=o.fim||''; $('o-contrato').value=fmtValor(o.contrato); $('o-area').value=(+o.area)?String(o.area).replace('.',','):'';
  ORC_CATS.forEach(k=>$('o-orc-'+k).value = fmtValor((o.orcamento||{})[k])); somarOrcamento();
}
function somarOrcamento(){
  const tot = ORC_CATS.reduce((s,k)=>s+(parseNum($('o-orc-'+k).value)||0),0);
  $('o-orc-total').value = tot ? fmtBRL(tot) : '';
}
function lerDadosObra(){
  const num = id => { const v = $(id).value.trim(); if (!v) return 0; const n = parseNum(v); return isFinite(n) && n >= 0 ? round2(n) : NaN; };
  const d = {nome:$('o-nome').value.trim(), cidade:$('o-cidade').value.trim(), prop:$('o-prop').value.trim(), eng:$('o-eng').value.trim(), ini:$('o-ini').value,
    fim:$('o-fim').value, contrato:num('o-contrato'), area:num('o-area'), orcamento:{}};
  ORC_CATS.forEach(k=>d.orcamento[k] = num('o-orc-'+k));
  if (!d.nome) return 'Informe o nome da obra.';
  if ([d.contrato, d.area, ...Object.values(d.orcamento)].some(isNaN)) return 'Confira os valores: use só números (ex.: 380.000,00).';
  if (d.ini && d.fim && d.fim < d.ini) return 'O término previsto deve ser depois do início.';
  return d;
}
async function salvarObra(){
  const d = lerDadosObra(); if (typeof d === 'string'){ $('o-erro').textContent = d; return; }
  $('o-erro').textContent = '';
  if (BASE && (BASE.api||1) < 3 && (d.contrato || d.area || d.fim || ORC_CATS.some(k=>d.orcamento[k]))){ $('o-erro').textContent = 'O servidor ainda não guarda contrato e orçamento. O administrador precisa concluir a Parte 1 da atualização (Google).'; return; }
  const o = obraAtual();
  await enfileirar('obra.salvar', {id:o.id, ...d});
  renderObra(); document.title = `${d.nome} — KMJ - Obras`; toast('Dados da obra salvos'); sincronizar();
}
function renderDadosObra(){
  const pode = !ehProp();
  CAMPOS_OBRA.forEach(i=>$(i).disabled=!pode); document.querySelectorAll('.o-salvar').forEach(b=>b.hidden = !pode);
  $('perForm').hidden = !pode; $('cardArquivar').hidden = !ehAdmin();
  const P = perObra();
  $('perList').innerHTML = P.length ? P.map(p=>`<tr><td><b>${esc(p.nome)}</b></td><td>${fmtData(p.ini)} – ${fmtData(p.fim)}</td>
    <td>${pode?`<button class="btn sm danger" data-act="delper" data-id="${p.id}" type="button">Remover</button>`:''}</td></tr>`).join('')
    : `<tr><td class="muted">Nenhum período cadastrado.</td></tr>`;
}

/* ---------- equipe: chamada diária, mapa de presença, pagamento e cadastro ---------- */
const funcObra = todos => S.func.filter(f=>f.obraId===obraAtualId() && (todos || f.ativo!==false)).sort((a,b)=>a.nome.localeCompare(b.nome,'pt-BR'));
const presObra = () => S.presencas.filter(p=>p.obraId===obraAtualId());
const iniciais = n => String(n||'?').trim().split(/\s+/).filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase();
const podeEquipe = () => !ehProp();
let chamada = {data:'', marcas:{}}, funcEditando = null;
function exigeApi4(elErro){
  if (BASE && (BASE.api||1) < 4){ const m = 'O servidor ainda não guarda a equipe. O administrador precisa concluir a Parte 1 da atualização (Google).'; if (elErro) elErro.textContent = m; else toast(m); return false; }
  return true;
}
function presencaSalva(funcId, data){ return S.presencas.find(p=>p.obraId===obraAtualId() && p.funcId===funcId && p.data===data); }
function marcaAtual(funcId){
  if (funcId in chamada.marcas) return chamada.marcas[funcId];
  const p = presencaSalva(funcId, chamada.data); return p ? +p.fracao : null;
}
const chamadaSuja = () => Object.keys(chamada.marcas).length > 0;
function trocarDiaChamada(iso){
  if (!iso) return;
  if (chamadaSuja() && iso !== chamada.data && !confirm('Há marcações não salvas neste dia. Descartar?')){ $('eq-data').value = chamada.data; return; }
  chamada = {data:iso, marcas:{}}; renderEquipe();
}
function renderEquipe(){
  if (!obraAtualId()) return;
  if (!chamada.data) chamada.data = hojeIso();
  $('eq-data').value = chamada.data;
  const F = funcObra(false), FT = funcObra(true), pode = podeEquipe();
  ['eq-acoes','cardFolha','fu-form','fu-acoes'].forEach(id=>$(id).hidden = !pode);
  $('fu-titulo').textContent = pode ? (funcEditando ? 'Editar funcionário' : 'Cadastrar funcionário') : 'Funcionários da obra';
  // chamada
  const dow = isoToDate(chamada.data).toLocaleDateString('pt-BR',{weekday:'long'});
  let pres = 0, meio = 0, falta = 0, custo = 0, semMarca = 0;
  $('eq-lista').innerHTML = F.length ? F.map(f=>{
    const m = marcaAtual(f.id), salvo = presencaSalva(f.id, chamada.data), pago = salvo && salvo.lancId;
    const diaria = salvo && +salvo.fracao ? +salvo.diaria : f.diaria;
    if (m===1) pres++; else if (m===0.5) meio++; else if (m===0) falta++; else semMarca++;
    if (m) custo += m*diaria;
    const bt = (v, rot) => `<button type="button" class="${PRES[String(v)].cls} ${m===v?'on':''}" data-pres="${v}" data-func="${f.id}" aria-pressed="${m===v}" ${pago||!pode?'disabled':''}>${rot}</button>`;
    return `<div class="eq-item ${f.id in chamada.marcas?'mudou':''}">
      <div class="eq-nome"><span class="avatar">${esc(iniciais(f.nome))}</span><div><b>${esc(f.nome)}</b><small>${esc(f.funcao||'Sem função')} · ${fmtBRL(diaria)}/dia${pago?' · <span class="tag ok">pago</span>':''}${salvo&&salvo._pend?' <span class="tag">⏳</span>':''}</small></div></div>
      <div class="seg" role="group" aria-label="Presença de ${esc(f.nome)}">${bt(1,'Presente')}${bt(0.5,'½ dia')}${bt(0,'Falta')}</div></div>`;
  }).join('') : `<div class="vazio-mini"><p><b>Nenhum funcionário ativo nesta obra.</b> ${pode?'Cadastre a equipe no quadro "Cadastrar funcionário", logo abaixo.':''}</p></div>`;
  $('eq-resumoDia').innerHTML = F.length ? `<span class="dia-sem">${esc(dow)}</span>
    <span class="pill p1">${pres} presente(s)</span>${meio?`<span class="pill p05">${meio} meio dia</span>`:''}${falta?`<span class="pill p0">${falta} falta(s)</span>`:''}${semMarca?`<span class="pill">${semMarca} sem marcação</span>`:''}
    <span class="pill custo">Custo do dia ${fmtBRL(custo)}</span>` : '';
  $('eq-status').textContent = chamadaSuja() ? `${Object.keys(chamada.marcas).length} alteração(ões) não salva(s)` : '';
  $('eq-salvar').disabled = !chamadaSuja();
  // indicadores
  const eq = equipeTotais(obraAtualId()), hoje = hojeIso();
  const presHoje = S.presencas.filter(p=>p.obraId===obraAtualId() && p.data===hoje && +p.fracao>0).length;
  $('eq-kpis').innerHTML = kpiHTML('Diárias a pagar', eq.aPagar, CATS.apagar.cor, eq.aPagar ? `${fmtNum(eq.diasAPagar)} dia(s) · ${eq.funcAPagar} funcionário(s) · desde ${fmtData(eq.maisAntigo).slice(0,5)}` : 'tudo pago') +
    kpiHTML('Diárias já lançadas para pagamento', eq.pago, CATS.mo.cor, `${fmtNum(eq.dias)} dia(s) trabalhados no total`) +
    `<div class="kpi" style="--c:#1D3461"><div class="l">Equipe</div><div class="v">${F.length} ativo(s)</div><div class="s">${presHoje} presente(s) hoje${FT.length>F.length?` · ${FT.length-F.length} inativo(s)`:''}</div></div>`;
  renderFolha(); renderMapa(); renderFuncs();
}
function marcar(funcId, v){
  const salvo = presencaSalva(funcId, chamada.data);
  if (salvo && +salvo.fracao===v) delete chamada.marcas[funcId]; else chamada.marcas[funcId] = v;
  renderEquipe();
}
function todosPresentes(){
  funcObra(false).forEach(f=>{ const m = marcaAtual(f.id), s = presencaSalva(f.id, chamada.data); if (m==null && !(s && s.lancId)) chamada.marcas[f.id] = 1; });
  renderEquipe();
}
async function salvarChamada(){
  if (!exigeApi4($('eq-erro'))) return;
  const itens = Object.entries(chamada.marcas).map(([funcId, fracao])=>({funcId, fracao}));
  if (!itens.length) return;
  $('eq-erro').textContent = '';
  await enfileirar('presenca.salvar', {obraId:obraAtualId(), data:chamada.data, itens});
  const n = itens.filter(i=>i.fracao>0).length;
  chamada.marcas = {}; renderObra(); toast(`Chamada de ${fmtData(chamada.data)} salva — ${n} com presença` + (navigator.onLine ? '' : ' (será enviada quando houver internet)')); sincronizar();
}
/* pagamento das diárias */
function diasAPagar(funcId, ini, fim){
  return presObra().filter(p=>p.funcId===funcId && !p.lancId && +p.fracao>0 && (!ini || p.data>=ini) && (!fim || p.data<=fim)).sort((a,b)=>a.data.localeCompare(b.data));
}
let folhaSel = {};
function renderFolha(){
  if (!$('fo-ini').value){ const eq = equipeTotais(obraAtualId()); $('fo-ini').value = eq.maisAntigo || hojeIso().slice(0,8)+'01'; }
  if (!$('fo-fim').value) $('fo-fim').value = hojeIso();
  if (!$('fo-data').value) $('fo-data').value = hojeIso();
  fillSelect($('fo-forma'), S.cfg.formas);
  $('fo-vencWrap').hidden = $('fo-forma').value !== FORMA_PEND;
  const ini = $('fo-ini').value, fim = $('fo-fim').value;
  const linhas = funcObra(true).map(f=>({f, dias:diasAPagar(f.id, ini, fim)})).filter(x=>x.dias.length);
  let tot = 0, qd = 0;
  $('fo-lista').innerHTML = linhas.length ? linhas.map(({f, dias})=>{
    const r = resumoDiarias(dias), on = folhaSel[f.id] !== false;
    if (on){ tot += r.total; qd += r.dias; }
    return `<tr><td><input type="checkbox" data-folha="${f.id}" ${on?'checked':''} aria-label="Pagar ${esc(f.nome)}"></td><td><b>${esc(f.nome)}</b><br><small class="muted">${esc(f.funcao||'')}</small></td>
      <td class="n">${fmtNum(r.dias)}</td><td class="wrap muted">${esc(dias.map(p=>fmtData(p.data).slice(0,5)+(+p.fracao===0.5?'½':'')).join(' · '))}</td>
      <td class="n"><b>${fmtBRL(r.total)}</b></td><td class="wrap muted">${esc(f.pix||'')}</td></tr>`;
  }).join('') : `<tr><td colspan="6" class="muted">Nenhuma diária a pagar entre ${fmtData(ini)} e ${fmtData(fim)}.</td></tr>`;
  rotular($('fo-lista'));
  $('fo-foot').innerHTML = linhas.length ? `<tr><td></td><td>Total selecionado</td><td class="n">${fmtNum(qd)}</td><td></td><td class="n">${fmtBRL(tot)}</td><td></td></tr>` : '';
  $('fo-gerar').disabled = !linhas.length || !tot;
  const pz = $('fo-forma').value===FORMA_PEND;
  $('fo-gerar').textContent = tot ? `Lançar ${fmtBRL(tot)} em ${pz?'Valor a pagar':'Mão de Obra'}` : `Lançar pagamento em ${pz?'Valor a pagar':'Mão de Obra'}`;
}
async function gerarFolha(){
  if (!exigeApi4($('fo-erro'))) return;
  if (BASE && (BASE.api||1) < 6){ $('fo-erro').textContent = 'O servidor ainda está na versão anterior (as diárias iriam para Salário). O administrador precisa concluir a Parte 1 da atualização (Google).'; return; }
  const ini = $('fo-ini').value, fim = $('fo-fim').value, data = $('fo-data').value, forma = $('fo-forma').value, venc = $('fo-venc').value;
  if (!ini || !fim || fim < ini){ $('fo-erro').textContent = 'Confira o período (de / até).'; return; }
  if (!data || !forma){ $('fo-erro').textContent = 'Informe a data e a forma de pagamento.'; return; }
  if (forma===FORMA_PEND && !venc){ $('fo-erro').textContent = 'Informe a data prevista de pagamento.'; return; }
  const sel = funcObra(true).filter(f=>folhaSel[f.id]!==false && diasAPagar(f.id, ini, fim).length);
  if (!sel.length){ $('fo-erro').textContent = 'Selecione ao menos um funcionário.'; return; }
  const total = sel.reduce((s,f)=>s+resumoDiarias(diasAPagar(f.id, ini, fim)).total,0);
  const destino = forma===FORMA_PEND ? 'Valor a pagar (vai para Mão de Obra quando for pago)' : 'Mão de Obra';
  if (!confirm(`Lançar ${sel.length} pagamento(s) de diárias, somando ${fmtBRL(total)}, em ${destino}?\n\nPeríodo: ${fmtData(ini)} a ${fmtData(fim)} · ${forma}`)) return;
  $('fo-erro').textContent = '';
  await enfileirar('folha.gerar', {obraId:obraAtualId(), ini, fim, data, forma, venc: forma===FORMA_PEND ? venc : '', itens: sel.map(f=>({funcId:f.id, lancId:uid()}))});
  folhaSel = {}; renderObra(); toast(`Diárias lançadas em ${forma===FORMA_PEND?'Valor a pagar':'Mão de Obra'} — ${fmtBRL(total)}`); sincronizar();
}
/* mapa mensal */
function renderMapa(){
  const mes = $('mp-mes').value || chamada.data.slice(0,7); $('mp-mes').value = mes;
  const [y, m] = mes.split('-').map(Number), nd = new Date(y, m, 0).getDate(), hoje = hojeIso();
  const F = funcObra(true).filter(f=>f.ativo!==false || presObra().some(p=>p.funcId===f.id && p.data.startsWith(mes)));
  const dias = Array.from({length:nd}, (_,i)=>`${mes}-${String(i+1).padStart(2,'0')}`);
  const ini = d => isoToDate(d).toLocaleDateString('pt-BR',{weekday:'narrow'});
  $('mp-head').innerHTML = `<tr><th class="fx">Funcionário</th>${dias.map(d=>`<th class="d ${isoToDate(d).getDay()===0?'dom':''} ${d===hoje?'hoje':''}" title="${fmtData(d)}">${+d.slice(8)}<small>${ini(d)}</small></th>`).join('')}<th class="n">Dias</th><th class="n">Valor</th></tr>`;
  $('mp-body').innerHTML = F.length ? F.map(f=>{
    const P = new Map(presObra().filter(p=>p.funcId===f.id && p.data.startsWith(mes)).map(p=>[p.data, p]));
    let qd = 0, val = 0;
    const cel = dias.map(d=>{ const p = P.get(d); if (!p) return `<td class="d ${isoToDate(d).getDay()===0?'dom':''}" data-dia="${d}"></td>`;
      const k = PRES[String(+p.fracao)] || PRES['0']; qd += +p.fracao; val += valorDia(p);
      return `<td class="d ${k.cls} ${p.lancId?'pg':''}" data-dia="${d}" title="${fmtData(d)} — ${k.rot}${p.lancId?' (pago)':''}">${k.curto}</td>`; }).join('');
    return `<tr><td class="fx"><b>${esc(f.nome)}</b><small>${esc(f.funcao||'')}</small></td>${cel}<td class="n">${fmtNum(qd)}</td><td class="n">${fmtBRL(val)}</td></tr>`;
  }).join('') : `<tr><td class="muted" colspan="${nd+3}">Sem funcionários cadastrados.</td></tr>`;
}
/* cadastro */
function renderFuncs(){
  $('dl-funcao').innerHTML = FUNCOES.map(x=>`<option value="${esc(x)}">`).join('');
  const P = presObra(), pode = podeEquipe();
  const FT = funcObra(true);
  $('fu-lista').innerHTML = FT.length ? FT.map(f=>{
    const Pf = P.filter(p=>p.funcId===f.id && +p.fracao>0), pago = round2(Pf.filter(p=>p.lancId).reduce((s,p)=>s+valorDia(p),0)), ap = round2(Pf.filter(p=>!p.lancId).reduce((s,p)=>s+valorDia(p),0));
    return `<tr class="${f.ativo===false?'inativo':''}"><td><span class="avatar sm">${esc(iniciais(f.nome))}</span> <b>${esc(f.nome)}</b>${f.ativo===false?' <span class="tag">inativo</span>':''}${f._pend?' <span class="tag">⏳</span>':''}</td>
      <td>${esc(f.funcao||'')}</td><td class="n">${fmtBRL(f.diaria)}</td><td class="n">${fmtNum(Pf.reduce((s,p)=>s+(+p.fracao),0))}</td><td class="n">${fmtBRL(pago)}</td>
      <td class="n ${ap?'venc-atraso':''}">${fmtBRL(ap)}</td><td class="wrap">${esc([f.pix, f.telefone].filter(Boolean).join(' · '))}</td>
      <td>${pode?`<button class="btn sm" data-act="editFunc" data-id="${f.id}" type="button">Editar</button> <button class="btn sm" data-act="ativoFunc" data-id="${f.id}" type="button">${f.ativo===false?'Reativar':'Inativar'}</button>`:''}</td></tr>`;
  }).join('') : `<tr><td colspan="8" class="muted">Nenhum funcionário cadastrado.</td></tr>`;
  rotular($('fu-lista'));
}
function limparFunc(){
  funcEditando = null; ['fu-nome','fu-funcao','fu-diaria','fu-pix','fu-tel'].forEach(i=>$(i).value=''); $('fu-ativo').checked = true; $('fu-erro').textContent = '';
  $('fu-titulo').textContent = 'Cadastrar funcionário'; $('fu-salvar').textContent = 'Salvar funcionário';
}
function editarFunc(id){
  const f = S.func.find(x=>x.id===id); if (!f) return;
  funcEditando = id; $('fu-nome').value = f.nome; $('fu-funcao').value = f.funcao||''; $('fu-diaria').value = fmtValor(f.diaria); $('fu-pix').value = f.pix||''; $('fu-tel').value = f.telefone||'';
  $('fu-ativo').checked = f.ativo!==false; $('fu-titulo').textContent = 'Editar funcionário'; $('fu-salvar').textContent = 'Atualizar funcionário'; $('fu-erro').textContent = '';
  $('cardFunc').scrollIntoView({behavior:'smooth', block:'start'}); $('fu-nome').focus();
}
async function salvarFunc(){
  if (!exigeApi4($('fu-erro'))) return;
  const nome = $('fu-nome').value.trim(), diaria = parseNum($('fu-diaria').value);
  if (!nome){ $('fu-erro').textContent = 'Informe o nome.'; return; }
  if (!(diaria > 0)){ $('fu-erro').textContent = 'Informe o valor da diária (ex.: 150,00).'; return; }
  if (!funcEditando && funcObra(true).some(f=>f.nome.toLowerCase()===nome.toLowerCase()) && !confirm(`Já existe "${nome}" nesta obra. Cadastrar mesmo assim?`)) return;
  const id = funcEditando || uid();
  const f = S.func.find(x=>x.id===id);
  if (f && round2(diaria) !== round2(f.diaria)) toast('O novo valor da diária vale para as próximas chamadas; dias já marcados mantêm o valor anterior.');
  await enfileirar('func.salvar', {id, obraId:obraAtualId(), nome, funcao:$('fu-funcao').value.trim(), diaria:round2(diaria), pix:$('fu-pix').value.trim(), telefone:$('fu-tel').value.trim(), ativo:$('fu-ativo').checked});
  const editou = !!funcEditando; limparFunc(); renderObra(); if (!editou) toast(`${nome} cadastrado(a) na equipe`); sincronizar();
}
async function alternarAtivoFunc(id){
  const f = S.func.find(x=>x.id===id); if (!f || !exigeApi4()) return;
  const ativo = f.ativo===false;
  if (!ativo && !confirm(`Inativar ${f.nome}? Ele(a) sai da chamada diária, mas o histórico e as diárias a pagar continuam.`)) return;
  await enfileirar('func.salvar', {id, obraId:f.obraId, nome:f.nome, funcao:f.funcao||'', diaria:f.diaria, pix:f.pix||'', telefone:f.telefone||'', ativo});
  renderObra(); toast(`${f.nome} ${ativo?'reativado(a)':'inativado(a)'}`); sincronizar();
}

/* =====================================================================
   PAINEL DA OBRA, ATALHOS E NAVEGAÇÃO (v1.5)
   ===================================================================== */
const icone = (n, c) => `<svg class="ico ${c||''}" aria-hidden="true"><use href="#${n}"/></svg>`;
const DIA_SEM = iso => isoToDate(iso).toLocaleDateString('pt-BR',{weekday:'long'});
function atalhosCad(){
  const cat = k => catsPermitidas().includes(k);
  return [
    {go:'lancar:dia', ic:'i-recibo', t:'Despesa do dia', s:'Combustível, alimentação, hospedagem', ok:cat('dia'), grupo:'fin'},
    {go:'lancar:material', ic:'i-caixa', t:'Material', s:'Compra de material', ok:cat('material'), grupo:'fin'},
    {go:'lancar:mo', ic:'i-capacete', t:'Mão de obra', s:'Empreiteiro, quinzena', ok:cat('mo'), grupo:'fin'},
    {go:'lancar:cliente', ic:'i-entrada', t:'Recebimento do cliente', s:'Sinal, medição, parcela', ok:cat('cliente'), grupo:'fin'},
    {go:'lancar:apagar', ic:'i-relogio', t:'Conta a pagar', s:'Com vencimento', ok:cat('apagar'), grupo:'fin'},
    {go:'equipe:chamada', ic:'i-check', t:'Chamada do dia', s:'Presença da equipe', ok:podeEquipe(), grupo:'eq'},
    {go:'rdo:hoje', ic:'i-diario', t:'Diário de obra', s:'Relatório de hoje', ok:podeRdo(), grupo:'eq'},
    {go:'equipe:func', ic:'i-pessoa', t:'Funcionário', s:'Cadastrar na equipe', ok:podeEquipe(), grupo:'eq'},
    {go:'equipe:folha', ic:'i-dinheiro', t:'Pagar diárias', s:'Lançar em Mão de Obra', ok:podeEquipe(), grupo:'eq'}
  ].filter(a=>a.ok);
}
const ATALHOS_CHK = [
  {go:'resumo', ic:'i-grafico', t:'Resumo financeiro', s:'Contrato, custos e orçamento'},
  {go:'pdfobra', ic:'i-pdf', t:'Relatório da obra', s:'PDF no papel timbrado'},
  {go:'lista', ic:'i-lista', t:'Lançamentos', s:'Todos os registros'},
  {go:'lista:pendente', ic:'i-relogio', t:'Pagamentos pendentes', s:'Vencimentos'},
  {go:'rdo:lista', ic:'i-diario', t:'Diários de obra', s:'Relatórios registrados'},
  {go:'equipe:mapa', ic:'i-calendario', t:'Mapa de presença', s:'Dias trabalhados'},
  {go:'hist', ic:'i-historico', t:'Histórico', s:'Quem lançou e alterou'},
  {go:'obra', ic:'i-obra', t:'Dados da obra', s:'Contrato, orçamento, prazo'}
];
const tilesHTML = (lista, cls) => lista.map(a=>`<button class="tile ${cls||''}" type="button" data-go="${a.go}"><span class="t-ic">${icone(a.ic)}</span><b>${esc(a.t)}</b><small>${esc(a.s)}</small></button>`).join('');

function renderPainel(){
  if (!obraAtualId()) return;
  const o = obraAtual(), hoje = hojeIso(), L = ativos(), t = totais(comDiarias(L, o.id)), eq = equipeTotais(o.id), an = analise(o, t, eq);
  $('pn-data').textContent = isoToDate(hoje).toLocaleDateString('pt-BR',{weekday:'long', day:'numeric', month:'long', year:'numeric'});
  const F = funcObra(false), ph = presObra().filter(p=>p.data===hoje), presentes = ph.filter(p=>+p.fracao>0).length, rh = rdoDe(hoje);
  const card = (cls, ic, tit, val, btn) => `<div class="hoje ${cls}"><div class="h-top"><span class="h-ic">${icone(ic)}</span><div><div class="h-tit">${tit}</div><div class="h-val">${val}</div></div></div>${btn||''}</div>`;
  const B = (go, txt, cta) => `<button class="btn sm ${cta?'cta':''}" type="button" data-go="${go}">${txt}</button>`;
  let h = '';
  if (!F.length) h += card('', 'i-equipe', 'Chamada de hoje', 'Sem equipe cadastrada', podeEquipe() ? B('equipe:func','Cadastrar funcionário') : '');
  else if (!ph.length) h += card(podeEquipe()?'pendente':'', 'i-check', 'Chamada de hoje', 'Ainda não feita', podeEquipe() ? B('equipe:chamada','Fazer chamada',true) : B('equipe:chamada','Ver equipe'));
  else h += card('feito', 'i-check', 'Chamada de hoje', `${presentes} de ${F.length} presente(s)`, B('equipe:chamada', podeEquipe() ? 'Ver ou corrigir' : 'Ver'));
  if (!rh) h += card(podeRdo()?'pendente':'', 'i-diario', 'Diário de obra de hoje', 'Não preenchido', podeRdo() ? B('rdo:hoje','Preencher diário',true) : '');
  else { const fin = rh.status==='finalizado';
    h += card(fin?'feito':'pendente', 'i-diario', 'Diário de obra de hoje', fin ? (rh.ciente ? 'Finalizado · ciente ✓' : 'Finalizado') : 'Rascunho — falta finalizar', B('rdo:hoje', fin ? 'Ver diário' : (podeRdo() ? 'Continuar' : 'Ver'), !fin && podeRdo())); }
  h += card(t.qVencido?'pendente':'', 'i-relogio', 'Pagamentos pendentes', t.qPend ? `${fmtBRL(t.pend)}${t.diarias?' (com diárias)':''}${t.qVencido?` · ${t.qVencido} vencido(s)`:''}` : 'Nada pendente', t.qPend ? B(L.some(ehPendente)?'lista:pendente':'equipe:folha', L.some(ehPendente)?'Ver pendentes':'Pagar diárias') : '');
  $('pn-hoje').innerHTML = h;
  const ord = {crit:0, aviso:1, info:2, ok:3}, sim = {crit:'⚠', aviso:'!', info:'i', ok:'✓'};
  const al = an.alertas.slice().sort((a,b)=>ord[a.nivel]-ord[b.nivel]).slice(0,2);
  const falta = podeRdo() ? diasSemDiario() : [];
  $('pn-alertas').innerHTML = al.map(x=>`<button class="alerta alerta-${x.nivel}" type="button" data-go="resumo">${sim[x.nivel]} ${esc(x.texto)} <u>Ver resumo</u></button>`).join('') +
    (falta.length ? `<button class="alerta alerta-aviso" type="button" data-go="rdo:lista">! ${falta.length} dia(s) com equipe trabalhando e sem diário de obra (${falta.slice(0,4).map(d=>fmtData(d).slice(0,5)).join(', ')}${falta.length>4?'…':''}). <u>Ver diários</u></button>` : '');
  $('pn-kpis').innerHTML = tileContrato(t, an, 'span2') +
    kpiHTML('Custo total da obra', t.custoTotal, '#1D3461', `${L.length} lançamento(s)`) +
    kpiHTML('Pago pelo cliente', t.cliente, CATS.cliente.cor, an.contrato>0 ? `${pct(an.pctRecebido)} do contrato` : `${t.qCliente} recebimento(s)`) +
    kpiHTML('Valor a pagar pendente', t.pend, CATS.apagar.cor, t.diarias ? `inclui ${fmtBRL(t.diarias)} de diárias da equipe` : (t.proxVenc ? `próximo ${fmtData(t.proxVenc)}` : 'nada pendente'));
  $('pn-cad').innerHTML = tilesHTML(atalhosCad(), 'cad');
  $('pn-chk').innerHTML = tilesHTML(ATALHOS_CHK);
  const ult = lancObra().filter(l=>!l.cancelado).sort((a,b)=>String(b.criadoEm||'').localeCompare(String(a.criadoEm||''))).slice(0,5);
  $('pn-ult').innerHTML = ult.length ? ult.map(l=>`<div class="ls-item"><div class="ls-t"><b>${esc(l.descricao)}${l._pend?' <span class="tag">⏳</span>':''}</b><small>${fmtData(l.data)} · ${esc(CATS[l.categoria].nome)}</small></div><b>${fmtBRL(l.total)}</b></div>`).join('')
    : '<p class="muted">Nenhum lançamento ainda.</p>';
  const rs = rdosObra().slice().reverse().slice(0,4);
  $('pn-rdo').innerHTML = rs.length ? rs.map(r=>`<div class="ls-item"><div class="ls-t"><b>Nº ${numRdo(r)} — ${fmtData(r.data)} <span class="muted">${esc(DIA_SEM(r.data))}</span></b>
      <small>${ICL(r.climaManha)}${ICL(r.climaTarde)} ${(r.atividades||[]).length} atividade(s) · efetivo ${totalEfetivo(r)}</small></div>
      ${tagRdo(r)} <button class="btn sm" type="button" data-go="rdo:data:${r.data}">Abrir</button></div>`).join('')
    : `<p class="muted">Nenhum diário registrado.</p>`;
}

/** Abre a seção pedida (atalhos do Painel, folha "Cadastrar" e "Mais"). */
function irPara(go){
  fecharSheet();
  const [t, x, y] = go.split(':');
  if (t==='pdfobra'){ gerarPdfObra(); return; }
  if (t==='lancar'){
    if (!editingId) limparForm(false);
    if (x && catsPermitidas().includes(x)){ $('f-cat').value = x; updateFormVisibility(); }
    abrirTab('lancar');
    return;
  }
  if (t==='equipe'){
    abrirTab('equipe', !!x);
    const alvo = {chamada:'cardChamada', func:'cardFunc', folha:'cardFolha', mapa:'cardMapa'}[x];
    if (alvo) rolarPara(alvo);
    if (x==='func') setTimeout(()=>$('fu-nome').focus({preventScroll:true}), 350);
    return;
  }
  if (t==='rdo'){
    abrirTab('rdo', x==='lista');
    if (x==='hoje') abrirRdoData(hojeIso());
    if (x==='data' && y) abrirRdoData(y);
    if (x==='lista') rolarPara('rdoListaCard');
    return;
  }
  if (t==='lista'){ if (x==='pendente'){ listaCat='todas'; $('l-sit').value='pendente'; } else if (x!=='manter') $('l-sit').value=''; abrirTab('lista'); renderLista(); return; }
  abrirTab(t);
}
function rolarPara(id){ setTimeout(()=>{ const el = $(id); if (el) el.scrollIntoView({behavior:'smooth', block:'start'}); }, 60); }

/* ---------- folhas inferiores ---------- */
function abrirSheet(titulo, html){ $('sh-titulo').textContent = titulo; $('sh-corpo').innerHTML = html; if (!$('dlgSheet').open) $('dlgSheet').showModal(); }
function fecharSheet(){ if ($('dlgSheet').open) $('dlgSheet').close(); }
const itemMenu = (ic, txt, sub, attr, on) => `<button type="button" ${attr} class="${on?'on':''}">${icone(ic)}<span>${esc(txt)}${sub?`<small>${esc(sub)}</small>`:''}</span></button>`;
function abrirCadastrar(){
  const a = atalhosCad(), fin = a.filter(x=>x.grupo==='fin'), eq = a.filter(x=>x.grupo==='eq');
  abrirSheet('Cadastrar', (fin.length ? `<h3>Financeiro</h3><div class="tiles">${tilesHTML(fin,'cad')}</div>` : '') +
    (eq.length ? `<h3>Equipe e diário de obra</h3><div class="tiles">${tilesHTML(eq,'cad')}</div>` : ''));
}
function abrirMais(){
  const atual = abaAtual;
  abrirSheet('Mais opções', `<div class="menu-lista">
    ${itemMenu('i-grafico','Resumo financeiro','Contrato, custos, orçamento e gráficos','data-go="resumo"', atual==='resumo')}
    ${itemMenu('i-lista','Lançamentos','Lista completa com filtros','data-go="lista"', atual==='lista')}
    ${itemMenu('i-recibo','Novo lançamento','Formulário completo','data-go="lancar"', atual==='lancar')}
    ${itemMenu('i-historico','Histórico de alterações','Quem lançou, alterou ou cancelou','data-go="hist"', atual==='hist')}
    ${itemMenu('i-obra','Dados da obra','Contrato, orçamento, prazo e períodos','data-go="obra"', atual==='obra')}
    ${itemMenu('i-pdf','Relatório da obra (PDF)','Papel timbrado KMJ: contrato, custos, pendências, equipe e diários','data-menu="pdf"')}
    ${itemMenu('i-excel','Gerar Excel','Planilha completa da obra','data-menu="excel"')}
    ${itemMenu('i-tema','Tema: '+nomeTema(),'Toque para alternar','data-menu="tema"')}
    ${itemMenu('i-voltar','Voltar ao início','Lista de obras','data-menu="inicio"')}</div>`);
}
function abrirMenuHome(){
  abrirSheet('Menu', `<div class="menu-lista">
    ${ehAdmin() ? itemMenu('i-admin','Painel do administrador','Obras, usuários e acessos','data-menu="admin"') : ''}
    ${itemMenu('i-tema','Tema: '+nomeTema(),'Toque para alternar','data-menu="tema"')}
    ${itemMenu('i-chave','Trocar minha senha','','data-menu="senha"')}
    ${itemMenu('i-sair','Sair','Encerrar a sessão neste aparelho','data-menu="sair"')}</div>`);
}
function acaoMenu(m){
  if (m==='tema'){ alternarTema(); const t = $('dlgSheet').querySelector('[data-menu="tema"] span'); if (t) t.firstChild.textContent = 'Tema: '+nomeTema(); return; }
  fecharSheet();
  if (m==='excel') gerarExcel();
  if (m==='pdf') gerarPdfObra();
  if (m==='inicio') irInicio();
  if (m==='admin') location.hash = '#/admin';
  if (m==='sair') sair();
  if (m==='senha') $('btnMinhaSenha').click();
}

/* ---------- tabelas que viram cartões no celular ---------- */
function rotular(tbody){
  const tab = tbody && tbody.closest('table'); if (!tab) return;
  const ths = [...tab.querySelectorAll('thead th')].map(th=>th.textContent.replace(/[▲▼]/g,'').trim());
  tbody.querySelectorAll('tr').forEach(tr=>{ let i = 0; [...tr.children].forEach(td=>{ const span = +td.colSpan || 1; if (span===1 && ths[i] && !td.dataset.label) td.dataset.label = ths[i]; i += span; }); });
}

/* =====================================================================
   DIÁRIO DE OBRA (RDO) — v1.5
   ===================================================================== */
const CLIMAS = [{v:'Bom',ic:'☀️'},{v:'Nublado',ic:'☁️'},{v:'Chuva fraca',ic:'🌦️'},{v:'Chuva forte',ic:'⛈️'}];
const CONDICOES = ['Praticável','Parcialmente praticável','Impraticável'];
const SIT_ATIV = ['Iniciada','Em andamento','Concluída','Paralisada'];
const SIT_EQUIP = ['Operando','Parado','Em manutenção'];
const MAX_FOTOS = 12;
const ICL = v => (CLIMAS.find(c=>c.v===v)||{}).ic || '';
const rdosObra = () => (S.rdos||[]).filter(r=>r.obraId===obraAtualId()).sort((a,b)=>a.data.localeCompare(b.data));
const rdoDe = data => (S.rdos||[]).find(r=>r.obraId===obraAtualId() && r.data===data);
const numRdo = r => rdosObra().findIndex(x=>x.id===r.id) + 1;
const podeRdo = () => !ehProp();
const totalEfetivo = r => { const e = r.efetivo||{}; return (e.equipe||[]).reduce((s,x)=>s+(+x.qtd||0),0) + (e.terceiros||[]).reduce((s,x)=>s+(+x.qtd||0),0); };
const tagRdo = r => r.status==='finalizado' ? `<span class="tag ok">Finalizado${r.ciente?' · ciente ✓':''}</span>` : `<span class="tag">Rascunho</span>`;
function exigeApi5(el){
  if (BASE && (BASE.api||1) < 5){ const m = 'O servidor ainda não guarda o diário de obra. O administrador precisa concluir a Parte 1 da atualização (Google).'; if (el) el.textContent = m; else toast(m); return false; }
  return true;
}
function efetivoDaChamada(data){
  const m = {};
  presObra().filter(p=>p.data===data && +p.fracao>0).forEach(p=>{ const f = S.func.find(x=>x.id===p.funcId); const k = (f && f.funcao) || 'Sem função'; m[k] = (m[k]||0) + 1; });
  return Object.entries(m).sort((a,b)=>b[1]-a[1] || a[0].localeCompare(b[0],'pt-BR')).map(([funcao,qtd])=>({funcao, qtd}));
}
/** Dias (últimos 30) com presença registrada e sem diário. */
function diasSemDiario(){
  const hoje = hojeIso(), lim = new Date(); lim.setDate(lim.getDate()-30); const de = dateToIso(lim);
  const dias = [...new Set(presObra().filter(p=>+p.fracao>0 && p.data<hoje && p.data>=de).map(p=>p.data))];
  return dias.filter(d=>!rdoDe(d)).sort().reverse();
}
let rdoData = '', rdoEd = null, rdoSujo = false, abaAtual = 'painel';
const FOTOS = new Map();
function rdoNovo(data){
  return {id:null, data, horaIni:'07:00', horaFim:'17:00', climaManha:'', climaTarde:'', condicao:'', efetivo:{equipe:efetivoDaChamada(data), terceiros:[]},
    atividades:[], equipamentos:[], ocorrencias:'', visitas:'', materiais:'', obs:'', fotos:[], status:'novo', novas:[], remover:[]};
}
function carregarRdo(data){
  rdoData = data;
  const r = rdoDe(data);
  rdoEd = r ? {...clone(r), novas:[], remover:[]} : rdoNovo(data);
  rdoEd.efetivo = rdoEd.efetivo || {equipe:[], terceiros:[]};
  rdoEd.efetivo.equipe = rdoEd.efetivo.equipe || []; rdoEd.efetivo.terceiros = rdoEd.efetivo.terceiros || [];
  ['atividades','equipamentos','fotos'].forEach(k=>{ rdoEd[k] = rdoEd[k] || []; });
  rdoSujo = false;
}
function abrirRdoData(data){
  if (!data) return false;
  if (rdoSujo && data!==rdoData && !confirm('Há alterações não salvas neste diário. Descartar?')){ $('rdo-data').value = rdoData; return false; }
  carregarRdo(data); renderRdo(); return true;
}
function renderRdo(){
  if (!obraAtualId()) return;
  if (!rdoData) carregarRdo(hojeIso());
  else if (!rdoSujo) carregarRdo(rdoData);   // sem alterações pendentes: mostra o que veio do servidor
  desenharRdo(); renderRdoLista();
}
const sel = (k, lista, v, dis) => `<select data-k="${k}" ${dis?'disabled':''}>${lista.map(x=>`<option ${x===v?'selected':''}>${esc(x)}</option>`).join('')}</select>`;
function desenharRdo(){
  const r = rdoEd, salvo = rdoDe(rdoData), fin = !!salvo && salvo.status==='finalizado', pode = podeRdo(), ed = pode && !fin;
  $('rdo-data').value = rdoData;
  $('rdo-num').textContent = salvo ? `nº ${numRdo(salvo)}` : '';
  let st = `<span class="tag info" style="text-transform:capitalize">${esc(DIA_SEM(rdoData))}</span>`;
  if (!salvo) st += pode ? `<span class="tag">Novo — ainda não salvo</span>` : `<span class="muted">Nenhum diário registrado nesta data.</span>`;
  else {
    st += fin ? `<span class="tag ok">Finalizado por ${esc(nomeUsuario(salvo.finalizadoPor)||'—')} em ${fmtDataHora(salvo.finalizadoEm)}</span>` : `<span class="tag">Rascunho</span>`;
    if (salvo._pend) st += `<span class="tag">⏳ a enviar</span>`;
    if (salvo.ciente) st += `<span class="tag ok">Ciente: ${esc(salvo.ciente.nome||'')}</span>`;
    if (!fin && !pode) st += `<span class="muted">O engenheiro ainda não finalizou este diário.</span>`;
  }
  if (rdoSujo) st += `<span class="tag bad">Alterações não salvas</span>`;
  $('rdo-status').innerHTML = st;
  $('rdo-form').hidden = !pode && !salvo;
  // jornada e clima
  $('rdo-hi').value = r.horaIni||''; $('rdo-hf').value = r.horaFim||''; $('rdo-hi').disabled = $('rdo-hf').disabled = !ed;
  const chips = (id, lista, campo) => { $(id).innerHTML = lista.map(o=>{ const v = o.v||o; return `<button type="button" class="opc-chip ${r[campo]===v?'on':''}" data-opc="${campo}" data-v="${esc(v)}" aria-pressed="${r[campo]===v}" ${ed?'':'disabled'}>${o.ic?o.ic+' ':''}${esc(v)}</button>`; }).join(''); };
  chips('rdo-cm', CLIMAS, 'climaManha'); chips('rdo-ct', CLIMAS, 'climaTarde'); chips('rdo-cond', CONDICOES, 'condicao');
  // efetivo
  const ch = efetivoDaChamada(rdoData), nCh = ch.reduce((s,x)=>s+x.qtd,0);
  $('rdo-efNota').textContent = nCh ? `Chamada de ${fmtData(rdoData)}: ${nCh} pessoa(s) presente(s). Ajuste se houver mais gente na obra.`
    : (pode ? 'Sem chamada registrada nesta data: informe o efetivo aqui ou faça a chamada na aba Equipe.' : '');
  const rm = (tipo, i) => ed ? `<button class="btn sm danger rm" type="button" data-rdo-rm="${tipo}" data-i="${i}" aria-label="Remover">✕</button>` : '';
  const inp = (k, v, extra) => `<input data-k="${k}" value="${esc(v??'')}" ${extra||''} ${ed?'':'disabled'}>`;
  $('rdo-efet').innerHTML = r.efetivo.equipe.map((x,i)=>`<div class="rdo-linha efet"><div><label>Função</label>${inp('funcao',x.funcao,'list="dl-funcao" maxlength="60"')}</div>
    <div><label>Pessoas</label>${inp('qtd',x.qtd,'inputmode="numeric" maxlength="3"')}</div>${rm('efet',i)}</div>`).join('') || (ed ? '' : '<p class="muted">Não informado.</p>');
  $('rdo-terc').innerHTML = r.efetivo.terceiros.map((x,i)=>`<div class="rdo-linha terc"><div><label>Empresa / equipe</label>${inp('nome',x.nome,'maxlength="80"')}</div>
    <div><label>Pessoas</label>${inp('qtd',x.qtd,'inputmode="numeric" maxlength="3"')}</div>${rm('terc',i)}</div>`).join('') || (ed ? '' : '<p class="muted">Nenhum.</p>');
  $('rdo-ativ').innerHTML = r.atividades.map((x,i)=>`<div class="rdo-linha ativ"><div><label>Atividade</label>${inp('descricao',x.descricao,'list="dl-ativ" maxlength="300"')}</div>
    <div><label>Etapa</label>${inp('etapa',x.etapa,'list="dl-etapa" maxlength="60"')}</div><div><label>Situação</label>${sel('situacao',SIT_ATIV,x.situacao||'Em andamento',!ed)}</div>
    <div><label>% feito</label>${inp('pct',x.pct,'inputmode="numeric" maxlength="3"')}</div>${rm('ativ',i)}</div>`).join('') || (ed ? '<p class="muted">Toque em "+ Atividade" para registrar o que foi feito hoje.</p>' : '<p class="muted">Nenhuma.</p>');
  $('rdo-equip').innerHTML = r.equipamentos.map((x,i)=>`<div class="rdo-linha equip"><div><label>Equipamento</label>${inp('nome',x.nome,'list="dl-equip" maxlength="80"')}</div>
    <div><label>Qtd.</label>${inp('qtd',x.qtd,'inputmode="numeric" maxlength="3"')}</div><div><label>Situação</label>${sel('situacao',SIT_EQUIP,x.situacao||'Operando',!ed)}</div>${rm('equip',i)}</div>`).join('') || (ed ? '' : '<p class="muted">Nenhum.</p>');
  document.querySelectorAll('#rdo-form .rdo-add').forEach(b=>b.hidden = !ed);
  $('rdo-efChamada').hidden = !ed || !nCh;
  const ant = rdosObra().filter(x=>x.data<rdoData).pop();
  $('rdo-copAtiv').hidden = !ed || !ant || !(ant.atividades||[]).some(a=>a.situacao!=='Concluída');
  $('rdo-copEquip').hidden = !ed || !ant || !(ant.equipamentos||[]).length;
  ['rdo-ocor','rdo-mat','rdo-vis','rdo-obs'].forEach((id,i)=>{ const k = ['ocorrencias','materiais','visitas','obs'][i]; $(id).value = r[k]||''; $(id).disabled = !ed; $(id).closest('.fld').hidden = !ed && !(r[k]||'').trim(); });
  // materiais lançados no dia
  const mats = ativos().filter(l=>l.categoria==='material' && l.data===rdoData);
  $('rdo-matSug').hidden = !ed || !mats.length;
  $('rdo-matSug').innerHTML = mats.length ? `<button class="btn sm" type="button" id="rdo-matIncluir">Incluir os ${mats.length} material(is) lançado(s) neste dia</button>` : '';
  // listas de sugestão
  const todas = rdosObra();
  $('dl-ativ').innerHTML = [...new Set(todas.flatMap(x=>(x.atividades||[]).map(a=>a.descricao)))].slice(-200).map(v=>`<option value="${esc(v)}">`).join('');
  $('dl-equip').innerHTML = [...new Set(['Betoneira','Andaime','Martelete','Escavadeira','Retroescavadeira','Caminhão basculante','Vibrador de concreto','Serra circular','Compactador de solo','Guincho',
    ...todas.flatMap(x=>(x.equipamentos||[]).map(a=>a.nome))])].map(v=>`<option value="${esc(v)}">`).join('');
  $('dl-funcao').innerHTML = FUNCOES.map(x=>`<option value="${esc(x)}">`).join('');
  desenharFotos(ed);
  // ações
  $('rdo-salvar').hidden = $('rdo-finalizar').hidden = !ed;
  $('rdo-reabrir').hidden = !(fin && ehAdmin());
  $('rdo-compartilhar').hidden = $('rdo-imprimir').hidden = !salvo && !rdoSujo;
  $('rdo-erro').textContent = '';
  // ciente do proprietário
  const c = salvo && salvo.ciente;
  $('rdo-cienteCard').hidden = !(fin && (c || ehProp() || ehAdmin()));
  $('rdo-cienteInfo').innerHTML = c ? `<div class="ciente-box"><b>${esc(c.nome)}</b> marcou ciente em ${fmtDataHora(c.em)}${c.comentario?`:\n${esc(c.comentario)}`:'.'}</div>` : '<p class="muted" style="margin:0">O proprietário ainda não marcou ciente.</p>';
  $('rdo-cienteForm').hidden = !(fin && !c && (ehProp() || ehAdmin()));
}
function desenharFotos(ed){
  const r = rdoEd, todas = [...r.fotos.map(f=>({...f, nova:false})), ...r.novas.map(f=>({...f, nova:true}))];
  $('rdo-fotoCont').textContent = `${todas.length} de ${MAX_FOTOS}`;
  document.querySelector('label[for=rdo-fotoIn]').hidden = !ed || todas.length >= MAX_FOTOS;
  $('rdo-fotos').innerHTML = todas.length ? todas.map(f=>{
    const src = f.nova ? f.preview : fotoSrc(f.fotoId);
    return `<div class="foto"><div class="f-img" id="fimg-${f.fotoId}">${src ? `<img src="${src}" alt="${esc(f.legenda||'Foto do diário')}" data-foto-ver="${f.fotoId}">` : (navigator.onLine ? 'Carregando…' : '📷 Aparece com internet')}</div>
      <input data-foto-leg="${f.fotoId}" value="${esc(f.legenda||'')}" placeholder="Legenda" maxlength="200" ${ed?'':'disabled'}>
      <div class="f-acoes">${f.nova?'<span class="tag">não salva</span>':(f._pend?'<span class="tag">⏳</span>':'<span></span>')}${ed?`<button class="btn sm danger" type="button" data-foto-rm="${f.fotoId}">Remover</button>`:''}</div></div>`;
  }).join('') : '<p class="muted" style="grid-column:1/-1;margin:0">Nenhuma foto.</p>';
  carregarFotosFaltando();
}
function fotoSrc(fotoId){
  if (FOTOS.has(fotoId)) return FOTOS.get(fotoId);
  const op = FILA.find(o=>o.tipo==='rdo.foto' && o.dados.fotoId===fotoId);
  return op ? `data:${op.dados.mime};base64,${op.dados.base64}` : '';
}
let carregandoFotos = false;
async function carregarFotosFaltando(){
  if (carregandoFotos || !navigator.onLine || !rdoEd || !rdoEd.id) return;
  carregandoFotos = true;
  try {
    for (const f of rdoEd.fotos){
      if (fotoSrc(f.fotoId) || f._pend) continue;
      try { const x = await api('rdoFoto', {rdoId:rdoEd.id, fotoId:f.fotoId}); FOTOS.set(f.fotoId, `data:${x.mime};base64,${x.base64}`); }
      catch(e){ const el = $('fimg-'+f.fotoId); if (el) el.textContent = 'Não foi possível carregar'; continue; }
      const el = $('fimg-'+f.fotoId); if (el) el.innerHTML = `<img src="${FOTOS.get(f.fotoId)}" alt="${esc(f.legenda||'Foto do diário')}" data-foto-ver="${f.fotoId}">`;
    }
  } finally { carregandoFotos = false; }
}
function lerRdoForm(){
  const r = rdoEd; if (!r || !podeRdo()) return;
  const salvo = rdoDe(rdoData); if (salvo && salvo.status==='finalizado') return;
  r.horaIni = $('rdo-hi').value; r.horaFim = $('rdo-hf').value;
  r.ocorrencias = $('rdo-ocor').value; r.materiais = $('rdo-mat').value; r.visitas = $('rdo-vis').value; r.obs = $('rdo-obs').value;
  const ler = (cont, campos) => [...$(cont).querySelectorAll('.rdo-linha')].map(el=>{ const o = {}; campos.forEach(k=>{ const i = el.querySelector(`[data-k="${k}"]`); o[k] = i ? i.value : ''; }); return o; });
  const q = v => { const n = parseInt(String(v).replace(/\D/g,''),10); return isFinite(n) ? n : 0; };
  r.efetivo = {equipe: ler('rdo-efet',['funcao','qtd']).map(x=>({funcao:x.funcao.trim(), qtd:q(x.qtd)})),
    terceiros: ler('rdo-terc',['nome','qtd']).map(x=>({nome:x.nome.trim(), qtd:q(x.qtd)}))};
  r.atividades = ler('rdo-ativ',['descricao','etapa','situacao','pct']).map(x=>({descricao:x.descricao.trim(), etapa:x.etapa.trim(), situacao:x.situacao||'Em andamento',
    pct: String(x.pct).trim()==='' ? '' : Math.max(0, Math.min(100, q(x.pct)))}));
  r.equipamentos = ler('rdo-equip',['nome','qtd','situacao']).map(x=>({nome:x.nome.trim(), qtd:q(x.qtd)||1, situacao:x.situacao||'Operando'}));
  document.querySelectorAll('#rdo-fotos [data-foto-leg]').forEach(i=>{ const f = r.fotos.find(x=>x.fotoId===i.dataset.fotoLeg) || r.novas.find(x=>x.fotoId===i.dataset.fotoLeg); if (f) f.legenda = i.value; });
}
function marcarSujo(){ if (!rdoSujo){ rdoSujo = true; const s = $('rdo-status'); if (s && !s.querySelector('.tag.bad')) s.insertAdjacentHTML('beforeend','<span class="tag bad">Alterações não salvas</span>'); $('rdo-compartilhar').hidden = $('rdo-imprimir').hidden = false; } }
function rdoAdd(tipo){
  lerRdoForm();
  const r = rdoEd, novo = {efet:()=>r.efetivo.equipe.push({funcao:'', qtd:''}), terc:()=>r.efetivo.terceiros.push({nome:'', qtd:''}),
    ativ:()=>r.atividades.push({descricao:'', etapa:'', situacao:'Em andamento', pct:''}), equip:()=>r.equipamentos.push({nome:'', qtd:1, situacao:'Operando'})}[tipo];
  if (!novo) return; novo(); rdoSujo = true; desenharRdo();
  const cont = {efet:'rdo-efet', terc:'rdo-terc', ativ:'rdo-ativ', equip:'rdo-equip'}[tipo];
  const linhas = $(cont).querySelectorAll('.rdo-linha'); const ult = linhas[linhas.length-1];
  if (ult){ ult.scrollIntoView({block:'center', behavior:'smooth'}); ult.querySelector('input').focus({preventScroll:true}); }
}
function rdoRm(tipo, i){
  lerRdoForm(); const r = rdoEd;
  ({efet:r.efetivo.equipe, terc:r.efetivo.terceiros, ativ:r.atividades, equip:r.equipamentos}[tipo]).splice(+i, 1);
  rdoSujo = true; desenharRdo();
}
function rdoOpcao(campo, v){ lerRdoForm(); rdoEd[campo] = rdoEd[campo]===v ? '' : v; rdoSujo = true; desenharRdo(); }
function rdoPelaChamada(){
  lerRdoForm(); const ch = efetivoDaChamada(rdoData);
  if (!ch.length){ toast(`Nenhuma presença registrada em ${fmtData(rdoData)}. Faça a chamada na aba Equipe.`); return; }
  rdoEd.efetivo.equipe = ch; rdoSujo = true; desenharRdo(); toast('Efetivo preenchido pela chamada do dia');
}
function rdoCopiar(tipo){
  lerRdoForm(); const ant = rdosObra().filter(x=>x.data<rdoData).pop(); if (!ant) return;
  if (tipo==='ativ'){
    const ja = new Set(rdoEd.atividades.map(a=>a.descricao.toLowerCase()));
    const novas = (ant.atividades||[]).filter(a=>a.situacao!=='Concluída' && !ja.has(a.descricao.toLowerCase())).map(a=>({...a, situacao:'Em andamento'}));
    rdoEd.atividades.push(...novas); toast(`${novas.length} atividade(s) copiada(s) do diário de ${fmtData(ant.data)}`);
  } else {
    const ja = new Set(rdoEd.equipamentos.map(a=>a.nome.toLowerCase()));
    const novos = (ant.equipamentos||[]).filter(a=>!ja.has(a.nome.toLowerCase())).map(a=>({...a}));
    rdoEd.equipamentos.push(...novos); toast(`${novos.length} equipamento(s) copiado(s)`);
  }
  rdoSujo = true; desenharRdo();
}
function rdoIncluirMateriais(){
  lerRdoForm();
  const mats = ativos().filter(l=>l.categoria==='material' && l.data===rdoData);
  const txt = mats.map(l=>`- ${fmtNum(l.qtd)} ${l.unidade} ${l.descricao}${l.fornecedor?` (${l.fornecedor})`:''}`).join('\n');
  rdoEd.materiais = [rdoEd.materiais.trim(), txt].filter(Boolean).join('\n'); rdoSujo = true; desenharRdo();
}
async function reduzirImagem(file, max, q){
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, falha)=>{ const i = new Image(); i.onload = () => ok(i); i.onerror = () => falha(new Error('Não foi possível ler a imagem.')); i.src = url; });
    const e = Math.min(1, max/Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth*e); c.height = Math.round(img.naturalHeight*e);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const dataUrl = c.toDataURL('image/jpeg', q);
    return {mime:'image/jpeg', base64:dataUrl.split(',')[1], preview:dataUrl, nome:file.name.replace(/\.\w+$/,'')+'.jpg'};
  } finally { URL.revokeObjectURL(url); }
}
async function rdoFotosEscolhidas(){
  const arqs = [...$('rdo-fotoIn').files]; $('rdo-fotoIn').value = '';
  if (!arqs.length) return;
  lerRdoForm();
  const livre = MAX_FOTOS - rdoEd.fotos.length - rdoEd.novas.length;
  if (arqs.length > livre) toast(`Limite de ${MAX_FOTOS} fotos por diário: ${Math.max(livre,0)} foto(s) adicionada(s).`);
  for (const f of arqs.slice(0, Math.max(livre,0))){
    if (!f.type.startsWith('image/')){ toast('Escolha apenas fotos.'); continue; }
    try { const x = await reduzirImagem(f, 1280, 0.72); rdoEd.novas.push({fotoId:uid(), ...x, legenda:''}); } catch(e){ toast(e.message); }
  }
  rdoSujo = true; desenharRdo();
}
function rdoFotoRm(fotoId){
  lerRdoForm(); const r = rdoEd;
  if (r.novas.some(f=>f.fotoId===fotoId)) r.novas = r.novas.filter(f=>f.fotoId!==fotoId);
  else { r.fotos = r.fotos.filter(f=>f.fotoId!==fotoId); r.remover.push(fotoId); }
  rdoSujo = true; desenharRdo();
}
function verFoto(fotoId){
  const f = rdoEd && ([...rdoEd.fotos, ...rdoEd.novas].find(x=>x.fotoId===fotoId)); const src = (f && f.preview) || fotoSrc(fotoId); if (!src) return;
  $('ft-titulo').textContent = (f && f.legenda) || 'Foto do diário'; $('ft-visor').innerHTML = `<img src="${src}" alt="">`; $('dlgFoto').showModal();
}
async function salvarRdo(finalizar){
  const e = $('rdo-erro');
  if (!exigeApi5(e)) return;
  lerRdoForm(); const r = rdoEd;
  if (r.horaIni && r.horaFim && r.horaFim <= r.horaIni){ e.textContent = 'O fim da jornada deve ser depois do início.'; return; }
  const atividades = r.atividades.filter(a=>a.descricao), efetivo = {equipe:r.efetivo.equipe.filter(x=>x.funcao && x.qtd>0), terceiros:r.efetivo.terceiros.filter(x=>x.nome && x.qtd>0)};
  if (finalizar && !atividades.length && !r.ocorrencias.trim()){ e.textContent = 'Para finalizar, registre ao menos uma atividade executada ou uma ocorrência.'; return; }
  if (finalizar && !confirm(`Finalizar o diário de ${fmtData(r.data)}?\n\nDepois de finalizado ele não pode mais ser alterado (somente o administrador pode reabrir).`)) return;
  e.textContent = '';
  const id = r.id || uid(), legendas = {};
  r.fotos.forEach(f=>{ legendas[f.fotoId] = f.legenda||''; });
  await enfileirar('rdo.salvar', {id, obraId:obraAtualId(), data:r.data, horaIni:r.horaIni, horaFim:r.horaFim, climaManha:r.climaManha, climaTarde:r.climaTarde, condicao:r.condicao,
    efetivo, atividades, equipamentos:r.equipamentos.filter(x=>x.nome), ocorrencias:r.ocorrencias.trim(), visitas:r.visitas.trim(), materiais:r.materiais.trim(), obs:r.obs.trim(), legendas});
  for (const fid of r.remover) await enfileirar('rdo.fotoRemover', {rdoId:id, fotoId:fid});
  for (const f of r.novas) await enfileirar('rdo.foto', {rdoId:id, fotoId:f.fotoId, mime:f.mime, base64:f.base64, legenda:f.legenda||''});
  if (finalizar) await enfileirar('rdo.finalizar', {id});
  rdoSujo = false; carregarRdo(r.data); renderRdo(); renderPainel();
  toast((finalizar ? `Diário de ${fmtData(r.data)} finalizado` : 'Rascunho do diário salvo') + (navigator.onLine ? '' : ' (será enviado quando houver internet)'));
  sincronizar();
}
async function marcarCiente(){
  const salvo = rdoDe(rdoData); if (!salvo || !exigeApi5()) return;
  await enfileirar('rdo.ciente', {id:salvo.id, comentario:$('rdo-cienteTxt').value.trim()});
  $('rdo-cienteTxt').value = ''; renderRdo(); renderPainel(); toast('Ciente registrado'); sincronizar();
}
function pedirReabrir(){
  const salvo = rdoDe(rdoData); if (!salvo) return;
  $('ra-info').textContent = `Diário nº ${numRdo(salvo)} de ${fmtData(salvo.data)}. Ao reabrir, o "ciente" do proprietário é apagado e o diário volta a ser rascunho.`;
  $('ra-motivo').value = ''; $('ra-erro').textContent = ''; $('dlgReabrir').showModal();
}
async function confirmarReabrir(){
  const salvo = rdoDe(rdoData), motivo = $('ra-motivo').value.trim();
  if (motivo.length < 3){ $('ra-erro').textContent = 'Informe o motivo.'; return; }
  await enfileirar('rdo.reabrir', {id:salvo.id, motivo}); $('dlgReabrir').close();
  renderRdo(); renderPainel(); toast('Diário reaberto'); sincronizar();
}
function renderRdoLista(){
  const mes = $('rdo-mes').value || rdoData.slice(0,7); $('rdo-mes').value = mes;
  const L = rdosObra().filter(r=>r.data.startsWith(mes)).reverse();
  $('rdo-lista').innerHTML = L.length ? L.map(r=>`<tr class="clicavel" data-rdo-abrir="${r.data}"><td>${numRdo(r)}</td><td><b>${fmtData(r.data)}</b> <span class="muted">${esc(DIA_SEM(r.data).slice(0,3))}</span></td>
    <td>${ICL(r.climaManha)||'—'} ${ICL(r.climaTarde)}</td><td class="n">${totalEfetivo(r)}</td><td class="n">${(r.atividades||[]).length}</td><td class="n">${(r.fotos||[]).length}</td>
    <td>${tagRdo(r)}${r._pend?' <span class="tag">⏳</span>':''}</td></tr>`).join('')
    : `<tr><td colspan="7" class="muted">Nenhum diário em ${fmtMes(mes)}.</td></tr>`;
  rotular($('rdo-lista'));
  const falta = podeRdo() ? diasSemDiario() : [];
  $('rdo-semDiario').innerHTML = falta.length ? `<div class="alerta alerta-aviso" style="margin-bottom:12px">Dias com equipe trabalhando e sem diário:
    <div class="rdo-sem" style="margin-top:8px">${falta.slice(0,12).map(d=>`<button class="btn sm" type="button" data-rdo-abrir="${d}">${fmtData(d).slice(0,5)}</button>`).join('')}</div></div>` : '';
}

/* ---------- compartilhar (WhatsApp) e imprimir / PDF ---------- */
function rdoAtualParaTexto(){ lerRdoForm(); const salvo = rdoDe(rdoData); return {...(salvo||{}), ...rdoEd, status:(salvo||{}).status||'rascunho', finalizadoPor:(salvo||{}).finalizadoPor, finalizadoEm:(salvo||{}).finalizadoEm}; }
function textoRdo(r){
  const o = obraAtual(), salvo = rdoDe(r.data), n = salvo ? ` nº ${numRdo(salvo)}` : '';
  const ef = r.efetivo||{}, eq = (ef.equipe||[]).filter(x=>x.funcao&&x.qtd), te = (ef.terceiros||[]).filter(x=>x.nome&&x.qtd);
  const tot = eq.reduce((s,x)=>s+(+x.qtd),0) + te.reduce((s,x)=>s+(+x.qtd),0);
  const L = [`*Diário de Obra${n} — ${o.nome}*`, `📅 ${DIA_SEM(r.data)}, ${fmtData(r.data)}${r.horaIni?` · ${r.horaIni}–${r.horaFim||''}`:''}`];
  if (r.climaManha || r.climaTarde || r.condicao) L.push(`🌤️ Manhã: ${r.climaManha||'—'} · Tarde: ${r.climaTarde||'—'}${r.condicao?` · ${r.condicao}`:''}`);
  if (tot) L.push(`👷 Efetivo: ${tot}${eq.length?` (${eq.map(x=>`${x.qtd} ${x.funcao}`).join(', ')})`:''}${te.length?` + terceiros: ${te.map(x=>`${x.nome} (${x.qtd})`).join(', ')}`:''}`);
  const at = (r.atividades||[]).filter(a=>a.descricao);
  if (at.length){ L.push('', '✅ *Atividades*'); at.forEach(a=>L.push(`• ${a.descricao}${a.etapa?` (${a.etapa})`:''} — ${a.situacao}${a.pct!==''&&a.pct!=null?` ${a.pct}%`:''}`)); }
  const eqp = (r.equipamentos||[]).filter(x=>x.nome);
  if (eqp.length) L.push('', `🚜 *Equipamentos:* ${eqp.map(x=>`${x.nome} (${x.qtd}) ${x.situacao!=='Operando'?'— '+x.situacao:''}`.trim()).join('; ')}`);
  [['⚠️ *Ocorrências*','ocorrencias'],['📦 *Materiais recebidos*','materiais'],['👥 *Visitas*','visitas'],['📝 *Observações*','obs']].forEach(([t,k])=>{ if ((r[k]||'').trim()) L.push('', t, r[k].trim()); });
  const nf = (r.fotos||[]).length + (r.novas||[]).length; if (nf) L.push('', `📷 ${nf} foto(s) registrada(s) no diário`);
  L.push('', r.status==='finalizado' ? `Responsável: ${nomeUsuario(r.finalizadoPor)||S.usuario.nome} · finalizado em ${fmtDataHora(r.finalizadoEm)}` : `Registrado por ${S.usuario.nome} (rascunho)`);
  return L.join('\n');
}
async function compartilharRdo(){
  const txt = textoRdo(rdoAtualParaTexto());
  if (navigator.share){ try { await navigator.share({title:'Diário de obra', text:txt}); return; } catch(e){ if (e && e.name==='AbortError') return; } }
  try { await navigator.clipboard.writeText(txt); toast('Texto do diário copiado. Abrindo o WhatsApp…'); } catch(e){ /* sem área de transferência */ }
  window.open('https://wa.me/?text=' + encodeURIComponent(txt), '_blank', 'noopener');
}
/* =====================================================================
   PDF COM PAPEL TIMBRADO KMJ (v1.6)
   • Diário de obra (RDO) e Relatório da obra viram um arquivo PDF de verdade,
     com o timbrado da KMJ Engenharia em todas as páginas.
   ===================================================================== */
const PDF_COR = {navy:[29,52,97], ouro:[176,141,62], txt:[27,31,39], mut:[94,101,112], linha:[208,213,220], claro:[236,240,246], zebra:[247,248,250], branco:[255,255,255]};
const PDF_A = {x0:20, x1:189, y0:41, y1:268};   // área livre do timbrado (mm)
let PDF_ATUAL = null;
/** As fontes padrão do PDF só têm o alfabeto latino: troca símbolos que não existem nelas. */
const pdfTxt = v => String(v==null ? '' : v).replace(/→/g,'->').replace(/²/g,'2').replace(/³/g,'3').replace(/½/g,'1/2').replace(/[✓✔]/g,'ok')
  .replace(/[^\n\x20-\x7E\xA0-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20AC]/g,'');

function novoPdf(titulo){
  if (!window.jspdf || !window.jspdf.jsPDF) throw new Error('O gerador de PDF não carregou. Feche e abra o aplicativo de novo.');
  const doc = new window.jspdf.jsPDF({unit:'mm', format:'a4', compress:true});
  doc.setProperties({title:titulo, subject:titulo, creator:'KMJ - Obras — KMJ Engenharia', author:S.usuario.nome});
  const W = PDF_A.x1 - PDF_A.x0;
  const P = {doc, y:PDF_A.y0, W};
  const fundo = () => { try { doc.addImage(TIMBRADO_KMJ, 'JPEG', 0, 0, 210, 297, 'timbradoKMJ', 'FAST'); } catch(e){ /* sem timbrado, segue */ } };
  fundo();
  P.novaPagina = () => { doc.addPage(); fundo(); P.y = PDF_A.y0; };
  P.espaco = h => { if (P.y + h > PDF_A.y1) { P.novaPagina(); return true; } return false; };
  P.fonte = (tam, estilo, cor) => { doc.setFont('helvetica', estilo||'normal'); doc.setFontSize(tam); doc.setTextColor(...(cor||PDF_COR.txt)); };
  P.linhas = (t, larg, tam, vazio) => { doc.setFontSize(tam); return doc.splitTextToSize(pdfTxt(t==null||t==='' ? (vazio==null ? '—' : vazio) : t), larg); };
  P.titulo = (t, sub) => {
    P.fonte(15,'bold',PDF_COR.navy); doc.text(pdfTxt(t), 105, P.y, {align:'center'}); P.y += 6;
    if (sub){ P.fonte(10,'normal',PDF_COR.mut); doc.text(pdfTxt(sub), 105, P.y, {align:'center'}); P.y += 4.5; }
    doc.setDrawColor(...PDF_COR.ouro); doc.setLineWidth(0.7); doc.line(80, P.y, 130, P.y); P.y += 6;
  };
  P.secao = (t, minimo) => {
    P.espaco(minimo || 16);
    doc.setFillColor(...PDF_COR.navy); doc.rect(PDF_A.x0, P.y, W, 6.6, 'F');
    doc.setFillColor(...PDF_COR.ouro); doc.rect(PDF_A.x0, P.y, 1.8, 6.6, 'F');
    P.fonte(9.2,'bold',PDF_COR.branco); doc.text(pdfTxt(t).toUpperCase(), PDF_A.x0 + 4.5, P.y + 4.55);
    P.y += 9;
  };
  P.paragrafo = (t, tam) => {
    const ls = P.linhas(t, W, tam||9.5); P.fonte(tam||9.5);
    ls.forEach(l=>{ P.espaco(4.7); doc.text(l, PDF_A.x0, P.y + 3.4); P.y += 4.7; });
    P.y += 2;
  };
  /** Pares rótulo/valor em 2 colunas (ou 1, se larga). */
  P.campos = (pares, cols) => {
    cols = cols || 2; const cw = (W - (cols-1)*6) / cols;
    for (let i=0; i<pares.length; i+=cols){
      const lin = pares.slice(i, i+cols);
      const alt = Math.max(...lin.map(([,v])=>P.linhas(v, cw, 10).length)) * 4.6 + 4.6;
      P.espaco(alt);
      lin.forEach(([r,v],k)=>{ const x = PDF_A.x0 + k*(cw+6);
        P.fonte(7.6,'normal',PDF_COR.mut); doc.text(pdfTxt(r).toUpperCase(), x, P.y + 2.8);
        P.fonte(10,'bold',PDF_COR.txt); doc.text(P.linhas(v, cw, 10), x, P.y + 7); });
      P.y += alt + 1.2;
    }
    P.y += 1;
  };
  /** Tabela com quebra de linha e cabeçalho repetido em cada página. cols: [{t, w (fração), a:'r'|'c'}] */
  P.tabela = (cols, linhas, opt) => {
    opt = opt || {};
    const ws = cols.map(c=>c.w * W), pad = 1.8, tam = opt.tam || 8.8, lh = tam * 0.43;
    const desenhaCab = () => {
      const hl = Math.max(...cols.map((c,i)=>P.linhas(c.t, ws[i]-2*pad, tam).length));
      const h = hl*lh + 3.4;
      doc.setFillColor(...PDF_COR.claro); doc.rect(PDF_A.x0, P.y, W, h, 'F');
      P.fonte(tam,'bold',PDF_COR.navy);
      let x = PDF_A.x0;
      cols.forEach((c,i)=>{ const tx = c.a==='r' ? x+ws[i]-pad : c.a==='c' ? x+ws[i]/2 : x+pad;
        doc.text(P.linhas(c.t, ws[i]-2*pad, tam), tx, P.y + 2.2 + lh*0.8, {align: c.a==='r'?'right':c.a==='c'?'center':'left'}); x += ws[i]; });
      P.y += h;
    };
    P.espaco(14); desenhaCab();
    if (!linhas.length){ P.fonte(tam,'italic',PDF_COR.mut); doc.text(pdfTxt(opt.vazio || 'Nenhum registro.'), PDF_A.x0 + pad, P.y + 4.4); P.y += 7; P.y += 2; return; }
    linhas.forEach((ln, idx)=>{
      const tot = ln._total;
      const cel = cols.map((c,i)=>P.linhas(ln[i], ws[i]-2*pad, tam, tot ? '' : null));
      const h = Math.max(...cel.map(c=>c.length))*lh + 3;
      if (P.espaco(h)) desenhaCab();
      if (tot){ doc.setFillColor(...PDF_COR.claro); doc.rect(PDF_A.x0, P.y, W, h, 'F'); }
      else if (idx % 2) { doc.setFillColor(...PDF_COR.zebra); doc.rect(PDF_A.x0, P.y, W, h, 'F'); }
      P.fonte(tam, tot ? 'bold' : 'normal', PDF_COR.txt);
      let x = PDF_A.x0;
      cols.forEach((c,i)=>{ const tx = c.a==='r' ? x+ws[i]-pad : c.a==='c' ? x+ws[i]/2 : x+pad;
        doc.text(cel[i], tx, P.y + 1.6 + lh*0.8, {align: c.a==='r'?'right':c.a==='c'?'center':'left'}); x += ws[i]; });
      doc.setDrawColor(...PDF_COR.linha); doc.setLineWidth(0.15); doc.line(PDF_A.x0, P.y + h, PDF_A.x1, P.y + h);
      P.y += h;
    });
    P.y += 3;
  };
  P.assinaturas = (a, b) => {
    P.espaco(30); P.y += 16;
    const cw = (W - 20) / 2;
    [a, b].forEach((t,k)=>{ if (!t) return; const x = PDF_A.x0 + k*(cw+20);
      doc.setDrawColor(...PDF_COR.txt); doc.setLineWidth(0.3); doc.line(x, P.y, x+cw, P.y);
      P.fonte(8.6,'normal',PDF_COR.txt); doc.text(P.linhas(t, cw, 8.6), x + cw/2, P.y + 4, {align:'center'}); });
    P.y += 12;
  };
  P.fechar = rodape => {
    const n = doc.getNumberOfPages();
    for (let i=1; i<=n; i++){ doc.setPage(i); P.fonte(7.3,'normal',PDF_COR.mut);
      doc.text(pdfTxt(`${rodape} · página ${i} de ${n}`), 105, 281.5, {align:'center'}); }
    return doc;
  };
  return P;
}

/** Abre a janela com Baixar / Abrir / Compartilhar o PDF gerado. */
function entregarPdf(doc, nome){
  if (PDF_ATUAL && PDF_ATUAL.url) URL.revokeObjectURL(PDF_ATUAL.url);
  const blob = doc.output('blob'), url = URL.createObjectURL(blob);
  let file = null; try { file = new File([blob], nome, {type:'application/pdf'}); } catch(e){ /* navegador antigo */ }
  PDF_ATUAL = {url, file, nome, blob};
  $('pdf-nome').textContent = nome;
  $('pdf-tam').textContent = `${Math.max(1, Math.round(blob.size/1024))} KB · ${doc.getNumberOfPages()} página(s)`;
  $('pdf-baixar').href = url; $('pdf-baixar').download = nome;
  $('pdf-compartilhar').hidden = !(file && navigator.canShare && navigator.canShare({files:[file]}));
  $('dlgPdf').showModal();
}
async function compartilharPdf(){
  if (!PDF_ATUAL || !PDF_ATUAL.file) return;
  try { await navigator.share({files:[PDF_ATUAL.file], title:PDF_ATUAL.nome}); }
  catch(e){ if (!e || e.name!=='AbortError') toast('Não foi possível compartilhar. Use "Baixar PDF" e envie o arquivo.'); }
}
const nomeArq = s => String(s||'').replace(/[\\/:*?"<>|#%]+/g,' ').replace(/\s+/g,' ').trim().slice(0,60);
function carregarImg(src){ return new Promise(ok=>{ const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = src; }); }

/* ---------- PDF do diário de obra ---------- */
async function gerarPdfRdo(){
  const r = rdoAtualParaTexto(), o = obraAtual(), salvo = rdoDe(r.data);
  const fotos = [...(r.fotos||[]).map(f=>({...f})), ...(r.novas||[]).map(f=>({...f, src:f.preview}))];
  if (fotos.some(f=>!f.src && !fotoSrc(f.fotoId))){ toast('Preparando as fotos…'); await carregarFotosFaltando(); }
  fotos.forEach(f=>{ f.src = f.src || fotoSrc(f.fotoId); });
  let P;
  try { P = novoPdf('Relatório Diário de Obra'); } catch(e){ toast(e.message); return; }
  const doc = P.doc, n = salvo ? numRdo(salvo) : null;
  P.titulo('RELATÓRIO DIÁRIO DE OBRA', `${n ? `Nº ${String(n).padStart(3,'0')} — ` : ''}${DIA_SEM(r.data)}, ${fmtData(r.data)}`);
  P.campos([['Obra', o.nome], ['Local', o.cidade], ['Contratante', o.prop], ['Responsável técnico', o.eng]]);
  P.secao('Jornada e condições');
  P.campos([['Jornada', r.horaIni ? `${r.horaIni} às ${r.horaFim||'—'}` : '—'], ['Condição de trabalho', r.condicao],
    ['Tempo pela manhã', r.climaManha], ['Tempo à tarde', r.climaTarde],
    ['Situação do diário', r.status==='finalizado' ? `Finalizado em ${fmtDataHora(r.finalizadoEm)}` : 'Rascunho (não finalizado)'],
    ['Registrado por', r.status==='finalizado' ? (nomeUsuario(r.finalizadoPor) || S.usuario.nome) : S.usuario.nome]]);
  const ef = r.efetivo||{}, eq = (ef.equipe||[]).filter(x=>x.funcao&&x.qtd), te = (ef.terceiros||[]).filter(x=>x.nome&&x.qtd);
  const totEf = eq.reduce((s,x)=>s+(+x.qtd),0) + te.reduce((s,x)=>s+(+x.qtd),0);
  P.secao('Efetivo (mão de obra no dia)');
  const lEf = [...eq.map(x=>[x.funcao, 'Própria', String(x.qtd)]), ...te.map(x=>[x.nome, 'Terceirizada', String(x.qtd)])];
  if (lEf.length) lEf.push(Object.assign(['Total de pessoas', '', String(totEf)], {_total:true}));
  P.tabela([{t:'Função / empresa', w:.6}, {t:'Tipo', w:.22}, {t:'Pessoas', w:.18, a:'r'}], lEf, {vazio:'Efetivo não informado.'});
  P.secao('Atividades executadas');
  P.tabela([{t:'Atividade', w:.47}, {t:'Etapa', w:.2}, {t:'Situação', w:.2}, {t:'% feito', w:.13, a:'r'}],
    (r.atividades||[]).filter(a=>a.descricao).map(a=>[a.descricao, a.etapa||'—', a.situacao, a.pct===''||a.pct==null ? '—' : a.pct+'%']), {vazio:'Nenhuma atividade registrada.'});
  const eqp = (r.equipamentos||[]).filter(x=>x.nome);
  if (eqp.length){ P.secao('Equipamentos'); P.tabela([{t:'Equipamento', w:.6}, {t:'Qtd.', w:.15, a:'r'}, {t:'Situação', w:.25}], eqp.map(x=>[x.nome, String(x.qtd), x.situacao])); }
  [['Ocorrências','ocorrencias'],['Materiais recebidos','materiais'],['Visitas e fiscalização','visitas'],['Observações','obs']].forEach(([t,k])=>{
    if ((r[k]||'').trim()){ P.secao(t); P.paragrafo(r[k].trim()); } });
  if (r.ciente){ P.secao('Ciente do proprietário'); P.paragrafo(`${r.ciente.nome} em ${fmtDataHora(r.ciente.em)}${r.ciente.comentario ? `: ${r.ciente.comentario}` : ''}`); }
  if (fotos.length){
    const gap = 6, bw = (P.W - gap)/2, bh = bw*0.72;
    P.secao(`Registro fotográfico (${fotos.length})`, bh + 22);
    for (let i=0; i<fotos.length; i+=2){
      const par = fotos.slice(i, i+2);
      const capH = Math.max(...par.map(f=>P.linhas(f.legenda||'', bw, 8.4).length))*3.8 + 3;
      P.espaco(bh + capH + 3);
      for (let k=0; k<par.length; k++){
        const f = par[k], x = PDF_A.x0 + k*(bw+gap);
        doc.setFillColor(...PDF_COR.claro); doc.rect(x, P.y, bw, bh, 'F');
        const img = f.src ? await carregarImg(f.src) : null;
        if (img){ const esc_ = Math.min(bw/img.naturalWidth, bh/img.naturalHeight), w = img.naturalWidth*esc_, h = img.naturalHeight*esc_;
          try { doc.addImage(f.src, 'JPEG', x+(bw-w)/2, P.y+(bh-h)/2, w, h, undefined, 'FAST'); } catch(e){ /* formato não suportado */ } }
        else { P.fonte(8.4,'italic',PDF_COR.mut); doc.text(pdfTxt('Foto disponível no Drive'), x + bw/2, P.y + bh/2, {align:'center'}); }
        P.fonte(8.4,'normal',PDF_COR.txt); doc.text(P.linhas(`Foto ${i+k+1}${f.legenda ? ' — ' + f.legenda : ''}`, bw, 8.4), x, P.y + bh + 3.6);
      }
      P.y += bh + capH + 3;
    }
  }
  P.assinaturas(`Responsável técnico${o.eng ? '\n' + o.eng : ''}`, `Contratante / fiscalização${o.prop ? '\n' + o.prop : ''}`);
  P.fechar(`Diário de obra${n ? ` nº ${n}` : ''} · ${o.nome} · gerado em ${new Date().toLocaleString('pt-BR')} por ${S.usuario.nome}`);
  entregarPdf(doc, `RDO ${n ? String(n).padStart(3,'0') + ' - ' : ''}${r.data} - ${nomeArq(o.nome)}.pdf`);
}

/* ---------- PDF do relatório da obra (contrato, custos, pendências, equipe e diários) ---------- */
function gerarPdfObra(){
  const o = obraAtual(); if (!o) return;
  let P;
  try { P = novoPdf('Relatório da obra'); } catch(e){ toast(e.message); return; }
  const doc = P.doc, todos = ativos(), virt = diariasVirtuais(o.id), t = totais(todos.concat(virt)), eqT = equipeTotais(o.id), an = analise(o, t, eqT);
  const pc = (v, b) => b > 0 ? pct(v/b) : '—';
  P.titulo('RELATÓRIO DA OBRA', `Situação em ${fmtData(hojeIso())}`);
  P.campos([['Obra', o.nome], ['Local', o.cidade], ['Contratante', o.prop], ['Responsável técnico', o.eng],
    ['Início', fmtData(o.ini) || '—'], ['Término previsto', fmtData(o.fim) || '—']]);
  P.secao('Contrato');
  if (an.contrato > 0){
    P.campos([['Valor do contrato', fmtBRL(an.contrato)], ['Recebido do cliente', `${fmtBRL(t.cliente)} (${pct(an.pctRecebido)})`],
      ['A receber', fmtBRL(Math.max(0, an.aReceber))], ['Custo total da obra', `${fmtBRL(t.custoTotal)} (${pct(t.custoTotal/an.contrato)} do contrato)`]]);
  } else P.campos([['Valor do contrato', 'Não cadastrado'], ['Recebido do cliente', fmtBRL(t.cliente)]]);
  P.secao('Composição do custo');
  const lc = [['Mão de Obra (paga, inclui diárias pagas)', t.mo], ['Material', t.material], ['Custos dia a dia', t.dia], ['Salário', t.salario],
    [`Valor a pagar${t.diarias ? ` (inclui ${fmtBRL(t.diarias)} de diárias não pagas)` : ''}`, t.apagar]].map(([n,v])=>[n, fmtBRL(v), pc(v, t.custoTotal)]);
  lc.push(Object.assign(['CUSTO TOTAL DA OBRA', fmtBRL(t.custoTotal), t.custoTotal ? '100%' : '—'], {_total:true}));
  P.tabela([{t:'Item', w:.62}, {t:'Valor', w:.22, a:'r'}, {t:'% do custo', w:.16, a:'r'}], lc);
  P.secao('Valores a pagar pendentes');
  const pend = todos.filter(ehPendente).concat(virt).sort((a,b)=>(a.venc||'9999').localeCompare(b.venc||'9999'));
  const lp = pend.map(l=>[l.venc ? fmtData(l.venc) : 'sem data', l.descricao, l.fornecedor||'—', fmtBRL(l.total)]);
  if (lp.length) lp.push(Object.assign(['', 'Total pendente', '', fmtBRL(t.pend)], {_total:true}));
  P.tabela([{t:'Vencimento', w:.15}, {t:'Descrição', w:.45}, {t:'Beneficiário', w:.22}, {t:'Valor', w:.18, a:'r'}], lp, {vazio:'Nenhum pagamento pendente.'});
  if (an.temOrc){
    P.secao('Orçamento × realizado');
    const lo = an.porCat.map(c=>[CATS[c.k].nome, fmtBRL(c.prev), fmtBRL(c.real), c.pct==null ? '—' : pct(c.pct), fmtBRL(c.prev - c.real)]);
    lo.push(Object.assign(['Total (inclui valor a pagar)', fmtBRL(an.orcTotal), fmtBRL(t.custoTotal), pct(an.pctOrc), fmtBRL(an.saldoOrc)], {_total:true}));
    P.tabela([{t:'Categoria', w:.28}, {t:'Previsto', w:.19, a:'r'}, {t:'Realizado', w:.19, a:'r'}, {t:'% usado', w:.13, a:'r'}, {t:'Saldo', w:.21, a:'r'}], lo);
  }
  if (an.pctPrazo != null || an.area > 0){
    P.secao('Prazo e indicadores');
    const pr = [];
    if (an.pctPrazo != null){ pr.push(['Prazo decorrido', `${pct(an.pctPrazo)} (${an.diasRestantes>=0 ? `faltam ${an.diasRestantes} dia(s)` : `encerrado há ${-an.diasRestantes} dia(s)`})`]);
      if (an.temOrc) pr.push(['Orçamento consumido', pct(an.pctOrc)]); }
    if (an.area > 0){ pr.push(['Área', `${fmtNum(an.area)} m²`], ['Custo total por m²', fmtBRL(an.custoM2)]); }
    P.campos(pr);
  }
  const F = S.func.filter(f=>f.obraId===o.id), Pr = S.presencas.filter(p=>p.obraId===o.id && +p.fracao>0);
  if (F.length){
    P.secao('Equipe');
    const lf = F.slice().sort((a,b)=>a.nome.localeCompare(b.nome,'pt-BR')).map(f=>{ const ps = Pr.filter(p=>p.funcId===f.id);
      const pago = ps.filter(p=>p.lancId).reduce((s,p)=>s+valorDia(p),0), ap = ps.filter(p=>!p.lancId).reduce((s,p)=>s+valorDia(p),0);
      return [f.nome + (f.ativo===false ? ' (inativo)' : ''), f.funcao||'—', fmtNum(ps.reduce((s,p)=>s+(+p.fracao),0)), fmtBRL(pago), fmtBRL(ap)]; });
    lf.push(Object.assign(['Total', '', fmtNum(eqT.dias), fmtBRL(eqT.pago), fmtBRL(eqT.aPagar)], {_total:true}));
    P.tabela([{t:'Funcionário', w:.3}, {t:'Função', w:.2}, {t:'Dias trab.', w:.14, a:'r'}, {t:'Lançado p/ pagamento', w:.19, a:'r'}, {t:'Ainda a pagar', w:.17, a:'r'}], lf);
  }
  const rd = rdosObra();
  if (rd.length){
    P.secao('Diário de obra');
    const fin = rd.filter(r=>r.status==='finalizado').length, falta = diasSemDiario();
    P.campos([['Diários registrados', `${rd.length} (${fin} finalizado(s))`], ['Dias com equipe e sem diário', falta.length ? `${falta.length}` : 'Nenhum']]);
    P.tabela([{t:'Nº', w:.08, a:'r'}, {t:'Data', w:.14}, {t:'Tempo (manhã / tarde)', w:.24}, {t:'Efetivo', w:.1, a:'r'}, {t:'Principais atividades', w:.44}],
      rd.slice(-12).reverse().map(r=>[String(numRdo(r)), fmtData(r.data), `${r.climaManha||'—'} / ${r.climaTarde||'—'}`, String(totalEfetivo(r)),
        (r.atividades||[]).filter(a=>a.descricao).slice(0,3).map(a=>a.descricao + (a.pct!==''&&a.pct!=null ? ` (${a.pct}%)` : '')).join('; ') || '—']), {tam:8.2});
    if (rd.length > 12) P.paragrafo(`Mostrando os 12 diários mais recentes de ${rd.length}.`, 8);
  }
  const al = an.alertas.filter(x=>x.nivel!=='ok');
  if (al.length){ P.secao('Pontos de atenção'); al.forEach(x=>P.paragrafo('• ' + x.texto, 9)); }
  P.assinaturas(`Responsável técnico${o.eng ? '\n' + o.eng : ''}`, '');
  P.fechar(`Relatório da obra · ${o.nome} · gerado em ${new Date().toLocaleString('pt-BR')} por ${S.usuario.nome}`);
  entregarPdf(doc, `Relatório da obra - ${nomeArq(o.nome)} - ${hojeIso()}.pdf`);
}

/** Aba "Diário de Obra" do Excel: uma linha por diário. */
function abaRdo(info, rdos){
  const W = {border:BORDA, alignment:{wrapText:true, vertical:'top'}};
  const cW = v => cT(v, W);
  const cab = ['Nº','Data','Dia','Jornada','Tempo manhã','Tempo tarde','Condição','Efetivo próprio','Terceiros','Total de pessoas','Atividades executadas','Equipamentos',
    'Ocorrências','Materiais recebidos','Visitas','Observações','Fotos','Situação','Finalizado por','Ciente do proprietário'];
  const M = [[cT('DIÁRIO DE OBRA (RDO)',XS.title)], [cT(info,XS.info)], [], cab.map(h=>cT(h,XS.head))];
  const R = rdos.slice().sort((a,b)=>a.data.localeCompare(b.data));
  R.forEach((r,i)=>{
    const ef = r.efetivo||{}, eq = ef.equipe||[], te = ef.terceiros||[];
    M.push([cN(i+1), cD(r.data), cW(DIA_SEM(r.data)), cW(r.horaIni?`${r.horaIni} às ${r.horaFim||''}`:''), cW(r.climaManha), cW(r.climaTarde), cW(r.condicao),
      cW(eq.map(x=>`${x.qtd} ${x.funcao}`).join('\n')), cW(te.map(x=>`${x.nome} (${x.qtd})`).join('\n')), cN(totalEfetivo(r)),
      cW((r.atividades||[]).map(a=>`• ${a.descricao}${a.etapa?` (${a.etapa})`:''} — ${a.situacao}${a.pct!==''&&a.pct!=null?` ${a.pct}%`:''}`).join('\n')),
      cW((r.equipamentos||[]).map(x=>`${x.nome} (${x.qtd}) — ${x.situacao}`).join('\n')),
      cW(r.ocorrencias), cW(r.materiais), cW(r.visitas), cW(r.obs), cN((r.fotos||[]).length),
      cW(r.status==='finalizado'?'Finalizado':'Rascunho'), cW(r.status==='finalizado'?`${nomeUsuario(r.finalizadoPor)} — ${fmtDataHora(r.finalizadoEm)}`:''),
      cW(r.ciente?`${r.ciente.nome} — ${fmtDataHora(r.ciente.em)}${r.ciente.comentario?`: ${r.ciente.comentario}`:''}`:'')]);
  });
  const ws = montarAba(M,[5,11,13,13,12,12,14,22,22,9,48,30,36,30,24,30,7,11,24,30],[{s:{r:0,c:0},e:{r:0,c:9}},{s:{r:1,c:0},e:{r:1,c:9}}]);
  if (R.length) ws['!autofilter'] = {ref:`A4:${colL(cab.length-1)}${M.length}`};
  return ws;
}

/* ---------- exclusão de obra (administrador, requer internet) ---------- */
let excluindo = null;
function abrirExclusao(id, nome, info){
  excluindo = {id, nome}; $('ex-nome').textContent = nome; $('ex-info').textContent = info || ''; $('ex-conf').value = ''; $('ex-erro').textContent = ''; $('ex-ok').disabled = true;
  $('dlgExcluir').showModal(); $('ex-conf').focus();
}
async function confirmarExclusao(){
  if (!excluindo) return;
  if (BASE && (BASE.api||1) < 4){ $('ex-erro').textContent = 'O servidor ainda não exclui obras. Conclua a Parte 1 da atualização (Google).'; return; }
  $('ex-ok').disabled = true; $('ex-erro').textContent = 'Excluindo…';
  try {
    await api('obraStatus', {id:excluindo.id, acao:'excluir', confirmacao:$('ex-conf').value});
    $('dlgExcluir').close(); toast(`Obra "${excluindo.nome}" excluída. Ela pode ser restaurada no painel do administrador.`);
    const eraAtual = obraAtualId()===excluindo.id; excluindo = null;
    await sincronizar(true);
    if (eraAtual) irInicio(); else if (location.hash==='#/admin') carregarObrasAdmin();
  } catch(e){ $('ex-erro').textContent = e instanceof ErroRede ? 'Sem conexão. Excluir uma obra requer internet.' : e.message; $('ex-ok').disabled = false; }
}

/* ---------- ações ---------- */
async function acao(act, id){
  const l = S.lanc.find(x=>x.id===id);
  if (act==='edit' && l && podeEditar(l)){ preencherForm(l, true); editingId=id; $('formTitulo').textContent='Editando lançamento'; $('btnSalvar').textContent='Atualizar'; $('btnCancelar').hidden=false; abrirTab('lancar'); window.scrollTo({top:0,behavior:'smooth'}); }
  if (act==='dup' && l){ limparForm(false); preencherForm({...l, data:hojeIso(), mesRef:mesRefDe(hojeIso())}); abrirTab('lancar'); window.scrollTo({top:0,behavior:'smooth'}); toast('Cópia carregada no formulário — revise e salve'); }
  if (act==='cancel' && l && podeEditar(l)){ cancelandoId=id; $('cn-info').textContent=`${fmtData(l.data)} — ${l.descricao} — ${fmtBRL(l.total)}`; $('cn-motivo').value=''; $('cn-erro').textContent=''; $('dlgCancelar').showModal(); }
  if (act==='comp') verComprovante(id);
  if (act==='pagar' && l){
    const aPrazo = l.categoria!=='apagar';
    pagandoId=id; $('pg-info').textContent = aPrazo
      ? `${CATS[l.categoria].nome}: ${l.descricao} — ${fmtBRL(l.total)} (previsto para ${fmtData(l.venc)}). Informe quando e como foi pago.`
      : `${l.descricao} — ${fmtBRL(l.total)} (venc. ${fmtData(l.venc)})`;
    $('pg-cat').closest('.fld').hidden = aPrazo;
    $('pg-cat').selectedIndex = 0; $('pg-data').value = hojeIso(); $('pg-sub').value='';
    $('pg-forma').value = (l.forma && l.forma!==FORMA_PEND) ? l.forma : $('pg-forma').options[0].value;
    $('pg-subWrap').hidden = true; $('dlgPago').showModal();
  }
  if (act==='delper' && confirm('Remover este período?')){ await enfileirar('periodo.excluir', {id}); renderObra(); sincronizar(); }
  if (act==='resetSenha') resetSenhaUsuario(id);
  if (act==='encerrar') encerrarSessoes(id);
  if (act==='editUser') editarUsuario(id);
  if (act==='editFunc') editarFunc(id);
  if (act==='ativoFunc') alternarAtivoFunc(id);
  if (act==='obAbrir') irObra(id);
  if (act==='obArquivar') statusObra(id, 'arquivar');
  if (act==='obReativar') statusObra(id, 'reativar');
  if (act==='obExcluir') statusObra(id, 'excluir');
  if (act==='obRestaurar') statusObra(id, 'restaurar');
}
async function confirmarCancelamento(){
  const motivo = $('cn-motivo').value.trim();
  if (motivo.length < 3){ $('cn-erro').textContent = 'Informe o motivo.'; return; }
  await enfileirar('lanc.cancelar', {id:cancelandoId, motivo});
  $('dlgCancelar').close(); renderObra(); toast('Lançamento cancelado'); sincronizar();
}
async function confirmarPago(){
  const l = S.lanc.find(x=>x.id===pagandoId); if (!l) return;
  const cat=$('pg-cat').value, data=$('pg-data').value;
  if (!data){ alert('Informe a data do pagamento.'); return; }
  if (l.categoria!=='apagar'){
    await enfileirar('lanc.pagar', {id:pagandoId, data, forma:$('pg-forma').value});
    $('dlgPago').close(); renderObra(); toast(`Pagamento registrado (${$('pg-forma').value})`); sincronizar(); return;
  }
  if (cat==='dia' && !$('pg-sub').value){ alert('Selecione a subcategoria.'); return; }
  await enfileirar('lanc.pagar', {id:pagandoId, categoria:cat, data, forma:$('pg-forma').value, subcat:cat==='dia'?$('pg-sub').value:''});
  $('dlgPago').close(); renderObra(); toast(`Pagamento registrado em ${CATS[cat].nome}`); sincronizar();
}
function abrirTab(t, semRolar){
  if (abaAtual==='rdo' && t!=='rdo') lerRdoForm();
  abaAtual = t;
  document.querySelectorAll('#view-obra nav [data-tab]').forEach(b=>{ const on = b.dataset.tab===t; b.classList.toggle('on', on); if (on) b.setAttribute('aria-current','page'); else b.removeAttribute('aria-current'); });
  $('btnMais').classList.toggle('on', ['resumo','lista','hist','obra','lancar'].includes(t));
  document.querySelectorAll('section.tab').forEach(s=>s.classList.toggle('on', s.id==='tab-'+t));
  if (!semRolar) window.scrollTo(0,0);
  if (t==='resumo') renderResumo();
  if (t==='hist') carregarHistorico();
  if (t==='equipe') renderEquipe();
  if (t==='painel') renderPainel();
  if (t==='rdo') renderRdo();
}
async function gerarExcel(){
  if (typeof XLSX === 'undefined'){ alert('Componente do Excel não carregou. Recarregue a página.'); return; }
  const o = obraAtual();
  const wb = construirWorkbook(o, ativos(), PREFS.agrupamento||'semana', perObra(), {func:funcObra(true), pres:presObra(), rdos:rdosObra()});
  const d = hojeIso().split('-').reverse().join('-');
  const nome = `Controle de Gastos - ${o.nome.replace(/[\\/:*?"<>|]/g,'-')} - ${d}.xlsx`;
  try { XLSX.writeFile(wb, nome); } catch(e){ /* download bloqueado pelo navegador */ }
  if (window.__DEMO__){ toast('Na demonstração o download pode ser bloqueado. Um Excel de exemplo foi enviado na conversa.'); return; }
  await enfileirar('relatorio.salvar', {obraId:o.id, nome, base64:XLSX.write(wb, {type:'base64', bookType:'xlsx'})});
  toast('Relatório gerado. Uma cópia será guardada na pasta da obra no Drive.');
  sincronizar();
}

/* =====================================================================
   ADMINISTRAÇÃO DE USUÁRIOS
   ===================================================================== */
let USUARIOS = [], OBRAS_ADM = [];
async function carregarUsuarios(){
  $('uLista').innerHTML = '<tr><td colspan="7" class="muted">Carregando…</td></tr>';
  try {
    const r = await api('usuarios'); USUARIOS = r.usuarios; OBRAS_ADM = r.obras;
    renderUsuarios(); novoUsuario();
  } catch(e){ $('uLista').innerHTML = `<tr><td colspan="7" class="muted">${esc(e instanceof ErroRede ? 'Sem conexão. A gestão de usuários requer internet.' : e.message)}</td></tr>`; }
}
function renderUsuarios(){
  const nomeObra = id => (OBRAS_ADM.find(o=>o.id===id)||{}).nome || '';
  $('uLista').innerHTML = USUARIOS.map(u=>`<tr><td>${esc(u.nome)}</td><td>${esc(u.login)}</td><td>${PERFIL_NOME[u.perfil]}</td>
    <td class="wrap">${u.perfil==='admin'?'Todas':esc(u.obras.map(nomeObra).filter(Boolean).join(', ')||'—')}</td>
    <td>${u.ultimoAcesso?fmtDataHora(u.ultimoAcesso):'nunca'}</td>
    <td>${u.ativo?(u.trocarSenha?'<span class="tag">senha provisória</span>':'<span class="tag ok">ativo</span>'):'<span class="tag">inativo</span>'}</td>
    <td><button class="btn sm" data-act="editUser" data-id="${u.id}" type="button">Editar</button>
      <button class="btn sm" data-act="resetSenha" data-id="${u.id}" type="button">Nova senha</button>
      <button class="btn sm" data-act="encerrar" data-id="${u.id}" type="button" title="Desconecta o usuário de todos os aparelhos">Encerrar sessões</button></td></tr>`).join('');
  rotular($('uLista'));
}
function renderObrasCheck(sel){
  $('u-obras').innerHTML = OBRAS_ADM.length ? OBRAS_ADM.map(o=>`<label class="chk"><input type="checkbox" value="${o.id}" ${sel.includes(o.id)?'checked':''}> ${esc(o.nome)}</label>`).join('')
    : '<p class="muted">Nenhuma obra cadastrada.</p>';
  $('u-obrasWrap').hidden = $('u-perfil').value==='admin';
}
function novoUsuario(){
  usuarioEditando = null; $('uTitulo').textContent='Novo usuário';
  ['u-nome','u-login','u-email'].forEach(i=>$(i).value=''); $('u-perfil').value='engenheiro'; $('u-ativo').checked=true; $('u-erro').textContent='';
  renderObrasCheck([]);
}
function editarUsuario(id){
  const u = USUARIOS.find(x=>x.id===id); if (!u) return;
  usuarioEditando = id; $('uTitulo').textContent = 'Editar: ' + u.nome;
  $('u-nome').value=u.nome; $('u-login').value=u.login; $('u-email').value=u.email||''; $('u-perfil').value=u.perfil; $('u-ativo').checked=u.ativo; $('u-erro').textContent='';
  renderObrasCheck(u.obras); window.scrollTo({top:0,behavior:'smooth'});
}
async function salvarUsuario(){
  const dados = {id:usuarioEditando||undefined, nome:$('u-nome').value.trim(), login:$('u-login').value.trim().toLowerCase(), email:$('u-email').value.trim(),
    perfil:$('u-perfil').value, ativo:$('u-ativo').checked, obras:[...document.querySelectorAll('#u-obras input:checked')].map(i=>i.value)};
  if (!dados.nome || !dados.login){ $('u-erro').textContent='Informe nome e usuário.'; return; }
  if (dados.perfil!=='admin' && !dados.obras.length && !confirm('Nenhuma obra marcada: o usuário não verá nenhuma obra. Continuar?')) return;
  $('u-salvar').disabled = true; $('u-erro').textContent = 'Salvando…';
  try {
    const r = await api('usuarioSalvar', dados);
    $('u-erro').textContent = '';
    if (r.senhaProvisoria) mostrarSenha(dados.login, r.senhaProvisoria, 'Usuário criado');
    else toast('Usuário atualizado');
    await carregarUsuarios();
  } catch(e){ $('u-erro').textContent = e instanceof ErroRede ? 'Sem conexão.' : e.message; }
  finally { $('u-salvar').disabled = false; }
}
function mostrarSenha(login, senha, titulo){
  $('sp-titulo').textContent = titulo; $('sp-info').textContent = `Usuário: ${login}`; $('sp-senha').textContent = senha; $('dlgSenha').showModal();
}
async function resetSenhaUsuario(id){
  const u = USUARIOS.find(x=>x.id===id); if (!u || !confirm(`Gerar nova senha provisória para ${u.nome}? A senha atual deixa de funcionar e as sessões abertas são encerradas.`)) return;
  try { const r = await api('usuarioResetSenha', {id}); mostrarSenha(u.login, r.senhaProvisoria, 'Nova senha provisória'); carregarUsuarios(); }
  catch(e){ toast(e.message); }
}
async function encerrarSessoes(id){
  const u = USUARIOS.find(x=>x.id===id); if (!u || !confirm(`Desconectar ${u.nome} de todos os aparelhos? Use em caso de celular perdido ou suspeita de acesso indevido.`)) return;
  try { await api('usuarioEncerrarSessoes', {id}); toast('Sessões encerradas'); } catch(e){ toast(e.message); }
}
/* ---------- painel do administrador: obras ---------- */
let OBRAS_TODAS = [], abaAdmin = 'obras';
const SIT_OBRA = {ativa:['Ativa','ok'], arquivada:['Arquivada',''], excluida:['Excluída','bad']};
function abrirAbaAdmin(a){
  abaAdmin = a;
  document.querySelectorAll('[data-adm]').forEach(b=>{ b.classList.toggle('on', b.dataset.adm===a); b.setAttribute('aria-selected', b.dataset.adm===a); });
  $('adm-obras').hidden = a!=='obras'; $('adm-usuarios').hidden = a!=='usuarios';
}
async function carregarObrasAdmin(){
  if (BASE && (BASE.api||1) < 4){
    $('obLista').innerHTML = '<tr><td colspan="7" class="muted">Para gerenciar as obras aqui, conclua a Parte 1 da atualização (Google).</td></tr>'; return; }
  $('obLista').innerHTML = '<tr><td colspan="7" class="muted">Carregando…</td></tr>';
  try { const r = await api('obrasAdmin'); OBRAS_TODAS = r.obras; renderObrasAdmin(); }
  catch(e){ $('obLista').innerHTML = `<tr><td colspan="7" class="muted">${esc(e instanceof ErroRede ? 'Sem conexão. O painel do administrador requer internet.' : e.message)}</td></tr>`; }
}
function renderObrasAdmin(){
  const filtro = $('ob-filtro').value;
  const L = OBRAS_TODAS.filter(o=>!filtro || o.situacao===filtro).sort((a,b)=>(a.situacao==='excluida')-(b.situacao==='excluida') || a.nome.localeCompare(b.nome,'pt-BR'));
  const cont = s => OBRAS_TODAS.filter(o=>o.situacao===s).length;
  $('ob-resumo').textContent = `${cont('ativa')} ativa(s) · ${cont('arquivada')} arquivada(s) · ${cont('excluida')} excluída(s)`;
  $('obLista').innerHTML = L.length ? L.map(o=>{
    const [rot, cls] = SIT_OBRA[o.situacao];
    const b = (act, txt, extra) => `<button class="btn sm ${extra||''}" data-act="${act}" data-id="${o.id}" type="button">${txt}</button>`;
    const acoes = o.situacao==='ativa' ? b('obAbrir','Abrir') + ' ' + b('obArquivar','Arquivar') + ' ' + b('obExcluir','Excluir','danger')
      : o.situacao==='arquivada' ? b('obReativar','Reativar') + ' ' + b('obExcluir','Excluir','danger')
      : b('obRestaurar','Restaurar','pri');
    return `<tr class="${o.situacao==='excluida'?'inativo':''}"><td><b>${esc(o.nome)}</b><br><small class="muted">${esc(o.cidade||'')}</small></td>
      <td><span class="tag ${cls}">${rot}</span>${o.excluidaEm?`<br><small class="muted">em ${fmtDataHora(o.excluidaEm)}</small>`:''}</td>
      <td class="n">${o.lancamentos}</td><td class="n">${o.funcionarios}</td><td>${o.ultimo?fmtData(o.ultimo):'—'}</td><td>${o.criadoEm?fmtData(String(o.criadoEm).slice(0,10)):''}</td><td>${acoes}</td></tr>`;
  }).join('') : '<tr><td colspan="7" class="muted">Nenhuma obra nesta situação.</td></tr>';
  rotular($('obLista'));
}
async function statusObra(id, acao){
  const o = OBRAS_TODAS.find(x=>x.id===id); if (!o) return;
  if (acao==='excluir') return abrirExclusao(id, o.nome, `${o.lancamentos} lançamento(s) e ${o.funcionarios} funcionário(s) cadastrados.`);
  const txt = {arquivar:`Arquivar "${o.nome}"? Ela sai da lista de todos os usuários, mas pode ser reativada aqui.`, reativar:`Reativar "${o.nome}"?`, restaurar:`Restaurar "${o.nome}"? A obra volta para a lista e a pasta sai da lixeira do Drive.`}[acao];
  if (!confirm(txt)) return;
  try { await api('obraStatus', {id, acao}); toast({arquivar:'Obra arquivada', reativar:'Obra reativada', restaurar:'Obra restaurada'}[acao]); await carregarObrasAdmin(); sincronizar(true); }
  catch(e){ toast(e instanceof ErroRede ? 'Sem conexão. O painel do administrador requer internet.' : e.message); }
}

async function salvarListas(){
  const lst = id => [...new Set($(id).value.split('\n').map(s=>s.trim()).filter(Boolean))];
  try {
    const r = await api('configSalvar', {formas:lst('c-formas'), unidades:lst('c-un'), subcats:lst('c-sub'), etapas:lst('c-etapas')});
    BASE.cfg = r.cfg; await kv.set('cache', BASE); reconstruir(); renderHome(); preencherListas(); toast('Listas salvas para todos os usuários');
  } catch(e){ toast(e instanceof ErroRede ? 'Sem conexão. Salvar listas requer internet.' : e.message); }
}
async function criarObraExemplo(){
  if (!confirm('Criar uma obra de exemplo com lançamentos fictícios? Ela será gravada no Drive e poderá ser arquivada depois.')) return;
  const obraId = uid();
  const comFin = BASE && (BASE.api||1) >= 3;
  await enfileirar('obra.salvar', {id:obraId, nome:'Obra Buriticupu (exemplo)', cidade:'Buriticupu/MA', prop:'Proprietário', eng:S.usuario.nome, ini:'2026-08-29',
    ...(comFin ? {fim:'2027-03-30', contrato:380000, area:600, orcamento:{mo:120000, material:150000, dia:25000, salario:24000}} : {})});
  const E = (categoria,data,descricao,unidade,qtd,vu,x={}) => enfileirar('lanc.salvar', {id:uid(), obraId, categoria, data, descricao, unidade, qtd, vu, forma:'PIX',
    fornecedor:'', doc:'', etapa:'', subcat:'', tipo:'', venc:'', mesRef:mesRefDe(data), obs:'', ...x});
  if (comFin){ await E('cliente','2026-08-25','Sinal do contrato','vb',1,76000,{tipo:'Sinal / entrada', fornecedor:'Contratante'});
    await E('cliente','2026-09-30','Medição 01','vb',1,95000,{tipo:'Medição', fornecedor:'Contratante', doc:'MED-01'}); }
  await E('mo','2026-09-07','Início do serviço','vb',1,3500,{fornecedor:'Hamilton', etapa:'Serviços preliminares'});
  await E('mo','2026-09-21','Mão de obra – quinzena','vb',1,12270,{fornecedor:'Hamilton', etapa:'Alvenaria'});
  await E('material','2026-09-12','Tijolo cerâmico 8 furos','mil',23,1100,{etapa:'Alvenaria'});
  await E('material','2026-10-02','Cimento CP II 50 kg','saco',30,57,{etapa:'Estrutura'});
  await E('material','2026-10-02','Vergalhão CA-50 10 mm','barra',40,58.9,{etapa:'Estrutura'});
  await E('dia','2026-08-30','Almoço','vb',1,36,{subcat:'Alimentação'});
  await E('dia','2026-09-05','Abastecimento','L',63.5,6.08,{subcat:'Combustível', fornecedor:'POSTO NATUREZA'});
  await E('dia','2026-09-07','Hospedagem','dia',2,150,{subcat:'Hospedagem', fornecedor:'HOTEL VALE DO BURITI'});
  await E('dia','2026-09-18','Aluguel de martelete','dia',1,80,{subcat:'Equipamentos e locação'});
  await E('salario','2026-09-30','Salário do engenheiro','vb',1,3000,{fornecedor:'Proprietário'});
  await E('apagar','2026-10-21','Escavadeira para nivelamento do terreno','vb',1,6000,{venc:'2026-10-28', etapa:'Serviços preliminares'});
  toast('Obra de exemplo criada'); irObra(obraId); sincronizar();
}

/* =====================================================================
   INICIALIZAÇÃO
   ===================================================================== */
let pedidoAtualizar = false;
function registrarSW(){
  if (window.__DEMO__ || !('serviceWorker' in navigator) || !/^https?:$/.test(location.protocol)) return;
  navigator.serviceWorker.register('sw.js').then(reg=>{
    const avisar = w => { if (!w) return; w.addEventListener('statechange', ()=>{ if (w.state==='installed' && navigator.serviceWorker.controller){
      $('barraAtualizacao').hidden=false;
      $('btnAtualizar').onclick=()=>{ if (FILA.length && !confirm('Há operações aguardando envio. Elas continuam guardadas no aparelho. Atualizar agora?')) return; pedidoAtualizar = true; w.postMessage('ativar'); }; } }); };
    avisar(reg.installing); reg.addEventListener('updatefound', ()=>avisar(reg.installing));
    setInterval(()=>reg.update().catch(()=>{}), 3600e3);
  }).catch(()=>{});
  let recarregou = false;
  navigator.serviceWorker.addEventListener('controllerchange', ()=>{ if (pedidoAtualizar && !recarregou){ recarregou = true; location.reload(); } });
}

function ligarEventos(){
  document.querySelectorAll('.btnTema').forEach(b=>b.onclick=alternarTema);
  document.querySelectorAll('.sync').forEach(b=>b.onclick=()=>sincronizar(true));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', ()=>{ if (PREFS.tema==='auto' && S && obraAtualId()) renderResumo(); });
  window.addEventListener('hashchange', ()=>rotear());
  window.addEventListener('online', ()=>{ statusSync(); sincronizar(); });
  window.addEventListener('offline', statusSync);
  document.addEventListener('visibilitychange', ()=>{ if (document.visibilityState==='visible') sincronizar(); });
  setInterval(()=>sincronizar(), 60e3);
  // login
  $('s-ok').onclick = conectarServidor;
  $('lg-ok').onclick = entrar;
  $('lg-pass').addEventListener('keydown', e=>{ if (e.key==='Enter') entrar(); });
  $('lg-servidor').onclick = ()=>mostrarLogin('servidor');
  $('tr-ok').onclick = async ()=>{ if (await trocarSenha($('tr-atual').value, $('tr-nova').value, $('tr-conf').value, $('tr-erro'))) await iniciarSessao(); };
  $('tr-sair').onclick = ()=>mostrarLogin('login');
  // início
  $('btnSair').onclick = sair;
  $('n-abrir').onclick = ()=>cadastrarObra(true);
  $('n-salvar').onclick = ()=>cadastrarObra(false);
  $('btnUsuarios').onclick = ()=>{ location.hash = '#/admin'; };
  $('btnAdminVoltar').onclick = irInicio;
  $('b-ex').onclick = criarObraExemplo;
  $('b-exp').onclick = ()=>{ const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify({exportadoEm:new Date().toISOString(), por:S.usuario.login, ...BASE}, null, 1)], {type:'application/json'}));
    a.download = `copia-controle-obras-${hojeIso()}.json`; document.body.appendChild(a); a.click(); setTimeout(()=>{URL.revokeObjectURL(a.href); a.remove();}, 500); };
  $('c-salvar').onclick = salvarListas;
  document.querySelector('#cardAdmin details').addEventListener('toggle', e=>{ if (e.target.open) preencherListas(); });
  $('btnMinhaSenha').onclick = ()=>{ ['ms-atual','ms-nova','ms-conf'].forEach(i=>$(i).value=''); $('ms-erro').textContent=''; $('dlgMinhaSenha').showModal(); };
  $('ms-voltar').onclick = ()=>$('dlgMinhaSenha').close();
  $('ms-ok').onclick = async ()=>{ if (await trocarSenha($('ms-atual').value, $('ms-nova').value, $('ms-conf').value, $('ms-erro'))) $('dlgMinhaSenha').close(); };
  // obra
  $('btnInicio').onclick = irInicio;
  $('btnExcel').onclick = gerarExcel;
  document.querySelectorAll('#view-obra nav button').forEach(b=>b.onclick=()=>abrirTab(b.dataset.tab));
  $('f-cat').onchange = updateFormVisibility;
  $('f-forma').onchange = updateFormVisibility;
  $('f-un').onchange = ()=>{ updateFormVisibility(); if ($('f-un').value==='__outra') $('f-un-outra').focus(); };
  $('f-qtd').oninput = $('f-vu').oninput = calcTotal;
  $('f-data').onchange = ()=>{ $('f-mes').value = mesRefDe($('f-data').value); };
  $('f-comp').onchange = aoEscolherComprovante;
  $('f-compRem').onclick = limparComp;
  $('btnSalvar').onclick = ()=>salvar(false);
  $('btnSalvarOutro').onclick = ()=>salvar(true);
  $('btnCancelar').onclick = ()=>limparForm(false);
  $('btnLimparForm').onclick = ()=>limparForm(false);
  ['l-ini','l-fim','l-sub','l-forma','l-canc','l-sit','l-etapa'].forEach(id=>$(id).onchange=renderLista);
  $('l-txt').oninput = renderLista;
  $('l-agr').onchange = e=>{ PREFS.agrupamento=e.target.value; salvarPrefs(); renderLista(); };
  $('r-ini').onchange = $('r-fim').onchange = renderResumo;
  $('r-limpar').onclick = ()=>{ $('r-ini').value=''; $('r-fim').value=''; renderResumo(); };
  $('h-atualizar').onclick = carregarHistorico;
  $('pg-cat').onchange = ()=>{ $('pg-subWrap').hidden = $('pg-cat').value!=='dia'; };
  $('pg-ok').onclick = confirmarPago; $('pg-cancel').onclick = ()=>$('dlgPago').close();
  $('cn-ok').onclick = confirmarCancelamento; $('cn-voltar').onclick = ()=>$('dlgCancelar').close();
  $('cp-fechar').onclick = ()=>$('dlgComp').close();
  $('sp-ok').onclick = ()=>{ $('sp-senha').textContent=''; $('dlgSenha').close(); };
  document.querySelectorAll('.o-salvar').forEach(b=>b.onclick = salvarObra);
  ORC_CATS.forEach(k=>$('o-orc-'+k).oninput = somarOrcamento);
  $('f-desc').addEventListener('change', sugerirPorDescricao);
  $('f-vu').addEventListener('input', dicaPreco);
  $('o-arquivar').onclick = async ()=>{ const o=obraAtual(); const motivo = prompt(`Arquivar "${o.nome}"? Informe o motivo (ex.: obra concluída):`); if (!motivo) return;
    await enfileirar('obra.arquivar', {id:o.id, motivo}); toast('Obra arquivada'); irInicio(); sincronizar(); };
  $('p-add').onclick = async ()=>{
    const nome=$('p-nome').value.trim(), ini=$('p-ini').value, fim=$('p-fim').value;
    if(!nome||!ini||!fim) return alert('Preencha nome, início e fim do período.');
    if(fim<ini) return alert('A data final deve ser igual ou posterior à inicial.');
    const conflito = perObra().find(p=>!(fim<p.ini||ini>p.fim)); if(conflito && !confirm(`Este período se sobrepõe a "${conflito.nome}". Adicionar mesmo assim?`)) return;
    await enfileirar('periodo.salvar', {id:uid(), obraId:obraAtualId(), nome, ini, fim}); ['p-nome','p-ini','p-fim'].forEach(i=>$(i).value='');
    renderObra(); toast('Período adicionado'); sincronizar(); };
  // equipe
  $('eq-data').onchange = e=>trocarDiaChamada(e.target.value);
  $('eq-ant').onclick = ()=>{ const d = isoToDate(chamada.data); d.setDate(d.getDate()-1); trocarDiaChamada(dateToIso(d)); };
  $('eq-prox').onclick = ()=>{ const d = isoToDate(chamada.data); d.setDate(d.getDate()+1); trocarDiaChamada(dateToIso(d)); };
  $('eq-hoje').onclick = ()=>trocarDiaChamada(hojeIso());
  $('eq-salvar').onclick = salvarChamada; $('eq-todos').onclick = todosPresentes;
  ['fo-ini','fo-fim','fo-forma'].forEach(id=>$(id).onchange = renderFolha);
  $('fo-gerar').onclick = gerarFolha;
  $('mp-mes').onchange = renderMapa;
  $('fu-salvar').onclick = salvarFunc; $('fu-limpar').onclick = limparFunc;
  $('o-excluir').onclick = ()=>{ const o = obraAtual(); abrirExclusao(o.id, o.nome, `${lancObra().filter(l=>!l.cancelado).length} lançamento(s) e ${funcObra(true).length} funcionário(s) cadastrados.`); };
  $('ex-conf').oninput = ()=>{ $('ex-ok').disabled = !excluindo || $('ex-conf').value.trim().toLowerCase() !== excluindo.nome.trim().toLowerCase(); };
  $('ex-ok').onclick = confirmarExclusao; $('ex-voltar').onclick = ()=>{ excluindo = null; $('dlgExcluir').close(); };
  // navegação (v1.5)
  $('btnFab').onclick = $('btnFab2').onclick = abrirCadastrar;
  $('btnMais').onclick = abrirMais;
  $('btnMenuHome').onclick = abrirMenuHome;
  $('sh-fechar').onclick = fecharSheet;
  $('dlgSheet').addEventListener('click', e=>{ if (e.target === $('dlgSheet')) fecharSheet(); });
  $('btnNovaObra').onclick = ()=>{ $('cardCadastro').scrollIntoView({behavior:'smooth', block:'start'}); setTimeout(()=>$('n-nome').focus({preventScroll:true}), 400); };
  document.addEventListener('focusin', e=>{ if (innerWidth < 1180 && e.target.matches('input:not([type=checkbox]):not([type=file]):not([type=radio]), textarea, select')) document.body.classList.add('teclado'); });
  document.addEventListener('focusout', ()=>{ setTimeout(()=>{ const a = document.activeElement; if (!a || !a.matches('input, textarea, select')) document.body.classList.remove('teclado'); }, 120); });
  // diário de obra
  $('rdo-data').onchange = e=>abrirRdoData(e.target.value);
  const moverDia = n => { const d = isoToDate(rdoData||hojeIso()); d.setDate(d.getDate()+n); abrirRdoData(dateToIso(d)); };
  $('rdo-ant').onclick = ()=>moverDia(-1); $('rdo-prox').onclick = ()=>moverDia(1); $('rdo-hoje').onclick = ()=>abrirRdoData(hojeIso());
  $('rdo-mes').onchange = renderRdoLista;
  $('rdo-efChamada').onclick = rdoPelaChamada;
  $('rdo-copAtiv').onclick = ()=>rdoCopiar('ativ'); $('rdo-copEquip').onclick = ()=>rdoCopiar('equip');
  $('rdo-fotoIn').onchange = rdoFotosEscolhidas;
  $('rdo-salvar').onclick = ()=>salvarRdo(false); $('rdo-finalizar').onclick = ()=>salvarRdo(true);
  $('rdo-compartilhar').onclick = compartilharRdo; $('rdo-imprimir').onclick = gerarPdfRdo;
  $('btnPdfObra').onclick = gerarPdfObra; $('pdf-compartilhar').onclick = compartilharPdf;
  $('pdf-abrir').onclick = () => { if (PDF_ATUAL) window.open(PDF_ATUAL.url, '_blank'); }; $('pdf-fechar').onclick = () => $('dlgPdf').close();
  $('rdo-reabrir').onclick = pedirReabrir; $('ra-ok').onclick = confirmarReabrir; $('ra-voltar').onclick = ()=>$('dlgReabrir').close();
  $('rdo-ciente').onclick = marcarCiente;
  $('ft-fechar').onclick = ()=>$('dlgFoto').close();
  $('rdo-form').addEventListener('input', e=>{ if (!e.target.closest('#rdo-cienteCard')) marcarSujo(); });
  $('rdo-form').addEventListener('change', e=>{ if (e.target.matches('select')) marcarSujo(); });
  // admin
  $('ob-filtro').onchange = renderObrasAdmin; $('ob-atualizar').onclick = carregarObrasAdmin;
  $('u-salvar').onclick = salvarUsuario; $('u-novo').onclick = novoUsuario;
  $('u-perfil').onchange = ()=>{ $('u-obrasWrap').hidden = $('u-perfil').value==='admin'; };
  // cliques delegados
  document.body.addEventListener('click', async e=>{
    if (e.target.id==='btnLimparRej'){ REJ=[]; await kv.set('rejeitados', REJ); renderHome(); return; }
    const op = e.target.closest('[data-open]'); if (op) return irObra(op.dataset.open);
    const it = e.target.closest('[data-irtab]'); if (it){ abrirTab(it.dataset.irtab); window.scrollTo({top:0,behavior:'smooth'}); return; }
    const gt = e.target.closest('[data-go]'); if (gt){ irPara(gt.dataset.go); return; }
    const mn = e.target.closest('[data-menu]'); if (mn){ acaoMenu(mn.dataset.menu); return; }
    const ra = e.target.closest('[data-rdo-abrir]'); if (ra){ if (abrirRdoData(ra.dataset.rdoAbrir)) rolarPara('rdoCab'); return; }
    const rad = e.target.closest('[data-rdo-add]'); if (rad){ rdoAdd(rad.dataset.rdoAdd); return; }
    const rrm = e.target.closest('[data-rdo-rm]'); if (rrm){ rdoRm(rrm.dataset.rdoRm, rrm.dataset.i); return; }
    const opc = e.target.closest('[data-opc]'); if (opc){ if (!opc.disabled) rdoOpcao(opc.dataset.opc, opc.dataset.v); return; }
    if (e.target.id==='rdo-matIncluir'){ rdoIncluirMateriais(); return; }
    const fv = e.target.closest('[data-foto-ver]'); if (fv){ verFoto(fv.dataset.fotoVer); return; }
    const frm = e.target.closest('[data-foto-rm]'); if (frm){ rdoFotoRm(frm.dataset.fotoRm); return; }
    const pk = e.target.closest('[data-pick]'); if (pk){ $('f-cat').value = pk.dataset.pick; updateFormVisibility(); dicaPreco(); return; }
    const pr = e.target.closest('[data-pres]'); if (pr){ if (!pr.disabled) marcar(pr.dataset.func, +pr.dataset.pres); return; }
    const fs = e.target.closest('[data-folha]'); if (fs){ folhaSel[fs.dataset.folha] = fs.checked; renderFolha(); return; }
    const am = e.target.closest('[data-adm]'); if (am){ abrirAbaAdmin(am.dataset.adm); return; }
    const ol = e.target.closest('[data-olho]'); if (ol){ const i = $(ol.dataset.olho); const ver = i.type==='password'; i.type = ver ? 'text' : 'password'; ol.setAttribute('aria-pressed', ver); ol.title = ver ? 'Ocultar senha' : 'Mostrar senha'; return; }
    const b = e.target.closest('[data-act]'); if (b) return acao(b.dataset.act, b.dataset.id);
    const c = e.target.closest('[data-cat]'); if (c){ listaCat=c.dataset.cat; renderLista(); return; }
    const s = e.target.closest('th[data-sort]'); if (s){ sortD = sortK===s.dataset.sort ? -sortD : 1; sortK=s.dataset.sort; renderLista(); }
  });
}

async function init(){
  $('versaoApp').textContent = 'KMJ - Obras v' + VERSAO_APP;
  lerPrefs(); aplicarTema(); ligarEventos(); registrarSW();
  try { await kv.abrir(); } catch(e){
    if (!window.__DEMO__){ document.body.innerHTML = '<p style="padding:20px">Este navegador bloqueou o armazenamento local (modo anônimo?). Abra em uma janela normal.</p>'; return; }
    const m = new Map(); Object.assign(kv, {get:async k=>m.get(k), set:async (k,v)=>{ m.set(k,v); }, del:async k=>{ m.delete(k); }});
  }
  if (window.__DEMO__){ await window.__DEMO__.iniciar(); return; }
  CONF = (await kv.get('conf')) || {};
  const qp = new URLSearchParams(location.search).get('api');
  if (qp && /^https:\/\/script\.google(usercontent)?\.com\//.test(qp) || qp && /^http:\/\/localhost(:\d+)?\//.test(qp)){ CONF.api = qp; await kv.set('conf', CONF); }
  if (qp) history.replaceState(null, '', location.pathname + location.hash);
  SESSAO = (await kv.get('sessao')) || null;
  FILA = (await kv.get('fila')) || [];
  if (!CONF.api) return mostrarLogin('servidor');
  if (!SESSAO || !SESSAO.token) return mostrarLogin('login', FILA.length ? `Há ${FILA.length} operação(ões) guardada(s) neste aparelho; elas serão enviadas após entrar.` : '');
  if (SESSAO.usuario.trocarSenha) return mostrarLogin('troca');
  await iniciarSessao();
}
document.addEventListener('DOMContentLoaded', init);

/* Papel timbrado da KMJ Engenharia (fundo das páginas dos PDFs) */
const TIMBRADO_KMJ = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBAUEBAYFBQUGBgYHCQ4JCQgICRINDQoOFRIWFhUSFBQXGiEcFxgfGRQUHScdHyIjJSUlFhwpLCgkKyEkJST/2wBDAQYGBgkICREJCREkGBQYJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCT/wgARCAbaBNgDASIAAhEBAxEB/8QAHAABAAICAwEAAAAAAAAAAAAAAAYHBAUBAgMI/8QAGQEBAQEBAQEAAAAAAAAAAAAAAAECAwQF/9oADAMBAAIQAxAAAAG1AAAAHh7gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB10ab4KAAAAAABHZFHZFYEoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHSNySN6knGaAAAAAQ/S2WUriYxhSOOSKuVW6Hpm8FHrLwUcLxUfwXio8Xgo/qXkozkvJRhbzQOectBKAAAAAAAAAAAAAAAAAMYyWn7m1AMUymv8AcyQAAAAADxPZqssygAAAAAAAAAAAAAAAAAAQaP72Pejn6c+POp6c9OD248+p68+HJ7ceXB68efB69sfmMjdx6QSzqNySOcdyKHSyrYkiO+1lpuOc6AAAhEdkkZ1n0nUEncechj0hWA6rJ1u85fGP01MnnE5Mth8RmsIZfbD5MrnG61lceHaJjKIdMeewlAAAAAAAAAAAAAAAAAR2Q1eSDJiueWGaI9dPXcwJBuI3Ai7VKT+pYIAAIjHOuLRVzY3PSKSetJZh6w/ak1AAAAAAAAAAAAAAAAAABDo/PsSyFpoqGd5gIbxMxDEzEM7zBEPTFUP4mXMQ3dbfJNhHpHinasLV0sQTImfpW45JQBrjYtTzZlY3Xk7ZmFnR1yBcHz2Q1nG0Gq52g1baDV87MazjaDWddqNV32QxcoAAAAAAAAAAAAAAAAAAOtS21UVmZjZmtLLqKQ9TK03eRLl1B9FfOlnGz1Xbri+d5Q1y8em0EI9k1v1x11vli+/ybe7KJvb5/s09Y2VWGLt8jQ70s0SgAAAAAAAAAAAAAAAAAAAAAAAAAAAdNDIeCP8AWR8WR3mRCOpEGv2CXVtos1fOgakgzI5uc3YCUAAAAAAAAAAAAAAAAAAAAAAAAAADrVlp1bZz38feu+LkI7WZhZsuP87fRfz/ALmv65Xh0zxI493T6Jxa91/Dt00njx9Dx9PTFysa2N70NfPm7aKGTOF4rOws+rBGaAAAAAAAAAAAAAAAAAAAAAAAAAAAB5V3YVV2SCN7GGd+f0CPP1AAAqjx9fD1ctlMYbM/N03YlAAAAAAAAAAAAAAAAAAAAAAAAAAA61ZadUWenHGlrfdM/CN/MqxkcSqhb6+fNxJ4PYW8xnUXrQmdbHF2nn6vPppjoL+8XpovS77Qbm4+gvn/AOgOetFCJtCE75uBmVZAzQAAAAAAAAAAAAAAAAAAAAAAAAAAAMerrQqy5z4XM4Z6ef0CPL2AAAqbw9vL08tlMYdMOHTejNAAAAAAAAAAAAAAAAAAAAAAAAAAA86mteoLMrB9PMt+tbU0csC74vXUnVMzH0lrm16rtvUsGtbK64tA8y3N9XDb7raafy94xhZtaFibWosirM0WNzZ77DUzWJSJQAAAAAAAAAAAAAAAAAAAAAAAAAAAMWrLUqzWcyHTKGejn9BDy9gAAKm8vXz9XLPmMOmPn6b0ZoAAAAAAAAAAAAAAAAAAAAAAAAAAHjU9vCn/AHtkgLDInb4qPKtIlMSKxTQIA1uyEIidxim+lzkqPvbKohLyUAAAAAAAAAAAAAAAAAAAAAAAAAAAADHqq1ap1nYwuaQv0c/oEeXsAABVHj7ePq5Zsyhc08/TfDNAAAAAAAAAAAAAAAAAAAAAAAAAAA6azYaAkON2xzJ74OQdfLwxiR6vZR43XOH6ns64pl84ucdO+JjmZm6HdGv7+HBtOfHk7eeB5m+ccgAAAAAAAAAAAAAAAAAAAAAAAAAAAGPVNrVVc7CFzOG+nn9ADy9gAAKn8ffx9XLMmcMmfn6b4ZoAAAAAAAAAAAAAAAAAAAAAAAAAAAHHHYddfshq/PcLI/5SVZGOJQsi/aTFjnaQue9B23rOtE3qzTem1Wa72yx4+nYgUAAAAAAAAAAAAAAAAAAAAAAAAAAABj1XadWXOZDpnCvTz+gx5ewAAFU+Xp5erlmTKHzHz9N6M0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADGq60at1nNhU1hfo5/QQ8vYAACpuvfz9XLLmcLmnm6b4SgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY1XWlWGs5UImsJ9HP6FHl7AAAVP4+vn6uWXNIZM/P03wzQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPOJzAkZ0FitQM6AAArvzshvMEkm3YoKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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ZsqM7AMFECeARkxg15GHLXcpLCeRN4nDNM+GNAWjUyB3PitOd4T+CC3pHAa/lGCpZWKUobeTDcYndDae5tPfhKmJrw7od+O/HejvR3470d6O/HfjvR3470d6O9HejvQmsDn/AEkTMXnEQNcgbIk3AjgUQetENZaZOI6+FttP0PsrvIRPBod/MzqHLMDijh8RoUlVnPgmbacYdRz5CuvuEeO/y4O8dxhmJ6CNKlurMks2SeY/V+5O7J3fuOdX7j3Pc9T3PU9yWr9xN6v3H6snU/cl6v3Fu5mOfMxfX/pJKh9gXCJv4lyhN/gS/wADvC+ST5l8k3zo7ivkuF8lwju6+Rf018i/po/p0TLXs4pwWF6J6Fxv4gLLcbG+I4tQbI+EydWPuP8Asfk0vc/JJj7/AOTuP5NG36jz/f8AyTfN+SL5/wAnfPyd5/J3/wDJ3N8nefya/vvk7q+Tafy+RCYMmkiv+kqLpxLREr4xpfCdyI/5E6+IqTzzuh31HfUXiGz+B3UX91D/AKCI/lRDly1R04SHX9IsotXgaG8GEOxqUSnM7gE/H3AowWt+Fz0OWIpb1Ibr7kO4OhfH6LI/Rdn6LM/Rdn6HdnQsD9CtzoX5+iwP1xuOsD9F+fowUYnJ4L/SSIUOZTI2FS+K0peDKmGsa08NQ+sWLTRCeFKNP0ikDZmXrG7+4grKZQvChaEEcLdpw7IbT2NhENEQ0RDRENEQ0RDRGwiGiIaI2EQ0RtCGiIaL/b2fb/iezy8ib5t/xJWtjyJly2xQiVr/AMTVuZNVf/Fr/9oADAMBAAIAAwAAABDzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzPzzzzzzzwnzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzxXzzzzzzXsXDnvf/P8A4+8888888888888888884w840888888808888888888888888888hswE8k86C9e6c888WRJaBBznHkne8888888888888888882S8Ov2888wfiK8888888888888888888eQk8s+QiY57g88+55T8cM++ueeu8888888888888888888hNd8DL28wL3dp88888888888888888888888888888OFRz+97x88888888888888888888888888889Vn2q+zWoZeVQ88888888888888888888888888888eq8888YS8888888888888888888888888888xtMdTW8hP1/V888888888888888888888888888888H28888eg8888888888888888888888888888JTq0pT8ns6I8y888888888888888888888888888889q88884I8888888888888888888888888888uP8ALnyPPLLvzfPPPPPPPPPPPPPPPPPPPPPPPPPPPPPEQvPPPDHPPPPPPPPPPPPPPPPPPPPPPPPPPPPAgKNhvNHOONiBtPPPPPPPPPPPPPPPPPPPPPPPPPPPPG0vPPPFPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPHHnb37P7jffL/PPPPPPPPPPPPPPPPPPPPPPPPPPPPDz/PPPAEPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPMblPPPIKvPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPDV3PPPEDPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPH//ADzzy9/zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzyxVbzzzxpLzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzgf8A8888iJ8888888888888888888888888888888888888888888888888888888888888888888888vd88886A888888888888888888888888888888888888888888888888888888888888888888888q338888Ci888888888888888888888888888888888888888888888888888888888888888888888qT98888yb888888888888888888888888888888888888888888888888888888888888888888888+3V8888C4888888888888888888888888888888888888888888888888888888888888888888888qLV8888mF888888888888888888888888888888888888888888888888888888888888888888888qt98888aC888888888888888888888888888888888888888888888888888888888888888888888o4X88887m8888888888888888888888888888888888888888888888888888888888888888888888i6/wDPnTUePMMMMMOMMNPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPM+dd+e9d/Ou9PPPPBEL/KV8+98obv/PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPBi0e59yT1ZZnvPPPCSrT9rT7njmn3fPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPHfLfDTfbPlT/vPPPPPPfPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPNfPPPPPPPLPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP/EACgRAAMAAQMDAwQDAQAAAAAAAAABETEgIWEQUWBAQVAwccHwcLHA0f/aAAgBAwEBPxDwm/RWfBffXSnuNDnS4jg00UFXye9sU03p0007257jQTenLo9yqw4jiOI4jiOI4hElF6fZUxlsWigNxCPTDXRNQEibjVFoU2NusIQhCE9Ix6ZQvv0wGWP+jXuzav3f4+B3NyPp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';
