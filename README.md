# Olist Notifica

O app (PWA) mostra no celular as vendas do **Mercado Livre, Shopee e TikTok Shop**, os **pedidos pendentes** e os **alertas de estoque** da sua conta **Olist ERP** (antigo Tiny), com notificações push.

- 💰 Notifica cada venda nova, com canal, valor, itens e cliente.
- 📋 Destaca os pedidos pendentes (atrasados, para despachar hoje, outros) e lembra deles: avisa quando faltam 3 h para o prazo de despacho e manda um resumo periódico.
- 📦 Avisa quando o estoque fica baixo (pelo mínimo cadastrado no produto ou por um limite seu) e quando zera.
- ⚠️ Avisa quando um pedido é cancelado.
- 🔔 Funciona no Android e no iPhone (iOS 16.4+, com o app na Tela de Início). Toca som com o app aberto e respeita o horário de silêncio.

## Arquitetura

```
GitHub Pages (docs/)  ──login/dados (RLS)──▶  Supabase (Postgres + Auth)
        │                                          ▲
        └──── /api ────▶  Edge Function "notifica" ┘──▶ Olist ERP API v3
                              ▲            └──Web Push──▶ 📱
                     pg_cron a cada 2 min
```

| Peça | Onde |
|---|---|
| App (HTML/CSS/JS puro, sem build) | `docs/` → GitHub Pages |
| API, OAuth da Olist, webhook, verificação | `supabase/functions/notifica` (uma Edge Function) |
| Banco, regras de acesso, agendador | `supabase/schema.sql` + `pg_cron` |

O projeto não tem dependências. O Web Push (VAPID + aes128gcm) foi implementado com Web Crypto e testado contra o vetor oficial da RFC 8291.

## Configuração

1. **Banco:** rode `supabase/schema.sql` no SQL Editor do Supabase.
2. **Função:** publique `supabase/functions/notifica` com `verify_jwt` desligado, porque a função faz a própria autenticação. Com a CLI: `supabase functions deploy notifica --no-verify-jwt`.
3. **Agendador:** crie o `pg_cron`, que chama `.../functions/v1/notifica/poll` a cada 2 min com o cabeçalho `x-cron-secret`. O segredo fica guardado em `private_state`.
4. **Segredos da função** (Supabase → Edge Functions → Secrets): `OLIST_CLIENT_ID` e `OLIST_CLIENT_SECRET`.
5. **Configuração do app** (tabela `private_state`, chave `config`): `{"mode": "live", "public_url": "https://SEU-USUARIO.github.io/olist-notifica"}`. Use `"mode": "mock"` para testar com dados simulados.
6. **App na Olist:** crie o aplicativo da API v3 com a URL de redirecionamento `https://SEU-PROJETO.supabase.co/functions/v1/notifica/olist-callback`.
7. **GitHub Pages:** em Settings → Pages, escolha a branch `main` e a pasta `/docs`. O endereço da API fica em `docs/config.js`.

No primeiro acesso, o app pede para você criar seu usuário e sua senha. Outras pessoas são adicionadas em **Ajustes → Usuários**.

## Desenvolvimento

```bash
npm test     # RFC 8291 + fluxo completo (funções reais + Supabase simulado + push descriptografado)
npm run dev  # http://localhost:8888 com dados simulados
```
