// Ambiente local de teste: Supabase simulado + funções da Netlify + PWA, em modo demonstração.
// Uso: npm run dev  → http://localhost:8888  (no primeiro acesso você cria usuário e senha)
// Para desenvolver contra o Supabase real, use "netlify dev" (Netlify CLI).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeSupabase } from './fake-supabase.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

export async function startDev({ port = 8888, pollMs = 10_000, users, allowed, extraEnv = {} } = {}) {
  const fake = createFakeSupabase({ users: users || {}, allowed: allowed || [] });
  const sbUrl = await fake.listen();
  Object.assign(process.env, {
    SUPABASE_URL: sbUrl, SUPABASE_PUBLISHABLE_KEY: fake.publicKey, SUPABASE_SECRET_KEY: fake.secretKey,
    OLIST_MODE: 'mock', FUNCTIONS_BASE_URL: `http://localhost:${port}`, ...extraEnv,
  });
  const fn = async (name) => (await import(path.join(ROOT, 'supabase/functions/_shared', `handler-${name}.js`))).default;
  const [api, oauth, webhook] = await Promise.all(['api', 'callback', 'webhook'].map(fn));
  const { runCycle } = await import(path.join(ROOT, 'supabase/functions/_shared/monitor.js'));
  const poll = () => runCycle({ budgetMs: 20_000 }).then((r) => (console.log('[poll]', JSON.stringify(r)), r));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
    let response;
    if (url.pathname === '/config.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end("window.NOTIFICA_API = '/api';"); }
    if (url.pathname.startsWith('/api/')) response = await api(request);
    else if (url.pathname === '/olist-callback') response = await oauth(request);
    else if (url.pathname.startsWith('/webhook/')) response = await webhook(request);
    if (response) {
      res.writeHead(response.status, Object.fromEntries(response.headers));
      return res.end(Buffer.from(await response.arrayBuffer()));
    }
    let file = path.join(ROOT, 'docs', url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(path.join(ROOT, 'docs')) || !fs.existsSync(file)) file = path.join(ROOT, 'docs', 'index.html');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(port, r));
  const timer = pollMs ? setInterval(() => poll().catch(console.error), pollMs) : null;
  return { fake, base: `http://localhost:${port}`, poll, close: () => { clearInterval(timer); server.close(); fake.close(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const d = await startDev();
  console.log(`App em ${d.base}  ·  crie seu usuário no primeiro acesso  ·  vendas simuladas a cada 10 s`);
  d.poll();
}
