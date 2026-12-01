// Função "banco" do Supabase: busca no Pluggy (Meu Pluggy, Open Finance) as contas e transações dos bancos conectados
// e, se pedido, sugere a categoria com a IA. O app nunca fala direto com o Pluggy.
// Segredos (Supabase > Edge Functions > Secrets): PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET (do dashboard.pluggy.ai).
// Os Item IDs (um por banco conectado) ficam no app, em Bancos > Conexões.
// A IA usa o mesmo segredo ANTHROPIC_API_KEY da função "voz".
// Segurança: só responde para quem está logado no app E está no segredo BANCO_USUARIOS (ou é membro dessa conta, na tabela
// "membros", como a Tainá; o membro só recebe os bancos marcados como dele); só o site do app pode chamar pelo navegador (CORS);
// só faz leituras no Pluggy (GET), nunca pagamento ou transferência.
// Avisos no celular (Web Push): o agendador do Supabase (pg_cron, ver supabase/avisos.sql) chama esta função de hora em hora com
// {acao:"cron"} e o código secreto guardado em app_segredos; ela busca os bancos e avisa os aparelhos inscritos (push_inscricoes)
// sobre os movimentos novos. As chaves dos avisos (VAPID) são criadas aqui na primeira vez e ficam em app_segredos, que ninguém
// lê pelo site. Grava só nas tabelas push_vistos (o que já foi avisado) e push_inscricoes (apaga aparelho que saiu).
// Avisos capturados no celular (desde 30/11/2026, ver supabase/avisos-celular.sql): o MacroDroid, no Android, manda o texto da
// notificação do app do banco para esta função com ?aviso=CÓDIGO (código de cada pessoa, gerado no app; aqui só o hash dele).
// A IA lê valor, loja e conta e grava em banco_avisos; o app mostra na caixa "Para confirmar". Grava em banco_tokens e banco_avisos.
import Anthropic from "npm:@anthropic-ai/sdk";

// Só o site do app pode chamar a função pelo navegador.
const ORIGENS = ["https://oseiasoc9-droid.github.io"];
let CORS: Record<string, string> = {};
const cors = (req: Request) => {
  const o = req.headers.get("Origin") || "";
  CORS = {
    "Access-Control-Allow-Origin": ORIGENS.includes(o) ? o : ORIGENS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

const API = "https://api.pluggy.ai";
let chave = "", chaveAte = 0;
async function pluggyKey(): Promise<string> {
  if (chave && Date.now() < chaveAte) return chave;
  const clientId = Deno.env.get("PLUGGY_CLIENT_ID"), clientSecret = Deno.env.get("PLUGGY_CLIENT_SECRET");
  if (!clientId || !clientSecret) throw new Error("sem chave do Pluggy");
  const r = await fetch(`${API}/auth`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientId, clientSecret }) });
  if (!r.ok) throw new Error(`Pluggy recusou a chave (${r.status})`);
  const d = await r.json();
  chave = d.apiKey;
  chaveAte = Date.now() + 90 * 60_000; // a chave do Pluggy vale 2 horas
  return chave;
}
async function get(path: string) {
  const r = await fetch(API + path, { headers: { "X-API-KEY": await pluggyKey() } });
  if (!r.ok) { console.error("Pluggy", path.split("?")[0], r.status, (await r.text()).slice(0, 300)); throw new Error(`o Pluggy respondeu ${r.status}`); }
  return r.json();
}
const dia = (s: unknown) => (typeof s === "string" ? s.slice(0, 10) : "");
const ehId = (s: string) => /^[0-9a-f-]{20,40}$/i.test(s);

async function buscar(itens: string[], desde: string, comInvest = true) {
  const conexoes: unknown[] = [], contas: unknown[] = [], txs: unknown[] = [], investimentos: unknown[] = [], erros: string[] = [];
  for (const item of itens) {
    try {
      const it = await get(`/items/${item}`);
      conexoes.push({ id: item, banco: it.connector?.name || "", status: it.status || "", erro: it.error?.message || it.statusDetail?.message || "", atualizado: it.lastUpdatedAt || it.updatedAt || "" });
      // caixinhas, cofrinhos e outros investimentos (só o saldo; se o banco não informar, segue sem eles)
      if (comInvest) try {
        const iv = await get(`/investments?itemId=${item}`);
        for (const v of iv.results || []) {
          investimentos.push({
            id: v.id, item, banco: it.connector?.name || "", nome: v.name || "", tipo: v.type || "", sub: v.subtype || "",
            saldo: typeof v.balance === "number" ? v.balance : (typeof v.amount === "number" ? v.amount : null),
            data: dia(v.date || v.lastMonthRate?.date || ""), dono: v.owner || "",
          });
        }
      } catch (_) { /* sem investimentos neste banco */ }
      const ac = await get(`/accounts?itemId=${item}`);
      for (const a of ac.results || []) {
        contas.push({
          id: a.id, item, tipo: a.type, sub: a.subtype, nome: a.marketingName || a.name || "", num: a.number || "",
          dono: a.owner || "", doc: a.taxNumber || "", saldo: typeof a.balance === "number" ? a.balance : null,
          banco: it.connector?.name || "",
        });
        let next = `?accountId=${a.id}&dateFrom=${desde}`;
        for (let pag = 0; next && pag < 20; pag++) {
          const q = next.startsWith("?") ? next : "?" + next;
          const r = await get(`/v2/transactions${q}${q.includes("dateFrom=") ? "" : `&dateFrom=${desde}`}`);
          for (const t of r.results || []) {
            const cc = t.creditCardMetadata || {};
            txs.push({
              id: t.id, acc: a.id, data: dia(t.date), desc: t.description || "", raw: t.descriptionRaw || "",
              // compra em outra moeda (ex.: assinatura em dólar): usa o valor em reais quando o banco informa
              valor: t.currencyCode && t.currencyCode !== "BRL" && typeof t.amountInAccountCurrency === "number" ? t.amountInAccountCurrency : t.amount,
              moeda: t.currencyCode || "", orig: t.amount,
              tipo: t.type || "", cat: t.category || "", st: t.status || "",
              loja: t.merchant?.businessName || t.merchant?.name || "",
              parc: cc.totalInstallments || 0, nparc: cc.installmentNumber || 0, compra: dia(cc.purchaseDate),
            });
          }
          next = r.next || "";
        }
      }
    } catch (e) {
      erros.push(`${item.slice(0, 8)}…: ${(e as Error).message}`);
    }
  }
  return { conexoes, contas, txs, investimentos, erros };
}

const SYSTEM = `Você classifica transações bancárias de um app de finanças brasileiro (família do Oseias e da Tainá, e as empresas dele de infoprodutos).
Para cada transação, devolva:
- desc: descrição CURTA e clara, de 1 a 4 palavras, com inicial maiúscula (ex.: "Posto de gasolina", "Padaria", "Assinatura Netflix", "Pix para Maria"). Tire códigos, asteriscos e cidades.
- cat: EXATAMENTE uma das categorias do tipo certo (saída = categorias de despesa, entrada = categorias de receita), ou vazio se não der para saber.
Use os exemplos de lançamentos anteriores para seguir o jeito da família classificar.`;

async function categorizar(b: Record<string, unknown>) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return { erro: "sem chave da IA" };
  const lista = (v: unknown, n: number, m = 120) => (Array.isArray(v) ? v.slice(0, n).map((x) => String(x).slice(0, m)) : []);
  const itens = (Array.isArray(b.itens) ? b.itens : []).slice(0, 80).map((x: Record<string, unknown>, i: number) =>
    `${i}. ${x.saida ? "saída" : "entrada"} R$ ${Number(x.valor || 0).toFixed(2)} · ${String(x.desc || "").slice(0, 120)}${x.loja ? " · loja: " + String(x.loja).slice(0, 60) : ""}${x.catBanco ? " · categoria do banco: " + String(x.catBanco).slice(0, 40) : ""}`);
  if (!itens.length) return { itens: [] };
  const schema = {
    type: "object",
    properties: { itens: { type: "array", items: { type: "object", properties: { i: { type: "integer" }, desc: { type: "string" }, cat: { type: "string" } }, required: ["i", "desc", "cat"], additionalProperties: false } } },
    required: ["itens"], additionalProperties: false,
  };
  const ctx = [
    `Lado do app: ${b.lado === "e" ? "Empresa (despesas e entradas da empresa)" : "Pessoal (família)"}`,
    `Categorias de despesa: ${lista(b.catsD, 80).join(" | ")}`,
    `Categorias de receita: ${lista(b.catsR, 40).join(" | ")}`,
    `Lançamentos anteriores (descrição → categoria):\n${lista(b.recentes, 60).join("\n")}`,
  ].join("\n");
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 40_000 });
  const r = await client.messages.create({
    model: "claude-haiku-5-5",
    max_tokens: 6000,
    system: SYSTEM,
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    messages: [{ role: "user", content: `${ctx}\n\nTransações:\n${itens.join("\n")}` }],
  } as Anthropic.MessageCreateParamsNonStreaming);
  const t = r.content.find((c) => c.type === "text");
  if (!t || t.type !== "text") return { erro: "sem resposta" };
  return JSON.parse(t.text);
}


/* ---------- banco de dados com a chave de serviço (só aqui dentro da função; o site nunca tem essa chave) ---------- */
function chaveServico(): string {
  const k = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (k) return k;
  try { const o = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return String(o.default || Object.values(o)[0] || ""); } catch { return ""; }
}
async function db(path: string, init: RequestInit = {}) {
  const k = chaveServico(), url = Deno.env.get("SUPABASE_URL");
  if (!k || !url) throw new Error("sem chave de serviço do Supabase");
  const h: Record<string, string> = { apikey: k, "Content-Type": "application/json", ...(init.headers as Record<string, string> || {}) };
  if (k.startsWith("eyJ")) h.Authorization = `Bearer ${k}`;
  const r = await fetch(`${url}/rest/v1/${path}`, { ...init, headers: h });
  if (!r.ok) throw new Error(`banco de dados ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const q = encodeURIComponent;
type Membro = { dono: string; membro: string; nome?: string };
const membrosDe = async (filtro: string): Promise<Membro[]> => (await db(`membros?select=dono,membro,nome&${filtro}`)) || [];
async function docBanco(dono: string) {
  const r = await db(`docs?select=body&user_id=eq.${q(dono)}&key=eq.banco`);
  return (r && r[0] && r[0].body) || {};
}

/* ---------- Web Push (RFC 8291 e 8292), só com WebCrypto, sem biblioteca ---------- */
const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const junta = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
async function hmac(chave: Uint8Array, dado: Uint8Array) {
  const k = await crypto.subtle.importKey("raw", chave as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, dado as BufferSource));
}
/* chaves do servidor de avisos: criadas uma vez e guardadas em app_segredos */
let vapidCache: { pub: string; priv: JsonWebKey } | null = null;
async function vapid() {
  if (vapidCache) return vapidCache;
  const ler = async () => Object.fromEntries(((await db(`app_segredos?select=nome,valor&nome=in.(vapid_pub,vapid_priv)`)) || []).map((r: { nome: string; valor: string }) => [r.nome, r.valor]));
  let v = await ler();
  if (!v.vapid_pub || !v.vapid_priv) {
    const par = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const pub = b64u(await crypto.subtle.exportKey("raw", par.publicKey)), priv = JSON.stringify(await crypto.subtle.exportKey("jwk", par.privateKey));
    await db("app_segredos?on_conflict=nome", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify([{ nome: "vapid_pub", valor: pub }, { nome: "vapid_priv", valor: priv }]) });
    v = await ler();
  }
  vapidCache = { pub: v.vapid_pub, priv: JSON.parse(v.vapid_priv) };
  return vapidCache;
}
const SITE = "https://oseiasoc9-droid.github.io/financas/";
async function cifra(texto: string, p256dh: string, auth: string) {
  const ua = unb64u(p256dh), seg = unb64u(auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const as = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const ikm = await hmac(await hmac(seg, ecdh), junta(enc.encode("WebPush: info\0"), ua, as, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, junta(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, junta(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, junta(enc.encode(texto), new Uint8Array([2]))));
  return junta(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([as.length]), as, ct);
}
async function jwtVapid(endpoint: string) {
  const v = await vapid();
  const key = await crypto.subtle.importKey("jwk", v.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const cab = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const corpo = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${cab}.${corpo}`));
  return { jwt: `${cab}.${corpo}.${b64u(sig)}`, pub: v.pub };
}
type Insc = { endpoint: string; user_id: string; dono: string; p256dh: string; auth: string };
/* manda um aviso para um aparelho; aparelho que saiu (404/410) é apagado da lista */
async function avisa(s: Insc, msg: Record<string, unknown>) {
  try {
    const { jwt, pub } = await jwtVapid(s.endpoint);
    const r = await fetch(s.endpoint, {
      method: "POST",
      headers: { Authorization: `vapid t=${jwt}, k=${pub}`, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(12 * 3600), Urgency: "high" },
      body: await cifra(JSON.stringify(msg), s.p256dh, s.auth),
    });
    if (r.status === 404 || r.status === 410) await db(`push_inscricoes?endpoint=eq.${q(s.endpoint)}`, { method: "DELETE" });
    else if (!r.ok) console.error("aviso", new URL(s.endpoint).host, r.status, (await r.text()).slice(0, 200));
    return r.ok;
  } catch (e) { console.error("aviso", (e as Error).message); return false; }
}

/* ---------- de hora em hora: o que chegou de novo nos bancos vira aviso ---------- */
const nrm = (s: unknown) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const limpa = (s: unknown) => String(s || "").replace(/\*/g, " ").replace(/\s+/g, " ").trim().toLowerCase().replace(/(^|\s)\S/g, (m) => m.toUpperCase()).slice(0, 32);
const brl = (v: number) => "R$ " + v.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
type Tx = { id: string; acc: string; data: string; compra: string; desc: string; loja: string; valor: number; st: string };
type Conta = { lado?: string; alvo?: string; tipo?: string; nome?: string };
async function cron() {
  const docs: { user_id: string; body: Record<string, unknown> }[] = (await db("docs?select=user_id,body&key=eq.banco")) || [];
  const subs: Insc[] = (await db("push_inscricoes?select=endpoint,user_id,dono,p256dh,auth")) || [];
  const mem = await membrosDe("select=dono,membro,nome");
  const rel: unknown[] = [];
  for (const d of docs) {
    const dono = d.user_id, b = d.body || {};
    const contas = (b.contas || {}) as Record<string, Conta>, feito = (b.feito || {}) as Record<string, unknown>, itemDe = (b.itemDe || {}) as Record<string, string>;
    const M = mem.filter((m) => m.dono === dono);
    const S = subs.filter((s) => s.dono === dono && (s.user_id === dono || M.some((m) => m.membro === s.user_id)));
    const itens = [...new Set(((b.itens || []) as string[]).map(String).filter(ehId))];
    if (!S.length || !itens.length) continue;
    const inicio = String(b.inicio || "2000-01-01"), sete = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
    const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10), tres = new Date(Date.now() - 3 * 3600e3 - 3 * 864e5).toISOString().slice(0, 10);
    const r = await buscar(itens, inicio > sete ? inicio : sete, false);
    const itemDaConta = Object.fromEntries((r.contas as { id: string; item: string }[]).map((c) => [c.id, c.item]));
    const cand = (r.txs as Tx[]).map((t) => {
      const c = contas[t.acc];
      if (!c || !c.lado || c.lado === "x" || feito[t.id]) return null;
      const data = t.compra || t.data, v = +t.valor || 0, cred = c.tipo === "CREDIT", pend = t.st === "PENDING";
      // conta: só o confirmado. Cartão: o Meu Pluggy deixa a fatura aberta inteira como pendente, então a compra pendente vale;
      // fica de fora a parcela futura (data depois de hoje) e o "saldo em atraso" da fatura anterior, que não é compra
      if (pend && (!cred || t.data > hoje)) return null;
      if (cred && /^saldo (em atraso|anterior)/.test(nrm(t.desc))) return null;
      if (!data || data < inicio || Math.abs(v) < 0.01 || (cred && v <= 0)) return null;
      if (/^dinheiro (retirado|reservado|guardado|resgatado)$/.test(nrm(t.desc))) return null; // espelho da caixinha do MP
      return { t, c, saida: cred ? v > 0 : v < 0, valor: Math.round(Math.abs(v) * 100) / 100, item: itemDaConta[t.acc] || "" };
    }).filter(Boolean) as { t: Tx; c: Conta; saida: boolean; valor: number; item: string }[];
    // o que o celular já capturou da notificação do banco (MacroDroid) não precisa de aviso de novo
    let avs: { acc: string; valor: number; data: string }[] = [];
    try { avs = (await db(`banco_avisos?select=acc,valor,data&dono=eq.${q(dono)}&mov=eq.true&em=gte.${q(new Date(Date.now() - 12 * 864e5).toISOString())}`)) || []; } catch (_) { /* sem a tabela ainda */ }
    const doCel = (x: { t: Tx; valor: number }) => avs.some((a) => a.acc === x.t.acc && Math.abs(+a.valor - x.valor) < 0.011 && Math.abs(Date.parse(a.data + "T12:00") - Date.parse((x.t.compra || x.t.data) + "T12:00")) <= 3 * 864e5);
    // o que já foi avisado (a primeira vez só anota, para não avisar o mês inteiro de uma vez)
    const ja = new Set<string>(), ids = cand.map((x) => x.t.id);
    for (let i = 0; i < ids.length; i += 80) {
      const v = (await db(`push_vistos?select=tx&dono=eq.${q(dono)}&tx=in.(${ids.slice(i, i + 80).map((x) => `"${x.replace(/"/g, "")}"`).join(",")})`)) || [];
      for (const o of v) ja.add(o.tx);
    }
    const primeira = !((await db(`push_vistos?select=tx&dono=eq.${q(dono)}&tx=eq.__inicio`)) || []).length;
    const naoVistos = primeira ? [] : cand.filter((x) => !ja.has(x.t.id));
    // compra pendente de cartão com mais de 3 dias que ainda não foi avisada (ex.: as que ficavam escondidas até 30/11/2026):
    // só anota, para não chegar um aviso enorme de uma vez
    const novos = naoVistos.filter((x) => (x.t.st !== "PENDING" || x.t.data >= tres) && !doCel(x));
    const anota = [...(primeira ? cand.map((x) => x.t.id).concat("__inicio") : naoVistos.map((x) => x.t.id))].map((tx) => ({ dono, tx }));
    let enviados = 0;
    for (const s of S) {
      // membro: os bancos marcados como dele e todas as compras de cartão (pedido do Oseias, 30/11/2026)
      const eu = s.user_id === dono, L = eu ? novos : novos.filter((x) => itemDe[x.item] === s.user_id || x.c.tipo === "CREDIT");
      if (!L.length) continue;
      const nomeDe = (x: { item: string }) => { const m = M.find((m) => m.membro === itemDe[x.item]); return eu && m && m.nome ? m.nome + " · " : ""; };
      const linha = (x: (typeof L)[0]) => `${nomeDe(x)}${String(x.c.alvo || "").replace(/^\w+:/, "") || limpa(x.c.nome)}: ${limpa(x.t.loja || x.t.desc)} ${x.saida ? "" : "+"}${brl(x.valor)}`;
      // transferência entre contas (ponta de saída + ponta de entrada, mesmo valor, até 1 dia, contas diferentes do mesmo lado): um aviso só
      const trs: { de: typeof L[0]; para: typeof L[0] }[] = [];
      const pix = (x: typeof L[0]) => x.c.tipo !== "CREDIT" && /pix|transfer|\bted\b/.test(nrm(`${x.t.desc} ${(x.t as Record<string, unknown>).cat || ""}`));
      for (const a of novos.filter((x) => x.saida && pix(x))) { // o par se forma com tudo o que é novo; vale para quem enxerga ao menos uma ponta
        const bs = novos.filter((x) => !x.saida && pix(x) && x.t.acc !== a.t.acc && x.c.lado === a.c.lado && Math.abs(x.valor - a.valor) < 0.011 && Math.abs(Date.parse(x.t.data + "T12:00") - Date.parse(a.t.data + "T12:00")) <= 864e5);
        if (bs.length === 1 && novos.filter((x) => x.saida && pix(x) && x.t.acc !== bs[0].t.acc && Math.abs(x.valor - bs[0].valor) < 0.011).length === 1 && (L.includes(a) || L.includes(bs[0]))) trs.push({ de: a, para: bs[0] });
      }
      if (trs.length) {
        const usados = new Set(trs.flatMap((x) => [x.de.t.id, x.para.t.id]));
        const resto = L.filter((x) => !usados.has(x.t.id));
        const nome = (x: typeof L[0]) => String(x.c.alvo || "").replace(/^\w+:/, "") || limpa(x.c.nome);
        const corpoT = [...trs.map((p) => `Transferência entre contas: ${nome(p.de)} → ${nome(p.para)} ${brl(p.de.valor)}`), ...resto.slice(0, 3).map(linha)].join("\n") + "\nToque para confirmar no app.";
        const n = trs.length + resto.length;
        if (await avisa(s, { title: n === 1 ? "Transferência entre contas" : `${n} movimentos novos do banco`, body: corpoT, url: `./${[...usados].length && L.every((x) => x.c.lado === "e") ? "empresa.html" : "index.html"}?bancos=1`, tag: "banco-avisos", n })) enviados++;
        continue;
      }
      const gastos = L.every((x) => x.saida);
      const titulo = L.length === 1 ? (gastos ? "Gasto novo do banco" : "Movimento novo do banco") : `${L.length} ${gastos ? "gastos novos" : "movimentos novos"} do banco`;
      const corpo = L.slice(0, 4).map(linha).join("\n") + (L.length > 4 ? `\n+ ${L.length - 4} outros` : "") + "\nToque para confirmar no app.";
      const pagina = L.every((x) => x.c.lado === "e") ? "empresa.html" : "index.html";
      if (await avisa(s, { title: titulo, body: corpo, url: `./${pagina}?bancos=1`, tag: "banco-avisos", n: L.length })) enviados++;
    }
    if (anota.length) await db("push_vistos?on_conflict=dono,tx", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify(anota) });
    rel.push({ dono: dono.slice(0, 8), novos: novos.length, primeira, aparelhos: S.length, enviados, erros: r.erros.length });
  }
  // limpa o que foi avisado há mais de 4 meses
  await db(`push_vistos?em=lt.${new Date(Date.now() - 120 * 864e5).toISOString()}&tx=neq.__inicio`, { method: "DELETE" });
  try { await db(`banco_avisos?em=lt.${new Date(Date.now() - 120 * 864e5).toISOString()}`, { method: "DELETE" }); } catch (_) { /* sem a tabela ainda */ }
  return { ok: true, rel };
}

/* ---------- avisos capturados no celular (MacroDroid, Android) ----------
   O MacroDroid manda o texto da notificação do app do banco para esta função, com o código da pessoa no endereço (?aviso=CÓDIGO).
   A IA lê o texto (valor, loja, entrada ou saída, de qual conta do banco) e o aviso fica em banco_avisos. O app mostra na caixa
   "Para confirmar"; quando o Pluggy trouxer o mesmo movimento depois, o app liga os dois e não duplica. */
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
async function novoToken(user: string, dono: string) {
  const tok = b64u(crypto.getRandomValues(new Uint8Array(24)));
  await db(`banco_tokens?user_id=eq.${q(user)}`, { method: "DELETE" }); // um código por pessoa: o novo apaga o antigo
  await db("banco_tokens", { method: "POST", body: JSON.stringify([{ hash: await sha(tok), user_id: user, dono }]) });
  return tok;
}
const SYS_AVISO = `Você lê notificações de apps de banco no celular de uma família brasileira e diz se é um movimento de dinheiro que já aconteceu.
mov = true só para compra aprovada (cartão de crédito ou débito), Pix enviado ou recebido, transferência, boleto pago, saque ou depósito.
mov = false para compra recusada ou negada, aviso de fatura (fechou, vence, disponível), limite, propaganda, código de segurança, login, lembrete, agendamento futuro, rendimento sem valor, ou se não houver valor.
saida = true quando o dinheiro sai (compra, Pix enviado, pagamento); false quando entra (Pix recebido, estorno, depósito).
valor: em reais, número positivo (ex.: 45.9). Se a compra for em outra moeda e a notificação não disser o valor em reais, use o valor que aparece.
loja: nome do estabelecimento ou da pessoa, como está no texto, sem códigos (vazio se não houver).
desc: descrição CURTA e clara de 1 a 4 palavras com inicial maiúscula (ex.: "Padaria", "Posto de gasolina", "Pix para Maria", "Pix de João").
tipo: "cartao" (compra no cartão de crédito), "debito", "pix", "boleto" ou "outro".
data: AAAA-MM-DD se a notificação disser o dia; senão vazio.
conta: o id da conta da lista que recebeu o movimento (pelo banco/app, final do cartão, PJ ou pessoal, crédito = cartão de crédito, Pix/débito = conta). Vazio se não der para saber.
A notificação também pode ser de um e-mail do banco (app Gmail): o remetente ou o assunto diz o banco (ex.: "Mercado Pago"). Vale a mesma regra: comprovante de compra, Pix, transferência ou pagamento que já aconteceu é mov = true; e-mail de propaganda, oferta, empréstimo, resumo, extrato ou fatura é mov = false.`;
async function lerAviso(texto: string, contas: { id: string; txt: string }[]) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("sem chave da IA");
  const schema = {
    type: "object",
    properties: {
      mov: { type: "boolean" }, saida: { type: "boolean" }, valor: { type: "number" }, loja: { type: "string" }, desc: { type: "string" },
      tipo: { type: "string", enum: ["cartao", "debito", "pix", "boleto", "outro"] }, data: { type: "string" }, conta: { type: "string" },
    },
    required: ["mov", "saida", "valor", "loja", "desc", "tipo", "data", "conta"], additionalProperties: false,
  };
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 20_000 });
  const r = await client.messages.create({
    model: "claude-haiku-5-5",
    max_tokens: 800,
    system: SYS_AVISO,
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    messages: [{ role: "user", content: `Hoje: ${new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10)}\nContas do banco:\n${contas.map((c) => `${c.id} = ${c.txt}`).join("\n") || "(nenhuma)"}\n\nNotificação (app, título e texto):\n"""${texto}"""` }],
  } as Anthropic.MessageCreateParamsNonStreaming);
  const t = r.content.find((c) => c.type === "text");
  if (!t || t.type !== "text") throw new Error("sem resposta da IA");
  return JSON.parse(t.text) as { mov: boolean; saida: boolean; valor: number; loja: string; desc: string; tipo: string; data: string; conta: string };
}
async function receberAviso(req: Request, tok: string) {
  const hs = await sha(tok);
  const t = ((await db(`banco_tokens?select=user_id,dono&hash=eq.${hs}`)) || [])[0];
  if (!t) return json({ erro: "código errado" }, 403);
  // o texto pode vir como JSON ({app, titulo, texto}), como formulário ou como texto puro (o jeito mais simples no MacroDroid)
  const bruto = (await req.text()).slice(0, 4000);
  let app = "", texto = bruto;
  try { const j = JSON.parse(bruto); if (j && typeof j === "object") { app = String(j.app || ""); texto = [j.titulo, j.texto].filter(Boolean).map(String).join("\n") || bruto; } }
  catch { if (/^[\w.]+=/.test(bruto) && bruto.includes("=")) { const f = new URLSearchParams(bruto); if (f.get("texto")) { app = f.get("app") || ""; texto = [f.get("titulo"), f.get("texto")].filter(Boolean).join("\n"); } } }
  const u = new URL(req.url);
  app = (app || u.searchParams.get("app") || "").slice(0, 80).trim();
  texto = texto.replace(/\r/g, "").trim().slice(0, 1500);
  if (!texto) return json({ erro: "texto vazio" }, 400);
  await db(`banco_tokens?hash=eq.${hs}`, { method: "PATCH", body: JSON.stringify({ usado: new Date().toISOString() }) });
  const tudo = (app ? app + "\n" : "") + texto, h = await sha(tudo);
  // a mesma notificação repetida (o Android às vezes manda de novo) nas últimas 3 horas fica de fora
  const desde = new Date(Date.now() - 3 * 3600e3).toISOString();
  if (((await db(`banco_avisos?select=id&dono=eq.${q(t.dono)}&hash=eq.${h}&em=gte.${q(desde)}`)) || []).length) return json({ ok: true, repetido: true });
  // proteção de custo: no máximo 80 avisos por hora por pessoa
  const hora = new Date(Date.now() - 3600e3).toISOString();
  if (((await db(`banco_avisos?select=id&user_id=eq.${q(t.user_id)}&em=gte.${q(hora)}`)) || []).length >= 80) return json({ erro: "avisos demais nesta hora" }, 429);
  const base = { dono: t.dono, user_id: t.user_id, app, texto, hash: h };
  // sem nenhum valor em dinheiro no texto, nem chama a IA (propaganda, código de segurança etc.)
  if (!/\d[\d.]*,\d{2}|\d\.\d{2}\b|R\$\s*\d/.test(texto)) {
    await db("banco_avisos", { method: "POST", body: JSON.stringify([{ ...base, mov: false }]) });
    return json({ ok: true, mov: false });
  }
  // contas do banco que a pessoa pode usar (o membro, como a Tainá, só as marcadas como dela)
  const b = await docBanco(t.dono), cs = (b.contas || {}) as Record<string, Conta & { banco?: string; num?: string; item?: string }>, de = (b.itemDe || {}) as Record<string, string>;
  // cada celular só manda os avisos do dono dele: o da Tainá só as contas marcadas como dela (Bancos › Conexões › De quem é),
  // o do Oseias só as que não são de outro login. Assim "Mercado Pago" vira MP Tainá no celular dela e MP Oseias no dele.
  const donoDe = (item: string) => de[item] || t.dono;
  const lista = Object.entries(cs).filter(([, c]) => c.lado && c.lado !== "x" && c.alvo && (!c.item || donoDe(c.item) === t.user_id)).map(([id, c]) => ({ id, c }));
  const contas = lista.map(({ id, c }) => ({
    id, txt: `${c.banco || ""} · ${c.tipo === "CREDIT" ? "cartão de crédito" : "conta"}${c.num ? " final " + String(c.num).slice(-4) : ""} · ${c.lado === "e" ? "Empresa (PJ)" : "Pessoal"} · no app: ${String(c.alvo || "").replace(/^\w+:/, "")}`,
  }));
  let r;
  try { r = await lerAviso(tudo, contas); } catch (e) {
    console.error("aviso IA", (e as Error).message);
    await db("banco_avisos", { method: "POST", body: JSON.stringify([{ ...base, mov: false, tipo: "erro" }]) });
    return json({ erro: "a IA não respondeu" }, 502);
  }
  const valor = Math.round(Math.abs(+r.valor || 0) * 100) / 100, mov = !!r.mov && valor >= 0.01;
  const data = /^\d{4}-\d{2}-\d{2}$/.test(r.data) ? r.data : new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  let acc = contas.some((c) => c.id === r.conta) ? r.conta : "";
  // Pix/transferência nunca é de cartão de crédito, e a IA às vezes não diz a conta (ou escolhe o cartão do mesmo banco, ex.: "Mercado Pago"):
  // 1) se escolheu um cartão, vale a conta (não cartão) do mesmo banco (mesma conexão); 2) se não disse, vale a única conta com conexão
  // (não cartão) deste celular. Sem isso a transferência entre as contas não casava (testes de 01/12/2026)
  if (/^(pix|transferencia|ted|doc)$/.test(nrm(r.tipo)) && (!acc || cs[acc]?.tipo === "CREDIT")) {
    const cartao = acc ? cs[acc] : undefined;
    acc = "";
    const nb = lista.filter(({ c }) => c.tipo !== "CREDIT" && c.item);
    const mesmo = cartao?.item ? nb.filter(({ c }) => c.item === cartao.item) : [];
    if (mesmo.length === 1) acc = mesmo[0].id; else if (nb.length === 1) acc = nb[0].id;
  }
  // o mesmo movimento pode chegar duas vezes, por apps diferentes (o app do banco e o e-mail do banco no Gmail):
  // mesmo valor e lado, de outro app, nos últimos 30 minutos = repetido (fica guardado sem movimento e sem aviso)
  let dup = false;
  if (mov) {
    const m30 = new Date(Date.now() - 30 * 60e3).toISOString();
    const ja: { app: string }[] = (await db(`banco_avisos?select=app&dono=eq.${q(t.dono)}&mov=eq.true&valor=eq.${valor}&saida=eq.${!!r.saida}&em=gte.${q(m30)}`)) || [];
    dup = ja.some((x) => (x.app || "").toLowerCase() !== app.toLowerCase());
  }
  if (dup) {
    await db("banco_avisos", { method: "POST", body: JSON.stringify([{ ...base, mov: false, tipo: "repetido", saida: !!r.saida, valor, loja: String(r.loja || "").slice(0, 80), data, acc }]) });
    return json({ ok: true, repetido: true, valor });
  }
  await db("banco_avisos", { method: "POST", body: JSON.stringify([{ ...base, mov, saida: !!r.saida, valor, loja: String(r.loja || "").slice(0, 80), descr: String(r.desc || "").slice(0, 60), tipo: r.tipo, data, acc }]) });
  // aviso do próprio app na hora (antes só o de hora em hora, que pula o que o celular já capturou: o aviso não chegava nunca).
  // Vai para o dono e para o membro que mandou; o outro membro recebe se for cartão ou banco marcado como dele (mesma regra da caixa)
  if (mov) try {
    const c = acc ? cs[acc] : undefined, cred = c ? c.tipo === "CREDIT" : !!r.saida && r.tipo === "cartao"; // sem conta: compra no cartão vale como cartão
    const S: Insc[] = (await db(`push_inscricoes?select=endpoint,user_id,dono,p256dh,auth&dono=eq.${q(t.dono)}`)) || [];
    const quer = (u: string) => u === t.dono || u === t.user_id || cred || (!!c?.item && de[c.item] === u);
    const onde = c ? String(c.alvo || "").replace(/^\w+:/, "") : app || "banco";
    let msg = { title: r.saida ? "Gasto novo para confirmar" : "Movimento novo para confirmar", body: `${onde}: ${limpa(r.loja || r.desc)} ${r.saida ? "" : "+"}${brl(valor)}\nToque para confirmar no app.`, url: `./${c?.lado === "e" ? "empresa.html" : "index.html"}?bancos=1`, tag: "banco-avisos", n: 1 };
    // Pix/transferência entre duas contas do mesmo lado (ex.: MP Tainá → MP Oseias): a ponta que chegou primeiro já avisou; a segunda troca
    // o aviso (mesma tag) por um só, "Transferência entre contas". Casa pelo valor, pelo tempo (15 min) e pelas contas, nunca pelo nome.
    if (c && !cred && c.lado !== "x" && /^(pix|transferencia|ted|doc)$/.test(nrm(r.tipo))) {
      const antes: { acc: string; tipo: string }[] = (await db(`banco_avisos?select=acc,tipo&dono=eq.${q(t.dono)}&mov=eq.true&valor=eq.${valor}&saida=eq.${!r.saida}&em=gte.${q(new Date(Date.now() - 15 * 60e3).toISOString())}&em=lt.${q(new Date(Date.now() - 1000).toISOString())}`)) || [];
      const o = antes.filter((x) => x.acc && x.acc !== acc && cs[x.acc] && cs[x.acc].lado === c.lado && cs[x.acc].tipo !== "CREDIT" && /^(pix|transferencia|ted|doc)$/.test(nrm(x.tipo)));
      if (o.length === 1) {
        const de = String((r.saida ? c : cs[o[0].acc]).alvo || "").replace(/^\w+:/, ""), para = String((r.saida ? cs[o[0].acc] : c).alvo || "").replace(/^\w+:/, "");
        msg = { ...msg, title: "Transferência entre contas", body: `${de} → ${para} ${brl(valor)}\nNão é gasto nem receita. Toque para confirmar no app.` };
      }
    }
    for (const s of S) if (quer(s.user_id)) await avisa(s, msg);
  } catch (e) { console.error("aviso push", (e as Error).message); }
  return json({ ok: true, mov, valor, loja: r.loja, conta: acc ? "ok" : "?" });
}

Deno.serve(async (req) => {
  cors(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ erro: "use POST" }, 405);
  // aviso do celular (MacroDroid): o código da pessoa vem no endereço (?aviso=...) ou no cabeçalho x-aviso, sem login
  const avTok = new URL(req.url).searchParams.get("aviso") || req.headers.get("x-aviso") || "";
  if (avTok) {
    if (avTok.length < 20) return json({ erro: "código errado" }, 403);
    try { return await receberAviso(req, avTok); } catch (e) { console.error(e); return json({ erro: (e as Error).message }, 500); }
  }
  // 0) o agendador do Supabase (pg_cron) chama com o código secreto de app_segredos, sem login
  const cronTok = req.headers.get("x-cron") || "";
  if (cronTok) {
    try {
      const r = (await db(`app_segredos?select=valor&nome=eq.cron`)) || [];
      if (!r[0] || !r[0].valor || r[0].valor.length < 32 || r[0].valor !== cronTok) return json({ erro: "código errado" }, 403);
      return json(await cron());
    } catch (e) { console.error(e); return json({ erro: (e as Error).message }, 500); }
  }
  // 1) precisa estar logado no app: o Supabase confere o token da sessão (sem token ou com token falso, para aqui)
  const auth = req.headers.get("Authorization") || "";
  const apikey = req.headers.get("apikey") || "";
  const sbUrl = Deno.env.get("SUPABASE_URL");
  if (!auth.startsWith("Bearer ") || !sbUrl) return json({ erro: "sem login" }, 401);
  const u = await fetch(`${sbUrl}/auth/v1/user`, { headers: { Authorization: auth, apikey } });
  if (!u.ok) return json({ erro: "sem login" }, 401);
  // 2) e precisa ser a conta liberada no segredo BANCO_USUARIOS (id ou e-mail do login). Sem o segredo, ninguém usa.
  const quem = await u.json().catch(() => ({}));
  const liberados = (Deno.env.get("BANCO_USUARIOS") || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
  const liberado = !!liberados.length && (liberados.includes(String(quem.id || "").toLowerCase()) || liberados.includes(String(quem.email || "").toLowerCase()));
  // membro (ex.: a Tainá, com login próprio): só entra se estiver na tabela "membros", que só se muda pelo painel do Supabase
  let donoDoMembro = "";
  if (!liberado) {
    try { const m = await membrosDe(`membro=eq.${q(String(quem.id || ""))}`); donoDoMembro = m[0] ? m[0].dono : ""; } catch (_) { /* sem a tabela ainda */ }
    if (!donoDoMembro) return json({ erro: "conta não liberada" }, 403);
  }
  const dono = liberado ? String(quem.id) : donoDoMembro;
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ erro: "corpo inválido" }, 400); }
  try {
    if (b.acao === "categorizar") return json(await categorizar(b));
    // avisos no celular: a chave pública (para inscrever o aparelho) e um aviso de teste para os aparelhos de quem pediu
    if (b.acao === "chave") return json({ chave: (await vapid()).pub });
    // código para o celular (MacroDroid) mandar os avisos dos bancos: um por pessoa; gerar de novo invalida o anterior
    if (b.acao === "token") return json({ token: await novoToken(String(quem.id), dono), url: `${sbUrl}/functions/v1/banco` });
    if (b.acao === "testar") {
      const S: Insc[] = (await db(`push_inscricoes?select=endpoint,user_id,dono,p256dh,auth&user_id=eq.${q(String(quem.id))}`)) || [];
      let ok = 0;
      for (const s of S) if (await avisa(s, { title: "Avisos dos bancos ligados", body: "É assim que vai chegar quando o banco mandar um gasto novo.", url: "./index.html?bancos=1", tag: "banco-teste" })) ok++;
      return json({ aparelhos: S.length, ok });
    }
    if (b.acao === "buscar") {
      if (!Deno.env.get("PLUGGY_CLIENT_ID") || !Deno.env.get("PLUGGY_CLIENT_SECRET")) return json({ erro: "sem chave do Pluggy" }, 503);
      let itens = [...new Set((Array.isArray(b.itens) ? b.itens : []).map((s) => String(s).trim()).filter(ehId))].slice(0, 12);
      // o membro (a Tainá) recebe as conexões do dono (desde 30/11/2026: a caixa dela mostra os bancos dela e todas as compras de cartão;
      // o filtro das contas é feito no app). Só vale o que está no documento do dono.
      if (!liberado) { const its = new Set(((await docBanco(dono)).itens || []).map(String)); itens = itens.filter((i) => its.has(i)); }
      if (!itens.length) return json({ erro: "nenhuma conexão cadastrada" }, 400);
      const desde = /^\d{4}-\d{2}-\d{2}$/.test(String(b.desde)) ? String(b.desde) : new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
      return json(await buscar(itens, desde));
    }
    return json({ erro: "ação desconhecida" }, 400);
  } catch (e) {
    console.error(e);
    return json({ erro: (e as Error).message || "falha" }, 502);
  }
});
