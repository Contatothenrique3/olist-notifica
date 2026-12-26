// Olist Notifica — app (Supabase Auth + dados via RLS + funções da Netlify)
const API = (window.NOTIFICA_API || '/api').replace(/\/$/, '');
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const state = { orderView: 'pendentes', orders: [], cfg: null, session: null, tab: 'vendas', seen: new Set(), firstPaint: true, reg: null, channel: 'all', events: [], stock: [], installEvt: null };
const TABS = ['vendas', 'pedidos', 'estoque', 'ajustes'];
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const plural = (n, a, b) => `${n} ${n === 1 ? a : b}`;

// ------------------------------------------------------------------ canais
const CHANNELS = [
  { id: 'ml', name: 'Mercado Livre', short: 'ML', color: '#FFE600', re: /mercado\s*livre|mercadolivre|\bmeli\b|\bml\b/i },
  { id: 'shopee', name: 'Shopee', short: 'SH', color: '#EE4D2D', re: /shopee/i },
  { id: 'tiktok', name: 'TikTok Shop', short: 'TT', color: 'var(--tiktok-bar)', re: /tik\s*tok/i },
  { id: 'amazon', name: 'Amazon', short: 'AZ', color: '#FF9900', re: /amazon/i },
  { id: 'magalu', name: 'Magalu', short: 'MG', color: '#0086FF', re: /magalu|magazine\s*luiza/i },
  { id: 'other', name: 'Outros canais', short: 'LV', color: 'var(--brand)', re: /.*/ },
];
const channelOf = (canal) => {
  const c = CHANNELS.find((x) => x.re.test(String(canal || ''))) || CHANNELS.at(-1);
  return c.id === 'other' && canal ? { ...c, name: String(canal).trim() } : c;
};
// 4) nomes em CAIXA ALTA viram "Nome Próprio"
const SMALL = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);
const prettyName = (n) => {
  const s = String(n || '').replace(/\s+/g, ' ').trim();
  if (!s || s !== s.toUpperCase()) return s;
  return s.toLowerCase().split(' ').map((w, i) => (i && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
};
const KIND_ICON = { cancel: 'i-x', low: 'i-alert', out: 'i-box', restock: 'i-check', system: 'i-plug', test: 'i-bell' };

function badge(e) {
  if (e.kind === 'sale') {
    const c = channelOf(e.data?.canal);
    return `<span class="ch ch-${c.id}" title="${esc(c.name)}">${c.short}</span>`;
  }
  return `<span class="ch ch-${esc(e.kind)}"><svg class="ic"><use href="#${KIND_ICON[e.kind] || 'i-bell'}"/></svg></span>`;
}

// ------------------------------------------------------------------ som (Web Audio, sem arquivos)
const Sound = {
  ctx: null,
  get enabled() { try { return localStorage.getItem('sound') !== 'off'; } catch { return true; } },
  set enabled(v) { try { localStorage.setItem('sound', v ? 'on' : 'off'); } catch { /* modo privado */ } },
  unlock() {
    // navegadores só liberam áudio depois de um toque do usuário
    if (!this.ctx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) this.ctx = new AC(); }
    if (this.ctx?.state === 'suspended') this.ctx.resume();
  },
  tone(freq, start, dur, { type = 'sine', gain = 0.22, slideTo } = {}) {
    const c = this.ctx, t = c.currentTime + start;
    const o = c.createOscillator(), g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(c.destination);
    o.start(t); o.stop(t + dur + 0.05);
  },
  play(kind, force = false) {
    if (!force && !this.enabled) return;
    this.unlock();
    if (!this.ctx) return;
    switch (kind) {
      case 'sale': // "ca-ching": dois toques brilhantes + brilho de moeda
        this.tone(1318.5, 0, 0.18, { type: 'triangle' });
        this.tone(1760, 0.09, 0.42, { type: 'triangle', gain: 0.26 });
        this.tone(3520, 0.1, 0.25, { gain: 0.05 });
        break;
      case 'deadline': case 'pending': // alerta: três bipes
        [0, 0.17, 0.34].forEach((t) => this.tone(880, t, 0.12, { type: 'square', gain: 0.09 }));
        break;
      case 'cancel':
        this.tone(392, 0, 0.22, { type: 'triangle' }); this.tone(311, 0.18, 0.32, { type: 'triangle' });
        break;
      case 'low': case 'out': // tom descendente
        this.tone(659, 0, 0.5, { type: 'sine', slideTo: 392, gain: 0.25 });
        break;
      default:
        this.tone(988, 0, 0.25, { type: 'triangle' });
    }
  },
};
['pointerdown', 'keydown'].forEach((ev) => addEventListener(ev, () => Sound.unlock(), { once: true, passive: true }));

// ------------------------------------------------------------------ utilidades
/** Aviso curto; com `action` mostra um botão (ex.: "Tentar de novo"). */
function toast(msg, ms = 2600, action = null) {
  const t = $('#toast'), b = $('#toastAction');
  $('#toastMsg').textContent = msg;
  b.hidden = !action;
  if (action) { b.textContent = action.label; b.onclick = () => { t.hidden = true; action.run(); }; ms = Math.max(ms, 6000); }
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), ms);
}
/** Mensagem de erro em linguagem simples, com o que fazer. */
function humanError(e) {
  const m = String(e?.message || e || '');
  if (!navigator.onLine) return 'Sem internet. Os dados mostrados podem estar desatualizados.';
  if (e instanceof TypeError || /fetch|network|load failed|abort|timeout/i.test(m)) return 'Não foi possível falar com o servidor. Verifique a internet.';
  if (/Erro 5\d\d|erro interno/i.test(m)) return 'O servidor não respondeu agora. Tente de novo em instantes.';
  return m;
}
const hhmmNow = (d = new Date()) => d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const remember = { get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* sem armazenamento */ } } };
function ago(iso) {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'agora';
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  const d = new Date(iso);
  if (d.toDateString() === new Date().toDateString()) return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }).replace('.', '');
}

// ------------------------------------------------------------------ sessão (Supabase Auth via REST)
const store = {
  get: () => { try { return JSON.parse(localStorage.getItem('sb_session')); } catch { return null; } },
  set: (s) => { try { s ? localStorage.setItem('sb_session', JSON.stringify(s)) : localStorage.removeItem('sb_session'); } catch { /* modo privado */ } },
};
async function authRequest(grant, body) {
  const res = await fetch(`${state.cfg.supabaseUrl}/auth/v1/token?grant_type=${grant}`, {
    method: 'POST', headers: { apikey: state.cfg.supabaseKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error_description || json.msg || json.error || 'Falha no login');
  state.session = { access_token: json.access_token, refresh_token: json.refresh_token, expires_at: Date.now() + (json.expires_in || 3600) * 1000 };
  store.set(state.session);
  return state.session;
}
let refreshing = null;
async function accessToken() {
  const s = state.session;
  if (!s) throw new Error('sem sessão');
  if (s.expires_at - Date.now() > 60_000) return s.access_token;
  refreshing ??= authRequest('refresh_token', { refresh_token: s.refresh_token }).finally(() => (refreshing = null));
  try { return (await refreshing).access_token; } catch (e) { logout(); throw e; }
}
async function sb(path, opts = {}) {
  const res = await fetch(`${state.cfg.supabaseUrl}/rest/v1/${path}`, {
    method: opts.method || 'GET',
    headers: { apikey: state.cfg.supabaseKey, Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', ...(opts.prefer ? { Prefer: opts.prefer } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) { logout(); throw new Error('Sessão expirada. Entre de novo.'); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || `Erro ${res.status}`);
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}
async function api(path, opts = {}) {
  const res = await fetch(API + path.replace(/^\/api/, ''), { ...opts, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await accessToken()}` }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) { logout(); throw new Error('Este usuário não tem acesso.'); }
  if (!res.ok) throw new Error(json.error || `Erro ${res.status}`);
  return json;
}
function logout() {
  if (state.session) fetch(`${state.cfg.supabaseUrl}/auth/v1/logout`, { method: 'POST', headers: { apikey: state.cfg.supabaseKey, Authorization: `Bearer ${state.session.access_token}` } }).catch(() => {});
  state.session = null;
  store.set(null);
  $('#app').hidden = true;
  $('#login').hidden = false;
}

// ------------------------------------------------------------------ entrada
const toEmail = (u) => `${u.trim().toLowerCase()}@${state.cfg.userDomain}`;
function showSetup(on) {
  $('#setupHint').hidden = !on;
  $('#pw2Field').hidden = !on;
  $('#password').autocomplete = on ? 'new-password' : 'current-password';
  $('#pwLabel').textContent = on ? 'Senha (mínimo 8 caracteres)' : 'Senha';
  $('#loginBtn').textContent = on ? 'Criar acesso' : 'Entrar';
}
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#loginError');
  err.hidden = true;
  const btn = $('#loginBtn');
  const username = $('#username').value.trim().toLowerCase();
  const password = $('#password').value;
  if (!username || !password) { err.textContent = 'Preencha usuário e senha.'; err.hidden = false; return; }
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = state.cfg?.setupOpen ? 'Criando acesso…' : 'Entrando…';
  try {
    await ensureConfig();
    if (state.cfg.setupOpen) {
      if (password !== $('#password2').value) throw new Error('As senhas não conferem.');
      const r = await fetch(`${API}/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Não foi possível criar o acesso.');
      state.cfg.setupOpen = false;
      showSetup(false);
    }
    await authRequest('password', { email: toEmail(username), password });
    await api('/api/info');
    start();
  } catch (e2) {
    const e3 = netError(e2);
    err.textContent = /invalid/i.test(e3.message) ? 'Usuário ou senha incorretos.' : e3.message;
    err.hidden = false;
  } finally { btn.disabled = false; btn.textContent = state.cfg?.setupOpen ? 'Criar acesso' : label === 'Criar acesso' ? 'Entrar' : label; }
});

// ------------------------------------------------------------------ abas (com View Transitions)
function setTab(tab, { push = true } = {}) {
  if (!TABS.includes(tab)) tab = 'vendas';
  const from = TABS.indexOf(state.tab);
  const to = TABS.indexOf(tab);
  const swap = () => {
    state.tab = tab;
    $$('.tabbar button').forEach((b) => { b.classList.toggle('active', b.dataset.tab === tab); b.setAttribute('aria-current', b.dataset.tab === tab ? 'page' : 'false'); });
    $('.tabbar').style.setProperty('--i', to);
    $$('.tab').forEach((s) => (s.hidden = s.id !== `tab-${tab}`));
    window.scrollTo({ top: 0 });
  };
  document.documentElement.style.setProperty('--dir', to >= from ? 1 : -1);
  if (from !== to && document.startViewTransition && !reduceMotion) document.startViewTransition(swap);
  else swap();
  remember.set('tab', tab);
  if (push) {
    const u = new URL(location.href);
    u.searchParams.set('tab', tab);
    for (const k of ['olist', 'msg', 'source']) u.searchParams.delete(k);
    history.replaceState(null, '', u);
  }
  refresh();
}
$$('.tabbar button').forEach((b) => b.addEventListener('click', () => {
  // tocar na aba que já está aberta volta ao topo
  if (b.dataset.tab === state.tab) return window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
  setTab(b.dataset.tab);
}));
$('#statusPill').addEventListener('click', () => setTab('ajustes'));
$$('[data-goto]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.goto)));
$('#refreshBtn').addEventListener('click', async () => {
  const b = $('#refreshBtn');
  b.classList.add('spin');
  const ok = await refresh(true);
  setTimeout(() => b.classList.remove('spin'), 400);
  if (ok) toast(`Atualizado às ${hhmmNow()}.`);
});

// ------------------------------------------------------------------ vendas
function feedItem(e) {
  const isNew = !state.firstPaint && !state.seen.has(e.id);
  const valor = e.data?.valor;
  const amount = e.kind === 'sale' || e.kind === 'cancel' ? `<span class="amount">${brl(Math.abs(valor || 0))}</span>` : '';
  const title = e.kind === 'sale' ? (e.data?.numero ? `Pedido #${esc(e.data.numero)}` : 'Nova venda') : e.kind === 'cancel' && e.data?.numero ? `Pedido #${esc(e.data.numero)} cancelado` : esc(e.title);
  const fixName = (t) => (e.data?.cliente ? String(t || '').replace(e.data.cliente, prettyName(e.data.cliente)) : t);
  const body = e.kind === 'sale' ? [channelOf(e.data?.canal).name, fixName(e.body)].filter(Boolean).join(' · ')
    : e.kind === 'cancel' ? [e.data?.canal && channelOf(e.data.canal).name, prettyName(e.data?.cliente)].filter(Boolean).join(' · ') || 'Pedido cancelado na Olist'
    : e.body;
  return `<li class="k-${esc(e.kind)}${isNew ? ' new' : ''}">${badge(e)}
    <div><div class="t">${title}</div>${body ? `<div class="b">${esc(body)}</div>` : ''}</div>
    <div class="side">${amount}<time datetime="${esc(e.created_at)}">${ago(e.created_at)}</time></div></li>`;
}

function renderChannels(todaySales) {
  const byCh = new Map();
  for (const e of todaySales) {
    const c = channelOf(e.data?.canal);
    const cur = byCh.get(c.id) || { c, total: 0, n: 0 };
    cur.total += Number(e.data?.valor || 0);
    cur.n += 1;
    byCh.set(c.id, cur);
  }
  const rows = [...byCh.values()].sort((a, b) => b.total - a.total);
  const sum = rows.reduce((a, r) => a + r.total, 0) || 1;
  $('#splitBar').innerHTML = rows.map((r, i) => `<span style="flex:${r.total / sum};background:${r.c.color};animation-delay:${i * 60}ms" title="${esc(r.c.name)}"></span>`).join('');
  $('#legend').innerHTML = rows.map((r) => `<li><span class="dot" style="background:${r.c.color}"></span><span class="name">${esc(r.c.name)}</span><span class="val">${brl(r.total)}</span></li>`).join('')
    || '<li class="muted">As vendas de hoje aparecem aqui, separadas por canal.</li>';
  $('#splitBar').setAttribute('aria-label', rows.map((r) => `${r.c.name}: ${brl(r.total)}`).join(', ') || 'Sem vendas hoje');
}

function renderFilters() {
  const present = new Set(state.events.filter((e) => e.kind === 'sale').map((e) => channelOf(e.data?.canal).id));
  const list = CHANNELS.filter((c) => present.has(c.id));
  if (state.channel !== 'all' && !present.has(state.channel)) state.channel = 'all';
  $('#channelFilters').hidden = list.length < 2;
  $('#channelFilters').innerHTML = `<button class="chip plain" role="tab" data-ch="all" aria-selected="${state.channel === 'all'}">Todos</button>` +
    list.map((c) => `<button class="chip" role="tab" data-ch="${c.id}" aria-selected="${state.channel === c.id}"><span class="ch ch-${c.id}">${c.short}</span>${esc(c.name)}</button>`).join('');
}
$('#channelFilters').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ch]');
  if (!b) return;
  state.channel = b.dataset.ch;
  renderFilters();
  renderSalesList();
});

function renderSalesList() {
  const list = state.events.filter((e) => state.channel === 'all' || (e.kind === 'sale' && channelOf(e.data?.canal).id === state.channel));
  $('#salesList').innerHTML = list.map(feedItem).join('');
  $('#salesEmpty').hidden = list.some((e) => e.kind !== 'system');
}

async function renderVendas() {
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const [events, todayOrders] = await Promise.all([
    sb('events?select=id,kind,title,body,data,created_at&kind=in.(sale,cancel,system)&order=created_at.desc&limit=80'),
    sb(`orders?select=id,valor,canal,situacao&criado_em=gte.${startOfDay.toISOString()}&limit=3000`),
  ]);
  state.events = events;
  // vendas de hoje = pedidos criados hoje que não foram cancelados
  const sales = todayOrders.filter((o) => Number(o.situacao) !== 2).map((o) => ({ data: { valor: Number(o.valor || 0), canal: o.canal } }));
  const total = sales.reduce((a, e) => a + e.data.valor, 0);
  $('#todayDate').textContent = new Date().toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' });
  $('#statTotal').textContent = brl(total);
  $('#statCount').textContent = plural(sales.length, 'venda', 'vendas');
  $('#statTicket').textContent = sales.length ? `ticket médio ${brl(total / sales.length)}` : '';
  renderChannels(sales);
  renderFilters();
  renderSalesList();
  events.forEach((e) => state.seen.add(e.id));
}

// ------------------------------------------------------------------ pedidos
const SITUACAO = { 0: 'Aberto', 1: 'Faturado', 2: 'Cancelado', 3: 'Aprovado', 4: 'Preparando envio', 5: 'Enviado', 6: 'Entregue', 7: 'Pronto para envio', 8: 'Dados incompletos', 9: 'Não entregue' };
const PENDENTES = new Set([0, 1, 3, 4, 7, 8]);
const isPending = (o) => PENDENTES.has(Number(o.situacao));
const dayStart = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
/** Envio agendado (ex.: ML "para enviar no dia 11"): prazo 3+ dias depois da compra. No prazo estimado (TikTok), a etiqueta já está liberada. */
const isScheduled = (o) => !!(o.data_limite && o.criado_em) && !o.data_limite_estimada && (dayStart(o.data_limite) - dayStart(o.criado_em)) / 864e5 >= 3;
const notReleased = (o) => isPending(o) && isScheduled(o) && dayStart(o.data_limite) > dayStart(Date.now());
function urgency(o) {
  if (!isPending(o) || !o.data_limite) return 'normal';
  const t = new Date(o.data_limite);
  if (t < Date.now()) return 'late';
  const endOfDay = new Date(); endOfDay.setHours(23, 59, 59, 999);
  return t <= endOfDay ? 'today' : 'normal';
}
function dueText(o) {
  if (!o.data_limite) return '';
  const t = new Date(o.data_limite);
  const diffH = (t - Date.now()) / 3600e3;
  const hm = t.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (diffH < 0) {
    const h = Math.abs(diffH);
    return h < 1 ? `atrasado há ${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `atrasado há ${Math.round(h)} h` : `atrasado há ${Math.round(h / 24)} dias`;
  }
  if (notReleased(o)) return `agendado · libera em ${t.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }).replace('.', '')}`;
  if (isScheduled(o) && urgency(o) === 'today') return `liberado hoje · despachar até ${hm}`;
  if (urgency(o) === 'today') return diffH < 1 ? `despachar em ${Math.max(1, Math.round(diffH * 60))} min` : `despachar até ${hm}`;
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  if (t.toDateString() === tomorrow.toDateString()) return `despachar até amanhã, ${hm}`;
  return `despachar até ${t.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }).replace('.', '')}`;
}
function orderItem(o, animate) {
  const c = channelOf(o.canal);
  const u = urgency(o);
  const sit = Number(o.situacao);
  const sitClass = sit === 2 ? 's-cancel' : isPending(o) ? 's-pend' : 's-done';
  return `<li class="order u-${u}${animate ? ' enter' : ''}">
    <span class="ch ch-${c.id}" title="${esc(c.name)}">${c.short}</span>
    <div class="num">Pedido #${esc(o.numero)}</div>
    <div class="val">${brl(o.valor)}</div>
    <div class="who">${esc([c.name, prettyName(o.cliente)].filter(Boolean).join(' · '))}</div>
    <div class="meta"><span class="sit ${sitClass}">${esc(SITUACAO[sit] || `Situação ${sit}`)}</span>
      ${isPending(o) && o.data_limite ? `<span class="due${notReleased(o) ? ' sched' : ''}"><svg class="ic"><use href="#i-clock"/></svg>${dueText(o)}${o.data_limite_estimada ? ' (estimado)' : ''}</span>` : ''}</div></li>`;
}
function renderOrders() {
  const pend = state.orders.filter(isPending);
  const late = pend.filter((o) => urgency(o) === 'late');
  const today = pend.filter((o) => urgency(o) === 'today');
  $('#oLate').textContent = late.length;
  $('#oToday').textContent = today.length;
  $('#oPend').textContent = pend.length;
  $('.ostat.late').classList.toggle('hot', late.length > 0);
  updateOrdersBadge(pend.length, late.length);
  const seg = $('.segmented');
  seg.dataset.view = state.orderView;
  seg.querySelectorAll('[role=tab]').forEach((b) => b.setAttribute('aria-selected', b.dataset.view === state.orderView));

  const animate = !state.firstPaint;
  let html = '';
  const group = (cls, icon, title, list) => list.length
    ? `<section class="ogroup ${cls}"><h3><svg class="ic"><use href="#${icon}"/></svg>${title} <span class="n">${list.length}</span></h3><ul class="olist">${list.map((o) => orderItem(o, animate)).join('')}</ul></section>` : '';
  if (state.orderView === 'pendentes') {
    const rest = pend.filter((o) => urgency(o) === 'normal');
    html = group('g-late', 'i-alert', 'Atrasados', late) + group('g-today', 'i-clock', 'Despachar hoje', today) + group('g-rest', 'i-clipboard', 'Outros pendentes', rest);
  } else {
    const byDay = new Map();
    for (const o of state.orders) {
      const d = new Date(o.criado_em || o.updated_at);
      const key = d.toDateString() === new Date().toDateString() ? 'Hoje' : d.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'short' }).replace('.', '');
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(o);
    }
    html = [...byDay].map(([k, list]) => group('g-day', 'i-receipt', k.charAt(0).toUpperCase() + k.slice(1), list)).join('');
  }
  $('#ordersGroups').innerHTML = html;
  const empty = state.orderView === 'pendentes' ? !pend.length : !state.orders.length;
  $('#ordersEmpty').hidden = !empty;
  $('#ordersEmpty p').textContent = state.orderView === 'pendentes'
    ? 'Nenhum pedido esperando envio. Os novos pedidos aparecem aqui até serem despachados.'
    : 'Nenhum pedido nos últimos 7 dias.';
}
async function renderPedidos() {
  const since = new Date(Date.now() - 7 * 86400e3).toISOString();
  const [recent, pendOld] = await Promise.all([
    sb(`orders?select=id,numero,situacao,valor,canal,cliente,criado_em,data_limite,data_limite_estimada,updated_at&criado_em=gte.${since}&order=criado_em.desc&limit=500`),
    sb(`orders?select=id,numero,situacao,valor,canal,cliente,criado_em,data_limite,data_limite_estimada,updated_at&situacao=in.(${[...PENDENTES].join(',')})&criado_em=lt.${since}&limit=200`),
  ]);
  state.orders = [...recent, ...pendOld].sort((a, b) => (a.data_limite || '9') < (b.data_limite || '9') ? -1 : 1);
  if (state.orderView === 'todos') state.orders.sort((a, b) => (b.criado_em || '') > (a.criado_em || '') ? 1 : -1);
  renderOrders();
}
function updateOrdersBadge(n, late) {
  const b = $('#ordersBadge');
  b.textContent = n > 99 ? '99+' : n;
  b.hidden = !n;
  b.style.background = late ? 'var(--danger)' : 'var(--warn)';
}
$$('[data-view]').forEach((b) => b.addEventListener('click', () => {
  state.orderView = b.dataset.view;
  remember.set('orderView', state.orderView);
  if (state.tab !== 'pedidos') return setTab('pedidos');
  if (state.orderView === 'todos') state.orders.sort((a, c) => (c.criado_em || '') > (a.criado_em || '') ? 1 : -1);
  else state.orders.sort((a, c) => (a.data_limite || '9') < (c.data_limite || '9') ? -1 : 1);
  renderOrders();
  const g = b.dataset.jump && $(`.ogroup.${b.dataset.jump}`);
  if (g) { g.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' }); g.classList.remove('flash'); void g.offsetWidth; g.classList.add('flash'); }
  else if (b.dataset.jump) toast(b.dataset.jump === 'g-late' ? 'Nenhum pedido atrasado.' : b.dataset.jump === 'g-today' ? 'Nenhum pedido vence hoje.' : 'Nenhum outro pedido pendente.');
}));

// ------------------------------------------------------------------ estoque
async function loadSettings() {
  const [s] = await sb('settings?id=eq.1&select=*');
  state.settings = s;
  return s;
}
function renderStockList() {
  const q = $('#stockSearch').value.trim().toLowerCase();
  const s = state.settings || {};
  const list = state.stock.filter((i) => !q || `${i.nome} ${i.sku}`.toLowerCase().includes(q));
  $('#stockList').innerHTML = list.map((i) => {
    const min = s.use_product_minimum && Number(i.minimo) > 0 ? Number(i.minimo) : Number(s.low_stock_threshold || 0);
    const disp = Number(i.disponivel);
    const pct = min > 0 ? Math.max(4, Math.min(100, (disp / min) * 100)) : 4;
    return `<li><div class="info"><div class="nome" title="${esc(i.nome)}">${esc(i.nome)}</div><div class="sku"><b>${esc(i.sku || 'sem SKU')}</b> · mínimo ${esc(min)}</div></div>
      <div class="qty ${i.level}">${esc(disp)}<small>${i.level === 'out' ? 'zerado' : 'disponível'}</small></div>
      <div class="meter ${i.level}"><span style="width:${pct}%"></span></div></li>`;
  }).join('');
  $('#stockEmpty').hidden = list.length > 0;
  $('#stockEmpty p').textContent = q ? `Nenhum produto com “${$('#stockSearch').value.trim()}” entre os que precisam de reposição.` : 'Nenhum produto abaixo do mínimo.';
}
$('#stockSearch').addEventListener('input', () => { $('#stockClear').hidden = !$('#stockSearch').value; renderStockList(); });
$('#stockClear').addEventListener('click', () => { $('#stockSearch').value = ''; $('#stockClear').hidden = true; renderStockList(); $('#stockSearch').focus(); });

async function renderEstoque() {
  const [list, events] = await Promise.all([
    sb('stock?select=product_id,sku,nome,disponivel,minimo,level&level=in.(low,out)&order=disponivel.asc,nome.asc&limit=500'),
    sb('events?select=id,kind,title,body,data,created_at&kind=in.(low,out,restock)&order=created_at.desc&limit=40'),
    state.settings ? null : loadSettings(),
  ]);
  state.stock = list;
  const out = list.filter((i) => i.level === 'out').length;
  $('#statLow').textContent = list.length - out;
  $('#statOut').textContent = out;
  updateBadge(list.length);
  renderStockList();
  $('#stockFeed').innerHTML = events.map(feedItem).join('');
  events.forEach((e) => state.seen.add(e.id));
}
function updateBadge(n) {
  $('#stockBadge').textContent = n > 99 ? '99+' : n;
  $('#stockBadge').hidden = !n;
}

// ------------------------------------------------------------------ status e ajustes
async function renderStatus() {
  const [s] = await sb('status?id=eq.1&select=*');
  if (!s) return;
  state.status = s;
  paintStatus();
}
/** Ponto + texto do topo: conexão com a Olist, última verificação e se os dados estão velhos. */
function paintStatus() {
  const s = state.status;
  const pill = $('#statusPill');
  if (state.offlineSince) {
    pill.className = 'status stale';
    pill.querySelector('span').textContent = state.lastOk ? `Sem conexão · dados das ${hhmmNow(state.lastOk)}` : 'Sem conexão';
    return;
  }
  if (!s) return;
  const demo = state.cfg.mode === 'mock';
  const mins = s.last_poll_at ? (Date.now() - new Date(s.last_poll_at)) / 60000 : null;
  const late = s.olist_connected && mins !== null && mins > 10; // o servidor confere a cada 2 min
  pill.className = `status ${demo ? 'demo' : !s.olist_connected ? 'off' : late ? 'stale' : 'on'}`;
  const when = mins === null ? '' : mins < 1 ? ' · agora' : mins < 60 ? ` · há ${Math.round(mins)} min` : ` · às ${hhmmNow(new Date(s.last_poll_at))}`;
  pill.querySelector('span').textContent = demo ? 'Modo demonstração' : !s.olist_connected ? 'Olist desconectada · toque para conectar' : late ? `Verificação atrasada${when}` : `Olist conectada${when}`;
  pill.setAttribute('aria-label', `${pill.querySelector('span').textContent}. Abrir ajustes.`);
}

async function renderAjustes() {
  const [info] = await Promise.all([api('/api/info'), loadSettings()]);
  const s = state.status || {};
  for (const el of $('#settingsForm').elements) {
    if (!el.name || !(el.name in state.settings) || el === document.activeElement) continue;
    if (el.type === 'checkbox') el.checked = Boolean(state.settings[el.name]);
    else el.value = state.settings[el.name] ?? '';
  }
  syncSettingsUI();
  const demo = state.cfg.mode === 'mock';
  const lastAgo = s.last_poll_at && ago(s.last_poll_at);
  const last = s.last_poll_at ? `Última verificação: ${lastAgo === 'agora' ? 'agora mesmo' : /min/.test(lastAgo) ? `há ${lastAgo}` : `às ${lastAgo}`}.` : 'A primeira verificação acontece em até 2 minutos.';
  const seeding = s.olist_connected && !s.stock_seeded ? ' Lendo o estoque pela primeira vez.' : '';
  $('#olistInfo').innerHTML = demo
    ? `Modo demonstração: vendas e estoque simulados. ${last}`
    : s.olist_connected
      ? `Conectada · ${plural(s.stock_tracked, 'produto monitorado', 'produtos monitorados')}. ${last}${seeding}${s.last_error ? `<br><span class="error">${esc(s.last_error)}</span>` : ''}`
      : info.oauthConfigured
        ? `Toque em Conectar e autorize na sua conta Olist.<br>Endereço de retorno do app na Olist: <code>${esc(info.redirectUri)}</code>`
        : 'Falta cadastrar OLIST_CLIENT_ID e OLIST_CLIENT_SECRET nos segredos das funções do Supabase.';
  $('#connectBtn').hidden = demo || s.olist_connected;
  $('#disconnectBtn').hidden = demo || !s.olist_connected;
  $('#webhookCard').hidden = !info.webhookUrl;
  $('#webhookUrl').textContent = info.webhookUrl || '';
  $('#deviceInfo').textContent = `${plural(info.devices, 'aparelho recebe', 'aparelhos recebem')} as notificações.`;
  $('#accountInfo').textContent = `Você entrou como ${info.username}`;
  api('/api/users').then((u) => {
    $('#usersList').innerHTML = u.map((n) => `<li><svg class="ic"><use href="#i-user"/></svg>${esc(n)}</li>`).join('');
  }).catch(() => {});
}

let busy = false;
async function refresh(manual = false) {
  if (busy || !state.session) return false;
  busy = true;
  try {
    await renderStatus();
    if (state.tab === 'vendas') await renderVendas();
    if (state.tab === 'pedidos') await renderPedidos();
    if (state.tab === 'estoque') await renderEstoque();
    if (state.tab === 'ajustes') await renderAjustes();
    if (state.tab !== 'pedidos') {
      const pend = await sb(`orders?select=data_limite&situacao=in.(${[...PENDENTES].join(',')})&limit=999`);
      updateOrdersBadge(pend.length, pend.filter((o) => o.data_limite && new Date(o.data_limite) < Date.now()).length);
    }
    if (state.tab !== 'estoque') updateBadge((await sb('stock?select=product_id&level=in.(low,out)&limit=999')).length);
    state.firstPaint = false;
    $$('.skeleton').forEach((n) => n.classList.remove('skeleton'));
    state.lastOk = new Date();
    if (state.offlineSince) { state.offlineSince = null; paintStatus(); }
    return true;
  } catch (e) {
    console.warn(e);
    state.offlineSince ??= new Date();
    paintStatus();
    if (manual) toast(humanError(e), 6000, { label: 'Tentar de novo', run: () => $('#refreshBtn').click() });
    return false;
  } finally { busy = false; }
}

/** Mostra o que depende do quê nos ajustes e avisa sobre combinações sem efeito. */
function syncSettingsUI() {
  const f = $('#settingsForm');
  const on = f.notify_pending.checked;
  f.pending_remind_hours.disabled = !on;
  $('#remindField').classList.toggle('is-off', !on);
  const a = f.quiet_start.value, b = f.quiet_end.value;
  const q = $('#quietHint');
  q.hidden = !((a && !b) || (!a && b) || (a && a === b));
  q.textContent = a && a === b ? 'Início e fim iguais: o silêncio não vale para nenhum horário.' : 'Preencha os dois horários para o silêncio funcionar.';
}
for (const el of $('#settingsForm').querySelectorAll('input[type=number]')) {
  // corrige valores fora do limite ao sair do campo, em vez de salvar algo inválido
  el.addEventListener('change', () => {
    if (el.value === '') return;
    const v = Math.min(Number(el.max || Infinity), Math.max(Number(el.min || 0), Number(el.value)));
    if (v !== Number(el.value)) { el.value = v; toast(`Valor ajustado para ${String(v).replace('.', ',')}.`); el.dispatchEvent(new Event('input', { bubbles: true })); }
  });
}
let saveTimer;
$('#settingsForm').addEventListener('input', () => {
  syncSettingsUI();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const body = {};
    for (const el of $('#settingsForm').elements) {
      if (!el.name) continue;
      body[el.name] = el.type === 'checkbox' ? el.checked
        : el.type === 'number' ? Math.min(Number(el.max || Infinity), Math.max(Number(el.min || 0), Number(el.value || el.min || 0)))
        : el.value;
    }
    try {
      const [saved] = await sb('settings?id=eq.1', { method: 'PATCH', body, prefer: 'return=representation' });
      state.settings = saved;
      toast('Ajustes salvos.', 1800);
    } catch (e) {
      toast(`Não foi possível salvar. ${humanError(e)}`, 6000, { label: 'Tentar de novo', run: () => $('#settingsForm').dispatchEvent(new Event('input')) });
    }
  }, 600);
});
$('#connectBtn').addEventListener('click', async () => {
  try { const { url } = await api('/api/olist/connect', { method: 'POST' }); location.href = url; } catch (e) { toast(e.message, 4000); }
});
$('#disconnectBtn').addEventListener('click', async () => {
  if (!confirm('Desconectar a conta Olist? As notificações param até você conectar de novo.')) return;
  await api('/api/olist/disconnect', { method: 'POST' }).catch((e) => toast(e.message));
  refresh();
});
$('#checkBtn').addEventListener('click', async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  toast('Verificando a Olist… isso leva até 25 segundos.', 30000);
  try {
    const r = await api('/api/check-now', { method: 'POST' });
    toast(r.skipped ? 'Já tem uma verificação em andamento. Aguarde alguns segundos.' : r.error ? `A Olist devolveu um erro: ${r.error}` : r.notConnected ? 'Conecte a Olist primeiro, no botão acima.' : r.events ? `Verificado: ${plural(r.events, 'novidade', 'novidades')}.` : 'Verificado: tudo em dia, nada novo.', 4000);
  } catch (err) { toast(humanError(err), 6000, { label: 'Tentar de novo', run: () => b.click() }); } finally { b.disabled = false; refresh(); }
});
$('#testBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/test-push', { method: 'POST' });
    toast(r.sent ? `Teste enviado para ${plural(r.sent, 'aparelho', 'aparelhos')}${r.falhas?.length ? ` (${r.falhas.length} com falha)` : ''}.` : r.falhas?.length ? `Falha no envio: ${r.falhas[0].status || ''} ${r.falhas[0].motivo}` : 'Nenhum aparelho com notificações ativas.', 6000);
  } catch (e) { toast(e.message); }
});
$('#unsubBtn').addEventListener('click', async () => {
  if (!confirm('Parar de receber notificações neste aparelho? Os outros aparelhos continuam recebendo.')) return;
  try {
    const sub = await state.reg?.pushManager.getSubscription();
    if (sub) { await api('/api/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
    toast('Notificações desativadas neste aparelho.', 6000, { label: 'Desfazer', run: enablePush });
  } catch (e) { toast(humanError(e)); }
  updatePushCard();
  refresh();
});
$('#logoutBtn').addEventListener('click', () => {
  if (confirm('Sair da conta neste aparelho? As notificações continuam chegando até você desativá-las.')) logout();
});
$('#soundToggle').checked = Sound.enabled;
$('#soundToggle').addEventListener('change', (e) => { Sound.enabled = e.target.checked; if (e.target.checked) Sound.play('sale'); });
$$('[data-sound]').forEach((b) => b.addEventListener('click', () => Sound.play(b.dataset.sound, true)));
$('#webhookUrl').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#webhookUrl').textContent); toast('Endereço copiado.'); } catch { toast('Selecione e copie o endereço.'); }
});
$('#newUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  if (!f.reportValidity()) return;
  try {
    const r = await api('/api/users', { method: 'POST', body: { username: f.username.value.trim().toLowerCase(), password: f.password.value } });
    toast(`Usuário ${r.username} criado. Ele já pode entrar com a senha que você escolheu.`, 4000);
    f.reset();
    renderAjustes();
  } catch (err) { toast(humanError(err), 5000); }
});

// ------------------------------------------------------------------ instalar o app (PWA)
const ua = navigator.userAgent;
const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isSafari = /^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(ua);
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function updateInstallButtons() {
  const show = !isStandalone() && Boolean(state.installEvt || isIOS || /Android/i.test(ua));
  $$('.install-trigger').forEach((b) => (b.hidden = !show));
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.installEvt = e; updateInstallButtons(); });
window.addEventListener('appinstalled', () => { state.installEvt = null; updateInstallButtons(); toast('App instalado. Abra pelo ícone na tela inicial.'); });

async function openInstall() {
  if (state.installEvt) {
    state.installEvt.prompt();
    const { outcome } = await state.installEvt.userChoice.catch(() => ({}));
    state.installEvt = null;
    updateInstallButtons();
    if (outcome === 'accepted') return;
  }
  const steps = isIOS
    ? (isSafari
      ? ['Toque em <strong>Compartilhar</strong> <svg class="ic"><use href="#i-share"/></svg> na barra do Safari.', 'Escolha <strong>Adicionar à Tela de Início</strong>.', 'Abra o Notifica pelo ícone e toque em <strong>Ativar</strong>.']
      : ['Abra este endereço no <strong>Safari</strong>. No iPhone, só ele instala apps da web.', 'Toque em <strong>Compartilhar</strong> e depois em <strong>Adicionar à Tela de Início</strong>.', 'Abra pelo ícone e toque em <strong>Ativar</strong>.'])
    : ['Abra o menu <strong>⋮</strong> do navegador.', 'Toque em <strong>Instalar app</strong> ou <strong>Adicionar à tela inicial</strong>.', 'Abra o Notifica pelo ícone e toque em <strong>Ativar</strong>.'];
  $('#installSteps').innerHTML = steps.map((s) => `<li><span>${s}</span></li>`).join('');
  $('#installSheet').showModal();
}
$$('.install-trigger').forEach((b) => b.addEventListener('click', openInstall));
$('#installSheet').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

// ------------------------------------------------------------------ notificações push
const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
function urlB64ToUint8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
function showPushCard(title, body, btn, action) {
  $('#pushCard').hidden = false;
  $('#pushTitle').textContent = title;
  $('#pushBody').textContent = body;
  $('#pushBtn').hidden = !btn;
  $('#pushBtn').textContent = btn || '';
  $('#pushBtn').onclick = action;
}
async function updatePushCard() {
  $('#pushCard').hidden = true;
  if (isIOS && !isStandalone()) return showPushCard('Instale para receber avisos', 'No iPhone, as notificações só chegam com o app na Tela de Início.', 'Como instalar', openInstall);
  if (!pushSupported) return showPushCard('Este navegador não recebe notificações', 'Use o Chrome no Android ou instale o app no iPhone (iOS 16.4 ou mais novo).', '', null);
  if (Notification.permission === 'denied') return showPushCard('Notificações bloqueadas', 'Libere as notificações deste site nas configurações do navegador e recarregue a página.', '', null);
  const sub = await state.reg?.pushManager.getSubscription();
  if (sub && Notification.permission === 'granted') {
    api('/api/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), ua } }).catch(() => {});
    return;
  }
  showPushCard('Ative as notificações', 'Receba um aviso a cada venda e quando o estoque acabar.', 'Ativar', enablePush);
}
async function enablePush() {
  const btn = $('#pushBtn');
  btn.disabled = true;
  try {
    const perm = await Notification.requestPermission(); // precisa vir do toque (exigência do iOS)
    if (perm !== 'granted') { toast('Permissão não concedida.'); return; }
    const reg = state.reg || (await navigator.serviceWorker.ready);
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(state.cfg.vapidPublicKey) });
    await api('/api/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), ua } });
    const t = await api('/api/test-push', { method: 'POST' });
    if (t.sent) toast('Pronto. Notificações ativas neste aparelho.');
    else toast(`O aparelho foi cadastrado, mas o teste não foi entregue${t.falhas?.[0] ? `: ${t.falhas[0].status || ''} ${t.falhas[0].motivo}` : ''}`, 8000);
  } catch (e) {
    console.error(e);
    const motivo = e.name === 'NotAllowedError' ? 'permissão negada pelo navegador'
      : e.name === 'AbortError' ? 'o serviço de push do navegador recusou (verifique se o Chrome está atualizado e com o Google Play Services ativo)'
      : `${e.name || 'Erro'}: ${e.message}`;
    toast(`Não foi possível ativar — ${motivo}`, 8000);
  } finally { btn.disabled = false; updatePushCard(); refresh(); }
}

// ------------------------------------------------------------------ início
async function start() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  ['#statTotal', '#statCount'].forEach((s) => $(s).classList.add('skeleton'));
  const params = new URLSearchParams(location.search);
  if (params.get('olist') === 'ok') toast('Olist conectada.');
  if (params.get('olist') === 'erro') toast(`Erro ao conectar: ${params.get('msg') || ''}`, 5000);
  state.tab = params.get('tab') || remember.get('tab', 'vendas');
  state.orderView = remember.get('orderView', 'pendentes');
  setTab(state.tab);
  await updatePushCard();
  navigator.clearAppBadge?.().catch(() => {});
}

const NET_MSG = 'Sem conexão com o servidor. Verifique a internet do celular e toque em Entrar de novo.';
const netError = (e) => (e instanceof TypeError || /fetch|network|load failed|abort|timeout/i.test(e?.message || '') ? new Error(NET_MSG) : e);
/** Busca a configuração pública com novas tentativas; guarda uma cópia para abrir sem rede. */
async function loadConfig(tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${API}/public-config`, { cache: 'no-store', signal: AbortSignal.timeout?.(12000) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Servidor indisponível.');
      try { localStorage.setItem('notifica.cfg', JSON.stringify(j)); } catch { /* sem armazenamento */ }
      return (state.cfg = j);
    } catch (e) {
      last = netError(e);
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
    }
  }
  throw last;
}
async function ensureConfig() {
  if (state.cfg && !state.cfgStale) return state.cfg;
  try { await loadConfig(2); state.cfgStale = false; }
  catch (e) { if (!state.cfg) throw e; }
  return state.cfg;
}

async function boot() {
  updateInstallButtons();
  try { state.cfg = JSON.parse(localStorage.getItem('notifica.cfg') || 'null'); state.cfgStale = Boolean(state.cfg); } catch { state.cfg = null; }
  if (state.cfg) loadConfig(3).then(() => { state.cfgStale = false; showSetup(Boolean(state.cfg.setupOpen)); }).catch(() => {});
  else {
    try { await loadConfig(3); } catch (e) {
      $('#login').hidden = false;
      $('#loginError').textContent = e.message;
      $('#loginError').hidden = false;
      // tenta de novo quando a internet voltar
      addEventListener('online', () => { if (!state.cfg) boot(); }, { once: true });
      return;
    }
  }
  // aquece a conexão com o Supabase
  const pre = document.createElement('link');
  pre.rel = 'preconnect'; pre.href = state.cfg.supabaseUrl; pre.crossOrigin = '';
  document.head.append(pre);

  if ('serviceWorker' in navigator) {
    state.reg = await navigator.serviceWorker.register('./sw.js').catch((e) => (console.warn(e), null));
    navigator.serviceWorker.addEventListener('message', (ev) => {
      if (ev.data?.type === 'push') {
        refresh();
        if (document.visibilityState === 'visible') {
          Sound.play(ev.data.data?.kind);
          if (ev.data.data?.title) toast(ev.data.data.title, 3500);
        }
      }
      if (ev.data?.type === 'navigate') setTab(new URL(ev.data.url).searchParams.get('tab') || 'vendas');
    });
  }

  showSetup(Boolean(state.cfg.setupOpen));
  state.session = store.get();
  if (state.session) {
    try { await accessToken(); return start(); } catch { /* sessão expirada */ }
  }
  $('#login').hidden = false;
}

setInterval(() => document.visibilityState === 'visible' && refresh(), 20000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { refresh(); navigator.clearAppBadge?.().catch(() => {}); }
});
window.addEventListener('online', () => refresh());
window.addEventListener('offline', () => { state.offlineSince ??= new Date(); paintStatus(); });
boot();
