# Agora Empréstimos — versão Vercel (grátis) + Turso

Esta é a versão do Agora Empréstimos adaptada para rodar na **Vercel grátis
(plano Hobby, serverless)** com banco de dados **Turso (libSQL, grátis)**.
Não precisa de cartão de crédito em nenhum dos dois serviços.

É a mesma aplicação do pacote standalone (`agora-emprestimos-deploy/`):
mesmas regras (juros de 7% sobre o valor total em cada parcela, pedidos de
R$ 10 a R$ 500, parcelas de aprovação 5, 10, 13, 15, 20, 25 ou 30, aceite do
cliente quando o valor aprovado é diferente do pedido (maior ou menor) — o
cliente aceita o valor aprovado (e escolhe a quantidade de parcelas no
cartão de aceite) ou recusa a contraproposta, e a recusa cancela o pedido
sem criar empréstimo —, depósito só via chave Pix, documento de identificação
com foto (RG ou CNH) obrigatório no cadastro, atendimento automatizado,
cancelamento e exclusão de empréstimos, integração Asaas).
O que mudou foi só a forma de guardar os dados e de servir a aplicação —
nada de regra de negócio.

## O que mudou em relação à versão standalone

- **Banco de dados:** `node:sqlite` (síncrono) foi substituído por
  `@libsql/client` (assíncrono). Todo o acesso ao banco virou `async/await`.
  A URL do banco vem da variável `TURSO_DATABASE_URL`: sem ela, usa um
  arquivo libSQL local (`data/agora.db`, para testes no computador); com
  ela, usa o banco remoto do Turso (`libsql://...` + `TURSO_AUTH_TOKEN`).
- **Comprovantes de endereço:** em vez de arquivo em disco (o disco da
  Vercel some a cada execução), o conteúdo vai para o banco em base64
  (coluna `proof_data`) e é servido por endpoint que lê do banco. Limite de
  **3 MB** por comprovante (o corpo da requisição na Vercel grátis aceita
  no máximo 4,5 MB e o base64 aumenta o tamanho em ~33%).
- **Sessões:** já ficavam no banco (`auth_sessions`) na versão original —
  nada muda, e a sessão sobrevive entre invocações serverless e reinícios.
- **Sem escrita em disco em runtime, sem timers e sem escuta de porta no
  handler:** `server.js` exporta o mesmo handler de requisição usado pelo
  servidor local; `api/index.js` é a função serverless da Vercel que chama
  esse handler. `npm start` continua subindo o servidor local para testes.
- **Arquivos da Vercel:** `vercel.json` (rewrites: `/api/*` para a função,
  demais rotas para o `index.html` estático; `maxDuration: 60`),
  `.vercelignore` e esta documentação.

## Avisos importantes (leia antes de publicar)

- **O site dorme sem uso.** No plano grátis da Vercel, a função "acorda"
  na primeira visita depois de um tempo parada: a primeira abertura pode
  demorar alguns segundos. Depois que alguém entra, as próximas são rápidas.
- **Nada de dados no disco da Vercel.** Tudo que precisa sobreviver fica no
  banco do Turso (clientes, pedidos, empréstimos, pagamentos, caixa,
  sessões, comprovantes e a chave do Asaas). Não suba arquivos para a pasta
  `data/` esperando que eles fiquem lá.
- **A chave do Asaas NÃO vai nestes arquivos.** Ela é colada dentro do
  aplicativo, na aba Asaas, depois que o site estiver no ar (primeiro a
  chave de Testes, depois a de Produção). Nenhum segredo está neste pacote.
- **O banco começa vazio.** Nada do aplicativo do Muse nem da versão
  standalone migra para cá. No primeiro acesso, crie a conta de
  administrador na tela inicial.
- **Limites do plano grátis:** Vercel Hobby — 100 GB de banda/mês e
  funções serverless com no máximo 60 s por execução (este aplicativo
  responde em menos de 1 s por requisição). Turso grátis — 500 bancos,
  9 GB de armazenamento e 500 milhões de leituras/mês. Para o volume do
  Agora Empréstimos, os dois planos grátis sobram.

## Passo 1 — criar o banco no Turso (grátis, sem cartão)

1. Entre em https://turso.tech e crie a conta (pode entrar com o GitHub
   `agora-emprestimos`).
2. No painel do Turso, crie um banco de dados com o nome
   `agora-emprestimos` (região mais próxima: São Paulo, `gru`, se aparecer
   na lista).
3. Na página do banco, crie um **token de acesso** (Database Token) e copie
   os dois valores que o Turso mostra:
   - **URL do banco:** começa com `libsql://` (exemplo:
     `libsql://agora-emprestimos-...turso.io`)
   - **Token:** começa com `eyJ...`
4. Guarde os dois com cuidado: o token só é mostrado uma vez. Não cole
   esses valores em nenhum arquivo do projeto nem no GitHub — eles vão
   para as variáveis de ambiente da Vercel no passo 3.

## Passo 2 — publicar o código no GitHub

1. No repositório https://github.com/agora-emprestimos/agora-emprestimos,
   suba o conteúdo **desta pasta** (`agora-emprestimos-vercel/`), mantendo
   os mesmos nomes de arquivo (`server.js`, `public/`, `api/`,
   `vercel.json`, `package.json`, `.vercelignore`).
   - Pode ser na mesma branch `main`, substituindo os arquivos antigos
     (a versão do Render não é mais usada), ou num repositório novo.
   - Não suba a pasta `node_modules/` nem a pasta `data/` (o `.gitignore`
     do GitHub já ignora `node_modules`; a `data/` está no `.vercelignore`).
2. Confira que o `package.json` subiu com a dependência
   `@libsql/client`.

## Passo 3 — importar na Vercel (grátis, sem cartão)

1. Entre em https://vercel.com e crie a conta (pode entrar com o GitHub
   `agora-emprestimos`).
2. Clique em **Add New → Project** e escolha **Import** no repositório
   `agora-emprestimos/agora-emprestimos` (se subiu numa pasta, selecione a
   pasta `agora-emprestimos-vercel` como diretório raiz do projeto).
3. Antes de clicar em **Deploy**, abra **Environment Variables** e adicione:
   - `TURSO_DATABASE_URL` = a URL `libsql://...` copiada do Turso
   - `TURSO_AUTH_TOKEN` = o token copiado do Turso
   - (Opcional, só se for usar o Asaas sem colar a chave na tela:
     `ASAAS_API_KEY` e `ASAAS_ENV` = `sandbox` ou `production`.)
4. Clique em **Deploy** e aguarde o fim da publicação. A Vercel mostra o
   endereço do site, parecido com
   `agora-emprestimos.vercel.app` (o endereço exato aparece no painel).
5. Abra o endereço e confira que aparece a tela de entrada do
   **Agora Empréstimos**.

## Passo 4 — primeiros passos no site publicado

1. No primeiro acesso, crie a conta de **administrador** na tela inicial
   (nome, e-mail, CPF e senha). Guarde a senha — não há recuperação
   automática de senha do administrador.
2. Entre como administrador, vá na aba **Asaas** e cole a chave de API do
   Asaas — **primeiro a chave de Testes (Sandbox)**, faça um pedido de
   teste de ponta a ponta (pedido → aprovação → Pix) e só depois troque
   pela chave de Produção, se for operar de verdade.
3. Cadastre os clientes e defina o limite de cada um na análise, como
   sempre.

## Testar no computador (antes de publicar)

```bash
cd agora-emprestimos-vercel
npm install
npm start
```

O servidor sobe em http://localhost:3000 usando um banco local
(`data/agora.db`, criado automaticamente). Para testar com um banco limpo,
apague a pasta `data/` antes de subir.

Para rodar a bateria de testes automatizados (administrador, cliente,
comprovante, pedido de R$ 100 em 5x, aprovação por R$ 150 com aceite,
pagamentos, caixa, atendimento, cancelamento e exclusão, persistência após
reiniciar, atendimento ampliado):

```bash
node test-e2e.js
```

## Atendimento ampliado (chat do cliente)

Além das respostas automáticas, o chat tem três fluxos com ações:

- **Cancelar empréstimo** — o cliente escolhe um empréstimo ativo e
  confirma. O cancelamento para as cobranças futuras, inclusive as
  cobranças Pix pendentes no Asaas (`DELETE /v3/payments/{id}`), marca as
  cobranças geradas pelo app como canceladas e avisa o administrador na
  conversa. Falhas no Asaas não impedem o cancelamento local, mas ficam
  registradas na auditoria e na resposta.
- **Devolução de valores / estorno** — o cliente escolhe uma parcela paga
  e informa o motivo. O pedido fica pendente para o administrador
  analisar; nada é estornado sozinho. Ao aprovar, o sistema executa o
  estorno no Asaas (`POST /v3/payments/{id}/refund`, com o valor e o
  motivo), lança a saída no caixa e marca a parcela como estornada. Sem
  chave do Asaas ou sem cobrança no Asaas para a parcela, o pedido fica
  como erro visível para o administrador. O cliente acompanha o estado
  (pendente, estornado, recusado ou erro) no chat e na aba Acompanhar.
- **Fazer um pedido** — o cliente informa valor (R$ 10 a R$ 500) e
  parcelas (5, 10, 13, 15, 20, 25 ou 30), vê a prévia com a regra de 7%
  e envia. O pedido reutiliza os dados, o comprovante e a chave Pix já
  salvos no cadastro, aparece na lista de Pedidos marcado como "Pelo
  chat" e o administrador é avisado: selo com a quantidade de pedidos
  novos não vistos na aba Pedidos (e na aba Hoje), selo de devoluções
  pendentes na aba Atendimento, e o pedido é marcado como visto quando
  ele abre o detalhe.

Para testar o caminho de sucesso do estorno sem o Asaas de verdade, dá
para apontar o servidor para um Asaas simulado com a variável de
ambiente `ASAAS_BASE_URL` (só para testes locais; em produção ela não é
definida e valem as URLs oficiais do Asaas).

## Consulta de crédito (Serasa via Asaas)

O administrador pode consultar se o cliente tem dívidas atrasadas e está
negativado, na ficha do cliente (aba Asaas → "Ver cadastro completo") ou
na análise do pedido. A consulta usa o **Asaas — Consulta Serasa**
(`POST /v3/creditBureauReport`): o app chama o Asaas com a mesma chave
de API já configurada na aba Asaas (não precisa de outra credencial) e
guarda o relatório (id, data e link do PDF). A resposta da API é um
**relatório em PDF** — a lista de dívidas e o score ficam dentro do PDF,
não no JSON — então o aplicativo mostra o botão para baixar o PDF e o
administrador registra o resultado depois de ler o relatório
(negativado ou sem dívidas, nº de dívidas e valor total). A consulta
nunca aprova nem recusa o pedido sozinha: só informa o administrador,
que decide. O selo fica na ficha do cliente e na análise do pedido
("Negativado" / "Sem dívidas encontradas" / "Consultado — aguardando
leitura" / "Não consultado").

Cada consulta custa **R$ 16,99** (preço padrão do Asaas por consulta
Serasa; a proposta comercial da conta pode ter outro valor) e a conta
do Asaas precisa estar habilitada para **"Consultas Serasa" via API** —
a liberação é feita pelo gerente de contas Asaas. O PDF do relatório só
fica disponível para download no dia da consulta. A consulta com sucesso
contra o Asaas de verdade ainda não foi validada — os testes usam um
Asaas simulado (veja a seção 18 de `test-e2e.js`); valide uma vez no
Sandbox com a chave real antes de usar em produção.

## Consulta de crédito (Serasa direto)

Além da via Asaas, o administrador pode consultar o CPF direto na
**Serasa Experian**, na mesma seção (ficha do cliente ou análise do
pedido), com o botão **"Consultar Serasa direto"**. A consulta via
Asaas continua funcionando do mesmo jeito.

- **Contratação:** não existe cadastro automático na API. O acesso é
  comercial: o consultor de vendas da Serasa cria a conta e envia o
  **Client ID** e o **Client Secret** após o contrato (veja o guia
  `CONTRATAR-SERASA-DIRETO.md`, com os passos, os links oficiais e o
  que ter em mãos). O preço por consulta da API não é público: vem na
  proposta comercial do consultor.
- **Credenciais no app:** aba Asaas → cartão "Serasa direto (API)".
  Salva Client ID, Client Secret, ambiente (Homologação/Produção) e a
  **URL do endpoint de consulta** informada pelo consultor (configurável,
  porque a URL exata do endpoint de crédito PF não é pública — os layouts
  ficam no Developer Portal, com acesso após o cadastro). O segredo nunca
  volta para o navegador (só a máscara do Client ID). O botão "Testar
  credenciais" testa só o login OAuth, sem consultar e sem cobrar.
- **Como funciona:** login OAuth no IAM da Serasa
  (`POST /security/iam/v1/client-identities/login`, Basic Auth
  `clientId:clientSecret`, host `api.serasaexperian.com.br` em Produção
  e `uat-api.serasaexperian.com.br` em Homologação; token válido por
  1 hora, reutilizado até quase expirar), depois `POST` na URL do
  endpoint configurada com o CPF. O app lê o resumo nos formatos
  conhecidos (anotações negativas PEFIN/REFIN/dívida vencida/protesto e
  score) e já registra negativado, nº de dívidas, valor total e score;
  se a resposta vier noutro formato, a consulta fica como "Consultado —
  aguardando leitura" e o administrador registra o resultado manualmente.
  A consulta direta também nunca aprova nem recusa o pedido sozinha.
- **Endpoints:** `POST /api/admin/credit-check/serasa-direct` (consulta),
  `GET/POST /api/admin/serasa-direct-settings` (configuração),
  `POST /api/admin/serasa-direct-settings/test` (só o login). Todos só
  com token de administrador; salvar as credenciais exige a senha do
  administrador. As consultas ficam na mesma tabela `credit_checks`, com
  `provider='serasa-direct'`.
- **Testes:** seção 19 de `test-e2e.js`, contra um Serasa simulado
  (login OAuth + endpoint de consulta no formato "Serasa Recomenda",
  com e sem dívidas, formato desconhecido, credencial errada e Serasa
  fora do ar). A consulta com credenciais reais ainda não foi validada —
  faça uma consulta em Homologação com a chave real antes de Produção.

O teste usa um banco temporário em `/tmp/ae-test-vercel/` e não toca no
seu banco local.

## Arquivos desta pasta

- `server.js` — servidor e API (mesmo handler no local e na Vercel)
- `api/index.js` — função serverless da Vercel (chama o handler)
- `public/` — frontend (tela de login, áreas do cliente e do administrador)
- `vercel.json` — rotas da Vercel
- `.vercelignore` — o que não vai para a Vercel
- `package.json` / `package-lock.json` — dependências (`@libsql/client`)
- `test-e2e.js` — testes ponta a ponta (banco local, sem Turso)
- `test-api-index.js` — teste da função serverless em processo local
- `README.md` — este guia
