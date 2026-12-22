// O detalhe do pedido da Olist traz "valorTotalPedido", a lista traz "valor": os dois têm que dar o mesmo valor.
import assert from 'node:assert/strict';
import { orderValue } from '../supabase/functions/_shared/monitor.js';
assert.equal(orderValue({ valor: '62.90' }), 62.9);
assert.equal(orderValue({ valorTotalPedido: 142.9, valorTotalProdutos: 120 }), 142.9);
assert.equal(orderValue({ valor: 10, valorTotalPedido: 99 }), 10);
assert.equal(orderValue({}), 0);
assert.equal(orderValue({ valorTotalPedido: 'x' }), 0);
console.log('✓ valor do pedido, na lista e no detalhe');
