// Prüfungs-KI – Offline-Web-App: WebLLM + verschlüsselte Obsidian-Notizen
let _wl = null;
const WL = async () => (_wl ||= await import("./lib/web-llm.js"));
import { marked } from "./lib/marked.js";

const $ = (s) => document.querySelector(s);
const LS = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let DATA = null;      // {v, notes:[{p,t,c}], agent}
let INDEX = null;     // Suchindex
let ROUTES = [];      // Stichwort → Notiz aus AGENT.md
let RULES = [];       // Formelsammlung-Abschnitte und Werkstofftabelle
const DEFAULT_LAPTOP = "";
let engine = null, engineModel = null, busy = false;

/* ---------- Status ---------- */
function status(t, on, pct) {
  $("#stxt").textContent = t;
  $("#dot").classList.toggle("on", !!on);
  const bar = $("#bar");
  if (pct == null) bar.style.display = "none";
  else { bar.style.display = "block"; bar.firstElementChild.style.width = Math.round(pct * 100) + "%"; }
}

/* ---------- Ansichten ---------- */
const views = { tChat: "#chat", tNotes: "#notes", tSet: "#setv" };
for (const id of Object.keys(views)) {
  $("#" + id).addEventListener("click", () => show(id));
}
function show(id) {
  for (const [b, v] of Object.entries(views)) {
    $("#" + b).setAttribute("aria-pressed", b === id);
    $(v).classList.toggle("on", b === id);
  }
  $("#ask").style.display = id === "tChat" ? "flex" : "none";
}

/* ---------- Entschlüsseln ---------- */
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function deriveKey(pw, salt, iter) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" }, base,
    { name: "AES-GCM", length: 256 }, true, ["decrypt"]);
}
async function decrypt(blob, pw) {
  const key = await deriveKey(pw, b64(blob.salt), blob.iter);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(blob.iv) }, key, b64(blob.ct));
  return JSON.parse(new TextDecoder().decode(plain));
}
async function fetchBlob(fresh) {
  const r = await fetch("notes.enc" + (fresh ? "?t=" + Date.now() : ""), { cache: fresh ? "no-store" : "default" });
  if (!r.ok) throw new Error("notes.enc nicht erreichbar");
  return r.json();
}
async function unlock(pw, fresh) {
  const blob = await fetchBlob(fresh);
  DATA = await decrypt(blob, pw);
  LS.set("pk-pw", pw);
  buildIndex();
  renderList("");
  $("#info").textContent = `Notizen: ${DATA.notes.length} · Stand ${DATA.v}`;
  return blob;
}

/* ---------- Suche (BM25) ---------- */
const STOP = new Set("der die das den dem des ein eine einer eines einem einen und oder ist sind war wie was wer wo welche welcher welches mit von zu im in am an auf aus bei fur fuer ueber unter nach vor bis durch als auch nicht kein keine sich es er sie wir ihr man wird werden kann muss soll darf hat haben bei beim zum zur so dass ob wenn dann aber noch nur sehr mehr ca bzw z b".split(" "));
function norm(s) {
  return s.toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/[àáâ]/g, "a").replace(/[èéê]/g, "e");
}
function stem(w) {
  if (w.length > 5) { for (const e of ["ungen", "ung", "en", "er", "es", "e", "n", "s"]) if (w.endsWith(e)) return w.slice(0, -e.length); }
  return w;
}
function toks(s) {
  const n = norm(s);
  const t = n.split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);
  for (const m of n.matchAll(/\b([a-z]{1,2}) ?(\d+)/g)) t.push(m[1] + m[2]);   // S 24 → s24, Tr 20 → tr20
  return t;
}
// feste Wegweiser für Fälle, die die Wortsuche schlecht trifft
const EXTRA = [
  [/\b(s|tr|rd|g|m|unc|unf)\s?\d+([.,]\d+)?\s?[x×]|gewinde|steigung/i, "60 Technisches Zeichnen/Gewinde.md"],
  [/\b[a-z]\d{1,2}\s*\/\s*[a-z]\d{1,2}\b|passung|spiel|übermass/i, "60 Technisches Zeichnen/Passungstabelle ISO 286.md"],
  [/gleichlauf|gegenlauf/i, "40 Fertigungstechnik/Fräsen.md"],
];
function chunkNote(n) {
  const parts = [];
  const lines = n.c.replace(/^---[\s\S]*?---\n/, "").split("\n");
  let head = n.t, buf = [];
  const flush = () => {
    const txt = buf.join("\n").trim();
    if (txt.length > 20 && !/› (Quellen|Verwandte Themen)\s*$/.test(head)) {
      for (let i = 0; i < txt.length; i += 1800) parts.push({ note: n, head, text: txt.slice(i, i + 1900) });
    }
    buf = [];
  };
  for (const l of lines) {
    if (/^#{1,3} /.test(l) && buf.join("").length > 300) { flush(); head = n.t + " › " + l.replace(/^#+ /, ""); }
    buf.push(l);
  }
  flush();
  return parts;
}
function buildIndex() {
  const docs = [];
  for (const n of DATA.notes) for (const c of chunkNote(n)) docs.push(c);
  // Regeln aus AGENT.md
  RULES = []; ROUTES = [];
  const ag = DATA.agent || "";
  const fs = ag.split(/\n# /).find((s) => s.startsWith("Formelsammlung"));
  if (fs) for (const sec of fs.split(/\n### /).slice(1)) RULES.push({ head: "Formelsammlung › " + sec.split("\n")[0], text: "### " + sec.trim() });
  const wt = ag.split(/\n# /).find((s) => s.startsWith("Werkstofftabelle"));
  if (wt) for (const row of wt.split("\n").filter((l) => /^\| \*\*/.test(l))) RULES.push({ head: "Werkstofftabelle", text: row, code: norm(row.match(/\*\*(.+?)\*\*/)[1]) });
  const sw = ag.split(/\n# /).find((s) => s.startsWith("Stichwort"));
  if (sw) for (const l of sw.split("\n").filter((x) => x.startsWith("- "))) {
    const m = l.match(/^- (.+?) → `([^`]+)`(.*)$/);
    const keys = (m ? m[1] : l.slice(2).split(":")[0]).split(/[,/]| oder /).map((k) => toks(k.replace(/\*|„|“/g, ""))).filter((k) => k.length);
    ROUTES.push({ keys, path: m ? m[2] : null, hint: l.slice(2).replace(/`/g, "") });
  }
  for (const r of RULES) docs.push({ note: { p: "Formelsammlung", t: "Formelsammlung (Rechenregeln)" }, head: r.head, text: r.text, rule: true });
  const df = new Map(); let total = 0;
  for (const d of docs) {
    d.tk = [...toks(d.text), ...toks(d.head), ...toks(d.head), ...toks(d.head)];
    d.tf = new Map(); for (const t of d.tk) d.tf.set(t, (d.tf.get(t) || 0) + 1);
    for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    total += d.tk.length;
  }
  INDEX = { docs, df, avg: total / docs.length, N: docs.length };
}
function search(q, k = 8) {
  const qt = [...new Set(toks(q))];
  const nq = norm(q);
  const routed = new Set(), hints = [];
  for (const r of ROUTES) {
    if (r.keys.some((kw) => kw.every((t) => qt.includes(t) || nq.includes(t)))) {
      if (r.path) routed.add(r.path);
      hints.push(r.hint);
    }
  }
  for (const [re, p] of EXTRA) if (re.test(q)) routed.add(p);
  const { docs, df, avg, N } = INDEX;
  const res = [];
  for (const d of docs) {
    let s = 0;
    for (const t of qt) {
      const f = d.tf.get(t); if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.tk.length / avg));
    }
    if (routed.has(d.note.p)) s = s * 1.6 + 4 + (s > 0 ? 0 : 0.01);
    if (s > 0) res.push({ d, s });
  }
  res.sort((a, b) => b.s - a.s);
  const top = res.length ? res[0].s : 0;
  while (res.length > 2 && res[res.length - 1].s < top * 0.3) res.pop();
  const mats = RULES.filter((r) => r.code && new RegExp("(^|[^a-z0-9])" + r.code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "($|[^a-z0-9])").test(nq));
  return { hits: res.slice(0, k), hints, mats };
}

/* ---------- Kontext für die KI ---------- */
const SYS = `Du bist ein Prüfungsassistent für einen Polymechaniker-Lernenden in der Schweiz (Berufsschule). Recht = Schweizer Recht (ZGB, OR, StGB, BV mit „Art.“). Schreibe ss statt ß. Antworte auf Deutsch, kurz und vollständig.
Du bekommst Auszüge aus den Notizen des Lernenden. Stütze dich zuerst auf diese Auszüge und übernimm Fakten genau. Steht die Antwort nicht darin, antworte aus Fachwissen (Fachkunde Metall).
RECHENAUFGABEN: Rechne NIE im Kopf. Schreibe als Erstes NUR einen Codeblock in JavaScript (kein Python), eine Zeile, alle Werte als Objekt zurückgeben, z. B.
\`\`\`js
const n=120*1000/(Math.PI*40); return {n};
\`\`\`
Danach hörst du auf. Du bekommst das Ergebnis und schreibst dann die Lösung. Einheiten vorher umrechnen (mm→m, min→s, kN→N, g = 9.81 m/s²). Winkel: Math.sin(w*Math.PI/180).
AUSWAHLFRAGEN (A, B, C …): Prüfe jede Option einzeln als Liste „A) … ✓/✗ kurzer Grund“. Bei NICHT / KEIN / FALSCH ist die gesuchte Option die mit ✗. Die Option muss in allen Wörtern zur Begründung passen.
AUFZÄHLUNGEN („Nenne“, „Welche … gibt es“): alle Punkte aus der Notiz.
Formeln als einfachen Text, kein LaTeX.
Letzte Zeile immer: „Antwort: …“ (bei Auswahl: „Antwort: <Buchstabe>) <Optionstext>“).`;

function buildContext(q) {
  const { hits, hints, mats } = search(q, laptop() ? 12 : 10);
  let budget = laptop() ? 9000 : 6200, parts = [], used = new Set(), seen = new Set();
  const add = (label, text) => { if (budget <= 300) return; const t = text.slice(0, budget); parts.push(`### ${label}\n${t}`); budget -= t.length + 20; };
  if (mats.length) add("Werkstofftabelle", mats.map((m) => m.text).join("\n"));
  if (hints.length) add("Wichtige Regeln", hints.slice(0, 4).join("\n"));
  for (const { d } of hits) {
    const key = d.head + d.text.slice(0, 40);
    if (seen.has(key)) continue; seen.add(key);
    add(d.head, d.text);
    if (!d.rule) used.add(d.note.p);
  }
  return { ctx: parts.join("\n\n"), sources: [...used].slice(0, 4) };
}

/* ---------- Laptop (Ollama über Tailscale) ---------- */
const laptop = () => $("#backend").value === "laptop";
const lurl = () => ($("#lurl").value.trim() || "").replace(/\/+$/, "");
async function laptopCheck() {
  if (!lurl()) { status("Laptop-Adresse fehlt (⚙ Einstellungen)", false); return false; }
  try {
    const r = await fetch(lurl() + "/api/tags", { cache: "no-store" });
    const j = await r.json();
    const ok = (j.models || []).some((m) => m.name === LMODEL);
    status(ok ? "KI bereit · Laptop (qwen3.5)" : "Laptop erreichbar, aber Modell fehlt", ok);
    return ok;
  } catch {
    status("Laptop nicht erreichbar – läuft er, und ist Tailscale auf beiden Geräten an?", false);
    return false;
  }
}
const LMODEL = "qwen3.5:latest";
async function streamLaptop(messages, out, maxTok, stopOnCode) {
  const ctl = new AbortController();
  const r = await fetch(lurl() + "/api/chat", {
    method: "POST", signal: ctl.signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: LMODEL, messages, stream: true, think: $("#think").checked, keep_alive: "3h",
      options: { num_ctx: 20480, temperature: 0.2, num_predict: maxTok, repeat_penalty: 1.1 } }),
  });
  if (!r.ok) throw new Error("Laptop antwortet mit " + r.status);
  const rd = r.body.getReader(), dec = new TextDecoder();
  let txt = "", buf = "";
  try {
    while (true) {
      const { value, done } = await rd.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const j = JSON.parse(line);
        txt += j.message?.content || "";
      }
      out.innerHTML = md(txt) || '<span class="think">denkt nach …</span>';
      if (stopOnCode && /```(js|javascript)?\s*\n[\s\S]+?\n?```/.test(txt)) { ctl.abort(); break; }
    }
  } catch (e) { if (e.name !== "AbortError") throw e; }
  return txt.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
}

/* ---------- KI-Modell (Handy, offline) ---------- */
async function modelId() {
  const base = $("#model").value;
  let f16 = false;
  try { const a = await navigator.gpu.requestAdapter(); f16 = !!a && a.features.has("shader-f16"); } catch {}
  return `${base}-${f16 ? "q4f16_1" : "q4f32_1"}-MLC`;
}
async function loadModel() {
  if (!navigator.gpu) {
    status("Dieser Browser hat kein WebGPU. Bitte Chrome (aktuell) verwenden.", false);
    return false;
  }
  const id = await modelId();
  if (engine && engineModel === id) return true;
  try { await navigator.storage?.persist?.(); } catch {}
  $("#loadBtn").disabled = true;
  status("Lade KI …", false, 0);
  try {
    if (engine) { try { await engine.unload(); } catch {} }
    const w = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    const webllm = await WL();
    engine = await webllm.CreateWebWorkerMLCEngine(w, id, {
      initProgressCallback: (p) => status(p.text.replace(/Fetching param cache/i, "Lade Modell").slice(0, 90), false, p.progress),
    }, { context_window_size: 4096 });
    engineModel = id;
    LS.set("pk-model", $("#model").value);
    status(`KI bereit · ${id.split("-q")[0]} · offline`, true);
    $("#empty").querySelector("button").hidden = true;
    return true;
  } catch (e) {
    engine = null; engineModel = null;
    const msg = String(e && e.message || e);
    status(/memory|OOM|device lost|allocation/i.test(msg)
      ? "Zu wenig Speicher für dieses Modell. Unter ⚙ ein kleineres wählen."
      : "Laden fehlgeschlagen: " + msg.slice(0, 120), false);
    $("#loadBtn").disabled = false;
    return false;
  }
}

/* ---------- Rechnen ---------- */
function runJs(code) {
  code = code.trim().replace(/^\s*(let|var) /gm, "let ");
  const lib = "const {PI,sqrt,sin,cos,tan,asin,acos,atan,atan2,abs,round,floor,ceil,pow,log,log10,exp,min,max}=Math;";
  let r;
  try { r = new Function(lib + code)(); } catch (e) {
    if (!/return/.test(code)) r = new Function(lib + "return (" + code.replace(/;\s*$/, "") + ")")();
    else throw e;
  }
  if (r === undefined && !/return/.test(code)) {
    const last = code.split(";").map((s) => s.trim()).filter(Boolean).pop();
    r = new Function(lib + code + ";return (" + last + ")")();
  }
  const fmt = (v) => typeof v === "number" ? +v.toPrecision(10) : v;
  if (r && typeof r === "object") { const o = {}; for (const [k, v] of Object.entries(r)) o[k] = fmt(v); return JSON.stringify(o); }
  return String(fmt(r));
}

/* ---------- Chat ---------- */
function addMsg(cls, html) {
  $("#empty").hidden = true;
  const d = document.createElement("div");
  d.className = "msg " + cls; d.innerHTML = html;
  $("#chat").appendChild(d);
  d.scrollIntoView({ block: "end" });
  return d;
}
function md(t) {
  t = t.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
  return marked.parse(t.replace(/\[\[([^\]|]+)(\|([^\]]+))?\]\]/g, (_, a, __, b) => `[${b || a}](#note:${encodeURIComponent(a)})`));
}
async function stream(messages, out, maxTok, stopOnCode) {
  if (laptop()) return streamLaptop(messages, out, maxTok + 400, stopOnCode);
  const chunks = await engine.chat.completions.create({
    messages, stream: true, temperature: 0.2, top_p: 0.9, max_tokens: maxTok,
    extra_body: { enable_thinking: $("#think").checked },
  });
  let txt = "";
  for await (const c of chunks) {
    txt += c.choices[0]?.delta?.content || "";
    out.innerHTML = md(txt) || '<span class="think">denkt nach …</span>';
    if (stopOnCode && /```(js|javascript)?\s*\n[\s\S]+?\n?```/.test(txt.replace(/<think>[\s\S]*?<\/think>/g, ""))) {
      try { engine.interruptGenerate(); } catch {}
      break;
    }
  }
  return txt.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
}
/* ---------- Laptop: wie Smart Second Brain mit Tools ---------- */
const TOOLS = [
  { type: "function", function: { name: "execute_javascript", description: "Führt JavaScript aus und gibt das Ergebnis zurück. Für alle Rechnungen. Code muss mit return enden.",
    parameters: { type: "object", properties: { code: { type: "string", description: "JavaScript-Code, z. B. const n=120*1000/(Math.PI*40); return {n};" } }, required: ["code"] } } },
  { type: "function", function: { name: "read_content", description: "Liest eine Notiz vollständig. Pfad wie im Notiz-Verzeichnis, z. B. 80 ABU/Strafrecht.md",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "search_notes", description: "Sucht in allen Notizen nach einem Stichwort.",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } },
];
function sysLaptop() {
  const ag = (DATA.agent || "").replace(/^---[\s\S]*?---\n/, "").replace("{{date}}", new Date().toLocaleDateString("de-CH"));
  return (ag || SYS) + "\n\n# Hinweis Handy-App\nIn der Nachricht stehen bereits passende Notiz-Auszüge. Reichen sie, antworte direkt daraus. Sonst `read_content` für die ganze Notiz. Rechnungen IMMER mit `execute_javascript`.";
}
function runTool(name, args) {
  if (name === "execute_javascript") return runJs(args.code || args.script || "");
  if (name === "read_content") {
    const p = String(args.path || args.file || "").replace(/^Notizen\//, "");
    const n = DATA.notes.find((x) => x.p === p) || DATA.notes.find((x) => x.p.endsWith(p) || x.t === p.replace(/\.md$/, "").split("/").pop());
    return n ? n.c.slice(0, 14000) : "Notiz nicht gefunden: " + p;
  }
  if (name === "search_notes") {
    return search(String(args.query || ""), 6).hits.map(({ d }) => `## ${d.note.p} – ${d.head}\n${d.text.slice(0, 900)}`).join("\n\n") || "Nichts gefunden.";
  }
  return "Unbekanntes Tool";
}
async function chatLaptop(messages, out) {
  const r = await fetch(lurl() + "/api/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: LMODEL, messages, tools: TOOLS, stream: true, think: $("#think").checked, keep_alive: "3h",
      options: { num_ctx: 20480, temperature: 0.2, num_predict: 1200, repeat_penalty: 1.1 } }),
  });
  if (!r.ok) throw new Error("Laptop antwortet mit " + r.status);
  const rd = r.body.getReader(), dec = new TextDecoder();
  let txt = "", buf = "", calls = [];
  while (true) {
    const { value, done } = await rd.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      const j = JSON.parse(line);
      txt += j.message?.content || "";
      if (j.message?.tool_calls) calls.push(...j.message.tool_calls);
    }
    out.innerHTML = md(txt) || '<span class="think">denkt nach …</span>';
  }
  return { txt, calls };
}
async function askLaptop(q, box) {
  const { ctx, sources } = buildContext(q);
  const msgs = [{ role: "system", content: sysLaptop() },
    { role: "user", content: `${q}\n\n[Notiz-Auszüge zur Frage:\n${ctx}]\n\n[Prüfungsregel: Theoriefrage → aus den Auszügen bzw. Tool read_content mit der passenden Notiz. Rechenaufgabe → ZUERST Tool execute_javascript. Auswahlfrage mit A) B) C): zuerst JEDE Option einzeln als Liste prüfen „A) … ✓ oder ✗ + Grund“; bei NICHT/KEIN/FALSCH die Option mit ✗ wählen, sonst die mit ✓. Erst danach antworten.]` }];
  box.innerHTML = "";
  for (let round = 0; round < 5; round++) {
    const out = document.createElement("div"); box.appendChild(out);
    const { txt, calls } = await chatLaptop(msgs, out);
    if (!calls.length || round === 4) { if (!txt.trim()) out.innerHTML = '<span class="err">Keine Antwort erhalten.</span>'; break; }
    if (!txt.trim()) out.innerHTML = "";
    msgs.push({ role: "assistant", content: txt, tool_calls: calls });
    for (const c of calls) {
      const name = c.function?.name; let args = c.function?.arguments || {};
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { code: args }; } }
      let res; try { res = runTool(name, args); } catch (e) { res = "Fehler: " + e.message; }
      if (name === "read_content" && args.path) sources.unshift(String(args.path));
      const shown = name === "execute_javascript" ? `Rechnung: ${args.code}\n= ${res}` : `${name === "read_content" ? "liest" : "sucht"}: ${args.path || args.query}`;
      out.insertAdjacentHTML("beforeend", `<div class="calc">${esc(shown)}</div>`);
      msgs.push({ role: "tool", content: String(res), tool_name: name });
    }
  }
  return [...new Set(sources)].slice(0, 4);
}

async function ask(q) {
  if (busy || !q.trim()) return;
  if (!DATA) { $("#lock").classList.add("on"); return; }
  busy = true; $("#send").disabled = true;
  addMsg("q", esc(q));
  const box = addMsg("a", '<span class="think">sucht in den Notizen …</span>');
  try {
    if (!(laptop() ? await laptopCheck() : await loadModel())) { box.innerHTML = '<span class="err">Die KI ist nicht geladen.</span>'; return; }
    const t0 = performance.now();
    if (laptop()) {
      const srcs = await askLaptop(q, box);
      const src = document.createElement("div"); src.className = "src";
      src.innerHTML = srcs.map((p) => `<button data-note="${esc(p)}">${esc(p.split("/").pop().replace(/\.md$/, ""))}</button>`).join("")
        + `<button disabled>${((performance.now() - t0) / 1000).toFixed(0)} s</button>`;
      box.appendChild(src);
      return;
    }
    const { ctx, sources } = buildContext(q);
    const user = `Notizen-Auszüge:\n${ctx}\n\n---\nAufgabe: ${q}\n\n[Prüfungsregel: Theoriefrage → aus den Auszügen antworten. Rechenaufgabe → ZUERST nur den js-Codeblock. Auswahlfrage → jede Option einzeln mit ✓/✗ prüfen, dann antworten.]`;
    const msgs = [{ role: "system", content: SYS }, { role: "user", content: user }];
    const a1 = document.createElement("div"); box.innerHTML = ""; box.appendChild(a1);
    let ans = await stream(msgs, a1, 900, true);
    const m = ans.match(/```(?:js|javascript)?\s*\n?([\s\S]+?)```/);
    if (m) {
      let res, ok = true;
      try { res = runJs(m[1]); } catch (e) { ok = false; res = "Fehler: " + e.message; }
      a1.innerHTML = `<div class="calc">Rechnung: ${esc(m[1].trim())}\n= ${esc(res)}</div>`;
      const a2 = document.createElement("div"); box.appendChild(a2);
      msgs.push({ role: "assistant", content: "```js\n" + m[1].trim() + "\n```" });
      msgs.push({ role: "user", content: ok
        ? `Ergebnis der Rechnung: ${res}\nSchreibe jetzt die Lösung: pro gesuchter Grösse eine Zeile „Formel = eingesetzte Werte = Ergebnis mit Einheit“ (Zahlen aus dem Ergebnis übernehmen, sinnvoll runden). Bei Auswahl die nächstliegende Option. Letzte Zeile: „Antwort: …“`
        : `Die Rechnung hatte einen Fehler (${res}). Rechne sorgfältig Schritt für Schritt selbst und schreibe die Lösung. Letzte Zeile: „Antwort: …“` });
      ans = await stream(msgs, a2, 600, false);
    }
    const src = document.createElement("div"); src.className = "src";
    src.innerHTML = sources.map((p) => `<button data-note="${esc(p)}">${esc(p.split("/").pop().replace(/\.md$/, ""))}</button>`).join("")
      + `<button disabled>${((performance.now() - t0) / 1000).toFixed(0)} s</button>`;
    box.appendChild(src);
  } catch (e) {
    box.insertAdjacentHTML("beforeend", `<p class="err">Fehler: ${esc(e.message || e)}</p>`);
  } finally {
    busy = false; $("#send").disabled = false;
  }
}
$("#ask").addEventListener("submit", (e) => { e.preventDefault(); const q = $("#q").value; $("#q").value = ""; ask(q); });
$("#q").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer:coarse)").matches) { e.preventDefault(); $("#ask").requestSubmit(); } });
$("#loadBtn").addEventListener("click", () => laptop() ? laptopCheck() : loadModel());

/* ---------- Notizen ---------- */
function renderList(q) {
  const list = $("#list"), doc = $("#doc");
  doc.hidden = true; list.hidden = false; $("#nBack").hidden = true;
  if (!DATA) { list.innerHTML = ""; return; }
  let items;
  if (q.trim()) {
    const seen = new Set(); items = [];
    for (const { d } of search(q, 40).hits) {
      if (d.rule || seen.has(d.note.p)) continue; seen.add(d.note.p);
      items.push({ n: d.note, sub: d.head });
    }
    list.innerHTML = items.map((i) => `<button data-note="${esc(i.n.p)}">${esc(i.n.t)}<small>${esc(i.sub)}</small></button>`).join("") || '<p class="hint">Nichts gefunden.</p>';
    return;
  }
  const by = {};
  for (const n of DATA.notes) (by[n.p.split("/")[0]] ||= []).push(n);
  list.innerHTML = Object.keys(by).sort().map((f) => `<h3>${esc(f)}</h3>` + by[f].map((n) => `<button data-note="${esc(n.p)}">${esc(n.t)}</button>`).join("")).join("");
}
function openNote(key) {
  if (!DATA) return;
  const n = DATA.notes.find((x) => x.p === key || x.t === key || x.t.toLowerCase() === key.toLowerCase());
  if (!n) return;
  show("tNotes");
  $("#list").hidden = true; $("#nBack").hidden = false;
  const doc = $("#doc"); doc.hidden = false;
  doc.innerHTML = `<p class="hint">${esc(n.p)}</p>` + md(n.c.replace(/^---[\s\S]*?---\n/, ""));
  $("#notes").scrollTop = 0;
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-note]");
  if (b) { openNote(b.dataset.note); return; }
  const a = e.target.closest('a[href^="#note:"]');
  if (a) { e.preventDefault(); openNote(decodeURIComponent(a.getAttribute("href").slice(6))); }
});
let nqT; $("#nq").addEventListener("input", (e) => { clearTimeout(nqT); nqT = setTimeout(() => renderList(e.target.value), 200); });
$("#nBack").addEventListener("click", () => renderList($("#nq").value));

/* ---------- Einstellungen ---------- */
$("#model").addEventListener("change", () => { LS.set("pk-model", $("#model").value); if (engine) loadModel(); });
$("#backend").addEventListener("change", () => { LS.set("pk-backend", $("#backend").value); syncBackend(); });
$("#lurl").addEventListener("change", () => { LS.set("pk-lurl", lurl()); if (laptop()) laptopCheck(); });
function syncBackend() {
  $("#offOpts").hidden = laptop(); $("#lapOpts").hidden = !laptop();
  $("#loadBtn").textContent = laptop() ? "Verbindung prüfen" : "KI laden";
  $("#hintFirst").textContent = laptop() ? "Die KI läuft auf deinem Laptop. Tailscale muss auf Handy und Laptop eingeschaltet sein." : "Beim ersten Start wird das Modell einmal geladen (WLAN empfohlen). Danach geht alles offline.";
}
$("#think").addEventListener("change", () => LS.set("pk-think", $("#think").checked ? "1" : ""));
$("#newchat").addEventListener("click", () => { for (const m of document.querySelectorAll("#chat .msg")) m.remove(); $("#empty").hidden = false; show("tChat"); });
$("#upd").addEventListener("click", async () => {
  try { await unlock(LS.get("pk-pw"), true); $("#info").textContent += " · aktualisiert"; }
  catch (e) { $("#info").textContent = "Aktualisieren nicht möglich (offline?)"; }
});
$("#delModel").addEventListener("click", async () => {
  try { const id = await modelId(); await (await WL()).deleteModelAllInfoInCache(id); $("#info").textContent = "Modell gelöscht."; engine = null; engineModel = null; }
  catch (e) { $("#info").textContent = "Löschen fehlgeschlagen: " + e.message; }
});
$("#logout").addEventListener("click", () => { LS.del("pk-pw"); location.reload(); });
$("#lockf").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#pwerr").textContent = "Prüfe …";
  try { await unlock($("#pw").value.trim(), navigator.onLine); $("#lock").classList.remove("on"); $("#pwerr").textContent = ""; afterUnlock(); }
  catch { $("#pwerr").textContent = "Passwort falsch oder Notizen nicht geladen."; }
});

/* ---------- Start ---------- */
async function afterUnlock() {
  status(`Notizen bereit (${DATA.notes.length}, Stand ${DATA.v})`, false);
  if (laptop()) { laptopCheck(); return; }
  try {
    const id = await modelId();
    if (await (await WL()).hasModelInCache(id)) loadModel();
    else status(`Notizen bereit · KI noch nicht geladen (einmalig, WLAN empfohlen)`, false);
  } catch {}
}
(async function start() {
  show("tChat");
  const m = LS.get("pk-model"); if (m) $("#model").value = m;
  $("#think").checked = LS.get("pk-think") === "1";
  const qs = new URLSearchParams(location.search);
  if (qs.get("laptop")) { LS.set("pk-lurl", qs.get("laptop")); LS.set("pk-backend", "laptop"); history.replaceState(null, "", location.pathname); }
  $("#backend").value = LS.get("pk-backend") || "laptop";
  $("#lurl").value = LS.get("pk-lurl") || DEFAULT_LAPTOP;
  syncBackend();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  const pw = LS.get("pk-pw");
  if (!pw) { $("#lock").classList.add("on"); status("Gesperrt", false); return; }
  try {
    await unlock(pw, navigator.onLine);
  } catch {
    try { await unlock(pw, false); } catch { $("#lock").classList.add("on"); return; }
  }
  afterUnlock();
})();
if (location.hash === "#debug") window.__pk = { buildContext, runJs, search };
