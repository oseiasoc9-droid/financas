// Função "banco" do Supabase: busca no Pluggy (Meu Pluggy, Open Finance) as contas e transações dos bancos conectados
// e, se pedido, sugere a categoria com a IA. O app nunca fala direto com o Pluggy.
// Segredos (Supabase > Edge Functions > Secrets): PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET (do dashboard.pluggy.ai).
// Os Item IDs (um por banco conectado) ficam no app, em Bancos > Conexões.
// A IA usa o mesmo segredo ANTHROPIC_API_KEY da função "voz".
// Segurança: só responde para quem está logado no app E está no segredo BANCO_USUARIOS (ou é membro dessa conta, na tabela
// "membros", como a Tainá; o membro só recebe os bancos marcados como dele); só o site do app pode chamar pelo navegador (CORS);
// no Pluggy só lê os dados e pede a atualização das conexões (PATCH /items, o mesmo "atualizar" do painel); nunca pagamento ou transferência.
// Avisos no celular (Web Push): o agendador do Supabase (pg_cron, ver supabase/avisos.sql) chama esta função de hora em hora com
// {acao:"cron"} e o código secreto guardado em app_segredos; ela busca os bancos e avisa os aparelhos inscritos (push_inscricoes)
// sobre os movimentos novos. As chaves dos avisos (VAPID) são criadas aqui na primeira vez e ficam em app_segredos, que ninguém
// lê pelo site. Grava só nas tabelas push_vistos (o que já foi avisado) e push_inscricoes (apaga aparelho que saiu).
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
// pede ao Pluggy para buscar de novo no banco (não mexe em dinheiro; é o mesmo "atualizar" do painel do Pluggy)
async function atualiza(item: string) {
  try {
    const r = await fetch(`${API}/items/${item}`, { method: "PATCH", headers: { "X-API-KEY": await pluggyKey(), "Content-Type": "application/json" }, body: "{}" });
    if (!r.ok) console.error("Pluggy atualizar", item.slice(0, 8), r.status, (await r.text()).slice(0, 300));
  } catch (e) { console.error("Pluggy atualizar", item.slice(0, 8), (e as Error).message); }
}
const dia = (s: unknown) => (typeof s === "string" ? s.slice(0, 10) : "");
const ehId = (s: string) => /^[0-9a-f-]{20,40}$/i.test(s);

async function buscar(itens: string[], desde: string, comInvest = true) {
  const conexoes: unknown[] = [], contas: unknown[] = [], txs: unknown[] = [], investimentos: unknown[] = [], erros: string[] = [];
  for (const item of itens) {
    try {
      const it = await get(`/items/${item}`);
      conexoes.push({ id: item, banco: it.connector?.name || "", status: it.status || "", erro: it.error?.message || it.statusDetail?.message || "", atualizado: it.lastUpdatedAt || it.updatedAt || "" });
      // o Pluggy (conta de teste/desenvolvimento) não atualiza as conexões sozinho: sem isto os dados ficam parados no dia em que
      // o banco foi conectado. Se a última atualização tem mais de 12 horas, pede uma nova (a busca seguinte já vem com os dados novos).
      const ult = Date.parse(it.lastUpdatedAt || it.updatedAt || "") || 0;
      if (!["UPDATING", "LOGIN_ERROR", "WAITING_USER_INPUT"].includes(it.status) && Date.now() - ult > 12 * 3600_000) await atualiza(item);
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
    const r = await buscar(itens, inicio > sete ? inicio : sete, false);
    const itemDaConta = Object.fromEntries((r.contas as { id: string; item: string }[]).map((c) => [c.id, c.item]));
    const cand = (r.txs as Tx[]).map((t) => {
      const c = contas[t.acc];
      if (!c || !c.lado || c.lado === "x" || t.st === "PENDING" || feito[t.id]) return null;
      const data = t.compra || t.data, v = +t.valor || 0, cred = c.tipo === "CREDIT";
      if (!data || data < inicio || Math.abs(v) < 0.01 || (cred && v <= 0)) return null;
      if (/^dinheiro (retirado|reservado|guardado|resgatado)$/.test(nrm(t.desc))) return null; // espelho da caixinha do MP
      return { t, c, saida: cred ? v > 0 : v < 0, valor: Math.round(Math.abs(v) * 100) / 100, item: itemDaConta[t.acc] || "" };
    }).filter(Boolean) as { t: Tx; c: Conta; saida: boolean; valor: number; item: string }[];
    // o que já foi avisado (a primeira vez só anota, para não avisar o mês inteiro de uma vez)
    const ja = new Set<string>(), ids = cand.map((x) => x.t.id);
    for (let i = 0; i < ids.length; i += 80) {
      const v = (await db(`push_vistos?select=tx&dono=eq.${q(dono)}&tx=in.(${ids.slice(i, i + 80).map((x) => `"${x.replace(/"/g, "")}"`).join(",")})`)) || [];
      for (const o of v) ja.add(o.tx);
    }
    const primeira = !((await db(`push_vistos?select=tx&dono=eq.${q(dono)}&tx=eq.__inicio`)) || []).length;
    const novos = primeira ? [] : cand.filter((x) => !ja.has(x.t.id));
    const anota = [...(primeira ? cand.map((x) => x.t.id).concat("__inicio") : novos.map((x) => x.t.id))].map((tx) => ({ dono, tx }));
    let enviados = 0;
    for (const s of S) {
      const eu = s.user_id === dono, L = eu ? novos : novos.filter((x) => itemDe[x.item] === s.user_id);
      if (!L.length) continue;
      const nomeDe = (x: { item: string }) => { const m = M.find((m) => m.membro === itemDe[x.item]); return eu && m && m.nome ? m.nome + " · " : ""; };
      const linha = (x: (typeof L)[0]) => `${nomeDe(x)}${String(x.c.alvo || "").replace(/^\w+:/, "") || limpa(x.c.nome)}: ${limpa(x.t.loja || x.t.desc)} ${x.saida ? "" : "+"}${brl(x.valor)}`;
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
  return { ok: true, rel };
}

Deno.serve(async (req) => {
  cors(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ erro: "use POST" }, 405);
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
    if (b.acao === "testar") {
      const S: Insc[] = (await db(`push_inscricoes?select=endpoint,user_id,dono,p256dh,auth&user_id=eq.${q(String(quem.id))}`)) || [];
      let ok = 0;
      for (const s of S) if (await avisa(s, { title: "Avisos dos bancos ligados", body: "É assim que vai chegar quando o banco mandar um gasto novo.", url: "./index.html?bancos=1", tag: "banco-teste" })) ok++;
      return json({ aparelhos: S.length, ok });
    }
    if (b.acao === "buscar") {
      if (!Deno.env.get("PLUGGY_CLIENT_ID") || !Deno.env.get("PLUGGY_CLIENT_SECRET")) return json({ erro: "sem chave do Pluggy" }, 503);
      let itens = [...new Set((Array.isArray(b.itens) ? b.itens : []).map((s) => String(s).trim()).filter(ehId))].slice(0, 12);
      // o membro só recebe os bancos que estão marcados como dele (Bancos > Conexões > De quem é)
      if (!liberado) { const de = ((await docBanco(dono)).itemDe || {}) as Record<string, string>; itens = itens.filter((i) => de[i] === quem.id); }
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
