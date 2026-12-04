// Modo demonstração (OLIST_MODE=mock): simula vendas e baixas de estoque.
// O estado da simulação fica no Supabase (private_state), pois cada função roda isolada.
import { getState, setState } from './sb.js';

const CATALOGO = [
  ['CAM-001', 'Camiseta Básica Preta M', 14, 5], ['CAM-002', 'Camiseta Básica Branca G', 9, 5],
  ['TEN-010', 'Tênis Runner 40', 6, 3], ['BON-003', 'Boné Aba Curva', 22, 6],
  ['MOC-021', 'Mochila Urbana 20L', 4, 2], ['GAR-007', 'Garrafa Térmica 750ml', 31, 8],
  ['MEI-100', 'Kit Meias (3 pares)', 12, 10], ['JAQ-050', 'Jaqueta Corta-vento P', 3, 2],
];
const CANAIS = ['Mercado Livre', 'Mercado Livre', 'Shopee', 'Shopee', 'TikTok Shop', 'TikTok Shop', 'Loja Virtual', 'Amazon', 'Magalu'];
const CLIENTES = ['Ana Souza', 'Bruno Lima', 'Carla Mendes', 'Diego Rocha', 'Elisa Prado', 'Felipe Costa'];
const spText = (d) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d).replace('T', ' ');
const NEXT = { 3: 4, 4: 7, 7: 5, 5: 6 };
const pick = (a) => a[Math.floor(Math.random() * a.length)];

function fresh() {
  return {
    numero: 5120,
    produtos: CATALOGO.map(([sku, nome, qtd, minimo], i) => ({ id: 1000 + i, sku, nome, disponivel: qtd, minimo, changedAt: Date.now() })),
    pedidos: [],
    lastStockCall: 0,
  };
}

function novaVenda(s) {
  const p = pick(s.produtos.filter((x) => x.disponivel > 0)) || s.produtos[0];
  const q = Math.max(1, Math.min(p.disponivel, 1 + Math.floor(Math.random() * 3)));
  p.disponivel = Math.max(0, p.disponivel - q);
  p.changedAt = Date.now();
  const preco = 39.9 + Math.round(Math.random() * 250);
  s.numero += 1;
  const criado = new Date();
  const limite = new Date(criado.getTime() + (s.pedidos.length < 3 ? -1 : 2 + Math.random() * 30) * 3600e3);
  s.pedidos.unshift({
    id: 900000 + s.numero, numeroPedido: s.numero, situacao: 3, valor: (preco * q).toFixed(2),
    dataCriacao: criado.toISOString(), dataLimiteDespacho: spText(limite),
    ecommerce: { nome: 'Integração', canalVenda: pick(CANAIS) }, cliente: { nome: pick(CLIENTES) },
    itens: [{ produto: { descricao: p.nome }, quantidade: q }],
  });
  s.pedidos.length = Math.min(s.pedidos.length, 60);
  if (Math.random() < 0.15) { const r = pick(s.produtos); r.disponivel += 15; r.changedAt = Date.now(); }
}

export async function createMockClient() {
  const s = (await getState('mock')) || fresh();
  return {
    isConnected: () => true,
    async listOrders() {
      if (!s.pedidos.length) for (let i = 0; i < 3; i++) novaVenda(s);
      else if (Math.random() < 0.7) novaVenda(s);
      if (s.pedidos.length > 4 && Math.random() < 0.08) s.pedidos[2].situacao = 2;
      for (const p of s.pedidos.slice(3)) if (NEXT[p.situacao] && Math.random() < 0.12) p.situacao = NEXT[p.situacao];
      return s.pedidos.map(({ itens, ...o }) => o);
    },
    async getOrder(id) { return s.pedidos.find((p) => p.id === id); },
    async stockPage(offset) { return offset ? [] : s.produtos.map(toStock); },
    async stockChanged() {
      const from = s.lastStockCall - 1000;
      s.lastStockCall = Date.now();
      return { items: s.produtos.filter((p) => p.changedAt >= from).map(toStock), complete: true };
    },
    async getProduct(id) {
      const p = s.produtos.find((x) => x.id === Number(id));
      return { id: p.id, descricao: p.nome, estoque: { controlar: true, sobEncomenda: false, minimo: p.minimo } };
    },
    save: () => setState('mock', s),
  };
}
const toStock = (p) => ({ idProduto: p.id, sku: p.sku, nome: p.nome, saldo: p.disponivel, reservado: 0, disponivel: p.disponivel });
