// Respostas JSON com CORS (o app roda no GitHub Pages, em outro domínio).
export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, x-client-info, apikey',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};
export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS } });
export const preflight = () => new Response(null, { status: 204, headers: CORS });
/** Parte do caminho depois do nome da função: /functions/v1/api/x → /x */
export function subpath(req, fn) {
  const p = new URL(req.url).pathname;
  const i = p.indexOf(`/${fn}`);
  return i === -1 ? p : p.slice(i + fn.length + 1) || '/';
}
