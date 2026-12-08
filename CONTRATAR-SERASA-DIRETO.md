# Contratar o Serasa direto (Serasa Experian)

Guia prático para o dono do Agora Empréstimos contratar a consulta de
crédito direto na Serasa Experian e ativar a integração no site.

> A consulta Serasa **via Asaas** continua funcionando do mesmo jeito.
> O Serasa direto é um segundo caminho, no mesmo lugar (ficha do cliente
> e análise do pedido), com o botão "Consultar Serasa direto". A consulta
> nunca aprova nem recusa o pedido sozinha — só informa; quem decide é o
> administrador.

## O que você precisa ter em mãos

- **CNPJ** — o cadastro empresarial da Serasa é feito com CNPJ. O CNPJ
  de **MEI** serve (a própria Serasa diz que a Consulta CNPJ atende MEI).
  Se você ainda não tem CNPJ, abra um MEI antes de começar.
- Dados da empresa (razão social, endereço), e-mail e telefone.
- A finalidade da consulta: **análise de crédito para empréstimo**
  (empréstimos de R$ 10 a R$ 500, sob análise de crédito).
- Não use a consulta para outro fim (por exemplo, seleção de emprego):
  o contrato da Serasa veda esse uso.

## Caminho A — consulta pela web (mais rápido, sem API)

Serve para consultar um CPF de cada vez, na tela, sem integrar nada.

1. Abra https://empresas.serasaexperian.com.br/pme/consulta-cnpj-cpf
2. **Crie sua conta** — cadastro com o CNPJ da empresa.
3. **Escolha a consulta** — o tipo ideal é o que traz anotações
   negativas e dívidas (PEFIN/REFIN), score e dados cadastrais.
   A "Consulta Sob Medida" é a que permite montar o que vem no relatório.
4. **Compre créditos** — o produto é pré-pago: você compra um pacote
   de créditos e usa quando quiser. Os valores aparecem no site ao
   escolher o pacote (o site mostra a Consulta Sob Medida a partir de
   R$ 18,00 por consulta e pacotes de créditos a partir de R$ 164,99;
   os valores mudam conforme o tipo de consulta e o pacote).
5. **Consulte** — informe o CPF do cliente e veja o resultado na tela.

Dúvidas ou contratação por telefone/WhatsApp: **3003-2599** ou
**3003-3709** (segunda a sexta, das 08h às 18h).

## Caminho B — API (para integrar ao site — é este que o app já suporta)

É o caminho para o botão "Consultar Serasa direto" funcionar dentro do
Agora Empréstimos. Não existe cadastro automático na API: o acesso é
liberado pelo consultor de vendas da Serasa, após contrato comercial.

1. Abra o Portal do Desenvolvedor: https://developer.serasaexperian.com.br/
   Os passos do portal são: (1) escolha uma API, (2) solicite uma
   credencial, (3) obtenha um token de segurança, (4) faça a primeira
   requisição.
2. **Fale com o consultor de vendas da Serasa** (telefone 3003-2599 /
   3003-3709, ou pelo formulário do portal) e peça o acesso à **API de
   consulta de crédito de pessoa física** — relatórios com anotações
   negativas (PEFIN/REFIN, dívida vencida, protesto) e Serasa Score.
   Diga que é para análise de crédito de clientes de empréstimo.
   - Os relatórios de crédito (Crednet, Concentre, Relato, Credit
     Bureau) estão migrando do meio antigo ("String") para API — veja
     https://www.serasaexperian.com.br/lp/migracao-string/
   - Score e atributos via API:
     https://www.serasaexperian.com.br/solucoes/score-e-atributos-api/
3. **Assine o contrato comercial** e a proposta (o preço por consulta
   da API não é público: vem na proposta do consultor).
4. **Receba as credenciais**: o consultor envia o **Client ID** e o
   **Client Secret** e informa:
   - o ambiente (Homologação para testes, Produção para valer);
   - a **URL exata do endpoint de consulta** e o formato da resposta.
   Dúvidas técnicas sobre a API: e-mail **CSIDF@br.experian.com**
   (é o e-mail da documentação oficial do portal).
5. **Ative no site** (aba Asaas → cartão "Serasa direto (API)"):
   cole o Client ID, o Client Secret, escolha o ambiente e cole a URL
   do endpoint informada pelo consultor; confirme com a senha de
   administrador e salve.
6. **Teste o login** no mesmo cartão ("Testar credenciais") — isso só
   testa o login OAuth, não faz consulta e não cobra nada.
7. **Teste uma consulta** em Homologação primeiro, num CPF de teste,
   e só depois mude para Produção.

## Como o app usa a API (para você saber o que está acontecendo)

- Login OAuth no IAM da Serasa (documentação oficial do portal):
  `POST https://api.serasaexperian.com.br/security/iam/v1/client-identities/login`
  (Produção) ou `https://uat-api.serasaexperian.com.br/security/iam/v1/client-identities/login`
  (Homologação), com Basic Auth `clientId:clientSecret`. O token vale
  1 hora e o app reutiliza o token até quase expirar.
- A consulta é um `POST` na URL do endpoint configurada, com o token,
  enviando o CPF. O app lê o resumo da resposta nos formatos conhecidos
  (anotações negativas PEFIN/REFIN/dívida vencida/protesto e score) e já
  registra negativado, nº de dívidas, valor total e score. Se a resposta
  vier num formato diferente, a consulta fica como "aguardando leitura"
  e você registra o resultado manualmente — igual ao fluxo da via Asaas.

## O que ainda não foi confirmado (e onde descobrir)

- **Preço por consulta da API**: não é público; vem na proposta
  comercial do consultor.
- **URL exata do endpoint de consulta e o formato exato da resposta**:
  os layouts ficam no Developer Portal (acesso após o cadastro) e o
  consultor informa a URL do seu produto. O campo da URL é configurável
  no site justamente por isso — cole a URL que o consultor passar.
- **Validação com credenciais reais**: os testes do site usam um Serasa
  simulado (seção 19 de `test-e2e.js`). Depois de receber as
  credenciais, faça uma consulta em Homologação com a chave real antes
  de usar em Produção.
