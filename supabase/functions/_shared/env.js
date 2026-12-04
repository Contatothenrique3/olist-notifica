// Configuração: variáveis do Supabase Edge Functions (Deno) ou do Node (testes locais).
const get = (k) => (globalThis.Deno ? globalThis.Deno.env.get(k) : globalThis.process?.env?.[k]) || '';
function keyFrom(jsonName, ...legacy) {
  // projetos novos expõem as chaves em JSON: {"default": "sb_secret_..."}
  try {
    const j = JSON.parse(get(jsonName) || '{}');
    const v = j.default || Object.values(j)[0];
    if (v) return v;
  } catch { /* formato antigo */ }
  for (const k of legacy) if (get(k)) return get(k);
  return '';
}

export const env = {
  supabaseUrl: get('SUPABASE_URL').replace(/\/$/, ''),
  supabasePublicKey: keyFrom('SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_ANON_KEY'),
  supabaseSecretKey: keyFrom('SUPABASE_SECRET_KEYS', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY'),
  mode: (get('OLIST_MODE') || 'live').toLowerCase(),
  olist: {
    clientId: get('OLIST_CLIENT_ID'),
    clientSecret: get('OLIST_CLIENT_SECRET'),
    apiBase: (get('OLIST_API_BASE') || 'https://api.tiny.com.br/public-api/v3').replace(/\/$/, ''),
    authUrl: get('OLIST_AUTH_URL') || 'https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect/auth',
    tokenUrl: get('OLIST_TOKEN_URL') || 'https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect/token',
    minGapMs: Number(get('OLIST_MIN_REQUEST_GAP_MS') || 600),
  },
  vapidSubject: get('VAPID_SUBJECT') || 'mailto:admin@example.com',
  vapidPublicKey: get('VAPID_PUBLIC_KEY'),
  vapidPrivateKey: get('VAPID_PRIVATE_KEY'),
  timezone: 'America/Sao_Paulo',
  functionsBase: get('FUNCTIONS_BASE_URL'), // só para testes locais
};

/** Endereço público das funções (callback OAuth, webhook). */
export const functionsUrl = (name) => `${env.functionsBase || `${env.supabaseUrl}/functions/v1/notifica`}/${name}`;

export function missingConfig() {
  const miss = [];
  if (!env.supabaseUrl) miss.push('SUPABASE_URL');
  if (!env.supabasePublicKey) miss.push('chave publishable');
  if (!env.supabaseSecretKey) miss.push('chave secreta');
  return miss;
}
