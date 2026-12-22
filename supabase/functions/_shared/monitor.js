// Uma "rodada" de verificação: vendas → estoque → completar estoque mínimo.
// Cada rodada tem um orçamento de tempo: o que não couber continua na próxima.
import { env } from './env.js';
import { db, getState, setState, inList, appConfig } from './sb.js';
import { createLiveClient, OutOfTimeError } from './olist.js';
import { createMockClient } from './mock.js';
import { pushToAll, inQuietHours } from './push.js';

const CANCELADA = 2;
export const PENDENTES = [0, 1, 3, 4, 7, 8]; // aberta, faturada, aprovada, preparando envio, pronto p/ envio, dados incompletos
/** Datas da Olist vêm no horário de Brasília ("2024-01-01 10:00:00" ou "2024-01-01"). */
function toTs(v) {
  if (!v) return null;
  const str = String(v).trim();
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(str) && str.includes('T')) return new Date(str).toISOString();
  const m = str.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?/);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2] ? (m[2].length === 5 ? `${m[2]}:00` : m[2]) : '12:00:00'}-03:00`);
  return isNaN(d) ? null : d.toISOString();
}
const hhmm = (iso) => new Intl.DateTimeFormat('pt-BR', { timeZone: env.timezone, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
/** Valor do pedido. A lista da Olist chama de "valor"; o detalhe (/pedidos/{id}) chama de "valorTotalPedido". */
export const orderValue = (o) => Number(o.valor ?? o.valorTotalPedido ?? 0) || 0;
function orderRow(o) {
  return {
    id: Number(o.id), numero: String(o.numeroPedido ?? o.id), situacao: o.situacao ?? null, valor: orderValue(o),
    canal: o.ecommerce?.canalVenda || o.ecommerce?.nome || null, cliente: o.cliente?.nome || null,
    criado_em: toTs(o.dataCriacao), data_limite: toTs(o.dataLimiteDespacho), updated_at: nowIso(),
  };
}
const SEVERITY = { ignored: -1, ok: 0, low: 1, out: 2 };
const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const spFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: env.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const spDateTime = (d = new Date()) => spFmt.format(d).replace('T', ' ');
const nowIso = () => new Date().toISOString();
const spDate = (d) => spFmt.format(new Date(d)).slice(0, 10);
const spHour = (d = new Date()) => Number(spFmt.format(d).slice(11, 13));
const DAY = 86400e3;
/** Envio agendado (ex.: Mercado Livre "para enviar no dia 11"): o prazo de despacho cai 3+ dias depois da compra. */
export function isScheduled(o) {
  if (!o.data_limite || !o.criado_em) return false;
  return (Date.parse(spDate(o.data_limite)) - Date.parse(spDate(o.criado_em))) / DAY >= 3;
}

export function levelFor(disponivel, row, s) {
  if (row.controlar === false || row.sob_encomenda === true) return 'ignored';
  const min = s.use_product_minimum && Number(row.minimo) > 0 ? Number(row.minimo) : Number(s.low_stock_threshold);
  return disponivel <= 0 ? 'out' : disponivel <= min ? 'low' : 'ok';
}
const effectiveMin = (row, s) => (s.use_product_minimum && Number(row.minimo) > 0 ? Number(row.minimo) : Number(s.low_stock_threshold));

function stockRow(base) {
  // PostgREST exige as mesmas colunas em todas as linhas de um upsert
  return {
    product_id: Number(base.product_id), sku: base.sku ?? null, nome: base.nome ?? null, disponivel: Number(base.disponivel ?? 0),
    minimo: base.minimo ?? null, controlar: base.controlar ?? null, sob_encomenda: base.sob_encomenda ?? null,
    level: base.level ?? 'ok', meta_at: base.meta_at ?? null, updated_at: nowIso(),
  };
}

function itemsSummary(order) {
  const names = (order?.itens || []).map((i) => {
    const nome = i.produto?.descricao || i.produto?.nome || i.descricao || i.nome;
    const q = Number(i.quantidade || 0);
    return nome ? `${q > 1 ? `${q}× ` : ''}${nome}` : null;
  }).filter(Boolean);
  return names.length ? names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2}` : '') : '';
}

// ------------------------------------------------------------------ vendas
async function checkOrders(ctx) {
  const { client, s, out } = ctx;
  const since = spDateTime(new Date(Date.now() - 24 * 3600e3)).slice(0, 10);
  const orders = (await client.listOrders(since)).filter((o) => o.id != null);
  const seeded = await getState('orders_seeded', false);
  if (!orders.length) { if (!seeded) await setState('orders_seeded', true); return; }

  const known = new Map();
  for (let i = 0; i < orders.length; i += 150) {
    const ids = orders.slice(i, i + 150).map((o) => Number(o.id));
    for (const r of await db.select('orders_seen', `id=${inList(ids)}&select=id,situacao`)) known.set(Number(r.id), r.situacao);
  }

  const changed = [];
  for (const o of orders) {
    const id = Number(o.id);
    const prev = known.get(id);
    const valor = Number(o.valor || 0);
    const numero = o.numeroPedido ?? id;
    const cliente = o.cliente?.nome || '';
    const canal = o.ecommerce?.canalVenda || o.ecommerce?.nome || '';

    if (prev === undefined) {
      changed.push({ id, situacao: o.situacao ?? null });
      if (!seeded || o.situacao === CANCELADA || valor < Number(s.min_sale_value || 0)) continue;
      let resumo = '';
      if (ctx.left() > 9000) { try { resumo = itemsSummary(await client.getOrder(o.id)); } catch { /* opcional */ } }
      const body = [resumo, [cliente, canal].filter(Boolean).join(' · ')].filter(Boolean).join('\n');
      out.push({
        event: { kind: 'sale', title: `Nova venda ${brl(valor)}`, body: [resumo, cliente].filter(Boolean).join(' · '), data: { orderId: id, numero, valor, canal, cliente } },
        push: s.notify_sales && { kind: 'sale', title: `💰 ${canal ? `${canal} · ` : ''}${brl(valor)}`, body: `Pedido #${numero}${body ? `\n${body}` : ''}`, tag: `pedido-${id}`, url: '?tab=vendas' },
      });
    } else if (prev !== o.situacao) {
      changed.push({ id, situacao: o.situacao ?? null });
      if (prev !== CANCELADA && o.situacao === CANCELADA) {
        out.push({
          event: { kind: 'cancel', title: `Pedido #${numero} cancelado`, body: `${brl(valor)}${cliente ? ` · ${cliente}` : ''}`, data: { orderId: id, numero, valor: -valor, canal, cliente } },
          push: s.notify_cancel && { kind: 'cancel', title: `⚠️ Pedido #${numero} cancelado`, body: `${brl(valor)}${cliente ? ` · ${cliente}` : ''}`, tag: `pedido-${id}`, url: '?tab=pedidos' },
        });
      }
    }
  }
  // grava apenas situacao; seen_at fica com o default na inserção
  if (changed.length) await db.upsert('orders_seen', changed);
  // detalhes para a aba Pedidos (deadline_alerted é preservado pelo merge)
  await db.upsert('orders', orders.map(orderRow));
  if (!seeded) await setState('orders_seeded', true);
}

// ------------------------------------------------------------------ estoque
async function fetchMeta(ctx, id) {
  try {
    const p = await ctx.client.getProduct(id);
    const e = p?.estoque || {};
    return { minimo: e.minimo ?? null, controlar: e.controlar ?? true, sob_encomenda: e.sobEncomenda ?? false, meta_at: nowIso() };
  } catch (err) {
    if (err.outOfTime || err.notConnected) throw err;
    return { meta_at: nowIso() }; // erro no produto: tenta de novo amanhã
  }
}

async function checkStock(ctx) {
  const { client, s, out } = ctx;
  const st = await getState('stock_cursor', { seeded: false, offset: 0, startedAt: null, lastCheck: null });

  // --- carga inicial, página por página (sem notificar)
  if (!st.seeded) {
    if (!st.startedAt) st.startedAt = spDateTime(new Date(Date.now() - 5 * 60_000));
    while (ctx.left() > 5000) {
      const items = await client.stockPage(st.offset);
      if (items.length) {
        const ids = items.map((i) => Number(i.idProduto ?? i.id));
        const prev = new Map((await db.select('stock', `product_id=${inList(ids)}`)).map((r) => [Number(r.product_id), r]));
        const rows = items.map((it) => {
          const id = Number(it.idProduto ?? it.id);
          const p = prev.get(id) || {};
          const disponivel = Number(it.disponivel ?? it.saldo ?? 0);
          const base = { ...p, product_id: id, sku: it.sku, nome: it.nome, disponivel };
          return stockRow({ ...base, level: levelFor(disponivel, base, s) });
        });
        await db.upsert('stock', rows);
      }
      st.offset += 100;
      if (items.length < 100) { st.seeded = true; st.lastCheck = st.startedAt; break; }
    }
    await setState('stock_cursor', st);
    if (st.seeded) await db.update('status', 'id=eq.1', { stock_seeded: true });
    return;
  }

  // --- mudanças desde a última verificação
  const startedAt = spDateTime(new Date(Date.now() - 5 * 60_000)); // 5 min de sobreposição
  const { items, complete } = await client.stockChanged(st.lastCheck);
  if (items.length) {
    const ids = items.map((i) => Number(i.idProduto ?? i.id));
    const prev = new Map((await db.select('stock', `product_id=${inList(ids)}`)).map((r) => [Number(r.product_id), r]));
    const rows = [];
    for (const it of items) {
      const id = Number(it.idProduto ?? it.id);
      const p = prev.get(id);
      const disponivel = Number(it.disponivel ?? it.saldo ?? 0);
      let base = { ...(p || {}), product_id: id, sku: it.sku || p?.sku, nome: it.nome || p?.nome || `Produto ${id}`, disponivel };
      const stale = !base.meta_at || Date.now() - new Date(base.meta_at) > 24 * 3600e3;
      if (s.use_product_minimum && stale && ctx.left() > 6000) base = { ...base, ...(await fetchMeta(ctx, id)) };
      const level = levelFor(disponivel, base, s);
      rows.push(stockRow({ ...base, level }));

      if (!p) continue; // produto novo: só registra
      const sku = base.sku ? ` (${base.sku})` : '';
      const min = effectiveMin(base, s);
      if (SEVERITY[level] > SEVERITY[p.level] && SEVERITY[level] > 0) {
        const zerou = level === 'out';
        out.push({
          event: { kind: zerou ? 'out' : 'low', title: `${zerou ? 'Sem estoque' : 'Estoque baixo'}: ${base.nome}`, body: `${disponivel} disponível · mínimo ${min}${sku}`, data: { productId: id } },
          push: (zerou ? s.notify_out_of_stock : s.notify_low_stock) && {
            kind: zerou ? 'out' : 'low', title: zerou ? '🚫 Acabou o estoque' : '📦 Estoque baixo',
            body: `${base.nome}${sku}\nDisponível: ${disponivel} · mínimo: ${min}`, tag: `estoque-${id}`, url: '?tab=estoque',
          },
        });
      } else if (level === 'ok' && (p.level === 'low' || p.level === 'out')) {
        out.push({ event: { kind: 'restock', title: `Reposto: ${base.nome}`, body: `${disponivel} disponível${sku}`, data: { productId: id } } });
      }
    }
    await db.upsert('stock', rows);
  }
  if (complete) { st.lastCheck = startedAt; await setState('stock_cursor', st); }
}

/** Atualiza a situação de pedidos pendentes mais antigos (fora da janela da listagem). */
async function refreshPending(ctx) {
  const cutoff = new Date(Date.now() - 20 * 3600e3).toISOString();
  const rows = await db.select('orders', `situacao=${inList(PENDENTES)}&criado_em=lt.${cutoff}&order=updated_at.asc&limit=10`);
  const upd = [];
  for (const r of rows) {
    if (ctx.left() < 6000) break;
    let o;
    try { o = await ctx.client.getOrder(r.id); } catch (e) { if (e.outOfTime || e.notConnected) throw e; continue; }
    if (!o) continue;
    const row = orderRow({ ...o, id: r.id });
    upd.push({ ...row, valor: row.valor || Number(r.valor || 0), criado_em: r.criado_em || toTs(o.dataCriacao), data_limite: r.data_limite || toTs(o.dataLimiteDespacho) });
    if (o.situacao === CANCELADA && r.situacao !== CANCELADA && ctx.s.notify_cancel) {
      ctx.out.push({
        event: { kind: 'cancel', title: `Pedido #${r.numero} cancelado`, body: `${brl(r.valor)}${r.cliente ? ` · ${r.cliente}` : ''}`, data: { orderId: r.id, numero: r.numero, valor: -Number(r.valor || 0), canal: r.canal, cliente: r.cliente } },
        push: { kind: 'cancel', title: `⚠️ Pedido #${r.numero} cancelado`, body: `${brl(r.valor)}${r.cliente ? ` · ${r.cliente}` : ''}`, tag: `pedido-${r.id}`, url: '?tab=pedidos' },
      });
    }
  }
  if (upd.length) {
    await db.upsert('orders', upd);
    await db.upsert('orders_seen', upd.map((u) => ({ id: u.id, situacao: u.situacao })));
  }
}

/** Conserta pedidos gravados com valor zero (o detalhe da Olist usa outro nome para o valor). Poucos por rodada. */
async function repairValues(ctx) {
  const rows = await db.select('orders', 'valor=eq.0&select=id&order=criado_em.desc&limit=5');
  for (const r of rows) {
    if (ctx.left() < 6000) break;
    let o;
    try { o = await ctx.client.getOrder(r.id); } catch (e) { if (e.outOfTime || e.notConnected) throw e; continue; }
    const valor = o ? orderValue(o) : 0;
    if (valor > 0) await db.update('orders', `id=eq.${Number(r.id)}`, { valor });
  }
}

/** Lembretes: prazo de despacho chegando + resumo periódico dos pendentes. */
async function remindPending(ctx) {
  const s = ctx.s;
  if (!s.notify_pending) return;
  const pend = await db.select('orders', `situacao=${inList(PENDENTES)}&select=id,numero,valor,canal,cliente,criado_em,data_limite,deadline_alerted,release_alerted&order=data_limite.asc&limit=500`);
  if (!pend.length) return;
  const now = Date.now();
  const soon = pend.filter((o) => o.data_limite && !o.deadline_alerted && new Date(o.data_limite) - now <= 3 * 3600e3);
  if (soon.length) {
    if (soon.length > 3) {
      const late = soon.filter((o) => new Date(o.data_limite) < now).length;
      await pushToAll({ kind: 'deadline', title: `⏰ ${soon.length} pedidos com prazo de despacho próximo`, body: late ? `${late} já passaram do prazo · toque para ver` : 'Toque para ver os pedidos', tag: 'prazo-resumo', url: '?tab=pedidos' }, s);
    } else {
      for (const o of soon) {
        const late = new Date(o.data_limite) < now;
        await pushToAll({
          kind: 'deadline', title: late ? `⏰ Pedido #${o.numero} passou do prazo de despacho` : `⏰ Despache o pedido #${o.numero} até ${hhmm(o.data_limite)}`,
          body: [o.canal, o.cliente, brl(o.valor)].filter(Boolean).join(' · '), tag: `prazo-${o.id}`, url: '?tab=pedidos',
        }, s);
      }
    }
    await db.update('orders', `id=${inList(soon.map((o) => Number(o.id)))}`, { deadline_alerted: true });
  }
  // envio agendado: avisa na manhã do dia em que a etiqueta é liberada
  if (!inQuietHours(s) && spHour() >= 7) {
    const today = spDate(now);
    const rel = pend.filter((o) => !o.release_alerted && isScheduled(o) && spDate(o.data_limite) <= today && new Date(o.data_limite) > now);
    if (rel.length > 3) {
      await pushToAll({ kind: 'release', title: `🏷️ ${rel.length} pedidos agendados liberados para envio`, body: 'As etiquetas ficam prontas hoje · toque para ver', tag: 'liberados', url: '?tab=pedidos' }, s);
    } else {
      for (const o of rel) {
        await pushToAll({
          kind: 'release', title: `🏷️ Pedido #${o.numero} liberado para envio`,
          body: [`Etiqueta pronta hoje, despache até ${hhmm(o.data_limite)}`, o.canal, o.cliente].filter(Boolean).join(' · '), tag: `libera-${o.id}`, url: '?tab=pedidos',
        }, s);
      }
    }
    if (rel.length) await db.update('orders', `id=${inList(rel.map((o) => Number(o.id)))}`, { release_alerted: true });
  }
  // resumo periódico (não acorda ninguém no horário de silêncio)
  const last = await getState('pending_reminded_at');
  const every = Math.max(1, Number(s.pending_remind_hours || 3)) * 3600e3;
  if ((!last || now - new Date(last) >= every) && !inQuietHours(s)) {
    const late = pend.filter((o) => o.data_limite && new Date(o.data_limite) < now).length;
    const total = pend.reduce((a, o) => a + Number(o.valor || 0), 0);
    await pushToAll({
      kind: 'pending', title: `📋 ${pend.length} ${pend.length === 1 ? 'pedido pendente' : 'pedidos pendentes'}`,
      body: `${late ? `${late} atrasado${late > 1 ? 's' : ''} · ` : ''}${brl(total)} aguardando envio`, tag: 'pendentes', url: '?tab=pedidos',
    }, s);
    await setState('pending_reminded_at', new Date(now).toISOString());
  }
}

/** Aos poucos, lê o estoque mínimo de cada produto (sem notificar). */
async function warmMeta(ctx) {
  const { s } = ctx;
  if (!s.use_product_minimum) return;
  const dayAgo = new Date(Date.now() - 24 * 3600e3).toISOString();
  let rows = await db.select('stock', 'meta_at=is.null&limit=25');
  if (rows.length < 25) rows = rows.concat(await db.select('stock', `meta_at=lt.${dayAgo}&order=meta_at.asc&limit=${25 - rows.length}`));
  const upd = [];
  for (const r of rows) {
    if (ctx.left() < 5000) break;
    const base = { ...r, ...(await fetchMeta(ctx, r.product_id)) };
    upd.push(stockRow({ ...base, level: levelFor(Number(base.disponivel), base, s) }));
  }
  if (upd.length) await db.upsert('stock', upd);
}

/** Se o usuário mudou o limite nas configurações, recalcula os níveis (sem notificar). */
async function applySettingsChange(ctx) {
  const applied = await getState('settings_applied_at');
  if (applied === ctx.s.updated_at) return;
  for (let offset = 0; ctx.left() > 4000; offset += 1000) {
    const rows = await db.select('stock', `order=product_id.asc&limit=1000&offset=${offset}`);
    const upd = rows.filter((r) => levelFor(Number(r.disponivel), r, ctx.s) !== r.level).map((r) => stockRow({ ...r, level: levelFor(Number(r.disponivel), r, ctx.s) }));
    if (upd.length) await db.upsert('stock', upd);
    if (rows.length < 1000) { await setState('settings_applied_at', ctx.s.updated_at); break; }
  }
}

// ------------------------------------------------------------------ eventos + push
async function flush(ctx) {
  const { out, s } = ctx;
  if (!out.length) return;
  await db.insert('events', out.map((o) => ({ kind: o.event.kind, title: o.event.title, body: o.event.body || null, data: o.event.data || {} })));
  const pushes = out.map((o) => o.push).filter(Boolean);
  const sales = pushes.filter((p) => p.kind === 'sale');
  const stock = pushes.filter((p) => p.kind === 'low' || p.kind === 'out');
  const others = pushes.filter((p) => !sales.includes(p) && !stock.includes(p));
  const send = [...others];
  if (sales.length > 4) {
    const total = out.filter((o) => o.event.kind === 'sale' && o.push).reduce((a, o) => a + Number(o.event.data.valor || 0), 0);
    send.push({ kind: 'sale', title: `💰 ${sales.length} novas vendas · ${brl(total)}`, body: 'Toque para ver os pedidos', tag: 'vendas-resumo', url: '?tab=vendas' });
  } else send.push(...sales);
  if (stock.length > 4) {
    const zero = stock.filter((p) => p.kind === 'out').length;
    send.push({ kind: 'low', title: `📦 ${stock.length} produtos precisam de reposição`, body: zero ? `${zero} sem estoque · toque para ver` : 'Toque para ver a lista', tag: 'estoque-resumo', url: '?tab=estoque' });
  } else send.push(...stock);
  for (const p of send) await pushToAll(p, s);
}

// ------------------------------------------------------------------ rodada
export async function runCycle({ budgetMs = 20_000 } = {}) {
  const started = Date.now();
  const deadline = started + budgetMs;
  const locked = await db.rpc('try_lock', { p_name: 'cycle', p_seconds: Math.ceil(budgetMs / 1000) + 10 });
  if (!locked) return { skipped: 'outra verificação em andamento' };

  const ctx = { out: [], left: () => deadline - Date.now() };
  const mode = (await appConfig()).mode;
  const status = { mode, updated_at: nowIso() };
  let client;
  try {
    ctx.s = (await db.select('settings', 'id=eq.1'))[0];
    client = ctx.client = mode === 'mock' ? await createMockClient() : await createLiveClient(deadline);
    if (!client.isConnected()) {
      status.olist_connected = false;
      status.last_error = 'Olist não conectada';
      return { notConnected: true };
    }
    const steps = [checkOrders, remindPending, applySettingsChange, checkStock, refreshPending, repairValues, warmMeta];
    for (const step of steps) {
      if (ctx.left() < 4000) break;
      try { await step(ctx); }
      catch (e) { if (e.outOfTime) break; throw e; }
    }
    status.olist_connected = true;
    status.last_poll_at = nowIso();
    status.last_error = null;
    return { events: ctx.out.length, ms: Date.now() - started };
  } catch (e) {
    status.last_error = e.message.slice(0, 500);
    if (e.notConnected) {
      const [prev] = await db.select('status', 'id=eq.1&select=olist_connected');
      status.olist_connected = false;
      if (prev?.olist_connected) {
        ctx.out.push({
          event: { kind: 'system', title: 'Conexão com a Olist perdida', body: 'Abra o app e reconecte em Ajustes.' },
          push: { kind: 'system', title: '🔌 Reconecte a Olist', body: 'A autorização expirou. Abra o app → Ajustes → Conectar.', tag: 'olist-conexao', url: '?tab=ajustes' },
        });
      }
    } else console.error('[cycle]', e);
    return { error: e.message };
  } finally {
    try {
      await flush(ctx);
      await client?.save?.();
      status.stock_tracked = await db.count('stock');
      status.devices = await db.count('push_subscriptions');
      await db.update('status', 'id=eq.1', status);
      if (Math.random() < 0.02) await cleanup();
    } catch (e) { console.error('[cycle:finally]', e); }
    await db.rpc('release_lock', { p_name: 'cycle' }).catch(() => {});
  }
}

async function cleanup() {
  await db.remove('orders_seen', `seen_at=lt.${new Date(Date.now() - 5 * 86400e3).toISOString()}`);
  await db.remove('events', `created_at=lt.${new Date(Date.now() - 60 * 86400e3).toISOString()}`);
  await db.remove('orders', `criado_em=lt.${new Date(Date.now() - 45 * 86400e3).toISOString()}`);
}
