/* Suivi — panneau. Logique client.
 *
 * Architecture : la saisie est du JS pur et repond instantanement. Pyodide
 * (Python en WebAssembly) n'est charge QUE si un onglet d'analyse est ouvert.
 * La saisie quotidienne ne paie jamais le cout de demarrage du moteur.
 *
 * Le moteur charge est energie.py / perfs.py, a l'identique de l'appli Mac.
 * Aucune logique metier n'est reimplementee ici — bridge.py expose des points
 * d'entree (analyser, metrique, prediction_poids, calibration, depense,
 * exercice...) et ce fichier ne fait que du rendu.
 */

const PYODIDE_URL = "https://cdn.jsdelivr.net/pyodide/v0.26.4/full/";
const KEY = "suivi_coach_v1";

/* Champs numeriques : [cle, label, step, inputmode, decimales] */
const NUMS = [
  ["poids","Poids · kg",0.1,"decimal",2],
  ["calories","Calories",1,"numeric",0],
  ["proteines","Proteines · g",1,"numeric",0],
  ["glucides","Glucides · g",1,"numeric",0],
  ["lipides","Lipides · g",1,"numeric",0],
  ["pas","Pas",1,"numeric",0],
  ["seance_min","Duree seance · min",1,"numeric",0],
  ["cardio","Cardio · min",1,"numeric",0],
  ["sommeil_h","Sommeil · h",0.25,"decimal",2],
  ["heure_coucher","Coucher · h",0.25,"decimal",2],
  ["qualite_sommeil","Qual. sommeil 1-5",1,"numeric",0],
  ["energie","Energie 1-5",1,"numeric",0],
  ["courbatures","Courbatures 1-5",1,"numeric",0],
  ["stress","Stress 1-5",1,"numeric",0],
  ["motivation","Motivation 1-5",1,"numeric",0],
  ["digestion","Digestion 1-5",1,"numeric",0],
  ["faim","Faim 1-5",1,"numeric",0],
];
const BOOLS = [
  ["nuit_pro","Nuit pro"],["free_meal","Free meal"],["exposition","Exposition"],
  ["plan","Plan suivi"],["repas_libres","Repas libres"],["bilan_photos","Bilan photos"],
];
const TYPES_SEANCE = ["Push A","Pull","Push B","Lower","Upper","Full Body","Repos"];
const LBL = Object.fromEntries(NUMS.map(n=>[n[0], n[1]]));
const DEC = Object.fromEntries(NUMS.map(n=>[n[0], n[4]]));
LBL.seance = "Seance";

let DB = {entries:{}, seances:[], settings:{}};
let pyodide = null, pyLoading = null, ANA = null;
let jour = new Date().toISOString().slice(0,10);

/* ---------- Stockage ---------- */
function load(){
  try{
    const raw = localStorage.getItem(KEY);
    if(raw) DB = JSON.parse(raw);
  }catch(e){ console.error("lecture", e); }
  DB.entries = DB.entries || {}; DB.seances = DB.seances || [];
  DB.settings = DB.settings || {};
}
function save(){
  try{ localStorage.setItem(KEY, JSON.stringify(DB)); }
  catch(e){ toast("Stockage plein — exporte !", true); }
  stats();
}
function stats(){
  $("s-jours").textContent = Object.keys(DB.entries).length;
  $("s-seances").textContent = DB.seances.length;
  $("s-taille").textContent = Math.round(JSON.stringify(DB).length/1024) + " Ko";
}
const $ = id => document.getElementById(id);

/* ---------- Helpers ---------- */
const nul = v => v === null || v === undefined || Number.isNaN(v);
const f   = (v,n=1)=> nul(v) ? "—" : Number(v).toFixed(n);
const sgn = (v,n=2)=> nul(v) ? "—" : (v>=0?"+":"") + Number(v).toFixed(n);
const esc = s => String(s).replace(/[&<>]/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]));
const lundiDe = iso => { const t = new Date(iso+"T12:00:00");
  t.setDate(t.getDate() - (t.getDay()+6)%7); return t.toISOString().slice(0,10); };
const plusJours = (iso,n) => { const t = new Date(iso+"T12:00:00");
  t.setDate(t.getDate()+n); return t.toISOString().slice(0,10); };
const frDate = iso => new Date(iso+"T12:00:00").toLocaleDateString("fr-FR",
  {day:"2-digit", month:"2-digit"});

function toast(m, err){
  const t = document.createElement("div");
  t.className = "toast"; t.textContent = m;
  if(err) t.style.background = "var(--alarm)", t.style.color = "#1A0505";
  document.body.appendChild(t); setTimeout(()=>t.remove(), 2600);
}

/* ---------- Saisie : construction ---------- */
function buildSaisie(){
  const g = $("grid-num");
  let h = "";
  NUMS.slice(0,6).forEach(n=>{ h += fieldHTML(n); });
  h += `<div class="field"><label>Seance</label>
    <select id="f-seance"><option value="">—</option>
    ${TYPES_SEANCE.map(s=>`<option>${s}</option>`).join("")}</select></div>`;
  NUMS.slice(6).forEach(n=>{ h += fieldHTML(n); });
  g.innerHTML = h;
  const c = $("chips");
  c.innerHTML = BOOLS.map(([k,l])=>
    `<button class="chip" id="c-${k}">${l}</button>`).join("");
  NUMS.forEach(([k])=>{
    $("f-"+k).addEventListener("input", e=>ecrit(k, e.target.value));
  });
  $("f-seance").addEventListener("change", e=>ecrit("seance", e.target.value));
  BOOLS.forEach(([k])=>{
    $("c-"+k).onclick = ()=>{
      const on = !(DB.entries[jour]||{})[k];
      ecritBool(k, on);
      $("c-"+k).classList.toggle("on", on);
    };
  });
}
function fieldHTML([k,l,step,mode]){
  return `<div class="field ${step<1?"":"small"}"><label>${l}</label>
    <input id="f-${k}" type="number" step="${step}" inputmode="${mode}"
      placeholder="—"></div>`;
}

/* ---------- Saisie : chargement / ecriture ---------- */
function chargeJour(){
  $("d-jour").value = jour;
  const d = new Date(jour+"T12:00:00");
  $("jour-lbl").textContent = d.toLocaleDateString("fr-FR",
      {weekday:"short", day:"2-digit", month:"2-digit"}).toUpperCase();
  const e = DB.entries[jour] || {};
  NUMS.forEach(([k])=>{
    const el = $("f-"+k);
    el.value = (e[k] !== undefined && e[k] !== null) ? e[k] : "";
    el.parentElement.classList.toggle("set", e[k] !== undefined);
  });
  const se = $("f-seance");
  se.value = e.seance || "";
  se.parentElement.classList.toggle("set", !!e.seance);
  BOOLS.forEach(([k])=> $("c-"+k).classList.toggle("on", !!e[k]));
  $("led-jour").className = "led " + (e.poids !== undefined ? "led-nominal" : "led-off");
  semainePanel();
}
function ecrit(c, v){
  const e = DB.entries[jour] || (DB.entries[jour] = {});
  if(v === "" || v === null){ delete e[c]; }
  else { e[c] = (c === "seance") ? v : parseFloat(v); }
  if(Object.keys(e).length === 0) delete DB.entries[jour];
  save();
  const el = $("f-"+c);
  if(el) el.parentElement.classList.toggle("set", v !== "");
  $("led-jour").className = "led " + ((DB.entries[jour]||{}).poids !== undefined
      ? "led-nominal" : "led-off");
  ANA = null;                       // l'analyse doit etre recalculee
  semainePanel();
}
function ecritBool(c, on){
  const e = DB.entries[jour] || (DB.entries[jour] = {});
  if(on) e[c] = true; else delete e[c];
  if(Object.keys(e).length === 0) delete DB.entries[jour];
  save(); ANA = null;
}
function decale(n){ jour = plusJours(jour, n); chargeJour(); }

/* ---------- Saisie : panneau Semaine (moyennes + diff S-1) ----------
 * Calcul trivial (des moyennes), fait en JS pour que l'onglet Saisie ne
 * declenche jamais le chargement du moteur Python.
 */
function moySemaine(lundi, cle){
  const vals = [];
  for(let i=0;i<7;i++){
    const v = (DB.entries[plusJours(lundi,i)]||{})[cle];
    if(typeof v === "number") vals.push(v);
  }
  return vals.length ? vals.reduce((a,b)=>a+b,0)/vals.length : null;
}
function semainePanel(){
  const m0 = lundiDe(jour), m1 = plusJours(m0,-7);
  $("sem-lbl").textContent = frDate(m0) + " → " + frDate(plusJours(m0,6));
  let rows = "";
  NUMS.forEach(([k])=>{
    const a = moySemaine(m0,k), b = moySemaine(m1,k);
    if(a === null && b === null) return;
    const d = (a !== null && b !== null) ? a-b : null;
    const dec = DEC[k] ?? 1;
    const cls = d === null ? "neu" : d > 0 ? "pos" : d < 0 ? "neg" : "neu";
    rows += `<tr><td class="name">${LBL[k]}</td>
      <td>${f(a, dec)}</td><td class="${cls}">${d===null?"—":sgn(d, Math.max(dec,1))}</td></tr>`;
  });
  $("p-semaine").innerHTML = rows
    ? `<table><thead><tr><th>Metrique</th><th>Moyenne</th><th>Diff S-1</th></tr></thead>
       <tbody>${rows}</tbody></table>`
    : `<div class="center" style="padding:16px">Aucune donnee cette semaine.</div>`;
}

/* ---------- Pyodide, charge paresseusement ---------- */
async function moteur(){
  if(pyodide) return pyodide;
  if(pyLoading) return pyLoading;
  pyLoading = (async ()=>{
    if(!window.loadPyodide){
      await new Promise((ok,ko)=>{
        const s = document.createElement("script");
        s.src = PYODIDE_URL + "pyodide.js";
        s.onload = ok;
        s.onerror = ()=>ko(new Error(
          "Pyodide n'a pas pu etre telecharge depuis " + PYODIDE_URL +
          " — verifie la connexion au premier lancement."));
        document.head.appendChild(s);
      });
    }
    const py = await loadPyodide({indexURL: PYODIDE_URL});
    if(!window.ENGINE) throw new Error(
      "engine.js absent. Il doit etre a cote de index.html et charge avant app.js.");
    for(const fm of window.ENGINE.modules){
      const src = window.ENGINE.src[fm];
      if(typeof src !== "string" || !src.length)
        throw new Error("Module manquant dans engine.js : " + fm);
      py.FS.writeFile(fm + ".py", src);
    }
    py.runPython("import sys; sys.path.insert(0,'')");
    pyodide = py; return py;
  })();
  return pyLoading;
}
async function runPy(call){
  const py = await moteur();
  py.globals.set("_payload", JSON.stringify(DB));
  return JSON.parse(py.runPython("import bridge; bridge." + call));
}
async function analyse(){
  if(ANA) return ANA;
  const py = await moteur();
  const payload = JSON.stringify({...DB, fenetre:28,
      cible_pct: DB.settings.cible_pct ?? 0.25});
  py.globals.set("_payload", payload);
  const out = py.runPython("import bridge; bridge.analyser(_payload)");
  ANA = JSON.parse(out);
  return ANA;
}
const spinner = msg => `<div class="center"><span class="spin"></span>
  <div style="margin-top:12px">${msg}</div></div>`;

/* ---------- SIGNATURE : la jauge de tolerance ---------- */
function jauge(t, v){
  const W=340, H=104, PAD=18, y=52;
  const vals = [t.bas, t.haut, v.cible, 0];
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const marge = Math.max((hi-lo)*0.28, 0.12); lo -= marge; hi += marge;
  const X = u => PAD + (u-lo)/(hi-lo)*(W-2*PAD);
  const etat = v.etat === "nominal" ? "nominal" : "alarm";
  const col = etat === "nominal" ? "var(--nominal)" : "var(--alarm)";
  const ticks = [];
  const step = (hi-lo)/4;
  for(let i=0;i<=4;i++){ const u = lo+i*step; ticks.push(
    `<line x1="${X(u)}" y1="${y+16}" x2="${X(u)}" y2="${y+21}" stroke="var(--rule-2)"/>
     <text x="${X(u)}" y="${y+34}" fill="var(--dimmer)" font-size="9"
       font-family="var(--mono)" text-anchor="middle">${sgn(u,2)}</text>`); }
  return `<svg viewBox="0 0 ${W} ${H}" role="img"
      aria-label="Bande de tolerance de la pente mesuree face a la consigne">
    <line x1="${PAD}" y1="${y+16}" x2="${W-PAD}" y2="${y+16}" stroke="var(--rule)"/>
    ${ticks.join("")}
    ${lo<0&&hi>0?`<line x1="${X(0)}" y1="${y-22}" x2="${X(0)}" y2="${y+16}"
       stroke="var(--rule-2)" stroke-dasharray="2 3"/>`:""}
    <rect x="${X(t.bas)}" y="${y-13}" width="${Math.max(X(t.haut)-X(t.bas),2)}"
      height="26" fill="${col}" opacity=".17" rx="2"/>
    <line x1="${X(t.bas)}" y1="${y-13}" x2="${X(t.bas)}" y2="${y+13}"
      stroke="${col}" stroke-width="1.5"/>
    <line x1="${X(t.haut)}" y1="${y-13}" x2="${X(t.haut)}" y2="${y+13}"
      stroke="${col}" stroke-width="1.5"/>
    <circle cx="${X(t.pente_sem)}" cy="${y}" r="4.5" fill="var(--measure)"/>
    <text x="${X(t.pente_sem)}" y="${y-19}" fill="var(--measure)" font-size="10"
      font-family="var(--mono)" text-anchor="middle">${sgn(t.pente_sem,3)}</text>
    <line x1="${X(v.cible)}" y1="${y-24}" x2="${X(v.cible)}" y2="${y+13}"
      stroke="var(--setpoint)" stroke-width="2"/>
    <path d="M${X(v.cible)-5},${y-24} L${X(v.cible)+5},${y-24} L${X(v.cible)},${y-17} Z"
      fill="var(--setpoint)"/>
    <text x="${X(v.cible)}" y="${y-29}" fill="var(--setpoint)" font-size="9"
      font-family="var(--cond)" text-anchor="middle" letter-spacing="1">CONSIGNE</text>
  </svg>`;
}

/* ---------- Courbe generique dates/valeurs ---------- */
function courbeSerie(o){
  /* o : {dates[], brut[], lisse[], hebdo[], objectif, fit, fut[], eta}  */
  const W=340, H=170, L=36, R=10, T=12, B=22;
  const ms = s => new Date(s+"T12:00:00").getTime();
  const ds = o.dates.map(ms);
  let xs = ds.slice();
  let all = (o.brut||[]).concat(o.lisse||[]);
  if(o.fut && o.fut.length){
    xs = xs.concat(o.fut.map(p=>ms(p.date)));
    all = all.concat(o.fut.map(p=>p.lo), o.fut.map(p=>p.hi));
  }
  if(o.hebdo) all = all.concat(o.hebdo.map(p=>p.val));
  if(o.objectif != null) all = all.concat([o.objectif]);
  let lo = Math.min(...all), hi = Math.max(...all);
  const m = (hi-lo)*0.12 || 0.5; lo-=m; hi+=m;
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const X = v => L + (v-x0)/(x1-x0||1)*(W-L-R);
  const Y = v => T + (hi-v)/(hi-lo)*(H-T-B);
  const pts = (dd,a) => a.map((v,i)=>`${X(dd[i]).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
  const gy = [];
  for(let i=0;i<=3;i++){ const v = lo+(hi-lo)*i/3;
    gy.push(`<line x1="${L}" y1="${Y(v)}" x2="${W-R}" y2="${Y(v)}" stroke="var(--panel-3)"/>
      <text x="${L-5}" y="${Y(v)+3}" fill="var(--dimmer)" font-size="9"
        font-family="var(--mono)" text-anchor="end">${v.toFixed(1)}</text>`); }
  let h = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Serie temporelle">${gy.join("")}`;
  if(o.fut && o.fut.length){
    const fd = o.fut.map(p=>ms(p.date));
    const poly = o.fut.map((p,i)=>`${X(fd[i]).toFixed(1)},${Y(p.hi).toFixed(1)}`).join(" ")
      + " " + o.fut.slice().reverse().map((p,i)=>{
          const j = o.fut.length-1-i;
          return `${X(fd[j]).toFixed(1)},${Y(p.lo).toFixed(1)}`; }).join(" ");
    h += `<polygon points="${poly}" fill="var(--alarm)" opacity=".10"/>
      <polyline points="${pts(fd, o.fut.map(p=>p.y))}" fill="none"
        stroke="var(--alarm)" stroke-width="1.6" stroke-dasharray="3 3"/>`;
  }
  if(o.brut){
    h += `<polyline points="${pts(ds,o.brut)}" fill="none" stroke="var(--dimmer)"
      stroke-width="1" opacity=".55"/>`;
    h += o.brut.map((v,i)=>`<circle cx="${X(ds[i])}" cy="${Y(v)}" r="1.6"
      fill="var(--dimmer)"/>`).join("");
  }
  if(o.lisse) h += `<polyline points="${pts(ds,o.lisse)}" fill="none"
    stroke="var(--measure)" stroke-width="2"/>`;
  if(o.hebdo && o.hebdo.length){
    h += o.hebdo.map(p=>`<rect x="${X(ms(p.milieu))-3}" y="${Y(p.val)-3}"
      width="6" height="6" fill="var(--warn)"/>`).join("");
    h += `<polyline points="${pts(o.hebdo.map(p=>ms(p.milieu)), o.hebdo.map(p=>p.val))}"
      fill="none" stroke="var(--warn)" stroke-width="1.2" stroke-dasharray="4 3"/>`;
  }
  if(o.fit){
    h += `<line x1="${X(ms(o.fit.x0))}" y1="${Y(o.fit.y0)}"
      x2="${X(ms(o.fit.x1))}" y2="${Y(o.fit.y1)}"
      stroke="var(--setpoint)" stroke-width="1.5" stroke-dasharray="4 3"/>`;
  }
  if(o.objectif != null){
    h += `<line x1="${L}" y1="${Y(o.objectif)}" x2="${W-R}" y2="${Y(o.objectif)}"
      stroke="var(--nominal)" stroke-width="1.3" stroke-dasharray="5 4"/>
      <text x="${W-R}" y="${Y(o.objectif)-4}" fill="var(--nominal)" font-size="9"
        font-family="var(--mono)" text-anchor="end">${o.objectif}</text>`;
  }
  if(o.eta && ms(o.eta.date) <= x1 && ms(o.eta.date) >= x0){
    h += `<line x1="${X(ms(o.eta.date))}" y1="${T}" x2="${X(ms(o.eta.date))}" y2="${H-B}"
      stroke="var(--nominal)" stroke-width="1" stroke-dasharray="2 3"/>`;
  }
  const t0 = new Date(x0), t1 = new Date(x1);
  const fmt = t => (t.getDate()+"").padStart(2,"0") + "/" + ((t.getMonth()+1)+"").padStart(2,"0");
  h += `<text x="${L}" y="${H-6}" fill="var(--dimmer)" font-size="9"
      font-family="var(--mono)">${fmt(t0)}</text>
    <text x="${W-R}" y="${H-6}" fill="var(--dimmer)" font-size="9"
      font-family="var(--mono)" text-anchor="end">${fmt(t1)}</text></svg>`;
  return h;
}

/* ---------- Composantes (barre du jour) ---------- */
const PARTS = [["bmr","Metabolisme de base","#4C5B6E"],["tef","Digestion","#7D6A55"],
  ["pas","Pas","#39C5CF"],["seance","Seances","#D29922"],["cardio","Cardio","#A371F7"]];
function barres(c){
  const tot = PARTS.reduce((s,[k])=>s+(c[k]||0),0) || 1;
  let x = 0;
  const seg = PARTS.map(([k,l,col])=>{
    const w = (c[k]||0)/tot*340; const r = `<rect x="${x}" y="0" width="${w}"
      height="20" fill="${col}"/>`; x += w; return r; }).join("");
  return `<svg viewBox="0 0 340 20" style="border-radius:2px">${seg}</svg>
    <div class="legend">
      ${PARTS.filter(([k])=>c[k]>1).map(([k,l,col])=>
        `<span><b style="color:${col}">■</b> ${l}
         <span class="num" style="color:var(--text)">${Math.round(c[k])}</span></span>`).join("")}
    </div>`;
}

/* ---------- Depense empilee sur la fenetre ---------- */
function aireDepense(d){
  const W=340, H=170, L=36, R=10, T=10, B=20;
  const n = d.dates.length;
  if(n < 2) return "";
  const X = i => L + i/(n-1)*(W-L-R);
  const cum = d.dates.map(()=>0);
  const layers = [];
  PARTS.forEach(([k,l,col])=>{
    const bas = cum.slice();
    for(let i=0;i<n;i++) cum[i] += (d[k][i]||0);
    layers.push({col, bas, haut: cum.slice()});
  });
  const apports = d.apport.filter(v=>v!=null);
  let hi = Math.max(...cum, ...(apports.length?apports:[0])) * 1.08;
  const Y = v => T + (hi-v)/hi*(H-T-B);
  let h = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Depense par composantes">`;
  for(let i=0;i<=3;i++){ const v = hi*i/3;
    h += `<line x1="${L}" y1="${Y(v)}" x2="${W-R}" y2="${Y(v)}" stroke="var(--panel-3)"/>
      <text x="${L-5}" y="${Y(v)+3}" fill="var(--dimmer)" font-size="9"
        font-family="var(--mono)" text-anchor="end">${Math.round(v)}</text>`; }
  layers.forEach(la=>{
    const top = la.haut.map((v,i)=>`${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
    const bot = la.bas.slice().reverse().map((v,i)=>
      `${X(n-1-i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
    h += `<polygon points="${top} ${bot}" fill="${la.col}" opacity=".82"/>`;
  });
  d.apport.forEach((v,i)=>{ if(v!=null)
    h += `<circle cx="${X(i)}" cy="${Y(v)}" r="2.2" fill="var(--alarm)"/>`; });
  h += `<text x="${L}" y="${H-5}" fill="var(--dimmer)" font-size="9"
      font-family="var(--mono)">${frDate(d.dates[0])}</text>
    <text x="${W-R}" y="${H-5}" fill="var(--dimmer)" font-size="9"
      font-family="var(--mono)" text-anchor="end">${frDate(d.dates[n-1])}</text></svg>
    <div class="legend">
      ${PARTS.map(([k,l,col])=>`<span><b style="color:${col}">■</b> ${l}</span>`).join("")}
      <span><b style="color:var(--alarm)">●</b> Apport</span>
    </div>`;
  return h;
}

/* ---------- Vue Analyse ---------- */
let HORIZON = 56;
async function vueAnalyse(){
  const el = $("v-analyse");
  el.innerHTML = spinner(`Demarrage du moteur Python…
    <div style="font-size:12px;color:var(--dimmer);margin-top:6px">
      Premier lancement uniquement. Ensuite il reste en cache.</div>`);
  let a, pred, dep;
  try{
    a = await analyse();
    pred = a.erreur ? null : await runPy(`prediction_poids(_payload, 28, ${HORIZON})`);
    dep  = a.erreur ? null : await runPy("depense(_payload, 28)");
  }
  catch(e){ el.innerHTML = `<div class="note alarm"><b>Moteur indisponible.</b><br>
    ${esc(e.message||e)}<br><br>Verifie ta connexion au premier lancement :
    Pyodide se telecharge une seule fois, ensuite tout marche hors-ligne.</div>`;
    return; }

  if(a.erreur){ el.innerHTML = `<div class="center">${esc(a.erreur)}</div>`; return; }

  const t = a.tendance, v = a.verdict;
  const cls = v.etat === "nominal" ? "v-nominal" : "v-alarm";
  const mot = v.etat === "nominal" ? "Tenir" : "Ajuster";

  let h = `<div class="panel">
    <div class="panel-h"><span class="led led-${v.etat==="nominal"?"nominal":"alarm"}"></span>
      <span class="panel-t">Verdict — vitesse de prise</span></div>
    <div class="gauge">
      <div class="gauge-top"><span class="verdict-w ${cls}">${mot}</span>
        <span class="unit">${sgn(t.pct_sem,2)} %/sem · consigne ${sgn(v.cible_pct,2)} %</span></div>
      ${jauge(t, v)}
      <div class="gauge-msg">${esc(v.message)}
        ${v.semaines_requises !== null && v.semaines_requises !== undefined ?
          `<br><br>Il faut environ <b>${v.semaines_requises} semaine(s)</b>
           de plus pour que la bande se resserre assez et permette de trancher.` : ""}
      </div>
    </div>
  </div>`;

  if(a.alerte_eau){
    h += `<div class="note"><b>Variation recente de ${sgn(a.alerte_eau.delta)} kg.</b>
      A ton apport, ca demanderait ${Math.round(a.alerte_eau.kcal)} kcal de balance :
      impossible en tissu. C'est de l'eau, du glycogene ou du contenu digestif.
      La pente ci-dessus est contaminee par ce saut.</div>`;
  }

  h += `<div class="panel"><div class="panel-h"><span class="panel-t">Poids</span>
    <span class="hdr-r">${t.n} pesees / 28 j</span></div><div class="panel-b">
    <div style="display:flex;align-items:baseline;gap:8px;margin-bottom:12px">
      <span class="big">${f(t.actuel,2)}</span><span class="unit">kg · moy 7j</span></div>
    ${courbeSerie({dates:a.poids.dates, brut:a.poids.brut, lisse:a.poids.lisse, fit:t.fit})}
    <div class="legend"><span><b style="color:var(--dimmer)">•</b> pesees</span>
      <span><b style="color:var(--measure)">—</b> moyenne 7j</span>
      <span><b style="color:var(--setpoint)">--</b> tendance (sur le brut)</span></div>
    <div class="kv" style="margin-top:12px"><span class="k">Pente</span>
      <span class="v">${sgn(t.pente_sem,3)} kg/sem
        <span class="ic">[${sgn(t.bas,3)} ; ${sgn(t.haut,3)}]</span></span></div>
    <div class="kv"><span class="k">Bruit residuel σ</span>
      <span class="v">${f(t.sigma,2)} kg</span></div>
    <div class="kv"><span class="k">R²</span><span class="v">${f(t.r2,3)}</span></div>
  </div></div>`;

  /* --- Projection & objectif (parite onglet Predictions Mac) --- */
  if(pred && !pred.erreur){
    const nhist = pred.dates.length, keep = Math.min(nhist, 42);
    const sl = i => i.slice(nhist-keep);
    h += `<div class="panel"><div class="panel-h"><span class="panel-t">Projection</span>
      <span class="hdr-r"><select id="a-horizon" class="ctl" style="padding:3px 6px;font-size:11px">
        ${[28,56,84,168].map(x=>`<option value="${x}" ${x===HORIZON?"selected":""}>${x} j</option>`).join("")}
      </select></span></div><div class="panel-b">
      ${courbeSerie({dates:sl(pred.dates), brut:sl(pred.brut), lisse:sl(pred.lisse),
        fut:pred.fut, objectif:pred.objectif, eta:pred.eta})}
      <div class="kv" style="margin-top:12px"><span class="k">Dans ${HORIZON} jours</span>
        <span class="v">${f(pred.fut[pred.fut.length-1].y,2)} kg
        <span class="ic">± ${f((pred.fut[pred.fut.length-1].hi-pred.fut[pred.fut.length-1].lo)/2,2)}</span></span></div>
      <div class="kv"><span class="k">Objectif ${f(pred.objectif,1)} kg</span>
        <span class="v">${pred.eta ?
          new Date(pred.eta.date+"T12:00:00").toLocaleDateString("fr-FR")
          + ` <span class="ic">~${f(pred.eta.semaines,1)} sem</span>`
          : "non atteignable a cette tendance"}</span></div>
      </div></div>`;
  }

  if(a.tdee){
    const d = a.tdee;
    h += `<div class="panel"><div class="panel-h"><span class="panel-t">Depense</span></div>
      <div class="panel-b">
      <div style="display:flex;align-items:baseline;gap:8px">
        <span class="big">${Math.round(d.tdee)}</span><span class="unit">kcal/j</span></div>
      <div class="ic" style="margin:4px 0 12px">IC 95 % : ${Math.round(d.bas)} – ${Math.round(d.haut)}
        &nbsp;·&nbsp; ±${Math.round(d.demi_ic)} kcal</div>
      ${dep && !dep.erreur ? aireDepense(dep) :
        (a.composantes ? barres(a.composantes) : "")}
      <div class="kv" style="margin-top:12px"><span class="k">Apport moyen</span>
        <span class="v">${Math.round(d.apport_moyen)} kcal/j</span></div>
      <div class="kv"><span class="k">Balance</span>
        <span class="v">${sgn(d.apport_moyen-d.tdee,0)} kcal/j</span></div>`;
    if(a.calib){
      h += `<div class="kv"><span class="k">Calibration k</span>
        <span class="v ${a.calib.plausible?"":"neg"}">${f(a.calib.k,3)}</span></div>`;
      if(!a.calib.plausible) h += `<div class="note alarm">${esc(a.calib.message)}</div>`;
    }
    if(a.cibles){
      h += `<table style="margin-top:12px"><thead><tr><th>Vitesse</th>
        <th>kg/sem</th><th>Apport</th></tr></thead><tbody>`;
      a.cibles.forEach(c=>{ h += `<tr><td class="name">+${c.pct.toFixed(2)} %/sem</td>
        <td>${sgn(c.kg_sem)}</td><td><b>${Math.round(c.kcal)}</b></td></tr>`; });
      h += `</tbody></table>`;
    }
    h += `</div></div>`;
  }
  el.innerHTML = h;
  const sh = $("a-horizon");
  if(sh) sh.onchange = e=>{ HORIZON = +e.target.value; vueAnalyse(); };
}

/* ---------- Vue Courbes (tendances par metrique) ---------- */
async function vueCourbes(){
  const sel = $("t-metric");
  if(!sel.options.length){
    sel.innerHTML = NUMS.map(([k,l])=>`<option value="${k}">${l}</option>`).join("");
    sel.onchange = vueCourbes;
    $("t-window").onchange = vueCourbes;
    $("t-hebdo").onclick = ()=>{
      const b = $("t-hebdo");
      b.setAttribute("aria-pressed", b.getAttribute("aria-pressed")!=="true");
      b.classList.toggle("primary");
      vueCourbes();
    };
  }
  const cle = sel.value, w = +$("t-window").value;
  const hebdo = $("t-hebdo").getAttribute("aria-pressed") === "true";
  $("t-chart").innerHTML = spinner("Calcul…");
  let r;
  try{ r = await runPy(`metrique(_payload, ${JSON.stringify(cle)}, ${w})`); }
  catch(e){ $("t-chart").innerHTML = `<div class="note alarm">${esc(e.message||e)}</div>`; return; }
  if(r.erreur){ $("t-chart").innerHTML = `<div class="center">${esc(r.erreur)}</div>`; return; }
  const last = r.brut[r.brut.length-1], lastL = r.lisse[r.lisse.length-1];
  const dec = DEC[cle] ?? 1;
  $("t-chart").innerHTML = `
    <div style="display:flex;align-items:baseline;gap:8px;margin-bottom:10px">
      <span class="big">${f(lastL, dec)}</span>
      <span class="unit">moy ${w}j · ${r.n} mesures</span></div>
    ${courbeSerie({dates:r.dates, brut:r.brut, lisse:r.lisse,
        hebdo: hebdo ? r.hebdo : null, objectif: r.objectif ?? null})}
    <div class="legend"><span><b style="color:var(--dimmer)">•</b> mesures</span>
      <span><b style="color:var(--measure)">—</b> moyenne ${w}j</span>
      ${hebdo?`<span><b style="color:var(--warn)">■</b> moyenne hebdo</span>`:""}
      ${r.objectif!=null?`<span><b style="color:var(--nominal)">--</b> objectif</span>`:""}</div>
    <div class="kv" style="margin-top:10px"><span class="k">Derniere mesure</span>
      <span class="v">${f(last, dec)}</span></div>`;
}

/* ---------- Vue Perfs ---------- */
let PS = {cle:null, h:8};
async function vuePerfs(){
  const el = $("v-perfs");
  el.innerHTML = spinner("Analyse des seances…");
  let a;
  try{ a = await analyse(); }
  catch(e){ el.innerHTML = `<div class="note alarm">${esc(e.message||e)}</div>`; return; }
  if(!a.tendances || !a.tendances.length){
    el.innerHTML = `<div class="center">Aucune seance. Saisis-en une dans
      l'onglet Seance, ou importe ton JSON depuis Profil.</div>`; return;
  }

  let series = [];
  try{ series = await runPy("liste_series(_payload)"); }catch(e){}
  if(series.length && !PS.cle) PS.cle = JSON.stringify([series[0].seance, series[0].exercice]);

  let h = "";

  /* --- Progression par exercice (parite Mac) --- */
  if(series.length){
    h += `<div class="panel"><div class="panel-h">
      <span class="panel-t">Progression par exercice</span></div><div class="panel-b">
      <div class="ctlrow">
        <select id="p-serie" class="ctl" style="flex:3">
          ${series.map(s=>{ const v = JSON.stringify([s.seance, s.exercice]);
            return `<option value='${esc(v)}' ${v===PS.cle?"selected":""}>
              ${esc(s.seance)} — ${esc(s.exercice)} (${s.n})</option>`; }).join("")}
        </select>
        <select id="p-horizon" class="ctl" style="flex:1">
          ${[4,8,12,26].map(x=>`<option value="${x}" ${x===PS.h?"selected":""}>${x} sem</option>`).join("")}
        </select>
      </div>
      <div id="p-detail">${spinner("Calcul…")}</div>
    </div></div>`;
  }

  if(a.indice_force){
    const ks = Object.keys(a.indice_force).sort((x,y)=>x-y);
    const vs = ks.map(k=>a.indice_force[k]);
    const lo = Math.min(...vs)-1, hi = Math.max(...vs)+1;
    const W=340,H=90,L=30,R=10,T=10,B=18;
    const X = i => L + i/(ks.length-1||1)*(W-L-R);
    const Y = v => T + (hi-v)/(hi-lo)*(H-T-B);
    h += `<div class="panel"><div class="panel-h"><span class="panel-t">Indice de force</span>
      <span class="hdr-r">base 100 · S${ks[0]}</span></div><div class="panel-b">
      <div style="display:flex;align-items:baseline;gap:8px;margin-bottom:10px">
        <span class="big">${f(vs[vs.length-1],1)}</span>
        <span class="unit">${sgn(vs[vs.length-1]-100,1)} % depuis S${ks[0]}</span></div>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Indice de force par semaine">
        <polyline points="${vs.map((v,i)=>X(i)+","+Y(v)).join(" ")}" fill="none"
          stroke="var(--nominal)" stroke-width="2"/>
        ${vs.map((v,i)=>`<circle cx="${X(i)}" cy="${Y(v)}" r="3" fill="var(--nominal)"/>
          <text x="${X(i)}" y="${H-5}" fill="var(--dimmer)" font-size="9"
            font-family="var(--mono)" text-anchor="middle">S${ks[i]}</text>`).join("")}
      </svg>
      <p style="font-size:12px;color:var(--dim);margin:8px 0 0;line-height:1.5">
        Chaque exercice est normalise par sa propre base avant moyenne. Les series
        marquees par une rupture de reference sont exclues.</p>
      </div></div>`;
  }

  if(a.ruptures && a.ruptures.length){
    h += `<div class="panel"><div class="panel-h">
      <span class="led led-warn"></span><span class="panel-t">Ruptures de reference</span>
      <span class="hdr-r">${a.ruptures.length}</span></div><div class="panel-b">`;
    a.ruptures.forEach(r=>{
      h += `<div style="padding:7px 0;border-bottom:1px solid var(--panel-3)">
        <div style="font-size:12.5px">${esc(r.exercice)}
          <span style="color:var(--dimmer)">· ${esc(r.seance)} · S${r.semaine}</span></div>
        <div class="num" style="font-size:12px;color:var(--warn);margin-top:2px">
          ${f(r.avant)} → ${f(r.apres)} kg (−${Math.round(r.baisse)} %)</div>
        ${r.notes && r.notes.length ? `<div style="font-size:11.5px;color:var(--dim);
          margin-top:2px;font-style:italic">« ${esc(r.notes[0])} »</div>`:""}
      </div>`; });
    h += `<div class="note">Une chute de charge de cette ampleur en une semaine,
      en surplus calorique, n'est pas une perte de force. C'est une execution
      corrigee, une machine differente ou une tentative ratee. Les compter ferait
      dire aux donnees l'inverse de la realite.</div></div></div>`;
  }

  h += `<div class="panel"><div class="panel-h"><span class="panel-t">Tendances</span>
    <span class="hdr-r">${a.tendances.length} series</span></div>
    <div class="panel-b" style="padding:6px 8px">
    <table><thead><tr><th>Exercice</th><th>n</th><th>Δ%</th><th>%/sem</th></tr></thead><tbody>`;
  a.tendances.forEach(t=>{
    const c = t.pct_sem > 0.5 ? "pos" : t.pct_sem < 0 ? "neg" : "neu";
    h += `<tr><td class="name">${esc(t.exercice)}
      <span style="color:var(--dimmer);font-size:10px">${esc(t.seance)}${
        t.fiabilite==="indicative" ? " · e1RM indicatif" : ""}</span></td>
      <td>${t.n}</td><td>${sgn(t.delta_pct,1)}</td>
      <td class="${c}">${sgn(t.pct_sem,2)}</td></tr>`; });
  h += `</tbody></table></div></div>`;

  if(a.correlation){
    const c = a.correlation;
    const nok = c.verdict !== "significatif";
    h += `<div class="panel"><div class="panel-h">
      <span class="led led-${nok?"off":"nominal"}"></span>
      <span class="panel-t">Force vs masse</span></div><div class="panel-b">
      <div class="kv"><span class="k">Semaines</span><span class="v">${c.n}</span></div>
      <div class="kv"><span class="k">r observe</span><span class="v">${sgn(c.r,3)}</span></div>
      <div class="kv"><span class="k">|r| requis (p&lt;0.05)</span>
        <span class="v">${f(c.r_requis,2)}</span></div>
      <div class="note ${nok?"":"info"}" style="white-space:pre-wrap">${esc(c.diagnostic)}</div>
      </div></div>`;
  }
  el.innerHTML = h;

  const ps = $("p-serie");
  if(ps){
    ps.onchange = e=>{ PS.cle = e.target.value; detailExercice(); };
    $("p-horizon").onchange = e=>{ PS.h = +e.target.value; detailExercice(); };
    detailExercice();
  }
}

async function detailExercice(){
  const box = $("p-detail");
  if(!box || !PS.cle) return;
  box.innerHTML = spinner("Calcul…");
  const [se, nom] = JSON.parse(PS.cle);
  let r;
  try{ r = await runPy(
    `exercice(_payload, ${JSON.stringify(se)}, ${JSON.stringify(nom)}, ${PS.h})`); }
  catch(e){ box.innerHTML = `<div class="note alarm">${esc(e.message||e)}</div>`; return; }
  if(r.erreur){ box.innerHTML = `<div class="center">${esc(r.erreur)}</div>`; return; }

  const W=340, H=170, L=36, R=10, T=18, B=22;
  const ms = s => new Date(s+"T12:00:00").getTime();
  const pts = r.points;
  let xs = pts.map(p=>ms(p.date));
  let ys = pts.map(p=>p.e1rm);
  let allx = xs.slice(), ally = ys.slice();
  if(r.projection){ allx = allx.concat(r.projection.map(p=>ms(p.date)));
                    ally = ally.concat(r.projection.map(p=>p.y)); }
  let lo = Math.min(...ally), hi = Math.max(...ally);
  const m = (hi-lo)*0.15 || 2; lo-=m; hi+=m;
  const x0 = Math.min(...allx), x1 = Math.max(...allx);
  const X = v => L + (v-x0)/(x1-x0||1)*(W-L-R);
  const Y = v => T + (hi-v)/(hi-lo)*(H-T-B);
  let h = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="e1RM par seance">`;
  for(let i=0;i<=3;i++){ const v = lo+(hi-lo)*i/3;
    h += `<line x1="${L}" y1="${Y(v)}" x2="${W-R}" y2="${Y(v)}" stroke="var(--panel-3)"/>
      <text x="${L-5}" y="${Y(v)+3}" fill="var(--dimmer)" font-size="9"
        font-family="var(--mono)" text-anchor="end">${v.toFixed(0)}</text>`; }
  r.ruptures.forEach(ru=>{
    h += `<line x1="${X(ms(ru.date))}" y1="${T-6}" x2="${X(ms(ru.date))}" y2="${H-B}"
      stroke="var(--warn)" stroke-width="1.4" stroke-dasharray="4 3"/>
      <text x="${X(ms(ru.date))}" y="${T-8}" fill="var(--warn)" font-size="8"
        font-family="var(--cond)" text-anchor="middle">RUPTURE −${Math.round(ru.baisse)}%</text>`;
  });
  if(r.projection){
    h += `<polyline points="${r.projection.map(p=>
      X(ms(p.date)).toFixed(1)+","+Y(p.y).toFixed(1)).join(" ")}" fill="none"
      stroke="var(--alarm)" stroke-width="1.6" stroke-dasharray="3 3"/>`;
  }
  h += `<polyline points="${pts.map((p,i)=>X(xs[i]).toFixed(1)+","+Y(p.e1rm).toFixed(1)).join(" ")}"
    fill="none" stroke="var(--setpoint)" stroke-width="2"/>`;
  pts.forEach((p,i)=>{
    h += `<circle cx="${X(xs[i])}" cy="${Y(p.e1rm)}" r="3.4" fill="var(--setpoint)"/>
      <text x="${X(xs[i])}" y="${Y(p.e1rm)-8}" fill="var(--dim)" font-size="8"
        font-family="var(--mono)" text-anchor="middle">${p.charge}×${p.reps}</text>`;
  });
  h += `</svg>`;

  const pr = r.prediction;
  let info;
  if(pr){
    info = `<div class="kv" style="margin-top:10px"><span class="k">Segment courant</span>
      <span class="v">n=${pr.n} · ${f(pr.depart,1)} → ${f(pr.actuel,1)}</span></div>
    <div class="kv"><span class="k">Vitesse</span>
      <span class="v">${sgn(pr.pct_sem,2)} %/sem <span class="ic">R²=${f(pr.r2,2)}</span></span></div>
    <div class="kv"><span class="k">Projection ${pr.horizon_sem} sem</span>
      <span class="v">${f(pr.projection,1)} kg e1RM</span></div>
    <div class="kv"><span class="k">Fiabilite e1RM</span>
      <span class="v ${r.fiabilite==="indicative"?"neg":""}">${esc(r.fiabilite)}
        <span class="ic">(${pts[pts.length-1].reps} reps)</span></span></div>`;
  }else{
    info = `<div class="note">Moins de 3 seances dans le segment courant :
      pas de tendance calculable.</div>`;
  }
  const notes = pts.flatMap(p=>p.notes.map(n=>({d:p.date, n})));
  if(notes.length) info += `<div style="font-size:11.5px;color:var(--dim);margin-top:8px">
    ${notes.map(x=>`${frDate(x.d)} « ${esc(x.n)} »`).join(" · ")}</div>`;
  box.innerHTML = h + info;
}

/* ---------- Vue Seance : journal d'entrainement ---------- */
let EDIT = null;
function editVierge(){
  return {date: jour, seance: "Push A",
          exercices: [{nom:"", sets:[{reps:"", charge:""}]}]};
}
function nomsConnus(){
  const s = new Set();
  DB.seances.forEach(x=>x.exercices.forEach(e=>s.add(e.nom)));
  return [...s].sort();
}
function lundiS1(){
  if(DB.settings.lundi_semaine_1) return DB.settings.lundi_semaine_1;
  if(DB.seances.length){
    const s0 = DB.seances[0];
    return plusJours(lundiDe(s0.date), -7*((s0.semaine||1)-1));
  }
  return null;
}
function semaineDe(iso){
  let ref = lundiS1();
  if(!ref){ ref = lundiDe(iso); DB.settings.lundi_semaine_1 = ref; }
  return Math.round((new Date(lundiDe(iso)) - new Date(ref)) / (7*86400e3)) + 1;
}
function vueSeance(){
  if(!EDIT) EDIT = editVierge();
  const st = $("se-type");
  if(!st.options.length){
    st.innerHTML = TYPES_SEANCE.filter(t=>t!=="Repos")
      .map(t=>`<option>${t}</option>`).join("");
    st.onchange = e=>{ EDIT.seance = e.target.value; };
    $("se-date").onchange = e=>{ EDIT.date = e.target.value; };
    $("se-addexo").onclick = ()=>{
      EDIT.exercices.push({nom:"", sets:[{reps:"", charge:""}]}); renderEdit(); };
    $("se-save").onclick = seanceSave;
  }
  $("se-date").value = EDIT.date;
  st.value = EDIT.seance;
  $("se-noms").innerHTML = nomsConnus().map(n=>`<option value="${esc(n)}">`).join("");
  renderEdit();
  renderSeanceListe();
}
function renderEdit(){
  const box = $("se-exos");
  box.innerHTML = EDIT.exercices.map((ex,i)=>`
    <div class="exo">
      <div style="display:flex;gap:6px;align-items:center">
        <input class="nom" list="se-noms" placeholder="Exercice…"
          value="${esc(ex.nom)}" data-i="${i}">
        <button class="mini" data-del="${i}">✕</button>
      </div>
      ${ex.sets.map((s,j)=>`
        <div class="setline">
          <span class="ic num" style="width:18px">${j+1}</span>
          <input type="number" inputmode="decimal" placeholder="charge kg"
            value="${s.charge}" data-i="${i}" data-j="${j}" data-k="charge">
          <span class="x">×</span>
          <input type="number" inputmode="numeric" placeholder="reps"
            value="${s.reps}" data-i="${i}" data-j="${j}" data-k="reps">
        </div>`).join("")}
      <button class="mini" style="margin-top:6px" data-set="${i}">+ Serie</button>
    </div>`).join("");
  box.querySelectorAll("input.nom").forEach(el=>
    el.oninput = e=>{ EDIT.exercices[+e.target.dataset.i].nom = e.target.value; });
  box.querySelectorAll(".setline input").forEach(el=>
    el.oninput = e=>{ const d = e.target.dataset;
      EDIT.exercices[+d.i].sets[+d.j][d.k] = e.target.value; });
  box.querySelectorAll("[data-del]").forEach(el=>
    el.onclick = e=>{ EDIT.exercices.splice(+e.target.dataset.del,1);
      if(!EDIT.exercices.length) EDIT.exercices.push({nom:"", sets:[{reps:"",charge:""}]});
      renderEdit(); });
  box.querySelectorAll("[data-set]").forEach(el=>
    el.onclick = e=>{ EDIT.exercices[+e.target.dataset.set].sets.push({reps:"",charge:""});
      renderEdit(); });
}
function seanceSave(){
  const exos = EDIT.exercices.map(ex=>({
      nom: ex.nom.trim(),
      sets: ex.sets.map(s=>({reps: s.reps===""?null:+s.reps,
                             charge: s.charge===""?null:+s.charge}))
                   .filter(s=>s.reps || s.charge),
    })).filter(ex=>ex.nom && ex.sets.length);
  if(!exos.length){ toast("Aucune serie saisie", true); return; }
  const sem = semaineDe(EDIT.date);
  const rec = {date: EDIT.date, seance: EDIT.seance, semaine: sem,
               exercices: exos, saisie_mobile: true};
  DB.seances.push(rec);
  DB.seances.sort((a,b)=> a.date<b.date?-1:a.date>b.date?1:0);
  save(); ANA = null;
  EDIT = editVierge();
  vueSeance();
  toast(`Seance enregistree — S${sem}`);
}
function renderSeanceListe(){
  $("se-count").textContent = DB.seances.length;
  const items = DB.seances.slice().reverse().slice(0, 30);
  $("se-liste").innerHTML = items.length ? items.map(s=>{
    const idx = DB.seances.indexOf(s);
    const nsets = s.exercices.reduce((t,e)=>t+e.sets.length,0);
    return `<div style="padding:8px 0;border-bottom:1px solid var(--panel-3);
        display:flex;align-items:center;gap:8px">
      <div style="flex:1">
        <div style="font-size:13px">${esc(s.seance)}
          <span class="ic">S${s.semaine} · ${frDate(s.date)}</span>
          ${s.exclu?`<span style="color:var(--warn);font-size:10px"> EXCLU</span>`:""}
          ${s.saisie_mobile?`<span class="ic" style="font-size:9px"> · mobile</span>`:""}</div>
        <div class="ic">${s.exercices.length} exercices · ${nsets} series</div>
      </div>
      <button class="mini" data-ex="${idx}">${s.exclu?"Inclure":"Exclure"}</button>
      <button class="mini danger" data-rm="${idx}">✕</button>
    </div>`; }).join("")
    : `<div class="center" style="padding:16px">Aucune seance.</div>`;
  $("se-liste").querySelectorAll("[data-rm]").forEach(el=>
    el.onclick = e=>{
      const i = +e.target.dataset.rm, s = DB.seances[i];
      if(confirm(`Supprimer ${s.seance} du ${s.date} ?`)){
        DB.seances.splice(i,1); save(); ANA = null; renderSeanceListe();
      }
    });
  $("se-liste").querySelectorAll("[data-ex]").forEach(el=>
    el.onclick = e=>{
      const s = DB.seances[+e.target.dataset.ex];
      if(s.exclu){ delete s.exclu; delete s.motif_exclusion; }
      else { s.exclu = true; s.motif_exclusion = "Exclue manuellement (mobile)"; }
      save(); ANA = null; renderSeanceListe();
    });
}

/* ---------- Vue Reglages ---------- */
const METS_DEFAUT = {"Push A":4.0,"Pull":4.0,"Push B":4.0,"Lower":4.5,
                     "Upper":4.0,"Full Body":4.5,"Repos":0.0};
const REGLAGES = [
  {sec:"Objectif & consigne", items:[
    ["objectif_poids","Objectif poids · kg","number",0.5,76],
    ["cible_pct","Consigne · %/sem","number",0.05,0.25],
    ["phase","Phase","select",["BULK","CUT","MAINTIEN"],"BULK"],
  ]},
  {sec:"Profil (metabolisme de base)", items:[
    ["sexe","Sexe","select",["H","F"],"H"],
    ["taille_cm","Taille · cm","number",1,178],
    ["age","Age · ans","number",1,30],
    ["bodyfat_pct","Masse grasse · % (0 = Mifflin)","number",0.5,0],
  ]},
  {sec:"Modele energetique", items:[
    ["kcal_par_pas_par_kg","Marche · kcal/pas/kg","number",0.00005,0.00045],
    ["cardio_met","Cardio · METs","number",0.5,6],
    ["seance_min_defaut","Duree seance defaut · min","number",5,75],
  ]},
];
function vueReglages(){
  const root = $("r-forms");
  if(!root.dataset.built){
    let h = "";
    REGLAGES.forEach(g=>{
      h += `<div class="panel"><div class="panel-h">
        <span class="panel-t">${g.sec}</span></div>
        <div class="panel-b"><div class="grid">`;
      g.items.forEach(([k,l,type,opt])=>{
        if(type === "select"){
          h += `<div class="field"><label>${l}</label>
            <select id="r-${k}">${opt.map(o=>`<option>${o}</option>`).join("")}</select></div>`;
        }else{
          h += `<div class="field small"><label>${l}</label>
            <input id="r-${k}" type="number" step="${opt}" inputmode="decimal"
              placeholder="—"></div>`;
        }
      });
      h += `</div></div></div>`;
    });
    h += `<div class="panel"><div class="panel-h">
      <span class="panel-t">METs par seance</span></div>
      <div class="panel-b"><div class="grid">`;
    Object.keys(METS_DEFAUT).forEach(n=>{
      const id = "m-" + n.replace(/\s/g,"_");
      h += `<div class="field small"><label>${n}</label>
        <input id="${id}" type="number" step="0.5" inputmode="decimal"></div>`;
    });
    h += `</div>
      <p style="color:var(--dimmer);font-size:12px;margin:10px 0 0">
        METs nets (Compendium ajuste a la baisse pour la musculation :
        les temps de repos comptent).</p>
    </div></div>`;
    root.innerHTML = h;
    root.dataset.built = "1";
    REGLAGES.forEach(g=>g.items.forEach(([k,l,type])=>{
      $("r-"+k).addEventListener("change", e=>{
        const v = type === "select" ? e.target.value : parseFloat(e.target.value);
        if(v === "" || (type !== "select" && Number.isNaN(v))) delete DB.settings[k];
        else DB.settings[k] = v;
        save(); ANA = null;
      });
    }));
    Object.keys(METS_DEFAUT).forEach(n=>{
      const id = "m-" + n.replace(/\s/g,"_");
      $(id).addEventListener("change", e=>{
        const v = parseFloat(e.target.value);
        DB.settings.mets = DB.settings.mets || {};
        if(Number.isNaN(v)) delete DB.settings.mets[n];
        else DB.settings.mets[n] = v;
        save(); ANA = null;
      });
    });
    $("c-go").onclick = calibrer;
  }
  REGLAGES.forEach(g=>g.items.forEach(([k,l,type,opt,def])=>{
    const el = $("r-"+k);
    const v = DB.settings[k];
    el.value = (v !== undefined && v !== null) ? v : def;
  }));
  const mets = {...METS_DEFAUT, ...(DB.settings.mets||{})};
  Object.keys(METS_DEFAUT).forEach(n=>{
    $("m-"+n.replace(/\s/g,"_")).value = mets[n];
  });
  majK();
}
function majK(){
  const k = DB.settings.k_calib;
  $("c-k").textContent = (k !== undefined ? Number(k).toFixed(3) : "1.000")
    + (DB.settings.k_calib_date ? " · " + DB.settings.k_calib_date : "");
}
async function calibrer(){
  const res = $("c-res");
  res.innerHTML = spinner("Calibration…");
  let r;
  try{ r = await runPy(`calibration(_payload, ${+$("c-fenetre").value})`); }
  catch(e){ res.innerHTML = `<div class="note alarm">${esc(e.message||e)}</div>`; return; }
  if(r.erreur){ res.innerHTML = `<div class="note alarm">${esc(r.erreur)}</div>`; return; }
  const enregistre = ()=>{
    DB.settings.k_calib = r.k;
    DB.settings.k_calib_date = new Date().toISOString().slice(0,10);
    save(); ANA = null; majK(); toast("k = " + r.k.toFixed(3) + " enregistre");
  };
  let h = `
    <div class="kv" style="margin-top:10px"><span class="k">k mesure</span>
      <span class="v ${r.plausible?"":"neg"}">${f(r.k,3)}
        <span class="ic">[${f(r.k_bas,2)} ; ${f(r.k_haut,2)}]</span></span></div>
    <div class="kv"><span class="k">TDEE bilan (reference)</span>
      <span class="v">${Math.round(r.tdee)}
        <span class="ic">[${Math.round(r.bas)}–${Math.round(r.haut)}]</span></span></div>
    <div class="kv"><span class="k">TDEE modele (non calibre)</span>
      <span class="v">${Math.round(r.modele_moyen)}
        <span class="ic">ecart ${sgn(r.ecart_kcal,0)}</span></span></div>
    <div class="kv"><span class="k">Pente observee</span>
      <span class="v">${sgn(r.pente_kg_sem,3)} kg/sem · ${r.n_pesees} pesees</span></div>
    <div class="note ${r.plausible?"info":"alarm"}" style="white-space:pre-wrap">${
      esc(r.plausible ? r.diagnostic : r.message + "\n\n" + r.diagnostic)}</div>`;
  if(r.plausible){
    enregistre();
  }else{
    h += `<button class="wide" id="c-force" style="margin-top:10px">
      Enregistrer ce k quand meme</button>`;
  }
  res.innerHTML = h;
  const bf = $("c-force");
  if(bf) bf.onclick = ()=>{ enregistre(); bf.remove(); };
}

/* ---------- Navigation ---------- */
const VUES = {saisie:null, seance:vueSeance, courbes:vueCourbes,
              analyse:vueAnalyse, perfs:vuePerfs, reglages:vueReglages};
function nav(v){
  Object.keys(VUES).forEach(k=>{
    $("v-"+k).classList.toggle("hide", k !== v);
    $("n-"+k).setAttribute("aria-selected", k === v);
  });
  if(VUES[v]) VUES[v]();
  $("hdr-stat").textContent =
    v === "saisie" ? jour :
    v === "seance" ? DB.seances.length + " seances" :
    v === "reglages" ? "reglages" : "moteur python";
}

/* ---------- Import / export ---------- */
function exporter(){
  const nom = "suivi_coach_" + new Date().toISOString().slice(0,10) + ".json";
  const b = new Blob([JSON.stringify(DB,null,1)], {type:"application/json"});
  const u = URL.createObjectURL(b);
  const a = document.createElement("a"); a.href = u; a.download = nom;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(u), 1000);
  toast("Exporte — enregistre dans Fichiers");
}
function importer(file){
  const r = new FileReader();
  r.onload = ()=>{
    try{
      const d = JSON.parse(r.result);
      const nj = Object.keys(d.entries||{}).length;
      Object.assign(DB.entries, d.entries||{});
      const vus = new Set(DB.seances.map(s=>s.date+"|"+s.seance));
      (d.seances||[]).forEach(s=>{ if(!vus.has(s.date+"|"+s.seance)) DB.seances.push(s); });
      DB.seances.sort((a,b)=> a.date<b.date?-1:a.date>b.date?1:0);
      // On fusionne les reglages sans ecraser ceux deja presents : reimporter
      // ne doit pas remettre k_calib a 1 et perdre la calibration.
      DB.settings = {...(d.settings||{}), ...DB.settings};
      if(d._source && d._source.lundi_semaine_1 && !DB.settings.lundi_semaine_1)
        DB.settings.lundi_semaine_1 = d._source.lundi_semaine_1;
      save(); chargeJour(); ANA = null;
      toast(nj + " jours importes");
    }catch(e){ toast("JSON illisible", true); }
  };
  r.readAsText(file);
}
function wipe(){
  if(!confirm("Tout effacer ? Les donnees non exportees seront perdues.")) return;
  if(!confirm("Vraiment tout effacer ? Cette action est irreversible.")) return;
  DB = {entries:{}, seances:[], settings:{}};
  save(); ANA = null; chargeJour();
  toast("Donnees effacees", true);
}

/* ---------- Init ---------- */
load(); buildSaisie(); stats(); chargeJour();
$("d-jour").addEventListener("change", e=>{ jour = e.target.value; chargeJour(); });
$("b-prev").onclick = ()=>decale(-1);
$("b-next").onclick = ()=>decale(1);
$("b-export").onclick = exporter;
$("b-import").onclick = ()=>$("f-file").click();
$("f-file").onchange = e=>{ if(e.target.files[0]) importer(e.target.files[0]); };
$("b-wipe").onclick = wipe;
Object.keys(VUES).forEach(k=> $("n-"+k).onclick = ()=>nav(k));
nav("saisie");

if("serviceWorker" in navigator){
  addEventListener("load", ()=>navigator.serviceWorker.register("sw.js").catch(()=>{}));
}
