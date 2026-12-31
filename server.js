// Agora Empréstimos — servidor Node (Render, `node server.js`) + Turso
// (libSQL). Serve o frontend em public/ e uma API JSON na mesma porta
// (PORT/HOST do ambiente; o Render injeta PORT). O banco é libSQL: local
// (arquivo data/agora.db) quando TURSO_DATABASE_URL não está definida, ou
// remoto no Turso quando ela aponta para uma URL libsql://.
// O disco da hospedagem é efêmero: comprovantes vão para o banco
// (base64) e nenhum arquivo é gravado em runtime. api/index.js é o
// adaptador serverless legado da Vercel e não é usado no Render.
// Nenhuma credencial, CPF, e-mail ou
// chave é embutida no código: a chave do Asaas vem só da tela de
// configurações do administrador (ou da variável ASAAS_API_KEY, opcional).
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { createClient } = require('@libsql/client');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
// URL do banco: TURSO_DATABASE_URL (libsql://... no Turso) ou, sem ela,
// um arquivo libSQL local em data/agora.db (desenvolvimento/testes).
const DB_URL = process.env.TURSO_DATABASE_URL || `file:${path.join(DATA_DIR, 'agora.db')}`;
if (DB_URL.startsWith('file:')) fs.mkdirSync(DATA_DIR, { recursive: true });

const client = createClient({
  url: DB_URL,
  authToken: process.env.TURSO_AUTH_TOKEN || undefined,
});

// Adaptador com a mesma forma de uso do node:sqlite (prepare/get/all/run/
// exec), mas assíncrono: todo uso precisa de await. As linhas voltam como
// objetos ({ coluna: valor }) e run() devolve { lastInsertRowid, changes }.
// O lastInsertRowid do libsql é bigint e aqui vira Number.
function makeStatement(executor) {
  return (sql) => ({
    async get(...args) {
      const r = await executor({ sql, args });
      return r.rows.length ? r.rows[0] : undefined;
    },
    async all(...args) {
      const r = await executor({ sql, args });
      return r.rows;
    },
    async run(...args) {
      const r = await executor({ sql, args });
      return {
        lastInsertRowid: r.lastInsertRowid === undefined || r.lastInsertRowid === null
          ? undefined : Number(r.lastInsertRowid),
        changes: r.rowsAffected,
      };
    },
  });
}
const db = {
  prepare: makeStatement((q) => client.execute(q)),
  async exec(sql) { await client.executeMultiple(sql); },
  // Transação de escrita (usada na exclusão de empréstimo). O cliente
  // remoto não mantém BEGIN/COMMIT entre requisições HTTP, por isso a
  // transação interativa precisa envolver todas as escritas.
  async transaction(fn) {
    const tx = await client.transaction('write');
    const txDb = {
      prepare: makeStatement((q) => tx.execute(q)),
      async exec(sql) { await tx.executeMultiple(sql); },
    };
    try {
      const out = await fn(txDb);
      await tx.commit();
      return out;
    } catch (e) {
      try { await tx.rollback(); } catch {}
      throw e;
    }
  },
};

// ------------------------------------------------------------- banco de dados
// Esquema e migrações. Roda uma vez por processo (local) ou na
// primeira requisição (serverless); executeMultiple é idempotente
// (CREATE TABLE IF NOT EXISTS / ALTER com try/catch).
async function initDb() {
  await db.exec(`
  CREATE TABLE IF NOT EXISTS admin_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    cpf TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS client_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    cpf TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS client_profiles (
    client_account_id INTEGER PRIMARY KEY,
    address_cep TEXT,
    address_street TEXT,
    address_number TEXT,
    address_complement TEXT,
    address_neighborhood TEXT,
    address_city TEXT,
    address_state TEXT,
    bank_name TEXT,
    bank_agency TEXT,
    bank_account TEXT,
    bank_account_type TEXT,
    pix_key TEXT,
    proof_path TEXT,
    proof_data TEXT,
    proof_filename TEXT,
    proof_mimetype TEXT,
    updated_at TEXT,
    FOREIGN KEY (client_account_id) REFERENCES client_accounts(id)
  );
  CREATE TABLE IF NOT EXISTS clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    cpf TEXT NOT NULL UNIQUE,
    email TEXT,
    phone TEXT,
    notes TEXT,
    limit_amount REAL,
    approved_status TEXT DEFAULT 'pending',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS loan_applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_account_id INTEGER,
    full_name TEXT NOT NULL,
    cpf TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    address_cep TEXT NOT NULL,
    address_street TEXT NOT NULL,
    address_number TEXT NOT NULL,
    address_complement TEXT,
    address_neighborhood TEXT NOT NULL,
    address_city TEXT NOT NULL,
    address_state TEXT NOT NULL,
    proof_path TEXT,
    proof_data TEXT,
    proof_filename TEXT,
    proof_mimetype TEXT,
    bank_name TEXT NOT NULL,
    bank_agency TEXT NOT NULL,
    bank_account TEXT NOT NULL,
    bank_account_type TEXT NOT NULL,
    pix_key TEXT,
    amount REAL NOT NULL,
    installments INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    loan_id INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS loans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER,
    client_account_id INTEGER,
    client_name TEXT NOT NULL,
    client_cpf TEXT NOT NULL,
    amount REAL NOT NULL,
    installments INTEGER NOT NULL,
    installment_amount REAL NOT NULL,
    total_to_pay REAL NOT NULL,
    model TEXT NOT NULL DEFAULT 'client',
    daily_amount REAL,
    start_date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loan_id INTEGER NOT NULL,
    installment INTEGER NOT NULL,
    amount REAL NOT NULL,
    method TEXT NOT NULL,
    paid_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS installment_charges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loan_id INTEGER NOT NULL,
    installment INTEGER NOT NULL,
    amount REAL NOT NULL,
    due_date TEXT NOT NULL,
    method TEXT NOT NULL,
    code TEXT,
    barcode TEXT,
    provider TEXT NOT NULL DEFAULT 'local',
    provider_payment_id TEXT,
    provider_status TEXT,
    installments_json TEXT,
    pix_qr_image TEXT,
    pix_expires_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (loan_id, installment, method)
  );
  CREATE TABLE IF NOT EXISTS loan_transfers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loan_id INTEGER NOT NULL,
    application_id INTEGER,
    amount REAL NOT NULL,
    destination TEXT NOT NULL,
    method TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'local',
    provider_transfer_id TEXT,
    provider_status TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error_message TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS cash_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    amount REAL NOT NULL,
    method TEXT NOT NULL,
    description TEXT,
    date TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS asaas_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    account_cpf TEXT NOT NULL,
    environment TEXT NOT NULL,
    api_key TEXT NOT NULL,
    account_name TEXT,
    last_checked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS serasa_direct_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    client_id TEXT NOT NULL,
    client_secret TEXT NOT NULL,
    environment TEXT NOT NULL,
    endpoint_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    receive_pix_key TEXT,
    receive_pix_name TEXT,
    receive_pix_city TEXT,
    brevo_api_key TEXT,
    email_sender TEXT,
    email_admin TEXT,
    email_provider TEXT,
    yahoo_app_password TEXT,
    gmail_app_password TEXT,
    business_whatsapp TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS asaas_customer_syncs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cpf TEXT NOT NULL UNIQUE,
    asaas_customer_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error_message TEXT,
    synced_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    account_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  `);
  try { await db.exec('ALTER TABLE loan_contracts ADD COLUMN signed_face_data TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_contracts ADD COLUMN signed_face_at TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_contracts ADD COLUMN audit_status TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_contracts ADD COLUMN audited_at TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN approved_amount REAL'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN proposed_amount REAL'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN acceptance_choice TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN acceptance_responded_at TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN approved_installments INTEGER'); } catch {}
  // Notificações por e-mail (Brevo): chave de API, remetente e e-mail do
  // administrador que recebe os avisos. Bancos antigos ganham as colunas
  // aqui; sem chave configurada, nenhum e-mail é enviado.
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN brevo_api_key TEXT'); } catch {}
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN email_sender TEXT'); } catch {}
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN email_admin TEXT'); } catch {}
  // Envio direto pelo Yahoo (SMTP): provedor escolhido ('yahoo' ou
  // 'brevo') e senha de aplicativo do Yahoo (nunca exibida de volta).
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN email_provider TEXT'); } catch {}
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN yahoo_app_password TEXT'); } catch {}
  // WhatsApp do negócio (botões wa.me gratuitos): número público que o
  // cliente chama pelo site. Sem número salvo, o botão não aparece.
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN business_whatsapp TEXT'); } catch {}
  // Notificações diretas no navegador/aplicativo (Web Push): o par de
  // chaves VAPID do site é gerado na primeira utilização e guardado aqui
  // (a privada nunca sai do servidor). As assinaturas de cada aparelho
  // (administrador ou cliente) ficam em push_subscriptions.
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN vapid_public_key TEXT'); } catch {}
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN vapid_private_key TEXT'); } catch {}
  // Cobrança automática por e-mail com Pix: interruptor do administrador
  // (desligado por padrão), último disparo do timer interno e relatório
  // do último disparo (JSON) para o painel mostrar sucesso/erros.
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN auto_charge_email_enabled INTEGER DEFAULT 0'); } catch {}
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN auto_charge_email_last_run_at TEXT'); } catch {}
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN auto_charge_email_last_report TEXT'); } catch {}
  // Mailjet (plano grátis): API Key + Secret Key coladas pelo
  // administrador em Minha conta; nunca exibidas de volta.
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN mailjet_api_key TEXT'); } catch {}
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN mailjet_secret_key TEXT'); } catch {}
  // Gmail (SMTP direto): senha de aplicativo do Google (com verificação
  // em duas etapas), colada pelo administrador; nunca exibida de volta.
  try { await db.exec('ALTER TABLE app_settings ADD COLUMN gmail_app_password TEXT'); } catch {}
  await db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    role TEXT NOT NULL,
    account_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `);
  // Provedor da consulta de crédito: 'asaas-serasa' (consulta Serasa via
  // Asaas, que já existia) ou 'serasa-direct' (Serasa Experian direto).
  try { await db.exec("ALTER TABLE credit_checks ADD COLUMN provider TEXT DEFAULT 'asaas-serasa'"); } catch {}
  await db.exec(`
  CREATE TABLE IF NOT EXISTS support_answers (
    key TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    keywords TEXT NOT NULL,
    answer TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS support_chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_account_id INTEGER NOT NULL UNIQUE,
    messages TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    admin_id INTEGER,
    target_loan_id INTEGER,
    amount REAL,
    details TEXT,
    created_at TEXT NOT NULL
  );
  `);
  try { await db.exec('ALTER TABLE cash_entries ADD COLUMN loan_id INTEGER'); } catch {}
  // Comprovante de endereço em base64 (o disco da Vercel é efêmero).
  try { await db.exec('ALTER TABLE client_profiles ADD COLUMN proof_data TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN proof_data TEXT'); } catch {}
  // Documento de identificação com foto (RG ou CNH), em base64, nos mesmos
  // moldes do comprovante: guardado no perfil e copiado para o pedido.
  try { await db.exec('ALTER TABLE client_profiles ADD COLUMN id_document_data TEXT'); } catch {}
  try { await db.exec('ALTER TABLE client_profiles ADD COLUMN id_document_filename TEXT'); } catch {}
  try { await db.exec('ALTER TABLE client_profiles ADD COLUMN id_document_mimetype TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN id_document_data TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN id_document_filename TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN id_document_mimetype TEXT'); } catch {}
  // Selfie com o documento (terceiro documento, prova de identidade): em
  // base64, nos mesmos moldes do comprovante e do documento de
  // identificação. Perfis antigos ficam sem a selfie (NULL) até o cliente
  // enviar na próxima solicitação ou em "Meus dados".
  try { await db.exec('ALTER TABLE client_profiles ADD COLUMN selfie_data TEXT'); } catch {}
  try { await db.exec('ALTER TABLE client_profiles ADD COLUMN selfie_filename TEXT'); } catch {}
  try { await db.exec('ALTER TABLE client_profiles ADD COLUMN selfie_mimetype TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN selfie_data TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN selfie_filename TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN selfie_mimetype TEXT'); } catch {}
  // Aviso de aprovação por e-mail: marca quando o e-mail de aprovação já
  // foi enviado para este pedido, para a notificação retroativa aos
  // aprovados não duplicar. Pedidos antigos ficam NULL (ainda não
  // avisados por esta função) até o administrador enviar.
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN approval_email_sent_at TEXT'); } catch {}
  // Motivo da recusa informado pelo administrador ao recusar o pedido:
  // enviado ao cliente por e-mail e no chat de Atendimento e exibido no
  // cartão do pedido recusado. Pedidos recusados antes desta função
  // ficam NULL (sem motivo registrado).
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN rejection_reason TEXT'); } catch {}
  // Cobrança por boleto no Asaas: linha digitável e links retornados
  // pela API, guardados para reaproveitar a mesma cobrança pendente.
  try { await db.exec('ALTER TABLE installment_charges ADD COLUMN identification_field TEXT'); } catch {}
  try { await db.exec('ALTER TABLE installment_charges ADD COLUMN bank_slip_url TEXT'); } catch {}
  try { await db.exec('ALTER TABLE installment_charges ADD COLUMN invoice_url TEXT'); } catch {}
  // Agrupamento de parcelas na cobrança: o Asaas tem valor mínimo por
  // cobrança (boleto e Pix: R$ 10,00), então parcelas pequenas são
  // agrupadas numa cobrança só. installments_json guarda as parcelas
  // cobertas (ex.: '[1,2,3,4]'); cobranças antigas ficam NULL e valem
  // só para a parcela da coluna installment.
  try { await db.exec('ALTER TABLE installment_charges ADD COLUMN installments_json TEXT'); } catch {}
  // Imagem do QR Code Pix retornada pelo Asaas (encodedImage), guardada
  // para a tela de pagamento mostrar o QR também ao reaproveitar a
  // cobrança pendente. Cobranças antigas ficam NULL e a tela gera o QR
  // a partir do código copia-e-cola.
  try { await db.exec('ALTER TABLE installment_charges ADD COLUMN pix_qr_image TEXT'); } catch {}
  // Expiração do QR Pix dinâmico do Asaas (expirationDate): cobrança
  // vencida/expirada não pode ser reaproveitada, porque o app do banco
  // recusa o código. Cobranças antigas ficam NULL e são conferidas
  // pelo vencimento/status e, quando possível, direto no Asaas.
  try { await db.exec('ALTER TABLE installment_charges ADD COLUMN pix_expires_at TEXT'); } catch {}
  // Juros de atraso (5,90% ao dia, desde 27/12/2026): quanto do valor
  // da cobrança/baixa foi juros de atraso. Pagamentos antigos ficam
  // NULL/0 — passado já pago não é recalculado.
  try { await db.exec('ALTER TABLE installment_charges ADD COLUMN late_interest_amount REAL DEFAULT 0'); } catch {}
  try { await db.exec('ALTER TABLE payments ADD COLUMN late_interest_amount REAL DEFAULT 0'); } catch {}
  // Data de nascimento do cliente (cadastro). Perfis antigos ficam sem a
  // data (NULL) até o cliente completar em "Meus dados" ou no próximo pedido.
  try { await db.exec('ALTER TABLE client_profiles ADD COLUMN birth_date TEXT'); } catch {}
  // Devolução de valores / estorno: pedidos feitos pelo cliente no chat,
  // sempre pendentes de aprovação do administrador (nunca automático).
  // status: 'pending' (aguardando análise), 'refunded' (estornado no
  // Asaas), 'failed' (erro ao estornar — visível para o administrador),
  // 'rejected' (recusado pelo administrador).
  await db.exec(`
  CREATE TABLE IF NOT EXISTS refund_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loan_id INTEGER NOT NULL,
    installment INTEGER NOT NULL,
    amount REAL NOT NULL,
    reason TEXT,
    client_account_id INTEGER NOT NULL,
    client_name TEXT NOT NULL,
    client_cpf TEXT NOT NULL,
    asaas_payment_id TEXT,
    asaas_refund_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error_message TEXT,
    requested_at TEXT NOT NULL,
    reviewed_at TEXT,
    reviewed_by_admin_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `);
  // Origem do pedido ('form' = formulário normal, 'chat' = feito no chat
  // de atendimento) e se o administrador já abriu o pedido.
  try { await db.exec("ALTER TABLE loan_applications ADD COLUMN source TEXT DEFAULT 'form'"); } catch {}
  try { await db.exec('ALTER TABLE loan_applications ADD COLUMN seen_by_admin INTEGER DEFAULT 0'); } catch {}
  // Consulta de crédito (Serasa via Asaas): cada consulta ao Serasa é um
  // relatório em PDF do Asaas (POST /v3/creditBureauReport). O JSON da API
  // só traz id, data, CPF e o link de download — a lista de dívidas e o
  // score ficam DENTRO do PDF. Por isso a tabela guarda a consulta (data,
  // relatório, link) e o resultado registrado pelo administrador depois de
  // ler o PDF: negativado (NULL = ainda não registrado, 0 = sem dívidas,
  // 1 = negativado), nº de dívidas e valor total. status: 'consultado' |
  // 'erro' (a tentativa que falhou também fica registrada, com o motivo).
  await db.exec(`
  CREATE TABLE IF NOT EXISTS credit_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cpf TEXT NOT NULL,
    asaas_customer_id TEXT,
    report_id TEXT,
    status TEXT NOT NULL DEFAULT 'consultado',
    negativado INTEGER,
    debts_count INTEGER,
    total_amount REAL,
    score INTEGER,
    details TEXT,
    error_message TEXT,
    checked_at TEXT NOT NULL,
    checked_by_admin_id INTEGER,
    result_recorded_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `);
  // Contrato de empréstimo gerado automaticamente na aprovação e assinado
  // digitalmente pelo cliente por um link com token imprevisível enviado
  // por e-mail. Guarda o texto completo (snapshot), o hash SHA-256 do
  // texto e os dados da assinatura (nome, CPF, data/hora, IP e navegador).
  await db.exec(`
  CREATE TABLE IF NOT EXISTS loan_contracts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loan_id INTEGER NOT NULL UNIQUE,
    application_id INTEGER,
    client_cpf TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    contract_text TEXT NOT NULL,
    contract_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    signed_name TEXT,
    signed_cpf TEXT,
    signed_at TEXT,
    signed_ip TEXT,
    signed_user_agent TEXT,
    email_sent_at TEXT,
    created_at TEXT NOT NULL
  );
  `);
  // Central de e-mails do administrador (aba E-mails): registro de cada
  // envio manual por modelo — data, modelo, destinatário e resultado.
  // Também serve para respeitar o limite diário do Brevo grátis
  // (300 e-mails/dia): a contagem do dia sai daqui (status 'sent').
  await db.exec(`
  CREATE TABLE IF NOT EXISTS email_send_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL,
    template_id TEXT NOT NULL,
    template_title TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_group TEXT,
    recipient_name TEXT,
    recipient_email TEXT,
    recipient_cpf TEXT,
    subject TEXT NOT NULL,
    status TEXT NOT NULL,
    error_message TEXT,
    sent_date TEXT NOT NULL,
    admin_id INTEGER,
    created_at TEXT NOT NULL
  );
  `);
  // Modelos próprios do administrador na central de e-mails (mensagem
  // personalizada salva para reutilizar, com selo "Meu modelo").
  await db.exec(`
  CREATE TABLE IF NOT EXISTS email_custom_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    admin_id INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `);
  // Limite de Crédito Pix Parcelado: limite pré-aprovado próprio (separado
  // do limite de empréstimo em clients.limit_amount). O cliente cola/lê um
  // QR Code Pix de compra e, dentro do limite, o site paga o QR pelo Asaas
  // e parcela para o cliente. Cada uso fica em pix_parcelado_uses; o
  // empréstimo/parcelas são um loan com model 'pix_parcelado'. O índice
  // parcial único no hash do payload impede pagar o mesmo código duas
  // vezes (uso recusado pelo administrador fica 'rejected' e libera o código;
  // novo, pois o QR continua sem pagamento).
  try { await db.exec('ALTER TABLE clients ADD COLUMN pix_parcelado_limit REAL'); } catch {}
  await db.exec(`
  CREATE TABLE IF NOT EXISTS pix_parcelado_uses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_account_id INTEGER NOT NULL,
    client_cpf TEXT NOT NULL,
    loan_id INTEGER,
    payload_hash TEXT NOT NULL,
    payload TEXT NOT NULL,
    txid TEXT,
    receiver_name TEXT,
    receiver_city TEXT,
    pix_key TEXT,
    pix_url TEXT,
    amount REAL NOT NULL,
    installments INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'processing',
    asaas_payment_id TEXT,
    provider_status TEXT,
    error_message TEXT,
    rejection_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `);
  try { await db.exec('ALTER TABLE pix_parcelado_uses ADD COLUMN rejection_reason TEXT'); } catch {}
  // Recria o índice a cada início para incluir status novos em bancos
  // antigos: aguardando aprovação também reserva o código (não duplica).
  await db.exec('DROP INDEX IF EXISTS pix_parcelado_payload_once');
  await db.exec(`CREATE UNIQUE INDEX pix_parcelado_payload_once
    ON pix_parcelado_uses (payload_hash)
    WHERE status IN ('awaiting_approval', 'processing', 'paid', 'pending_authorization')`);
  // Pagamentos enviados ao cliente com comprovante Pix (pedido de Diego
  // em 26/12/2026): URL do comprovante automático do Asaas
  // (transactionReceiptUrl), taxa do envio, foto do comprovante anexada
  // manualmente pelo administrador (base64 no banco, como os documentos)
  // e data/hora da conclusão. Bancos antigos ganham as colunas aqui.
  try { await db.exec('ALTER TABLE loan_transfers ADD COLUMN receipt_url TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_transfers ADD COLUMN transfer_fee REAL'); } catch {}
  try { await db.exec('ALTER TABLE loan_transfers ADD COLUMN receipt_photo_data TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_transfers ADD COLUMN receipt_photo_filename TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_transfers ADD COLUMN receipt_photo_mimetype TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_transfers ADD COLUMN receipt_photo_at TEXT'); } catch {}
  try { await db.exec('ALTER TABLE loan_transfers ADD COLUMN completed_at TEXT'); } catch {}
  await seedSupportAnswers();
  await migrateSupportAnswers();
}

// Garante initDb() uma única vez por processo, mesmo com requisições
// concorrentes no cold start (serverless).
let initPromise = null;
function ensureInit() {
  if (!initPromise) initPromise = initDb();
  return initPromise;
}

// Migração leve: valor aprovado (pode diferir do valor solicitado).
// Aceite do cliente: quando o administrador aprova um valor MAIOR que o
// solicitado, o empréstimo só é criado depois que o cliente escolhe entre
// o valor aprovado e o valor pedido. proposed_amount guarda o valor
// aprovado proposto; acceptance_choice ('approved' | 'declined') registra
// a escolha do cliente.
// Parcelas: cliente pede de 1 a 30 parcelas diárias e o administrador
// aprova/contrapropõe também de 1 a 30 (pedido do Diego em 25/12/2026).
// Pedidos antigos fora da faixa continuam exibindo normalmente; na
// aprovação, a quantidade padrão é a pedida, limitada à faixa 1–30.
// Taxa confirmada por Diego em 26/12/2026: 9,40% do valor total
// somados em cada parcela (antes era 7%). Vale para cálculos novos;
// empréstimos já liberados guardam parcela/total próprios e não mudam.
const INTEREST_RATE = 0.094;
const MIN_INSTALLMENTS = 1;
const MAX_INSTALLMENTS = 30;
const APPROVAL_INSTALLMENTS = Array.from({ length: MAX_INSTALLMENTS }, (_, i) => i + 1);
function validInstallments(n) {
  return Number.isInteger(n) && n >= MIN_INSTALLMENTS && n <= MAX_INSTALLMENTS;
}
function defaultApprovalInstallments(requested) {
  const n = Number(requested);
  if (!Number.isFinite(n) || n < MIN_INSTALLMENTS) return 5;
  return Math.min(MAX_INSTALLMENTS, Math.trunc(n));
}


// Respostas pré-definidas do atendimento automático (editáveis na aba Atendimento).
const DEFAULT_SUPPORT_ANSWERS = [
  { key: 'pedir', topic: 'Como pedir um empréstimo',
    keywords: 'pedir,solicitar,como pego,como faco,quero um emprestimo,pedido,como pedir',
    answer: 'Para pedir um empréstimo, entre na área do cliente e toque em “Solicitar”: são 3 passos — 1) seus dados e o valor (de R$ 10,00 a R$ 500,00, de 1 a 30 parcelas diárias), 2) os documentos guiados um por vez (documento de identificação com foto — RG ou CNH, comprovante de endereço e selfie segurando o documento) e 3) a revisão antes de enviar. Informe também a chave Pix para o depósito. O pedido vai para a análise do administrador e você acompanha o resultado na aba “Minhas parcelas”.' },
  { key: 'juros', topic: 'Valores e parcelas',
    keywords: 'juros,parcela,taxa,quanto custa,simular,simulacao,valor da parcela,valores,quantas parcelas',
    answer: 'Os valores liberados vão de R$ 10,00 a R$ 500,00, sempre sob análise de crédito, e você escolhe de 1 a 30 parcelas diárias ao fazer o pedido. O valor liberado depende da análise do administrador. Depois que o empréstimo é aprovado, suas parcelas aparecem na aba “Minhas parcelas”, com valor e vencimento de cada uma para você pagar.' },
  { key: 'pagar', topic: 'Como pagar a parcela por Pix',
    keywords: 'pagar,pix,boleto,pagamento,como pago,codigo,copia e cola,qr code',
    answer: 'Para pagar uma parcela, abra a aba “Minhas parcelas”, toque em “Pagar via Pix” na parcela e copie o código Pix ou use o QR Code. Você também pode pagar por boleto. Depois do pagamento, a baixa aparece na sua área do cliente.' },
  { key: 'prazo', topic: 'Prazo de análise e aprovação',
    keywords: 'aprova,analise,prazo,demora,quando,aprovacao,analisado',
    answer: 'A análise é feita pelo administrador: ele confere seus dados, o comprovante de endereço, o documento de identificação e a selfie com o documento e aprova ou recusa o pedido. Assim que a análise termina, o resultado aparece na aba “Minhas parcelas”. Se aprovado, o valor é enviado para a sua chave Pix.' },
  { key: 'limite', topic: 'Limite de crédito',
    keywords: 'limite,credito,aprovado,quanto posso pedir',
    answer: 'O limite de crédito é definido pelo administrador na análise de cada cliente, de R$ 10,00 a R$ 500,00. Você só consegue pedir até o seu limite aprovado, que aparece na sua área do cliente. Se ainda não tiver limite, sua análise está em andamento.' },
  { key: 'documentos', topic: 'Documentos necessários',
    keywords: 'documento,comprovante,endereco,conta,banco,preciso de que,rg,cpf',
    answer: 'Para pedir um empréstimo você precisa de: CPF válido, e-mail, telefone com DDD, endereço completo e 3 documentos — documento de identificação com foto (RG ou CNH, foto legível), comprovante de endereço recente no seu nome (foto ou PDF) e uma selfie segurando o documento, com o rosto visível — além da chave Pix para o depósito. Os documentos são pedidos um por vez, com as regras de cada um na tela. Seus dados e documentos ficam salvos e já vêm preenchidos na próxima solicitação.' },
  { key: 'aprovado', topic: 'Falar sobre um empréstimo aprovado',
    keywords: 'aprovado,recebi,deposito,recebi o valor,emprestimo aprovado,caiu,liberado',
    answer: 'Quando seu empréstimo é aprovado, o valor é enviado para a sua chave Pix informada no pedido. O administrador pode aprovar um valor maior ou menor que o pedido, dentro de R$ 10,00 a R$ 500,00 — nesse caso, você vê o valor solicitado e o valor aprovado na aba “Minhas parcelas” e escolhe aceitar o valor aprovado ou recusar a contraproposta. Se recusar, o pedido é cancelado e nenhum valor é enviado; se aceitar, o empréstimo é criado com o valor aprovado e as parcelas escolhidas.' },
  { key: 'senha', topic: 'Senha e conta',
    keywords: 'senha,esqueci,trocar senha,minha conta,cadastro,telefone,troquei de numero',
    answer: 'Se esqueceu a senha, toque em “Esqueci minha senha” na tela de entrada e informe CPF, e-mail e telefone do mesmo cadastro para criar uma nova senha. Se trocou de número, use “Troquei meu número” com e-mail, CPF e senha. Na aba “Minha conta” você também pode trocar nome, telefone e senha.' },
  { key: 'cancelar', topic: 'Cancelar empréstimo',
    keywords: 'cancelar,cancelamento,desistir,quero cancelar',
    answer: 'Para cancelar um empréstimo, toque no assunto “Cancelar empréstimo” aqui no chat, escolha o empréstimo ativo e confirme. O cancelamento para as cobranças futuras — inclusive as cobranças Pix e boleto pendentes no Asaas — e o empréstimo fica registrado no histórico como cancelado. O administrador é avisado na hora. Se já pagou alguma parcela e quer o valor de volta, use o assunto “Devolução de valores / estorno”: o pedido vai para a análise do administrador e só é estornado depois que ele aprovar.' },
  { key: 'devolucao', topic: 'Devolução de valores / estorno',
    keywords: 'devolucao,estorno,devolver,reembolso,quero meu dinheiro de volta,valor pago',
    answer: 'Para pedir a devolução de um valor pago, toque no assunto “Devolução de valores / estorno” aqui no chat, escolha a parcela paga e informe o motivo. O pedido fica pendente para o administrador analisar: ele aprova ou recusa. Se aprovar, o estorno é feito no Asaas para o mesmo Pix usado no pagamento e o valor sai do caixa; se o estorno falhar (por exemplo, sem chave do Asaas configurada), o administrador é avisado e o pedido fica como erro para ele resolver. Você acompanha o estado do pedido aqui no chat e na aba “Minhas parcelas”.' },
  { key: 'pedido-chat', topic: 'Fazer um pedido',
    keywords: 'fazer pedido,pedir pelo chat,pedido no chat,novo pedido,quero pedir',
    answer: 'Você pode pedir um empréstimo direto aqui no chat: toque no assunto “Fazer um pedido”, informe o valor de R$ 10,00 a R$ 500,00, sob análise de crédito, e a quantidade de parcelas (de 1 a 30) antes de enviar. O pedido usa os dados, os documentos (comprovante, documento de identificação e selfie) e a chave Pix já salvos no seu cadastro e aparece para o administrador, que é avisado e faz a análise.' },
];
const SUPPORT_FALLBACK = 'Desculpe, não encontrei uma resposta exata para isso. Você pode escolher um dos assuntos abaixo ou tentar perguntar de outra forma: Como pedir um empréstimo; Valores e parcelas; Como pagar a parcela por Pix; Prazo de análise e aprovação; Limite de crédito; Documentos necessários; Empréstimo aprovado; Senha e conta; Cancelar empréstimo; Devolução de valores / estorno; Fazer um pedido.';
async function seedSupportAnswers() {
  // Insere só as chaves que ainda não existem: bancos antigos ganham os
  // assuntos novos (devolução, pedido pelo chat) sem apagar edições que o
  // administrador já tenha feito nas respostas existentes.
  const ins = db.prepare('INSERT OR IGNORE INTO support_answers (key, topic, keywords, answer, updated_at) VALUES (?, ?, ?, ?, ?)');
  for (const a of DEFAULT_SUPPORT_ANSWERS) await ins.run(a.key, a.topic, a.keywords, a.answer, nowISO());
}
// Migração das respostas do atendimento: o depósito passou a ser só via
// chave Pix (sem conta bancária) e o cadastro passou a pedir o documento de
// identificação com foto. Só atualiza a resposta quando ela ainda é
// exatamente o texto padrão antigo — se o administrador editou a resposta,
// a edição dele é preservada.
async function migrateSupportAnswers() {
  // Cada chave lista os textos padrão antigos que devem ser substituídos
  // pelo texto atual (o da correção da contraproposta entrou na lista de
  // 'aprovado' junto com o texto anterior a ele).
  const oldAnswers = {
    juros: [
      'Os juros são de 7% sobre o valor total em cada parcela. A parcela é calculada assim: (valor total ÷ nº de parcelas) + 7% do valor total. Exemplo: R$ 100,00 em 5 parcelas = R$ 27,00 por parcela, total de R$ 135,00. As parcelas são diárias.',
    ],
    'pedido-chat': [
      'Você pode pedir um empréstimo direto aqui no chat: toque no assunto “Fazer um pedido”, informe o valor de R$ 10,00 a R$ 500,00 e a quantidade de parcelas (5, 10, 13, 15, 20, 25 ou 30) e veja a prévia da parcela e do total antes de enviar. Os juros são os mesmos: 7% sobre o valor total em cada parcela (exemplo: R$ 100,00 em 5 parcelas = R$ 27,00 por parcela). O pedido usa os dados, os documentos (comprovante, documento de identificação e selfie) e a chave Pix já salvos no seu cadastro e aparece para o administrador, que é avisado e faz a análise.',
    ],
    pedir: [
      'Para pedir um empréstimo, entre na área do cliente e toque em “Solicitar”: são 3 passos — 1) seus dados e o valor (de R$ 10,00 a R$ 500,00, parcelas diárias de 5 a 60), 2) os documentos guiados um por vez (documento de identificação com foto — RG ou CNH, comprovante de endereço e selfie segurando o documento) e 3) a revisão com a simulação antes de enviar. Informe também a chave Pix para o depósito. O pedido vai para a análise do administrador e você acompanha o resultado na aba “Minhas parcelas”.',
      'Para pedir um empréstimo, entre na área do cliente, toque em “Solicitar” e informe o valor de R$ 10,00 a R$ 500,00, o número de parcelas diárias (de 5 a 60), seu endereço completo com comprovante e a conta ou chave Pix para o depósito. O pedido vai para a análise do administrador e você acompanha o resultado na aba “Minhas parcelas”.',
      'Para pedir um empréstimo, entre na área do cliente, toque em “Solicitar” e informe o valor de R$ 10,00 a R$ 500,00, o número de parcelas diárias (de 5 a 60), seu endereço completo com comprovante, o documento de identificação com foto (RG ou CNH) e a chave Pix para o depósito. O pedido vai para a análise do administrador e você acompanha o resultado na aba “Minhas parcelas”.',
    ],
    prazo: [
      'A análise é feita pelo administrador: ele confere seus dados, o comprovante de endereço e a conta para depósito e aprova ou recusa o pedido. Assim que a análise termina, o resultado aparece na aba “Minhas parcelas”. Se aprovado, o valor é enviado para a sua conta ou chave Pix.',
      'A análise é feita pelo administrador: ele confere seus dados, o comprovante de endereço e o documento de identificação e aprova ou recusa o pedido. Assim que a análise termina, o resultado aparece na aba “Minhas parcelas”. Se aprovado, o valor é enviado para a sua chave Pix.',
    ],
    documentos: [
      'Para pedir um empréstimo você precisa de: CPF válido, e-mail, telefone com DDD, endereço completo com comprovante de endereço (foto ou PDF) e conta bancária com chave Pix para o depósito. Seus dados ficam salvos e já vêm preenchidos na próxima solicitação.',
      'Para pedir um empréstimo você precisa de: CPF válido, e-mail, telefone com DDD, endereço completo com comprovante de endereço (foto ou PDF), documento de identificação com foto (RG ou CNH) e chave Pix para o depósito. Seus dados ficam salvos e já vêm preenchidos na próxima solicitação.',
    ],
    aprovado: [
      'Quando seu empréstimo é aprovado, o valor é enviado para a sua conta ou chave Pix informada no pedido. O administrador pode aprovar um valor maior ou menor que o pedido, dentro de R$ 10,00 a R$ 500,00 — nesse caso, você vê o valor solicitado e o valor aprovado na aba “Minhas parcelas”, e as parcelas já são calculadas com o valor aprovado.',
      'Quando seu empréstimo é aprovado, o valor é enviado para a sua chave Pix informada no pedido. O administrador pode aprovar um valor maior ou menor que o pedido, dentro de R$ 10,00 a R$ 500,00 — nesse caso, você vê o valor solicitado e o valor aprovado na aba “Minhas parcelas”, escolhe o valor que quer receber e as parcelas são calculadas com o valor escolhido.',
    ],
    cancelar: ['Para cancelar um empréstimo, fale com o administrador: só ele pode cancelar. O empréstimo cancelado para de gerar cobranças, mas fica registrado no histórico. Se já pagou alguma parcela, o valor pago não é devolvido automaticamente — combine com o administrador.'],
  };
  for (const a of DEFAULT_SUPPORT_ANSWERS) {
    const olds = oldAnswers[a.key];
    if (!olds) continue;
    for (const old of olds) {
      if (a.key === 'juros') {
        await db.prepare('UPDATE support_answers SET topic = ?, keywords = ?, answer = ?, updated_at = ? WHERE key = ? AND answer = ?')
          .run(a.topic, a.keywords, a.answer, nowISO(), a.key, old);
      } else {
        await db.prepare('UPDATE support_answers SET answer = ?, updated_at = ? WHERE key = ? AND answer = ?')
          .run(a.answer, nowISO(), a.key, old);
      }
    }
  }
}
 // seedSupportAnswers() é chamado após os helpers, abaixo.

// ------------------------------------------------------------------ helpers
const nowISO = () => new Date().toISOString();
const todayStr = () => {
  // Data do negócio em America/Sao_Paulo. Usar UTC fazia o site virar
  // o dia às 21h no Brasil e gerar vencimento/cobrança com data errada.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
};
const addDays = (dateStr, days) => {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const digits = (s) => String(s || '').replace(/\D/g, '');
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// Juros de atraso definidos pelo Diego em 27/12/2026: 5,90% POR DIA
// sobre o saldo vencido da parcela, juros simples (5,90% × dias, sem
// capitalizar). Exemplo confirmado: parcela de R$ 29,40 vencida há
// 1 dia paga R$ 31,13; há 2 dias, R$ 32,87. No dia do vencimento não
// há juros. A cobrança vale a partir da publicação: parcela já
// vencida antes dela só acumula juros dos dias posteriores à data de
// início abaixo (empréstimos existentes entram no atraso futuro, sem
// recalcular o passado). Se a publicação atrasar, ajustar esta data.
const LATE_INTEREST_RATE = 0.059;
const LATE_INTEREST_START_DATE = /^\d{4}-\d{2}-\d{2}$/.test(process.env.AGORA_LATE_INTEREST_START_DATE || '')
  ? process.env.AGORA_LATE_INTEREST_START_DATE : '2026-12-26';
const diffDays = (from, to) => Math.round(
  (Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86400000);
// Cálculo central do atraso de uma parcela: dias de atraso reais,
// dias efetivamente cobrados (a partir da publicação), juros do dia
// e total atualizado. Datas em America/Sao_Paulo via todayStr().
function lateInterestFor(remaining, dueDate, today = todayStr()) {
  const balance = Math.max(0, round2(remaining || 0));
  const daysOverdue = Math.max(0, diffDays(dueDate, today));
  const chargedFrom = dueDate > LATE_INTEREST_START_DATE ? dueDate : LATE_INTEREST_START_DATE;
  const chargedDays = balance > 0.005 ? Math.max(0, diffDays(chargedFrom, today)) : 0;
  const lateInterest = round2(balance * LATE_INTEREST_RATE * chargedDays);
  return {
    daysOverdue, chargedDays, lateInterest,
    lateRate: LATE_INTEREST_RATE,
    updatedAmount: round2(balance + lateInterest),
  };
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function newSalt() { return crypto.randomBytes(16).toString('hex'); }
function newToken() { return crypto.randomBytes(32).toString('hex'); }

function validCPF(cpfRaw) {
  const cpf = digits(cpfRaw);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const calc = (base, factor) => {
    let sum = 0;
    for (let i = 0; i < base.length; i++) sum += parseInt(base[i], 10) * (factor - i);
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(cpf.slice(0, 9), 10) === parseInt(cpf[9], 10) &&
         calc(cpf.slice(0, 10), 11) === parseInt(cpf[10], 10);
}
function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || ''));
}
// Data de nascimento: formato AAAA-MM-DD, data real (o dia precisa
// existir no mês), não pode ser no futuro e o cliente precisa ter 18
// anos ou mais — o empréstimo é só para maiores de idade.
function validBirthDate(value) {
  const s = String(value || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return { ok: false, error: 'Informe a data de nascimento (dia, mês e ano).' };
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
    return { ok: false, error: 'Informe uma data de nascimento válida.' };
  }
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (dt > today) return { ok: false, error: 'A data de nascimento não pode ser no futuro.' };
  let age = today.getFullYear() - y;
  if (today.getMonth() < mo - 1 || (today.getMonth() === mo - 1 && today.getDate() < d)) age--;
  if (age < 18) return { ok: false, error: 'O empréstimo é só para maiores de 18 anos.' };
  return { ok: true, date: s };
}
function ageFromBirthDate(value) {
  const v = validBirthDate(value);
  if (!v.ok) return null;
  const [y, mo, d] = v.date.split('-').map(Number);
  const today = new Date();
  let age = today.getFullYear() - y;
  if (today.getMonth() + 1 < mo || (today.getMonth() + 1 === mo && today.getDate() < d)) age--;
  return age;
}
function fmtCPF(cpf) {
  const d = digits(cpf);
  return d.length === 11 ? `${d.slice(0,3)}.${d.slice(3,6)}.${d.slice(6,9)}-${d.slice(9)}` : cpf;
}
function fmtBRL(n) {
  return Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

// Valor mínimo por cobrança no Asaas: boleto e cobrança Pix só a
// partir de R$ 10,00 (confirmado ao vivo em 25/12/2026: Pix agrupado
// de R$ 5,40 foi recusado). Parcela abaixo do mínimo do
// método escolhido é agrupada com as parcelas seguintes ainda não
// pagas até o total atingir o mínimo (escolha do Diego em 25/12/2026,
// depois de a parcela pequena de então não gerar boleto nem Pix).
const ASAAS_MIN_BOLETO = 10;
const ASAAS_MIN_PIX = 10;
function asaasMinForMethod(method) {
  return method === 'boleto' ? ASAAS_MIN_BOLETO : ASAAS_MIN_PIX;
}
// Parcelas cobertas por uma cobrança: installments_json ('[1,2,3,4]')
// nas cobranças agrupadas; cobranças antigas (NULL) cobrem só a parcela
// da coluna installment.
function chargeInstallments(row) {
  if (row && row.installments_json) {
    try {
      const list = JSON.parse(row.installments_json);
      if (Array.isArray(list) && list.length) return list.map(Number).filter((n) => n >= 1);
    } catch { /* cai para a parcela única */ }
  }
  return row ? [Number(row.installment)] : [];
}
// "parcela 3" ou "parcelas 1 a 4", para descrições e avisos.
// Cobrança do Asaas que cobre uma parcela (única ou agrupada), para o
// estorno ser feito sobre a cobrança certa.
async function findAsaasChargeForInstallment(loanId, installment) {
  const rows = await db.prepare("SELECT * FROM installment_charges WHERE loan_id = ? AND provider = 'asaas' AND provider_payment_id IS NOT NULL ORDER BY id DESC").all(loanId);
  return rows.find((c) => chargeInstallments(c).includes(installment)) || null;
}
function installmentsLabel(list) {
  if (!list || list.length <= 1) return `parcela ${list && list[0]}`;
  return `parcelas ${list[0]} a ${list[list.length - 1]}`;
}

// BR Code (Pix copia e cola) válido: campos com o comprimento certo e
// CRC16-CCITT no fim. O código local antigo montava o payload à mão com
// os comprimentos errados, sem a chave de quem recebe e sem CRC — nenhum
// aplicativo de banco aceitava. O payload só é gerado quando o
// administrador cadastrou a chave Pix de recebimento (aba Caixa).
function emvField(id, value) {
  const v = String(value);
  // No EMV/BR Code o tamanho tem exatamente 2 dígitos. Antes, uma
  // descrição/chave longa podia gerar tamanho com 3 dígitos (ex.:
  // "26161...") e o app do banco recusava o Pix sem explicar.
  if (v.length > 99) throw new Error(`Campo Pix ${id} maior que o limite do BR Code.`);
  return id + String(v.length).padStart(2, '0') + v;
}
function crc16ccitt(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
function asciiOnly(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7E]/g, '');
}
// Normaliza a chave exatamente como ela deve ir no payload e na tela:
// sem espaços, UUID/e-mail em minúsculas e CPF/CNPJ/telefone só com os
// dígitos (telefone internacional mantém o +55).
function normalizePixKey(raw) {
  const compact = String(raw || '').trim().replace(/\s+/g, '');
  if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(compact)) {
    return compact.toLowerCase();
  }
  if (compact.includes('@')) return compact.toLowerCase();
  if (/^\+[0-9().-]+$/.test(compact)) return '+' + digits(compact);
  if (/^[0-9()./-]+$/.test(compact) && [11, 12, 13, 14].includes(digits(compact).length)) {
    const d = digits(compact);
    // Telefone brasileiro colado com DDI (55 + DDD + número) vira +55...
    if ((d.length === 12 || d.length === 13) && d.startsWith('55')) return '+' + d;
    return d;
  }
  return compact;
}
function receivePixKeyType(raw) {
  const key = normalizePixKey(raw);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key)) return 'random';
  if (validEmail(key) && key.length <= 77) return 'email';
  if (/^\+55[1-9][0-9](?:9[0-9]{8}|[2-5][0-9]{7})$/.test(key)) return 'phone';
  if (/^\d{11}$/.test(key) && validCPF(key)) return 'cpf';
  if (/^\d{14}$/.test(key)) return 'cnpj';
  return 'unknown';
}
function normalizePixText(value, fallback, max) {
  const text = asciiOnly(value || fallback).toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
  return text || fallback;
}
function parseEmvFields(payload) {
  const text = String(payload || '');
  const fields = [];
  let i = 0;
  while (i + 4 <= text.length) {
    const id = text.slice(i, i + 2);
    const lenText = text.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(id) || !/^\d{2}$/.test(lenText)) return null;
    const len = Number(lenText);
    if (i + 4 + len > text.length) return null;
    fields.push({ id, value: text.slice(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  return i === text.length && fields.length ? fields : null;
}
// expirationDate do Asaas pode vir sem fuso ("2027-12-25 23:59:59",
// horário de Brasília). Interpretar como UTC expiraria 3h mais cedo.
function parsePixExpirationMs(value) {
  if (!value) return null;
  const text = String(value).trim();
  const naive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(text);
  const ms = Date.parse(naive ? text.replace(' ', 'T') + '-03:00' : text);
  return Number.isFinite(ms) ? ms : null;
}
// Confere o BR Code inteiro antes de mostrar ao cliente: estrutura EMV,
// GUI do Pix, chave (estático) ou URL (dinâmico do Asaas), moeda, valor,
// recebedor/cidade, txid e CRC16. Payload fora do padrão não é exibido.
function validatePixPayload(payload, expected = {}, opts = {}) {
  const text = String(payload || '').trim();
  const fail = (error) => ({ ok: false, error });
  if (!text || /[^\x20-\x7E]/.test(text)) return fail('código Pix vazio ou com caracteres inválidos');
  const fields = parseEmvFields(text);
  if (!fields) return fail('estrutura EMV inválida');
  const byId = new Map();
  for (const f of fields) {
    if (byId.has(f.id)) return fail(`campo ${f.id} duplicado`);
    byId.set(f.id, f.value);
  }
  if (byId.get('00') !== '01') return fail('Payload Format Indicator inválido');
  if (byId.get('53') !== '986') return fail('moeda diferente de BRL');
  if (byId.get('58') !== 'BR') return fail('país diferente de BR');
  const merchant = parseEmvFields(byId.get('26') || '');
  if (!merchant) return fail('Merchant Account Information inválida');
  const merchantById = new Map(merchant.map((f) => [f.id, f.value]));
  if (String(merchantById.get('00') || '').toLowerCase() !== 'br.gov.bcb.pix') return fail('GUI do Pix inválida');
  const key = merchantById.get('01') || null;
  const url = merchantById.get('25') || null;
  if (!key && !url) return fail('Pix sem chave nem URL de cobrança');
  // Pix dinâmico de cobrança com vencimento (cobv, ex.: Asaas)
  // normalmente NÃO traz o campo 54 (valor) no BR Code: o valor vem
  // da URL de consulta/cobrança retornada pela API. Exigir o 54 aqui
  // rejeitava cobrança válida do Asaas ("valor Pix inválido") e o
  // pagamento caía para o Pix local. Dinâmico: valor opcional (se
  // vier, confere). Estático local: valor obrigatório e conferido.
  const amountText = byId.get('54');
  const amount = amountText === undefined ? null : Number(amountText);
  // No Pix Parcelado o cliente pode colar um QR sem valor (estático de
  // loja): opts.allowMissingAmount aceita e o valor é informado na tela.
  if (amountText !== undefined || (!url && !opts.allowMissingAmount)) {
    if (!Number.isFinite(amount) || amount <= 0 || !/^\d+\.\d{2}$/.test(amountText || '')) return fail('valor Pix inválido');
    if (expected.amount !== undefined && Math.abs(amount - Number(expected.amount)) > 0.005) return fail('valor do Pix diferente da cobrança');
  }
  if (key && receivePixKeyType(key) === 'unknown') return fail('chave Pix do código inválida');
  if (expected.key && normalizePixKey(key || '') !== normalizePixKey(expected.key)) return fail('chave Pix do código diferente da configurada');
  if (url && !/^[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/.test(url)) return fail('URL da cobrança Pix inválida');
  const name = byId.get('59') || '';
  const city = byId.get('60') || '';
  if (!name || name.length > 25 || !city || city.length > 15) return fail('recebedor/cidade fora do padrão Pix');
  const additional = parseEmvFields(byId.get('62') || '');
  const txid = additional && additional.find((f) => f.id === '05') ? additional.find((f) => f.id === '05').value : null;
  if (!txid || (txid !== '***' && !/^[A-Za-z0-9]{1,25}$/.test(txid))) return fail('txid Pix inválido');
  const crc = byId.get('63');
  if (!crc || fields[fields.length - 1].id !== '63' || crc !== crc16ccitt(text.slice(0, -4))) {
    return fail('CRC16 do Pix inválido');
  }
  return { ok: true, fields, key, url, txid, amount, name, city, description: merchantById.get('02') || null };
}
function buildPixPayload({ key, name, city, amount, description, txid }) {
  const normalizedKey = normalizePixKey(key);
  if (receivePixKeyType(normalizedKey) === 'unknown') throw new Error('Chave Pix de recebimento inválida.');
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) throw new Error('Valor Pix inválido.');
  const cleanTxid = txid ? String(txid).replace(/[^A-Za-z0-9]/g, '').slice(0, 25) : '***';
  if (!cleanTxid) throw new Error('Identificador Pix inválido.');
  // A descrição cabe só até o Merchant Account Information atingir 99
  // caracteres; o restante é cortado em vez de quebrar o BR Code.
  const guiBase = emvField('00', 'br.gov.bcb.pix') + emvField('01', normalizedKey);
  const maxDescription = Math.max(0, 99 - guiBase.length - 4);
  const cleanDescription = normalizePixText(description || '', '', Math.min(99, maxDescription));
  const gui = guiBase + (cleanDescription ? emvField('02', cleanDescription) : '');
  let payload = '';
  payload += emvField('00', '01');
  payload += emvField('01', cleanTxid === '***' ? '11' : '12');
  payload += emvField('26', gui);
  payload += emvField('52', '0000');
  payload += emvField('53', '986');
  payload += emvField('54', value.toFixed(2));
  payload += emvField('58', 'BR');
  payload += emvField('59', normalizePixText(name, 'AGORA EMPRESTIMOS', 25));
  payload += emvField('60', normalizePixText(city, 'SURUBIM', 15));
  payload += emvField('62', emvField('05', cleanTxid));
  payload += '6304';
  payload += crc16ccitt(payload);
  const validation = validatePixPayload(payload, { key: normalizedKey, amount: value });
  if (!validation.ok) throw new Error(`Não foi possível gerar um Pix válido (${validation.error}).`);
  return payload;
}

// ---- QR Code Pix gerado pelo próprio app (JS puro, sem dependência) ----
// Codifica o payload BR Code (chave aleatória do Caixa, valor,
// recebedor, cidade e descrição) em modo byte com correção de erro M,
// versões 1 a 20, e devolve um SVG em data URL para a tela de
// pagamento exibir a imagem grande para escanear com o app do banco.
// Sem CDN nem biblioteca externa: funciona no deploy serverless e
// offline de terceiros. A imagem do Asaas (encodedImage) continua
// sendo usada quando existe; este gerador cobre o Pix local e serve
// de reserva para cobrança do Asaas sem imagem salva.
// Tabela de blocos (nível M): por versão, grupos de
// [nº de blocos, codewords totais por bloco, codewords de dados por bloco].
const QR_EC_BLOCKS_M = [
  null,
  [[1, 26, 16]], [[1, 44, 28]], [[1, 70, 44]], [[2, 50, 32]],
  [[2, 67, 43]], [[4, 43, 27]], [[4, 49, 31]],
  [[2, 60, 38], [2, 61, 39]], [[3, 58, 36], [2, 59, 37]],
  [[4, 69, 43], [1, 70, 44]], [[1, 80, 50], [4, 81, 51]],
  [[6, 58, 36], [2, 59, 37]], [[8, 59, 37], [1, 60, 38]],
  [[4, 64, 40], [5, 65, 41]], [[5, 65, 41], [5, 66, 42]],
  [[7, 73, 45], [3, 74, 46]], [[10, 74, 46], [1, 75, 47]],
  [[9, 69, 43], [4, 70, 44]], [[3, 70, 44], [11, 71, 45]],
  [[3, 67, 41], [13, 68, 42]],
];
const QR_ALIGNMENT_CENTERS = [
  null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54],
  [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70],
  [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82],
  [6, 30, 58, 86], [6, 34, 62, 90],
];
const QR_REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3, 3, 3, 3, 3, 3, 3];
// Tabelas do corpo de Galois GF(256) com polinômio primitivo 0x11D.
const QR_GF_EXP = new Array(512);
const QR_GF_LOG = new Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
}
function qrGfMul(a, b) {
  return (a && b) ? QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]] : 0;
}
// Polinômio gerador Reed-Solomon do grau dado (coeficientes sem o líder).
function qrRsDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = qrGfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = qrGfMul(root, 0x02);
  }
  return result;
}
function qrRsRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift();
    result.push(0);
    for (let i = 0; i < divisor.length; i++) result[i] ^= qrGfMul(divisor[i], factor);
  }
  return result;
}
// Codewords finais (dados + correção intercalados por bloco) do texto.
function qrCodewords(text) {
  const bytes = Array.from(Buffer.from(String(text), 'utf8'));
  for (let version = 1; version <= 20; version++) {
    const groups = QR_EC_BLOCKS_M[version];
    const dataCapacity = groups.reduce((s, g) => s + g[0] * g[2], 0);
    const lengthBits = version <= 9 ? 8 : 16;
    if (4 + lengthBits + bytes.length * 8 > dataCapacity * 8) continue;
    // Fluxo de bits: modo byte (0100) + tamanho + dados + terminador.
    const bits = [];
    const pushBits = (value, length) => {
      for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    };
    pushBits(0b0100, 4);
    pushBits(bytes.length, lengthBits);
    for (const b of bytes) pushBits(b, 8);
    const capacityBits = dataCapacity * 8;
    for (let i = 0; i < 4 && bits.length < capacityBits; i++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      data.push(byte);
    }
    for (let pad = 0xec; data.length < dataCapacity; pad ^= 0xec ^ 0x11) data.push(pad);
    // Divide nos blocos, calcula a correção de cada um e intercala.
    const blocks = [];
    let offset = 0;
    for (const [count, totalPerBlock, dataPerBlock] of groups) {
      const ecLength = totalPerBlock - dataPerBlock;
      const divisor = qrRsDivisor(ecLength);
      for (let i = 0; i < count; i++) {
        const blockData = data.slice(offset, offset + dataPerBlock);
        offset += dataPerBlock;
        blocks.push({ data: blockData, ec: qrRsRemainder(blockData, divisor) });
      }
    }
    const result = [];
    const maxData = Math.max(...blocks.map((b) => b.data.length));
    for (let i = 0; i < maxData; i++) {
      for (const b of blocks) if (i < b.data.length) result.push(b.data[i]);
    }
    const maxEc = Math.max(...blocks.map((b) => b.ec.length));
    for (let i = 0; i < maxEc; i++) {
      for (const b of blocks) if (i < b.ec.length) result.push(b.ec[i]);
    }
    return { version, codewords: result };
  }
  return null; // texto longo demais para a versão 20-M
}
// Matriz de módulos (true = escuro) com a melhor máscara pela
// pontuação de penalidade padrão do QR Code.
function qrMatrix(text) {
  const encoded = qrCodewords(text);
  if (!encoded) return null;
  const { version, codewords } = encoded;
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFunction = (x, y, dark) => {
    if (x >= 0 && x < size && y >= 0 && y < size) {
      modules[y][x] = !!dark;
      isFunction[y][x] = true;
    }
  };
  // Linhas de tempo (timing) primeiro: os padrões de localização
  // desenham por cima nos cantos.
  // Linhas de tempo (timing).
  for (let i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }
  // Padrões de localização (cantos) com separadores.
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunction(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);
  // Padrões de alinhamento.
  const centers = QR_ALIGNMENT_CENTERS[version];
  for (const cy of centers) {
    for (const cx of centers) {
      const nearFinder = (cx === centers[0] && cy === centers[0])
        || (cx === centers[0] && cy === centers[centers.length - 1])
        || (cx === centers[centers.length - 1] && cy === centers[0]);
      if (centers.length > 1 && nearFinder) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  // Reserva das informações de formato (preenchidas por máscara) e o
  // módulo escuro fixo.
  const drawFormatBits = (mask) => {
    const data = mask; // nível M = 00 nos 2 bits altos
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const getBit = (i) => ((bits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) setFunction(8, i, getBit(i));
    setFunction(8, 7, getBit(6));
    setFunction(8, 8, getBit(7));
    setFunction(7, 8, getBit(8));
    for (let i = 9; i < 15; i++) setFunction(14 - i, 8, getBit(i));
    for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, getBit(i));
    for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, getBit(i));
    setFunction(8, size - 8, true);
  };
  drawFormatBits(0);
  // Informações de versão (versão 7 em diante).
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      setFunction(size - 11 + (i % 3), Math.floor(i / 3), dark);
      setFunction(Math.floor(i / 3), size - 11 + (i % 3), dark);
    }
  }
  // Dados em zigue-zague a partir do canto inferior direito.
  const totalBits = codewords.length * 8 + QR_REMAINDER_BITS[version];
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && bitIndex < totalBits) {
          const byte = codewords[Math.floor(bitIndex / 8)] || 0;
          modules[y][x] = ((byte >>> (7 - (bitIndex % 8))) & 1) !== 0;
          bitIndex++;
        }
      }
    }
  }
  // Máscaras: aplica, desenha o formato e pontua; fica a menor pena.
  const maskCondition = (mask, x, y) => {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
      case 5: { const p = x * y; return (p % 2) + (p % 3) === 0; }
      case 6: { const p = x * y; return ((p % 2) + (p % 3)) % 2 === 0; }
      default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    }
  };
  const applyMask = (mask) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!isFunction[y][x] && maskCondition(mask, x, y)) modules[y][x] = !modules[y][x];
      }
    }
  };
  const penalty = () => {
    let score = 0;
    const lines = [];
    for (let y = 0; y < size; y++) lines.push(modules[y]);
    for (let x = 0; x < size; x++) lines.push(modules.map((row) => row[x]));
    for (const line of lines) {
      // Sequências longas da mesma cor.
      let runColor = line[0];
      let runLength = 1;
      for (let i = 1; i <= size; i++) {
        if (i < size && line[i] === runColor) { runLength++; continue; }
        if (runLength >= 5) score += 3 + (runLength - 5);
        if (i < size) { runColor = line[i]; runLength = 1; }
      }
      // Padrão parecido com o de localização com margem clara.
      for (let i = 0; i + 7 <= size; i++) {
        const pattern = line.slice(i, i + 7).map((v) => (v ? '1' : '0')).join('');
        if (pattern !== '1011101') continue;
        const before = i >= 4 && line.slice(i - 4, i).every((v) => !v);
        const after = i + 11 <= size && line.slice(i + 7, i + 11).every((v) => !v);
        if (before || after) score += 40;
      }
    }
    // Blocos 2x2 da mesma cor.
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) score += 3;
      }
    }
    // Proporção de módulos escuros longe de 50%.
    let dark = 0;
    for (const row of modules) for (const v of row) if (v) dark++;
    const total = size * size;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    if (k > 0) score += k * 10;
    return score;
  };
  let bestMask = 0;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormatBits(mask);
    const score = penalty();
    if (score < bestPenalty) { bestPenalty = score; bestMask = mask; }
    applyMask(mask);
  }
  applyMask(bestMask);
  drawFormatBits(bestMask);
  return { version, size, modules };
}
// SVG do QR Code (fundo branco, zona de silêncio de 4 módulos) em
// data URL, pronto para <img src>. Retorna null se não couber.
function qrSvgDataUrl(text) {
  const qr = qrMatrix(text);
  if (!qr) return null;
  const { size, modules } = qr;
  const parts = [];
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!modules[y][x]) { x++; continue; }
      let run = 1;
      while (x + run < size && modules[y][x + run]) run++;
      parts.push(`M${x} ${y}h${run}v1h${-run}z`);
      x += run;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 ${size + 8} ${size + 8}">`
    + `<rect x="-4" y="-4" width="${size + 8}" height="${size + 8}" fill="#ffffff"/>`
    + `<path d="${parts.join('')}" fill="#000000"/></svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
}

function clientInstallment(amount, installments) {
  // Regra confirmada: parcela = (total / nº parcelas) + 9,40% do valor total.
  // Ex.: R$ 100,00 em 5x = R$ 29,40/parcela (total R$ 147,00).
  return round2(amount / installments + INTEREST_RATE * amount);
}
// Compressão gzip (zlib nativo, sem dependência) para respostas grandes:
// o index.html tem ~310 KB e listas do painel passam de 100 KB; com
// gzip caem para ~1/5, o que segura a transferência no plano grátis.
function acceptsGzip(req) {
  return /(^|,)\s*gzip\s*(;|,|$)/i.test(String((req && req.headers && req.headers['accept-encoding']) || ''));
}
function sendJSON(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding',
  };
  if (body.length > 1024 && acceptsGzip(res.req)) {
    const gz = zlib.gzipSync(body);
    res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
    res.end(gz);
    return;
  }
  res.writeHead(status, { ...headers, 'Content-Length': body.length });
  res.end(body);
}
function sendError(res, status, message) { sendJSON(res, status, { ok: false, error: message }); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 8 * 1024 * 1024) { reject(new Error('Corpo muito grande')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSON inválido')); }
    });
    req.on('error', reject);
  });
}

async function getSession(req) {
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const row = await db.prepare('SELECT * FROM auth_sessions WHERE token = ?').get(m[1]);
  if (!row) return null;
  if (new Date(row.expires_at) < new Date()) {
    await db.prepare('DELETE FROM auth_sessions WHERE token = ?').run(m[1]);
    return null;
  }
  return row;
}
async function requireRole(req, res, role) {
  const s = await getSession(req);
  if (!s) { sendError(res, 401, 'Sessão expirada ou inválida. Entre novamente.'); return null; }
  if (role && s.role !== role) { sendError(res, 403, 'Acesso negado.'); return null; }
  return s;
}
async function createSession(role, accountId) {
  const token = newToken();
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  await db.prepare('INSERT INTO auth_sessions (token, role, account_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(token, role, accountId, nowISO(), expires);
  return token;
}
// Upload de arquivo para o banco em base64 (o disco da Vercel é efêmero e
// some a cada invocação serverless): vale para o comprovante de endereço e
// para o documento de identificação com foto. Limite de 3 MB: o corpo da
// requisição na Vercel grátis aceita no máximo 4,5 MB e o base64 aumenta o
// tamanho em ~33% (3 MB de arquivo viram ~4 MB de JSON).
function saveUpload(file, label, options = {}) {
  if (!file || !file.dataBase64) return null;
  const raw = String(file.dataBase64).replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw new Error(`${label}: arquivo inválido. Envie uma foto legível${options.allowPdf ? ' ou PDF' : ''} de até 3 MB.`);
  }
  const buf = Buffer.from(raw, 'base64');
  if (!buf.length) throw new Error(`${label}: arquivo vazio. Envie uma foto legível${options.allowPdf ? ' ou PDF' : ''} de até 3 MB.`);
  if (buf.length > 3 * 1024 * 1024) throw new Error(`${label} muito grande (máx. 3 MB). Escolha uma foto menor ou comprima o arquivo e tente de novo.`);
  const filename = String(file.fileName || label.toLowerCase());
  const mime = String(file.mimeType || '').toLowerCase();
  const ext = (filename.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  const isImage = mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'gif', 'bmp'].includes(ext);
  const isPdf = mime === 'application/pdf' || ext === 'pdf';
  if (!isImage && !(options.allowPdf && isPdf)) {
    throw new Error(options.allowPdf
      ? `${label}: formato não aceito. Envie foto (JPG, PNG ou similar) ou PDF, de até 3 MB.`
      : `${label}: formato não aceito. Envie uma foto (JPG, PNG ou similar), de até 3 MB.`);
  }
  return { data: raw, filename, mimetype: mime || (isPdf ? 'application/pdf' : 'image/jpeg') };
}
// Comprovante de endereço: o conteúdo vai para o banco em base64
// (coluna proof_data), nunca para arquivo em disco.
function saveProof(proof) {
  return saveUpload(proof, 'Comprovante de endereço', { allowPdf: true });
}
// Documento de identificação com foto (RG ou CNH), nos mesmos moldes do
// comprovante (coluna id_document_data).
function saveIdDocument(doc) {
  return saveUpload(doc, 'Documento de identificação', { allowPdf: true });
}
// Selfie com o documento (prova de identidade), nos mesmos moldes
// (coluna selfie_data).
function saveSelfie(doc) {
  return saveUpload(doc, 'Selfie com o documento');
}
// Serve um arquivo guardado no banco (base64).
function sendFile(res, data, mimetype, filename) {
  if (!data) { sendError(res, 404, 'Arquivo não encontrado.'); return; }
  const buf = Buffer.from(data, 'base64');
  res.writeHead(200, {
    'Content-Type': mimetype || 'application/octet-stream',
    'Content-Length': buf.length,
    'Content-Disposition': `inline; filename="${filename || 'arquivo'}"`,
  });
  res.end(buf);
}
// Serve um comprovante guardado no banco (base64) como arquivo.
function sendProof(res, row) {
  if (!row || !row.proof_data) { sendError(res, 404, 'Nenhum comprovante salvo.'); return; }
  sendFile(res, row.proof_data, row.proof_mimetype, row.proof_filename || 'comprovante');
}
// Serve o documento de identificação guardado no banco (base64).
function sendIdDocument(res, row) {
  if (!row || !row.id_document_data) { sendError(res, 404, 'Nenhum documento de identificação salvo.'); return; }
  sendFile(res, row.id_document_data, row.id_document_mimetype, row.id_document_filename || 'documento');
}
// Serve a selfie com o documento guardada no banco (base64).
function sendSelfie(res, row) {
  if (!row || !row.selfie_data) { sendError(res, 404, 'Nenhuma selfie com o documento salva.'); return; }
  sendFile(res, row.selfie_data, row.selfie_mimetype, row.selfie_filename || 'selfie');
}

// -------------------------------------------------------------------- Asaas
async function getAsaasSettings() {
  const row = await db.prepare('SELECT * FROM asaas_settings WHERE id = 1').get();
  if (row) return row;
  if (process.env.ASAAS_API_KEY) {
    return {
      account_cpf: process.env.ASAAS_ACCOUNT_CPF || '',
      environment: process.env.ASAAS_ENV || 'sandbox',
      api_key: process.env.ASAAS_API_KEY,
      account_name: null,
    };
  }
  return null;
}
function asaasBase(env) {
  // ASAAS_BASE_URL existe só para testes locais com um servidor Asaas
  // simulado; em produção a variável não é definida e valem as URLs
  // oficiais do Asaas.
  if (process.env.ASAAS_BASE_URL) return process.env.ASAAS_BASE_URL.replace(/\/$/, '');
  return env === 'production' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
}
async function asaasRequest(settings, method, endpoint, body, timeoutMs) {
  const url = asaasBase(settings.environment) + endpoint;
  const headers = { 'access_token': settings.api_key, 'Content-Type': 'application/json' };
  const init = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  // A consulta Serasa pede timeout de ao menos 30 segundos; sem ele, uma
  // resposta lenta do Asaas deixaria a função serverless pendurada.
  let timer = null;
  if (timeoutMs) {
    const ctrl = new AbortController();
    init.signal = ctrl.signal;
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
  }
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* resposta não-JSON */ }
    if (!res.ok) {
      const msg = (data && (data.errors && data.errors[0] && (data.errors[0].description || data.errors[0].code))) ||
        (data && data.message) || `Asaas respondeu ${res.status}`;
      throw new Error(String(msg));
    }
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('O Asaas demorou demais para responder (tempo esgotado).');
    throw e;
  } finally { if (timer) clearTimeout(timer); }
}
async function upsertAsaasSync(cpf, status, asaasId, error) {
  const now = nowISO();
  const existing = await db.prepare('SELECT id FROM asaas_customer_syncs WHERE cpf = ?').get(digits(cpf));
  if (existing) {
    await db.prepare(`UPDATE asaas_customer_syncs SET status = ?, asaas_customer_id = COALESCE(?, asaas_customer_id),
      error_message = ?, synced_at = ?, updated_at = ? WHERE cpf = ?`)
      .run(status, asaasId || null, error || null, status === 'synced' ? now : null, now, digits(cpf));
  } else {
    await db.prepare(`INSERT INTO asaas_customer_syncs (cpf, asaas_customer_id, status, error_message, synced_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(digits(cpf), asaasId || null, status, error || null, status === 'synced' ? now : null, now);
  }
}
// Chave Pix por telefone: DDD (11–99) + 9 + 8 dígitos (celular) ou DDD +
// 8 dígitos começando por 2–5 (fixo).
function isPhoneKey(d) {
  if (/^[1-9][1-9]9\d{8}$/.test(d)) return true;
  if (/^[1-9][1-9][2-5]\d{7}$/.test(d)) return true;
  return false;
}
function pixKeyType(key) {
  const k = String(key || '').trim();
  const d = digits(k);
  if (k.includes('@')) return 'EMAIL';
  if (/^\d{14}$/.test(d)) return 'CNPJ';
  if (/^\d{11}$/.test(d)) {
    // Antes, qualquer sequência de 11 dígitos era classificada como CPF:
    // um celular (DDD + 9 + 8 dígitos) ia para o Asaas como pixKeyType
    // 'CPF' e o envio era recusado. Agora só é CPF se os dígitos
    // verificadores conferirem; se parecer telefone, é PHONE.
    if (validCPF(d)) return 'CPF';
    if (isPhoneKey(d)) return 'PHONE';
    return 'CPF';
  }
  if (/^\+?55?\d{10,11}$/.test(d)) return 'PHONE';
  return 'EVP';
}
async function syncAsaasCustomer(data) {
  // data: {name, cpf, email, phone, birth_date, address_cep, address_street,
  //  address_number, address_neighborhood, address_city, address_state, pix_key}
  // A sincronização com o Asaas não usa conta bancária: o depósito é só
  // via chave Pix.
  const settings = await getAsaasSettings();
  const cpf = digits(data.cpf);
  if (!settings || !settings.api_key) {
    await upsertAsaasSync(cpf, 'pending', null, 'Asaas não conectado.');
    return { ok: false, pending: true };
  }
  // A data de nascimento vai para o Asaas (campo birthDate) sempre que o
  // app a conhece — mesmo quando o chamador não a passou (ex.: sincronizar
  // pela aba Asaas): ela é buscada no perfil do cliente.
  let birthDate = data.birth_date || null;
  if (!birthDate) {
    const acc = await db.prepare('SELECT id FROM client_accounts WHERE cpf = ?').get(cpf);
    if (acc) {
      const prof = await profileRow(acc.id);
      if (prof && prof.birth_date) birthDate = prof.birth_date;
    }
  }
  try {
    const found = await asaasRequest(settings, 'GET', `/customers?cpfCnpj=${cpf}`);
    const notes = [
      data.pix_key ? `Pix: ${data.pix_key}` : null,
      data.address_city && data.address_state ? `Cidade/UF: ${data.address_city}/${data.address_state}` : null,
    ].filter(Boolean).join(' | ');
    const payload = {
      name: data.name,
      cpfCnpj: cpf,
      email: data.email || undefined,
      mobilePhone: data.phone || undefined,
      birthDate: birthDate || undefined,
      postalCode: data.address_cep ? digits(data.address_cep) : undefined,
      address: data.address_street || undefined,
      addressNumber: data.address_number || undefined,
      complement: undefined,
      province: data.address_neighborhood || undefined,
      city: undefined,
      observations: notes || undefined,
    };
    let customer;
    if (found && found.data && found.data.length > 0) {
      customer = await asaasRequest(settings, 'PUT', `/customers/${found.data[0].id}`, payload);
    } else {
      customer = await asaasRequest(settings, 'POST', '/customers', payload);
    }
    await upsertAsaasSync(cpf, 'synced', customer.id, null);
    return { ok: true, asaasCustomerId: customer.id };
  } catch (e) {
    await upsertAsaasSync(cpf, 'failed', null, e.message);
    return { ok: false, error: e.message };
  }
}
// ------------------------------------------------ pagamentos enviados
// Área do administrador "Pagamentos enviados ao cliente": cada envio Pix
// (empréstimo comum ou Pix Parcelado) com status, chave mascarada, taxa e
// comprovante — automático do Asaas (transactionReceiptUrl) ou foto
// anexada manualmente pelo administrador. Só o administrador acessa.
function maskDestination(destination) {
  const raw = String(destination || '').trim();
  const key = raw.replace(/^Pix\s+/i, '').trim();
  if (!key) return raw;
  if (/^QR Code\s+/i.test(key)) return raw; // Pix Parcelado: nome da loja
  if (key.includes('@')) {
    const [user, domain] = key.split('@');
    return `Pix ${user.slice(0, 1)}***@${domain}`;
  }
  const d = digits(key);
  if (d.length >= 10 && /^[+\d\s().-]+$/.test(key)) return `Pix •••${d.slice(-4)}`;
  if (key.length > 8) return `Pix ${key.slice(0, 4)}•••${key.slice(-4)}`;
  return `Pix ${key.slice(0, 1)}•••`;
}
function transferStatusLabel(row) {
  const ps = String(row.provider_status || '').toUpperCase();
  if (row.status === 'done' || ['DONE', 'CONFIRMED', 'COMPLETED'].includes(ps)) return 'done';
  if (row.status === 'failed' || ['FAILED', 'CANCELLED', 'CANCELED'].includes(ps)) return 'failed';
  return 'pending';
}
function transferPublic(row) {
  const status = transferStatusLabel(row);
  return {
    id: row.id,
    loanId: row.loan_id, loan_id: row.loan_id,
    applicationId: row.application_id || null, application_id: row.application_id || null,
    clientName: row.clientName || row.client_name || null,
    clientCpf: row.clientCpf || row.client_cpf || null,
    kind: row.method === 'pix_qrcode' ? 'pix_parcelado' : 'emprestimo',
    amount: row.amount,
    destination: row.destination,
    destinationMasked: maskDestination(row.destination),
    method: row.method,
    provider: row.provider,
    providerTransferId: row.provider_transfer_id || null, provider_transfer_id: row.provider_transfer_id || null,
    providerStatus: row.provider_status || null, provider_status: row.provider_status || null,
    status,
    rawStatus: row.status,
    errorMessage: row.error_message || null, error_message: row.error_message || null,
    receiptUrl: row.receipt_url || null,
    transferFee: row.transfer_fee === null || row.transfer_fee === undefined ? null : Number(row.transfer_fee),
    hasReceiptPhoto: !!row.receipt_photo_data,
    receiptPhotoFilename: row.receipt_photo_filename || null,
    receiptPhotoAt: row.receipt_photo_at || null,
    createdAt: row.created_at, created_at: row.created_at,
    completedAt: row.completed_at || null,
  };
}
async function sentPaymentsRows() {
  return await db.prepare(`SELECT lt.*, l.client_name AS clientName, l.client_cpf AS clientCpf
    FROM loan_transfers lt JOIN loans l ON l.id = lt.loan_id ORDER BY lt.id DESC`).all();
}
// Aplica a resposta do Asaas (GET /transfers/:id ou a criação) num envio:
// status, comprovante automático e taxa. Nunca apaga comprovante já salvo.
async function applyAsaasTransferData(transferId, t) {
  if (!t) return null;
  const status = String(t.status || '').toUpperCase();
  const done = ['DONE', 'CONFIRMED', 'COMPLETED'].includes(status);
  const failed = ['FAILED', 'CANCELLED', 'CANCELED'].includes(status);
  const feeRaw = t.transferFee !== undefined ? t.transferFee : t.fee;
  const fee = feeRaw === undefined || feeRaw === null || !Number.isFinite(Number(feeRaw)) ? null : round2(Number(feeRaw));
  await db.prepare(`UPDATE loan_transfers SET
      provider_status = COALESCE(NULLIF(?, ''), provider_status),
      receipt_url = COALESCE(?, receipt_url),
      transfer_fee = COALESCE(?, transfer_fee),
      status = CASE WHEN ? THEN 'done' WHEN ? THEN 'failed' ELSE status END,
      completed_at = CASE WHEN ? THEN COALESCE(completed_at, ?) ELSE completed_at END
    WHERE id = ?`)
    .run(status, t.transactionReceiptUrl || null, fee, done ? 1 : 0, failed ? 1 : 0, done ? 1 : 0, nowISO(), transferId);
  // Pix Parcelado aguardando autorização: se o Asaas concluiu, o uso
  // também passa a pago (sem duplicar nada).
  if (done) {
    const row = await db.prepare('SELECT loan_id FROM loan_transfers WHERE id = ?').get(transferId);
    if (row && row.loan_id) {
      await db.prepare("UPDATE pix_parcelado_uses SET status = 'paid', provider_status = ?, updated_at = ? WHERE loan_id = ? AND status = 'pending_authorization'")
        .run(status, nowISO(), row.loan_id);
    }
  }
  return await db.prepare(`SELECT lt.*, l.client_name AS clientName, l.client_cpf AS clientCpf
    FROM loan_transfers lt JOIN loans l ON l.id = lt.loan_id WHERE lt.id = ?`).get(transferId);
}
async function attemptDisbursement(loan, app) {
  const settings = await getAsaasSettings();
  // O depósito é só via chave Pix: sem chave Pix não há envio.
  const dest = app.pix_key ? `Pix ${app.pix_key}` : 'Chave Pix não informada';
  const insert = db.prepare(`INSERT INTO loan_transfers
    (loan_id, application_id, amount, destination, method, provider, provider_transfer_id, provider_status, status, error_message, created_at, receipt_url, transfer_fee, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  if (!settings || !settings.api_key) {
    await insert.run(loan.id, app.id, loan.amount, dest, 'pix',
      'local', null, null, 'pending', 'Asaas não conectado: envio ainda não feito pelo Asaas. Conecte o Asaas na aba Asaas e use “Enviar pelo Asaas” neste envio, ou faça a transferência por fora e acompanhe por aqui.', nowISO(), null, null, null);
    return { ok: false, pending: true };
  }
  try {
    if (!app.pix_key) throw new Error('Informe a chave Pix do cliente para o envio.');
    const body = { value: loan.amount, pixAddressKey: app.pix_key, pixKeyType: pixKeyType(app.pix_key) };
    const tr = await asaasRequest(settings, 'POST', '/transfers', body);
    const trStatus = String(tr.status || 'PENDING').toUpperCase();
    const trDone = ['DONE', 'CONFIRMED', 'COMPLETED'].includes(trStatus);
    const feeRaw = tr.transferFee !== undefined ? tr.transferFee : tr.fee;
    await insert.run(loan.id, app.id, loan.amount, dest, 'pix', 'asaas',
      tr.id || null, trStatus, trDone ? 'done' : 'pending', null, nowISO(),
      tr.transactionReceiptUrl || null,
      feeRaw === undefined || feeRaw === null || !Number.isFinite(Number(feeRaw)) ? null : round2(Number(feeRaw)),
      trDone ? nowISO() : null);
    return { ok: true, providerTransferId: tr.id, status: tr.status, receiptUrl: tr.transactionReceiptUrl || null };
  } catch (e) {
    await insert.run(loan.id, app.id, loan.amount, dest, 'pix',
      'asaas', null, null, 'failed', `O Asaas recusou a operação: ${e.message}`, nowISO(), null, null, null);
    return { ok: false, error: e.message };
  }
}

// ------------------------------------------------- consulta de crédito (Serasa via Asaas)
// O Asaas oferece a Consulta Serasa pela API: POST /v3/creditBureauReport
// com `customer` (cliente já cadastrado no Asaas) ou `cpfCnpj`. A resposta
// é um RELATÓRIO EM PDF — o JSON da API só traz id, data, CPF e o link de
// download; a lista de dívidas e o score ficam DENTRO do PDF. Por isso o
// aplicativo guarda a consulta (data, relatório, link do PDF) e o
// administrador registra o resultado (negativado ou sem dívidas, nº de
// dívidas e valor total) depois de ler o relatório. A consulta NÃO bloqueia
// o pedido sozinha: só informa o administrador, que decide.
// Cada consulta custa R$ 16,99 (preço padrão do Asaas) e a conta precisa
// estar habilitada para "Consultas Serasa" via API (liberação pelo gerente
// de contas Asaas). A consulta usa a mesma chave de API do Asaas já
// configurada na aba Asaas — não precisa de outra credencial.
async function latestCreditCheck(cpf) {
  return await db.prepare('SELECT * FROM credit_checks WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(digits(cpf));
}
function creditCheckPublic(row) {
  if (!row) return null;
  let details = null;
  try { details = row.details ? JSON.parse(row.details) : null; } catch { details = null; }
  return {
    id: row.id, cpf: row.cpf, asaasCustomerId: row.asaas_customer_id || null,
    reportId: row.report_id || null, status: row.status,
    negativado: row.negativado === null || row.negativado === undefined ? null : !!row.negativado,
    debtsCount: row.debts_count === null || row.debts_count === undefined ? null : row.debts_count,
    totalAmount: row.total_amount === null || row.total_amount === undefined ? null : row.total_amount,
    score: row.score === null || row.score === undefined ? null : row.score,
    downloadUrl: details ? details.downloadUrl || null : null,
    reportDate: details ? details.dateCreated || null : null,
    checkedAt: row.checked_at, resultRecordedAt: row.result_recorded_at || null,
    errorMessage: row.error_message || null,
    provider: row.provider || 'asaas-serasa',
  };
}
async function runSerasaCreditCheck(settings, cpf) {
  const d = digits(cpf);
  const sync = await db.prepare('SELECT * FROM asaas_customer_syncs WHERE cpf = ?').get(d);
  const body = sync && sync.asaas_customer_id ? { customer: sync.asaas_customer_id } : { cpfCnpj: d };
  // O Asaas pede timeout de ao menos 30 segundos para esta operação.
  const rep = await asaasRequest(settings, 'POST', '/creditBureauReport', body, 45000);
  return { report: rep, asaasCustomerId: sync ? sync.asaas_customer_id : null };
}

// ------------------------------------------- consulta de crédito (Serasa direto)
// Serasa Experian direto (developer.serasaexperian.com.br): o acesso à API
// é comercial — o consultor de vendas da Serasa cria a conta e envia o
// clientId e o clientSecret. A autenticação é OAuth 2.0 no IAM da Serasa:
// POST /security/iam/v1/client-identities/login com Basic Auth
// (clientId:clientSecret em base64); o bearer token devolvido vale 1 hora
// e é reutilizado até quase expirar.
// ATENÇÃO — o que ainda não é público e precisa ser confirmado com o
// consultor quando as credenciais chegarem: o endpoint exato da consulta
// de crédito PF (relatórios Crednet/Concentre/Relato/Credit Bureau estão
// migrando do meio "String" para API; os layouts de retorno ficam no
// Developer Portal, com acesso após o cadastro) e o formato exato do
// corpo da requisição e da resposta. Por isso a URL do endpoint é
// CONFIGURÁVEL nas configurações (aba Asaas → cartão "Serasa direto") e
// o leitor da resposta aceita os formatos conhecidos (abaixo) — se a
// resposta vier num formato diferente, a consulta fica guardada como
// "consultado — aguardando leitura" e o administrador registra o
// resultado manualmente, como já acontece na via Asaas. A consulta NUNCA
// bloqueia o pedido sozinha: só informa o administrador, que decide.
// O preço por consulta do Serasa direto não é público: vem na proposta
// comercial do consultor (na consulta pela web, a Serasa vende pacotes
// de créditos; os valores aparecem no site ao escolher o pacote).
async function getSerasaDirectSettings() {
  const row = await db.prepare('SELECT * FROM serasa_direct_settings WHERE id = 1').get();
  if (row) return row;
  if (process.env.SERASA_DIRECT_CLIENT_ID && process.env.SERASA_DIRECT_CLIENT_SECRET) {
    return {
      client_id: process.env.SERASA_DIRECT_CLIENT_ID,
      client_secret: process.env.SERASA_DIRECT_CLIENT_SECRET,
      environment: process.env.SERASA_DIRECT_ENV || 'homologacao',
      endpoint_url: process.env.SERASA_DIRECT_ENDPOINT_URL || null,
    };
  }
  return null;
}
function serasaDirectPublicSettings() {
  return getSerasaDirectSettings().then((s) => {
    if (!s) return { configured: false, environment: 'homologacao', maskedClientId: null, endpointConfigured: false, endpointUrl: null };
    return {
      configured: true, environment: s.environment || 'homologacao',
      maskedClientId: maskKey(s.client_id), endpointConfigured: !!(s.endpoint_url && String(s.endpoint_url).trim()),
      endpointUrl: s.endpoint_url || null,
    };
  });
}
function serasaDirectHost(environment) {
  // SERASA_DIRECT_BASE_URL existe só para testes locais com um servidor
  // Serasa simulado; em produção ela não é definida e valem os hosts
  // oficiais da Serasa Experian.
  if (process.env.SERASA_DIRECT_BASE_URL) return process.env.SERASA_DIRECT_BASE_URL.replace(/\/$/, '');
  return environment === 'producao'
    ? 'https://api.serasaexperian.com.br'
    : 'https://uat-api.serasaexperian.com.br';
}
// Token OAuth do IAM da Serasa, guardado em memória até quase expirar
// (o token vale 1 hora, segundo a documentação do Developer Portal).
let serasaDirectTokenCache = { token: null, expiresAt: 0, clientId: null };
async function serasaDirectToken(settings) {
  const now = Date.now();
  if (serasaDirectTokenCache.token && serasaDirectTokenCache.expiresAt > now + 60000 &&
      serasaDirectTokenCache.clientId === settings.client_id) {
    return serasaDirectTokenCache.token;
  }
  const url = serasaDirectHost(settings.environment) + '/security/iam/v1/client-identities/login';
  const basic = Buffer.from(`${settings.client_id}:${settings.client_secret}`).toString('base64');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Basic ${basic}` },
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* resposta não-JSON */ }
    if (!res.ok) {
      const msg = (data && (data.message || data.error || data.error_description)) || `Serasa respondeu ${res.status}`;
      throw new Error(msg);
    }
    const token = data && (data.accessToken || data.access_token || data.token || data.idToken);
    if (!token) throw new Error('A resposta do login da Serasa não trouxe o token de acesso (campo accessToken). Confirme o formato com o consultor da Serasa.');
    // O token vale 1 hora: o cache usa 55 minutos de segurança.
    const ttlMs = (data && Number(data.expiresIn) > 0 ? Number(data.expiresIn) : 3600) * 1000;
    serasaDirectTokenCache = { token, expiresAt: now + Math.min(ttlMs, 55 * 60 * 1000), clientId: settings.client_id };
    return token;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('O login na Serasa demorou demais (timeout de 30 segundos).');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
// Lê o resultado da consulta direta nos formatos conhecidos. Formato 1:
// "Serasa Recomenda" (anotacoesNegativas com totais de PEFIN/REFIN,
// dívida vencida e protesto, e bloco score). Formato 2: genérico
// (possui_restricao + ocorrencias com valor + scores). Se nenhum dos dois
// for reconhecido, devolve nulos — a consulta fica como "aguardando
// leitura" e o administrador registra o resultado manualmente.
function parseSerasaDirectResult(data) {
  if (!data || typeof data !== 'object') return { negativado: null, debtsCount: null, totalAmount: null, score: null };
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  let debtsCount = null, totalAmount = null, score = null, negativado = null;
  const an = data.anotacoesNegativas || data.negativeAnnotations || null;
  if (an && typeof an === 'object') {
    const counts = [an.quantidadeTotalPefin, an.quantidadeTotalRefin, an.quantidadeTotalDividaVencida, an.quantidadeTotalProtesto].map(num);
    const totals = [an.valorTotalPefin, an.valorTotalRefin, an.valorTotalDividaVencida, an.valorTotalProtesto].map(num);
    if (counts.some((c) => c !== null) || totals.some((t) => t !== null)) {
      debtsCount = counts.reduce((s, c) => s + (c || 0), 0);
      totalAmount = round2(totals.reduce((s, t) => s + (t || 0), 0));
      negativado = debtsCount > 0;
    }
  }
  if (negativado === null && typeof data.possui_restricao === 'boolean') {
    negativado = data.possui_restricao;
    if (Array.isArray(data.ocorrencias)) {
      debtsCount = data.ocorrencias.length;
      totalAmount = round2(data.ocorrencias.reduce((s, o) => s + (num(o && o.valor) || 0), 0));
    } else { debtsCount = negativado ? 1 : 0; totalAmount = negativado ? null : 0; }
  }
  const sc = data.score;
  if (sc && typeof sc === 'object') score = num(sc.score ?? sc.value ?? sc.scoreValue);
  else score = num(data.score);
  if (Array.isArray(data.scores) && data.scores.length) score = num(data.scores[0].score ?? data.scores[0].value) ?? score;
  return { negativado, debtsCount, totalAmount, score };
}
async function runSerasaDirectCreditCheck(settings, cpf) {
  const endpointUrl = String(settings.endpoint_url || '').trim();
  if (!endpointUrl) throw new Error('URL do endpoint da consulta Serasa direta não configurada. Cole a URL informada pelo consultor da Serasa nas configurações (aba Asaas → cartão "Serasa direto").');
  let url;
  try { url = new URL(endpointUrl); } catch { throw new Error('URL do endpoint da consulta Serasa direta inválida. Confira a URL informada pelo consultor da Serasa.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('URL do endpoint da consulta Serasa direta inválida (precisa começar com https://).');
  const token = await serasaDirectToken(settings);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45000);
  try {
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ cpf: digits(cpf) }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* resposta não-JSON */ }
    if (!res.ok) {
      const msg = (data && (data.message || data.error || data.error_description)) || `Serasa respondeu ${res.status}`;
      throw new Error(msg);
    }
    return { data, parsed: parseSerasaDirectResult(data) };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('A consulta ao Serasa demorou demais (timeout de 45 segundos).');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------- loan helpers
async function loanInstallments(loan, today = todayStr()) {
  const paid = await db.prepare('SELECT installment, amount, late_interest_amount FROM payments WHERE loan_id = ?').all(loan.id);
  // payments.amount é o total recebido; a parte de juros de atraso
  // fica em late_interest_amount e NÃO abate o principal da parcela.
  const paidMap = new Map();
  const latePaidMap = new Map();
  for (const p of paid) {
    const late = round2(p.late_interest_amount || 0);
    paidMap.set(p.installment, round2((paidMap.get(p.installment) || 0) + p.amount - late));
    latePaidMap.set(p.installment, round2((latePaidMap.get(p.installment) || 0) + late));
  }
  const charges = await db.prepare('SELECT * FROM installment_charges WHERE loan_id = ?').all(loan.id);
  const chargeMap = new Map();
  for (const c of charges) {
    for (const covered of chargeInstallments(c)) chargeMap.set(`${covered}:${c.method}`, c);
  }
  const out = [];
  for (let i = 1; i <= loan.installments; i++) {
    const due = addDays(loan.start_date, i - 1);
    const paidAmt = paidMap.get(i) || 0;
    const remaining = round2(loan.installment_amount - paidAmt);
    let status = 'upcoming';
    if (remaining <= 0) status = 'paid';
    else if (due < today) status = 'overdue';
    // Juros de atraso do dia sobre o saldo vencido (parcela paga não
    // acumula; pagamento parcial mantém juros sobre o saldo restante).
    const late = remaining > 0.005
      ? lateInterestFor(remaining, due, today)
      : { daysOverdue: 0, chargedDays: 0, lateInterest: 0, lateRate: LATE_INTEREST_RATE, updatedAmount: 0 };
    out.push({
      installment: i, dueDate: due, amount: loan.installment_amount,
      paid: paidAmt, remaining, status,
      daysOverdue: late.daysOverdue, lateChargedDays: late.chargedDays,
      lateInterest: late.lateInterest, lateRate: late.lateRate,
      lateInterestPaid: latePaidMap.get(i) || 0,
      updatedAmount: remaining > 0.005 ? late.updatedAmount : 0,
      pix: chargeMap.get(`${i}:pix`) || null,
      boleto: chargeMap.get(`${i}:boleto`) || null,
    });
  }
  // Parcelas estornadas: o estorno aprovado fica registrado em
  // refund_requests (status 'refunded') e a parcela passa a aparecer como
  // estornada no detalhe do empréstimo e na área do cliente. O valor pago
  // continua no histórico e o estorno sai do caixa — a dívida não volta.
  const refundedRows = await db.prepare("SELECT installment, amount FROM refund_requests WHERE loan_id = ? AND status = 'refunded'").all(loan.id);
  const refundedMap = new Map();
  for (const x of refundedRows) refundedMap.set(x.installment, round2((refundedMap.get(x.installment) || 0) + x.amount));
  for (const item of out) {
    const ra = refundedMap.get(item.installment) || 0;
    if (ra > 0) {
      item.refundedAmount = ra;
      if (ra >= item.paid) item.status = 'refunded';
    }
  }
  return out;
}
async function loanSummary(loan) {
  const paidRow = await db.prepare(
    'SELECT COALESCE(SUM(amount), 0) AS t, COALESCE(SUM(late_interest_amount), 0) AS late FROM payments WHERE loan_id = ?').get(loan.id);
  const paid = round2(paidRow.t - (paidRow.late || 0));
  const lateInterestPaid = round2(paidRow.late || 0);
  const remaining = round2(loan.total_to_pay - paid);
  const inst = await loanInstallments(loan);
  const dueToday = inst.filter((x) => x.dueDate === todayStr() && x.status !== 'paid')
    .reduce((s, x) => s + x.remaining, 0);
  // Atraso já com os juros do dia: é o valor atualizado a receber.
  const overdue = inst.filter((x) => x.status === 'overdue')
    .reduce((s, x) => s + x.updatedAmount, 0);
  const lateInterestOpen = inst.reduce((s, x) => s + (x.lateInterest || 0), 0);
  // Telefone do cliente para os botões de WhatsApp do administrador
  // (conta do site primeiro; cadastro do operador como reserva).
  const acc = loan.client_cpf
    ? await db.prepare('SELECT phone FROM client_accounts WHERE cpf = ?').get(loan.client_cpf) : null;
  const cli = !acc && loan.client_cpf
    ? await db.prepare('SELECT phone FROM clients WHERE cpf = ?').get(loan.client_cpf) : null;
  const clientPhone = (acc && acc.phone) || (cli && cli.phone) || '';
  return {
    ...loan, paid, remaining, dueToday: round2(dueToday), overdue: round2(overdue),
    lateInterestOpen: round2(lateInterestOpen), lateInterestPaid,
    remainingUpdated: round2(remaining + lateInterestOpen),
    installmentsDetail: inst, clientPhone,
  };
}
async function getClientLimit(cpf) {
  const row = await db.prepare('SELECT limit_amount, approved_status FROM clients WHERE cpf = ?').get(digits(cpf));
  return row || null;
}

// ------------------------------------------------ um pedido/empréstimo por vez
// Regra pedida pelo Diego: o cliente só pode ter um pedido ou empréstimo
// por vez. Novo pedido (formulário ou chat) é bloqueado enquanto houver
// pedido em análise ('pending'), aguardando o aceite do cliente
// ('awaiting_acceptance') ou empréstimo ativo ainda não quitado. Libera
// quando o pedido é recusado pelo administrador, recusado/cancelado pelo
// cliente (contraproposta recusada) ou o empréstimo é quitado/cancelado.
async function negativadoForCpf(cpfRaw) {
  const cpf = digits(cpfRaw);
  const loans = await db.prepare("SELECT * FROM loans WHERE client_cpf = ? AND status = 'active'").all(cpf);
  for (const loan of loans) {
    const inst = await loanInstallments(loan);
    const bad = inst.find((x) => x.status === 'overdue' && x.remaining > 0.005 && x.daysOverdue > 1);
    if (bad) return { negativado: true, loanId: loan.id, installment: bad.installment, dueDate: bad.dueDate, daysOverdue: bad.daysOverdue, updatedAmount: bad.updatedAmount };
  }
  return { negativado: false };
}
async function requestBlockForCpf(cpfRaw) {
  const cpf = digits(cpfRaw);
  const neg = await negativadoForCpf(cpf);
  if (neg.negativado) return { blocked: true, type: 'negativado', loanId: neg.loanId, daysOverdue: neg.daysOverdue, reason: 'Seu CPF está negativado no Agora Empréstimos por parcela em atraso há mais de 1 dia. Quite a parcela vencida para voltar a pedir.' };
  const open = await db.prepare(
    "SELECT * FROM loan_applications WHERE cpf = ? AND status IN ('pending', 'awaiting_acceptance') ORDER BY id DESC LIMIT 1"
  ).get(cpf);
  if (open) {
    const awaiting = open.status === 'awaiting_acceptance';
    return {
      blocked: true,
      type: awaiting ? 'awaiting_acceptance' : 'pending',
      applicationId: open.id,
      createdAt: open.created_at,
      reason: awaiting
        ? 'Você já tem um pedido aguardando a sua confirmação. Aceite ou recuse a proposta para pedir outro.'
        : 'Você já tem um pedido em análise. Aguarde a resposta para pedir outro.',
    };
  }
  // Pix Parcelado é crédito pré-aprovado à parte: não bloqueia pedido de
  // empréstimo nem é bloqueado por ele (só consome o limite próprio).
  const loans = await db.prepare("SELECT * FROM loans WHERE client_cpf = ? AND status = 'active' AND model != 'pix_parcelado' ORDER BY id DESC").all(cpf);
  for (const loan of loans) {
    const paidRow = await db.prepare('SELECT COALESCE(SUM(amount), 0) AS t, COALESCE(SUM(late_interest_amount), 0) AS late FROM payments WHERE loan_id = ?').get(loan.id);
    const paid = round2(paidRow.t - (paidRow.late || 0));
    const remaining = round2(loan.total_to_pay - paid);
    if (remaining > 0.005) {
      const inst = await loanInstallments(loan);
      return {
        blocked: true,
        type: 'active_loan',
        loanId: loan.id,
        remaining,
        installmentsRemaining: inst.filter((x) => x.remaining > 0.005).length,
        overdueInstallments: inst.filter((x) => x.status === 'overdue').length,
        reason: 'Você já tem um empréstimo em andamento. Quite todas as parcelas para pedir outro.',
      };
    }
  }
  return { blocked: false, type: null, reason: null };
}
function requestStatePublic(block) {
  return {
    canRequestLoan: !block.blocked,
    requestBlockReason: block.blocked ? block.reason : null,
    requestBlock: block.blocked ? block : null,
  };
}

// ------------------------------------------ Limite de Crédito Pix Parcelado
// Crédito pré-aprovado: o administrador define o limite do cliente e ele
// paga compras colando/lendo um QR Code Pix na área do cliente. Dentro do
// limite (e sem parcela vencida), o site paga o QR pelo Asaas
// (POST /v3/pix/qrCodes/pay) e parcela para o cliente com a mesma taxa
// dos empréstimos (9,40% do valor em cada parcela). A regra "um
// empréstimo por vez" não se aplica aqui; o uso consome limite.
// Limite disponível = limite definido − principal em aberto dos usos.
// O principal volta proporcionalmente: cada parcela paga devolve
// (valor da compra ÷ total a pagar) × valor pago de principal.
// Ex.: compra de R$ 50 em 5x de R$ 14,70 — pagar 1 parcela devolve
// R$ 10,00 de limite.
async function pixParceladoState(cpfRaw) {
  const cpf = digits(cpfRaw);
  const clientRow = await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(cpf);
  const limit = clientRow && clientRow.pix_parcelado_limit ? round2(clientRow.pix_parcelado_limit) : 0;
  const uses = await db.prepare(
    "SELECT * FROM pix_parcelado_uses WHERE client_cpf = ? AND status IN ('awaiting_approval', 'processing', 'paid', 'pending_authorization', 'rejected') ORDER BY id DESC"
  ).all(cpf);
  let used = 0;
  const history = [];
  for (const use of uses) {
    // Recusado pelo administrador não consome limite (reserva liberada).
    let principalOpen = use.status === 'rejected' ? 0 : use.amount;
    let loan = null;
    if (use.loan_id) {
      loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(use.loan_id);
      if (loan && loan.status === 'cancelled') principalOpen = 0;
      else if (loan) {
        const paidRow = await db.prepare('SELECT COALESCE(SUM(amount), 0) AS t, COALESCE(SUM(late_interest_amount), 0) AS late FROM payments WHERE loan_id = ?').get(loan.id);
        const paid = round2(paidRow.t - (paidRow.late || 0));
        const principalReturned = loan.total_to_pay > 0
          ? Math.min(loan.amount, round2(paid * loan.amount / loan.total_to_pay)) : 0;
        principalOpen = Math.max(0, round2(loan.amount - principalReturned));
      }
    }
    used = round2(used + principalOpen);
    history.push({
      id: use.id, loanId: use.loan_id, amount: use.amount, installments: use.installments,
      installmentAmount: clientInstallment(use.amount, use.installments),
      totalToPay: round2(clientInstallment(use.amount, use.installments) * use.installments),
      receiverName: use.receiver_name, receiverCity: use.receiver_city,
      status: use.status, providerStatus: use.provider_status,
      rejectionReason: use.rejection_reason || null, errorMessage: use.error_message || null,
      principalOpen, createdAt: use.created_at,
    });
  }
  return {
    enabled: limit > 0,
    limit,
    used,
    available: Math.max(0, round2(limit - used)),
    history,
  };
}
async function clientHasOverdueInstallment(cpfRaw) {
  const loans = await db.prepare("SELECT * FROM loans WHERE client_cpf = ? AND status = 'active'").all(digits(cpfRaw));
  for (const loan of loans) {
    const inst = await loanInstallments(loan);
    if (inst.some((x) => x.status === 'overdue' && x.remaining > 0.005)) return true;
  }
  return false;
}
function decodePixParceladoPayload(payloadRaw) {
  // Só apara as pontas e quebras de linha da colagem: o nome do
  // recebedor pode ter espaços e removê-los quebraria os comprimentos EMV.
  const payload = String(payloadRaw || '').trim().replace(/[\r\n]+/g, '');
  if (!payload) return { ok: false, error: 'Cole o código Pix copia-e-cola da compra.' };
  const v = validatePixPayload(payload, {}, { allowMissingAmount: true });
  if (!v.ok) return { ok: false, error: `Código Pix inválido (${v.error}). Confira se copiou o código inteiro da compra.` };
  return {
    ok: true, payload,
    receiverName: v.name, receiverCity: v.city,
    amount: v.amount, txid: v.txid, key: v.key, url: v.url,
    description: v.description || null,
    payloadHash: crypto.createHash('sha256').update(payload, 'utf8').digest('hex'),
  };
}

// ------------------------------------------------ contrato de empréstimo
function fmtDateBR(isoDate) {
  const s = String(isoDate || '').slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : s;
}
function fmtDateTimeBR(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}
function siteOrigin(req) {
  try {
    const origin = req && req.headers && req.headers.origin;
    if (origin && /^https?:\/\/[^/]+$/.test(origin)) return origin;
    const host = req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host);
    if (host) {
      const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
      return `${proto}://${host}`;
    }
  } catch {}
  return SITE_URL.replace(/\/$/, '');
}
function contractPublic(row, { withText = false } = {}) {
  if (!row) return null;
  const out = {
    id: row.id,
    loanId: row.loan_id,
    applicationId: row.application_id,
    status: row.status,
    contractHash: row.contract_hash,
    signPath: `/contrato/${row.token}`,
    pdfPath: `/contrato/${row.token}/pdf`,
    emailSentAt: row.email_sent_at || null,
    signedName: row.signed_name || null,
    signedCpf: row.signed_cpf || null,
    signedAt: row.signed_at || null,
    faceSigned: !!row.signed_face_data,
    auditStatus: row.audit_status || null,
    auditedAt: row.audited_at || null,
    createdAt: row.created_at,
  };
  if (withText) out.contractText = row.contract_text;
  return out;
}
async function latestContractForCpf(cpfRaw) {
  return await db.prepare('SELECT * FROM loan_contracts WHERE client_cpf = ? ORDER BY id DESC LIMIT 1').get(digits(cpfRaw)) || null;
}
// ------------------------------------------------------ PDF do contrato
// Gerador de PDF próprio, sem dependência externa (o deploy é serverless
// na Vercel): monta o documento a partir do snapshot do texto do contrato
// (loan_contracts.contract_text), com cabeçalho verde do Agora Empréstimos,
// cláusulas numeradas, quebra de páginas e rodapé com numeração. Fontes
// padrão Helvetica/Helvetica-Bold (WinAnsi), então os acentos do pt-BR
// saem corretos sem embutir fonte. Depois da assinatura, o PDF ganha a
// seção final "Assinatura eletrônica" com nome, CPF mascarado, data/hora,
// IP e hash SHA-256.
function maskCpf(cpf) {
  const d = digits(cpf);
  if (d.length !== 11) return fmtCPF(cpf);
  return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
}
// Caracteres tipográficos nos códigos WinAnsi correspondentes.
const PDF_CHAR_MAP = {
  '–': '\x96', '—': '\x97', '“': '\x93', '”': '\x94', '‘': '\x91', '’': '\x92',
  '•': '\x95', '✓': '', '…': '\x85', '\u00a0': ' ',
};
function pdfSafeText(s) {
  return String(s || '').split('').map((ch) => {
    if (PDF_CHAR_MAP[ch] !== undefined) return PDF_CHAR_MAP[ch];
    const code = ch.charCodeAt(0);
    // WinAnsi cobre o latim-1 (acentos do pt-BR, º, ª, §, R$ etc.).
    return code <= 0xff ? ch : '-';
  }).join('');
}
function pdfEscape(s) {
  return pdfSafeText(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}
// Largura aproximada de um caractere Helvetica (fração do tamanho da
// fonte), suficiente para quebrar as linhas sem estourar a margem.
function pdfCharFactor(ch, bold) {
  let f;
  if (ch === ' ') f = 0.278;
  else if ("ilj.,:;'!|".includes(ch)) f = 0.28;
  else if ('ftr()[]-'.includes(ch)) f = 0.36;
  else if ('mwMW'.includes(ch)) f = 0.86;
  else if (ch >= '0' && ch <= '9') f = 0.556;
  else if (ch >= 'A' && ch <= 'Z') f = 0.67;
  else if ('ÁÀÂÃÉÊÍÓÔÕÚÇ'.includes(ch)) f = 0.67;
  else f = 0.5;
  return bold ? f * 1.04 : f;
}
function pdfTextWidth(text, size, bold) {
  let w = 0;
  for (const ch of pdfSafeText(text)) w += pdfCharFactor(ch, bold) * size;
  return w;
}
function wrapPdfText(text, size, bold, maxWidth) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && pdfTextWidth(candidate, size, bold) > maxWidth) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
    // Palavra sozinha maior que a linha (ex.: hash): quebra na força.
    while (pdfTextWidth(current, size, bold) > maxWidth && current.length > 1) {
      let cut = current.length - 1;
      while (cut > 1 && pdfTextWidth(current.slice(0, cut), size, bold) > maxWidth) cut--;
      lines.push(current.slice(0, cut));
      current = current.slice(cut);
    }
  }
  if (current) lines.push(current);
  return lines;
}
function buildContractPdf(contract) {
  const PAGE_W = 595; const PAGE_H = 842; const MARGIN = 56;
  const CONTENT_W = PAGE_W - MARGIN * 2;
  const GREEN = '0.043 0.478 0.243';
  const GREEN_DARK = '0.027 0.361 0.180';
  const GOLD = '0.949 0.718 0.027';
  const TEXT = '0.078 0.125 0.102';
  const MUTED = '0.357 0.420 0.384';
  const signed = contract && contract.status === 'signed';

  // Monta as linhas renderizáveis a partir do snapshot do contrato.
  const rendered = [];
  const pushWrapped = (text, opts = {}) => {
    const size = opts.size || 10.5;
    const indent = opts.indent || 0;
    const wrapped = wrapPdfText(text, size, !!opts.bold, CONTENT_W - indent);
    wrapped.forEach((line, i) => {
      rendered.push({
        text: line, size, bold: !!opts.bold, color: opts.color || TEXT,
        x: MARGIN + indent + (opts.center ? Math.max(0, (CONTENT_W - pdfTextWidth(line, size, !!opts.bold)) / 2) : 0),
        leading: opts.leading || size * 1.45,
        spaceBefore: i === 0 ? (opts.spaceBefore || 0) : 0,
        heading: !!opts.heading && i === 0,
      });
    });
  };
  const rawLines = String((contract && contract.contract_text) || '').split('\n');
  rawLines.forEach((raw, idx) => {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { rendered.push({ text: '', size: 10.5, leading: 7, spaceBefore: 0 }); return; }
    if (idx === 0) { // título do documento
      pushWrapped(line.trim(), { size: 15, bold: true, color: GREEN_DARK, center: true, leading: 20, spaceBefore: 2 });
      return;
    }
    if (/^\d+\.\s+[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ][A-ZÁÀÂÃÉÊÍÓÔÕÚÇ ]+$/.test(line.trim())) {
      pushWrapped(line.trim(), { size: 11.5, bold: true, color: GREEN_DARK, leading: 16, spaceBefore: 10, heading: true });
      return;
    }
    if (/^(CREDOR|DEVEDOR):/.test(line.trim())) {
      pushWrapped(line.trim(), { size: 10.5, leading: 15, spaceBefore: 2 });
      return;
    }
    if (/^\s+Parcela \d+ de \d+/.test(line)) {
      pushWrapped(line.trim(), { size: 10, indent: 16, leading: 14 });
      return;
    }
    pushWrapped(line.trim(), { size: 10.5, leading: 15 });
  });

  // Seção final de assinatura (área de assinatura / dados registrados).
  pushWrapped('ASSINATURA ELETRÔNICA', { size: 11.5, bold: true, color: GREEN_DARK, leading: 16, spaceBefore: 16, heading: true });
  if (signed) {
    pushWrapped(`Assinado eletronicamente por ${contract.signed_name || ''}, CPF ${maskCpf(contract.signed_cpf || contract.client_cpf || '')}, em ${fmtDateTimeBR(contract.signed_at)} (horário de Brasília).`, { size: 10.5, leading: 15 });
    if (contract.signed_ip) pushWrapped(`Endereço IP registrado na assinatura: ${contract.signed_ip}.`, { size: 10.5, leading: 15 });
    pushWrapped('A assinatura foi feita pelo link de assinatura online enviado ao e-mail do DEVEDOR, com nome, CPF e aceite registrados, nos termos do art. 10, § 2º, da Medida Provisória nº 2.200-2/2001.', { size: 10.5, leading: 15 });
  } else {
    pushWrapped('Aguardando assinatura: o DEVEDOR assina eletronicamente pelo link de assinatura online enviado ao seu e-mail, informando nome completo e CPF e confirmando o aceite dos termos deste contrato.', { size: 10.5, leading: 15 });
    rendered.push({ text: '', size: 10.5, leading: 22, spaceBefore: 0 });
    pushWrapped('________________________________________', { size: 10.5, color: MUTED, leading: 15 });
    pushWrapped('Assinatura do DEVEDOR (eletrônica, pelo link enviado por e-mail)', { size: 9.5, color: MUTED, leading: 13 });
  }
  if (contract && contract.contract_hash) {
    pushWrapped('Código de verificação do documento (hash SHA-256):', { size: 9, color: MUTED, leading: 13, spaceBefore: 12 });
    pushWrapped(contract.contract_hash, { size: 8.5, color: MUTED, leading: 12 });
  }

  // Pagina as linhas (cabeçalho maior na 1ª página, rodapé em todas).
  const pages = [];
  let page = [];
  let y = PAGE_H - 104;
  const BOTTOM = 64;
  const newPage = () => { pages.push(page); page = []; y = PAGE_H - 64; };
  rendered.forEach((line, i) => {
    const needed = (line.spaceBefore || 0) + line.leading;
    const next = rendered[i + 1];
    // Título de cláusula não fica sozinho no fim da página.
    const keepWithNext = line.heading && next ? needed + (next.spaceBefore || 0) + next.leading : needed;
    if (y - keepWithNext < BOTTOM && page.length) newPage();
    y -= (line.spaceBefore || 0) + line.leading;
    if (line.text) page.push({ ...line, y });
  });
  pages.push(page);

  const textOp = (text, x, yy, size, bold, color) =>
    `BT /${bold ? 'F2' : 'F1'} ${size} Tf ${color} rg ${x.toFixed(1)} ${yy.toFixed(1)} Td (${pdfEscape(text)}) Tj ET`;
  const pageStreams = pages.map((lines, pageIdx) => {
    const ops = [];
    if (pageIdx === 0) {
      ops.push(`${GREEN} rg 0 ${PAGE_H - 72} ${PAGE_W} 72 re f`);
      ops.push(`${GOLD} rg 0 ${PAGE_H - 76} ${PAGE_W} 4 re f`);
      ops.push(textOp('Agora Empréstimos', MARGIN, PAGE_H - 40, 20, true, '1 1 1'));
      ops.push(textOp('EMPRÉSTIMOS DIÁRIOS - SURUBIM/PE', MARGIN, PAGE_H - 58, 9, false, '1 1 1'));
      const right1 = `Contrato nº ${contract ? contract.loan_id : ''}`;
      const right2 = signed ? 'Assinado eletronicamente' : 'Aguardando assinatura';
      ops.push(textOp(right1, PAGE_W - MARGIN - pdfTextWidth(right1, 11, true), PAGE_H - 40, 11, true, '1 1 1'));
      ops.push(textOp(right2, PAGE_W - MARGIN - pdfTextWidth(right2, 9, false), PAGE_H - 58, 9, false, '1 1 1'));
    } else {
      ops.push(textOp(`Agora Empréstimos - Contrato nº ${contract ? contract.loan_id : ''}`, MARGIN, PAGE_H - 40, 9, true, GREEN_DARK));
      ops.push(`${GREEN} rg ${MARGIN} ${PAGE_H - 48} ${CONTENT_W} 1.2 re f`);
    }
    for (const line of lines) ops.push(textOp(line.text, line.x, line.y, line.size, line.bold, line.color));
    // Rodapé com numeração.
    ops.push(`0.875 0.906 0.882 rg ${MARGIN} 48 ${CONTENT_W} 0.8 re f`);
    ops.push(textOp('Agora Empréstimos - Surubim/PE', MARGIN, 36, 8.5, false, MUTED));
    const pageLabel = `Página ${pageIdx + 1} de ${pages.length}`;
    ops.push(textOp(pageLabel, PAGE_W - MARGIN - pdfTextWidth(pageLabel, 8.5, false), 36, 8.5, false, MUTED));
    return ops.join('\n');
  });

  // Monta os objetos do PDF com tabela xref de deslocamentos exatos.
  const objects = [];
  const addObject = (body) => { objects.push(body); return objects.length; };
  const fontRegular = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontBold = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const pageObjectIds = [];
  const contentObjectIds = pageStreams.map((stream) => {
    const bytes = Buffer.from(stream, 'latin1');
    return addObject(Buffer.concat([
      Buffer.from(`<< /Length ${bytes.length} >>\nstream\n`, 'latin1'),
      bytes,
      Buffer.from('\nendstream', 'latin1'),
    ]));
  });
  // O objeto Pages precisa existir antes das páginas que o referenciam;
  // reserva o número e preenche depois de conhecer os ids das páginas.
  const pagesId = objects.length + 1;
  objects.push(null);
  pageStreams.forEach((stream, i) => {
    pageObjectIds.push(addObject(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] `
      + `/Resources << /Font << /F1 ${fontRegular} 0 R /F2 ${fontBold} 0 R >> >> `
      + `/Contents ${contentObjectIds[i]} 0 R >>`));
  });
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>`;
  const catalogId = addObject(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  const infoId = addObject(
    `<< /Title (${pdfEscape(`Contrato de empréstimo nº ${contract ? contract.loan_id : ''} - Agora Empréstimos`)}) `
    + '/Author (Agora Empréstimos) /Creator (Agora Empréstimos) >>');

  const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets = [0];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'latin1');
    const chunk = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), buf, Buffer.from('\nendobj\n', 'latin1'),
    ]);
    chunks.push(chunk);
    offset += chunk.length;
  });
  const xrefStart = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\n`
    + `startxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}
function contractPdfFilename(contract) {
  return `contrato-agora-emprestimos-${contract ? contract.loan_id : 'contrato'}.pdf`;
}
function sendContractPdf(res, contract) {
  const pdf = buildContractPdf(contract);
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${contractPdfFilename(contract)}"`,
    'Content-Length': pdf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(pdf);
}
// Anexo do PDF para os e-mails do contrato (Brevo). Se a geração falhar,
// devolve undefined e o e-mail sai sem anexo, sem quebrar o fluxo.
function contractPdfAttachment(contract, filename) {
  try {
    if (!contract) return undefined;
    return [{ name: filename || contractPdfFilename(contract), content: buildContractPdf(contract).toString('base64') }];
  } catch (e) {
    console.error('Anexo PDF do contrato falhou:', (e && e.message) || 'erro desconhecido');
    return undefined;
  }
}
// Texto completo do contrato (documento formal: mostra parcela e total).
// Só usa os dados do pedido/empréstimo e "Agora Empréstimos, Surubim/PE".
async function buildContractText(app, loan, pixUse) {
  const settings = await getAppSettings().catch(() => null);
  const receivePixKey = settings && settings.receive_pix_key ? settings.receive_pix_key : null;
  const address = [
    app.address_street ? `${app.address_street}, ${app.address_number || ''}` : '',
    app.address_complement || '',
    app.address_neighborhood || '',
    app.address_city && app.address_state ? `${app.address_city}/${app.address_state}` : '',
    app.address_cep ? `CEP ${app.address_cep}` : '',
  ].filter(Boolean).join(' — ');
  const dueLines = [];
  for (let i = 1; i <= loan.installments; i++) {
    dueLines.push(`  Parcela ${i} de ${loan.installments} — vencimento em ${fmtDateBR(addDays(loan.start_date, i - 1))} — ${fmtBRL(loan.installment_amount)}`);
  }
  const isPixParcelado = loan.model === 'pix_parcelado' || !!pixUse;
  const lines = [
    isPixParcelado ? 'CONTRATO DE CRÉDITO — PIX PARCELADO — AGORA EMPRÉSTIMOS' : 'CONTRATO DE EMPRÉSTIMO — AGORA EMPRÉSTIMOS',
    '',
    `Contrato nº ${loan.id} (${isPixParcelado ? 'Pix Parcelado' : 'empréstimo'} nº ${loan.id}${app.id ? `, pedido nº ${app.id}` : ''})`,
    '',
    'CREDOR: Agora Empréstimos, Surubim/PE.',
    '',
    `DEVEDOR: ${app.full_name}, CPF ${fmtCPF(app.cpf)}, e-mail ${app.email}, telefone ${app.phone}${address ? `, endereço: ${address}` : ''}.`,
    '',
    '1. OBJETO E VALORES',
    ...(isPixParcelado
      ? [`1.1. Dentro do limite de crédito pré-aprovado do DEVEDOR, o CREDOR pagou, via Pix (QR Code), a compra indicada pelo DEVEDOR no valor de ${fmtBRL(loan.amount)}${pixUse && pixUse.receiver_name ? `, ao recebedor ${pixUse.receiver_name}${pixUse.receiver_city ? ` (${pixUse.receiver_city})` : ''}` : ''}. O DEVEDOR reconhece a dívida e pagará ao CREDOR nas parcelas abaixo.`]
      : [`1.1. O CREDOR concede ao DEVEDOR um empréstimo no valor liberado de ${fmtBRL(loan.amount)}, enviado para a chave Pix informada pelo DEVEDOR no pedido${app.pix_key ? ` (${app.pix_key})` : ''}.`]),
    `1.2. O DEVEDOR pagará o total de ${fmtBRL(loan.total_to_pay)}, em ${loan.installments} parcela(s) diária(s) de ${fmtBRL(loan.installment_amount)} cada.`,
    `1.3. Data de início: ${fmtDateBR(loan.start_date)}. Vencimentos das parcelas:`,
    ...dueLines,
    '',
    '2. FORMA DE PAGAMENTO',
    '2.1. As parcelas são pagas pelo aplicativo/site do Agora Empréstimos, por Pix ou boleto gerados na área do cliente, até a data de vencimento de cada parcela.',
    ...(receivePixKey ? [`2.2. Chave Pix de recebimento das parcelas: ${receivePixKey}.`] : []),
    '2.3. O pagamento só é considerado feito quando confirmado pelo sistema; guarde o comprovante de cada pagamento.',
    '',
    '3. ATRASO E INADIMPLÊNCIA',
    '3.1. Parcela vencida e não paga caracteriza inadimplência. Em caso de atraso, o CREDOR poderá cobrar o valor vencido, suspender novos empréstimos ao DEVEDOR e adotar as medidas de cobrança cabíveis, inclusive o registro da dívida nos órgãos de proteção ao crédito, na forma da lei.',
    '3.2. Sobre o saldo vencido de cada parcela incidem juros de atraso de 5,90% (cinco vírgula noventa por cento) ao dia, calculados de forma simples (5,90% multiplicado pelo número de dias de atraso, sem capitalização), a partir do dia seguinte ao vencimento até o pagamento. Exemplo: parcela de R$ 29,40 vencida há 1 dia é paga por R$ 31,13; vencida há 2 dias, por R$ 32,87. No dia do vencimento não há juros de atraso, e parcela paga não acumula juros. Em pagamento parcial, os juros continuam incidindo sobre o saldo vencido restante. O valor atualizado do dia aparece na área do cliente ("Minhas parcelas") e é o valor da cobrança Pix/boleto gerada.',
    '3.3. O DEVEDOR deve manter seus dados de contato atualizados para receber avisos de vencimento e de cobrança.',
    '',
    '4. QUITAÇÃO ANTECIPADA',
    '4.1. O DEVEDOR pode quitar antecipadamente, a qualquer tempo, o saldo restante do empréstimo, pagando as parcelas em aberto pelo aplicativo/site ou combinando a quitação com o CREDOR.',
    '4.2. Com a quitação total, o empréstimo é encerrado e o DEVEDOR volta a poder solicitar um novo empréstimo, sempre sob análise de crédito.',
    '',
    '5. DISPOSIÇÕES GERAIS',
    ...(isPixParcelado
      ? ['5.1. Este contrato é gerado automaticamente a partir do uso do limite de crédito Pix Parcelado no site do Agora Empréstimos e vale a partir do pagamento do QR Code Pix da compra.',
        '5.2. O valor desta compra consome o limite pré-aprovado do DEVEDOR e o limite disponível volta conforme o principal das parcelas é pago. Com parcela vencida em aberto, novos usos do Pix Parcelado ficam bloqueados até a regularização.']
      : ['5.1. Este contrato é gerado automaticamente a partir do pedido aprovado no site do Agora Empréstimos e vale a partir da aprovação do empréstimo.',
        '5.2. Um novo empréstimo só pode ser solicitado depois da quitação total deste contrato ou do cancelamento/recusa do pedido, conforme as regras do site.']),
    '',
    '6. ASSINATURA ELETRÔNICA',
    '6.1. As partes aceitam a assinatura eletrônica deste contrato, feita pelo link enviado ao e-mail do DEVEDOR, com o registro do nome, do CPF, da data e hora, do endereço IP e do navegador utilizados, bem como do código de verificação (hash SHA-256) do texto deste documento, nos termos do art. 10, § 2º, da Medida Provisória nº 2.200-2/2001.',
    '6.2. Ao assinar digitalmente, o DEVEDOR declara que leu e concorda com todas as cláusulas deste contrato.',
    '',
    '7. COMUNICAÇÕES POR E-MAIL',
    `7.1. Este contrato é enviado ao e-mail cadastrado do DEVEDOR (${app.email}), e a assinatura digital é feita pelo link enviado nesse e-mail.`,
    `7.2. Todas as etapas do empréstimo são comunicadas ao DEVEDOR pelo e-mail cadastrado (${app.email}): o recebimento do pedido, a aprovação, a contraproposta ou a recusa do pedido, o envio deste contrato para assinatura, a confirmação da assinatura, a confirmação de cada pagamento de parcela e a quitação total do empréstimo.`,
    '7.3. É responsabilidade do DEVEDOR manter o e-mail cadastrado atualizado e conferir a caixa de entrada (inclusive a pasta de spam/lixo eletrônico). O e-mail da conta pode ser trocado pelo próprio DEVEDOR na área "Meus dados" do site.',
    '',
    `Surubim/PE, ${fmtDateBR(loan.start_date)}.`,
    '',
    'Agora Empréstimos (CREDOR)',
    `${app.full_name} (DEVEDOR) — assinatura eletrônica pelo link enviado por e-mail.`,
  ];
  return lines.join('\n');
}
// Envia (ou reenvia) o e-mail com o link de assinatura. Falha de e-mail
// nunca quebra a aprovação: só registra e devolve o resultado.
async function sendContractEmail(contract, app, req, pixUse) {
  try {
    const to = (app && app.email) || null;
    if (!contract || !to) return { ok: false, skipped: true };
    const link = `${siteOrigin(req)}/contrato/${contract.token}`;
    const r = await notificationEmail(to, 'Seu contrato de empréstimo — assine digitalmente', [
      `Olá, ${app.full_name}!`,
      `${pixUse ? 'Sua compra pelo Pix Parcelado foi paga e o contrato' : 'Seu empréstimo foi aprovado e o contrato'} nº ${contract.loan_id} foi gerado automaticamente. O contrato completo vai anexado a este e-mail em PDF. Para assinar digitalmente, abra o link de assinatura online abaixo, confira o contrato, informe seu nome completo e CPF e confirme o aceite:`,
      link,
      'Na página de assinatura você também pode baixar o contrato em PDF antes e depois de assinar. A assinatura é eletrônica e fica registrada com data, hora e o código de verificação do documento. Se você já assinou, desconsidere este e-mail.',
    ], contractPdfAttachment(contract));
    if (r && r.ok) {
      await db.prepare('UPDATE loan_contracts SET email_sent_at = ? WHERE id = ?').run(nowISO(), contract.id);
      contract.email_sent_at = nowISO();
    }
    return r;
  } catch (e) {
    console.error('E-mail do contrato falhou:', (e && e.message) || 'erro desconhecido');
    return { ok: false };
  }
}
// Gera o contrato do empréstimo aprovado (uma única vez por empréstimo) e
// envia o link de assinatura ao cliente. Qualquer falha aqui é registrada
// e não desfaz a aprovação nem o envio do valor.
async function ensureContractForLoan(app, loan, req, pixUse) {
  try {
    let contract = await db.prepare('SELECT * FROM loan_contracts WHERE loan_id = ?').get(loan.id);
    if (!contract) {
      const text = await buildContractText(app, loan, pixUse);
      const hash = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
      const info = await db.prepare(`INSERT INTO loan_contracts
        (loan_id, application_id, client_cpf, token, contract_text, contract_hash, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`)
        .run(loan.id, app.id || null, digits(app.cpf), newToken(), text, hash, nowISO());
      contract = await db.prepare('SELECT * FROM loan_contracts WHERE id = ?').get(Number(info.lastInsertRowid));
      await sendContractEmail(contract, app, req, pixUse);
    }
    return contract;
  } catch (e) {
    console.error('Geração do contrato falhou:', (e && e.message) || 'erro desconhecido');
    return null;
  }
}

// ------------------------------------------------- cadastro consolidado do cliente
// Inadimplência: (a) parcelas do app com vencimento passado e não pagas e
// (b) cobranças do Asaas com status OVERDUE para esse cliente (quando conectado).
// Os totais são mostrados separados: a cobrança do Asaas espelha a parcela do
// app, então somar os dois contaria a mesma dívida duas vezes.
async function computeDelinquency(cpf, settings) {
  const d = digits(cpf);
  const loans = await db.prepare('SELECT * FROM loans WHERE client_cpf = ? AND status = ?').all(d, 'active');
  const overdueApp = [];
  for (const loan of loans) {
    for (const inst of await loanInstallments(loan)) {
      if (inst.status !== 'overdue') continue;
      overdueApp.push({
        source: 'app', loanId: loan.id, installment: inst.installment,
        dueDate: inst.dueDate, amount: inst.updatedAmount, fullAmount: inst.amount,
        remaining: inst.remaining, daysOverdue: inst.daysOverdue,
        lateInterest: inst.lateInterest, paid: inst.paid,
        asaasStatus: (inst.pix && inst.pix.provider_status) || (inst.boleto && inst.boleto.provider_status) || null,
      });
    }
  }
  let asaasOverdue = [];
  let asaasOverdueError = null;
  const sync = await db.prepare('SELECT * FROM asaas_customer_syncs WHERE cpf = ?').get(d);
  const asaasConnected = !!(settings && settings.api_key);
  const asaasChecked = asaasConnected && !!(sync && sync.asaas_customer_id);
  if (asaasChecked) {
    try {
      const res = await asaasRequest(settings, 'GET', `/payments?customer=${encodeURIComponent(sync.asaas_customer_id)}&status=OVERDUE&limit=100`);
      asaasOverdue = (res.data || []).map((p) => ({
        source: 'asaas', asaasPaymentId: p.id, dueDate: p.dueDate || null,
        amount: Number(p.value || 0), description: p.description || null,
        status: p.status || 'OVERDUE', invoiceNumber: p.invoiceNumber || null,
      }));
    } catch (e) { asaasOverdueError = e.message; }
  }
  const allDates = [...overdueApp.map((x) => x.dueDate), ...asaasOverdue.map((x) => x.dueDate)].filter(Boolean);
  return {
    delinquent: overdueApp.length > 0 || asaasOverdue.length > 0,
    overdueCount: overdueApp.length,
    overdueTotal: round2(overdueApp.reduce((s, x) => s + x.amount, 0)),
    asaasOverdueCount: asaasOverdue.length,
    asaasOverdueTotal: round2(asaasOverdue.reduce((s, x) => s + x.amount, 0)),
    oldestOverdueDate: allDates.length ? allDates.sort()[0] : null,
    overdueInstallments: overdueApp,
    asaasOverduePayments: asaasOverdue,
    asaasOverdueError,
    asaasChecked,
  };
}

// Monta a visão consolidada de um cliente: cadastro do Agora, registro no
// Asaas, inadimplência (app + Asaas), pedidos, empréstimos, totais e limite.
async function buildCustomerOverview(cpfRaw) {
  const cpf = digits(cpfRaw);
  const settings = await getAsaasSettings();
  const asaasConnected = !!(settings && settings.api_key);
  const clientRow = await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(cpf);
  const account = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(cpf);
  const lastApp = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(cpf);
  const profile = account ? await profileRow(account.id) : null;
  const src = profile || lastApp;
  const sync = await db.prepare('SELECT * FROM asaas_customer_syncs WHERE cpf = ?').get(cpf);
  const delinquency = await computeDelinquency(cpf, settings);
  const applications = (await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC').all(cpf)).map((a) => ({
    id: a.id, amount: a.amount, approvedAmount: a.approved_amount || null,
    approvedInstallments: a.approved_installments || null, installments: a.installments,
    installmentAmount: clientInstallment(a.approved_amount || a.amount, a.installments),
    status: a.status, loanId: a.loan_id, createdAt: a.created_at,
    rejectionReason: a.rejection_reason || null,
  }));
  const loans = await Promise.all((await db.prepare('SELECT * FROM loans WHERE client_cpf = ? ORDER BY id DESC').all(cpf)).map(loanSummary));
  return {
    ok: true,
    cpf,
    found: !!(clientRow || account || lastApp),
    profile: {
      name: (clientRow && clientRow.name) || (account && account.name) || (lastApp && lastApp.full_name) || '',
      cpf,
      email: (clientRow && clientRow.email) || (account && account.email) || (lastApp && lastApp.email) || '',
      phone: (clientRow && clientRow.phone) || (account && account.phone) || (lastApp && lastApp.phone) || '',
      addressCep: src ? src.address_cep : null,
      addressStreet: src ? src.address_street : null,
      addressNumber: src ? src.address_number : null,
      addressComplement: src ? src.address_complement : null,
      addressNeighborhood: src ? src.address_neighborhood : null,
      addressCity: src ? src.address_city : null,
      addressState: src ? src.address_state : null,
      pixKey: src ? src.pix_key : null,
      birthDate: profile ? profile.birth_date || null : null,
      age: profile && profile.birth_date ? ageFromBirthDate(profile.birth_date) : null,
      hasProof: !!((profile && profile.proof_data) || (lastApp && lastApp.proof_data)),
      proofFileName: (profile && profile.proof_filename) || (lastApp && lastApp.proof_filename) || null,
      hasIdDocument: !!((profile && profile.id_document_data) || (lastApp && lastApp.id_document_data)),
      idDocumentFileName: (profile && profile.id_document_filename) || (lastApp && lastApp.id_document_filename) || null,
      hasSelfie: !!((profile && profile.selfie_data) || (lastApp && lastApp.selfie_data)),
      selfieFileName: (profile && profile.selfie_filename) || (lastApp && lastApp.selfie_filename) || null,
    },
    asaas: {
      connected: asaasConnected,
      environment: asaasConnected ? settings.environment : null,
      accountName: asaasConnected ? (settings.account_name || null) : null,
      customerId: sync ? sync.asaas_customer_id : null,
      status: sync ? sync.status : 'pending',
      errorMessage: sync ? sync.error_message : (asaasConnected ? 'Cadastro ainda não enviado para a área de clientes do Asaas.' : 'Asaas não conectado.'),
      syncedAt: sync ? sync.synced_at : null,
      updatedAt: sync ? sync.updated_at : null,
    },
    delinquency,
    // Última consulta de crédito (Serasa via Asaas ou Serasa direto) deste
    // CPF — null quando nunca foi consultado. O selo da ficha usa este
    // campo; serasaDirectConfigured diz se o botão do Serasa direto pode
    // ser usado.
    creditCheck: creditCheckPublic(await latestCreditCheck(cpf)),
    serasaDirectConfigured: !!((await getSerasaDirectSettings()) || {}).client_id,
    applications,
    loans,
    // Contrato mais recente do cliente (status e assinatura), para a ficha
    // do administrador mostrar e permitir ver/reenviar o e-mail.
    contract: contractPublic(await latestContractForCpf(cpf)),
    totals: {
      totalBorrowed: round2(loans.reduce((s, l) => s + l.amount, 0)),
      totalPaid: round2(loans.reduce((s, l) => s + l.paid, 0)),
      totalRemaining: round2(loans.reduce((s, l) => s + l.remaining, 0)),
      loansCount: loans.length,
      applicationsCount: applications.length,
    },
    limit: clientRow ? { clientId: clientRow.id, amount: clientRow.limit_amount, approvedStatus: clientRow.approved_status } : null,
    pixParcelado: await pixParceladoState(cpf),
    // Pagamentos Pix enviados a este cliente (com comprovante), para a
    // ficha do administrador. Só administrador vê (overview é admin).
    sentPayments: (await db.prepare(`SELECT lt.*, l.client_name AS clientName, l.client_cpf AS clientCpf
      FROM loan_transfers lt JOIN loans l ON l.id = lt.loan_id
      WHERE l.client_cpf = ? ORDER BY lt.id DESC`).all(cpf)).map(transferPublic),
  };
}

// ------------------------------------------------------------------- rotas
const routes = [];

function route(method, pattern, handler) {
  const parts = pattern.split('/').filter(Boolean);
  routes.push({ method, parts, handler });
}
function matchRoute(method, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.method !== method || r.parts.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      if (r.parts[i].startsWith(':')) params[r.parts[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (r.parts[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { handler: r.handler, params };
  }
  return null;
}

// ---- auth / setup
route('GET', '/api/auth-status', async (req, res) => {
  const hasAdmin = !!await db.prepare('SELECT id FROM admin_accounts LIMIT 1').get();
  sendJSON(res, 200, { ok: true, hasAdmin });
});

route('POST', '/api/setup-admin', async (req, res) => {
  const b = await readBody(req);
  if (await db.prepare('SELECT id FROM admin_accounts LIMIT 1').get()) {
    return sendError(res, 400, 'O administrador já foi cadastrado.');
  }
  if (!b.name || !validEmail(b.email) || !validCPF(b.cpf) || !b.password || b.password.length < 6) {
    return sendError(res, 400, 'Informe nome, e-mail válido, CPF válido e uma senha com pelo menos 6 caracteres.');
  }
  const salt = newSalt();
  const info = await db.prepare('INSERT INTO admin_accounts (name, email, cpf, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(b.name.trim(), b.email.trim().toLowerCase(), digits(b.cpf), hashPassword(b.password, salt), salt, nowISO());
  const token = await createSession('admin', Number(info.lastInsertRowid));
  sendJSON(res, 200, { ok: true, token, role: 'admin', name: b.name.trim() });
});

route('POST', '/api/login', async (req, res) => {
  const b = await readBody(req);
  const email = String(b.email || '').trim().toLowerCase();
  const cpf = digits(b.cpf);
  const password = String(b.password || '');
  if (!validEmail(email) || cpf.length !== 11 || !password) {
    return sendError(res, 400, 'Informe e-mail, CPF e senha.');
  }
  const admin = await db.prepare('SELECT * FROM admin_accounts WHERE email = ? AND cpf = ?').get(email, cpf);
  if (admin) {
    if (hashPassword(password, admin.salt) !== admin.password_hash) {
      return sendError(res, 401, 'E-mail, CPF ou senha não conferem. Verifique os dados do administrador e tente de novo.');
    }
    const token = await createSession('admin', admin.id);
    return sendJSON(res, 200, { ok: true, token, role: 'admin', name: admin.name });
  }
  const client = await db.prepare('SELECT * FROM client_accounts WHERE email = ? AND cpf = ?').get(email, cpf);
  if (!client) return sendError(res, 401, 'E-mail, CPF ou senha não conferem.');
  if (hashPassword(password, client.salt) !== client.password_hash) {
    return sendError(res, 401, 'E-mail, CPF ou senha não conferem.');
  }
  const token = await createSession('client', client.id);
  return sendJSON(res, 200, { ok: true, token, role: 'client', name: client.name });
});

route('POST', '/api/logout', async (req, res) => {
  const s = await getSession(req);
  if (s) await db.prepare('DELETE FROM auth_sessions WHERE token = ?').run(s.token);
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/session', async (req, res) => {
  const s = await getSession(req);
  if (!s) return sendJSON(res, 200, { ok: true, session: null });
  let name = null;
  if (s.role === 'admin') {
    const a = await db.prepare('SELECT name FROM admin_accounts WHERE id = ?').get(s.account_id);
    name = a ? a.name : null;
  } else {
    const c = await db.prepare('SELECT name FROM client_accounts WHERE id = ?').get(s.account_id);
    name = c ? c.name : null;
  }
  sendJSON(res, 200, { ok: true, session: { role: s.role, accountId: s.account_id, name } });
});

// ---- cliente: cadastro e recuperação
route('POST', '/api/client-register', async (req, res) => {
  const b = await readBody(req);
  const name = String(b.name || '').trim();
  const cpf = digits(b.cpf);
  const email = String(b.email || '').trim().toLowerCase();
  const phone = digits(b.phone);
  // Erros separados por campo: o cliente precisa saber exatamente o que
  // está errado — principalmente o CPF, que é validado pelos dígitos
  // verificadores ("CPF inválido, confira os números").
  if (name.length < 3) return sendError(res, 400, 'Informe o nome completo.');
  if (!validCPF(cpf)) return sendError(res, 400, 'CPF inválido, confira os números.');
  if (!validEmail(email)) return sendError(res, 400, 'Informe um e-mail válido.');
  if (phone.length < 10) return sendError(res, 400, 'Informe o telefone com DDD.');
  if (!b.password || b.password.length < 6) return sendError(res, 400, 'A senha precisa ter pelo menos 6 caracteres.');
  const bd = validBirthDate(b.birthDate);
  if (!bd.ok) return sendError(res, 400, bd.error);
  const dup = await db.prepare('SELECT id FROM client_accounts WHERE cpf = ? OR email = ? OR phone = ?').get(cpf, email, phone);
  if (dup) return sendError(res, 400, 'Já existe um cadastro com este CPF, e-mail ou telefone.');
  const salt = newSalt();
  const info = await db.prepare('INSERT INTO client_accounts (name, cpf, email, phone, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(name, cpf, email, phone, hashPassword(b.password, salt), salt, nowISO());
  const accountId = Number(info.lastInsertRowid);
  // A data de nascimento já vai para o perfil no cadastro, para aparecer
  // em "Meus dados" e na ficha do administrador desde o primeiro acesso.
  await db.prepare('INSERT INTO client_profiles (client_account_id, birth_date, updated_at) VALUES (?, ?, ?)')
    .run(accountId, bd.date, nowISO());
  const token = await createSession('client', accountId);
  // Sincroniza com a área de clientes do Asaas. É aguardado (await) de
  // propósito: na Vercel serverless, o trabalho iniciado sem await pode ser
  // interrompido quando a resposta é enviada, e a migração nunca acontecia.
  // A sincronização nunca trava o cadastro: erros viram status 'failed'.
  try { await syncAsaasCustomer({ name, cpf, email, phone, birth_date: bd.date }); } catch {}
  sendJSON(res, 200, { ok: true, token, client: { id: accountId, name, cpf, email, phone, birthDate: bd.date } });
});

route('POST', '/api/recover-password', async (req, res) => {
  const b = await readBody(req);
  const cpf = digits(b.cpf);
  const email = String(b.email || '').trim().toLowerCase();
  const phone = digits(b.phone);
  const c = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ? AND email = ? AND phone = ?').get(cpf, email, phone);
  if (!c) return sendError(res, 400, 'CPF, e-mail e telefone não conferem com o mesmo cadastro.');
  if (!b.newPassword || b.newPassword.length < 6) return sendError(res, 400, 'A nova senha precisa ter pelo menos 6 caracteres.');
  const salt = newSalt();
  await db.prepare('UPDATE client_accounts SET password_hash = ?, salt = ? WHERE id = ?')
    .run(hashPassword(b.newPassword, salt), salt, c.id);
  await db.prepare('DELETE FROM auth_sessions WHERE role = ? AND account_id = ?').run('client', c.id);
  const token = await createSession('client', c.id);
  sendJSON(res, 200, { ok: true, token });
});

route('POST', '/api/recover-phone', async (req, res) => {
  const b = await readBody(req);
  const email = String(b.email || '').trim().toLowerCase();
  const cpf = digits(b.cpf);
  const newPhone = digits(b.newPhone);
  const c = await db.prepare('SELECT * FROM client_accounts WHERE email = ? AND cpf = ?').get(email, cpf);
  if (!c) return sendError(res, 400, 'E-mail e CPF não conferem.');
  if (hashPassword(b.password, c.salt) !== c.password_hash) return sendError(res, 401, 'Senha não confere.');
  if (newPhone.length < 10) return sendError(res, 400, 'Informe o novo telefone com DDD.');
  const dup = await db.prepare('SELECT id FROM client_accounts WHERE phone = ? AND id != ?').get(newPhone, c.id);
  if (dup) return sendError(res, 400, 'Este número já pertence a outro cadastro.');
  await db.prepare('UPDATE client_accounts SET phone = ? WHERE id = ?').run(newPhone, c.id);
  const token = await createSession('client', c.id);
  sendJSON(res, 200, { ok: true, token });
});

// ---- mudança e recuperação de e-mail do cliente
// Valida o novo e-mail (formato e unicidade entre clientes e
// administrador) e aplica a troca na conta e no cadastro de clientes do
// mesmo CPF. Devolve { error } ou { oldEmail, newEmail }.
async function changeClientEmail(account, newEmailRaw) {
  const newEmail = String(newEmailRaw || '').trim().toLowerCase();
  if (!validEmail(newEmail)) return { error: 'Informe um e-mail válido.' };
  if (newEmail === String(account.email || '').toLowerCase()) {
    return { error: 'Este já é o e-mail da sua conta. Informe um e-mail diferente.' };
  }
  const dupClient = await db.prepare('SELECT id FROM client_accounts WHERE email = ? AND id != ?').get(newEmail, account.id);
  if (dupClient) return { error: 'Este e-mail já pertence a outro cadastro.' };
  const dupAdmin = await db.prepare('SELECT id FROM admin_accounts WHERE email = ?').get(newEmail);
  if (dupAdmin) return { error: 'Este e-mail já pertence a outro cadastro.' };
  const oldEmail = account.email;
  await db.prepare('UPDATE client_accounts SET email = ? WHERE id = ?').run(newEmail, account.id);
  await db.prepare('UPDATE clients SET email = ? WHERE cpf = ?').run(newEmail, account.cpf);
  return { oldEmail, newEmail };
}
// Avisos da troca de e-mail (endereço antigo, novo e administrador).
// Falha de envio nunca desfaz a troca.
async function notifyEmailChanged(account, oldEmail, newEmail, viaRecovery) {
  try {
    await Promise.all([
      notificationEmail(oldEmail, 'O e-mail da sua conta foi alterado — Agora Empréstimos', [
        `Olá, ${account.name}!`,
        `O e-mail de acesso da sua conta no Agora Empréstimos foi alterado para ${newEmail}. A partir de agora, entre no site com o novo e-mail.`,
        'Se você não fez essa alteração, fale com o administrador imediatamente.',
      ]),
      notificationEmail(newEmail, 'Novo e-mail da sua conta — Agora Empréstimos', [
        `Olá, ${account.name}!`,
        'Este passa a ser o e-mail de acesso da sua conta no Agora Empréstimos. Use este endereço, seu CPF e sua senha para entrar no site.',
      ]),
      notifyAdminByEmail(`E-mail de cliente alterado — ${account.name}`, [
        'Olá!',
        `${account.name} (CPF ${fmtCPF(account.cpf)}) alterou o e-mail da conta de ${oldEmail} para ${newEmail}${viaRecovery ? ' pela recuperação de e-mail (sem estar logado)' : ' na área do cliente'}.`,
      ]),
      notifyAdminPush('E-mail de cliente alterado', `${account.name} trocou o e-mail da conta para ${newEmail}.`),
    ]);
  } catch {}
}

// Recuperação de e-mail (cliente deslogado, perdeu o e-mail cadastrado):
// identificação por CPF + telefone cadastrado + senha atual. Sem conferir
// tudo, a resposta é genérica (não revela se CPF/telefone existem).
route('POST', '/api/recover-email', async (req, res) => {
  const b = await readBody(req);
  const cpf = digits(b.cpf);
  const phone = digits(b.phone);
  const c = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ? AND phone = ?').get(cpf, phone);
  if (!c || hashPassword(b.password || '', c.salt) !== c.password_hash) {
    return sendError(res, 401, 'Os dados não conferem. Confira o CPF, o telefone cadastrado e a senha da conta.');
  }
  const result = await changeClientEmail(c, b.newEmail);
  if (result.error) return sendError(res, 400, result.error);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, NULL, ?, ?)')
    .run('client_email_recovered', null,
      `Cliente ${c.name} (CPF ${fmtCPF(c.cpf)}) recuperou/trocou o e-mail da conta de ${result.oldEmail} para ${result.newEmail} pela tela de recuperação (CPF + telefone + senha).`, nowISO());
  await notifyEmailChanged(c, result.oldEmail, result.newEmail, true);
  const token = await createSession('client', c.id);
  sendJSON(res, 200, { ok: true, token, email: result.newEmail });
});

// ---- cliente logado
async function clientFromSession(req, res) {
  const s = await requireRole(req, res, 'client');
  if (!s) return null;
  const c = await db.prepare('SELECT * FROM client_accounts WHERE id = ?').get(s.account_id);
  if (!c) { sendError(res, 401, 'Conta não encontrada.'); return null; }
  return c;
}
async function profileRow(accountId) {
  return await db.prepare('SELECT * FROM client_profiles WHERE client_account_id = ?').get(accountId) || null;
}

route('GET', '/api/my-account', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const profile = await profileRow(c.id);
  const apps = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC').all(c.cpf);
  const loans = await Promise.all((await db.prepare('SELECT * FROM loans WHERE client_account_id = ? ORDER BY id DESC').all(c.id)).map(loanSummary));
  const limit = await getClientLimit(c.cpf);
  const sync = await db.prepare('SELECT * FROM asaas_customer_syncs WHERE cpf = ?').get(c.cpf);
  const appSettings = await getAppSettings();
  const receivePixKey = appSettings && appSettings.receive_pix_key
    ? normalizePixKey(appSettings.receive_pix_key) : null;
  sendJSON(res, 200, {
    ok: true,
    account: { id: c.id, name: c.name, cpf: c.cpf, email: c.email, phone: c.phone },
    // Chave de recebimento exibida na aba Minhas parcelas e na tela de
    // pagamento, para o cliente pagar direto pela chave se precisar.
    paymentPix: {
      configured: !!receivePixKey,
      key: receivePixKey,
      keyType: receivePixKey ? receivePixKeyType(receivePixKey) : null,
      name: appSettings ? appSettings.receive_pix_name : null,
      city: appSettings ? appSettings.receive_pix_city : null,
    },
    profile: profile ? {
      addressCep: profile.address_cep, addressStreet: profile.address_street,
      addressNumber: profile.address_number, addressComplement: profile.address_complement,
      addressNeighborhood: profile.address_neighborhood, addressCity: profile.address_city,
      addressState: profile.address_state, pixKey: profile.pix_key,
      birthDate: profile.birth_date || null,
      hasProof: !!(profile.proof_data), proofFileName: profile.proof_filename,
      hasIdDocument: !!profile.id_document_data, idDocumentFileName: profile.id_document_filename,
      hasSelfie: !!profile.selfie_data, selfieFileName: profile.selfie_filename,
    } : null,
    applications: apps.map((a) => {
      // Parcelas efetivas do pedido aprovado: as parcelas escolhidas na
      // aprovação ou no aceite do cliente (guardadas em approved_installments).
      // Antes da aprovação, valem as pedidas.
      return {
        id: a.id, amount: a.amount, approvedAmount: a.approved_amount || null,
        proposedAmount: a.proposed_amount || null,
        approvedInstallments: a.approved_installments || null,
        acceptanceChoice: a.acceptance_choice || null,
        acceptanceRespondedAt: a.acceptance_responded_at || null,
        installments: a.installments,
        source: a.source || 'form',
        // Visão do cliente: só valor liberado/solicitado e nº de parcelas.
        // Valor da parcela/total só aparecem no empréstimo já criado
        // (para pagamento) e na área do administrador.
        status: a.status, loanId: a.loan_id, createdAt: a.created_at,
        rejectionReason: a.rejection_reason || null,
      };
    }),
    loans,
    limit: limit ? { amount: limit.limit_amount, approved: limit.approved_status } : null,
    pixParcelado: await pixParceladoState(c.cpf),
    asaasSync: sync ? { status: sync.status, errorMessage: sync.error_message, syncedAt: sync.synced_at } : null,
    // Um pedido/empréstimo por vez + contrato do empréstimo atual.
    ...requestStatePublic(await requestBlockForCpf(c.cpf)),
    contract: contractPublic(await latestContractForCpf(c.cpf)),
  });
});

route('GET', '/api/my-applications', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const apps = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC').all(c.cpf);
  const sync = await db.prepare('SELECT * FROM asaas_customer_syncs WHERE cpf = ?').get(c.cpf);
  sendJSON(res, 200, {
    ok: true,
    applications: apps,
    asaasSync: sync ? { status: sync.status, errorMessage: sync.error_message } : null,
    ...requestStatePublic(await requestBlockForCpf(c.cpf)),
    contract: contractPublic(await latestContractForCpf(c.cpf)),
  });
});

// Contrato do empréstimo atual do cliente logado (status + link de
// assinatura quando pendente).
route('GET', '/api/my-contract', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  sendJSON(res, 200, { ok: true, contract: contractPublic(await latestContractForCpf(c.cpf)) });
});

// PDF do contrato para o cliente logado dono dele (área do cliente).
// Cliente não baixa contrato de outro CPF.
route('GET', '/api/my-contract/:loanId/pdf', async (req, res, params) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const contract = await db.prepare('SELECT * FROM loan_contracts WHERE loan_id = ?').get(params.loanId);
  if (!contract || digits(contract.client_cpf) !== digits(c.cpf)) {
    return sendError(res, 404, 'Contrato não encontrado.');
  }
  sendContractPdf(res, contract);
});

// Notificações do cliente: pedidos aprovados por valor diferente do pedido,
// aguardando o cliente aceitar o valor aprovado ou recusar a contraproposta.
route('GET', '/api/client/notifications', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const apps = await db.prepare("SELECT * FROM loan_applications WHERE cpf = ? AND status = 'awaiting_acceptance' ORDER BY id DESC").all(c.cpf);
  sendJSON(res, 200, {
    ok: true,
    notifications: apps.map((a) => {
      const approvedAmount = a.proposed_amount || a.approved_amount;
      const approvedInstallments = a.approved_installments || a.installments;
      return {
        type: 'acceptance',
        applicationId: a.id,
        requestedAmount: a.amount,
        approvedAmount,
        installments: a.installments,
        approvedInstallments,
        createdAt: a.created_at,
      };
    }),
  });
});

// Resposta de aceite do cliente: aceitar o valor aprovado ou recusar a
// contraproposta. Só o dono do pedido, só enquanto estiver aguardando
// aceite; depois de responder, novas respostas são recusadas.
// Aceitar cria o empréstimo com o valor APROVADO (nunca com o valor
// pedido). Recusar CANCELA o pedido: nenhum empréstimo é criado, nenhum
// valor é enviado e nenhum lançamento de caixa é feito. O valor pedido
// nunca pode ser concedido depois de uma contraproposta do administrador.
route('POST', '/api/client/applications/:id/respond-acceptance', async (req, res, params) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  const app = await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(params.id);
  if (!app) return sendError(res, 404, 'Pedido não encontrado.');
  const isOwner = app.client_account_id === c.id || (app.client_account_id == null && app.cpf === c.cpf);
  if (!isOwner) return sendError(res, 403, 'Este pedido não é seu.');
  if (app.status !== 'awaiting_acceptance') return sendError(res, 400, 'Este pedido não está aguardando aceite.');
  // 'requested' é a escolha antiga ("manter o valor pedido"), que criava o
  // empréstimo com o valor pedido — comportamento errado e removido. Por
  // compatibilidade com telas em cache, ela passa a valer como recusa.
  const choice = b.choice === 'requested' ? 'declined' : b.choice;
  if (choice !== 'approved' && choice !== 'declined') {
    return sendError(res, 400, 'Escolha inválida: use "approved" ou "declined".');
  }
  const proposed = app.proposed_amount || app.approved_amount;
  if (choice === 'declined') {
    await db.prepare("UPDATE loan_applications SET status = 'rejected', acceptance_choice = ?, acceptance_responded_at = ? WHERE id = ?")
      .run('declined', nowISO(), app.id);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('client_declined_counteroffer', null, null, Number(proposed),
        `Cliente ${app.full_name} recusou a contraproposta de R$ ${Number(proposed).toFixed(2)} (pedido R$ ${app.amount.toFixed(2)}). Pedido #${app.id} cancelado: nenhum empréstimo criado e nenhum valor enviado.`, nowISO());
    await Promise.all([
      notificationEmail(app.email, 'Pedido cancelado — Agora Empréstimos', [
        `Olá, ${app.full_name}!`,
        `Conforme sua escolha, o pedido de empréstimo #${app.id} foi cancelado: a contraproposta de ${fmtBRL(proposed)} não foi aceita, nenhum empréstimo foi criado e nenhum valor foi enviado.`,
        'Você pode fazer um novo pedido pelo site quando quiser, sempre sob análise de crédito.',
      ]),
      notifyAdminByEmail(`Contraproposta recusada — ${app.full_name}`, [
        'Olá!',
        `${app.full_name} recusou a contraproposta de ${fmtBRL(proposed)} do pedido #${app.id} (valor pedido: ${fmtBRL(app.amount)}). O pedido foi cancelado: nenhum empréstimo foi criado e nenhum valor foi enviado.`,
      ]),
      notifyAdminPush('Contraproposta recusada', `${app.full_name} recusou a contraproposta de ${fmtBRL(proposed)} (pedido #${app.id}). Pedido cancelado.`),
    ]);
    return sendJSON(res, 200, { ok: true, status: 'rejected', choice: 'declined' });
  }
  // Parcelas: o cliente pode ajustar a quantidade no cartão de aceite
  // (de 1 a 30); a quantidade escolhida vale para o valor aprovado.
  // Sem escolha, valem as parcelas da aprovação.
  let chosenInstallments;
  if (b.installments !== undefined && b.installments !== null && b.installments !== '') {
    chosenInstallments = Number(b.installments);
    if (!validInstallments(chosenInstallments)) {
      return sendError(res, 400, 'A quantidade de parcelas deve ser de 1 a 30.');
    }
  } else {
    chosenInstallments = app.approved_installments || app.installments;
  }
  const chosenAmount = proposed;
  const result = await createLoanFromApproval(app, chosenAmount, chosenInstallments, req);
  await db.prepare('UPDATE loan_applications SET acceptance_choice = ?, acceptance_responded_at = ? WHERE id = ?')
    .run('approved', nowISO(), app.id);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('client_acceptance', null, result.loanId, chosenAmount,
      `Cliente ${app.full_name} aceitou o valor aprovado de R$ ${chosenAmount.toFixed(2)} em ${chosenInstallments}x (pedido R$ ${app.amount.toFixed(2)} em ${app.installments}x). Empréstimo #${result.loanId} criado.`, nowISO());
  await Promise.all([
    sendApprovalEmail(app, chosenAmount, chosenInstallments),
    notifyAdminByEmail(`Contraproposta aceita — ${app.full_name}`, [
      'Olá!',
      `${app.full_name} aceitou o valor aprovado de ${fmtBRL(chosenAmount)} em ${chosenInstallments}x do pedido #${app.id}. O empréstimo #${result.loanId} foi criado.`,
      'Confira o envio do valor e acompanhe pelo painel do administrador.',
    ]),
    notifyAdminPush('Contraproposta aceita', `${app.full_name} aceitou ${fmtBRL(chosenAmount)} em ${chosenInstallments}x. Empréstimo #${result.loanId} criado.`),
  ]);
  sendJSON(res, 200, { ok: true, status: 'approved', loanId: result.loanId, chosenAmount, chosenInstallments, choice: 'approved', disbursement: result.disbursement });
});

route('POST', '/api/update-client-profile', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  let proof = null;
  if (b.proof) {
    try { proof = saveProof(b.proof); } catch (e) { return sendError(res, 400, e.message); }
  }
  let idDocument = null;
  if (b.idDocument) {
    try { idDocument = saveIdDocument(b.idDocument); } catch (e) { return sendError(res, 400, e.message); }
  }
  let selfie = null;
  if (b.selfie) {
    try { selfie = saveSelfie(b.selfie); } catch (e) { return sendError(res, 400, e.message); }
  }
  const old = await profileRow(c.id);
  // Data de nascimento: o cliente pode completar (perfil antigo, sem a
  // data) ou corrigir. Quando enviada, é validada como no cadastro.
  let birthDate = old && old.birth_date;
  if (b.birthDate !== undefined && b.birthDate !== null && String(b.birthDate).trim() !== '') {
    const bd = validBirthDate(b.birthDate);
    if (!bd.ok) return sendError(res, 400, bd.error);
    birthDate = bd.date;
  }
  const row = {
    birth_date: birthDate,
    address_cep: b.addressCep || (old && old.address_cep),
    address_street: b.addressStreet || (old && old.address_street),
    address_number: b.addressNumber || (old && old.address_number),
    address_complement: b.addressComplement !== undefined ? b.addressComplement : (old && old.address_complement),
    address_neighborhood: b.addressNeighborhood || (old && old.address_neighborhood),
    address_city: b.addressCity || (old && old.address_city),
    address_state: b.addressState || (old && old.address_state),
    pix_key: b.pixKey !== undefined ? b.pixKey : (old && old.pix_key),
    proof_path: proof ? proof.filename : (old && old.proof_path),
    proof_data: proof ? proof.data : (old && old.proof_data),
    proof_filename: proof ? proof.filename : (old && old.proof_filename),
    proof_mimetype: proof ? proof.mimetype : (old && old.proof_mimetype),
    id_document_data: idDocument ? idDocument.data : (old && old.id_document_data),
    id_document_filename: idDocument ? idDocument.filename : (old && old.id_document_filename),
    id_document_mimetype: idDocument ? idDocument.mimetype : (old && old.id_document_mimetype),
    selfie_data: selfie ? selfie.data : (old && old.selfie_data),
    selfie_filename: selfie ? selfie.filename : (old && old.selfie_filename),
    selfie_mimetype: selfie ? selfie.mimetype : (old && old.selfie_mimetype),
  };
  if (!row.pix_key) return sendError(res, 400, 'Informe a chave Pix para o depósito.');
  await db.prepare(`INSERT INTO client_profiles (client_account_id, birth_date, address_cep, address_street, address_number,
    address_complement, address_neighborhood, address_city, address_state,
    pix_key, proof_path, proof_data, proof_filename, proof_mimetype,
    id_document_data, id_document_filename, id_document_mimetype,
    selfie_data, selfie_filename, selfie_mimetype, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(client_account_id) DO UPDATE SET birth_date = excluded.birth_date,
    address_cep = excluded.address_cep,
    address_street = excluded.address_street, address_number = excluded.address_number,
    address_complement = excluded.address_complement, address_neighborhood = excluded.address_neighborhood,
    address_city = excluded.address_city, address_state = excluded.address_state,
    pix_key = excluded.pix_key, proof_path = excluded.proof_path,
    proof_data = excluded.proof_data,
    proof_filename = excluded.proof_filename, proof_mimetype = excluded.proof_mimetype,
    id_document_data = excluded.id_document_data,
    id_document_filename = excluded.id_document_filename, id_document_mimetype = excluded.id_document_mimetype,
    selfie_data = excluded.selfie_data,
    selfie_filename = excluded.selfie_filename, selfie_mimetype = excluded.selfie_mimetype,
    updated_at = excluded.updated_at`)
    .run(c.id, row.birth_date, row.address_cep, row.address_street, row.address_number, row.address_complement,
      row.address_neighborhood, row.address_city, row.address_state,
      row.pix_key, row.proof_path, row.proof_data, row.proof_filename,
      row.proof_mimetype, row.id_document_data, row.id_document_filename, row.id_document_mimetype,
      row.selfie_data, row.selfie_filename, row.selfie_mimetype, nowISO());
  // Sincronização aguardada (await): sem await, na Vercel serverless a
  // migração para o Asaas podia ser interrompida quando a resposta era
  // enviada. Erros não travam a atualização do perfil.
  try {
    await syncAsaasCustomer({
      name: c.name, cpf: c.cpf, email: c.email, phone: c.phone,
      birth_date: row.birth_date,
      address_cep: row.address_cep, address_street: row.address_street,
      address_number: row.address_number, address_neighborhood: row.address_neighborhood,
      address_city: row.address_city, address_state: row.address_state,
      pix_key: row.pix_key,
    });
  } catch {}
  sendJSON(res, 200, { ok: true, profile: { ...row, birthDate: row.birth_date, hasProof: !!row.proof_data, hasIdDocument: !!row.id_document_data, hasSelfie: !!row.selfie_data } });
});

route('GET', '/api/my-proof', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const p = await profileRow(c.id);
  if (!p || !(p.proof_data)) return sendError(res, 404, 'Nenhum comprovante salvo.');
  sendProof(res, p);
});

route('GET', '/api/my-id-document', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const p = await profileRow(c.id);
  if (!p || !p.id_document_data) return sendError(res, 404, 'Nenhum documento de identificação salvo.');
  sendIdDocument(res, p);
});

route('GET', '/api/my-selfie', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const p = await profileRow(c.id);
  if (!p || !p.selfie_data) return sendError(res, 404, 'Nenhuma selfie com o documento salva.');
  sendSelfie(res, p);
});

route('POST', '/api/update-client-account', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  if (b.newPassword) {
    if (hashPassword(b.currentPassword || '', c.salt) !== c.password_hash) return sendError(res, 401, 'Senha atual não confere.');
    if (b.newPassword.length < 6) return sendError(res, 400, 'A nova senha precisa ter pelo menos 6 caracteres.');
    const salt = newSalt();
    await db.prepare('UPDATE client_accounts SET password_hash = ?, salt = ? WHERE id = ?')
      .run(hashPassword(b.newPassword, salt), salt, c.id);
  }
  const name = String(b.name || c.name).trim();
  const phone = digits(b.phone || c.phone);
  if (phone !== c.phone) {
    const dup = await db.prepare('SELECT id FROM client_accounts WHERE phone = ? AND id != ?').get(phone, c.id);
    if (dup) return sendError(res, 400, 'Este número já pertence a outro cadastro.');
  }
  await db.prepare('UPDATE client_accounts SET name = ?, phone = ? WHERE id = ?').run(name, phone, c.id);
  sendJSON(res, 200, { ok: true });
});

// Troca de e-mail do cliente logado: novo e-mail + senha atual.
route('POST', '/api/change-client-email', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  if (hashPassword(b.currentPassword || '', c.salt) !== c.password_hash) {
    return sendError(res, 401, 'Senha atual não confere.');
  }
  const result = await changeClientEmail(c, b.newEmail);
  if (result.error) return sendError(res, 400, result.error);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, NULL, ?, ?)')
    .run('client_email_changed', null,
      `Cliente ${c.name} (CPF ${fmtCPF(c.cpf)}) trocou o e-mail da conta de ${result.oldEmail} para ${result.newEmail} na área do cliente.`, nowISO());
  await notifyEmailChanged(c, result.oldEmail, result.newEmail, false);
  sendJSON(res, 200, { ok: true, email: result.newEmail, message: `E-mail alterado para ${result.newEmail}. Use o novo e-mail para entrar no site.` });
});

route('POST', '/api/sync-my-asaas', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const p = await profileRow(c.id);
  const r = await syncAsaasCustomer({
    name: c.name, cpf: c.cpf, email: c.email, phone: c.phone,
    birth_date: p && p.birth_date,
    address_cep: p && p.address_cep, address_street: p && p.address_street,
    address_number: p && p.address_number, address_neighborhood: p && p.address_neighborhood,
    address_city: p && p.address_city, address_state: p && p.address_state,
    pix_key: p && p.pix_key,
  });
  sendJSON(res, 200, { ok: r.ok, ...r });
});

route('POST', '/api/submit-application', async (req, res) => {
  const s = await getSession(req);
  let account = null;
  if (s && s.role === 'client') {
    account = await db.prepare('SELECT * FROM client_accounts WHERE id = ?').get(s.account_id);
  }
  const b = await readBody(req);
  const fullName = String(b.fullName || (account && account.name) || '').trim();
  const cpf = digits(b.cpf || (account && account.cpf));
  const email = String(b.email || (account && account.email) || '').trim().toLowerCase();
  const phone = digits(b.phone || (account && account.phone));
  const amount = Number(b.amount);
  const installments = parseInt(b.installments, 10);
  if (!validCPF(cpf)) {
    return sendError(res, 400, 'CPF inválido, confira os números.');
  }
  if (fullName.length < 3 || !validEmail(email) || phone.length < 10) {
    return sendError(res, 400, 'Confira os dados pessoais: nome completo, e-mail e telefone.');
  }
  if (!amount || amount < 10 || amount > 500) {
    return sendError(res, 400, 'O valor mínimo, sob análise de crédito, é R$ 10,00 e o máximo é R$ 500,00.');
  }
  if (!validInstallments(installments)) {
    return sendError(res, 400, 'Escolha de 1 a 30 parcelas diárias.');
  }
  const limit = await getClientLimit(cpf);
  if (limit && limit.approved_status === 'not_approved') {
    return sendError(res, 400, 'Sua análise de crédito não foi aprovada para novos empréstimos.');
  }
  if (limit && limit.limit_amount && amount > limit.limit_amount) {
    return sendError(res, 400, `Seu limite aprovado é de ${fmtBRL(limit.limit_amount)}. Peça até esse valor.`);
  }
  const profile = account ? await profileRow(account.id) : null;
  // Data de nascimento: quem já tem no perfil não precisa informar de
  // novo. Cliente antigo, sem a data, precisa informar aqui no pedido
  // (ou completar antes em "Meus dados") — sem travar sem orientação:
  // a mensagem diz onde completar.
  let birthDate = (profile && profile.birth_date) || null;
  if (b.birthDate !== undefined && b.birthDate !== null && String(b.birthDate).trim() !== '') {
    const bd = validBirthDate(b.birthDate);
    if (!bd.ok) return sendError(res, 400, bd.error);
    birthDate = bd.date;
  }
  if (!birthDate) {
    return sendError(res, 400, 'Informe sua data de nascimento. Você pode completar em “Meus dados” ou informar aqui no pedido.');
  }
  const address = {
    cep: b.addressCep || (profile && profile.address_cep),
    street: b.addressStreet || (profile && profile.address_street),
    number: b.addressNumber || (profile && profile.address_number),
    complement: b.addressComplement !== undefined ? b.addressComplement : (profile && profile.address_complement),
    neighborhood: b.addressNeighborhood || (profile && profile.address_neighborhood),
    city: b.addressCity || (profile && profile.address_city),
    state: b.addressState || (profile && profile.address_state),
  };
  if (!address.cep || !address.street || !address.number || !address.neighborhood || !address.city || !address.state) {
    return sendError(res, 400, 'Informe o endereço completo com CEP, rua, número, bairro, cidade e estado.');
  }
  const pixKey = String(b.pixKey !== undefined ? b.pixKey : (profile && profile.pix_key) || '').trim();
  if (!pixKey) {
    return sendError(res, 400, 'Informe a chave Pix para o depósito.');
  }
  let proof = null;
  if (b.proof) {
    try { proof = saveProof(b.proof); } catch (e) { return sendError(res, 400, e.message); }
  } else if (profile && (profile.proof_data)) {
    proof = { data: profile.proof_data, filename: profile.proof_filename, mimetype: profile.proof_mimetype };
  } else {
    return sendError(res, 400, 'Falta anexar o comprovante de endereço (foto ou PDF). A solicitação não avança sem esse documento.');
  }
  let idDocument = null;
  if (b.idDocument) {
    try { idDocument = saveIdDocument(b.idDocument); } catch (e) { return sendError(res, 400, e.message); }
  } else if (profile && profile.id_document_data) {
    idDocument = { data: profile.id_document_data, filename: profile.id_document_filename, mimetype: profile.id_document_mimetype };
  } else {
    return sendError(res, 400, 'Falta anexar o documento de identificação com foto (RG ou CNH). A solicitação não avança sem esse documento.');
  }
  // Selfie com o documento: cliente antigo, sem a selfie salva, precisa
  // enviar aqui no pedido (ou completar antes em "Meus dados").
  let selfie = null;
  if (b.selfie) {
    try { selfie = saveSelfie(b.selfie); } catch (e) { return sendError(res, 400, e.message); }
  } else if (profile && profile.selfie_data) {
    selfie = { data: profile.selfie_data, filename: profile.selfie_filename, mimetype: profile.selfie_mimetype };
  } else {
    return sendError(res, 400, 'Falta anexar a selfie segurando o documento, com o rosto visível. A solicitação não avança sem esse documento. Você pode enviar aqui no pedido ou completar em “Meus dados”.');
  }
  // Um pedido/empréstimo por vez: bloqueia se já houver pedido em
  // análise, aguardando aceite ou empréstimo ativo não quitado.
  const block = await requestBlockForCpf(cpf);
  if (block.blocked) return sendError(res, 400, block.reason);
  const info = await db.prepare(`INSERT INTO loan_applications
    (client_account_id, full_name, cpf, email, phone, address_cep, address_street, address_number,
     address_complement, address_neighborhood, address_city, address_state, proof_path, proof_data, proof_filename,
     proof_mimetype, id_document_data, id_document_filename, id_document_mimetype,
     selfie_data, selfie_filename, selfie_mimetype,
     bank_name, bank_agency, bank_account, bank_account_type, pix_key, amount, installments,
     status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', 'corrente', ?, ?, ?, 'pending', ?)`)
    .run(account ? account.id : null, fullName, cpf, email, phone, address.cep, address.street,
      address.number, address.complement, address.neighborhood, address.city, address.state,
      proof.filename, proof.data, proof.filename, proof.mimetype,
      idDocument.data, idDocument.filename, idDocument.mimetype,
      selfie.data, selfie.filename, selfie.mimetype,
      pixKey, amount, installments, nowISO());
  const appId = Number(info.lastInsertRowid);
  // Salva/atualiza o perfil do cliente com os dados da solicitação.
  if (account) {
    await db.prepare(`INSERT INTO client_profiles (client_account_id, birth_date, address_cep, address_street, address_number,
      address_complement, address_neighborhood, address_city, address_state,
      pix_key, proof_path, proof_data, proof_filename, proof_mimetype,
      id_document_data, id_document_filename, id_document_mimetype,
      selfie_data, selfie_filename, selfie_mimetype, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_account_id) DO UPDATE SET birth_date = excluded.birth_date,
      address_cep = excluded.address_cep,
      address_street = excluded.address_street, address_number = excluded.address_number,
      address_complement = excluded.address_complement, address_neighborhood = excluded.address_neighborhood,
      address_city = excluded.address_city, address_state = excluded.address_state,
      pix_key = excluded.pix_key, proof_path = excluded.proof_path,
      proof_data = excluded.proof_data,
      proof_filename = excluded.proof_filename, proof_mimetype = excluded.proof_mimetype,
      id_document_data = excluded.id_document_data,
      id_document_filename = excluded.id_document_filename, id_document_mimetype = excluded.id_document_mimetype,
      selfie_data = excluded.selfie_data,
      selfie_filename = excluded.selfie_filename, selfie_mimetype = excluded.selfie_mimetype,
      updated_at = excluded.updated_at`)
      .run(account.id, birthDate, address.cep, address.street, address.number, address.complement,
        address.neighborhood, address.city, address.state,
        pixKey, proof.filename, proof.data, proof.filename, proof.mimetype,
        idDocument.data, idDocument.filename, idDocument.mimetype,
        selfie.data, selfie.filename, selfie.mimetype, nowISO());
  }
  // Sincronização aguardada (await): sem await, na Vercel serverless a
  // migração para o Asaas podia ser interrompida quando a resposta era
  // enviada. Erros não travam a solicitação.
  try {
    await syncAsaasCustomer({
      name: fullName, cpf, email, phone,
      birth_date: birthDate,
      address_cep: address.cep, address_street: address.street, address_number: address.number,
      address_neighborhood: address.neighborhood, address_city: address.city, address_state: address.state,
      pix_key: pixKey,
    });
  } catch {}
  // Notificações por e-mail (aguardadas, como a sincronização acima, para
  // não serem interrompidas na Vercel; falha de envio não trava o pedido).
  const installmentValue = clientInstallment(amount, installments);
  await Promise.all([
    notifyAdminByEmail(`Novo pedido de empréstimo #${appId} — ${fullName}`, [
      'Olá!',
      `${fullName} fez um novo pedido de empréstimo pelo site: ${fmtBRL(amount)} em ${installments}x de ${fmtBRL(installmentValue)} (total ${fmtBRL(round2(installmentValue * installments))}).`,
      'Entre no painel do administrador para analisar o pedido.',
    ]),
    notificationEmail(email, 'Recebemos seu pedido — Agora Empréstimos', [
      `Olá, ${fullName}!`,
      `Recebemos seu pedido de empréstimo de ${fmtBRL(amount)} em ${installments} parcela(s), sob análise de crédito.`,
      'Seu pedido está sob análise de crédito. Assim que houver uma decisão, você será avisado e poderá acompanhar pelo site.',
    ]),
    notifyAdminPush('Novo pedido de empréstimo', `${fullName} pediu ${fmtBRL(amount)} em ${installments}x. Toque para analisar.`),
    notifyClientPushFor({ cpf, email }, 'Recebemos seu pedido', `Seu pedido de ${fmtBRL(amount)} em ${installments}x está sob análise de crédito.`),
  ]);
  sendJSON(res, 200, { ok: true, id: appId, amount, installments });
});

// ------------------------------------------------------- atendimento (bot)
function normText(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ');
}
async function findSupportAnswer(message) {
  const answers = await db.prepare('SELECT * FROM support_answers ORDER BY rowid').all();
  const text = ' ' + normText(message) + ' ';
  let best = null, bestScore = 0, bestLen = 0;
  for (const a of answers) {
    const kws = String(a.keywords || '').split(',').map((k) => normText(k).trim()).filter(Boolean);
    let score = 0, len = 0;
    for (const kw of kws) { if (text.includes(kw)) { score++; len += kw.length; } }
    if (score > bestScore || (score === bestScore && score > 0 && len > bestLen)) {
      bestScore = score; bestLen = len; best = a;
    }
  }
  return best;
}
async function supportTopics() {
  return await db.prepare('SELECT key, topic FROM support_answers ORDER BY rowid').all();
}
async function getOrCreateChat(accountId) {
  let row = await db.prepare('SELECT * FROM support_chats WHERE client_account_id = ?').get(accountId);
  if (!row) {
    const info = await db.prepare('INSERT INTO support_chats (client_account_id, messages, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(accountId, '[]', nowISO(), nowISO());
    row = await db.prepare('SELECT * FROM support_chats WHERE id = ?').get(Number(info.lastInsertRowid));
  }
  return row;
}
async function appendChatMessage(accountId, role, text) {
  const row = await getOrCreateChat(accountId);
  const msgs = JSON.parse(row.messages || '[]');
  msgs.push({ role, text, at: nowISO() });
  await db.prepare('UPDATE support_chats SET messages = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(msgs), nowISO(), row.id);
  return msgs;
}

// Assuntos do atendimento que abrem um fluxo com ações (e não só uma
// resposta de texto): cancelar empréstimo, devolução/estorno e pedido
// pelo chat. Quando o cliente toca no assunto (ou escreve algo que casa
// com ele), a resposta traz também o campo `action` com os dados para a
// tela montar os botões e o formulário.
const ACTION_TOPICS = ['cancelar', 'devolucao', 'pedido-chat'];

async function clientActiveLoansForChat(client) {
  const loans = await db.prepare("SELECT * FROM loans WHERE client_account_id = ? AND status = 'active' ORDER BY id DESC").all(client.id);
  return Promise.all(loans.map(async (l) => {
    const s = await loanSummary(l);
    return { id: l.id, amount: l.amount, installments: l.installments, installmentAmount: l.installment_amount, paid: s.paid, remaining: s.remaining, totalToPay: l.total_to_pay };
  }));
}

async function clientPaidInstallmentsForChat(client) {
  const loans = await db.prepare('SELECT * FROM loans WHERE client_account_id = ? ORDER BY id DESC').all(client.id);
  const out = [];
  for (const loan of loans) {
    const summary = await loanSummary(loan);
    for (const inst of summary.installmentsDetail) {
      if (inst.paid > 0 && inst.remaining <= 0 && inst.status !== 'refunded') {
        const existing = await db.prepare("SELECT id, status FROM refund_requests WHERE loan_id = ? AND installment = ? AND status IN ('pending','refunded')").get(loan.id, inst.installment);
        out.push({
          loanId: loan.id, installment: inst.installment, amount: inst.paid,
          dueDate: inst.dueDate, loanAmount: loan.amount,
          hasPendingRefund: !!existing,
        });
      }
    }
  }
  return out;
}

function profileMissingItems(profile) {
  if (!profile) return ['endereço completo', 'chave Pix', 'comprovante de endereço', 'documento de identificação', 'selfie com o documento', 'data de nascimento'];
  const missing = [];
  if (!profile.address_cep || !profile.address_street || !profile.address_number || !profile.address_neighborhood || !profile.address_city || !profile.address_state) missing.push('endereço completo');
  if (!profile.pix_key) missing.push('chave Pix');
  if (!(profile.proof_data)) missing.push('comprovante de endereço');
  if (!profile.id_document_data) missing.push('documento de identificação');
  if (!profile.selfie_data) missing.push('selfie com o documento');
  if (!profile.birth_date) missing.push('data de nascimento');
  return missing;
}

async function supportActionFor(client, topicKey) {
  if (topicKey === 'cancelar') {
    return { type: 'cancel-loan', loans: await clientActiveLoansForChat(client) };
  }
  if (topicKey === 'devolucao') {
    return { type: 'refund', paidInstallments: await clientPaidInstallmentsForChat(client) };
  }
  if (topicKey === 'pedido-chat') {
    const profile = await profileRow(client.id);
    const missing = profileMissingItems(profile);
    const block = await requestBlockForCpf(client.cpf);
    return { type: 'order', profileComplete: missing.length === 0, missing, ...requestStatePublic(block) };
  }
  return null;
}

function refundRow(r) {
  return {
    id: r.id, loanId: r.loan_id, installment: r.installment, amount: r.amount,
    reason: r.reason, status: r.status, errorMessage: r.error_message,
    clientName: r.client_name, clientCpf: r.client_cpf,
    asaasPaymentId: r.asaas_payment_id, asaasRefundId: r.asaas_refund_id,
    requestedAt: r.requested_at, reviewedAt: r.reviewed_at,
  };
}

route('GET', '/api/support/chat', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const row = await getOrCreateChat(c.id);
  sendJSON(res, 200, { ok: true, messages: JSON.parse(row.messages || '[]'), topics: await supportTopics() });
});

route('POST', '/api/support/message', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  let reply, topicKey = null;
  if (b.topic) {
    const a = await db.prepare('SELECT * FROM support_answers WHERE key = ?').get(String(b.topic));
    if (!a) return sendError(res, 400, 'Assunto não encontrado.');
    reply = a.answer; topicKey = a.key;
    await appendChatMessage(c.id, 'user', a.topic);
  } else {
    const text = String(b.message || '').trim();
    if (!text) return sendError(res, 400, 'Escreva sua dúvida.');
    if (text.length > 500) return sendError(res, 400, 'Mensagem muito longa.');
    const found = await findSupportAnswer(text);
    reply = found ? found.answer : SUPPORT_FALLBACK;
    topicKey = found ? found.key : null;
    await appendChatMessage(c.id, 'user', text);
  }
  const messages = await appendChatMessage(c.id, 'bot', reply);
  const action = topicKey && ACTION_TOPICS.includes(topicKey) ? await supportActionFor(c, topicKey) : null;
  sendJSON(res, 200, { ok: true, reply, topic: topicKey, messages, action });
});

// ---- Cancelar empréstimo pelo chat (cliente)
route('POST', '/api/support/cancel-loan', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(b.loanId);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  if (loan.client_account_id !== c.id) return sendError(res, 403, 'Este empréstimo não é seu.');
  await appendChatMessage(c.id, 'user', `Quero cancelar o empréstimo #${loan.id} (${fmtBRL(loan.amount)} em ${loan.installments}x).`);
  try {
    const result = await cancelLoanInternal(loan, { type: 'client', clientName: c.name });
    let msg = `Empréstimo #${loan.id} cancelado. As cobranças futuras param` +
      (result.asaasCancelled.length ? ` — inclusive ${result.asaasCancelled.length} cobrança(s) Pix/boleto cancelada(s) no Asaas` : '') +
      ` — e o registro fica no histórico. O administrador foi avisado.`;
    if (result.asaasFailures.length) {
      msg += ` Atenção: ${result.asaasFailures.length} cobrança(s) no Asaas não pôde(ram) ser cancelada(s) e o administrador foi avisado: ${result.asaasFailures.map((f) => `parcela ${f.installment} (${f.error})`).join('; ')}`;
    }
    await appendChatMessage(c.id, 'bot', msg);
    sendJSON(res, 200, { ok: true, status: 'cancelled', loanId: loan.id, ...result });
  } catch (e) {
    await appendChatMessage(c.id, 'bot', `Não foi possível cancelar o empréstimo #${loan.id}: ${e.message}`);
    return sendError(res, 400, e.message);
  }
});

// ---- Pedido de devolução / estorno pelo chat (cliente)
// O pedido NÃO estorna sozinho: fica pendente para o administrador
// aprovar ou recusar. Só a aprovação executa o estorno no Asaas.
route('POST', '/api/support/refund-request', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(b.loanId);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  if (loan.client_account_id !== c.id) return sendError(res, 403, 'Este empréstimo não é seu.');
  const installment = parseInt(b.installment, 10);
  if (!installment || installment < 1 || installment > loan.installments) return sendError(res, 400, 'Parcela inválida.');
  const summary = await loanSummary(loan);
  const inst = summary.installmentsDetail.find((x) => x.installment === installment);
  if (!inst || inst.paid <= 0 || inst.remaining > 0) return sendError(res, 400, 'Só é possível pedir a devolução de uma parcela já paga.');
  if (inst.status === 'refunded') return sendError(res, 400, 'Esta parcela já foi estornada.');
  const existing = await db.prepare("SELECT * FROM refund_requests WHERE loan_id = ? AND installment = ? AND status IN ('pending','refunded')").get(loan.id, installment);
  if (existing) return sendError(res, 400, existing.status === 'pending' ? 'Já existe um pedido de devolução pendente para esta parcela.' : 'Esta parcela já foi estornada.');
  const reason = String(b.reason || '').trim().slice(0, 300);
  // Cobrança correspondente no Asaas (se houver): o estorno é feito sobre
  // ela quando o administrador aprovar. Sem cobrança no Asaas, a aprovação
  // falha de forma visível — o estorno precisa ser feito manualmente.
  const charge = await findAsaasChargeForInstallment(loan.id, installment);
  const info = await db.prepare(`INSERT INTO refund_requests
    (loan_id, installment, amount, reason, client_account_id, client_name, client_cpf,
     asaas_payment_id, status, requested_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
    .run(loan.id, installment, inst.paid, reason || null, c.id, c.name, c.cpf,
      charge ? charge.provider_payment_id : null, nowISO(), nowISO(), nowISO());
  const requestId = Number(info.lastInsertRowid);
  await appendChatMessage(c.id, 'user', `Quero a devolução da parcela ${installment} do empréstimo #${loan.id} (${fmtBRL(inst.paid)})${reason ? ` — motivo: ${reason}` : ''}.`);
  await appendChatMessage(c.id, 'bot', `Pedido de devolução registrado: parcela ${installment} do empréstimo #${loan.id}, ${fmtBRL(inst.paid)}. Ele fica pendente para o administrador analisar — nada é estornado sozinho. Você acompanha o estado aqui e na aba “Minhas parcelas”.`);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('refund_requested', null, loan.id, inst.paid, `Cliente ${c.name} pediu a devolução da parcela ${installment} do empréstimo #${loan.id} (${fmtBRL(inst.paid)})${reason ? ` — motivo: ${reason}` : ''}. Aguardando análise do administrador.`, nowISO());
  await Promise.all([
    notifyAdminByEmail(`Pedido de devolução — ${c.name}`, [
      'Olá!',
      `${c.name} pediu a devolução da parcela ${installment} do empréstimo #${loan.id}, no valor de ${fmtBRL(inst.paid)}${reason ? ` — motivo: ${reason}` : ''}.`,
      'Entre no painel do administrador, na aba Atendimento, para aprovar ou recusar. Nada é estornado sozinho.',
    ]),
    notifyAdminPush('Pedido de devolução', `${c.name} pediu a devolução de ${fmtBRL(inst.paid)} (parcela ${installment} do empréstimo #${loan.id}).`),
  ]);
  sendJSON(res, 200, { ok: true, id: requestId, status: 'pending', loanId: loan.id, installment, amount: inst.paid });
});

route('GET', '/api/support/refunds', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const rows = await db.prepare('SELECT * FROM refund_requests WHERE client_account_id = ? ORDER BY id DESC').all(c.id);
  sendJSON(res, 200, { ok: true, refunds: rows.map(refundRow) });
});

// ---- Fazer pedido direto no chat (cliente)
route('POST', '/api/support/order', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  const amount = Number(b.amount);
  const installments = parseInt(b.installments, 10);
  if (!amount || amount < 10 || amount > 500) {
    return sendError(res, 400, 'O valor do pedido vai de R$ 10,00 a R$ 500,00.');
  }
  if (!validInstallments(installments)) {
    return sendError(res, 400, 'A quantidade de parcelas no pedido pelo chat deve ser de 1 a 30.');
  }
  // O pedido pelo chat reutiliza os dados já salvos no cadastro do
  // cliente (endereço, comprovante, documento e chave Pix). Sem eles, o
  // cliente precisa completar "Meus dados" antes de pedir pelo chat.
  const profile = await profileRow(c.id);
  const missing = profileMissingItems(profile);
  if (missing.length) {
    return sendError(res, 400, `Complete seus dados antes de pedir pelo chat: falta ${missing.join(', ')}. Vá em “Meus dados”.`);
  }
  const limit = await getClientLimit(c.cpf);
  if (limit && limit.approved_status === 'not_approved') {
    return sendError(res, 400, 'Sua análise de crédito não foi aprovada para novos empréstimos.');
  }
  if (limit && limit.limit_amount && amount > limit.limit_amount) {
    return sendError(res, 400, `Seu limite aprovado é de ${fmtBRL(limit.limit_amount)}. Peça até esse valor.`);
  }
  // Um pedido/empréstimo por vez (vale também para o pedido pelo chat).
  const block = await requestBlockForCpf(c.cpf);
  if (block.blocked) return sendError(res, 400, block.reason);
  const info = await db.prepare(`INSERT INTO loan_applications
    (client_account_id, full_name, cpf, email, phone, address_cep, address_street, address_number,
     address_complement, address_neighborhood, address_city, address_state, proof_path, proof_data, proof_filename,
     proof_mimetype, id_document_data, id_document_filename, id_document_mimetype,
     selfie_data, selfie_filename, selfie_mimetype,
     bank_name, bank_agency, bank_account, bank_account_type, pix_key, amount, installments,
     status, source, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', 'corrente', ?, ?, ?, 'pending', 'chat', ?)`)
    .run(c.id, c.name, c.cpf, c.email, c.phone, profile.address_cep, profile.address_street,
      profile.address_number, profile.address_complement, profile.address_neighborhood, profile.address_city, profile.address_state,
      profile.proof_filename, profile.proof_data, profile.proof_filename, profile.proof_mimetype,
      profile.id_document_data, profile.id_document_filename, profile.id_document_mimetype,
      profile.selfie_data, profile.selfie_filename, profile.selfie_mimetype,
      profile.pix_key, amount, installments, nowISO());
  const appId = Number(info.lastInsertRowid);
  // Sincronização aguardada (await): sem await, na Vercel serverless a
  // migração para o Asaas podia ser interrompida quando a resposta era
  // enviada. Erros não travam o pedido.
  try {
    await syncAsaasCustomer({
      name: c.name, cpf: c.cpf, email: c.email, phone: c.phone,
      birth_date: profile.birth_date,
      address_cep: profile.address_cep, address_street: profile.address_street, address_number: profile.address_number,
      address_neighborhood: profile.address_neighborhood, address_city: profile.address_city, address_state: profile.address_state,
      pix_key: profile.pix_key,
    });
  } catch {}
  const installmentAmount = clientInstallment(amount, installments);
  await appendChatMessage(c.id, 'user', `Quero pedir um empréstimo de ${fmtBRL(amount)} em ${installments}x.`);
  await appendChatMessage(c.id, 'bot', `Pedido #${appId} criado pelo chat: ${fmtBRL(amount)} em ${installments} parcela(s), sob análise de crédito. O administrador foi avisado e vai analisar. Você acompanha o resultado na aba “Minhas parcelas”.`);
  await Promise.all([
    notifyAdminByEmail(`Novo pedido pelo chat #${appId} — ${c.name}`, [
      'Olá!',
      `${c.name} fez um pedido de empréstimo pelo chat de atendimento: ${fmtBRL(amount)} em ${installments}x de ${fmtBRL(installmentAmount)} (total ${fmtBRL(round2(installmentAmount * installments))}).`,
      'Entre no painel do administrador para analisar o pedido.',
    ]),
    notificationEmail(c.email, 'Recebemos seu pedido — Agora Empréstimos', [
      `Olá, ${c.name}!`,
      `Recebemos seu pedido de empréstimo de ${fmtBRL(amount)} em ${installments} parcela(s), feito pelo chat de atendimento, sob análise de crédito.`,
      'Seu pedido está sob análise de crédito. Assim que houver uma decisão, você será avisado por este e-mail e poderá acompanhar pelo site.',
    ]),
    notifyAdminPush('Novo pedido pelo chat', `${c.name} pediu ${fmtBRL(amount)} em ${installments}x pelo chat. Toque para analisar.`),
    notifyClientPush(c.id, 'Recebemos seu pedido', `Seu pedido de ${fmtBRL(amount)} em ${installments}x está sob análise de crédito.`),
  ]);
  sendJSON(res, 200, { ok: true, id: appId, source: 'chat', amount, installments });
});

// ---- Devoluções / estornos (administrador)
route('GET', '/api/admin/refund-requests', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const rows = await db.prepare('SELECT * FROM refund_requests ORDER BY id DESC').all();
  sendJSON(res, 200, { ok: true, refunds: rows.map(refundRow) });
});

route('POST', '/api/admin/refund-requests/:id/review', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const r = await db.prepare('SELECT * FROM refund_requests WHERE id = ?').get(params.id);
  if (!r) return sendError(res, 404, 'Pedido de devolução não encontrado.');
  if (r.status !== 'pending' && r.status !== 'failed') {
    return sendError(res, 400, 'Este pedido de devolução já foi analisado.');
  }
  if (!b.approve) {
    await db.prepare("UPDATE refund_requests SET status = 'rejected', reviewed_at = ?, reviewed_by_admin_id = ?, updated_at = ? WHERE id = ?")
      .run(nowISO(), a.admin.id, nowISO(), r.id);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('refund_rejected', a.admin.id, r.loan_id, r.amount, `Administrador recusou a devolução da parcela ${r.installment} do empréstimo #${r.loan_id} (${fmtBRL(r.amount)}) — cliente ${r.client_name}.`, nowISO());
    await appendChatMessage(r.client_account_id, 'bot', `Seu pedido de devolução da parcela ${r.installment} do empréstimo #${r.loan_id} (${fmtBRL(r.amount)}) foi recusado pelo administrador.`);
    return sendJSON(res, 200, { ok: true, status: 'rejected' });
  }
  // Aprovar = executar o estorno no Asaas (POST /v3/payments/{id}/refund).
  // Sem chave do Asaas ou sem cobrança no Asaas para essa parcela, o
  // pedido fica como erro visível para o administrador — sem travar o
  // resto e sem mexer no caixa.
  const settings = await getAsaasSettings();
  let error = null;
  let refundId = null;
  const chargeRow = await findAsaasChargeForInstallment(r.loan_id, r.installment);
  const asaasPaymentId = r.asaas_payment_id || (chargeRow && chargeRow.provider_payment_id);
  if (!settings || !settings.api_key) {
    error = 'Asaas não conectado: configure a chave do Asaas na aba Asaas para executar o estorno.';
  } else if (!asaasPaymentId) {
    error = 'Não há cobrança no Asaas para esta parcela (pagamento registrado fora do Asaas). O estorno precisa ser feito manualmente pelo Pix.';
  } else {
    try {
      const refund = await asaasRequest(settings, 'POST', `/payments/${asaasPaymentId}/refund`, {
        value: r.amount,
        description: r.reason ? `Estorno — ${r.reason}` : `Estorno parcela ${r.installment} — Agora Empréstimos`,
      });
      refundId = refund && refund.id ? refund.id : null;
    } catch (e) {
      error = `O Asaas recusou o estorno: ${e.message}`;
    }
  }
  if (error) {
    await db.prepare("UPDATE refund_requests SET status = 'failed', error_message = ?, reviewed_at = ?, reviewed_by_admin_id = ?, updated_at = ? WHERE id = ?")
      .run(error, nowISO(), a.admin.id, nowISO(), r.id);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('refund_failed', a.admin.id, r.loan_id, r.amount, `Estorno da parcela ${r.installment} do empréstimo #${r.loan_id} (${fmtBRL(r.amount)}) falhou: ${error}`, nowISO());
    await appendChatMessage(r.client_account_id, 'bot', `Seu pedido de devolução da parcela ${r.installment} do empréstimo #${r.loan_id} (${fmtBRL(r.amount)}) foi aprovado, mas o estorno não pôde ser executado no Asaas: ${error} O administrador vai resolver.`);
    return sendJSON(res, 200, { ok: true, status: 'failed', error });
  }
  await db.prepare("UPDATE refund_requests SET status = 'refunded', asaas_refund_id = ?, asaas_payment_id = ?, error_message = NULL, reviewed_at = ?, reviewed_by_admin_id = ?, updated_at = ? WHERE id = ?")
    .run(refundId, asaasPaymentId, nowISO(), a.admin.id, nowISO(), r.id);
  // Saída no caixa: o valor devolvido ao cliente.
  await db.prepare("INSERT INTO cash_entries (type, amount, method, description, date, loan_id, created_at) VALUES ('out', ?, 'Pix', ?, ?, ?, ?)")
    .run(r.amount, `Estorno — parcela ${r.installment} — ${r.client_name} (empréstimo #${r.loan_id})`, todayStr(), r.loan_id, nowISO());
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('refund_approved', a.admin.id, r.loan_id, r.amount, `Administrador aprovou e executou o estorno da parcela ${r.installment} do empréstimo #${r.loan_id} (${fmtBRL(r.amount)}) no Asaas${refundId ? ` (estorno ${refundId})` : ''}. Cliente ${r.client_name}.`, nowISO());
  await appendChatMessage(r.client_account_id, 'bot', `Seu pedido de devolução foi aprovado e o estorno de ${fmtBRL(r.amount)} (parcela ${r.installment} do empréstimo #${r.loan_id}) foi executado no Asaas.`);
  sendJSON(res, 200, { ok: true, status: 'refunded', asaasRefundId: refundId });
});

// Pedido marcado como visto pelo administrador (ele abriu o detalhe).
route('POST', '/api/application/:id/mark-seen', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  await db.prepare('UPDATE loan_applications SET seen_by_admin = 1 WHERE id = ?').run(params.id);
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/admin/support-chats', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const rows = await db.prepare(`SELECT sc.*, ca.name AS clientName, ca.cpf AS clientCpf FROM support_chats sc
    JOIN client_accounts ca ON ca.id = sc.client_account_id ORDER BY sc.updated_at DESC`).all();
  sendJSON(res, 200, {
    ok: true,
    chats: rows.map((r) => ({
      id: r.id, clientAccountId: r.client_account_id, clientName: r.clientName,
      clientCpf: r.clientCpf, messages: JSON.parse(r.messages || '[]'), updatedAt: r.updated_at,
    })),
  });
});

route('GET', '/api/admin/support-answers', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, { ok: true, answers: await db.prepare('SELECT * FROM support_answers ORDER BY rowid').all() });
});

route('POST', '/api/admin/support-answers', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const key = String(b.key || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!key || !b.topic || !b.answer) return sendError(res, 400, 'Informe o identificador, o assunto e a resposta.');
  await db.prepare(`INSERT INTO support_answers (key, topic, keywords, answer, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET topic = excluded.topic, keywords = excluded.keywords,
    answer = excluded.answer, updated_at = excluded.updated_at`)
    .run(key, String(b.topic).trim(), String(b.keywords || '').trim(), String(b.answer).trim(), nowISO());
  sendJSON(res, 200, { ok: true });
});

route('DELETE', '/api/admin/support-answer/:key', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  await db.prepare('DELETE FROM support_answers WHERE key = ?').run(params.key);
  sendJSON(res, 200, { ok: true });
});

// ---- Pix / boleto da parcela (cliente ou admin)
// O cliente escolhe Pix ou boleto. Com o Asaas conectado, a cobrança é
// criada no Asaas (billingType PIX ou BOLETO) e reaproveitada enquanto
// estiver pendente/vencida, sem duplicar cobrança do mesmo tipo para a
// mesma parcela. O Asaas tem valor mínimo por cobrança (boleto
// R$ 10,00 para boleto e Pix): parcela abaixo do mínimo é agrupada com as
// parcelas seguintes ainda não pagas até o total atingir o mínimo, e a
// cobrança cobre todas elas (installments_json). Se nem o saldo
// restante atingir o mínimo, tenta o Asaas com o total restante mesmo
// assim; recusado, o Pix cai para o código local do total e o boleto
// devolve mensagem clara sobre o mínimo. Sem Asaas, o Pix pode cair
// para o código gerado pelo app com a chave de recebimento do Caixa;
// boleto NÃO é inventado pelo app — sem Asaas, a resposta orienta pagar
// via Pix ou falar com o administrador, sem erro técnico cru para o
// cliente. Quando o Asaas falha e o Pix cai para o código local, o
// administrador recebe o motivo (warning/asaasError) e o cliente uma
// mensagem simples.
function chargeResponse(row, extra = {}) {
  if (!row) return null;
  const covered = chargeInstallments(row);
  // QR Code para a tela de pagamento: imagem do Asaas quando existe
  // (guardada na cobrança, inclusive no reaproveitamento); senão, QR
  // gerado pelo app a partir do código copia-e-cola (Pix local com a
  // chave aleatória do Caixa, ou cobrança antiga sem imagem salva).
  const storedQrImage = extra.pixQrImage || row.pix_qr_image || row.pixQrImage || null;
  const pixQrCodeImage = row.method === 'pix' && row.code
    ? (storedQrImage
      ? (String(storedQrImage).startsWith('data:') ? storedQrImage : `data:image/png;base64,${storedQrImage}`)
      : qrSvgDataUrl(row.code))
    : null;
  return {
    id: row.id,
    loanId: row.loan_id !== undefined ? row.loan_id : row.loanId,
    installment: row.installment,
    installments: covered,
    firstInstallment: covered[0],
    lastInstallment: covered[covered.length - 1],
    grouped: covered.length > 1,
    amount: row.amount,
    // Cliente não vê a quebra/taxa (decisão do Diego): só o valor
    // atualizado. Administrador continua vendo juros e taxa.
    ...(extra.hideLateInterest ? {} : {
      lateInterestAmount: round2(extra.lateInterestAmount !== undefined
        ? extra.lateInterestAmount : (row.late_interest_amount || 0)),
      lateRate: LATE_INTEREST_RATE,
    }),
    dueDate: row.due_date || row.dueDate,
    originalDueDate: extra.originalDueDate || row.due_date || row.dueDate,
    dueDateAdjusted: !!extra.dueDateAdjusted,
    method: row.method,
    code: row.code || null,
    barcode: row.barcode || row.identification_field || null,
    identificationField: row.identification_field || row.identificationField || row.barcode || null,
    bankSlipUrl: row.bank_slip_url || row.bankSlipUrl || null,
    invoiceUrl: row.invoice_url || row.invoiceUrl || null,
    pixQrImage: storedQrImage,
    pixQrCodeImage,
    pixQrPayload: row.method === 'pix' ? (row.code || null) : null,
    pixQrSource: pixQrCodeImage ? (storedQrImage ? 'asaas' : 'app') : null,
    provider: row.provider,
    providerPaymentId: row.provider_payment_id || row.providerPaymentId || null,
    providerStatus: row.provider_status || row.providerStatus || null,
    asaasEnvironment: extra.asaasEnvironment || null,
    reused: !!extra.reused,
    // Chave aleatória (ou outra chave configurada) sempre explícita na
    // tela de pagamento: se QR/copia-e-cola falhar no banco, o cliente
    // paga direto pela chave no valor exato da cobrança.
    receivePixKey: extra.receivePixKey ? normalizePixKey(extra.receivePixKey) : null,
    receivePixKeyType: extra.receivePixKey ? receivePixKeyType(extra.receivePixKey) : null,
    receivePixName: extra.receivePixName || null,
    receivePixCity: extra.receivePixCity || null,
    pixExpiresAt: row.pix_expires_at || extra.pixExpiresAt || null,
    pixPayloadValid: row.method === 'pix' && row.code
      ? validatePixPayload(row.code, { amount: row.amount }).ok : null,
    regeneratedExpiredCharge: !!extra.regeneratedExpiredCharge,
    warning: extra.warning || null,
    asaasError: extra.asaasError || null,
  };
}
// Geração/reaproveitamento da cobrança de uma parcela (Pix ou boleto),
// reutilizável pela rota da tela de pagamento e pelo e-mail de cobrança
// com Pix. Devolve { status, body } no mesmo formato da rota; `role`
// ('admin' ou 'client') controla o nível de detalhe dos erros.
async function generateInstallmentCharge({ loanId, installment, method = 'pix', today = todayStr(), role = 'admin' }) {
  const capture = {
    req: { headers: {} },
    status: 500,
    body: { ok: false, error: 'Erro interno ao gerar a cobrança.' },
    writeHead(status) { this.status = status; },
    end(buf) { try { this.body = JSON.parse(Buffer.from(buf).toString('utf8')); } catch {} },
  };
  const res = capture;
  method = method === 'boleto' ? 'boleto' : 'pix';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today || '')) today = todayStr();
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
  if (!loan) { sendError(res, 404, 'Empréstimo não encontrado.'); return capture; }
  if (loan.status === 'cancelled') { sendError(res, 400, 'Este empréstimo está cancelado e não gera mais cobranças.'); return capture; }
  if (installment < 1 || installment > loan.installments) { sendError(res, 400, 'Parcela inválida.'); return capture; }
  // Saldo restante de cada parcela (valor da parcela menos o já pago):
  // é o que entra no agrupamento e no valor da cobrança.
  const paidRows = await db.prepare('SELECT installment, COALESCE(SUM(amount - COALESCE(late_interest_amount, 0)),0) AS total FROM payments WHERE loan_id = ? GROUP BY installment').all(loanId);
  const paidMap = new Map(paidRows.map((x) => [x.installment, x.total]));
  const remainingOf = (i) => round2(loan.installment_amount - (paidMap.get(i) || 0));
  // Valor atualizado do dia: saldo + juros de atraso (5,90% ao dia).
  // Cobrança gerada ontem com valor menor não é reaproveitada hoje —
  // sameChargeAmount compara com o atualizado de hoje e regenera.
  const lateOf = (i) => lateInterestFor(Math.max(0, remainingOf(i)), addDays(loan.start_date, i - 1), today);
  const updatedOf = (i) => lateOf(i).updatedAmount;
  if (remainingOf(installment) <= 0.005) {
    sendError(res, 400, 'Esta parcela já está paga e não precisa de nova cobrança.'); return capture;
  }
  const originalDueDate = addDays(loan.start_date, installment - 1);
  // O Asaas não aceita vencimento no passado: parcela vencida gera a
  // cobrança com vencimento para hoje (data válida mais próxima), e a
  // tela avisa o ajuste. Na cobrança agrupada vale o vencimento da
  // primeira parcela do grupo.
  const dueDate = originalDueDate < today ? today : originalDueDate;
  const dueDateAdjusted = dueDate !== originalDueDate;
  const settings = await getAsaasSettings();
  const asaasConnected = !!(settings && settings.api_key);
  const appSettings = await getAppSettings();
  const receivePixKey = appSettings && appSettings.receive_pix_key
    ? normalizePixKey(appSettings.receive_pix_key) : null;
  const receivePixExtra = {
    hideLateInterest: role === 'client',
    receivePixKey,
    receivePixName: appSettings ? appSettings.receive_pix_name : null,
    receivePixCity: appSettings ? appSettings.receive_pix_city : null,
  };
  // Agrupamento até o mínimo do Asaas: parcelas consecutivas ainda não
  // pagas a partir da escolhida. Sem Asaas conectado não há mínimo
  // (Pix local de uma parcela só; boleto nem é gerado).
  const minAmount = asaasConnected ? asaasMinForMethod(method) : 0;
  const group = [];
  let amount = 0;
  let lateInterestTotal = 0;
  for (let i = installment; i <= loan.installments && amount < minAmount - 0.005; i++) {
    const remaining = remainingOf(i);
    if (remaining <= 0.005) break;
    group.push(i);
    amount = round2(amount + updatedOf(i));
    lateInterestTotal = round2(lateInterestTotal + lateOf(i).lateInterest);
  }
  if (!group.length) {
    group.push(installment);
    amount = updatedOf(installment);
    lateInterestTotal = lateOf(installment).lateInterest;
  }
  const belowMinimum = asaasConnected && amount < minAmount - 0.005;
  const groupLabel = installmentsLabel(group);
  // Cobrança existente do mesmo método cobrindo a parcela pedida
  // (inclusive agrupada começando antes dela): reaproveita sem duplicar.
  const sameMethod = await db.prepare('SELECT * FROM installment_charges WHERE loan_id = ? AND method = ? ORDER BY id DESC').all(loanId, method);
  const existing = sameMethod.find((c) => chargeInstallments(c).includes(installment)) || null;
  let regeneratedExpiredCharge = false;
  const coveredRemaining = (row) => round2(chargeInstallments(row)
    .reduce((sum, i) => sum + updatedOf(i), 0));
  const sameChargeAmount = (row) => {
    const covered = coveredRemaining(row);
    return covered > 0.005 && Math.abs(Number(row.amount || 0) - covered) <= 0.005;
  };
  const cancelProviderCharge = async (row) => {
    if (!asaasConnected || !row || row.provider !== 'asaas' || !row.provider_payment_id) return;
    try { await asaasRequest(settings, 'DELETE', `/payments/${row.provider_payment_id}`); } catch { /* cobrança vencida/inválida: gerar a nova não pode travar */ }
  };
  const deleteCharge = async (row, cancelProvider = false) => {
    if (!row) return;
    if (cancelProvider) await cancelProviderCharge(row);
    await db.prepare('DELETE FROM installment_charges WHERE id = ?').run(row.id);
  };
  if (existing && existing.provider === 'asaas') {
    let current = existing;
    // Pix dinâmico tem expiração própria. Antes de reaproveitar, confere
    // status, payload, imagem e expirationDate direto no Asaas; assim um
    // código vencido não volta para a tela só porque o registro local
    // ainda estava como PENDING.
    if (method === 'pix' && asaasConnected && current.provider_payment_id) {
      try {
        const [payment, qr] = await Promise.all([
          asaasRequest(settings, 'GET', `/payments/${current.provider_payment_id}`),
          asaasRequest(settings, 'GET', `/payments/${current.provider_payment_id}/pixQrCode`),
        ]);
        current = {
          ...current,
          amount: payment.value !== undefined ? Number(payment.value) : current.amount,
          due_date: payment.dueDate || current.due_date,
          code: qr.payload || current.code,
          pix_qr_image: qr.encodedImage || current.pix_qr_image,
          pix_expires_at: qr.expirationDate || current.pix_expires_at,
          provider_status: payment.status || current.provider_status,
        };
        await db.prepare(`UPDATE installment_charges
          SET amount = ?, due_date = ?, code = ?, pix_qr_image = ?, pix_expires_at = ?, provider_status = ?
          WHERE id = ?`).run(current.amount, current.due_date, current.code, current.pix_qr_image,
          current.pix_expires_at, current.provider_status, current.id);
      } catch (e) {
        // Se a conferência falhar, a decisão abaixo usa vencimento,
        // expiração guardada, status e validade do payload local.
        console.error('Conferência da cobrança Pix no Asaas falhou:', e.message);
      }
    }
    const status = String(current.provider_status || 'PENDING').toUpperCase();
    const expiresAt = parsePixExpirationMs(current.pix_expires_at);
    const pixExpired = method === 'pix' && (
      status === 'OVERDUE'
      || String(current.due_date || '') < today
      || (Number.isFinite(expiresAt) && expiresAt <= Date.now())
    );
    const pixInvalid = method === 'pix' && !validatePixPayload(current.code, { amount: current.amount }).ok;
    const chargeMatches = chargeInstallments(current).includes(installment) && sameChargeAmount(current);
    const usable = chargeMatches && !pixExpired && !pixInvalid
      && (method === 'pix'
        ? status === 'PENDING' && !!current.code
        : ['PENDING', 'OVERDUE'].includes(status)
          && !!(current.identification_field || current.bank_slip_url || current.invoice_url));
    if (usable) {
      sendJSON(res, 200, {
        ok: true,
        ...chargeResponse(current, {
          ...receivePixExtra,
          originalDueDate, dueDateAdjusted: current.due_date !== originalDueDate,
          asaasEnvironment: asaasConnected ? settings.environment : null, reused: true,
        }),
      }); return capture;
    }
    if (['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(status)) {
      sendError(res, 409, 'Este pagamento já foi confirmado e está sendo baixado. Aguarde alguns instantes e atualize a tela.'); return capture;
    }
    // Cobrança vencida/expirada, inválida, cancelada ou divergente:
    // cancela a antiga no Asaas (quando possível), apaga o registro e
    // gera outra automaticamente, sem mostrar código vencido ao cliente.
    regeneratedExpiredCharge = method === 'pix' && (pixExpired || pixInvalid || !chargeMatches);
    await deleteCharge(current, ['PENDING', 'OVERDUE'].includes(status));
  } else if (existing && method === 'boleto') {
    // Boleto local antigo era só um número inventado pelo app: apaga e
    // exige cobrança real do Asaas.
    await deleteCharge(existing);
  } else if (existing && method === 'pix' && asaasConnected) {
    // Com o Asaas conectado, troca o código local pela cobrança real.
    await deleteCharge(existing);
  } else if (existing && method === 'pix') {
    const validation = validatePixPayload(existing.code, { amount: existing.amount, key: receivePixKey || undefined });
    if (validation.ok && chargeInstallments(existing).includes(installment) && sameChargeAmount(existing)) {
      sendJSON(res, 200, {
        ok: true,
        ...chargeResponse(existing, { ...receivePixExtra, originalDueDate, reused: true }),
      }); return capture;
    }
    regeneratedExpiredCharge = true;
    await deleteCharge(existing);
  }
  // Cobranças do mesmo método sobrepostas ao novo grupo (ex.: boleto
  // das parcelas 2 a 5 e agora um das 1 a 4): cancela/apaga as
  // substituídas para não cobrar a mesma parcela em duas cobranças.
  for (const c of sameMethod) {
    if (existing && c.id === existing.id) continue;
    if (chargeInstallments(c).some((i) => group.includes(i))) {
      await deleteCharge(c, ['PENDING', 'OVERDUE'].includes(String(c.provider_status || '').toUpperCase()));
    }
  }

  let asaasError = null;
  if (asaasConnected) {
    try {
      const app = await db.prepare('SELECT * FROM loan_applications WHERE loan_id = ? ORDER BY id DESC LIMIT 1').get(loanId);
      const cust = await syncAsaasCustomer({
        name: loan.client_name, cpf: loan.client_cpf,
        email: app ? app.email : undefined, phone: app ? app.phone : undefined,
        address_cep: app ? app.address_cep : undefined, address_street: app ? app.address_street : undefined,
        address_number: app ? app.address_number : undefined,
        address_neighborhood: app ? app.address_neighborhood : undefined,
        address_city: app ? app.address_city : undefined, address_state: app ? app.address_state : undefined,
        pix_key: app ? app.pix_key : undefined,
      });
      const customerId = cust.asaasCustomerId;
      if (!customerId) throw new Error('Não foi possível criar o cliente no Asaas.');
      const pay = await asaasRequest(settings, 'POST', '/payments', {
        customer: customerId,
        billingType: method === 'boleto' ? 'BOLETO' : 'PIX',
        value: amount,
        dueDate,
        description: group.length > 1
          ? `Parcelas ${group[0]} a ${group[group.length - 1]} — Agora Empréstimos`
          : `Parcela ${installment} — Agora Empréstimos`,
        externalReference: group.length > 1
          ? `agora-loan-${loanId}-installments-${group[0]}-${group[group.length - 1]}-${method}`
          : `agora-loan-${loanId}-installment-${installment}-${method}`,
      });
      let code = null;
      let pixQrImage = null;
      let pixExpiresAt = null;
      let identificationField = pay.identificationField || null;
      const bankSlipUrl = pay.bankSlipUrl || null;
      const invoiceUrl = pay.invoiceUrl || null;
      if (method === 'pix') {
        const qr = await asaasRequest(settings, 'GET', `/payments/${pay.id}/pixQrCode`);
        code = qr.payload || null;
        pixQrImage = qr.encodedImage || null;
        pixExpiresAt = qr.expirationDate || null;
        const validation = validatePixPayload(code, { amount });
        const expiresAtMs = parsePixExpirationMs(pixExpiresAt);
        if (!validation.ok || (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now())) {
          try { await asaasRequest(settings, 'DELETE', `/payments/${pay.id}`); } catch { /* não mostrar código inválido/expirado */ }
          throw new Error(!validation.ok
            ? `O Asaas retornou um código Pix inválido (${validation.error}).`
            : 'O Asaas retornou um código Pix já expirado.');
        }
      } else if (!identificationField) {
        try {
          const slip = await asaasRequest(settings, 'GET', `/payments/${pay.id}/identificationField`);
          identificationField = slip.identificationField || slip.barCode || null;
        } catch { /* o link do boleto ainda pode ser usado */ }
        if (!identificationField && !bankSlipUrl && !invoiceUrl) {
          throw new Error('O Asaas não retornou a linha digitável nem o link do boleto.');
        }
      }
      const row = await db.prepare(`INSERT INTO installment_charges
        (loan_id, installment, amount, due_date, method, code, barcode, identification_field, bank_slip_url, invoice_url, provider, provider_payment_id, provider_status, installments_json, pix_qr_image, pix_expires_at, late_interest_amount, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'asaas', ?, ?, ?, ?, ?, ?, ?)`)
        .run(loanId, group[0], amount, dueDate, method, code, identificationField,
          identificationField, bankSlipUrl, invoiceUrl, pay.id, pay.status || 'PENDING',
          JSON.stringify(group), pixQrImage, pixExpiresAt, lateInterestTotal, nowISO());
      const saved = await db.prepare('SELECT * FROM installment_charges WHERE id = ?').get(Number(row.lastInsertRowid));
      sendJSON(res, 200, {
        ok: true,
        ...chargeResponse(saved, {
          ...receivePixExtra,
          originalDueDate, dueDateAdjusted, pixQrImage, pixExpiresAt,
          asaasEnvironment: settings.environment,
          regeneratedExpiredCharge,
          warning: regeneratedExpiredCharge
            ? 'O código anterior estava vencido ou inválido. Geramos um novo código Pix para você pagar.'
            : null,
        }),
      }); return capture;
    } catch (e) {
      console.error(`Asaas ${method} falhou:`, e.message);
      asaasError = e.message;
      if (method === 'boleto') {
        if (belowMinimum) {
          sendError(res, 400, role === 'admin'
            ? `Não foi possível gerar o boleto: o Asaas só gera boleto a partir de ${fmtBRL(ASAAS_MIN_BOLETO)} e o saldo restante (${groupLabel}) é ${fmtBRL(amount)}. Erro do Asaas: ${e.message}`
            : `O boleto só pode ser gerado a partir de ${fmtBRL(ASAAS_MIN_BOLETO)} e o saldo restante é ${fmtBRL(amount)}. Pague via Pix ou fale com o administrador.`); return capture;
        }
        sendError(res, 400, role === 'admin'
          ? `Não foi possível gerar o boleto no Asaas (${settings.environment === 'production' ? 'Produção' : 'Testes/Sandbox'}): ${e.message}`
          : 'Não foi possível gerar o boleto agora. Tente pagar via Pix ou fale com o administrador.'); return capture;
      }
    }
  } else if (method === 'boleto') {
    sendError(res, 400, role === 'admin'
      ? 'Asaas não conectado: conecte a chave do Asaas na aba Asaas para gerar cobranças por boleto. Sem o Asaas, o cliente só consegue pagar via Pix com a chave de recebimento do Caixa.'
      : 'O pagamento por boleto está indisponível no momento. Pague via Pix ou fale com o administrador.'); return capture;
  }

  // Pix gerado pelo próprio app (BR Code válido, com a chave de
  // recebimento cadastrada pelo administrador na aba Caixa), quando o
  // Asaas não está conectado ou falhou. Com agrupamento, o código local
  // é do total do grupo.
  if (!appSettings || !receivePixKey) {
    sendError(res, 400, role === 'admin'
      ? (asaasError
        ? `O Asaas não gerou a cobrança Pix agora (${asaasError}) e a chave Pix para receber pagamentos não está configurada. Cadastre a chave na aba Caixa para gerar o código pelo app.`
        : 'Asaas não conectado e chave Pix para receber pagamentos não configurada. Conecte o Asaas ou cadastre a chave na aba Caixa.')
      : 'Não foi possível gerar o código Pix agora. Fale com o administrador.'); return capture;
  }
  const code = buildPixPayload({
    key: receivePixKey,
    name: appSettings.receive_pix_name,
    city: appSettings.receive_pix_city,
    amount,
    description: group.length > 1
      ? `Parcelas ${group[0]} a ${group[group.length - 1]} - Agora Emprestimos`
      : `Parcela ${installment} - Agora Emprestimos`,
    txid: `AGORA${loanId}P${group[0]}X${group[group.length - 1]}V${Math.round(amount * 100)}`,
  });
  const row = await db.prepare(`INSERT INTO installment_charges
    (loan_id, installment, amount, due_date, method, code, barcode, provider, provider_payment_id, provider_status, installments_json, late_interest_amount, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'local', NULL, NULL, ?, ?, ?)`)
    .run(loanId, group[0], amount, dueDate, method, code, null, JSON.stringify(group), lateInterestTotal, nowISO());
  const saved = await db.prepare('SELECT * FROM installment_charges WHERE id = ?').get(Number(row.lastInsertRowid));
  sendJSON(res, 200, {
    ok: true,
    ...chargeResponse(saved, {
      ...receivePixExtra,
      originalDueDate, dueDateAdjusted, regeneratedExpiredCharge,
      // Asaas falhou e caiu para o código local: o administrador vê o
      // motivo; o cliente, uma mensagem simples.
      warning: [
        regeneratedExpiredCharge ? 'O código anterior estava vencido ou inválido. Geramos um novo código Pix para você pagar.' : '',
        asaasError
          ? (role === 'admin'
            ? `O Asaas não gerou a cobrança Pix (${asaasError}); foi gerado o código Pix do app, sem baixa automática.`
            : 'Código Pix gerado pelo app. Depois do pagamento, a baixa pode levar um tempo — se demorar, fale com o administrador.')
          : '',
      ].filter(Boolean).join(' ') || null,
      asaasError: asaasError && role === 'admin' ? asaasError : null,
    }),
  });
  return capture;
}


route('POST', '/api/generate-charge', async (req, res) => {
  const s = await getSession(req);
  if (!s) return sendError(res, 401, 'Entre novamente.');
  const b = await readBody(req);
  const loanId = parseInt(b.loanId, 10);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
  if (loan && s.role === 'client' && loan.client_account_id !== s.account_id) {
    return sendError(res, 403, 'Este empréstimo não é seu.');
  }
  const result = await generateInstallmentCharge({
    loanId,
    installment: parseInt(b.installment, 10),
    method: b.method === 'boleto' ? 'boleto' : 'pix',
    today: /^\d{4}-\d{2}-\d{2}$/.test(b.today || '') ? b.today : todayStr(),
    role: s.role,
  });
  sendJSON(res, result.status, result.body);
});

route('GET', '/api/receipt/:id', async (req, res, params) => {
  const s = await getSession(req);
  if (!s) return sendError(res, 401, 'Entre novamente.');
  const pay = await db.prepare('SELECT * FROM payments WHERE id = ?').get(params.id);
  if (!pay) return sendError(res, 404, 'Pagamento não encontrado.');
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(pay.loan_id);
  if (s.role === 'client' && loan.client_account_id !== s.account_id) return sendError(res, 403, 'Acesso negado.');
  const summary = await loanSummary(loan);
  sendJSON(res, 200, {
    ok: true, receipt: {
      payment: pay, clientName: loan.client_name, clientCpf: loan.client_cpf,
      loanId: loan.id, remaining: summary.remaining, status: summary.remaining <= 0 ? 'quitada' : 'ativa',
    },
  });
});

// ---- admin
async function adminFromSession(req, res) {
  const s = await requireRole(req, res, 'admin');
  if (!s) return null;
  const a = await db.prepare('SELECT * FROM admin_accounts WHERE id = ?').get(s.account_id);
  if (!a) { sendError(res, 401, 'Administrador não encontrado.'); return null; }
  return { session: s, admin: a };
}

route('GET', '/api/summary', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const loans = await Promise.all((await db.prepare('SELECT * FROM loans WHERE status = ?').all('active')).map(loanSummary));
  const dueToday = round2(loans.reduce((s, l) => s + l.dueToday, 0));
  const receivedToday = round2((await db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE paid_at >= ?").get(todayStr() + 'T00:00:00')).t);
  const receivedMonth = round2((await db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE paid_at >= ?").get(todayStr().slice(0, 8) + '01T00:00:00')).t);
  const open = round2(loans.reduce((s, l) => s + l.remaining, 0));
  const overdue = round2(loans.reduce((s, l) => s + l.overdue, 0));
  const appCounts = applicationCountsFromRows(
    await db.prepare('SELECT id, status, seen_by_admin, source FROM loan_applications').all());
  const pendingRefunds = (await db.prepare("SELECT COUNT(*) AS n FROM refund_requests WHERE status = 'pending'").get()).n;
  sendJSON(res, 200, { ok: true, dueToday, receivedToday, receivedMonth, open, overdue,
    pending: appCounts.counts.pending, unseenPending: appCounts.unseenPending,
    unseenChatOrders: appCounts.unseenChatOrders, counts: appCounts.counts,
    pendingRefunds, loans, updatedAt: nowISO() });
});

// Contagem de pedidos por situação, para as sub-abas da seção Pedidos do
// administrador (Pendentes / Aguardando aceite do cliente / Enviados para
// pagamento / Recusados e cancelados / Todos). Status reais no banco:
// 'pending' (aguardando análise), 'awaiting_acceptance' (contraproposta
// aguardando o cliente aceitar/recusar), 'approved' (empréstimo criado e
// enviado para pagamento) e 'rejected' (recusado pelo administrador ou
// cancelado quando o cliente recusa a contraproposta — nesse caso
// acceptance_choice = 'declined').
// Fonte única dos contadores de pedidos: UMA consulta deriva contadores
// das sub-abas, pendentes, não vistos e último pedido. Antes cada número
// vinha de uma consulta separada e, com mudança no meio, o selo da aba
// podia mostrar um número que a lista de pedidos não tinha (selo fantasma
// relatado em 25/12/2026). 'cancelled' legado conta em Recusados e
// cancelados, igual à lista. Aceita linhas já carregadas (listagem) para
// contador e lista nascerem exatamente dos mesmos registros.
function applicationCountsFromRows(rows) {
  const counts = { pending: 0, awaitingAcceptance: 0, approved: 0, rejected: 0, total: 0 };
  let unseenPending = 0, unseenChatOrders = 0, latestApplicationId = 0;
  for (const row of rows) {
    counts.total++;
    if (row.id > latestApplicationId) latestApplicationId = row.id;
    if (row.status === 'pending') {
      counts.pending++;
      if (!row.seen_by_admin) {
        unseenPending++;
        if (row.source === 'chat') unseenChatOrders++;
      }
    } else if (row.status === 'awaiting_acceptance') counts.awaitingAcceptance++;
    else if (row.status === 'approved') counts.approved++;
    else if (row.status === 'rejected' || row.status === 'cancelled') counts.rejected++;
  }
  return { counts, unseenPending, unseenChatOrders, latestApplicationId };
}
async function applicationStatusCounts() {
  const rows = await db.prepare('SELECT id, status, seen_by_admin, source FROM loan_applications').all();
  return applicationCountsFromRows(rows).counts;
}

route('GET', '/api/applications', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const rows = await db.prepare('SELECT * FROM loan_applications ORDER BY id DESC').all();
  // Último envio Pix de cada pedido aprovado, para a sub-aba "Enviados
  // para pagamento" mostrar a situação real do envio (pendente, feito ou
  // falhou) sem inventar dado que não existe no sistema.
  const transfers = await db.prepare('SELECT * FROM loan_transfers WHERE application_id IS NOT NULL ORDER BY id DESC').all();
  const lastTransferByApp = new Map();
  for (const t of transfers) {
    if (!lastTransferByApp.has(t.application_id)) lastTransferByApp.set(t.application_id, t);
  }
  const apps = rows.map((x) => {
    const t = lastTransferByApp.get(x.id) || null;
    const approvedAmount = x.approved_amount || null;
    const approvedInstallments = x.approved_installments || null;
    return {
      ...x,
      createdAt: x.created_at,
      source: x.source || 'form',
      seenByAdmin: !!x.seen_by_admin,
      approvedAmount,
      approvedInstallments,
      installmentAmount: clientInstallment(x.amount, x.installments),
      totalToPay: round2(clientInstallment(x.amount, x.installments) * x.installments),
      approvedInstallmentAmount: approvedAmount
        ? clientInstallment(approvedAmount, approvedInstallments || x.installments) : null,
      approvedTotalToPay: approvedAmount
        ? round2(clientInstallment(approvedAmount, approvedInstallments || x.installments) * (approvedInstallments || x.installments)) : null,
      hasProof: !!(x.proof_data),
      hasIdDocument: !!x.id_document_data,
      hasSelfie: !!x.selfie_data,
      approvalEmailSentAt: x.approval_email_sent_at || null,
      rejectionReason: x.rejection_reason || null,
      transfer: t ? {
        id: t.id, status: transferStatusLabel(t), rawStatus: t.status, provider: t.provider, providerStatus: t.provider_status,
        errorMessage: t.error_message, amount: t.amount, createdAt: t.created_at,
        receiptUrl: t.receipt_url || null, hasReceiptPhoto: !!t.receipt_photo_data,
      } : null,
    };
  });
  // Contadores derivados das MESMAS linhas devolvidas na lista: selo,
  // sub-abas e itens visíveis nunca divergem.
  const appCounts = applicationCountsFromRows(rows);
  const pendingRefunds = (await db.prepare("SELECT COUNT(*) AS n FROM refund_requests WHERE status = 'pending'").get()).n;
  sendJSON(res, 200, { ok: true, applications: apps,
    unseenPending: appCounts.unseenPending, unseenChatOrders: appCounts.unseenChatOrders,
    pendingRefunds, counts: appCounts.counts, updatedAt: nowISO() });
});

route('GET', '/api/application/:id', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const app = await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(params.id);
  if (!app) return sendError(res, 404, 'Pedido não encontrado.');
  const transfers = (await db.prepare(`SELECT lt.*, l.client_name AS clientName, l.client_cpf AS clientCpf
    FROM loan_transfers lt JOIN loans l ON l.id = lt.loan_id WHERE lt.application_id = ? ORDER BY lt.id DESC`).all(app.id)).map(transferPublic);
  sendJSON(res, 200, {
    ok: true,
    application: {
      ...app,
      approvedAmount: app.approved_amount || null,
      approvedInstallments: app.approved_installments || null,
      rejectionReason: app.rejection_reason || null,
      installmentAmount: clientInstallment(app.amount, app.installments),
      totalToPay: round2(clientInstallment(app.amount, app.installments) * app.installments),
      hasProof: !!(app.proof_data),
      hasIdDocument: !!app.id_document_data,
      hasSelfie: !!app.selfie_data,
    },
    transfers,
  });
});

route('GET', '/api/application/:id/proof', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const app = await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(params.id);
  if (!app || !(app.proof_data)) return sendError(res, 404, 'Comprovante não encontrado.');
  sendProof(res, app);
});

route('GET', '/api/application/:id/id-document', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const app = await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(params.id);
  if (!app || !app.id_document_data) return sendError(res, 404, 'Documento de identificação não encontrado.');
  sendIdDocument(res, app);
});

route('GET', '/api/application/:id/selfie', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const app = await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(params.id);
  if (!app || !app.selfie_data) return sendError(res, 404, 'Selfie com o documento não encontrada.');
  sendSelfie(res, app);
});

// Comprovante de endereço do cliente na ficha (perfil ou último pedido).
route('GET', '/api/admin/proof/:cpf', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const cpf = digits(params.cpf);
  const account = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(cpf);
  const profile = account ? await profileRow(account.id) : null;
  if (profile && (profile.proof_data)) return sendProof(res, profile);
  const lastApp = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? AND (proof_data IS NOT NULL) ORDER BY id DESC LIMIT 1').get(cpf);
  if (lastApp && lastApp.proof_data) return sendProof(res, lastApp);
  return sendError(res, 404, 'Comprovante não encontrado.');
});

// Documento de identificação do cliente na ficha (perfil ou último pedido).
route('GET', '/api/admin/id-document/:cpf', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const cpf = digits(params.cpf);
  const account = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(cpf);
  const profile = account ? await profileRow(account.id) : null;
  if (profile && profile.id_document_data) return sendIdDocument(res, profile);
  const lastApp = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? AND id_document_data IS NOT NULL ORDER BY id DESC LIMIT 1').get(cpf);
  if (lastApp && lastApp.id_document_data) return sendIdDocument(res, lastApp);
  return sendError(res, 404, 'Documento de identificação não encontrado.');
});

// Selfie com o documento do cliente na ficha (perfil ou último pedido).
route('GET', '/api/admin/selfie/:cpf', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const cpf = digits(params.cpf);
  const account = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(cpf);
  const profile = account ? await profileRow(account.id) : null;
  if (profile && profile.selfie_data) return sendSelfie(res, profile);
  const lastApp = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? AND selfie_data IS NOT NULL ORDER BY id DESC LIMIT 1').get(cpf);
  if (lastApp && lastApp.selfie_data) return sendSelfie(res, lastApp);
  return sendError(res, 404, 'Selfie com o documento não encontrada.');
});

// Cria o empréstimo a partir de um pedido aprovado, com o valor aprovado
// pelo administrador e a quantidade de parcelas escolhida. Usado tanto
// pela aprovação direta (valor igual ao solicitado) quanto pela
// resposta de aceite do cliente (que só cria o empréstimo quando o cliente
// aceita o valor aprovado; recusar a contraproposta cancela o pedido).
async function createLoanFromApproval(app, chosenAmount, chosenInstallments, req) {
  // Cadastra o cliente no registro do operador, se ainda não existir.
  let client = await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(app.cpf);
  if (!client) {
    const info = await db.prepare('INSERT INTO clients (name, cpf, email, phone, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(app.full_name, app.cpf, app.email, app.phone, nowISO());
    client = { id: Number(info.lastInsertRowid) };
  }
  const installments = chosenInstallments || app.installments;
  const installment = clientInstallment(chosenAmount, installments);
  const total = round2(installment * installments);
  const loanInfo = await db.prepare(`INSERT INTO loans
    (client_id, client_account_id, client_name, client_cpf, amount, installments, installment_amount,
     total_to_pay, model, start_date, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'client', ?, 'active', ?)`)
    .run(client.id, app.client_account_id, app.full_name, app.cpf, chosenAmount, installments,
      installment, total, todayStr(), nowISO());
  const loanId = Number(loanInfo.lastInsertRowid);
  await db.prepare('UPDATE loan_applications SET status = ?, loan_id = ?, approved_amount = ?, approved_installments = ? WHERE id = ?').run('approved', loanId, chosenAmount, installments, app.id);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
  // Diego (27/12/2026): o Pix só é enviado depois da assinatura com
  // leitura facial E da auditoria do administrador (botão na ficha do
  // empréstimo). Na aprovação, nada é enviado ainda.
  const disb = { ok: false, pending: true, awaitingFacialAudit: true };
  // Sincroniza o cliente no Asaas. É aguardado (await): sem await, na
  // Vercel serverless a migração podia ser interrompida quando a resposta
  // era enviada. Erros não travam a aprovação.
  try {
    await syncAsaasCustomer({
      name: app.full_name, cpf: app.cpf, email: app.email, phone: app.phone,
      address_cep: app.address_cep, address_street: app.address_street,
      address_number: app.address_number, address_neighborhood: app.address_neighborhood,
      address_city: app.address_city, address_state: app.address_state,
      pix_key: app.pix_key,
    });
  } catch {}
  // Contrato automático + e-mail com o link de assinatura digital.
  // Falha aqui não desfaz a aprovação (ensureContractForLoan captura).
  const contract = await ensureContractForLoan(app, loan, req);
  return { loanId, loan, disbursement: disb, contract: contractPublic(contract) };
}

// Auditoria do administrador: confere a selfie da assinatura e libera
// o envio do Pix do empréstimo (só depois da leitura facial).
route('POST', '/api/admin/loan/:id/audit-release', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(params.id);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  const contract = await db.prepare('SELECT * FROM loan_contracts WHERE loan_id = ?').get(loan.id);
  if (!contract || contract.status !== 'signed' || !contract.signed_face_data) {
    return sendError(res, 400, 'O cliente ainda não assinou o contrato com leitura facial. O Pix só é liberado depois dessa etapa.');
  }
  const done = await db.prepare("SELECT id FROM loan_transfers WHERE loan_id = ? AND status = 'done' LIMIT 1").get(loan.id);
  if (done) return sendError(res, 400, 'Este empréstimo já foi enviado ao cliente.');
  await db.prepare("UPDATE loan_contracts SET audit_status = 'approved', audited_at = ? WHERE id = ?").run(nowISO(), contract.id);
  const cash = await db.prepare("SELECT id FROM cash_entries WHERE loan_id = ? AND type = 'out' LIMIT 1").get(loan.id);
  if (!cash) {
    await db.prepare("INSERT INTO cash_entries (type, amount, method, description, date, loan_id, created_at) VALUES ('out', ?, 'Transferência', ?, ?, ?, ?)")
      .run(loan.amount, `Empréstimo liberado — ${loan.client_name}`, todayStr(), loan.id, nowISO());
  }
  const app = contract.application_id
    ? await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(contract.application_id)
    : await db.prepare('SELECT * FROM loan_applications WHERE loan_id = ? ORDER BY id DESC LIMIT 1').get(loan.id);
  const disb = await attemptDisbursement(loan, app || { id: null, pix_key: null });
  sendJSON(res, 200, { ok: true, disbursement: disb });
});
route('GET', '/api/admin/contract-face/:loanId', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const contract = await db.prepare('SELECT signed_face_data FROM loan_contracts WHERE loan_id = ?').get(params.loanId);
  if (!contract || !contract.signed_face_data) return sendError(res, 404, 'Selfie de assinatura não encontrada.');
  const m = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(contract.signed_face_data);
  if (!m) return sendError(res, 404, 'Selfie de assinatura inválida.');
  res.writeHead(200, { 'Content-Type': m[1], 'Cache-Control': 'private, no-store' });
  res.end(Buffer.from(m[2], 'base64'));
});

// Administrador corrige e-mail/telefone do cliente (cadastro errado
// impedia login e recebimento do contrato).
route('POST', '/api/admin/client-contact', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const cpf = digits(b.cpf);
  const email = String(b.email || '').trim().toLowerCase();
  const phone = digits(b.phone);
  if (!cpf) return sendError(res, 400, 'Cliente não informado.');
  if (email && !validEmail(email)) return sendError(res, 400, 'E-mail inválido.');
  if (phone && phone.length < 10) return sendError(res, 400, 'Telefone incompleto: informe DDD + número.');
  if (email) {
    const dup = await db.prepare('SELECT id FROM client_accounts WHERE email = ? AND cpf != ?').get(email, cpf);
    if (dup) return sendError(res, 400, 'Este e-mail já está cadastrado para outro cliente.');
    await db.prepare('UPDATE client_accounts SET email = ? WHERE cpf = ?').run(email, cpf);
    await db.prepare('UPDATE clients SET email = ? WHERE cpf = ?').run(email, cpf);
    await db.prepare('UPDATE loan_applications SET email = ? WHERE cpf = ?').run(email, cpf);
  }
  if (phone) {
    await db.prepare('UPDATE client_accounts SET phone = ? WHERE cpf = ?').run(phone, cpf);
    await db.prepare('UPDATE clients SET phone = ? WHERE cpf = ?').run(phone, cpf);
    await db.prepare('UPDATE loan_applications SET phone = ? WHERE cpf = ?').run(phone, cpf);
  }
  sendJSON(res, 200, { ok: true, email: email || null, phone: phone || null });
});

route('POST', '/api/review-application', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (!b.id) return sendError(res, 400, 'Informe o pedido.');
  const app = await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(b.id);
  if (!app) return sendError(res, 404, 'Pedido não encontrado.');
  if (app.status !== 'pending') return sendError(res, 400, 'Este pedido já foi analisado.');
  if (!b.approve) {
    // Motivo da recusa obrigatório: motivo pré-definido e/ou texto livre
    // detalhando. O motivo é gravado no pedido, vai na auditoria e é
    // enviado ao cliente por e-mail e no chat de Atendimento.
    const reasonBase = String(b.rejectionReason || b.rejection_reason || b.reason || '').trim();
    const reasonDetail = String(b.rejectionDetail || b.rejection_detail || '').trim();
    let rejectionReason = reasonBase;
    if (reasonDetail && reasonBase && reasonBase !== 'Outro motivo') rejectionReason = `${reasonBase} — ${reasonDetail}`;
    else if (reasonDetail) rejectionReason = reasonDetail;
    rejectionReason = rejectionReason.slice(0, 500).trim();
    if (!rejectionReason) {
      return sendError(res, 400, 'Informe o motivo da recusa: escolha um motivo da lista ou escreva o motivo para o cliente ser avisado por e-mail e no chat.');
    }
    await db.prepare("UPDATE loan_applications SET status = 'rejected', rejection_reason = ? WHERE id = ?").run(rejectionReason, app.id);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('application_rejected', a.admin.id, null, app.amount,
        `Pedido #${app.id} de ${app.full_name} recusado (valor pedido: R$ ${app.amount.toFixed(2)} em ${app.installments}x). Motivo da recusa: ${rejectionReason}`, nowISO());
    // Mensagem automática no chat de Atendimento do cliente (cria a
    // conversa se ainda não existir). Falha aqui não desfaz a recusa.
    try {
      const accountId = await clientAccountIdFor(app);
      if (accountId) {
        await appendChatMessage(accountId, 'bot',
          `Olá, ${app.full_name}! Seu pedido de empréstimo #${app.id} de ${fmtBRL(app.amount)} foi analisado e, infelizmente, não foi possível aprovar desta vez. Motivo da recusa: ${rejectionReason}. Você pode corrigir o que for necessário e fazer um novo pedido em outro momento pelo site — ele passará por uma nova análise de crédito. Se tiver alguma dúvida, fale com a gente aqui no Atendimento.`);
      }
    } catch {}
    await Promise.all([
      notificationEmail(app.email, 'Atualização sobre seu pedido — Agora Empréstimos', [
        `Olá, ${app.full_name}!`,
        `Agradecemos seu pedido de empréstimo de ${fmtBRL(app.amount)}. Depois da análise de crédito, infelizmente não foi possível aprovar o pedido desta vez.`,
        `Motivo da recusa: ${rejectionReason}.`,
        'Você pode corrigir o que for necessário e fazer um novo pedido em outro momento pelo site. O novo pedido passará por uma nova análise de crédito, sem garantia de aprovação.',
        'Se tiver alguma dúvida, fale com a gente no Atendimento dentro do site.',
      ]),
      notifyClientPushFor(app, 'Atualização sobre seu pedido', `Não foi possível aprovar seu pedido desta vez. Motivo: ${rejectionReason}. Veja os detalhes no site e no Atendimento.`),
    ]);
    return sendJSON(res, 200, { ok: true, status: 'rejected', rejectionReason });
  }
  const approvedAmount = b.approvedAmount !== undefined && b.approvedAmount !== null && b.approvedAmount !== ''
    ? Number(b.approvedAmount) : app.amount;
  if (!approvedAmount || approvedAmount < 10 || approvedAmount > 500) {
    return sendError(res, 400, 'O valor aprovado vai de R$ 10,00 a R$ 500,00.');
  }
  // Parcelas na aprovação: de 1 a 30. Se o administrador não informar,
  // usa a quantidade pedida, limitada à faixa 1–30.
  const approvedInstallments = b.approvedInstallments !== undefined && b.approvedInstallments !== null && b.approvedInstallments !== ''
    ? Number(b.approvedInstallments) : defaultApprovalInstallments(app.installments);
  if (!validInstallments(approvedInstallments)) {
    return sendError(res, 400, 'A quantidade de parcelas na aprovação deve ser de 1 a 30.');
  }
  // Valor aprovado DIFERENTE do solicitado (maior ou menor): o empréstimo
  // NÃO é criado agora. O pedido fica aguardando o cliente aceitar o valor
  // aprovado ou recusar a contraproposta — só o aceite cria o empréstimo,
  // com o valor aprovado; a recusa cancela o pedido. Valor igual ao
  // solicitado segue o fluxo direto de sempre.
  if (approvedAmount !== app.amount) {
    await db.prepare('UPDATE loan_applications SET status = ?, approved_amount = ?, proposed_amount = ?, approved_installments = ? WHERE id = ?')
      .run('awaiting_acceptance', approvedAmount, approvedAmount, approvedInstallments, app.id);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('approval_awaiting_acceptance', a.admin.id, null, approvedAmount,
        `Pedido #${app.id} de ${app.full_name} aprovado por R$ ${approvedAmount.toFixed(2)} em ${approvedInstallments}x (pedido R$ ${app.amount.toFixed(2)} em ${app.installments}x): aguardando o cliente aceitar o valor aprovado ou recusar a contraproposta.`, nowISO());
    await Promise.all([
      notificationEmail(app.email, 'Seu pedido foi aprovado com um valor diferente — confirme no site', [
        `Olá, ${app.full_name}!`,
        `Seu pedido de ${fmtBRL(app.amount)} foi analisado e o valor liberado, sob análise de crédito, é de ${fmtBRL(approvedAmount)} em ${approvedInstallments} parcela(s).`,
        'Para o empréstimo ser criado, entre no site e confirme se aceita esse valor. Se não aceitar, o pedido é cancelado e nenhum valor é enviado.',
      ]),
      notifyClientPushFor(app, 'Pedido aprovado com valor diferente', `Aprovado ${fmtBRL(approvedAmount)} em ${approvedInstallments}x. Entre no site para confirmar se aceita.`),
    ]);
    return sendJSON(res, 200, { ok: true, status: 'awaiting_acceptance', approvedAmount, approvedInstallments, requestedAmount: app.amount, requestedInstallments: app.installments });
  }
  const result = await createLoanFromApproval(app, approvedAmount, approvedInstallments, req);
  await Promise.all([
    sendApprovalEmail(app, approvedAmount, approvedInstallments),
    notifyClientPushFor(app, 'Pedido aprovado', `Seu empréstimo de ${fmtBRL(approvedAmount)} em ${approvedInstallments}x foi aprovado. Acompanhe pelo site.`),
  ]);
  sendJSON(res, 200, { ok: true, status: 'approved', loanId: result.loanId, approvedAmount, approvedInstallments, disbursement: result.disbursement });
});

route('GET', '/api/loans', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const loans = await Promise.all((await db.prepare('SELECT * FROM loans ORDER BY id DESC').all()).map(loanSummary));
  sendJSON(res, 200, { ok: true, loans });
});

route('GET', '/api/loan/:id', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(params.id);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  const payments = await db.prepare('SELECT * FROM payments WHERE loan_id = ? ORDER BY paid_at DESC').all(loan.id);
  const transfers = (await db.prepare(`SELECT lt.*, l.client_name AS clientName, l.client_cpf AS clientCpf
    FROM loan_transfers lt JOIN loans l ON l.id = lt.loan_id WHERE lt.loan_id = ? ORDER BY lt.id DESC`).all(loan.id)).map(transferPublic);
  const contractRow = await db.prepare('SELECT * FROM loan_contracts WHERE loan_id = ?').get(loan.id);
  sendJSON(res, 200, { ok: true, loan: await loanSummary(loan), payments, transfers, contract: contractPublic(contractRow) });
});

route('POST', '/api/create-loan', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  // Modelo do operador: diária + 9,40% por parcela.
  const daily = Number(b.dailyAmount);
  const count = parseInt(b.installments, 10);
  if (!b.clientId && !b.clientCpf) return sendError(res, 400, 'Escolha um cliente.');
  if (!daily || daily <= 0 || !count || count < 1) return sendError(res, 400, 'Informe a diária e o número de diárias.');
  const client = b.clientId
    ? await db.prepare('SELECT * FROM clients WHERE id = ?').get(b.clientId)
    : await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(digits(b.clientCpf));
  if (!client) return sendError(res, 404, 'Cliente não encontrado.');
  const installment = round2(daily * (1 + INTEREST_RATE));
  const total = round2(installment * count);
  const info = await db.prepare(`INSERT INTO loans
    (client_id, client_account_id, client_name, client_cpf, amount, installments, installment_amount,
     total_to_pay, model, daily_amount, start_date, status, created_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'operator', ?, ?, 'active', ?)`)
    .run(client.id, client.name, client.cpf, round2(daily * count), count, installment, total,
      daily, b.startDate || todayStr(), nowISO());
  sendJSON(res, 200, { ok: true, loanId: Number(info.lastInsertRowid) });
});

route('POST', '/api/create-client', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const cpf = digits(b.cpf);
  if (!b.name || !validCPF(cpf)) return sendError(res, 400, 'Informe nome e CPF válido.');
  const dup = await db.prepare('SELECT id FROM clients WHERE cpf = ?').get(cpf);
  if (dup) return sendError(res, 400, 'Já existe um cliente com este CPF.');
  const info = await db.prepare('INSERT INTO clients (name, cpf, email, phone, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(b.name.trim(), cpf, b.email || null, b.phone || null, b.notes || null, nowISO());
  sendJSON(res, 200, { ok: true, clientId: Number(info.lastInsertRowid) });
});

// Sinalizações do cliente para a aba Clientes do administrador: pedido
// pendente/aguardando aceite, empréstimo ativo (parcelas pagas, restantes
// e vencidas), inadimplência e contrato (pendente/assinado).
async function clientSignals(cpf) {
  const pending = await db.prepare("SELECT id, amount, installments, created_at FROM loan_applications WHERE cpf = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").get(cpf);
  const awaiting = await db.prepare("SELECT id, amount, approved_amount, proposed_amount, installments, approved_installments, created_at FROM loan_applications WHERE cpf = ? AND status = 'awaiting_acceptance' ORDER BY id DESC LIMIT 1").get(cpf);
  const activeRows = await db.prepare("SELECT * FROM loans WHERE client_cpf = ? AND status = 'active' ORDER BY id DESC").all(cpf);
  const activeSummaries = await Promise.all(activeRows.map(loanSummary));
  const openLoans = activeSummaries.filter((l) => l.remaining > 0.005);
  const first = openLoans[0] || null;
  const overdueInstallments = openLoans.reduce((s, l) => s + l.installmentsDetail.filter((x) => x.status === 'overdue').length, 0);
  const contract = await latestContractForCpf(cpf);
  // Detalhes para os botões de WhatsApp da aba Clientes: primeira
  // parcela vencida, parcela que vence hoje e empréstimo quitado
  // (quando não há empréstimo aberto) montam a mensagem pronta.
  const firstDetail = first ? first.installmentsDetail : [];
  const firstOverdue = firstDetail.find((x) => x.status === 'overdue') || null;
  const dueTodayInst = firstDetail.find((x) => x.dueDate === todayStr() && x.remaining > 0.005) || null;
  const settledRow = first ? null
    : await db.prepare("SELECT id FROM loans WHERE client_cpf = ? AND status = 'paid' ORDER BY id DESC LIMIT 1").get(cpf);
  return {
    pendingApplication: pending ? { id: pending.id, amount: pending.amount, installments: pending.installments, createdAt: pending.created_at } : null,
    awaitingAcceptance: awaiting ? {
      id: awaiting.id, amount: awaiting.amount,
      approvedAmount: awaiting.proposed_amount || awaiting.approved_amount || null,
      installments: awaiting.approved_installments || awaiting.installments,
      createdAt: awaiting.created_at,
    } : null,
    activeLoan: first ? {
      id: first.id, amount: first.amount, installments: first.installments,
      paidInstallments: first.installmentsDetail.filter((x) => x.remaining <= 0.005).length,
      remainingInstallments: first.installmentsDetail.filter((x) => x.remaining > 0.005).length,
      overdueInstallments: first.installmentsDetail.filter((x) => x.status === 'overdue').length,
      paid: first.paid, remaining: first.remaining, totalToPay: first.total_to_pay,
    } : null,
    delinquent: overdueInstallments > 0,
    overdueInstallments,
    overdueDetail: firstOverdue ? { installment: firstOverdue.installment, amount: firstOverdue.remaining, dueDate: firstOverdue.dueDate, count: firstDetail.filter((x) => x.status === 'overdue').length } : null,
    dueTodayDetail: dueTodayInst ? { installment: dueTodayInst.installment, amount: dueTodayInst.remaining, dueDate: dueTodayInst.dueDate } : null,
    settledLoan: settledRow ? { id: settledRow.id } : null,
    contract: contractPublic(contract),
    _activeSummaries: activeSummaries,
  };
}

route('GET', '/api/clients', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const rows = await db.prepare('SELECT * FROM clients ORDER BY name').all();
  const known = new Set(rows.map((c) => c.cpf));
  // Quem só tem conta/pedido (ainda sem registro em clients, ex.: pedido
  // pendente de cliente novo) também aparece, para a sinalização de
  // pedidos funcionar na aba Clientes. Sem id de clients: limite/excluir
  // pela ficha (que usa o CPF).
  const [accounts, manuals, apps, profiles, pendingRows, awaitingRows, pendingContractRows, activeLoanRows] = await Promise.all([
    db.prepare('SELECT id, cpf, name, email, phone FROM client_accounts ORDER BY name').all(),
    db.prepare('SELECT cpf, name, email, phone FROM clients ORDER BY name').all(),
    db.prepare('SELECT id, cpf, full_name, email, phone, client_account_id, proposed_amount, approved_amount FROM loan_applications ORDER BY id DESC').all(),
    db.prepare("SELECT client_account_id, CASE WHEN proof_data IS NOT NULL AND proof_data <> '' THEN 1 ELSE 0 END AS proof_data, CASE WHEN id_document_data IS NOT NULL AND id_document_data <> '' THEN 1 ELSE 0 END AS id_document_data, CASE WHEN selfie_data IS NOT NULL AND selfie_data <> '' THEN 1 ELSE 0 END AS selfie_data, pix_key FROM client_profiles").all(),
    db.prepare("SELECT DISTINCT cpf FROM loan_applications WHERE status = 'pending'").all(),
    db.prepare("SELECT DISTINCT cpf FROM loan_applications WHERE status = 'awaiting_acceptance'").all(),
    db.prepare("SELECT DISTINCT client_cpf FROM loan_contracts WHERE status = 'pending'").all(),
    db.prepare("SELECT * FROM loans WHERE status = 'active' ORDER BY id DESC").all(),
  ]);
  for (const acc of accounts) {
    if (known.has(acc.cpf)) continue;
    known.add(acc.cpf);
    rows.push({ id: null, name: acc.name, cpf: acc.cpf, email: acc.email, phone: acc.phone, notes: null, limit_amount: null, approved_status: 'pending', created_at: acc.created_at, registered: false });
  }
  const appCpfs = await db.prepare('SELECT cpf, full_name, email, phone, created_at FROM loan_applications ORDER BY id DESC').all();
  for (const app of appCpfs) {
    if (known.has(app.cpf)) continue;
    known.add(app.cpf);
    rows.push({ id: null, name: app.full_name, cpf: app.cpf, email: app.email, phone: app.phone, notes: null, limit_amount: null, approved_status: 'pending', created_at: app.created_at, registered: false });
  }
  const clients = await Promise.all(rows.map(async (c) => {
    const signals = await clientSignals(c.cpf);
    const loans = signals._activeSummaries;
    delete signals._activeSummaries;
    const remaining = round2(loans.reduce((s, l) => s + l.remaining, 0));
    const sync = await db.prepare('SELECT * FROM asaas_customer_syncs WHERE cpf = ?').get(c.cpf);
    const pixParcelado = await pixParceladoState(c.cpf);
    return {
      ...c,
      pixParcelado,
      registered: c.id !== null && c.id !== undefined,
      activeLoans: loans.filter((l) => l.remaining > 0.005).length,
      remaining,
      asaasSync: sync ? { status: sync.status, asaasCustomerId: sync.asaas_customer_id, errorMessage: sync.error_message } : null,
      signals,
      // Atalhos no nível do cliente (mesmos dados de signals).
      pendingApplication: signals.pendingApplication,
      awaitingAcceptance: signals.awaitingAcceptance,
      activeLoan: signals.activeLoan,
      delinquent: signals.delinquent,
      overdueDetail: signals.overdueDetail,
      dueTodayDetail: signals.dueTodayDetail,
      settledLoan: signals.settledLoan,
      contract: signals.contract,
    };
  }));
  // Destaque: quem tem pedido pendente primeiro, depois aguardando
  // aceite, parcela vencida, empréstimo ativo e contrato pendente.
  const rank = (c) => c.pendingApplication ? 0
    : c.awaitingAcceptance ? 1
    : c.delinquent ? 2
    : c.activeLoan ? 3
    : c.contract && c.contract.status === 'pending' ? 4 : 5;
  clients.sort((x, y) => rank(x) - rank(y) || String(x.name).localeCompare(String(y.name), 'pt-BR'));
  sendJSON(res, 200, { ok: true, clients });
});

// Contrato de um empréstimo para o administrador (texto, status e dados
// da assinatura) e reenvio do e-mail com o link de assinatura.
route('GET', '/api/admin/contract/:loanId', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const contract = await db.prepare('SELECT * FROM loan_contracts WHERE loan_id = ?').get(params.loanId);
  if (!contract) return sendError(res, 404, 'Contrato não encontrado para este empréstimo.');
  sendJSON(res, 200, { ok: true, contract: contractPublic(contract, { withText: true }) });
});
// PDF do contrato para o administrador (aba Clientes/ficha/modal).
route('GET', '/api/admin/contract/:loanId/pdf', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const contract = await db.prepare('SELECT * FROM loan_contracts WHERE loan_id = ?').get(params.loanId);
  if (!contract) return sendError(res, 404, 'Contrato não encontrado para este empréstimo.');
  sendContractPdf(res, contract);
});
route('POST', '/api/admin/contract/:loanId/resend-email', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const contract = await db.prepare('SELECT * FROM loan_contracts WHERE loan_id = ?').get(params.loanId);
  if (!contract) return sendError(res, 404, 'Contrato não encontrado para este empréstimo.');
  if (contract.status === 'signed') return sendError(res, 400, 'Este contrato já foi assinado; não é preciso reenviar.');
  const app = contract.application_id
    ? await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(contract.application_id)
    : await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(contract.client_cpf);
  const account = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(contract.client_cpf);
  const b = await readBody(req).catch(() => ({}));
  const overrideEmail = String((b && b.email) || '').trim().toLowerCase();
  const target = {
    full_name: (app && app.full_name) || (account && account.name) || '',
    email: (overrideEmail && validEmail(overrideEmail) ? overrideEmail : null) || (account && account.email) || (app && app.email) || null,
  };
  const r = await sendContractEmail(contract, target, req);
  if (!r || !r.ok) {
    return sendError(res, 400, r && r.skipped
      ? 'E-mail não enviado: configure as notificações por e-mail (Gmail, Mailjet, Yahoo ou Brevo) na aba Minha conta ou confira o e-mail do cliente.'
      : 'Não foi possível enviar o e-mail do contrato agora. Tente de novo em instantes.');
  }
  sendJSON(res, 200, { ok: true, contract: contractPublic(contract), message: `E-mail do contrato reenviado para ${target.email}.` });
});

// Assinatura digital pelo link público com token (sem login): valida CPF,
// nome e aceite; grava nome/CPF/data/hora/IP/navegador. Assinar de novo é
// recusado. Avisos ao cliente e ao administrador sem quebrar a assinatura.
route('POST', '/api/contract/:token/sign', async (req, res, params) => {
  const contract = await db.prepare('SELECT * FROM loan_contracts WHERE token = ?').get(params.token);
  if (!contract) return sendError(res, 404, 'Contrato não encontrado. Confira o link recebido por e-mail.');
  if (contract.status === 'signed') {
    return sendError(res, 400, `Este contrato já foi assinado em ${fmtDateTimeBR(contract.signed_at)}. Não é preciso assinar de novo.`);
  }
  const b = await readBody(req);
  const name = String(b.name || '').trim();
  const cpf = digits(b.cpf);
  if (name.length < 3) return sendError(res, 400, 'Informe seu nome completo para assinar.');
  if (!cpf || cpf !== digits(contract.client_cpf)) {
    return sendError(res, 400, 'O CPF informado não confere com o CPF do contrato. Confira os números e tente de novo.');
  }
  if (b.accepted !== true && b.accepted !== 'true' && b.accepted !== 'on') {
    return sendError(res, 400, 'Marque a caixa “Li e concordo com os termos do contrato” para assinar.');
  }
  // Assinatura com leitura facial (Diego, 27/12/2026): selfie ao vivo
  // da câmera no ato da assinatura, guardada junto do contrato.
  const faceData = String(b.faceImage || '');
  if (!/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(faceData) || faceData.length > 2500000) {
    return sendError(res, 400, 'Faça a leitura facial (selfie ao vivo) para assinar o contrato.');
  }
  const ip = String((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '');
  const signedAt = nowISO();
  const upd = await db.prepare(`UPDATE loan_contracts
    SET status = 'signed', signed_name = ?, signed_cpf = ?, signed_at = ?, signed_ip = ?, signed_user_agent = ?, signed_face_data = ?, signed_face_at = ?
    WHERE id = ? AND status = 'pending'`)
    .run(name, cpf, signedAt, ip || null, String(req.headers['user-agent'] || '').slice(0, 500) || null, faceData, signedAt, contract.id);
  if (!upd.changes) return sendError(res, 400, 'Este contrato já foi assinado. Não é preciso assinar de novo.');
  const signed = await db.prepare('SELECT * FROM loan_contracts WHERE id = ?').get(contract.id);
  const app = contract.application_id
    ? await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(contract.application_id)
    : null;
  const account = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(contract.client_cpf);
  const clientEmail = (account && account.email) || (app && app.email) || null;
  const clientName = name;
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, NULL, ?, ?)')
    .run('contract_signed', null, contract.loan_id,
      `Contrato do empréstimo #${contract.loan_id} assinado digitalmente por ${clientName} (CPF ${fmtCPF(cpf)}) em ${fmtDateTimeBR(signedAt)}. Hash SHA-256: ${contract.contract_hash}.`, nowISO());
  try {
    await Promise.all([
      clientEmail ? notificationEmail(clientEmail, 'Contrato assinado — Agora Empréstimos', [
        `Olá, ${clientName}!`,
        `Seu contrato de empréstimo nº ${contract.loan_id} foi assinado digitalmente em ${fmtDateTimeBR(signedAt)}. O contrato assinado vai anexado a este e-mail em PDF, com os dados da assinatura eletrônica.`,
        `Código de verificação do documento (hash SHA-256): ${contract.contract_hash}`,
        'Guarde este e-mail e o PDF anexado como comprovante da assinatura. Acompanhe suas parcelas pelo site.',
      ], contractPdfAttachment(signed)) : Promise.resolve(),
      notifyAdminByEmail(`Contrato assinado — ${clientName}`, [
        'Olá!',
        `${clientName} assinou digitalmente o contrato do empréstimo #${contract.loan_id} em ${fmtDateTimeBR(signedAt)}. O contrato assinado vai anexado em PDF.`,
        `Código de verificação do documento (hash SHA-256): ${contract.contract_hash}`,
      ], contractPdfAttachment(signed)),
      notifyAdminPush('Contrato assinado', `${clientName} assinou o contrato do empréstimo #${contract.loan_id}.`),
    ]);
  } catch {}
  sendJSON(res, 200, { ok: true, contract: contractPublic(signed), message: 'Contrato assinado com sucesso.' });
});

route('POST', '/api/update-client', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const c = await db.prepare('SELECT * FROM clients WHERE id = ?').get(b.id);
  if (!c) return sendError(res, 404, 'Cliente não encontrado.');
  await db.prepare('UPDATE clients SET name = ?, email = ?, phone = ?, notes = ? WHERE id = ?')
    .run(b.name || c.name, b.email !== undefined ? b.email : c.email, b.phone !== undefined ? b.phone : c.phone, b.notes !== undefined ? b.notes : c.notes, c.id);
  sendJSON(res, 200, { ok: true });
});

route('DELETE', '/api/client/:id', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const c = await db.prepare('SELECT * FROM clients WHERE id = ?').get(params.id);
  if (!c) return sendError(res, 404, 'Cliente não encontrado.');
  // Exclusão completa, igual à da ficha do cliente: cancela os
  // empréstimos ativos (com as cobranças Pix e boleto do Asaas) e apaga perfil,
  // conta de acesso, pedidos, empréstimos e conversas. Apagar só a linha
  // da tabela deixava a conta de acesso ativa e os empréstimos órfãos.
  const result = await deleteClientFully(c.cpf, a.admin.id);
  if (!result) return sendError(res, 404, 'Cliente não encontrado.');
  sendJSON(res, 200, { ok: true, ...result });
});

route('POST', '/api/set-client-limit', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  let c = b.clientId ? await db.prepare('SELECT * FROM clients WHERE id = ?').get(b.clientId) : null;
  if (!c && b.cpf) {
    const cpf = digits(b.cpf);
    c = await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(cpf);
    if (!c) {
      const acc = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(cpf);
      const lastApp = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(cpf);
      const name = (acc && acc.name) || (lastApp && lastApp.full_name) || '';
      if (!name) return sendError(res, 404, 'Cliente não encontrado.');
      const info = await db.prepare('INSERT INTO clients (name, cpf, email, phone, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(name, cpf, (acc && acc.email) || (lastApp && lastApp.email) || null,
          (acc && acc.phone) || (lastApp && lastApp.phone) || null, nowISO());
      c = { id: Number(info.lastInsertRowid) };
    }
  }
  if (!c) return sendError(res, 404, 'Cliente não encontrado.');
  const limit = b.limit === null || b.limit === undefined ? null : Number(b.limit);
  if (limit !== null && (limit < 10 || limit > 500)) return sendError(res, 400, 'O limite vai de R$ 10,00 a R$ 500,00.');
  const approved = b.approved === false ? 'not_approved' : (limit !== null ? 'approved' : 'pending');
  await db.prepare('UPDATE clients SET limit_amount = ?, approved_status = ? WHERE id = ?').run(limit, approved, c.id);
  sendJSON(res, 200, { ok: true });
});

// Limite pré-aprovado do Pix Parcelado (separado do limite de empréstimo):
// salvar exige a senha do administrador. 0 ou vazio desativa a função
// para o cliente (a aba some da área dele).
route('POST', '/api/admin/pix-parcelado-limit', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (hashPassword(b.adminPassword || '', a.admin.salt) !== a.admin.password_hash) {
    return sendError(res, 401, 'Senha do administrador não confere.');
  }
  const cpf = digits(b.cpf || '');
  let c = b.clientId ? await db.prepare('SELECT * FROM clients WHERE id = ?').get(b.clientId) : null;
  if (!c && cpf) {
    c = await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(cpf);
    if (!c) {
      const acc = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(cpf);
      const lastApp = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(cpf);
      const name = (acc && acc.name) || (lastApp && lastApp.full_name) || '';
      if (!name) return sendError(res, 404, 'Cliente não encontrado.');
      const info = await db.prepare('INSERT INTO clients (name, cpf, email, phone, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(name, cpf, (acc && acc.email) || (lastApp && lastApp.email) || null,
          (acc && acc.phone) || (lastApp && lastApp.phone) || null, nowISO());
      c = await db.prepare('SELECT * FROM clients WHERE id = ?').get(Number(info.lastInsertRowid));
    }
  }
  if (!c) return sendError(res, 404, 'Cliente não encontrado.');
  const limit = b.limit === null || b.limit === undefined || b.limit === '' ? 0 : round2(Number(b.limit));
  if (!Number.isFinite(limit) || limit < 0 || limit > 500 || (limit > 0 && limit < 10)) {
    return sendError(res, 400, 'O limite do Pix Parcelado vai de R$ 10,00 a R$ 500,00 (0 desativa).');
  }
  await db.prepare('UPDATE clients SET pix_parcelado_limit = ? WHERE id = ?').run(limit || null, c.id);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
    .run('pix_parcelado_limit', a.admin.id, limit,
      `Limite Pix Parcelado de ${c.name} (CPF ${fmtCPF(c.cpf)}) definido em ${fmtBRL(limit)}${limit ? '' : ' (função desativada)'}.`, nowISO());
  sendJSON(res, 200, { ok: true, pixParcelado: await pixParceladoState(c.cpf) });
});

// Estado do Pix Parcelado do cliente logado (limite, disponível,
// histórico, bloqueios). Sem limite, enabled=false e a aba não aparece.
route('GET', '/api/client/pix-parcelado', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const state = await pixParceladoState(c.cpf);
  const profile = await profileRow(c.id);
  sendJSON(res, 200, {
    ok: true, ...state,
    overdueBlocked: await clientHasOverdueInstallment(c.cpf),
    missingDocs: profileMissingItems(profile),
  });
});

// Decodifica o código Pix colado/lido para a prévia (recebedor e valor).
route('POST', '/api/client/pix-parcelado/decode', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const state = await pixParceladoState(c.cpf);
  if (!state.enabled) return sendError(res, 403, 'Pix Parcelado não está disponível para a sua conta.');
  const b = await readBody(req);
  const decoded = decodePixParceladoPayload(b.payload);
  if (!decoded.ok) return sendError(res, 400, decoded.error);
  sendJSON(res, 200, {
    ok: true,
    receiverName: decoded.receiverName, receiverCity: decoded.receiverCity,
    amount: decoded.amount, description: decoded.description,
    available: state.available,
  });
});

// Solicitação do cliente: valida tudo e RESERVA o limite + o código Pix,
// mas NÃO paga nada. O pedido fica "aguardando aprovação" até o
// administrador aprovar (só então o Asaas paga o QR Code) ou recusar
// com motivo (libera a reserva e o código).
route('POST', '/api/client/pix-parcelado/pay', async (req, res) => {
  const c = await clientFromSession(req, res); if (!c) return;
  const b = await readBody(req);
  if (hashPassword(b.password || '', c.salt) !== c.password_hash) {
    return sendError(res, 401, 'Senha não confere. Confira sua senha para confirmar o Pix Parcelado.');
  }
  const state = await pixParceladoState(c.cpf);
  if (!state.enabled) return sendError(res, 403, 'Pix Parcelado não está disponível para a sua conta.');
  const profile = await profileRow(c.id);
  const missing = profileMissingItems(profile);
  if (missing.length) {
    return sendError(res, 400, `Complete seus dados antes de usar o Pix Parcelado: falta ${missing.join(', ')}. Vá em Meus dados.`);
  }
  if (await clientHasOverdueInstallment(c.cpf)) {
    return sendError(res, 400, 'Você tem parcela vencida em aberto. Regularize em Minhas parcelas para voltar a usar o Pix Parcelado.');
  }
  const decoded = decodePixParceladoPayload(b.payload);
  if (!decoded.ok) return sendError(res, 400, decoded.error);
  const installments = Number(b.installments);
  if (!validInstallments(installments)) return sendError(res, 400, 'Escolha de 1 a 30 parcelas.');
  let amount = decoded.amount;
  if (amount === null || amount === undefined) {
    amount = round2(Number(b.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      return sendError(res, 400, 'Este QR Code não traz o valor da compra. Informe o valor para continuar.');
    }
  } else {
    amount = round2(amount);
    if (b.amount !== undefined && b.amount !== null && b.amount !== '' && Math.abs(round2(Number(b.amount)) - amount) > 0.005) {
      return sendError(res, 400, `O valor deste QR Code é ${fmtBRL(amount)}. Confira a compra e tente de novo.`);
    }
  }
  if (amount < 10) return sendError(res, 400, 'O Pix Parcelado é para compras a partir de R$ 10,00.');
  if (amount > state.available + 0.005) {
    return sendError(res, 400, `Valor acima do seu limite disponível (${fmtBRL(state.available)}). Pague parcelas para liberar limite ou escolha uma compra menor.`);
  }
  const installment = clientInstallment(amount, installments);
  const total = round2(installment * installments);
  let useId;
  try {
    const info = await db.prepare(`INSERT INTO pix_parcelado_uses
      (client_account_id, client_cpf, payload_hash, payload, txid, receiver_name, receiver_city,
       pix_key, pix_url, amount, installments, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_approval', ?, ?)`)
      .run(c.id, c.cpf, decoded.payloadHash, decoded.payload, decoded.txid || null,
        decoded.receiverName, decoded.receiverCity, decoded.key || null, decoded.url || null,
        amount, installments, nowISO(), nowISO());
    useId = Number(info.lastInsertRowid);
  } catch {
    return sendError(res, 400, 'Este código Pix já foi solicitado ou pago pelo Pix Parcelado e não pode ser usado de novo. Gere um novo código na loja.');
  }
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, NULL, NULL, ?, ?, ?)')
    .run('pix_parcelado_requested', amount,
      `Pix Parcelado solicitado por ${c.name}: ${fmtBRL(amount)} para ${decoded.receiverName} em ${installments}x de ${fmtBRL(installment)} (total ${fmtBRL(total)}). Aguardando aprovação do administrador; limite reservado.`, nowISO());
  try {
    await appendChatMessage(c.id, 'bot',
      `Pedido de Pix Parcelado recebido: ${fmtBRL(amount)} para ${decoded.receiverName}, em ${installments}x de ${fmtBRL(installment)} (total ${fmtBRL(total)}). Ele está aguardando a aprovação da nossa equipe — o pagamento à loja só acontece depois da aprovação. Você acompanha o andamento na página Pix Parcelado.`);
  } catch {}
  await Promise.all([
    notificationEmail(c.email, 'Pedido de Pix Parcelado recebido — Agora Empréstimos', [
      `Olá, ${c.name}!`,
      `Recebemos seu pedido de Pix Parcelado: compra de ${fmtBRL(amount)} em ${decoded.receiverName}, em ${installments} parcela(s) de ${fmtBRL(installment)} (total ${fmtBRL(total)}).`,
      'O pedido está aguardando aprovação. Assim que for analisado, avisamos por aqui, no chat e no aplicativo. O pagamento à loja só é feito após a aprovação.',
    ]),
    notifyClientPush(c.id, 'Pix Parcelado aguardando aprovação', `Pedido de ${fmtBRL(amount)} em ${decoded.receiverName} recebido e em análise.`),
    notifyAdminPush('Pix Parcelado aguardando aprovação', `${c.name} solicitou ${fmtBRL(amount)} em ${decoded.receiverName} (${installments}x de ${fmtBRL(installment)}). Aprove ou recuse em Pedidos.`),
    notifyAdminByEmail(`Pix Parcelado aguardando aprovação — ${c.name}`, [
      'Olá!',
      `${c.name} solicitou uma compra pelo Pix Parcelado: ${fmtBRL(amount)} para ${decoded.receiverName}, em ${installments}x de ${fmtBRL(installment)} (total ${fmtBRL(total)}).`,
      'O limite dela ficou reservado. Aprove ou recuse na aba Pedidos do painel — o pagamento pelo Asaas só acontece na aprovação.',
    ]),
  ]);
  sendJSON(res, 200, {
    ok: true, status: 'awaiting_approval', useId, amount, installments,
    installmentAmount: installment, totalToPay: total,
    receiverName: decoded.receiverName,
    pixParcelado: await pixParceladoState(c.cpf),
    message: `Pedido enviado! Compra de ${fmtBRL(amount)} em ${decoded.receiverName}, em ${installments}x de ${fmtBRL(installment)}, aguardando aprovação. Avisamos assim que for analisado.`,
  });
});

// Fila do administrador: solicitações de Pix Parcelado aguardando
// aprovação (com recebedor, valor e parcelas) + recentes decididas.
route('GET', '/api/admin/pix-parcelado-requests', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const rows = await db.prepare(`SELECT u.*, ca.name AS client_name, ca.email AS client_email, ca.phone AS client_phone
    FROM pix_parcelado_uses u LEFT JOIN client_accounts ca ON ca.id = u.client_account_id
    WHERE u.status IN ('awaiting_approval', 'pending_authorization')
    ORDER BY u.id ASC`).all();
  const requests = [];
  for (const u of rows) {
    const installment = clientInstallment(u.amount, u.installments);
    const st = await pixParceladoState(u.client_cpf);
    requests.push({
      id: u.id, clientName: u.client_name || '', clientCpf: u.client_cpf,
      clientEmail: u.client_email || '', clientPhone: u.client_phone || '',
      receiverName: u.receiver_name, receiverCity: u.receiver_city,
      amount: round2(u.amount), installments: u.installments,
      installmentAmount: installment, totalToPay: round2(installment * u.installments),
      status: u.status, errorMessage: u.error_message || null,
      limit: st.limit, available: st.available, createdAt: u.created_at,
    });
  }
  sendJSON(res, 200, { ok: true, requests });
});

// Decisão do administrador sobre uma solicitação de Pix Parcelado.
// Recusa exige motivo, libera a reserva e avisa a cliente. Aprovação
// revalida tudo (atraso, documentos, limite, saldo conhecido) e só
// então paga o QR Code pelo Asaas; recusa do Asaas não cria parcelas
// e o pedido volta para a fila (o administrador pode tentar de novo
// ou recusar). Status PENDING do Asaas = aguardando autorização de
// evento crítico: uso registrado sem duplicar e administrador avisado.
route('POST', '/api/admin/pix-parcelado/:id/review', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const use = await db.prepare('SELECT * FROM pix_parcelado_uses WHERE id = ?').get(params.id);
  if (!use) return sendError(res, 404, 'Solicitação de Pix Parcelado não encontrada.');
  if (use.status !== 'awaiting_approval') {
    return sendError(res, 400, 'Esta solicitação já foi decidida e não está mais aguardando aprovação.');
  }
  const c = await db.prepare('SELECT * FROM client_accounts WHERE id = ?').get(use.client_account_id);
  if (!c) return sendError(res, 404, 'Cliente da solicitação não encontrada.');
  const amount = round2(use.amount);
  const installments = use.installments;
  const installment = clientInstallment(amount, installments);
  const total = round2(installment * installments);
  if (!b.approve) {
    const reason = String(b.rejectionReason || '').trim();
    if (!reason) return sendError(res, 400, 'Informe o motivo da recusa para avisar a cliente.');
    await db.prepare("UPDATE pix_parcelado_uses SET status = 'rejected', rejection_reason = ?, updated_at = ? WHERE id = ?")
      .run(reason.slice(0, 500), nowISO(), use.id);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
      .run('pix_parcelado_rejected', a.admin.id, amount,
        `Pix Parcelado de ${c.name} (${fmtBRL(amount)} para ${use.receiver_name}) recusado pelo administrador. Motivo: ${reason}. Reserva de limite liberada.`, nowISO());
    try {
      await appendChatMessage(c.id, 'bot',
        `Seu pedido de Pix Parcelado de ${fmtBRL(amount)} para ${use.receiver_name} não foi aprovado desta vez. Motivo: ${reason}. O valor reservado voltou para o seu limite disponível.`);
    } catch {}
    await Promise.all([
      notificationEmail(c.email, 'Pedido de Pix Parcelado não aprovado — Agora Empréstimos', [
        `Olá, ${c.name}!`,
        `Seu pedido de Pix Parcelado de ${fmtBRL(amount)} em ${use.receiver_name} (${installments}x de ${fmtBRL(installment)}) não foi aprovado desta vez.`,
        `Motivo: ${reason}`,
        'O valor reservado voltou para o seu limite disponível. Você pode fazer um novo pedido quando quiser.',
      ]),
      notifyClientPush(c.id, 'Pix Parcelado não aprovado', `Pedido de ${fmtBRL(amount)} em ${use.receiver_name} recusado. Motivo no site.`),
    ]);
    return sendJSON(res, 200, { ok: true, status: 'rejected' });
  }
  // Aprovação: revalida as condições no momento do pagamento.
  const state = await pixParceladoState(c.cpf);
  if (!state.enabled) return sendError(res, 400, 'A cliente não tem mais limite de Pix Parcelado ativo. Recuse a solicitação ou defina um limite.');
  if (amount > state.available + amount + 0.005) {
    return sendError(res, 400, 'Valor acima do limite da cliente. Recuse a solicitação ou aumente o limite.');
  }
  const profile = await profileRow(c.id);
  const missing = profileMissingItems(profile);
  if (missing.length) {
    return sendError(res, 400, `Documentos incompletos da cliente: falta ${missing.join(', ')}. Não aprove até completar.`);
  }
  if (await clientHasOverdueInstallment(c.cpf)) {
    return sendError(res, 400, 'A cliente tem parcela vencida em aberto. Não aprove até regularizar.');
  }
  const decoded = decodePixParceladoPayload(use.payload);
  if (!decoded.ok) return sendError(res, 400, `Código Pix da solicitação inválido: ${decoded.error}`);
  const settings = await getAsaasSettings();
  if (!settings || !settings.api_key) {
    return sendError(res, 400, 'Asaas não configurado. Conecte a chave na aba Asaas antes de aprovar.');
  }
  try {
    const bal = await asaasRequest(settings, 'GET', '/finance/balance');
    const balance = bal && bal.balance !== undefined ? Number(bal.balance) : null;
    if (balance !== null && Number.isFinite(balance) && balance + 0.005 < amount) {
      await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
        .run('pix_parcelado_no_balance', a.admin.id, amount,
          `Pix Parcelado de ${c.name} (${fmtBRL(amount)}) aprovado mas não pago: saldo conhecido no Asaas (${fmtBRL(balance)}) insuficiente. Pedido segue aguardando.`, nowISO());
      return sendError(res, 400, `Saldo insuficiente no Asaas (${fmtBRL(balance)}) para pagar ${fmtBRL(amount)}. Deposite e aprove de novo — o pedido continua na fila.`);
    }
  } catch { /* saldo desconhecido: segue e o Asaas decide */ }
  await db.prepare("UPDATE pix_parcelado_uses SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'awaiting_approval'")
    .run(nowISO(), use.id);
  let asaasResult;
  try {
    asaasResult = await asaasRequest(settings, 'POST', '/pix/qrCodes/pay', {
      qrCode: { payload: decoded.payload },
      value: amount,
      description: `Pix Parcelado Agora Empréstimos — ${c.name}`.slice(0, 100),
    }, 45000);
  } catch (e) {
    await db.prepare("UPDATE pix_parcelado_uses SET status = 'awaiting_approval', error_message = ?, updated_at = ? WHERE id = ?")
      .run(String(e.message || 'Erro no Asaas').slice(0, 500), nowISO(), use.id);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
      .run('pix_parcelado_failed', a.admin.id, amount,
        `Pix Parcelado de ${c.name} (${fmtBRL(amount)} para ${use.receiver_name}) aprovado, mas o Asaas recusou o pagamento: ${e.message}. Nenhuma parcela foi criada; pedido voltou para a fila.`, nowISO());
    return sendError(res, 400, `O Asaas recusou o pagamento: ${e.message}. Nenhuma parcela foi criada e o pedido continua aguardando — confira se o código ainda está válido, tente aprovar de novo ou recuse com motivo.`);
  }
  const providerStatus = String((asaasResult && asaasResult.status) || 'PENDING').toUpperCase();
  const done = ['DONE', 'CONFIRMED', 'COMPLETED', 'PAID', 'RECEIVED'].includes(providerStatus);
  const useStatus = done ? 'paid' : 'pending_authorization';
  let clientRow = await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(c.cpf);
  if (!clientRow) {
    const info = await db.prepare('INSERT INTO clients (name, cpf, email, phone, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(c.name, c.cpf, c.email, c.phone, nowISO());
    clientRow = { id: Number(info.lastInsertRowid) };
  }
  const loanInfo = await db.prepare(`INSERT INTO loans
    (client_id, client_account_id, client_name, client_cpf, amount, installments, installment_amount,
     total_to_pay, model, start_date, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pix_parcelado', ?, 'active', ?)`)
    .run(clientRow.id, c.id, c.name, c.cpf, amount, installments, installment, total, todayStr(), nowISO());
  const loanId = Number(loanInfo.lastInsertRowid);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
  await db.prepare('UPDATE pix_parcelado_uses SET status = ?, loan_id = ?, asaas_payment_id = ?, provider_status = ?, error_message = NULL, updated_at = ? WHERE id = ?')
    .run(useStatus, loanId, (asaasResult && asaasResult.id) || null, providerStatus, nowISO(), use.id);
  await db.prepare("INSERT INTO cash_entries (type, amount, method, description, date, loan_id, created_at) VALUES ('out', ?, 'Pix QR Code', ?, ?, ?, ?)")
    .run(amount, `Pix Parcelado — compra de ${c.name} em ${use.receiver_name}`, todayStr(), loanId, nowISO());
  const ppFeeRaw = asaasResult && (asaasResult.transferFee !== undefined ? asaasResult.transferFee : asaasResult.fee);
  await db.prepare(`INSERT INTO loan_transfers
    (loan_id, application_id, amount, destination, method, provider, provider_transfer_id, provider_status, status, error_message, created_at, receipt_url, transfer_fee, completed_at)
    VALUES (?, NULL, ?, ?, 'pix_qrcode', 'asaas', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(loanId, amount, `Pix QR Code ${use.receiver_name}`, (asaasResult && asaasResult.id) || null,
      providerStatus, done ? 'done' : 'pending_authorization',
      done ? null : 'Aguardando autorização de evento crítico no aplicativo do Asaas.', nowISO(),
      (asaasResult && asaasResult.transactionReceiptUrl) || null,
      ppFeeRaw === undefined || ppFeeRaw === null || !Number.isFinite(Number(ppFeeRaw)) ? null : round2(Number(ppFeeRaw)),
      done ? nowISO() : null);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(done ? 'pix_parcelado_paid' : 'pix_parcelado_pending_authorization', a.admin.id, loanId, amount,
      `Pix Parcelado de ${c.name} aprovado pelo administrador: ${fmtBRL(amount)} para ${use.receiver_name} em ${installments}x de ${fmtBRL(installment)} (total ${fmtBRL(total)}). Asaas: ${providerStatus}.`, nowISO());
  const useRow = await db.prepare('SELECT * FROM pix_parcelado_uses WHERE id = ?').get(use.id);
  const appLike = {
    full_name: c.name, cpf: c.cpf, email: c.email, phone: c.phone,
    address_cep: profile.address_cep, address_street: profile.address_street,
    address_number: profile.address_number, address_complement: profile.address_complement,
    address_neighborhood: profile.address_neighborhood, address_city: profile.address_city,
    address_state: profile.address_state, pix_key: profile.pix_key,
  };
  const contract = await ensureContractForLoan(appLike, loan, req, useRow);
  const pendingNote = done ? '' : ' O pagamento está aguardando a autorização de segurança no Asaas e será concluído em seguida.';
  try {
    await appendChatMessage(c.id, 'bot',
      `Seu Pix Parcelado foi aprovado e a compra foi paga: ${fmtBRL(amount)} para ${use.receiver_name}, em ${installments}x de ${fmtBRL(installment)} (total ${fmtBRL(total)}).${pendingNote} As parcelas estão em Minhas parcelas e o contrato foi enviado para o seu e-mail para assinatura.`);
  } catch {}
  await Promise.all([
    notificationEmail(c.email, 'Pix Parcelado aprovado — compra paga — Agora Empréstimos', [
      `Olá, ${c.name}!`,
      `Seu pedido de Pix Parcelado foi aprovado e sua compra de ${fmtBRL(amount)} em ${use.receiver_name} foi paga, em ${installments} parcela(s) de ${fmtBRL(installment)} (total ${fmtBRL(total)}).${pendingNote}`,
      'Acompanhe e pague as parcelas por Pix ou boleto em Minhas parcelas, no site. O contrato desta compra foi enviado em outro e-mail para assinatura digital.',
    ]),
    notifyClientPush(c.id, 'Pix Parcelado aprovado', `Compra de ${fmtBRL(amount)} em ${use.receiver_name} paga e parcelada em ${installments}x.`),
    notifyAdminPush(done ? 'Pix Parcelado pago' : 'Pix Parcelado aguardando autorização',
      done
        ? `Compra de ${c.name} paga: ${fmtBRL(amount)} em ${use.receiver_name} (${installments}x de ${fmtBRL(installment)}).`
        : `Compra de ${c.name} (${fmtBRL(amount)} em ${use.receiver_name}) aguarda autorização de evento crítico. Autorize no aplicativo do Asaas.`),
  ]);
  sendJSON(res, 200, {
    ok: true, status: useStatus, loanId, amount, installments,
    installmentAmount: installment, totalToPay: total,
    receiverName: use.receiver_name,
    contract: contractPublic(contract),
    message: done
      ? `Aprovado e pago: ${fmtBRL(amount)} para ${use.receiver_name}, em ${installments}x de ${fmtBRL(installment)}.`
      : `Aprovado: ${fmtBRL(amount)} para ${use.receiver_name}, em ${installments}x de ${fmtBRL(installment)}. O Asaas aguarda autorização de evento crítico — autorize no aplicativo do Asaas.`,
  });
});

route('DELETE', '/api/loan/:id', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const loan = await deleteLoanFully(params.id);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  await auditLoan(a.admin.id, 'delete_loan', loan, `Empréstimo #${loan.id} de ${loan.client_name} excluído com todos os dados.`);
  sendJSON(res, 200, { ok: true });
});

route('POST', '/api/set-loan-status', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(b.loanId);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  const newStatus = b.status === 'cancelled' ? 'cancelled' : 'active';
  if (newStatus === 'cancelled' && loan.status !== 'cancelled') {
    // Cancelar passa pela lógica compartilhada: para também as cobranças
    // Pix pendentes no Asaas e marca as cobranças do app como canceladas.
    try {
      const result = await cancelLoanInternal(loan, { type: 'admin', adminId: a.admin.id });
      return sendJSON(res, 200, { ok: true, status: 'cancelled', ...result });
    } catch (e) { return sendError(res, 400, e.message); }
  }
  await db.prepare('UPDATE loans SET status = ? WHERE id = ?').run(newStatus, loan.id);
  sendJSON(res, 200, { ok: true });
});

// ------------------------------------------- cancelar / excluir empréstimos
async function auditLoan(adminId, action, loan, details) {
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(action, adminId, loan ? loan.id : null, loan ? loan.amount : null, details || null, nowISO());
}

// Apaga o empréstimo e TODOS os dados dele: parcelas (pagamentos), cobranças,
// envios, lançamentos de caixa ligados a ele e o pedido aprovado ligado a ele.
// A auditoria fica registrada em outra tabela e sobrevive à exclusão.
async function deleteLoanFully(loanId) {
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
  if (!loan) return null;
  await db.transaction(async (tx) => {
    await tx.prepare('DELETE FROM payments WHERE loan_id = ?').run(loanId);
    await tx.prepare('DELETE FROM installment_charges WHERE loan_id = ?').run(loanId);
    await tx.prepare('DELETE FROM loan_transfers WHERE loan_id = ?').run(loanId);
    // Caixa: só os lançamentos vinculados a este empréstimo (loan_id).
    // Não apagar por descrição/valor: dois empréstimos do mesmo cliente
    // com o mesmo valor teriam a mesma descrição e o outro seria apagado.
    await tx.prepare('DELETE FROM cash_entries WHERE loan_id = ?').run(loanId);
    await tx.prepare('DELETE FROM loan_contracts WHERE loan_id = ?').run(loanId);
    await tx.prepare('DELETE FROM loan_applications WHERE loan_id = ?').run(loanId);
    await tx.prepare('DELETE FROM loans WHERE id = ?').run(loanId);
  });
  return loan;
}

// Cancela um empréstimo e para as cobranças futuras dele. Usado pelo
// administrador e pelo cancelamento pedido pelo cliente no chat.
// Além de marcar o empréstimo como cancelado, cancela também as
// cobranças Pix e boleto pendentes no Asaas (DELETE /v3/payments/{id}) e marca
// as cobranças geradas pelo app como canceladas. Falhas no Asaas não
// impedem o cancelamento local, mas ficam registradas na auditoria e
// são devolvidas na resposta para o administrador ver.
async function cancelLoanInternal(loan, actor) {
  // actor: { type: 'admin' | 'client', adminId }
  if (loan.status === 'paid') throw new Error('Este empréstimo já está quitado e não pode ser cancelado.');
  if (loan.status === 'cancelled') throw new Error('Este empréstimo já está cancelado.');
  await db.prepare("UPDATE loans SET status = 'cancelled' WHERE id = ?").run(loan.id);
  const charges = await db.prepare('SELECT * FROM installment_charges WHERE loan_id = ? ORDER BY installment, method').all(loan.id);
  const settings = await getAsaasSettings();
  const asaasCancelled = [];
  const asaasFailures = [];
  let localCancelled = 0;
  for (const ch of charges) {
    if (ch.provider === 'asaas' && ch.provider_payment_id &&
        (ch.provider_status === 'PENDING' || ch.provider_status === 'OVERDUE')) {
      if (!settings || !settings.api_key) {
        asaasFailures.push({ chargeId: ch.id, installment: ch.installment, asaasPaymentId: ch.provider_payment_id, error: 'Asaas não conectado: a cobrança pendente não foi cancelada no Asaas.' });
        continue;
      }
      try {
        await asaasRequest(settings, 'DELETE', `/payments/${ch.provider_payment_id}`);
        await db.prepare("UPDATE installment_charges SET provider_status = 'DELETED' WHERE id = ?").run(ch.id);
        asaasCancelled.push({ chargeId: ch.id, installment: ch.installment, asaasPaymentId: ch.provider_payment_id });
      } catch (e) {
        asaasFailures.push({ chargeId: ch.id, installment: ch.installment, asaasPaymentId: ch.provider_payment_id, error: e.message });
      }
    } else if (ch.provider === 'local' && !ch.provider_status) {
      await db.prepare("UPDATE installment_charges SET provider_status = 'CANCELLED' WHERE id = ?").run(ch.id);
      localCancelled++;
    }
  }
  const detail = `Empréstimo #${loan.id} de ${loan.client_name} cancelado ${actor.type === 'client' ? 'a pedido do cliente (chat de atendimento)' : 'pelo administrador'}. As cobranças futuras param e o registro fica no histórico.` +
    (asaasCancelled.length ? ` ${asaasCancelled.length} cobrança(s) Pix/boleto cancelada(s) no Asaas.` : '') +
    (localCancelled ? ` ${localCancelled} cobrança(s) gerada(s) pelo app cancelada(s).` : '') +
    (asaasFailures.length ? ` ATENÇÃO: ${asaasFailures.length} cobrança(s) no Asaas não pôde(ram) ser cancelada(s): ${asaasFailures.map((f) => `parcela ${f.installment} (${f.error})`).join('; ')}` : '');
  await auditLoan(actor.adminId || null, 'cancel_loan', loan, detail);
  return { asaasCancelled, asaasFailures, localCancelled };
}

route('POST', '/api/cancel-loan', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(b.loanId);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  try {
    const result = await cancelLoanInternal(loan, { type: 'admin', adminId: a.admin.id });
    sendJSON(res, 200, { ok: true, status: 'cancelled', ...result });
  } catch (e) {
    return sendError(res, 400, e.message);
  }
});

route('POST', '/api/delete-loan', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (String(b.confirmation || '').trim() !== 'EXCLUIR') {
    return sendError(res, 400, 'Para excluir, digite EXCLUIR na confirmação.');
  }
  const loan = await deleteLoanFully(b.loanId);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  await auditLoan(a.admin.id, 'delete_loan', loan, `Empréstimo #${loan.id} de ${loan.client_name} (${fmtBRL(loan.amount)}) excluído com todos os dados: parcelas, cobranças, pagamentos, envios e lançamentos de caixa.`);
  sendJSON(res, 200, { ok: true, deletedLoanId: loan.id });
});

route('POST', '/api/delete-cancelled-loans', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (String(b.confirmation || '').trim() !== 'EXCLUIR') {
    return sendError(res, 400, 'Para excluir, digite EXCLUIR na confirmação.');
  }
  const cancelled = await db.prepare("SELECT * FROM loans WHERE status = 'cancelled'").all();
  let deleted = 0;
  for (const loan of cancelled) {
    const gone = await deleteLoanFully(loan.id);
    if (gone) {
      await auditLoan(a.admin.id, 'delete_loan', gone, `Empréstimo #${gone.id} de ${gone.client_name} excluído em lote (empréstimos cancelados).`);
      deleted++;
    }
  }
  sendJSON(res, 200, { ok: true, deleted });
});

// Exclui um pedido de empréstimo (ex.: recusado ou sem empréstimo criado).
// Pedido com empréstimo vinculado ainda existente NÃO é excluído aqui, para
// não deixar o empréstimo órfão: excluir o empréstimo já apaga o pedido
// ligado a ele (deleteLoanFully). A conta/perfil da cliente e o cadastro no
// Asaas não são tocados. Fica registro na auditoria.
route('DELETE', '/api/admin/application/:id', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req).catch(() => ({}));
  if (String((b && b.confirmation) || '').trim() !== 'EXCLUIR') {
    return sendError(res, 400, 'Para excluir, digite EXCLUIR na confirmação.');
  }
  const app = await db.prepare('SELECT * FROM loan_applications WHERE id = ?').get(params.id);
  if (!app) return sendError(res, 404, 'Pedido não encontrado.');
  if (app.loan_id) {
    const loan = await db.prepare('SELECT id FROM loans WHERE id = ?').get(app.loan_id);
    if (loan) return sendError(res, 400, 'Exclua primeiro o empréstimo vinculado a este pedido.');
  }
  await db.prepare('DELETE FROM loan_applications WHERE id = ?').run(app.id);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
    .run('delete_application', a.admin.id, app.amount,
      `Pedido #${app.id} de ${app.full_name} (${fmtBRL(app.amount)} em ${app.installments}x, status ${app.status}) excluído pelo administrador. A conta da cliente e o cadastro no Asaas foram mantidos.`,
      nowISO());
  sendJSON(res, 200, { ok: true, deletedApplicationId: app.id });
});

// Apaga o cliente e TODOS os dados dele no app: perfil, conta de acesso,
// pedidos, empréstimos (com parcelas, cobranças, pagamentos, envios e
// lançamentos de caixa), conversas de atendimento, pedidos de devolução e
// registro de sincronização. Empréstimos ativos são cancelados antes com
// cancelLoanInternal, o que cancela as cobranças Pix e boleto pendentes no Asaas.
// O cadastro no Asaas NÃO é apagado: é registro financeiro e fica lá.
async function deleteClientFully(cpf, adminId) {
  const d = digits(cpf);
  const acc = await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(d);
  const cli = await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(d);
  if (!acc && !cli) return null;
  const name = (acc && acc.name) || (cli && cli.name) || '';
  const accountId = acc ? acc.id : null;
  const clientId = cli ? cli.id : null;
  const loans = await db.prepare('SELECT * FROM loans WHERE client_cpf = ? OR client_account_id = ? OR client_id = ?').all(d, accountId, clientId);
  let cancelledLoans = 0;
  const cancelWarnings = [];
  for (const loan of loans) {
    if (loan.status !== 'active') continue;
    try {
      const res = await cancelLoanInternal(loan, { type: 'admin', adminId });
      cancelledLoans++;
      if (res.asaasFailures && res.asaasFailures.length) cancelWarnings.push(`empréstimo #${loan.id}: ${res.asaasFailures.length} cobrança(s) no Asaas não pôde(ram) ser cancelada(s)`);
    } catch (e) { cancelWarnings.push(`empréstimo #${loan.id}: não foi cancelado antes da exclusão (${e.message})`); }
  }
  const appCount = (await db.prepare('SELECT COUNT(*) AS n FROM loan_applications WHERE cpf = ? OR client_account_id = ?').get(d, accountId)).n;
  const refundCount = (await db.prepare('SELECT COUNT(*) AS n FROM refund_requests WHERE client_cpf = ? OR client_account_id = ?').get(d, accountId)).n;
  for (const loan of loans) await deleteLoanFully(loan.id);
  await db.transaction(async (tx) => {
    await tx.prepare('DELETE FROM loan_applications WHERE cpf = ? OR client_account_id = ?').run(d, accountId);
    await tx.prepare('DELETE FROM refund_requests WHERE client_cpf = ? OR client_account_id = ?').run(d, accountId);
    if (accountId) {
      await tx.prepare('DELETE FROM support_chats WHERE client_account_id = ?').run(accountId);
      await tx.prepare('DELETE FROM client_profiles WHERE client_account_id = ?').run(accountId);
      await tx.prepare("DELETE FROM auth_sessions WHERE role = 'client' AND account_id = ?").run(accountId);
      await tx.prepare("DELETE FROM push_subscriptions WHERE role = 'client' AND account_id = ?").run(accountId);
    }
    await tx.prepare('DELETE FROM pix_parcelado_uses WHERE client_cpf = ?').run(d);
    await tx.prepare('DELETE FROM loan_contracts WHERE client_cpf = ?').run(d);
    await tx.prepare('DELETE FROM clients WHERE cpf = ?').run(d);
    await tx.prepare('DELETE FROM client_accounts WHERE cpf = ?').run(d);
    await tx.prepare('DELETE FROM credit_checks WHERE cpf = ?').run(d);
    await tx.prepare('DELETE FROM asaas_customer_syncs WHERE cpf = ?').run(d);
  });
  const details = `Cliente ${name} (CPF ${fmtCPF(d)}) excluído com todos os dados do app: ${loans.length} empréstimo(s) (${cancelledLoans} ativo(s) cancelado(s) antes, com cancelamento das cobranças Pix e boleto pendentes no Asaas), ${appCount} pedido(s), ${refundCount} pedido(s) de devolução, conversa de atendimento, perfil e conta de acesso. O cadastro no Asaas NÃO foi apagado.` +
    (cancelWarnings.length ? ` Atenção: ${cancelWarnings.join('; ')}` : '');
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, NULL, ?, ?)')
    .run('delete_client', adminId, details, nowISO());
  return { name, cpf: d, loans: loans.length, cancelledLoans, applications: appCount, refundRequests: refundCount, hadAccount: !!acc, cancelWarnings };
}

route('POST', '/api/delete-client', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (String(b.confirmation || '').trim() !== 'EXCLUIR') {
    return sendError(res, 400, 'Para excluir, digite EXCLUIR na confirmação.');
  }
  const cpf = digits(b.cpf);
  if (!cpf) return sendError(res, 400, 'Informe o CPF do cliente.');
  if (cpf === digits(a.admin.cpf)) {
    return sendError(res, 400, 'Você não pode excluir a sua própria conta de administrador.');
  }
  const result = await deleteClientFully(cpf, a.admin.id);
  if (!result) return sendError(res, 404, 'Cliente não encontrado.');
  sendJSON(res, 200, { ok: true, ...result });
});

route('GET', '/api/admin-audit', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const rows = await db.prepare(`SELECT aa.*, ad.name AS adminName FROM admin_audit aa
    LEFT JOIN admin_accounts ad ON ad.id = aa.admin_id ORDER BY aa.id DESC LIMIT 100`).all();
  sendJSON(res, 200, { ok: true, audit: rows });
});

route('POST', '/api/record-payment', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(b.loanId);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  if (loan.status === 'cancelled') return sendError(res, 400, 'Este empréstimo está cancelado.');
  const installment = parseInt(b.installment, 10);
  const amount = Number(b.amount);
  if (!installment || installment < 1 || installment > loan.installments || !amount || amount <= 0) {
    return sendError(res, 400, 'Informe a parcela e um valor maior que zero.');
  }
  const summary = await loanSummary(loan);
  const inst = summary.installmentsDetail.find((x) => x.installment === installment);
  if (!inst || inst.remaining <= 0) return sendError(res, 400, 'Esta parcela já está quitada.');
  // Baixa manual aceita até o valor atualizado do dia (saldo + juros
  // de atraso). O que passar do saldo é registrado como juros de
  // atraso; pagamento parcial abate o saldo e o restante continua
  // acumulando juros sobre o saldo vencido.
  if (amount > inst.updatedAmount + 0.01) {
    return sendError(res, 400, inst.lateInterest > 0
      ? `O valor atualizado desta parcela hoje é ${fmtBRL(inst.updatedAmount)} (${fmtBRL(inst.remaining)} + ${fmtBRL(inst.lateInterest)} de juros de atraso).`
      : `O valor restante desta parcela é ${fmtBRL(inst.remaining)}.`);
  }
  const latePart = round2(Math.max(0, Math.min(inst.lateInterest, amount - inst.remaining)));
  const method = ['Pix', 'Dinheiro', 'Cartão', 'Transferência', 'Outro'].includes(b.method) ? b.method : 'Pix';
  const info = await db.prepare("INSERT INTO payments (loan_id, installment, amount, method, paid_at, created_at, late_interest_amount) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(loan.id, installment, round2(amount), method, nowISO(), nowISO(), latePart);
  await db.prepare("INSERT INTO cash_entries (type, amount, method, description, date, loan_id, created_at) VALUES ('in', ?, ?, ?, ?, ?, ?)")
    .run(round2(amount), method,
      `Pagamento parcela ${installment} — ${loan.client_name}${latePart > 0 ? ` (inclui ${fmtBRL(latePart)} de juros de atraso)` : ''}`,
      todayStr(), loan.id, nowISO());
  const after = await loanSummary(await db.prepare('SELECT * FROM loans WHERE id = ?').get(loan.id));
  if (after.remaining <= 0) await db.prepare("UPDATE loans SET status = 'paid' WHERE id = ?").run(loan.id);
  // Aviso ao cliente (o administrador registrou a baixa, então não
  // precisa de e-mail para si mesmo neste caminho).
  const clientEmail = await clientEmailForLoan(loan);
  await Promise.all([
    clientEmail ? notificationEmail(clientEmail, after.remaining <= 0 ? 'Empréstimo quitado — Agora Empréstimos' : 'Pagamento confirmado — Agora Empréstimos', [
      `Olá, ${loan.client_name}!`,
      `Confirmamos o pagamento de ${fmtBRL(amount)} referente à parcela ${installment} de ${loan.installments} do seu empréstimo.`,
      after.remaining <= 0
        ? 'Seu empréstimo está totalmente quitado. Obrigado! Você já pode solicitar um novo empréstimo pelo site, sempre sob análise de crédito.'
        : `Saldo restante do empréstimo: ${fmtBRL(after.remaining)}. Acompanhe as próximas parcelas pelo site.`,
    ]) : Promise.resolve(),
    notifyClientPushFor(loan, 'Pagamento confirmado', after.remaining <= 0
      ? `Parcela ${installment} de ${fmtBRL(amount)} confirmada. Empréstimo totalmente quitado!`
      : `Parcela ${installment} de ${fmtBRL(amount)} confirmada. Saldo restante: ${fmtBRL(after.remaining)}.`),
  ]);
  sendJSON(res, 200, {
    ok: true, paymentId: Number(info.lastInsertRowid), remaining: after.remaining,
    remainingUpdated: after.remainingUpdated, lateInterestAmount: latePart,
    settled: after.remaining <= 0,
  });
});

route('DELETE', '/api/payment/:id', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const pay = await db.prepare('SELECT * FROM payments WHERE id = ?').get(params.id);
  if (!pay) return sendError(res, 404, 'Pagamento não encontrado.');
  await db.prepare('DELETE FROM payments WHERE id = ?').run(params.id);
  // Reverte o lançamento de caixa gerado por este pagamento (a entrada
  // mais recente com o mesmo empréstimo, valor e forma): sem isso, o
  // caixa ficava com uma entrada que o empréstimo não registra mais.
  const entry = await db.prepare("SELECT * FROM cash_entries WHERE loan_id = ? AND type = 'in' AND amount = ? AND method = ? ORDER BY id DESC LIMIT 1").get(pay.loan_id, pay.amount, pay.method);
  if (entry) await db.prepare('DELETE FROM cash_entries WHERE id = ?').run(entry.id);
  // Se o empréstimo estava quitado e voltou a ter saldo, volta a ativo.
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(pay.loan_id);
  if (loan && loan.status === 'paid') {
    const after = await loanSummary(loan);
    if (after.remaining > 0) await db.prepare("UPDATE loans SET status = 'active' WHERE id = ?").run(loan.id);
  }
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/cashflow', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const period = req.url.includes('period=') ? new URL(req.url, 'http://x').searchParams.get('period') : 'all';
  let from = '0000-01-01';
  if (period === 'today') from = todayStr();
  else if (period === '7') from = addDays(todayStr(), -6);
  else if (period === '30') from = addDays(todayStr(), -29);
  const entries = await db.prepare('SELECT * FROM cash_entries WHERE date >= ? ORDER BY date DESC, id DESC').all(from);
  const byMethod = {};
  let inTotal = 0, outTotal = 0;
  for (const e of entries) {
    if (e.type === 'in') inTotal += e.amount; else outTotal += e.amount;
    byMethod[e.method] = byMethod[e.method] || { in: 0, out: 0 };
    byMethod[e.method][e.type === 'in' ? 'in' : 'out'] += e.amount;
  }
  const daily = {};
  for (const e of entries) {
    daily[e.date] = daily[e.date] || { in: 0, out: 0 };
    daily[e.date][e.type === 'in' ? 'in' : 'out'] += e.amount;
  }
  const balance = (await db.prepare("SELECT COALESCE(SUM(CASE WHEN type='in' THEN amount ELSE -amount END),0) AS t FROM cash_entries").get()).t;
  sendJSON(res, 200, {
    ok: true, period,
    inTotal: round2(inTotal), outTotal: round2(outTotal), result: round2(inTotal - outTotal),
    balance: round2(balance), byMethod, daily, entries,
  });
});

route('POST', '/api/cash-entry', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const amount = Number(b.amount);
  if (!['in', 'out'].includes(b.type) || !amount || amount <= 0) return sendError(res, 400, 'Informe o tipo (entrada/saída) e um valor maior que zero.');
  const info = await db.prepare('INSERT INTO cash_entries (type, amount, method, description, date, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(b.type, round2(amount), b.method || 'Dinheiro', b.description || '', b.date || todayStr(), nowISO());
  sendJSON(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
});

route('DELETE', '/api/cash-entry/:id', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const entry = await db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(params.id);
  if (!entry) return sendError(res, 404, 'Lançamento não encontrado.');
  // Lançamento ligado a um empréstimo (pagamento recebido ou valor
  // liberado) não pode ser excluído sozinho: o caixa ficaria diferente
  // do que o empréstimo registra como pago. Para remover, cancele ou
  // exclua o empréstimo — os lançamentos dele vão junto.
  if (entry.loan_id) {
    return sendError(res, 400, 'Este lançamento está ligado a um empréstimo e não pode ser excluído sozinho.');
  }
  await db.prepare('DELETE FROM cash_entries WHERE id = ?').run(params.id);
  sendJSON(res, 200, { ok: true });
});

// Chave Pix que recebe os pagamentos das parcelas quando o Asaas não
// está conectado (o código Pix local é gerado com ela). Salvar exige a
// senha do administrador, como a chave do Asaas.
async function getAppSettings() {
  return await db.prepare('SELECT * FROM app_settings WHERE id = 1').get();
}
route('GET', '/api/app-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const s = await getAppSettings();
  sendJSON(res, 200, { ok: true, settings: s ? { configured: !!s.receive_pix_key, receivePixKey: s.receive_pix_key || '', receivePixName: s.receive_pix_name || '', receivePixCity: s.receive_pix_city || '' } : { configured: false, receivePixKey: '', receivePixName: '', receivePixCity: '' } });
});
route('POST', '/api/app-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (hashPassword(b.adminPassword || '', a.admin.salt) !== a.admin.password_hash) {
    return sendError(res, 401, 'Senha do administrador não confere.');
  }
  const key = normalizePixKey(b.receivePixKey || '');
  if (!key || key.length > 77 || receivePixKeyType(key) === 'unknown') return sendError(res, 400, 'Informe uma chave Pix válida (CPF, CNPJ, e-mail, telefone ou chave aleatória).');
  const name = normalizePixText(b.receivePixName, 'AGORA EMPRESTIMOS', 25);
  const city = normalizePixText(b.receivePixCity, 'SURUBIM', 15);
  await db.prepare(`INSERT INTO app_settings (id, receive_pix_key, receive_pix_name, receive_pix_city, updated_at)
    VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET receive_pix_key = excluded.receive_pix_key,
    receive_pix_name = excluded.receive_pix_name, receive_pix_city = excluded.receive_pix_city,
    updated_at = excluded.updated_at`)
    .run(key, name, city, nowISO());
  sendJSON(res, 200, { ok: true, settings: { configured: true, receivePixKey: key, receivePixName: name, receivePixCity: city } });
});

// ---- WhatsApp gratuito (links wa.me, sem API paga)
// Os botões do painel abrem o WhatsApp do administrador com a mensagem
// pronta (ele aperta enviar) e o botão do cliente abre conversa com o
// número do negócio configurado aqui. Nada é enviado automaticamente.
// O número do negócio é público por natureza: vai no link wa.me que o
// cliente vê. Salvar exige a senha do administrador, como as demais
// configurações; deixar o campo vazio remove o botão do site.
// Normaliza um telefone brasileiro para o formato do wa.me (só
// dígitos, com DDI 55): aceita "(81) 99220-7503", "81992207503" e
// "+55 81 99220-7503". Devolve null se não for um número válido
// (DDD 11–99 + celular de 9 dígitos começando com 9, ou fixo de 8).
function normalizeWhatsappPhone(raw) {
  let d = digits(raw);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 || d.length === 11) d = '55' + d;
  if (d.length !== 12 && d.length !== 13) return null;
  if (!d.startsWith('55')) return null;
  const ddd = Number(d.slice(2, 4));
  if (ddd < 11 || ddd > 99) return null;
  const sub = d.slice(4);
  if (/^(\d)\1+$/.test(sub)) return null;
  if (sub.length === 9 && sub[0] !== '9') return null;
  if (sub.length === 8 && !/^[2-9]/.test(sub)) return null;
  return d;
}
const WHATSAPP_CLIENT_MESSAGE = 'Olá! Vim pelo site do Agora Empréstimos e preciso de ajuda.';
function whatsappPublicConfig(s) {
  const number = s && s.business_whatsapp ? normalizeWhatsappPhone(s.business_whatsapp) : null;
  return {
    configured: !!number,
    number: number || '',
    link: number ? `https://wa.me/${number}?text=${encodeURIComponent(WHATSAPP_CLIENT_MESSAGE)}` : '',
  };
}
// Configuração pública do site (sem login): hoje só o WhatsApp do
// negócio, para o botão "Falar no WhatsApp" do cliente. Sem número
// configurado, configured=false e o botão não aparece.
route('GET', '/api/public-config', async (req, res) => {
  const s = await getAppSettings().catch(() => null);
  sendJSON(res, 200, { ok: true, whatsapp: whatsappPublicConfig(s) });
});
route('GET', '/api/admin/whatsapp-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const s = await getAppSettings();
  sendJSON(res, 200, { ok: true, settings: whatsappPublicConfig(s) });
});
route('POST', '/api/admin/whatsapp-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (hashPassword(b.adminPassword || '', a.admin.salt) !== a.admin.password_hash) {
    return sendError(res, 401, 'Senha do administrador não confere.');
  }
  const raw = String(b.businessWhatsapp || '').trim();
  const number = raw ? normalizeWhatsappPhone(raw) : null;
  if (raw && !number) {
    return sendError(res, 400, 'Informe um WhatsApp válido com DDD (ex.: (81) 99220-7503) ou deixe o campo vazio para remover o botão do site.');
  }
  await db.prepare(`INSERT INTO app_settings (id, business_whatsapp, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET business_whatsapp = excluded.business_whatsapp,
    updated_at = excluded.updated_at`)
    .run(number, nowISO());
  sendJSON(res, 200, { ok: true, settings: whatsappPublicConfig({ business_whatsapp: number }) });
});

// ---- Notificações por e-mail (Gmail/Yahoo SMTP direto, Mailjet ou Brevo)
// Avisos automáticos para o administrador e para o cliente nos eventos
// principais (novo pedido, aprovação/contraproposta, recusa, devolução,
// pagamento confirmado) e os envios manuais da aba E-mails. Provedores
// à escolha do administrador em Minha conta:
//  - 'gmail': envio direto pela conta Gmail do negócio via SMTP
//    (smtp.gmail.com:465, SSL implícito), autenticando com o e-mail
//    remetente + senha de aplicativo do Google (exige verificação em
//    duas etapas; gera em myaccount.google.com/apppasswords). O
//    remetente precisa ser a conta Gmail da senha.
//  - 'yahoo': envio direto pela conta Yahoo do negócio via SMTP
//    (smtp.mail.yahoo.com:465, SSL implícito), com senha de
//    aplicativo gerada no Yahoo. Cliente SMTP mínimo só com módulos
//    nativos do Node (net/tls), sem dependência nova, compartilhado
//    entre Gmail e Yahoo.
//  - 'mailjet': API REST do Mailjet (plano grátis) com API Key +
//    Secret Key e remetente validado.
//  - 'brevo': API do Brevo (plano grátis) com a chave salva. Fica como
//    alternativa; em 25/12/2026 o Brevo desativou a plataforma de
//    envio da conta e passou a aceitar sem entregar, por isso o
//    padrão passou a ser o Yahoo direto.
// Sem o provedor escolhido configurado, nada é enviado e nada quebra.
// Falha no envio nunca trava o fluxo principal: a função captura o erro
// e devolve { ok:false, error } com o motivo em pt-BR (sem expor senha
// nem chave), para a tela/registro mostrarem a falha real. Não há
// lembrete de vencimento agendado (o site não tem rotina/cron); os
// avisos são só dos eventos, no momento em que acontecem.
const SITE_URL = 'https://agora-emprestimos-vercel-production.up.railway.app/';
const DEFAULT_BUSINESS_EMAIL = 'agoraemprestimos@yahoo.com';
function brevoBaseUrl() {
  // BREVO_BASE_URL existe só para testes locais com um servidor Brevo
  // simulado; em produção vale o endereço oficial da API.
  if (process.env.BREVO_BASE_URL) return process.env.BREVO_BASE_URL.replace(/\/$/, '');
  return 'https://api.brevo.com/v3';
}
function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// Provedor efetivo a partir das configurações salvas. Escolha explícita
// do administrador manda; sem escolha, Yahoo configurado é o padrão e
// o Brevo só entra se for o único configurado.
function emailProviderState(s) {
  const explicit = s && ['yahoo', 'brevo', 'mailjet', 'gmail'].includes(s.email_provider) ? s.email_provider : null;
  const mailjetConfigured = !!(s && s.mailjet_api_key && s.mailjet_secret_key);
  const provider = explicit || (s && s.gmail_app_password ? 'gmail' : (s && s.yahoo_app_password ? 'yahoo' : (mailjetConfigured ? 'mailjet' : (s && s.brevo_api_key ? 'brevo' : 'yahoo'))));
  const configured = provider === 'yahoo' ? !!(s && s.yahoo_app_password)
    : provider === 'gmail' ? !!(s && s.gmail_app_password)
    : provider === 'mailjet' ? mailjetConfigured
    : !!(s && s.brevo_api_key);
  return {
    provider,
    configured,
    label: provider === 'yahoo' ? 'Yahoo (SMTP direto)' : provider === 'gmail' ? 'Gmail (SMTP direto)' : provider === 'mailjet' ? 'Mailjet' : 'Brevo',
    brevoConfigured: !!(s && s.brevo_api_key),
    yahooConfigured: !!(s && s.yahoo_app_password),
    gmailConfigured: !!(s && s.gmail_app_password),
    mailjetConfigured,
  };
}
function emailNotConfiguredMessage(s, action) {
  const st = emailProviderState(s);
  if (!st.brevoConfigured && !st.yahooConfigured && !st.mailjetConfigured && !st.gmailConfigured) {
    return `Nenhum envio de e-mail configurado: salve a senha de aplicativo do Gmail, as chaves do Mailjet, a senha de aplicativo do Yahoo ou a chave do Brevo em Minha conta (Notificações por e-mail) ${action || 'antes de enviar'}. Nenhum e-mail foi enviado.`;
  }
  if (st.provider === 'gmail') {
    return `E-mail não configurado: o provedor escolhido é o Gmail (SMTP direto), mas falta salvar a senha de aplicativo do Google em Minha conta (Notificações por e-mail) ${action || 'antes de enviar'}. Nenhum e-mail foi enviado.`;
  }
  if (st.provider === 'yahoo') {
    return `E-mail não configurado: o provedor escolhido é o Yahoo (SMTP direto), mas falta salvar a senha de aplicativo do Yahoo em Minha conta (Notificações por e-mail) ${action || 'antes de enviar'}. Nenhum e-mail foi enviado.`;
  }
  if (st.provider === 'mailjet') {
    return `E-mail não configurado: o provedor escolhido é o Mailjet, mas faltam a API Key e a Secret Key do Mailjet em Minha conta (Notificações por e-mail) ${action || 'antes de enviar'}. Nenhum e-mail foi enviado.`;
  }
  return `E-mail não configurado: o provedor escolhido é o Brevo, mas falta salvar a chave do Brevo em Minha conta (Notificações por e-mail) ${action || 'antes de enviar'}. Nenhum e-mail foi enviado.`;
}

// ---- Cliente SMTP mínimo (Yahoo e Gmail) só com net/tls nativos
// YAHOO_SMTP_*/GMAIL_SMTP_* (HOST/PORT/SECURE) existem só para testes
// locais com um servidor SMTP simulado (SECURE: '1' SSL implícito,
// 'starttls' ou '0' sem TLS); em produção vale a porta 465 com SSL
// implícito: smtp.mail.yahoo.com (Yahoo) ou smtp.gmail.com (Gmail,
// autenticação com o e-mail remetente + senha de aplicativo do Google).
function smtpConfig(provider) {
  const prefix = provider === 'gmail' ? 'GMAIL_SMTP' : 'YAHOO_SMTP';
  const secure = String(process.env[`${prefix}_SECURE`] || '1').toLowerCase();
  return {
    host: process.env[`${prefix}_HOST`] || (provider === 'gmail' ? 'smtp.gmail.com' : 'smtp.mail.yahoo.com'),
    port: parseInt(process.env[`${prefix}_PORT`] || '465', 10),
    mode: secure === 'starttls' ? 'starttls' : (secure === '0' || secure === 'false' ? 'plain' : 'implicit'),
  };
}
function smtpProviderName(provider) {
  return provider === 'gmail' ? 'Gmail' : 'Yahoo';
}
function encodeHeaderWord(value) {
  const str = String(value || '');
  if (/^[\x20-\x7e]*$/.test(str)) return str;
  // Encoded-word UTF-8/Base64 em pedaços que respeitam o limite de
  // 75 caracteres por palavra (RFC 2047), sem partir caractere.
  const words = [];
  let chunk = '';
  for (const ch of str) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 42 && chunk) { words.push(chunk); chunk = ch; }
    else chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}
function base64Lines(buf) {
  return Buffer.from(buf).toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();
}
function mimePart(contentType, content, extraHeaders) {
  return [
    `Content-Type: ${contentType}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    ...(extraHeaders || []),
    '',
    base64Lines(Buffer.from(String(content || ''), 'utf8')),
  ].join('\r\n');
}
// Monta a mensagem MIME completa: multipart/alternative (texto + HTML)
// e, havendo anexo (PDF do contrato), multipart/mixed por fora.
function buildMimeMessage({ from, to, subject, text, html, attachments }) {
  const domain = String(from).split('@')[1] || 'agoraemprestimos.yahoo.com';
  const headers = [
    `From: ${encodeHeaderWord('Agora Empréstimos')} <${from}>`,
    `To: <${to}>`,
    `Reply-To: <${from}>`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(16).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
  ];
  let body;
  if (html) {
    const alt = 'alt_' + crypto.randomBytes(12).toString('hex');
    body = {
      contentType: `multipart/alternative; boundary="${alt}"`,
      text: [
        `--${alt}`,
        mimePart('text/plain', text),
        `--${alt}`,
        mimePart('text/html', html),
        `--${alt}--`,
      ].join('\r\n'),
    };
  } else {
    body = { contentType: 'text/plain; charset=UTF-8', text: null, single: mimePart('text/plain', text) };
  }
  const files = (Array.isArray(attachments) ? attachments : []).filter((a) => a && a.content);
  if (!files.length) {
    if (body.single) return [...headers, body.single].join('\r\n') + '\r\n';
    return [...headers, `Content-Type: ${body.contentType}`, '', body.text].join('\r\n') + '\r\n';
  }
  const mixed = 'mix_' + crypto.randomBytes(12).toString('hex');
  const parts = [];
  if (body.single) parts.push(body.single);
  else parts.push([`Content-Type: ${body.contentType}`, '', body.text].join('\r\n'));
  for (const file of files) {
    const name = String(file.name || 'anexo.pdf');
    const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    const type = /\.pdf$/i.test(name) ? 'application/pdf' : /\.png$/i.test(name) ? 'image/png' : /\.jpe?g$/i.test(name) ? 'image/jpeg' : /\.svg$/i.test(name) ? 'image/svg+xml' : 'application/octet-stream';
    parts.push([
      `Content-Type: ${type}; name="${asciiName}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      '',
      base64Lines(Buffer.from(String(file.content), 'base64')),
    ].join('\r\n'));
  }
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    ...parts.map((part) => `--${mixed}\r\n${part}`),
    `--${mixed}--`,
  ].join('\r\n') + '\r\n';
}
// Uma sessão SMTP autenticada reutilizável por provedor (envios em
// lote da aba E-mails reaproveitam a mesma conexão; Yahoo e Gmail
// limitam conexões seguidas). Envios são serializados por uma fila
// simples por provedor.
const smtpSessions = { yahoo: null, gmail: null };
const smtpQueues = { yahoo: Promise.resolve(), gmail: Promise.resolve() };
function closeSmtpSessions() {
  for (const provider of Object.keys(smtpSessions)) {
    if (smtpSessions[provider]) { try { smtpSessions[provider].close(); } catch {} smtpSessions[provider] = null; }
  }
}
function smtpFriendlyError(provider, stage, code, serverText, password) {
  const name = smtpProviderName(provider);
  let detail = String(serverText || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (password) detail = detail.split(password).join('***');
  if (stage === 'auth' || code === 535) {
    if (provider === 'gmail') {
      return `O Gmail recusou o login do e-mail (senha de aplicativo inválida ou revogada)${detail ? `: ${detail}` : ''}. Confira se a verificação em duas etapas está ativada na conta Google, gere uma nova senha de aplicativo em myaccount.google.com/apppasswords e salve em Minha conta. O e-mail remetente precisa ser a conta Gmail que gerou a senha.`;
    }
    return 'O Yahoo recusou o login do e-mail (senha de aplicativo inválida ou revogada). Gere uma nova senha de aplicativo no Yahoo (Segurança da conta → Gerar senha do aplicativo) e salve em Minha conta.';
  }
  const where = {
    connect: `conectar no servidor do ${name}`,
    greeting: `iniciar a conversa com o servidor do ${name}`,
    ehlo: `se apresentar ao servidor do ${name}`,
    starttls: `ativar a criptografia com o servidor do ${name}`,
    mail: `informar o remetente ao ${name}`,
    rcpt: `informar o destinatário ao ${name}`,
    data: `iniciar o envio da mensagem ao ${name}`,
    send: `entregar a mensagem ao ${name}`,
  }[stage] || `enviar pelo ${name}`;
  return `Não foi possível ${where}${code ? ` (resposta ${code} do servidor` : ''}${detail ? `: ${detail}` : ''}${code ? ')' : ''}.`;
}
function openSmtpSession(provider, user, password, cfgOverride) {
  const cfg = cfgOverride || smtpConfig(provider);
  const name = smtpProviderName(provider);
  return new Promise((resolve, reject) => {
    let socket = null;
    let buffer = '';
    let waiter = null;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { if (socket) socket.destroy(); } catch {}
      reject(err);
    };
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!waiter) continue;
        waiter.lines.push(line);
        // Resposta completa: "250 texto" (espaço); "250-texto" continua.
        if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
          const w = waiter; waiter = null;
          w.resolve({ code: parseInt(line.slice(0, 3), 10), text: w.lines.join(' ') });
        }
      }
    };
    const attach = (sock) => {
      socket = sock;
      sock.setEncoding('utf8');
      sock.setTimeout(15000);
      sock.on('data', onData);
      sock.on('timeout', () => {
        const err = new Error(`O servidor do ${name} demorou demais para responder (tempo esgotado). Tente de novo em instantes.`);
        if (waiter) { const w = waiter; waiter = null; w.reject(err); }
        try { sock.destroy(); } catch {}
        fail(err);
      });
      sock.on('error', (e) => {
        const err = new Error(`Falha de conexão com o servidor do ${name} (${(e && e.code) || 'erro de rede'}). Confira a internet do servidor e tente de novo.`);
        if (waiter) { const w = waiter; waiter = null; w.reject(err); }
        fail(err);
      });
    };
    const readResponse = () => new Promise((res, rej) => { waiter = { lines: [], resolve: res, reject: rej }; });
    const command = async (line, stage, expected) => {
      socket.write(line + '\r\n');
      const r = await readResponse();
      if (!expected.includes(r.code)) throw new Error(smtpFriendlyError(provider, stage, r.code, r.text, password));
      return r;
    };
    const session = {
      user,
      dead: false,
      idleTimer: null,
      isDead() { return session.dead || !socket || socket.destroyed; },
      async send({ from, to, subject, text, html, attachments }) {
        if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = null; }
        await command(`MAIL FROM:<${from}>`, 'mail', [250]);
        try {
          await command(`RCPT TO:<${to}>`, 'rcpt', [250, 251]);
          await command('DATA', 'data', [354]);
        } catch (e) {
          try { await command('RSET', 'mail', [250]); } catch { session.dead = true; }
          throw e;
        }
        const mime = buildMimeMessage({ from, to, subject, text, html, attachments });
        // Dot-stuffing: linha começando com ponto ganha um ponto extra.
        socket.write(mime.replace(/\r\n\./g, '\r\n..') + '.\r\n');
        const r = await readResponse();
        if (r.code !== 250) throw new Error(smtpFriendlyError(provider, 'send', r.code, r.text, password));
        // Fecha a conexão ociosa depois de 60s (lote reaproveita antes).
        session.idleTimer = setTimeout(() => session.close(), 60000);
        if (session.idleTimer.unref) session.idleTimer.unref();
        return { ok: true, provider };
      },
      close() {
        session.dead = true;
        try { socket.write('QUIT\r\n'); } catch {}
        try { socket.end(); } catch {}
      },
    };
    (async () => {
      try {
        if (cfg.mode === 'implicit') {
          attach(tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host }));
          await new Promise((res, rej) => {
            socket.once('secureConnect', res);
            socket.once('error', rej);
          }).catch((e) => { throw new Error(`Não foi possível conectar com segurança no servidor do ${name} (${(e && e.code) || 'erro de rede'}).`); });
        } else {
          attach(net.connect({ host: cfg.host, port: cfg.port }));
          await new Promise((res, rej) => {
            socket.once('connect', res);
            socket.once('error', rej);
          }).catch((e) => { throw new Error(`Não foi possível conectar no servidor do ${name} (${(e && e.code) || 'erro de rede'}).`); });
        }
        const greeting = await readResponse();
        if (greeting.code !== 220) throw new Error(smtpFriendlyError(provider, 'greeting', greeting.code, greeting.text, password));
        await command('EHLO agora-emprestimos-vercel.vercel.app', 'ehlo', [250]);
        if (cfg.mode === 'starttls') {
          await command('STARTTLS', 'starttls', [220]);
          const plain = socket;
          plain.removeAllListeners('data');
          attach(tls.connect({ socket: plain, servername: cfg.host }));
          await new Promise((res, rej) => {
            socket.once('secureConnect', res);
            socket.once('error', rej);
          }).catch((e) => { throw new Error(`Não foi possível ativar a criptografia com o servidor do ${name} (${(e && e.code) || 'erro de rede'}).`); });
          await command('EHLO agora-emprestimos-vercel.vercel.app', 'ehlo', [250]);
        }
        await command('AUTH LOGIN', 'auth', [334]);
        await command(Buffer.from(user, 'utf8').toString('base64'), 'auth', [334]);
        await command(Buffer.from(password, 'utf8').toString('base64'), 'auth', [235]);
        if (!settled) { settled = true; resolve(session); }
      } catch (e) {
        fail(e);
      }
    })();
  });
}
async function sendViaSmtp(provider, s, message) {
  const sender = (s.email_sender || DEFAULT_BUSINESS_EMAIL).trim().toLowerCase();
  const password = provider === 'gmail' ? s.gmail_app_password : s.yahoo_app_password;
  const run = async () => {
    if (smtpSessions[provider] && (smtpSessions[provider].isDead() || smtpSessions[provider].user !== sender)) {
      try { smtpSessions[provider].close(); } catch {}
      smtpSessions[provider] = null;
    }
    if (!smtpSessions[provider]) {
      try {
        smtpSessions[provider] = await openSmtpSession(provider, sender, password);
      } catch (e) {
        // Hospedagem pode bloquear a porta 465: tenta 587 com STARTTLS
        // antes de desistir (só na conexão, nunca repete envio aceito).
        const cfg = smtpConfig(provider);
        if (cfg.port !== 465 || process.env[provider === 'gmail' ? 'GMAIL_SMTP_PORT' : 'YAHOO_SMTP_PORT']) throw e;
        smtpSessions[provider] = await openSmtpSession(provider, sender, password, { ...cfg, port: 587, mode: 'starttls' });
      }
    }
    try {
      return await smtpSessions[provider].send({ ...message, from: sender });
    } catch (e) {
      // Sessão quebrada não é reaproveitada; sem repetir o envio (a
      // mensagem pode ter sido aceita antes da falha).
      try { smtpSessions[provider].close(); } catch {}
      smtpSessions[provider] = null;
      throw e;
    }
  };
  const result = smtpQueues[provider].then(run, run);
  smtpQueues[provider] = result.catch(() => {});
  return result;
}
async function sendViaBrevo(s, { to, subject, text, html, attachments }) {
  const sender = (s.email_sender || DEFAULT_BUSINESS_EMAIL).trim();
  const body = {
    sender: { name: 'Agora Empréstimos', email: sender },
    to: [{ email: String(to).trim() }],
    subject,
    textContent: text,
  };
  if (html) body.htmlContent = html;
  // Anexo(s) em base64 (ex.: PDF do contrato), no formato do Brevo.
  if (Array.isArray(attachments) && attachments.length) body.attachment = attachments;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(brevoBaseUrl() + '/smtp/email', {
      method: 'POST',
      headers: { 'api-key': s.brevo_api_key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      throw new Error(`O Brevo recusou o envio (respondeu ${res.status}). Confira a chave do Brevo e se o remetente está verificado.`);
    }
    return { ok: true, provider: 'brevo' };
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('O Brevo demorou demais para responder (tempo esgotado). Tente de novo em instantes.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Mailjet (API REST v3.1): POST /v3.1/send com autenticação básica
// API Key:Secret Key. Remetente é o e-mail oficial do negócio (precisa
// estar validado no Mailjet). Anexo(s) em base64 (PDF do contrato,
// QR Code da cobrança). MAILJET_BASE_URL só para testes simulados.
function mailjetBaseUrl() {
  if (process.env.MAILJET_BASE_URL) return process.env.MAILJET_BASE_URL.replace(/\/$/, '');
  return 'https://api.mailjet.com';
}
async function sendViaMailjet(s, { to, subject, text, html, attachments }) {
  const sender = (s.email_sender || DEFAULT_BUSINESS_EMAIL).trim();
  const message = {
    From: { Email: sender, Name: 'Agora Empréstimos' },
    To: [{ Email: String(to).trim() }],
    Subject: subject,
    TextPart: text,
  };
  if (html) message.HTMLPart = html;
  if (Array.isArray(attachments) && attachments.length) {
    message.Attachments = attachments.map((a) => ({
      ContentType: /\.pdf$/i.test(a.name || '') ? 'application/pdf'
        : /\.png$/i.test(a.name || '') ? 'image/png'
        : /\.svg$/i.test(a.name || '') ? 'image/svg+xml' : 'application/octet-stream',
      Filename: a.name || 'anexo',
      Base64Content: a.content,
    }));
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(mailjetBaseUrl() + '/v3.1/send', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${s.mailjet_api_key}:${s.mailjet_secret_key}`).toString('base64'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ Messages: [message] }),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => null);
    const first = data && Array.isArray(data.Messages) ? data.Messages[0] : null;
    if (!res.ok || (first && String(first.Status || '').toLowerCase() === 'error')) {
      const detail = first && Array.isArray(first.Errors) && first.Errors[0]
        ? (first.Errors[0].ErrorMessage || first.Errors[0].ErrorCode || '')
        : '';
      throw new Error(`O Mailjet recusou o envio (respondeu ${res.status})${detail ? ': ' + detail : ''}. Confira a API Key/Secret Key e se o remetente ${sender} está validado no Mailjet.`);
    }
    return { ok: true, provider: 'mailjet' };
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('O Mailjet demorou demais para responder (tempo esgotado). Tente de novo em instantes.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
async function sendNotificationEmail({ to, subject, text, html, attachments }) {
  let provider = null;
  try {
    if (!to || !validEmail(String(to).trim())) return { ok: false, skipped: true };
    const s = await getAppSettings();
    const st = emailProviderState(s);
    provider = st.provider;
    if (!st.configured) return { ok: false, skipped: true, provider, error: emailNotConfiguredMessage(s) };
    const message = { to: String(to).trim(), subject, text, html, attachments };
    return (provider === 'yahoo' || provider === 'gmail') ? await sendViaSmtp(provider, s, message) : provider === 'mailjet' ? await sendViaMailjet(s, message) : await sendViaBrevo(s, message);
  } catch (e) {
    const error = (e && e.message) || 'erro desconhecido ao enviar o e-mail';
    console.error(`Notificação por e-mail não enviada (${provider || 'sem provedor'}):`, error);
    return { ok: false, provider, error };
  }
}
// Monta o e-mail a partir de parágrafos simples (texto + HTML com a
// mesma mensagem, link do site e assinatura do negócio).
function notificationEmail(to, subject, paragraphs, attachments) {
  const lines = [...paragraphs, `Acesse o site: ${SITE_URL}`, 'Agora Empréstimos'];
  const text = lines.join('\n\n');
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a">'
    + paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('')
    + `<p><a href="${SITE_URL}">Acessar o site do Agora Empréstimos</a></p>`
    + '<p>Agora Empréstimos</p></div>';
  return sendNotificationEmail({ to, subject, text, html, attachments });
}
async function notifyAdminByEmail(subject, paragraphs, attachments) {
  let to = DEFAULT_BUSINESS_EMAIL;
  try {
    const s = await getAppSettings();
    if (s && s.email_admin) to = s.email_admin;
  } catch {}
  return notificationEmail(to, subject, paragraphs, attachments);
}
// E-mail do cliente dono de um empréstimo (conta do cliente ou cadastro
// manual), para o aviso de pagamento confirmado. Sem e-mail, não avisa.
async function clientEmailForLoan(loan) {
  try {
    if (loan.client_account_id) {
      const acc = await db.prepare('SELECT email FROM client_accounts WHERE id = ?').get(loan.client_account_id);
      if (acc && acc.email) return acc.email;
    }
    if (loan.client_id) {
      const c = await db.prepare('SELECT email FROM clients WHERE id = ?').get(loan.client_id);
      if (c && c.email) return c.email;
    }
    const app = await db.prepare('SELECT email FROM loan_applications WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(loan.client_cpf);
    return (app && app.email) || null;
  } catch {
    return null;
  }
}
// E-mail de aprovação ao cliente (valor liberado + nº de parcelas, sem
// juros/parcela/total). Marca approval_email_sent_at só quando o
// provedor confirma o envio; sem e-mail configurado, fica sem marca
// para o administrador poder notificar depois pela ação retroativa.
async function sendApprovalEmail(app, approvedAmount, approvedInstallments) {
  if (!app || app.approval_email_sent_at) return { ok: false, alreadyNotified: true };
  const r = await notificationEmail(app.email, 'Pedido aprovado — Agora Empréstimos', [
    `Olá, ${app.full_name}!`,
    `Seu pedido de empréstimo foi aprovado: valor liberado de ${fmtBRL(approvedAmount)} em ${approvedInstallments} parcela(s).`,
    'O valor é enviado para a chave Pix do seu cadastro. Acompanhe as parcelas e os vencimentos pelo site.',
  ]);
  if (r && r.ok) {
    await db.prepare('UPDATE loan_applications SET approval_email_sent_at = ? WHERE id = ? AND approval_email_sent_at IS NULL')
      .run(nowISO(), app.id);
  }
  return r;
}
function emailSettingsPublic(s) {
  const st = emailProviderState(s);
  return {
    // configured/maskedKey: provedor ativo (compatibilidade com a tela).
    configured: st.configured,
    maskedKey: st.provider === 'yahoo'
      ? (s && s.yahoo_app_password ? maskKey(s.yahoo_app_password) : null)
      : st.provider === 'gmail'
        ? (s && s.gmail_app_password ? maskKey(s.gmail_app_password) : null)
        : st.provider === 'mailjet'
          ? (s && s.mailjet_api_key ? maskKey(s.mailjet_api_key) : null)
          : (s && s.brevo_api_key ? maskKey(s.brevo_api_key) : null),
    provider: st.provider,
    providerLabel: st.label,
    brevoConfigured: st.brevoConfigured,
    maskedBrevoKey: s && s.brevo_api_key ? maskKey(s.brevo_api_key) : null,
    yahooConfigured: st.yahooConfigured,
    maskedYahooPassword: s && s.yahoo_app_password ? maskKey(s.yahoo_app_password) : null,
    gmailConfigured: st.gmailConfigured,
    maskedGmailPassword: s && s.gmail_app_password ? maskKey(s.gmail_app_password) : null,
    mailjetConfigured: st.mailjetConfigured,
    maskedMailjetApiKey: s && s.mailjet_api_key ? maskKey(s.mailjet_api_key) : null,
    maskedMailjetSecretKey: s && s.mailjet_secret_key ? maskKey(s.mailjet_secret_key) : null,
    senderEmail: (s && s.email_sender) || DEFAULT_BUSINESS_EMAIL,
    adminEmail: (s && s.email_admin) || DEFAULT_BUSINESS_EMAIL,
  };
}
route('GET', '/api/admin/email-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, { ok: true, settings: emailSettingsPublic(await getAppSettings()) });
});
route('POST', '/api/admin/email-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  // Sessão de administrador já autenticada basta para salvar o provedor
  // de e-mail (pedido do Diego: digitar a senha de novo travava a tela).
  const senderEmail = String(b.senderEmail || DEFAULT_BUSINESS_EMAIL).trim().toLowerCase();
  const adminEmail = String(b.adminEmail || DEFAULT_BUSINESS_EMAIL).trim().toLowerCase();
  if (!validEmail(senderEmail)) return sendError(res, 400, 'Informe um e-mail remetente válido.');
  if (!validEmail(adminEmail)) return sendError(res, 400, 'Informe um e-mail válido para os avisos do administrador.');
  const current = await getAppSettings();
  // Campos de credencial vazios mantêm o que já está salvo (nunca são
  // exibidos de volta por completo, então não voltam no formulário).
  const apiKey = String(b.brevoApiKey || '').trim() || (current && current.brevo_api_key) || null;
  // Senha de aplicativo do Yahoo: 16 letras, às vezes exibida com
  // espaços em grupos de 4 — os espaços não fazem parte da senha.
  const yahooPassword = String(b.yahooAppPassword || '').replace(/\s+/g, '') || (current && current.yahoo_app_password) || null;
  // Senha de aplicativo do Google: 16 letras, exibida com espaços em
  // grupos de 4 — os espaços não fazem parte da senha.
  const gmailPassword = String(b.gmailAppPassword || '').replace(/\s+/g, '') || (current && current.gmail_app_password) || null;
  const mailjetApiKey = String(b.mailjetApiKey || '').trim() || (current && current.mailjet_api_key) || null;
  const mailjetSecretKey = String(b.mailjetSecretKey || '').trim() || (current && current.mailjet_secret_key) || null;
  let provider = String(b.provider || '').trim().toLowerCase();
  if (provider && !['yahoo', 'brevo', 'mailjet', 'gmail'].includes(provider)) {
    return sendError(res, 400, 'Escolha o provedor de envio: Gmail (SMTP direto), Mailjet, Yahoo (SMTP direto) ou Brevo.');
  }
  if (!provider) {
    // Sem escolha explícita: salvou credencial agora -> ela vira o
    // padrão; senão mantém a escolha anterior.
    provider = String(b.gmailAppPassword || '').trim() ? 'gmail'
      : String(b.mailjetApiKey || '').trim() || String(b.mailjetSecretKey || '').trim() ? 'mailjet'
      : String(b.yahooAppPassword || '').trim() ? 'yahoo'
      : ((current && current.email_provider) || (gmailPassword ? 'gmail' : (yahooPassword ? 'yahoo' : 'brevo')));
  }
  if (provider === 'gmail' && !gmailPassword) {
    return sendError(res, 400, 'Para enviar direto pelo Gmail, informe a senha de aplicativo do Google (ative a verificação em duas etapas na conta Google e gere a senha em myaccount.google.com/apppasswords).');
  }
  if (provider === 'gmail' && !/@(gmail|googlemail)\.com$/.test(senderEmail)) {
    return sendError(res, 400, 'Para enviar pelo Gmail, o e-mail remetente precisa ser a conta Gmail que gerou a senha de aplicativo (ex.: agoraemprestimos@gmail.com). Troque o remetente para o endereço do Gmail e salve de novo.');
  }
  if (provider === 'yahoo' && !yahooPassword) {
    return sendError(res, 400, 'Para enviar direto pelo Yahoo, informe a senha de aplicativo do Yahoo (gere em Segurança da conta do Yahoo → Gerar senha do aplicativo).');
  }
  if (provider === 'brevo' && !apiKey) {
    return sendError(res, 400, 'Informe a chave de API do Brevo ou escolha outro provedor (Gmail, Mailjet ou Yahoo direto).');
  }
  if (provider === 'mailjet' && (!mailjetApiKey || !mailjetSecretKey)) {
    return sendError(res, 400, 'Para enviar pelo Mailjet, informe a API Key e a Secret Key (em mailjet.com → Account Settings → API Key Management). O remetente precisa estar validado no Mailjet.');
  }
  await db.prepare(`INSERT INTO app_settings (id, brevo_api_key, email_sender, email_admin, email_provider, yahoo_app_password, mailjet_api_key, mailjet_secret_key, gmail_app_password, updated_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET brevo_api_key = excluded.brevo_api_key,
    email_sender = excluded.email_sender, email_admin = excluded.email_admin,
    email_provider = excluded.email_provider, yahoo_app_password = excluded.yahoo_app_password,
    mailjet_api_key = excluded.mailjet_api_key, mailjet_secret_key = excluded.mailjet_secret_key,
    gmail_app_password = excluded.gmail_app_password,
    updated_at = excluded.updated_at`)
    .run(apiKey, senderEmail, adminEmail, provider, yahooPassword, mailjetApiKey, mailjetSecretKey, gmailPassword, nowISO());
  // Credencial/provedor podem ter mudado: encerra as sessões SMTP em
  // cache para o próximo envio autenticar com os dados novos.
  closeSmtpSessions();
  sendJSON(res, 200, { ok: true, settings: emailSettingsPublic(await getAppSettings()) });
});
route('POST', '/api/admin/email-settings/test', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const s = await getAppSettings();
  const st = emailProviderState(s);
  if (!st.configured) return sendError(res, 400, emailNotConfiguredMessage(s, 'antes de testar'));
  const to = s.email_admin || DEFAULT_BUSINESS_EMAIL;
  const r = await notificationEmail(to, 'E-mail de teste — Agora Empréstimos', [
    'Olá!',
    `Este é um e-mail de teste das notificações automáticas do Agora Empréstimos, enviado pelo provedor ${st.label}. Se você recebeu esta mensagem, os avisos por e-mail estão funcionando.`,
  ]);
  if (!r.ok) return sendError(res, 400, `Não foi possível enviar o e-mail de teste pelo ${st.label}. ${r.error || 'Confira a configuração em Minha conta.'}`);
  sendJSON(res, 200, { ok: true, sentTo: to, provider: st.provider, providerLabel: st.label });
});
// Contrato de TESTE por e-mail: envia um contrato de exemplo completo
// (dados fictícios marcados como TESTE) para o endereço informado pelo
// administrador, para conferir como o cliente recebe o contrato. Não
// cria pedido, empréstimo nem contrato no banco e não tem link de
// assinatura válido.
route('POST', '/api/admin/email-settings/contract-test', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const to = String(b.email || '').trim().toLowerCase();
  if (!validEmail(to)) return sendError(res, 400, 'Informe um e-mail válido para receber o contrato de teste.');
  const s = await getAppSettings();
  const st = emailProviderState(s);
  if (!st.configured) return sendError(res, 400, emailNotConfiguredMessage(s, 'antes de enviar o contrato de teste'));
  const exampleApp = {
    id: 'TESTE',
    full_name: 'Cliente de Teste (dados fictícios)',
    cpf: '00000000000',
    email: to,
    phone: '(81) 90000-0000',
    address_street: 'Rua de Teste', address_number: '123', address_complement: '',
    address_neighborhood: 'Centro', address_city: 'Surubim', address_state: 'PE',
    address_cep: '55750-000', pix_key: 'chave-pix-de-teste',
  };
  const exampleLoan = {
    id: 'TESTE', amount: 100, installments: 5,
    installment_amount: clientInstallment(100, 5),
    total_to_pay: round2(clientInstallment(100, 5) * 5),
    start_date: todayStr(),
  };
  const contractText = await buildContractText(exampleApp, exampleLoan);
  const exampleContract = {
    loan_id: 'TESTE', status: 'pending', client_cpf: exampleApp.cpf,
    contract_text: `CONTRATO DE TESTE — SEM VALOR CONTRATUAL\n\n${contractText}`,
    contract_hash: crypto.createHash('sha256').update(contractText, 'utf8').digest('hex'),
  };
  const r = await notificationEmail(to, '[TESTE] Contrato de empréstimo de exemplo — Agora Empréstimos', [
    'Olá!',
    'Este é um CONTRATO DE TESTE do Agora Empréstimos, enviado pelo administrador para conferir como o contrato chega ao cliente por e-mail. Os dados abaixo são fictícios (exemplo de R$ 100,00 em 5 parcelas) e nenhum empréstimo foi criado. O contrato de exemplo também vai anexado em PDF, como no e-mail real do cliente.',
    'Em um empréstimo real, o cliente recebe neste e-mail o PDF do contrato e o link para assinar o contrato digitalmente. Neste teste não há link de assinatura válido — é só um exemplo, sem valor contratual.',
    '----- INÍCIO DO CONTRATO DE TESTE -----',
    contractText,
    '----- FIM DO CONTRATO DE TESTE -----',
  ], contractPdfAttachment(exampleContract, 'contrato-teste-agora-emprestimos.pdf'));
  if (!r.ok) return sendError(res, 400, `Não foi possível enviar o contrato de teste pelo ${st.label}. ${r.error || 'Confira a configuração em Minha conta.'}`);
  sendJSON(res, 200, { ok: true, sentTo: to, provider: st.provider, providerLabel: st.label });
});

// Notificação retroativa aos clientes já aprovados: prévia de quantos
// seriam avisados e envio uma única vez por pedido aprovado. A marca
// approval_email_sent_at impede duplicar em cliques repetidos; quem foi
// aprovado depois desta função já recebe o e-mail automático e também
// fica marcado.
async function approvedEmailNotificationPreview() {
  const settings = await getAppSettings();
  const rows = await db.prepare("SELECT id, email, approval_email_sent_at FROM loan_applications WHERE status = 'approved' ORDER BY id ASC").all();
  let alreadyNotified = 0, eligible = 0, invalidEmail = 0;
  for (const row of rows) {
    if (row.approval_email_sent_at) alreadyNotified++;
    else if (validEmail(String(row.email || '').trim())) eligible++;
    else invalidEmail++;
  }
  const st = emailProviderState(settings);
  return {
    configured: st.configured,
    provider: st.provider,
    providerLabel: st.label,
    // Nome antigo mantido: significa "provedor ativo configurado".
    brevoConfigured: st.configured,
    totalApproved: rows.length,
    alreadyNotified,
    eligible,
    invalidEmail,
  };
}
route('GET', '/api/admin/approved-email-notifications', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, { ok: true, preview: await approvedEmailNotificationPreview() });
});
route('POST', '/api/admin/approved-email-notifications/send', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const settings = await getAppSettings();
  if (!emailProviderState(settings).configured) {
    return sendError(res, 400, emailNotConfiguredMessage(settings, 'antes de notificar os clientes aprovados'));
  }
  const rows = await db.prepare("SELECT * FROM loan_applications WHERE status = 'approved' ORDER BY id ASC").all();
  const report = { totalApproved: rows.length, sent: 0, alreadyNotified: 0, invalidEmail: 0, failed: 0 };
  for (const app of rows) {
    if (app.approval_email_sent_at) { report.alreadyNotified++; continue; }
    if (!validEmail(String(app.email || '').trim())) { report.invalidEmail++; continue; }
    // Reserva a marca antes de enviar para cliques repetidos/concorrentes
    // não duplicarem; se o envio falhar, desfaz a reserva para tentar
    // de novo depois.
    const claimAt = nowISO();
    const claim = await db.prepare('UPDATE loan_applications SET approval_email_sent_at = ? WHERE id = ? AND approval_email_sent_at IS NULL')
      .run(claimAt, app.id);
    if (!claim || Number(claim.changes || 0) === 0) { report.alreadyNotified++; continue; }
    const amount = app.approved_amount || app.amount;
    const installments = app.approved_installments || app.installments;
    const r = await notificationEmail(app.email, 'Pedido aprovado — Agora Empréstimos', [
      `Olá, ${app.full_name}!`,
      `Seu pedido de empréstimo foi aprovado: valor liberado de ${fmtBRL(amount)} em ${installments} parcela(s).`,
      'O valor é enviado para a chave Pix do seu cadastro. Acompanhe as parcelas e os vencimentos pelo site.',
    ]);
    if (r && r.ok) report.sent++;
    else {
      await db.prepare('UPDATE loan_applications SET approval_email_sent_at = NULL WHERE id = ? AND approval_email_sent_at = ?')
        .run(app.id, claimAt);
      report.failed++;
    }
  }
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('approved_email_notifications', a.admin.id, null, null,
      `Administrador notificou clientes aprovados por e-mail: ${report.sent} enviado(s), ${report.alreadyNotified} já notificado(s), ${report.invalidEmail} sem e-mail válido, ${report.failed} falha(s), de ${report.totalApproved} pedido(s) aprovado(s).`, nowISO());
  sendJSON(res, 200, { ok: true, report, preview: await approvedEmailNotificationPreview() });
});

// ---- Central de e-mails do administrador (aba "9 ✉️ E-mails")
// Envio manual, à escolha do administrador, de mensagens prontas para
// os clientes (pendências, atrasos, pagamentos e avisos gerais), pelo
// provedor configurado em Minha conta (Yahoo SMTP direto ou Brevo) —
// o remetente é o e-mail oficial do negócio (agoraemprestimos@yahoo.com).
// Nada é enviado sem o administrador escolher modelo + destinatários,
// ver a prévia e confirmar. Os modelos NUNCA mostram juros, valor de
// parcela ou total ao cliente (regra atual); só valor liberado,
// vencimento e contagens quando são dados reais do cliente.
const EMAIL_DAILY_LIMIT = 300; // teto diário de segurança da aba E-mails (Brevo grátis: 300/dia; Gmail/Yahoo também limitam o envio diário)
const EMAIL_TEMPLATES = [
  { id: 'boas-vindas', category: 'Cadastro', title: 'Boas-vindas', description: 'Receber um cliente novo no Agora Empréstimos.',
    subject: 'Bem-vindo(a) ao Agora Empréstimos, {{primeiro_nome}}!',
    body: 'Olá, {{primeiro_nome}}! Seja bem-vindo(a) ao Agora Empréstimos.\n\nAqui você solicita seu empréstimo pelo celular, sem precisar instalar aplicativo, e acompanha tudo pelo site: pedido, análise, contrato e parcelas.\n\nSe precisar de ajuda, fale com a gente pelo atendimento no site. Estamos à disposição!' },
  { id: 'cadastro-incompleto', category: 'Cadastro', title: 'Cadastro incompleto', description: 'Pedir para completar os dados do cadastro.',
    subject: 'Falta pouco para completar seu cadastro, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Notamos que seu cadastro no Agora Empréstimos ainda está incompleto.\n\nPara solicitar um empréstimo, complete seus dados na área do cliente, em "Meus dados": endereço, chave Pix para o depósito e os documentos pedidos. Leva poucos minutos e fica tudo salvo para as próximas solicitações.\n\nQualquer dúvida, fale com a gente pelo atendimento no site.' },
  { id: 'documento-pendente', category: 'Documentos', title: 'Documento de identificação pendente', description: 'Pedir o documento com foto (RG ou CNH).',
    subject: 'Falta seu documento de identificação, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Para seguirmos com a sua solicitação, falta enviar o seu documento de identificação com foto (RG ou CNH), frente e verso, com a foto legível.\n\nEnvie pelo site, na área do cliente, em "Meus dados" ou na etapa de documentos da solicitação. Assim que recebermos, damos continuidade à análise.' },
  { id: 'comprovante-pendente', category: 'Documentos', title: 'Comprovante de endereço pendente', description: 'Pedir o comprovante de endereço atualizado.',
    subject: 'Falta seu comprovante de endereço, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Para seguirmos com a sua solicitação, falta o comprovante de endereço: um documento recente (dos últimos 3 meses), no seu nome e no mesmo endereço informado no cadastro.\n\nEnvie pelo site, na área do cliente, em "Meus dados" ou na etapa de documentos da solicitação. Assim que recebermos, damos continuidade à análise.' },
  { id: 'selfie-pendente', category: 'Documentos', title: 'Selfie com documento pendente', description: 'Pedir a selfie segurando o documento.',
    subject: 'Falta sua selfie com o documento, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Para confirmar sua identidade e seguir com a solicitação, falta a selfie segurando o seu documento de identificação ao lado do rosto, com boa iluminação e o documento legível.\n\nEnvie pelo site, na área do cliente, em "Meus dados" ou na etapa de documentos da solicitação. Assim que recebermos, damos continuidade à análise.' },
  { id: 'pedido-recebido', category: 'Pedido', title: 'Pedido recebido', description: 'Confirmar que o pedido chegou.',
    subject: 'Recebemos seu pedido, {{primeiro_nome}}!',
    body: 'Olá, {{primeiro_nome}}! Recebemos o seu pedido de empréstimo{{pedido}} e ele já entrou na fila de análise.\n\nVocê acompanha o andamento pelo site, na área do cliente. Assim que a análise terminar, avisamos por aqui.' },
  { id: 'pedido-em-analise', category: 'Pedido', title: 'Pedido em análise', description: 'Avisar que a análise está em andamento.',
    subject: 'Seu pedido está em análise, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Seu pedido de empréstimo{{pedido}} está em análise de crédito.\n\nEstamos conferindo seus dados e documentos. Não precisa fazer nada por enquanto: assim que tivermos o resultado, avisamos por e-mail e pelo site.' },
  { id: 'pedido-aprovado', category: 'Pedido', title: 'Pedido aprovado', description: 'Comunicar a aprovação e o valor liberado.',
    subject: 'Pedido aprovado, {{primeiro_nome}}! 🎉',
    body: 'Olá, {{primeiro_nome}}! Boa notícia: seu pedido de empréstimo foi aprovado, com valor liberado de {{valor_liberado}}.\n\nO valor é enviado para a chave Pix do seu cadastro. Acompanhe as parcelas e os vencimentos pelo site, na aba "Minhas parcelas".\n\nObrigado pela confiança!' },
  { id: 'contraproposta-aguardando', category: 'Pedido', title: 'Proposta aguardando seu aceite', description: 'Lembrar de aceitar ou recusar a proposta.',
    subject: 'Tem uma proposta esperando você, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Preparamos uma proposta para o seu pedido, com valor liberado de {{valor_liberado}}, e ela está aguardando a sua confirmação.\n\nEntre no site, na área do cliente, para ver a proposta e aceitar ou recusar. Enquanto ela não for respondida, não é possível fazer um novo pedido.' },
  { id: 'pedido-recusado', category: 'Pedido', title: 'Pedido não aprovado', description: 'Comunicar a recusa de forma acolhedora.',
    subject: 'Sobre o seu pedido, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Concluímos a análise do seu pedido{{pedido}} e, neste momento, não conseguimos aprovar a solicitação.\n\nIsso não impede uma nova tentativa mais adiante: manter os dados e documentos atualizados ajuda na próxima análise. Se quiser entender melhor, fale com a gente pelo atendimento no site.\n\nObrigado pelo interesse no Agora Empréstimos.' },
  { id: 'contrato-aguardando-assinatura', category: 'Contrato', title: 'Contrato aguardando assinatura', description: 'Lembrar de assinar o contrato digital.',
    subject: 'Falta assinar seu contrato, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Seu contrato de empréstimo foi gerado e está aguardando a sua assinatura digital.\n\nO link de assinatura foi enviado para o seu e-mail cadastrado. É rápido: confira os dados, informe nome e CPF e confirme o aceite. Se não encontrar o e-mail, olhe a caixa de spam ou fale com a gente pelo atendimento no site.' },
  { id: 'contrato-assinado', category: 'Contrato', title: 'Contrato assinado', description: 'Confirmar a assinatura do contrato.',
    subject: 'Contrato assinado com sucesso, {{primeiro_nome}}!',
    body: 'Olá, {{primeiro_nome}}! Recebemos a assinatura do seu contrato de empréstimo. Está tudo certo!\n\nVocê pode baixar uma cópia do contrato assinado em PDF pelo site, na área do cliente. Acompanhe as parcelas e os vencimentos na aba "Minhas parcelas".' },
  { id: 'pix-enviado', category: 'Pagamento', title: 'Valor enviado via Pix', description: 'Avisar que o valor caiu na chave Pix.',
    subject: 'Seu valor foi enviado via Pix, {{primeiro_nome}}!',
    body: 'Olá, {{primeiro_nome}}! O valor liberado de {{valor_liberado}} foi enviado para a chave Pix do seu cadastro.\n\nConfira o recebimento no aplicativo do seu banco. As parcelas e os vencimentos ficam na aba "Minhas parcelas" do site, onde você também paga por Pix ou boleto.' },
  { id: 'parcela-vence-hoje', category: 'Vencimento', title: 'Parcela vence hoje', description: 'Lembrete de vencimento no dia.',
    subject: 'Lembrete: sua parcela vence hoje, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Passando para lembrar que você tem parcela vencendo hoje, {{vencimento}}.\n\nPague pelo site, na aba "Minhas parcelas", por Pix ou boleto — é rápido e você já fica em dia. Se já pagou, desconsidere este aviso e guarde o comprovante.' },
  { id: 'parcela-vence-amanha', category: 'Vencimento', title: 'Parcela vence amanhã', description: 'Lembrete de vencimento no dia seguinte.',
    subject: 'Lembrete: sua parcela vence amanhã, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Passando para lembrar que sua próxima parcela vence amanhã, {{vencimento}}.\n\nVocê já pode pagar pelo site, na aba "Minhas parcelas", por Pix ou boleto, e ficar tranquilo(a). Se já pagou, desconsidere este aviso.' },
  { id: 'parcela-vencida-1-dia', category: 'Atraso', title: 'Parcela vencida ontem', description: 'Aviso gentil de atraso recente.',
    subject: 'Sua parcela venceu ontem, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Sua parcela com vencimento em {{vencimento}} ainda consta em aberto. Acontece — o importante é regularizar.\n\nPague hoje pelo site, na aba "Minhas parcelas", por Pix ou boleto. Se já pagou, desconsidere este aviso e guarde o comprovante. Se estiver com dificuldade, fale com a gente pelo atendimento no site.' },
  { id: 'parcela-vencida-varios-dias', category: 'Atraso', title: 'Parcelas em atraso', description: 'Aviso de atraso de vários dias.',
    subject: 'Você tem parcelas em atraso, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Consta em aberto {{parcelas_vencidas}} parcela(s) vencida(s) do seu empréstimo, a mais antiga com vencimento em {{vencimento}} ({{dias_atraso}} dia(s) de atraso).\n\nRegularize pelo site, na aba "Minhas parcelas", por Pix ou boleto. Se estiver passando por uma dificuldade, fale com a gente pelo atendimento no site para conversarmos — queremos ajudar você a ficar em dia.' },
  { id: 'cobranca-amigavel', category: 'Atraso', title: 'Cobrança amigável', description: 'Lembrete leve para quem está em aberto.',
    subject: 'Vamos deixar tudo em dia, {{primeiro_nome}}?',
    body: 'Olá, {{primeiro_nome}}! Só um lembrete amigável: você ainda tem {{parcelas_pendentes}} parcela(s) em aberto no Agora Empréstimos, com próximo vencimento em {{vencimento}}.\n\nPagar em dia mantém seu cadastro positivo e facilita novos empréstimos no futuro. Pague pelo site, na aba "Minhas parcelas", por Pix ou boleto. Qualquer dificuldade, fale com a gente.' },
  { id: 'ultima-chamada-regularizacao', category: 'Atraso', title: 'Última chamada para regularizar', description: 'Aviso firme, sem ameaças, antes de medidas de cobrança.',
    subject: 'Regularize seu empréstimo, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Seu empréstimo segue com {{parcelas_vencidas}} parcela(s) vencida(s), a mais antiga de {{vencimento}} ({{dias_atraso}} dia(s) de atraso), e ainda não conseguimos contato para resolver.\n\nPedimos que regularize pelo site, na aba "Minhas parcelas", ou fale com a gente pelo atendimento para combinarmos a melhor forma de quitar. Manter o atraso pode suspender novos empréstimos e levar às medidas de cobrança previstas no contrato. Queremos resolver com você da melhor forma.' },
  { id: 'pagamento-recebido', category: 'Pagamento', title: 'Pagamento recebido', description: 'Agradecer e confirmar o pagamento.',
    subject: 'Pagamento recebido. Obrigado, {{primeiro_nome}}!',
    body: 'Olá, {{primeiro_nome}}! Recebemos o seu pagamento e ele já foi registrado. Muito obrigado!\n\nVocê acompanha as parcelas restantes e os próximos vencimentos pelo site, na aba "Minhas parcelas". Continue assim: pagar em dia facilita novos empréstimos.' },
  { id: 'emprestimo-quitado', category: 'Pagamento', title: 'Empréstimo quitado', description: 'Parabenizar pela quitação.',
    subject: 'Empréstimo quitado. Parabéns, {{primeiro_nome}}! 🎉',
    body: 'Olá, {{primeiro_nome}}! Seu empréstimo foi totalmente quitado. Parabéns e muito obrigado pela confiança e pelos pagamentos!\n\nQuando precisar de novo, é só solicitar pelo site: seus dados e documentos já ficam salvos, e a análise considera seu bom histórico com a gente.' },
  { id: 'novo-emprestimo-disponivel', category: 'Oferta', title: 'Novo empréstimo disponível', description: 'Convidar para uma nova solicitação.',
    subject: 'Precisando de um fôlego, {{primeiro_nome}}?',
    body: 'Olá, {{primeiro_nome}}! Você já pode fazer uma nova solicitação no Agora Empréstimos: de R$ 10 a R$ 500, sob análise de crédito, tudo pelo celular e com recebimento via Pix.\n\nSeus dados e documentos já estão salvos, então solicitar leva poucos minutos. Entre no site e toque em "Solicitar".' },
  { id: 'atualizacao-de-dados', category: 'Cadastro', title: 'Atualize seus dados', description: 'Pedir conferência de dados, telefone e e-mail.',
    subject: 'Confira seus dados no Agora Empréstimos, {{primeiro_nome}}',
    body: 'Olá, {{primeiro_nome}}! Para não perder nenhum aviso importante (aprovação, contrato, vencimentos), confira se seus dados estão atualizados no site, em "Meus dados": telefone, e-mail, endereço e chave Pix.\n\nTrocou de número ou de e-mail? Atualize por lá mesmo, com sua senha. Dados certos = atendimento mais rápido para você.' },
  { id: 'aviso-funcionamento', category: 'Avisos', title: 'Aviso de funcionamento', description: 'Manutenção, feriado e horário de atendimento.',
    subject: 'Aviso de funcionamento — Agora Empréstimos',
    body: 'Olá, {{primeiro_nome}}! Um aviso rápido sobre o nosso funcionamento: em feriados e períodos de manutenção, a análise de pedidos e o atendimento podem levar um pouco mais de tempo que o normal.\n\nO site continua no ar para você acompanhar parcelas e pagar por Pix ou boleto a qualquer hora. Agradecemos a compreensão!' },
  { id: 'pesquisa-satisfacao-indicacao', category: 'Relacionamento', title: 'Sua opinião e indicação', description: 'Pesquisa de satisfação e pedido de indicação.',
    subject: 'Como foi sua experiência, {{primeiro_nome}}?',
    body: 'Olá, {{primeiro_nome}}! Queremos saber: como foi sua experiência com o Agora Empréstimos? Sua opinião ajuda a gente a melhorar o atendimento para você.\n\nResponda a este e-mail ou fale pelo atendimento no site. E se conhece alguém precisando de um empréstimo rápido e sem burocracia, indique o Agora Empréstimos — indicação de cliente satisfeito vale muito para nós. Obrigado!' },
];
const EMAIL_GROUPS = [
  { id: 'todos', title: 'Todos os clientes', description: 'Todos os clientes cadastrados com e-mail.' },
  { id: 'pendencia', title: 'Com pendência', description: 'Documento faltando, pedido em análise, aguardando aceite/assinatura ou parcela vencida.' },
  { id: 'parcela-vencida', title: 'Com parcela vencida', description: 'Empréstimo ativo com parcela vencida e não paga.' },
  { id: 'emprestimo-ativo', title: 'Com empréstimo ativo', description: 'Empréstimo em andamento, ainda não quitado.' },
  { id: 'aguardando', title: 'Aguardando aceite ou assinatura', description: 'Contraproposta aguardando aceite ou contrato aguardando assinatura.' },
];
function emailTemplateById(id) {
  return EMAIL_TEMPLATES.find((t) => t.id === String(id || '')) || null;
}
// Mensagem personalizada escrita pelo administrador na hora (ou modelo
// próprio salvo): mesmos limites e variáveis dos 25 modelos prontos.
function validateCustomEmailText(subjectRaw, bodyRaw) {
  const subject = String(subjectRaw || '').trim();
  const body = String(bodyRaw || '').trim();
  if (!subject) return { error: 'Escreva o assunto da mensagem personalizada.' };
  if (subject.length > 200) return { error: 'O assunto pode ter no máximo 200 caracteres.' };
  if (!body) return { error: 'Escreva o texto da mensagem personalizada.' };
  if (body.length > 5000) return { error: 'O texto pode ter no máximo 5.000 caracteres.' };
  return { subject, body };
}
async function resolveEmailTemplate(b) {
  const id = String(b.templateId || '');
  if (id === 'personalizada') {
    const v = validateCustomEmailText(b.customSubject, b.customBody);
    if (v.error) return v;
    return { template: { id: 'personalizada', category: 'Personalizada', title: 'Mensagem personalizada', description: 'Mensagem escrita por você.', subject: v.subject, body: v.body, custom: true } };
  }
  const customMatch = /^meu-modelo-(\d+)$/.exec(id);
  if (customMatch) {
    const row = await db.prepare('SELECT * FROM email_custom_templates WHERE id = ?').get(Number(customMatch[1]));
    if (!row) return { error: 'Modelo próprio não encontrado. Atualize a lista e escolha de novo.' };
    return { template: { id, category: 'Meus modelos', title: row.title, description: 'Modelo criado por você.', subject: row.subject, body: row.body, custom: true, customId: row.id } };
  }
  const template = emailTemplateById(id);
  if (!template) return { error: 'Escolha um modelo de mensagem válido.' };
  return { template };
}
// Destinatários possíveis: união de contas de cliente, cadastro manual
// e pedidos (por CPF, sem duplicar), com a situação real de cada um
// para montar os grupos e preencher as variáveis dos modelos.
async function emailRecipients() {
  const byCpf = new Map();
  const [accounts, manuals, apps, profiles, pendingRows, awaitingRows, pendingContractRows, activeLoanRows] = await Promise.all([
    db.prepare('SELECT id, cpf, name, email, phone FROM client_accounts ORDER BY name').all(),
    db.prepare('SELECT cpf, name, email, phone FROM clients ORDER BY name').all(),
    db.prepare('SELECT id, cpf, full_name, email, phone, client_account_id, proposed_amount, approved_amount FROM loan_applications ORDER BY id DESC').all(),
    db.prepare("SELECT client_account_id, CASE WHEN proof_data IS NOT NULL AND proof_data <> '' THEN 1 ELSE 0 END AS proof_data, CASE WHEN id_document_data IS NOT NULL AND id_document_data <> '' THEN 1 ELSE 0 END AS id_document_data, CASE WHEN selfie_data IS NOT NULL AND selfie_data <> '' THEN 1 ELSE 0 END AS selfie_data, pix_key FROM client_profiles").all(),
    db.prepare("SELECT DISTINCT cpf FROM loan_applications WHERE status = 'pending'").all(),
    db.prepare("SELECT DISTINCT cpf FROM loan_applications WHERE status = 'awaiting_acceptance'").all(),
    db.prepare("SELECT DISTINCT client_cpf FROM loan_contracts WHERE status = 'pending'").all(),
    db.prepare("SELECT * FROM loans WHERE status = 'active' ORDER BY id DESC").all(),
  ]);
  for (const acc of accounts) {
    byCpf.set(digits(acc.cpf), { cpf: digits(acc.cpf), name: acc.name, email: acc.email, phone: acc.phone, accountId: acc.id });
  }
  for (const c of manuals) {
    const cpf = digits(c.cpf);
    if (!byCpf.has(cpf)) byCpf.set(cpf, { cpf, name: c.name, email: c.email, phone: c.phone, accountId: null });
    else if (!byCpf.get(cpf).email && c.email) byCpf.get(cpf).email = c.email;
  }
  const latestAppByCpf = new Map();
  for (const app of apps) {
    const cpf = digits(app.cpf);
    if (!latestAppByCpf.has(cpf)) latestAppByCpf.set(cpf, app);
    if (!byCpf.has(cpf)) byCpf.set(cpf, { cpf, name: app.full_name, email: app.email, phone: app.phone, accountId: app.client_account_id || null });
  }
  const profileByAccount = new Map(profiles.map((p) => [p.client_account_id, p]));
  // Consultas em lote (a aba E-mails não pode fazer 5 consultas por
  // cliente no banco remoto — demorava quase 1 minuto).
  const pendingCpfs = new Set(pendingRows.map((x) => digits(x.cpf)));
  const awaitingCpfs = new Set(awaitingRows.map((x) => digits(x.cpf)));
  const pendingContractCpfs = new Set(pendingContractRows.map((x) => digits(x.client_cpf)));
  const summariesByCpf = new Map();
  for (const summary of await Promise.all(activeLoanRows.map(loanSummary))) {
    const cpf = digits(summary.client_cpf);
    if (!summariesByCpf.has(cpf)) summariesByCpf.set(cpf, []);
    summariesByCpf.get(cpf).push(summary);
  }
  const out = [...byCpf.values()].map((r) => {
    const signals = {
      pendingApplication: pendingCpfs.has(r.cpf) ? true : null,
      awaitingAcceptance: awaitingCpfs.has(r.cpf) ? true : null,
      contract: pendingContractCpfs.has(r.cpf) ? { status: 'pending' } : null,
    };
    const summaries = summariesByCpf.get(r.cpf) || [];
    const openLoans = summaries.filter((l) => l.remaining > 0.005);
    const unpaid = openLoans.flatMap((l) => l.installmentsDetail.filter((x) => x.remaining > 0.005));
    const overdue = unpaid.filter((x) => x.status === 'overdue');
    const nextDue = unpaid.map((x) => x.dueDate).sort()[0] || null;
    const oldestOverdue = overdue.map((x) => x.dueDate).sort()[0] || null;
    const daysLate = oldestOverdue
      ? Math.max(0, Math.round((Date.parse(todayStr() + 'T12:00:00Z') - Date.parse(oldestOverdue + 'T12:00:00Z')) / 86400000))
      : 0;
    const latestApp = latestAppByCpf.get(r.cpf) || null;
    const profile = r.accountId ? profileByAccount.get(r.accountId) : null;
    const docsMissing = !!(r.accountId && (!profile || !profile.proof_data || !profile.id_document_data || !profile.selfie_data || !profile.pix_key));
    const awaiting = !!signals.awaitingAcceptance || !!(signals.contract && signals.contract.status === 'pending');
    const groups = ['todos'];
    if (docsMissing || signals.pendingApplication || awaiting || overdue.length) groups.push('pendencia');
    if (overdue.length) groups.push('parcela-vencida');
    if (openLoans.length) groups.push('emprestimo-ativo');
    if (awaiting) groups.push('aguardando');
    const approvedAmount = (openLoans[0] && openLoans[0].amount)
      || (latestApp && (latestApp.proposed_amount || latestApp.approved_amount))
      || null;
    return {
      ...r,
      email: String(r.email || '').trim().toLowerCase() || null,
      groups,
      vars: {
        nome: r.name || 'cliente',
        primeiro_nome: String(r.name || 'cliente').trim().split(/\s+/)[0],
        valor_liberado: approvedAmount ? fmtBRL(approvedAmount) : 'o valor aprovado na análise',
        vencimento: fmtDateBR(oldestOverdue || nextDue) || 'a data informada no site',
        parcelas_pendentes: unpaid.length ? String(unpaid.length) : 'suas',
        parcelas_vencidas: overdue.length ? String(overdue.length) : 'suas',
        dias_atraso: daysLate ? String(daysLate) : 'alguns',
        pedido: latestApp ? ` nº ${latestApp.id}` : '',
        site: SITE_URL,
      },
    };
  });
  out.sort((x, y) => String(x.name).localeCompare(String(y.name), 'pt-BR'));
  return out;
}
function renderEmailTemplate(template, vars) {
  const fill = (text) => String(text || '').replace(/\{\{(\w+)\}\}/g, (m, key) => (
    vars && vars[key] !== undefined && vars[key] !== null && vars[key] !== '' ? String(vars[key]) : m
  ));
  return { subject: fill(template.subject), body: fill(template.body) };
}
// Resolve quem recebe: um cliente (por CPF), todos ou um grupo.
// Quem está sem e-mail válido é pulado e contado à parte.
async function resolveEmailTarget(b) {
  const resolvedTemplate = await resolveEmailTemplate(b);
  if (resolvedTemplate.error) return { error: resolvedTemplate.error };
  const template = resolvedTemplate.template;
  const all = await emailRecipients();
  const targetType = String(b.targetType || '');
  let selected = [];
  let targetGroup = null;
  if (targetType === 'client' || targetType === 'clients') {
    // Um ou vários clientes específicos marcados na lista (checkbox).
    const cpfs = [...new Set([
      ...(Array.isArray(b.clientCpfs) ? b.clientCpfs : []),
      ...(b.clientCpf ? [b.clientCpf] : []),
    ].map(digits).filter(Boolean))];
    if (!cpfs.length) return { error: 'Marque pelo menos um cliente na lista para enviar.' };
    selected = all.filter((r) => cpfs.includes(r.cpf));
    if (!selected.length) return { error: 'Cliente não encontrado. Atualize a lista e escolha de novo.' };
  } else if (targetType === 'all') {
    selected = all;
    targetGroup = 'todos';
  } else if (targetType === 'group') {
    targetGroup = String(b.group || '');
    if (!EMAIL_GROUPS.some((g) => g.id === targetGroup)) return { error: 'Escolha um grupo válido de destinatários.' };
    selected = all.filter((r) => r.groups.includes(targetGroup));
  } else {
    return { error: 'Escolha para quem enviar: um cliente, todos ou um grupo.' };
  }
  const seen = new Set();
  const recipients = [];
  let skippedNoEmail = 0;
  for (const r of selected) {
    if (!r.email || !validEmail(r.email)) { skippedNoEmail++; continue; }
    if (seen.has(r.email)) continue;
    seen.add(r.email);
    recipients.push(r);
  }
  return { template, targetType, targetGroup, selectedCount: selected.length, recipients, skippedNoEmail };
}
async function emailSentToday() {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM email_send_log WHERE sent_date = ? AND status = 'sent'").get(todayStr());
  return Number((row && row.n) || 0);
}
function emailCenterPreviewPayload(resolved, sentToday) {
  const first = resolved.recipients[0] || null;
  const rendered = first
    ? renderEmailTemplate(resolved.template, first.vars)
    : renderEmailTemplate(resolved.template, { nome: 'Cliente', primeiro_nome: 'Cliente', valor_liberado: 'o valor aprovado na análise', vencimento: 'a data informada no site', parcelas_pendentes: 'suas', parcelas_vencidas: 'suas', dias_atraso: 'alguns', pedido: '', site: SITE_URL });
  const remainingToday = Math.max(0, EMAIL_DAILY_LIMIT - sentToday);
  return {
    templateId: resolved.template.id,
    templateTitle: resolved.template.title,
    targetType: resolved.targetType,
    targetGroup: resolved.targetGroup,
    selectedCount: resolved.selectedCount,
    recipientCount: resolved.recipients.length,
    skippedNoEmail: resolved.skippedNoEmail,
    recipientNames: resolved.recipients.map((r) => r.name),
    recipients: resolved.recipients.map((r) => ({ name: r.name, email: r.email })),
    previewFor: first ? first.name : null,
    subject: rendered.subject,
    body: rendered.body,
    dailyLimit: EMAIL_DAILY_LIMIT,
    sentToday,
    remainingToday,
    exceedsDailyLimit: resolved.recipients.length > remainingToday,
  };
}
route('GET', '/api/admin/email-center', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const [settings, recipients, sentToday, recent, customTemplates, autoCharge] = await Promise.all([
    getAppSettings(),
    emailRecipients(),
    emailSentToday(),
    db.prepare('SELECT batch_id, template_title, target_type, target_group, recipient_name, recipient_email, subject, status, error_message, created_at FROM email_send_log ORDER BY id DESC LIMIT 20').all(),
    db.prepare('SELECT * FROM email_custom_templates ORDER BY title').all(),
    autoChargeEmailStatus(),
  ]);
  const st = emailProviderState(settings);
  sendJSON(res, 200, {
    ok: true,
    configured: st.configured,
    provider: st.provider,
    providerLabel: st.label,
    senderEmail: (settings && settings.email_sender) || DEFAULT_BUSINESS_EMAIL,
    templates: [
      ...EMAIL_TEMPLATES.map(({ id, category, title, description, subject, body }) => ({ id, category, title, description, subject, body, custom: false })),
      ...customTemplates.map((t) => ({
        id: 'meu-modelo-' + t.id, customId: t.id, category: 'Meus modelos', title: t.title,
        description: 'Modelo criado por você.', subject: t.subject, body: t.body, custom: true,
      })),
    ],
    groups: EMAIL_GROUPS.map((g) => ({ ...g, count: recipients.filter((r) => r.groups.includes(g.id) && r.email && validEmail(r.email)).length })),
    clients: recipients.map((r) => ({ cpf: r.cpf, name: r.name, email: r.email, groups: r.groups })),
    dailyLimit: EMAIL_DAILY_LIMIT,
    sentToday,
    remainingToday: Math.max(0, EMAIL_DAILY_LIMIT - sentToday),
    autoCharge,
    recentSends: recent.map((x) => ({
      batchId: x.batch_id, templateTitle: x.template_title, targetType: x.target_type,
      targetGroup: x.target_group, recipientName: x.recipient_name,
      recipientEmail: x.recipient_email, subject: x.subject, status: x.status,
      errorMessage: x.error_message || null, createdAt: x.created_at,
    })),
  });
});
route('POST', '/api/admin/email-center/templates', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const title = String(b.title || '').trim();
  if (!title) return sendError(res, 400, 'Dê um nome para o seu modelo.');
  if (title.length > 80) return sendError(res, 400, 'O nome do modelo pode ter no máximo 80 caracteres.');
  const v = validateCustomEmailText(b.subject, b.body);
  if (v.error) return sendError(res, 400, v.error);
  const info = await db.prepare('INSERT INTO email_custom_templates (title, subject, body, admin_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(title, v.subject, v.body, a.admin.id, nowISO(), nowISO());
  const id = Number(info.lastInsertRowid);
  sendJSON(res, 200, { ok: true, template: { id: 'meu-modelo-' + id, customId: id, category: 'Meus modelos', title, subject: v.subject, body: v.body, custom: true } });
});
route('DELETE', '/api/admin/email-center/templates/:id', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const info = await db.prepare('DELETE FROM email_custom_templates WHERE id = ?').run(Number(params.id));
  if (!info || Number(info.changes || 0) === 0) return sendError(res, 404, 'Modelo próprio não encontrado.');
  sendJSON(res, 200, { ok: true, deleted: true });
});
route('POST', '/api/admin/email-center/preview', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const resolved = await resolveEmailTarget(b);
  if (resolved.error) return sendError(res, 400, resolved.error);
  const preview = emailCenterPreviewPayload(resolved, await emailSentToday());
  // Modelos de cobrança/vencimento incluem o Pix de pagamento de cada
  // destinatário; a prévia mostra o do primeiro (valor, código e chave).
  if (CHARGE_EMAIL_TEMPLATE_IDS.has(resolved.template.id) && resolved.recipients.length) {
    const built = await buildChargeEmail(resolved.recipients[0], {});
    if (!built.error) {
      preview.charge = built.charge;
      preview.body = preview.body + '\n\n--- Pix para pagamento ---\n'
        + built.paragraphs.slice(2).join('\n\n');
    } else {
      preview.chargeError = built.error;
    }
  }
  sendJSON(res, 200, { ok: true, preview });
});
route('POST', '/api/admin/email-center/send', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (b.confirm !== true) return sendError(res, 400, 'Confirme o envio para continuar. Nenhum e-mail foi enviado.');
  const settings = await getAppSettings();
  const st = emailProviderState(settings);
  if (!st.configured) {
    return sendError(res, 400, emailNotConfiguredMessage(settings, 'antes de enviar'));
  }
  const resolved = await resolveEmailTarget(b);
  if (resolved.error) return sendError(res, 400, resolved.error);
  if (!resolved.recipients.length) return sendError(res, 400, 'Nenhum destinatário com e-mail válido nessa escolha. Nenhum e-mail foi enviado.');
  const sentToday = await emailSentToday();
  if (resolved.recipients.length > Math.max(0, EMAIL_DAILY_LIMIT - sentToday)) {
    return sendError(res, 400, `Este envio passaria do limite diário de segurança (${EMAIL_DAILY_LIMIT} e-mails/dia pelo ${st.label}; já foram ${sentToday} hoje). Reduza os destinatários ou tente amanhã. Nenhum e-mail foi enviado.`);
  }
  const batchId = newToken().slice(0, 16);
  const report = { sent: 0, failed: 0, skippedNoEmail: resolved.skippedNoEmail, recipientCount: resolved.recipients.length };
  for (const r of resolved.recipients) {
    const rendered = renderEmailTemplate(resolved.template, r.vars);
    let result;
    if (CHARGE_EMAIL_TEMPLATE_IDS.has(resolved.template.id)) {
      // Cobrança com Pix: anexa valor exato, copia-e-cola, QR Code e
      // chave aleatória gerados para este destinatário.
      const built = await buildChargeEmail(r, {});
      if (!built.error) {
        result = await sendNotificationEmail({
          to: r.email, subject: rendered.subject,
          text: [...rendered.body.split(/\n\n+/), '--- Pix para pagamento ---', ...built.paragraphs.slice(2),
            `Acesse o site: ${SITE_URL}`, 'Agora Empréstimos'].join('\n\n'),
          html: '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a">'
            + rendered.body.split(/\n\n+/).map((p) => `<p>${escapeHtml(p)}</p>`).join('')
            + '<hr>' + built.html.replace(/^<div[^>]*>/, '').replace(/<\/div>$/, '')
            + '</div>',
          attachments: built.attachments,
        });
      } else {
        result = await notificationEmail(r.email, rendered.subject, rendered.body.split(/\n\n+/));
      }
    } else {
      result = await notificationEmail(r.email, rendered.subject, rendered.body.split(/\n\n+/));
    }
    const status = result && result.ok ? 'sent' : 'failed';
    if (status === 'sent') report.sent++; else report.failed++;
    await db.prepare(`INSERT INTO email_send_log
      (batch_id, template_id, template_title, target_type, target_group, recipient_name, recipient_email, recipient_cpf, subject, status, error_message, sent_date, admin_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(batchId, resolved.template.id, resolved.template.title, resolved.targetType, resolved.targetGroup,
        r.name, r.email, r.cpf, rendered.subject, status,
        status === 'sent' ? null : ((result && result.error) || 'O provedor não confirmou o envio'), todayStr(), a.admin.id, nowISO());
  }
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('email_center_send', a.admin.id, null, null,
      `Administrador enviou o modelo "${resolved.template.title}" (${resolved.targetType}${resolved.targetGroup ? '/' + resolved.targetGroup : ''}): ${report.sent} enviado(s), ${report.failed} falha(s), ${report.skippedNoEmail} sem e-mail válido.`, nowISO());
  sendJSON(res, 200, { ok: true, report, sentToday: await emailSentToday(), remainingToday: Math.max(0, EMAIL_DAILY_LIMIT - (await emailSentToday())) });
});


// ---- Cobrança por e-mail com Pix (manual e automática)
// Diego pediu em 26/12/2026: o administrador pode enviar manualmente a
// cobrança com o Pix para pagamento, e o site pode disparar sozinho
// (interruptor desligado por padrão). O e-mail traz valor exato,
// vencimento, parcelas incluídas (agrupadas até o mínimo do Asaas
// quando pequenas), código Pix copia-e-cola, QR Code (imagem no corpo
// e anexada) e a chave Pix aleatória explícita. Se o provedor estiver
// bloqueado (Brevo desativado/Yahoo sem senha de aplicativo), o erro
// real fica registrado em email_send_log — nunca finge sucesso.
const CHARGE_EMAIL_TEMPLATE_IDS = new Set([
  'parcela-vence-hoje', 'parcela-vence-amanha', 'parcela-vencida-1-dia',
  'parcela-vencida-varios-dias', 'cobranca-amigavel', 'ultima-chamada-regularizacao',
]);
// Parcela em aberto mais antiga de um cliente (ou de um empréstimo
// específico): é ela que a cobrança cobre (com agrupamento, se pequena).
async function earliestOpenInstallment(cpf, loanId) {
  const loans = loanId
    ? await db.prepare("SELECT * FROM loans WHERE id = ? AND status = 'active'").all(loanId)
    : await db.prepare("SELECT * FROM loans WHERE client_cpf = ? AND status = 'active' ORDER BY id ASC").all(digits(cpf));
  let best = null;
  for (const loan of loans) {
    const inst = await loanInstallments(loan);
    for (const x of inst) {
      if (x.remaining <= 0.005) continue;
      if (!best || x.dueDate < best.dueDate) best = { loan, installment: x.installment, dueDate: x.dueDate, remaining: x.remaining };
      break; // só a primeira em aberto de cada empréstimo
    }
  }
  return best;
}
// Monta a cobrança Pix + conteúdo do e-mail para um destinatário.
// Devolve { error } quando não há parcela em aberto ou a cobrança não
// pôde ser gerada (sem Asaas e sem chave de recebimento, por exemplo).
async function buildChargeEmail(recipient, { loanId = null } = {}) {
  const open = await earliestOpenInstallment(recipient.cpf, loanId);
  if (!open) return { error: 'Este cliente não tem parcela em aberto para cobrar.' };
  const result = await generateInstallmentCharge({
    loanId: open.loan.id, installment: open.installment, method: 'pix', role: 'admin',
  });
  if (result.status !== 200 || !result.body || !result.body.code) {
    return { error: (result.body && result.body.error) || 'Não foi possível gerar a cobrança Pix agora.' };
  }
  const c = result.body;
  const today = todayStr();
  const overdue = c.originalDueDate < today;
  const dueToday = c.originalDueDate === today;
  const firstName = String(recipient.name || 'cliente').trim().split(/\s+/)[0];
  const installmentsText = c.grouped
    ? `parcelas ${c.firstInstallment} a ${c.lastInstallment}`
    : `parcela ${c.firstInstallment}`;
  const subject = overdue
    ? `Parcela vencida — pague via Pix, ${firstName}`
    : dueToday
      ? `Sua parcela vence hoje — pague via Pix, ${firstName}`
      : `Cobrança Pix — ${installmentsText} vence em ${fmtDateBR(c.originalDueDate)}, ${firstName}`;
  const keyLine = c.receivePixKey
    ? `🔑 Chave Pix aleatória para pagamento: ${c.receivePixKey} — no app do seu banco, toque em Pix → Pagar com chave, cole a chave, confira o recebedor e pague o valor exato de ${fmtBRL(c.amount)}. Você também pode ler o QR Code desta cobrança.`
    : null;
  const paragraphs = [
    `Olá, ${firstName}!`,
    overdue
      ? `Sua ${installmentsText} do empréstimo #${open.loan.id}, com vencimento em ${fmtDateBR(c.originalDueDate)}, ainda consta em aberto. Acontece — o importante é regularizar, e você pode pagar agora mesmo pelo Pix abaixo.`
      : dueToday
        ? `Sua ${installmentsText} do empréstimo #${open.loan.id} vence hoje, ${fmtDateBR(c.originalDueDate)}. Pague agora pelo Pix abaixo e fique em dia.`
        : `Sua ${installmentsText} do empréstimo #${open.loan.id} vence em ${fmtDateBR(c.originalDueDate)}. Você já pode pagar pelo Pix abaixo e ficar tranquilo(a).`,
    `Valor exato a pagar: ${fmtBRL(c.amount)} (${installmentsText}).`,
    // Texto ao cliente sem mencionar taxa/encargos (decisão do Diego):
    // só o valor atualizado de hoje.
    ...(c.lateInterestAmount > 0.005
      ? ['Esse é o valor atualizado para pagamento hoje. Pagando hoje, você regulariza pelo valor acima; a partir de amanhã o valor pode mudar.']
      : []),
    ...(overdue && (new Date(today) - new Date(c.originalDueDate)) / 86400000 > 1
      ? ['⚠️ AVISO DE NEGATIVAÇÃO: seu CPF está negativado no Agora Empréstimos por parcela em atraso há mais de 1 dia. Enquanto não quitar a parcela vencida, você não consegue pedir novo empréstimo. Pague agora pelo Pix e regularize seu nome.']
      : []),
    ...(keyLine ? [keyLine] : []),
    'O QR Code para pagamento vai neste e-mail e anexado (qr-code-pix). Confira o recebedor e o valor exato antes de confirmar.',
    'Se já pagou, desconsidere este aviso e guarde o comprovante. Se estiver com dificuldade para pagar, fale com a gente pelo atendimento no site — queremos ajudar você a ficar em dia.',
  ];
  const text = [...paragraphs, `Acesse o site: ${SITE_URL}`, 'Agora Empréstimos'].join('\n\n');
  const qrImg = `<p style="text-align:center"><img src="${SITE_URL}/qr-pix-chave-aleatoria.png" alt="QR Code Pix para pagamento" width="240" height="240" style="background:#fff;border:1px solid #ddd;border-radius:12px;padding:10px"></p>`;
  const highlight = `<div style="background:#eaf6ec;border:2px solid #1d7a3a;border-radius:12px;padding:14px;text-align:center;margin:14px 0">
    <div style="font-size:14px;color:#14532d">Valor exato a pagar</div>
    <div style="font-size:32px;font-weight:bold;color:#14532d">${fmtBRL(c.amount)}</div>
    ${c.receivePixKey ? `<div style="font-size:14px;margin-top:8px">🔑 Chave Pix aleatória<br><strong style="word-break:break-all">${escapeHtml(c.receivePixKey)}</strong></div>` : ''}
  </div>`;
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a">'
    + paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('')
    + highlight
    + qrImg
    + `<p>Site atualizado: <a href="${SITE_URL}">${SITE_URL}</a></p>`
    + '<p>Agora Empréstimos</p></div>';
  // QR Code da chave aleatória anexado (imagem enviada pelo Diego).
  let attachments;
  try {
    attachments = [{ name: 'qr-code-pix.png', content: fs.readFileSync(path.join(PUBLIC_DIR, 'qr-pix-chave-aleatoria.png')).toString('base64') }];
  } catch { attachments = undefined; }
  return {
    subject, text, html, attachments, paragraphs,
    charge: {
      loanId: open.loan.id,
      amount: c.amount,
      lateInterestAmount: c.lateInterestAmount || 0,
      lateRate: LATE_INTEREST_RATE,
      installments: c.installments,
      grouped: !!c.grouped,
      dueDate: c.originalDueDate,
      chargeDueDate: c.dueDate,
      overdue,
      dueToday,
      code: c.code,
      pixQrCodeImage: c.pixQrCodeImage || null,
      receivePixKey: c.receivePixKey || null,
      provider: c.provider || null,
      warning: c.warning || null,
    },
  };
}
async function logChargeEmail({ batchId, templateId, templateTitle, targetType, recipient, subject, result, adminId }) {
  const status = result && result.ok ? 'sent' : 'failed';
  await db.prepare(`INSERT INTO email_send_log
    (batch_id, template_id, template_title, target_type, target_group, recipient_name, recipient_email, recipient_cpf, subject, status, error_message, sent_date, admin_id, created_at)
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(batchId, templateId, templateTitle, targetType, recipient.name, recipient.email, recipient.cpf,
      subject, status, status === 'sent' ? null : ((result && result.error) || 'O provedor não confirmou o envio'),
      todayStr(), adminId || null, nowISO());
  return status;
}
// Destinatário da cobrança manual: por empréstimo (detalhe) ou por CPF
// (ficha do cliente), com e-mail válido obrigatório.
async function chargeEmailRecipient(b) {
  const loanId = b.loanId ? parseInt(b.loanId, 10) : null;
  let cpf = digits(b.cpf || '');
  if (loanId) {
    const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
    if (!loan) return { error: 'Empréstimo não encontrado.', status: 404 };
    cpf = digits(loan.client_cpf);
  }
  if (!cpf) return { error: 'Informe o cliente ou o empréstimo para cobrar.' };
  const all = await emailRecipients();
  const recipient = all.find((r) => r.cpf === cpf);
  if (!recipient) return { error: 'Cliente não encontrado.', status: 404 };
  if (!recipient.email || !validEmail(recipient.email)) {
    return { error: `${recipient.name} está sem e-mail válido no cadastro. Atualize o e-mail do cliente antes de enviar a cobrança.` };
  }
  return { recipient, loanId };
}
route('POST', '/api/admin/charge-email/preview', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const found = await chargeEmailRecipient(b);
  if (found.error) return sendError(res, found.status || 400, found.error);
  const built = await buildChargeEmail(found.recipient, { loanId: found.loanId });
  if (built.error) return sendError(res, 400, built.error);
  const settings = await getAppSettings();
  const st = emailProviderState(settings);
  sendJSON(res, 200, {
    ok: true,
    preview: {
      recipientName: found.recipient.name,
      recipientEmail: found.recipient.email,
      subject: built.subject,
      body: built.text,
      charge: built.charge,
      configured: st.configured,
      providerLabel: st.label,
      senderEmail: (settings && settings.email_sender) || DEFAULT_BUSINESS_EMAIL,
    },
  });
});
route('POST', '/api/admin/charge-email/send', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (b.confirm !== true) return sendError(res, 400, 'Confirme o envio para continuar. Nenhum e-mail foi enviado.');
  const settings = await getAppSettings();
  const st = emailProviderState(settings);
  if (!st.configured) return sendError(res, 400, emailNotConfiguredMessage(settings, 'antes de enviar a cobrança'));
  const found = await chargeEmailRecipient(b);
  if (found.error) return sendError(res, found.status || 400, found.error);
  if ((await emailSentToday()) >= EMAIL_DAILY_LIMIT) {
    return sendError(res, 400, `Limite diário de segurança atingido (${EMAIL_DAILY_LIMIT} e-mails/dia). Tente amanhã. Nenhum e-mail foi enviado.`);
  }
  const built = await buildChargeEmail(found.recipient, { loanId: found.loanId });
  if (built.error) return sendError(res, 400, built.error);
  const result = await sendNotificationEmail({
    to: found.recipient.email, subject: built.subject, text: built.text, html: built.html, attachments: built.attachments,
  });
  const status = await logChargeEmail({
    batchId: newToken().slice(0, 16), templateId: 'cobranca-pix', templateTitle: 'Cobrança com Pix',
    targetType: 'manual-charge', recipient: found.recipient, subject: built.subject, result, adminId: a.admin.id,
  });
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('charge_email_send', a.admin.id, built.charge.loanId, built.charge.amount,
      `Administrador enviou cobrança com Pix por e-mail para ${found.recipient.name} (${found.recipient.email}): ${fmtBRL(built.charge.amount)}, ${built.charge.grouped ? 'parcelas ' + built.charge.installments.join(' a ') : 'parcela ' + built.charge.installments[0]} — ${status === 'sent' ? 'enviado' : 'falhou: ' + ((result && result.error) || 'provedor não confirmou')}.`, nowISO());
  if (status !== 'sent') {
    return sendError(res, 400, `Não foi possível enviar a cobrança pelo ${st.label}. ${(result && result.error) || 'Confira a configuração em Minha conta.'} A falha ficou registrada em Últimos envios.`);
  }
  sendJSON(res, 200, { ok: true, sentTo: found.recipient.email, charge: built.charge, providerLabel: st.label });
});

// Disparo automático: com o interruptor ligado, o servidor verifica de
// hora em hora (timer interno, sem cron externo) quem tem parcela
// vencendo hoje ou vencida e envia no máximo 1 cobrança por cliente
// por dia (tentativa registrada conta, para não repetir em caso de
// falha do provedor no mesmo dia), respeitando o limite diário.
let autoChargeEmailRunning = false;
async function autoChargeEmailStatus() {
  const s = await getAppSettings();
  let lastReport = null;
  try { lastReport = s && s.auto_charge_email_last_report ? JSON.parse(s.auto_charge_email_last_report) : null; } catch {}
  const recent = await db.prepare(`SELECT recipient_name, recipient_email, subject, status, error_message, created_at
    FROM email_send_log WHERE target_type = 'auto-charge' ORDER BY id DESC LIMIT 10`).all();
  return {
    enabled: !!(s && Number(s.auto_charge_email_enabled) === 1),
    lastRunAt: (s && s.auto_charge_email_last_run_at) || null,
    lastReport,
    recentAutoSends: recent.map((x) => ({
      recipientName: x.recipient_name, recipientEmail: x.recipient_email, subject: x.subject,
      status: x.status, errorMessage: x.error_message || null, createdAt: x.created_at,
    })),
  };
}
async function runAutoChargeEmails(source = 'timer') {
  if (autoChargeEmailRunning) return { skipped: 'already-running' };
  autoChargeEmailRunning = true;
  try {
    await ensureInit();
    const settings = await getAppSettings();
    if (!settings || Number(settings.auto_charge_email_enabled) !== 1) {
      return { skipped: 'disabled' };
    }
    const st = emailProviderState(settings);
    const report = {
      source, checkedAt: nowISO(), eligible: 0, sent: 0, failed: 0,
      skippedNoEmail: 0, skippedAlreadyToday: 0, skippedDailyLimit: 0, errors: [],
    };
    if (!st.configured) {
      report.errors.push({ name: 'Provedor de e-mail', error: emailNotConfiguredMessage(settings) });
    } else {
      const recipients = await emailRecipients();
      const byCpf = new Map(recipients.map((r) => [r.cpf, r]));
      const loans = await db.prepare("SELECT * FROM loans WHERE status = 'active' ORDER BY id ASC").all();
      const dueCpfs = new Set();
      for (const loan of loans) {
        const open = await earliestOpenInstallment(loan.client_cpf, loan.id);
        if (open && open.dueDate <= todayStr()) dueCpfs.add(digits(loan.client_cpf));
      }
      report.eligible = dueCpfs.size;
      const batchId = newToken().slice(0, 16);
      for (const cpf of dueCpfs) {
        const recipient = byCpf.get(cpf);
        if (!recipient || !recipient.email || !validEmail(recipient.email) || recipient.email === 'agoraemprestimo@yahoo.com') { report.skippedNoEmail++; continue; }
        // Diego (27/12/2026): notificação de hora em hora enquanto
        // estiver vencida — só pula se já cobrou na última hora.
        const already = await db.prepare(`SELECT id FROM email_send_log
          WHERE target_type = 'auto-charge' AND recipient_cpf = ? AND status = 'sent'
          AND created_at >= ? LIMIT 1`).get(cpf, new Date(Date.now() - 5 * 60 * 1000).toISOString());
        if (already) { report.skippedAlreadyToday++; continue; }
        if ((await emailSentToday()) >= EMAIL_DAILY_LIMIT) { report.skippedDailyLimit++; continue; }
        const built = await buildChargeEmail(recipient, {});
        if (built.error) {
          report.failed++;
          report.errors.push({ name: recipient.name, error: built.error });
          await logChargeEmail({
            batchId, templateId: 'cobranca-pix-automatica', templateTitle: 'Cobrança automática com Pix',
            targetType: 'auto-charge', recipient, subject: 'Cobrança com Pix — Agora Empréstimos',
            result: { ok: false, error: built.error }, adminId: null,
          });
          continue;
        }
        const result = await sendNotificationEmail({
          to: recipient.email, subject: built.subject, text: built.text, html: built.html, attachments: built.attachments,
        });
        const status = await logChargeEmail({
          batchId, templateId: 'cobranca-pix-automatica', templateTitle: 'Cobrança automática com Pix',
          targetType: 'auto-charge', recipient, subject: built.subject, result, adminId: null,
        });
        if (status === 'sent') report.sent++;
        else {
          report.failed++;
          report.errors.push({ name: recipient.name, error: (result && result.error) || 'O provedor não confirmou o envio' });
        }
      }
    }
    report.errors = report.errors.slice(0, 10);
    await db.prepare(`INSERT INTO app_settings (id, auto_charge_email_last_run_at, auto_charge_email_last_report, updated_at)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET auto_charge_email_last_run_at = excluded.auto_charge_email_last_run_at,
      auto_charge_email_last_report = excluded.auto_charge_email_last_report, updated_at = excluded.updated_at`)
      .run(report.checkedAt, JSON.stringify(report), nowISO());
    return report;
  } finally {
    autoChargeEmailRunning = false;
  }
}
route('GET', '/api/admin/auto-charge-email', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, { ok: true, autoCharge: await autoChargeEmailStatus() });
});
route('POST', '/api/admin/auto-charge-email', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  // Sessão de administrador autenticada basta (mesma regra do provedor).
  const enabled = b.enabled === true;
  await db.prepare(`INSERT INTO app_settings (id, auto_charge_email_enabled, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET auto_charge_email_enabled = excluded.auto_charge_email_enabled,
    updated_at = excluded.updated_at`)
    .run(enabled ? 1 : 0, nowISO());
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(enabled ? 'auto_charge_email_enabled' : 'auto_charge_email_disabled', a.admin.id, null, null,
      `Administrador ${enabled ? 'ligou' : 'desligou'} a cobrança automática por e-mail com Pix (máximo de 1 por cliente por dia, para parcela vencendo hoje ou vencida).`, nowISO());
  sendJSON(res, 200, { ok: true, autoCharge: await autoChargeEmailStatus() });
});
route('POST', '/api/admin/auto-charge-email/run', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const status = await autoChargeEmailStatus();
  if (!status.enabled) {
    return sendError(res, 400, 'A cobrança automática está desligada. Ligue o interruptor (com sua senha) antes de disparar.');
  }
  const report = await runAutoChargeEmails('manual-run');
  sendJSON(res, 200, { ok: true, report, autoCharge: await autoChargeEmailStatus() });
});

// ---- Notificações diretas no navegador/aplicativo (Web Push)
// Avisos que chegam no celular/computador mesmo com o site fechado, nos
// mesmos eventos do e-mail: o administrador recebe novo pedido (formulário
// e chat), pedido de devolução, pagamento confirmado e aceite/recusa de
// contraproposta; o cliente recebe pedido recebido, aprovação,
// contraproposta, recusa e pagamento confirmado. Implementado só com o
// crypto nativo do Node (VAPID ES256 + criptografia aes128gcm, RFC 8291),
// sem dependência nova. O par de chaves VAPID é gerado na primeira
// utilização e guardado em app_settings; a chave privada nunca é exposta
// em nenhuma resposta. Falha de push nunca trava o fluxo principal e
// assinatura vencida (404/410 do serviço de push) é removida sozinha.
function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s) {
  return Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}
async function getVapidKeys() {
  const s = await getAppSettings();
  if (s && s.vapid_public_key && s.vapid_private_key) {
    return { publicKey: s.vapid_public_key, privateKey: s.vapid_private_key };
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pubRaw = Buffer.concat([Buffer.from([0x04]), b64urlDecode(jwk.x), b64urlDecode(jwk.y)]);
  // COALESCE: se duas requisições gerarem ao mesmo tempo, vale o par que
  // foi gravado primeiro (trocar a chave invalidaria as assinaturas).
  await db.prepare(`INSERT INTO app_settings (id, vapid_public_key, vapid_private_key, updated_at)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      vapid_public_key = COALESCE(app_settings.vapid_public_key, excluded.vapid_public_key),
      vapid_private_key = COALESCE(app_settings.vapid_private_key, excluded.vapid_private_key),
      updated_at = excluded.updated_at`)
    .run(b64urlEncode(pubRaw), jwk.d, nowISO());
  const stored = await getAppSettings();
  return { publicKey: stored.vapid_public_key, privateKey: stored.vapid_private_key };
}
function vapidAuthorization(endpoint, keys) {
  const aud = new URL(endpoint).origin;
  const pubRaw = b64urlDecode(keys.publicKey);
  const header = b64urlEncode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64urlEncode(Buffer.from(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: 'mailto:' + DEFAULT_BUSINESS_EMAIL,
  })));
  const signingInput = `${header}.${payload}`;
  const privateKeyObject = crypto.createPrivateKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: b64urlEncode(pubRaw.subarray(1, 33)),
      y: b64urlEncode(pubRaw.subarray(33, 65)),
      d: keys.privateKey,
    },
    format: 'jwk',
  });
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKeyObject, dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${signingInput}.${b64urlEncode(signature)}, k=${keys.publicKey}`;
}
// Criptografa o conteúdo para o aparelho assinante (RFC 8291, aes128gcm):
// só o navegador daquele aparelho consegue ler a notificação.
function encryptPushPayload(subscription, payload) {
  const uaPublic = b64urlDecode(subscription.p256dh);
  const authSecret = b64urlDecode(subscription.auth);
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync(
    'sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync(
    'sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));
  const recordSize = 4096;
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header[20] = asPublic.length;
  const plaintext = Buffer.concat([payload, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([header, asPublic, ciphertext]);
}
async function sendPushToSubscription(subscription, payloadObject, keys) {
  const payload = Buffer.from(JSON.stringify(payloadObject), 'utf8');
  const body = encryptPushPayload(subscription, payload);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidAuthorization(subscription.endpoint, keys),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '86400',
        Urgency: 'high',
      },
      body,
      signal: ctrl.signal,
    });
    if (res.status === 404 || res.status === 410) {
      // Assinatura vencida/cancelada no aparelho: remove para não tentar
      // de novo a cada evento.
      await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(subscription.endpoint);
      return { ok: false, gone: true };
    }
    return { ok: res.ok, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}
// Envia para todos os aparelhos assinados de um papel (administrador: todos
// os aparelhos dele; cliente: só os da conta dele). Nunca lança exceção.
async function notifyPush(role, accountId, title, body, url) {
  try {
    const subs = role === 'admin'
      ? await db.prepare("SELECT * FROM push_subscriptions WHERE role = 'admin'").all()
      : await db.prepare("SELECT * FROM push_subscriptions WHERE role = 'client' AND account_id = ?").all(accountId);
    if (!subs.length) return { ok: false, skipped: true };
    const keys = await getVapidKeys();
    const payload = { title, body, url: url || '/', tag: 'agora-emprestimos' };
    const results = await Promise.all(subs.map(async (sub) => {
      try { return await sendPushToSubscription(sub, payload, keys); }
      catch (e) {
        console.error('Notificação push falhou:', (e && e.message) || 'erro desconhecido');
        return { ok: false };
      }
    }));
    return { ok: results.some((r) => r.ok), sent: results.filter((r) => r.ok).length };
  } catch (e) {
    console.error('Notificação push falhou:', (e && e.message) || 'erro desconhecido');
    return { ok: false };
  }
}
function notifyAdminPush(title, body) {
  return notifyPush('admin', null, title, body, '/');
}
async function notifyClientPush(accountId, title, body) {
  if (!accountId) return { ok: false, skipped: true };
  return notifyPush('client', accountId, title, body, '/');
}
// Conta do cliente dono de um pedido/empréstimo, para o push chegar só
// nos aparelhos dele. Sem conta, não avisa (o e-mail continua valendo).
async function clientAccountIdFor(record) {
  try {
    if (record && record.client_account_id) return record.client_account_id;
    if (record && record.cpf) {
      const acc = await db.prepare('SELECT id FROM client_accounts WHERE cpf = ?').get(record.cpf);
      if (acc) return acc.id;
    }
    if (record && record.client_cpf) {
      const acc = await db.prepare('SELECT id FROM client_accounts WHERE cpf = ?').get(record.client_cpf);
      if (acc) return acc.id;
    }
    if (record && record.email) {
      const acc = await db.prepare('SELECT id FROM client_accounts WHERE email = ?').get(String(record.email).toLowerCase());
      if (acc) return acc.id;
    }
    return null;
  } catch {
    return null;
  }
}
async function notifyClientPushFor(record, title, body) {
  return notifyClientPush(await clientAccountIdFor(record), title, body);
}

route('GET', '/api/push/public-key', async (req, res) => {
  const s = await requireRole(req, res, null); if (!s) return;
  const keys = await getVapidKeys();
  // Só a chave pública sai daqui — a privada nunca é exposta.
  sendJSON(res, 200, { ok: true, publicKey: keys.publicKey });
});
route('GET', '/api/push/status', async (req, res) => {
  const s = await requireRole(req, res, null); if (!s) return;
  const row = await db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE role = ? AND account_id = ?')
    .get(s.role, s.account_id);
  sendJSON(res, 200, { ok: true, devices: row ? row.n : 0 });
});
route('POST', '/api/push/subscribe', async (req, res) => {
  const s = await requireRole(req, res, null); if (!s) return;
  const b = await readBody(req);
  const sub = b.subscription || b;
  const endpoint = String((sub && sub.endpoint) || '').trim();
  const p256dh = String((sub && sub.keys && sub.keys.p256dh) || '').trim();
  const auth = String((sub && sub.keys && sub.keys.auth) || '').trim();
  let endpointUrl = null;
  try { endpointUrl = new URL(endpoint); } catch {}
  const isLocalTest = endpointUrl && (endpointUrl.hostname === '127.0.0.1' || endpointUrl.hostname === 'localhost');
  if (!endpointUrl || (endpointUrl.protocol !== 'https:' && !isLocalTest)
    || b64urlDecode(p256dh).length !== 65 || b64urlDecode(auth).length < 16) {
    return sendError(res, 400, 'Assinatura de notificação inválida. Tente ativar de novo neste aparelho.');
  }
  await getVapidKeys();
  await db.prepare(`INSERT INTO push_subscriptions (role, account_id, endpoint, p256dh, auth, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET role = excluded.role, account_id = excluded.account_id,
    p256dh = excluded.p256dh, auth = excluded.auth, updated_at = excluded.updated_at`)
    .run(s.role, s.account_id, endpoint, p256dh, auth, nowISO(), nowISO());
  sendJSON(res, 200, { ok: true });
});
route('POST', '/api/push/unsubscribe', async (req, res) => {
  const s = await requireRole(req, res, null); if (!s) return;
  const b = await readBody(req);
  const endpoint = String(b.endpoint || '').trim();
  if (endpoint) {
    await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND role = ? AND account_id = ?')
      .run(endpoint, s.role, s.account_id);
  }
  sendJSON(res, 200, { ok: true });
});
route('POST', '/api/push/test', async (req, res) => {
  const s = await requireRole(req, res, null); if (!s) return;
  const row = await db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE role = ? AND account_id = ?')
    .get(s.role, s.account_id);
  if (!row || !row.n) {
    return sendError(res, 400, 'Nenhum aparelho com notificações ativadas. Toque em "Ativar notificações neste aparelho" primeiro.');
  }
  const r = s.role === 'admin'
    ? await notifyAdminPush('Notificação de teste — Agora Empréstimos', 'As notificações diretas estão funcionando neste aparelho.')
    : await notifyClientPush(s.account_id, 'Notificação de teste — Agora Empréstimos', 'As notificações diretas estão funcionando neste aparelho.');
  if (!r.ok) return sendError(res, 400, 'Não foi possível enviar a notificação de teste. Confira a permissão de notificações do navegador/aplicativo.');
  sendJSON(res, 200, { ok: true, sent: r.sent || 1 });
});

// Resumo ao vivo do painel do administrador (polling a cada 10s):
// só contadores, totais e marcadores de novidade — sem listas nem dados
// do cliente, e somente leitura (não gera cobrança nem envio; as
// sincronizações do Asaas continuam manuais pelos botões). O campo
// `version` muda quando qualquer número muda, para o painel saber se
// precisa redesenhar a aba atual.
async function adminLiveSummary() {
  const count = async (sql, ...args) => (await db.prepare(sql).get(...args)).n;
  const appCounts = applicationCountsFromRows(
    await db.prepare('SELECT id, status, seen_by_admin, source FROM loan_applications').all());
  const counts = appCounts.counts;
  const pending = counts.pending;
  const unseenPending = appCounts.unseenPending;
  const unseenChatOrders = appCounts.unseenChatOrders;
  const pendingRefunds = await count("SELECT COUNT(*) AS n FROM refund_requests WHERE status = 'pending'");
  const pixParceladoPending = await count("SELECT COUNT(*) AS n FROM pix_parcelado_uses WHERE status = 'awaiting_approval'");
  const latest = { id: appCounts.latestApplicationId };
  // Empréstimos/parcelas: vencidas, a receber hoje e total em aberto.
  // Resumo enxuto (polling de 1 min): só escalares, sem listas nem
  // base64, e sem N+1 — pagamentos agrupados numa consulta só e
  // parcelas calculadas em memória (mesma regra de loanInstallments:
  // vencida = vencimento anterior a hoje com saldo em aberto).
  const activeLoans = await db.prepare(
    "SELECT id, total_to_pay, installment_amount, installments, start_date FROM loans WHERE status = 'active'").all();
  const paidByLoanInst = new Map();
  const paidByLoan = new Map();
  if (activeLoans.length) {
    const paidRows = await db.prepare(
      `SELECT loan_id, installment, SUM(amount - COALESCE(late_interest_amount, 0)) AS t FROM payments
       WHERE loan_id IN (${activeLoans.map(() => '?').join(',')}) GROUP BY loan_id, installment`)
      .all(...activeLoans.map((l) => l.id));
    for (const r of paidRows) {
      paidByLoanInst.set(`${r.loan_id}:${r.installment}`, round2(r.t));
      paidByLoan.set(r.loan_id, round2((paidByLoan.get(r.loan_id) || 0) + r.t));
    }
  }
  let overdueInstallments = 0, overdueAmount = 0, dueTodayAmount = 0, openAmount = 0;
  const today = todayStr();
  for (const loan of activeLoans) {
    openAmount += Math.max(0, round2(loan.total_to_pay - (paidByLoan.get(loan.id) || 0)));
    for (let i = 1; i <= loan.installments; i++) {
      const remaining = round2(loan.installment_amount - (paidByLoanInst.get(`${loan.id}:${i}`) || 0));
      if (remaining <= 0) continue;
      const due = addDays(loan.start_date, i - 1);
      if (due < today) {
        overdueInstallments++;
        const late = lateInterestFor(remaining, due, today);
        overdueAmount += late.updatedAmount;
        openAmount += late.lateInterest;
      } else if (due === today) dueTodayAmount += remaining;
    }
  }
  const receivedToday = round2((await db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE paid_at >= ?").get(todayStr() + 'T00:00:00')).t);
  // Caixa: saldo atual e movimento de hoje.
  const receivedMonth = round2((await db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE paid_at >= ?").get(todayStr().slice(0, 8) + '01T00:00:00')).t);
  const cashBalance = round2((await db.prepare("SELECT COALESCE(SUM(CASE WHEN type='in' THEN amount ELSE -amount END),0) AS t FROM cash_entries").get()).t);
  const cashTodayIn = round2((await db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM cash_entries WHERE type='in' AND date >= ?").get(todayStr())).t);
  const cashTodayOut = round2((await db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM cash_entries WHERE type='out' AND date >= ?").get(todayStr())).t);
  // Contratos aguardando assinatura.
  const pendingContracts = await count("SELECT COUNT(*) AS n FROM loan_contracts WHERE status = 'pending'");
  // Atendimento: conversas cuja última mensagem é do cliente (aguardando
  // retorno) + marcador da conversa mais recente para detectar mensagem nova.
  // Só o papel da última mensagem sai do banco (nunca o texto das
  // conversas): json_extract no próprio SQLite/libSQL.
  const chats = await db.prepare(`SELECT updated_at,
      CASE WHEN json_valid(messages) THEN json_extract(messages, '$[#-1].role') END AS last_role
    FROM support_chats`).all();
  let waitingChats = 0, latestSupportAt = '';
  for (const c of chats) {
    if (c.updated_at > latestSupportAt) latestSupportAt = c.updated_at;
    if (c.last_role === 'user') waitingChats++;
  }
  // Asaas: conexão e pendências (só leitura do banco local).
  const asaasSettings = await getAsaasSettings().catch(() => null);
  const pendingCharges = await count("SELECT COUNT(*) AS n FROM installment_charges WHERE provider = 'asaas' AND UPPER(COALESCE(provider_status,'PENDING')) IN ('PENDING','OVERDUE')");
  const overdueCharges = await count("SELECT COUNT(*) AS n FROM installment_charges WHERE provider = 'asaas' AND UPPER(COALESCE(provider_status,'')) = 'OVERDUE'");
  const failedTransfers = await count("SELECT COUNT(*) AS n FROM loan_transfers WHERE status = 'failed'");
  const pendingTransfers = await count("SELECT COUNT(*) AS n FROM loan_transfers WHERE status IN ('pending', 'pending_authorization')");
  const clients = await count('SELECT COUNT(*) AS n FROM clients');
  const latestPayment = await db.prepare('SELECT MAX(id) AS id FROM payments').get();
  const latestCash = await db.prepare('SELECT MAX(id) AS id FROM cash_entries').get();
  const latestRefund = await db.prepare('SELECT MAX(id) AS id FROM refund_requests').get();
  const summary = {
    ok: true,
    pending, unseenPending, unseenChatOrders, pendingRefunds, pixParceladoPending, counts,
    awaitingAcceptance: counts.awaitingAcceptance,
    latestApplicationId: latest && latest.id ? latest.id : 0,
    activeLoans: activeLoans.length,
    overdueInstallments, overdueAmount: round2(overdueAmount),
    dueTodayAmount: round2(dueTodayAmount), openAmount: round2(openAmount),
    receivedToday, receivedMonth, cashBalance, cashTodayIn, cashTodayOut,
    delinquencyRate: openAmount > 0 ? round2((overdueAmount / openAmount) * 100) : 0,
    pendingContracts, waitingChats, supportChats: chats.length, latestSupportAt,
    asaasConnected: !!(asaasSettings && asaasSettings.api_key),
    asaasEnvironment: asaasSettings ? asaasSettings.environment : null,
    pendingCharges, overdueCharges, failedTransfers, pendingTransfers,
    clients,
    latestPaymentId: latestPayment && latestPayment.id ? latestPayment.id : 0,
    latestCashEntryId: latestCash && latestCash.id ? latestCash.id : 0,
    latestRefundId: latestRefund && latestRefund.id ? latestRefund.id : 0,
    updatedAt: nowISO(),
  };
  summary.version = [
    summary.pending, summary.unseenPending, summary.awaitingAcceptance, summary.counts.total,
    summary.latestApplicationId, summary.pendingRefunds, summary.latestRefundId, summary.pixParceladoPending,
    summary.activeLoans, summary.overdueInstallments, summary.overdueAmount,
    summary.dueTodayAmount, summary.openAmount, summary.receivedToday,
    summary.cashBalance, summary.latestCashEntryId, summary.latestPaymentId,
    summary.pendingContracts, summary.waitingChats, summary.latestSupportAt,
    summary.pendingCharges, summary.overdueCharges, summary.failedTransfers,
    summary.pendingTransfers, summary.clients, summary.asaasConnected ? 1 : 0,
  ].join('|');
  return summary;
}
route('GET', '/api/admin/badges', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, await adminLiveSummary());
});
route('GET', '/api/admin/negativados', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const loans = await db.prepare("SELECT * FROM loans WHERE status = 'active' ORDER BY id ASC").all();
  const out = [];
  for (const loan of loans) {
    const inst = await loanInstallments(loan);
    const bad = inst.filter((x) => x.status === 'overdue' && x.remaining > 0.005 && x.daysOverdue > 1);
    if (!bad.length) continue;
    const acc = await db.prepare('SELECT name, email, phone FROM client_accounts WHERE cpf = ?').get(loan.client_cpf);
    out.push({ cpf: loan.client_cpf, name: (acc && acc.name) || loan.client_name || '', email: (acc && acc.email) || '', phone: (acc && acc.phone) || '', loanId: loan.id, maxDaysOverdue: Math.max(...bad.map((x) => x.daysOverdue)), overdueUpdated: round2(bad.reduce((x, y) => x + y.updatedAmount, 0)), installments: bad.map((x) => ({ installment: x.installment, dueDate: x.dueDate, daysOverdue: x.daysOverdue, updatedAmount: x.updatedAmount })) });
  }
  sendJSON(res, 200, { ok: true, negativados: out });
});
route('GET', '/api/admin/live-summary', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, await adminLiveSummary());
});

route('POST', '/api/update-admin-account', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (b.newPassword) {
    if (hashPassword(b.currentPassword || '', a.admin.salt) !== a.admin.password_hash) return sendError(res, 401, 'Senha atual não confere.');
    if (b.newPassword.length < 6) return sendError(res, 400, 'A nova senha precisa ter pelo menos 6 caracteres.');
    const salt = newSalt();
    await db.prepare('UPDATE admin_accounts SET password_hash = ?, salt = ? WHERE id = ?')
      .run(hashPassword(b.newPassword, salt), salt, a.admin.id);
  }
  await db.prepare('UPDATE admin_accounts SET name = ?, email = ?, cpf = ? WHERE id = ?')
    .run(b.name || a.admin.name, (b.email || a.admin.email).toLowerCase(), digits(b.cpf || a.admin.cpf), a.admin.id);
  sendJSON(res, 200, { ok: true });
});

// ---- Asaas (admin)
function maskKey(key) { return '••••••••' + String(key || '').slice(-4); }
async function asaasPublicSettings() {
  const s = await getAsaasSettings();
  if (!s) return { configured: false, environment: 'sandbox', accountCpf: '', accountName: null, maskedKey: null, lastCheckedAt: null };
  return {
    configured: true, environment: s.environment, accountCpf: s.account_cpf,
    accountName: s.account_name || null, maskedKey: maskKey(s.api_key), lastCheckedAt: s.last_checked_at || null,
  };
}

route('GET', '/api/asaas-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, { ok: true, settings: await asaasPublicSettings() });
});

route('POST', '/api/asaas-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (hashPassword(b.adminPassword || '', a.admin.salt) !== a.admin.password_hash) {
    return sendError(res, 401, 'Senha do administrador não confere.');
  }
  const accountCpf = digits(b.accountCpf);
  const environment = b.environment === 'production' ? 'production' : 'sandbox';
  const apiKey = String(b.apiKey || '').trim();
  if (accountCpf.length !== 11 || !apiKey || apiKey.length < 10) {
    return sendError(res, 400, 'Informe o CPF do titular e a chave de API do Asaas.');
  }
  const candidate = { environment, api_key: apiKey, account_cpf: accountCpf };
  let accountName = null;
  try {
    const me = await asaasRequest(candidate, 'GET', '/myAccount');
    accountName = me.name || me.email || null;
  } catch (e) {
    return sendError(res, 400, `Não consegui validar a chave no Asaas: ${e.message}`);
  }
  await db.prepare(`INSERT INTO asaas_settings (id, account_cpf, environment, api_key, account_name, last_checked_at, created_at)
    VALUES (1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET account_cpf = excluded.account_cpf, environment = excluded.environment,
    api_key = excluded.api_key, account_name = excluded.account_name, last_checked_at = excluded.last_checked_at`)
    .run(accountCpf, environment, apiKey, accountName, nowISO(), nowISO());
  // Migra os clientes que já existiam para a área de clientes do Asaas.
  // É aguardado (await) de propósito: sem await, na Vercel serverless a
  // migração podia ser interrompida quando a resposta era enviada, e os
  // clientes que já existiam nunca chegavam ao Asaas mesmo com a chave
  // configurada. O resultado da migração volta na resposta para o
  // administrador ver quantos foram e quantos falharam.
  let migration = { done: 0, failed: 0 };
  try { migration = await syncAllCustomers(); } catch (e) { migration = { done: 0, failed: 0, error: e.message }; }
  sendJSON(res, 200, { ok: true, settings: await asaasPublicSettings(), migration });
});

route('POST', '/api/test-asaas', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const s = await getAsaasSettings();
  if (!s || !s.api_key) return sendError(res, 400, 'Nenhuma chave do Asaas salva.');
  try {
    const me = await asaasRequest(s, 'GET', '/myAccount');
    await db.prepare('UPDATE asaas_settings SET account_name = ?, last_checked_at = ? WHERE id = 1')
      .run(me.name || me.email || null, nowISO());
    sendJSON(res, 200, { ok: true, settings: await asaasPublicSettings() });
  } catch (e) {
    sendError(res, 400, `Conexão com o Asaas falhou: ${e.message}`);
  }
});

route('POST', '/api/disconnect-asaas', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (hashPassword(b.adminPassword || '', a.admin.salt) !== a.admin.password_hash) {
    return sendError(res, 401, 'Senha do administrador não confere.');
  }
  await db.prepare('DELETE FROM asaas_settings WHERE id = 1').run();
  sendJSON(res, 200, { ok: true });
});

route('GET', '/api/asaas-charges', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const charges = await db.prepare(`SELECT ic.*, l.client_name AS clientName FROM installment_charges ic
    JOIN loans l ON l.id = ic.loan_id WHERE ic.provider = 'asaas' ORDER BY ic.id DESC`).all();
  sendJSON(res, 200, { ok: true, charges: charges.map((c) => ({ ...c, installments: chargeInstallments(c) })) });
});

route('GET', '/api/asaas-transfers', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, { ok: true, transfers: (await sentPaymentsRows()).map(transferPublic) });
});

// ---- Pagamentos enviados ao cliente (aba Enviados, só administrador)
route('GET', '/api/admin/sent-payments', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const url = new URL(req.url, 'http://localhost');
  const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
  const qDigits = digits(q);
  const statusFilter = String(url.searchParams.get('status') || '').trim();
  const all = (await sentPaymentsRows()).map(transferPublic);
  const monthStart = todayStr().slice(0, 8) + '01';
  const summary = {
    monthTotal: round2(all.filter((t) => t.status === 'done' && String(t.completedAt || t.createdAt).slice(0, 10) >= monthStart)
      .reduce((sum, t) => sum + Number(t.amount || 0), 0)),
    monthCount: all.filter((t) => t.status === 'done' && String(t.completedAt || t.createdAt).slice(0, 10) >= monthStart).length,
    pendingCount: all.filter((t) => t.status === 'pending').length,
    pendingTotal: round2(all.filter((t) => t.status === 'pending').reduce((sum, t) => sum + Number(t.amount || 0), 0)),
    failedCount: all.filter((t) => t.status === 'failed').length,
    doneCount: all.filter((t) => t.status === 'done').length,
    withoutReceipt: all.filter((t) => t.status === 'done' && !t.receiptUrl && !t.hasReceiptPhoto).length,
  };
  const transfers = all.filter((t) => {
    if (statusFilter && statusFilter !== 'all' && t.status !== statusFilter) return false;
    if (!q) return true;
    return String(t.clientName || '').toLowerCase().includes(q)
      || (qDigits && digits(t.clientCpf).includes(qDigits))
      || String(t.destination || '').toLowerCase().includes(q)
      || String(t.loanId) === q || String(t.id) === q
      || (t.applicationId && String(t.applicationId) === q);
  });
  sendJSON(res, 200, { ok: true, transfers, summary });
});

// Busca o comprovante automático de um envio antigo direto no Asaas
// (GET /transfers/:id) e guarda a transactionReceiptUrl + taxa.
route('POST', '/api/admin/sent-payments/:id/fetch-receipt', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const row = await db.prepare('SELECT * FROM loan_transfers WHERE id = ?').get(params.id);
  if (!row) return sendError(res, 404, 'Pagamento enviado não encontrado.');
  if (row.provider !== 'asaas' || !row.provider_transfer_id) {
    return sendError(res, 400, 'Este envio não foi feito pelo Asaas, então não há comprovante automático. Anexe a foto do comprovante Pix.');
  }
  const s = await getAsaasSettings();
  if (!s || !s.api_key) return sendError(res, 400, 'Asaas não conectado. Conecte a chave na aba Asaas para buscar o comprovante.');
  let t;
  try { t = await asaasRequest(s, 'GET', `/transfers/${row.provider_transfer_id}`); }
  catch (e) { return sendError(res, 400, `Não consegui consultar o envio no Asaas: ${e.message}`); }
  const updated = await applyAsaasTransferData(row.id, t);
  const pub = transferPublic(updated);
  sendJSON(res, 200, {
    ok: true, transfer: pub,
    message: pub.receiptUrl
      ? 'Comprovante do Asaas encontrado e guardado.'
      : 'O Asaas ainda não disponibilizou o comprovante deste envio. Anexe a foto do comprovante Pix ou tente de novo depois que o envio concluir.',
  });
});

// Foto do comprovante anexada manualmente (até 3 MB, imagem ou PDF).
route('POST', '/api/admin/sent-payments/:id/receipt-photo', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const row = await db.prepare(`SELECT lt.*, l.client_name AS clientName FROM loan_transfers lt
    JOIN loans l ON l.id = lt.loan_id WHERE lt.id = ?`).get(params.id);
  if (!row) return sendError(res, 404, 'Pagamento enviado não encontrado.');
  let photo;
  try { photo = saveUpload(b.photo, 'Foto do comprovante Pix', { allowPdf: true }); }
  catch (e) { return sendError(res, 400, e.message); }
  if (!photo) return sendError(res, 400, 'Escolha a foto do comprovante Pix (imagem ou PDF de até 3 MB).');
  await db.prepare(`UPDATE loan_transfers SET receipt_photo_data = ?, receipt_photo_filename = ?,
      receipt_photo_mimetype = ?, receipt_photo_at = ? WHERE id = ?`)
    .run(photo.data, photo.filename, photo.mimetype, nowISO(), row.id);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(row.receipt_photo_data ? 'sent_payment_receipt_photo_replaced' : 'sent_payment_receipt_photo_attached',
      a.admin.id, row.loan_id, row.amount,
      `Foto do comprovante Pix ${row.receipt_photo_data ? 'trocada' : 'anexada'} no pagamento enviado #${row.id} (${fmtBRL(row.amount)} para ${row.clientName}, empréstimo #${row.loan_id}). Arquivo: ${photo.filename}.`, nowISO());
  const updated = await db.prepare(`SELECT lt.*, l.client_name AS clientName, l.client_cpf AS clientCpf
    FROM loan_transfers lt JOIN loans l ON l.id = lt.loan_id WHERE lt.id = ?`).get(row.id);
  sendJSON(res, 200, { ok: true, transfer: transferPublic(updated) });
});
route('DELETE', '/api/admin/sent-payments/:id/receipt-photo', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const row = await db.prepare(`SELECT lt.*, l.client_name AS clientName FROM loan_transfers lt
    JOIN loans l ON l.id = lt.loan_id WHERE lt.id = ?`).get(params.id);
  if (!row) return sendError(res, 404, 'Pagamento enviado não encontrado.');
  if (!row.receipt_photo_data) return sendError(res, 400, 'Este pagamento não tem foto de comprovante anexada.');
  await db.prepare(`UPDATE loan_transfers SET receipt_photo_data = NULL, receipt_photo_filename = NULL,
      receipt_photo_mimetype = NULL, receipt_photo_at = NULL WHERE id = ?`).run(row.id);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('sent_payment_receipt_photo_removed', a.admin.id, row.loan_id, row.amount,
      `Foto do comprovante Pix removida do pagamento enviado #${row.id} (${fmtBRL(row.amount)} para ${row.clientName}, empréstimo #${row.loan_id}).`, nowISO());
  const updated = await db.prepare(`SELECT lt.*, l.client_name AS clientName, l.client_cpf AS clientCpf
    FROM loan_transfers lt JOIN loans l ON l.id = lt.loan_id WHERE lt.id = ?`).get(row.id);
  sendJSON(res, 200, { ok: true, transfer: transferPublic(updated) });
});
route('GET', '/api/admin/sent-payments/:id/receipt-photo', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const row = await db.prepare('SELECT * FROM loan_transfers WHERE id = ?').get(params.id);
  if (!row || !row.receipt_photo_data) return sendError(res, 404, 'Nenhuma foto de comprovante anexada neste pagamento.');
  sendFile(res, row.receipt_photo_data, row.receipt_photo_mimetype, row.receipt_photo_filename || 'comprovante-pix');
});

route('POST', '/api/send-transfer', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(b.loanId);
  if (!loan) return sendError(res, 404, 'Empréstimo não encontrado.');
  if (loan.status === 'cancelled') return sendError(res, 400, 'Este empréstimo está cancelado e não deve receber novo envio.');
  const transfers = await db.prepare('SELECT * FROM loan_transfers WHERE loan_id = ? ORDER BY id DESC').all(loan.id);
  if (transfers.some((t) => t.status === 'done' || ['DONE', 'CONFIRMED', 'COMPLETED'].includes(String(t.provider_status || '').toUpperCase()))) {
    return sendError(res, 400, 'Este envio já foi concluído. Não é permitido enviar de novo para não duplicar o pagamento ao cliente.');
  }
  if (transfers.some((t) => t.provider === 'asaas' && t.provider_transfer_id && ['PENDING', 'PROCESSING'].includes(String(t.provider_status || '').toUpperCase()))) {
    return sendError(res, 400, 'Este envio já está em processamento no Asaas. Sincronize os envios antes de tentar de novo para não duplicar o pagamento.');
  }
  const app = await db.prepare('SELECT * FROM loan_applications WHERE loan_id = ? ORDER BY id DESC LIMIT 1').get(loan.id)
    || { id: null, pix_key: '' };
  const r = await attemptDisbursement(loan, app);
  if (r.ok) return sendJSON(res, 200, { ok: true, ...r });
  sendError(res, 400, r.error || 'Não foi possível enviar pelo Asaas.');
});

route('POST', '/api/sync-asaas-payments', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const s = await getAsaasSettings();
  if (!s || !s.api_key) return sendError(res, 400, 'Asaas não conectado.');
  const pending = await db.prepare("SELECT * FROM installment_charges WHERE provider = 'asaas' AND provider_status IN ('PENDING','OVERDUE')").all();
  let done = 0;
  const emailNotifications = [];
  for (const ch of pending) {
    try {
      const pay = await asaasRequest(s, 'GET', `/payments/${ch.provider_payment_id}`);
      const status = (pay.status || '').toUpperCase();
      if (status === 'RECEIVED' || status === 'CONFIRMED' || status === 'RECEIVED_IN_CASH') {
        await db.prepare('UPDATE installment_charges SET provider_status = ? WHERE id = ?').run(status, ch.id);
        const loan = await db.prepare('SELECT * FROM loans WHERE id = ?').get(ch.loan_id);
        // Distribui o valor recebido entre as parcelas cobertas pela
        // cobrança (agrupada ou única): um registro de pagamento por
        // parcela, só do saldo que ainda faltava em cada uma.
        const covered = chargeInstallments(ch);
        let toDistribute = round2(ch.amount);
        let insertedTotal = 0;
        const paidNow = [];
        let lateInsertedTotal = 0;
        if (loan) {
          for (const inst of covered) {
            if (toDistribute <= 0.005) break;
            const already = (await db.prepare('SELECT COALESCE(SUM(amount - COALESCE(late_interest_amount, 0)),0) AS total FROM payments WHERE loan_id = ? AND installment = ?').get(ch.loan_id, inst)).total;
            const remaining = round2(loan.installment_amount - already);
            if (remaining <= 0.005) continue;
            // A cobrança já nasceu com o valor atualizado do dia da
            // geração (saldo + juros de atraso): distribui até esse
            // total por parcela e registra quanto foi juros.
            const late = lateInterestFor(remaining, addDays(loan.start_date, inst - 1), todayStr());
            const part = round2(Math.min(late.updatedAmount, toDistribute));
            const latePart = round2(Math.max(0, Math.min(late.lateInterest, part - remaining)));
            const payMethod = ch.method === 'boleto' ? 'Boleto' : 'Pix';
            await db.prepare("INSERT INTO payments (loan_id, installment, amount, method, paid_at, created_at, late_interest_amount) VALUES (?, ?, ?, ?, ?, ?, ?)")
              .run(ch.loan_id, inst, part, payMethod, nowISO(), nowISO(), latePart);
            toDistribute = round2(toDistribute - part);
            insertedTotal = round2(insertedTotal + part);
            lateInsertedTotal = round2(lateInsertedTotal + latePart);
            paidNow.push(inst);
          }
        }
        if (insertedTotal > 0) {
          const payMethod = ch.method === 'boleto' ? 'Boleto' : 'Pix';
          const label = installmentsLabel(paidNow);
          await db.prepare("INSERT INTO cash_entries (type, amount, method, description, date, loan_id, created_at) VALUES ('in', ?, ?, ?, ?, ?, ?)")
            .run(insertedTotal, payMethod,
              `${payMethod} recebido (Asaas) — ${label}${lateInsertedTotal > 0 ? ` (inclui ${fmtBRL(lateInsertedTotal)} de juros de atraso)` : ''}`,
              todayStr(), ch.loan_id, nowISO());
          const after = await loanSummary(loan);
          if (after.remaining <= 0) await db.prepare("UPDATE loans SET status = 'paid' WHERE id = ?").run(ch.loan_id);
          // Baixa nova vinda do Asaas: avisa o cliente e o administrador.
          // Só neste ramo (pagamento ainda não existia), para não duplicar
          // avisos em sincronizações repetidas.
          const clientEmail = await clientEmailForLoan(loan);
          if (clientEmail) {
            emailNotifications.push(notificationEmail(clientEmail, after.remaining <= 0 ? 'Empréstimo quitado — Agora Empréstimos' : 'Pagamento confirmado — Agora Empréstimos', [
              `Olá, ${loan.client_name}!`,
              paidNow.length > 1
                ? `Confirmamos o pagamento via ${payMethod} de ${fmtBRL(insertedTotal)} referente às ${label} de ${loan.installments} do seu empréstimo.`
                : `Confirmamos o pagamento via ${payMethod} de ${fmtBRL(insertedTotal)} referente à parcela ${paidNow[0]} de ${loan.installments} do seu empréstimo.`,
              after.remaining <= 0
                ? 'Seu empréstimo está totalmente quitado. Obrigado! Você já pode solicitar um novo empréstimo pelo site, sempre sob análise de crédito.'
                : `Saldo restante do empréstimo: ${fmtBRL(after.remaining)}. Acompanhe as próximas parcelas pelo site.`,
            ]));
          }
          emailNotifications.push(notifyClientPushFor(loan, 'Pagamento confirmado', after.remaining <= 0
            ? `${paidNow.length > 1 ? `Parcelas ${paidNow[0]} a ${paidNow[paidNow.length - 1]}` : `Parcela ${paidNow[0]}`} de ${fmtBRL(insertedTotal)} confirmada via ${payMethod}. Empréstimo totalmente quitado!`
            : `${paidNow.length > 1 ? `Parcelas ${paidNow[0]} a ${paidNow[paidNow.length - 1]}` : `Parcela ${paidNow[0]}`} de ${fmtBRL(insertedTotal)} confirmada via ${payMethod}. Saldo restante: ${fmtBRL(after.remaining)}.`));
          emailNotifications.push(notifyAdminPush('Pagamento recebido', `${loan.client_name} pagou ${fmtBRL(insertedTotal)} via ${payMethod} (${label} de ${loan.installments}).`));
          emailNotifications.push(notifyAdminByEmail(`Pagamento recebido — ${loan.client_name}`, [
            'Olá!',
            `Pagamento via ${payMethod} confirmado na sincronização com o Asaas: ${loan.client_name} pagou ${fmtBRL(insertedTotal)} (${label} de ${loan.installments} do empréstimo #${loan.id}).`,
            after.remaining <= 0
              ? 'O empréstimo ficou totalmente quitado.'
              : `Saldo restante do empréstimo: ${fmtBRL(after.remaining)}.`,
          ]));
        }
        done++;
      } else {
        await db.prepare('UPDATE installment_charges SET provider_status = ? WHERE id = ?').run(status, ch.id);
      }
    } catch { /* mantém pendente para a próxima sincronização */ }
  }
  await Promise.all(emailNotifications);
  sendJSON(res, 200, { ok: true, checked: pending.length, done });
});

route('POST', '/api/sync-asaas-transfers', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const s = await getAsaasSettings();
  if (!s || !s.api_key) return sendError(res, 400, 'Asaas não conectado.');
  // Pendentes (inclui aguardando autorização) + concluídos ainda sem
  // comprovante automático: a sincronização guarda a
  // transactionReceiptUrl e a taxa de cada envio.
  const pending = await db.prepare(`SELECT * FROM loan_transfers WHERE provider = 'asaas'
    AND provider_transfer_id IS NOT NULL
    AND (status IN ('pending', 'pending_authorization') OR (status = 'done' AND receipt_url IS NULL))`).all();
  let done = 0, receipts = 0;
  for (const tr of pending) {
    try {
      const t = await asaasRequest(s, 'GET', `/transfers/${tr.provider_transfer_id}`);
      const wasDone = tr.status === 'done';
      const updated = await applyAsaasTransferData(tr.id, t);
      if (!wasDone && updated && updated.status === 'done') done++;
      if (!tr.receipt_url && updated && updated.receipt_url) receipts++;
    } catch { /* mantém pendente */ }
  }
  sendJSON(res, 200, { ok: true, checked: pending.length, done, receipts });
});

async function syncAllCustomers() {
  const rows = await db.prepare('SELECT * FROM clients').all();
  const accounts = await db.prepare('SELECT * FROM client_accounts').all();
  let done = 0, failed = 0;
  for (const c of rows) {
    const p = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(c.cpf);
    const r = await syncAsaasCustomer({
      name: c.name, cpf: c.cpf, email: c.email, phone: c.phone,
      address_cep: p && p.address_cep, address_street: p && p.address_street,
      address_number: p && p.address_number, address_neighborhood: p && p.address_neighborhood,
      address_city: p && p.address_city, address_state: p && p.address_state,
      pix_key: p && p.pix_key,
    });
    r.ok ? done++ : failed++;
  }
  for (const acc of accounts) {
    const p = await profileRow(acc.id);
    const r = await syncAsaasCustomer({
      name: acc.name, cpf: acc.cpf, email: acc.email, phone: acc.phone,
      address_cep: p && p.address_cep, address_street: p && p.address_street,
      address_number: p && p.address_number, address_neighborhood: p && p.address_neighborhood,
      address_city: p && p.address_city, address_state: p && p.address_state,
      pix_key: p && p.pix_key,
    });
    r.ok ? done++ : failed++;
  }
  return { done, failed };
}

// Visão consolidada de um cliente (cadastro, Asaas, inadimplência, histórico,
// totais e limite). Aceita o id do cliente (tabela clients) ou o CPF.
// Sem Asaas conectado, devolve os dados do app e marca o Asaas como
// "não conectado", sem falhar.
route('GET', '/api/admin/customers/:id/overview', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const raw = String(params.id || '');
  let cpf = digits(raw);
  if (/^\d+$/.test(raw) && raw.length < 11) {
    const c = await db.prepare('SELECT cpf FROM clients WHERE id = ?').get(Number(raw));
    if (c) cpf = c.cpf;
  }
  const ov = await buildCustomerOverview(cpf);
  if (!ov.found) return sendError(res, 404, 'Cliente não encontrado.');
  sendJSON(res, 200, ov);
});

route('GET', '/api/asaas-customers', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const settings = await getAsaasSettings();
  const out = [];
  const seen = new Set();
  const push = async (name, cpf, email, phone, city, state, hasAddress) => {
    const d = digits(cpf);
    if (!d || seen.has(d)) return;
    seen.add(d);
    const sync = await db.prepare('SELECT * FROM asaas_customer_syncs WHERE cpf = ?').get(d);
    const clientRow = await db.prepare('SELECT id FROM clients WHERE cpf = ?').get(d);
    out.push({
      name, cpf: d, email, phone, city, state, hasAddress: !!hasAddress,
      clientId: clientRow ? clientRow.id : null,
      status: sync ? sync.status : 'pending',
      asaasCustomerId: sync ? sync.asaas_customer_id : null,
      errorMessage: sync ? sync.error_message : 'Cadastro ainda não enviado para a área de clientes do Asaas. Use “Sincronizar todos” ou “Sincronizar” neste cliente.',
      syncedAt: sync ? sync.synced_at : null,
    });
  };
  for (const c of await db.prepare('SELECT * FROM clients').all()) {
    const p = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(c.cpf);
    await push(c.name, c.cpf, c.email, c.phone, p && p.address_city, p && p.address_state, p && p.address_cep);
  }
  for (const acc of await db.prepare('SELECT * FROM client_accounts').all()) {
    const p = await profileRow(acc.id);
    await push(acc.name, acc.cpf, acc.email, acc.phone, p && p.address_city, p && p.address_state, p && p.address_cep);
  }
  // Inadimplência de cada cliente (parcelas do app + cobranças OVERDUE do Asaas).
  for (const c of out) {
    try { c.delinquency = await computeDelinquency(c.cpf, settings); }
    catch { c.delinquency = { delinquent: false, overdueCount: 0, overdueTotal: 0, asaasOverdueCount: 0, asaasOverdueTotal: 0, oldestOverdueDate: null, overdueInstallments: [], asaasOverduePayments: [], asaasOverdueError: 'Não foi possível conferir a inadimplência.', asaasChecked: false }; }
  }
  sendJSON(res, 200, { ok: true, customers: out });
});

route('POST', '/api/sync-asaas-customer', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const cpf = digits(b.cpf);
  const c = await db.prepare('SELECT * FROM clients WHERE cpf = ?').get(cpf)
    || await db.prepare('SELECT * FROM client_accounts WHERE cpf = ?').get(cpf);
  if (!c) return sendError(res, 404, 'Cliente não encontrado.');
  const p = await db.prepare('SELECT * FROM loan_applications WHERE cpf = ? ORDER BY id DESC LIMIT 1').get(cpf)
    || (c.id && await profileRow(c.id));
  const r = await syncAsaasCustomer({
    name: c.name, cpf, email: c.email, phone: c.phone,
    birth_date: p && p.birth_date,
    address_cep: p && (p.address_cep || p.addressCep), address_street: p && (p.address_street || p.addressStreet),
    address_number: p && (p.address_number || p.addressNumber),
    address_neighborhood: p && (p.address_neighborhood || p.addressNeighborhood),
    address_city: p && (p.address_city || p.addressCity), address_state: p && (p.address_state || p.addressState),
    pix_key: p && (p.pix_key || p.pixKey),
  });
  sendJSON(res, 200, { ok: r.ok, ...r });
});

route('POST', '/api/sync-all-asaas-customers', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const r = await syncAllCustomers();
  sendJSON(res, 200, { ok: true, ...r });
});

// ------------------------------------------- consulta de crédito (Serasa via Asaas)
// POST /api/admin/credit-check {cpf} — faz a consulta no Serasa pelo Asaas
// e guarda o relatório. GET /api/admin/credit-check/:cpf — última consulta
// do CPF. POST /api/admin/credit-check/:id/result — o administrador registra
// o resultado depois de ler o PDF (negativado ou sem dívidas, nº de dívidas
// e valor total). GET /api/admin/credit-check/:id/download — baixa o PDF do
// relatório pelo Asaas (o PDF só fica disponível no dia da consulta).
route('POST', '/api/admin/credit-check', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const cpf = digits(b.cpf);
  if (cpf.length !== 11) return sendError(res, 400, 'Informe um CPF válido com 11 dígitos.');
  const settings = await getAsaasSettings();
  if (!settings || !settings.api_key) return sendError(res, 400, 'Asaas não conectado. Cole a chave de API do Asaas na aba Asaas para consultar o Serasa.');
  const now = nowISO();
  try {
    const { report, asaasCustomerId } = await runSerasaCreditCheck(settings, cpf);
    const details = JSON.stringify({ reportId: report.id || null, downloadUrl: report.downloadUrl || null, dateCreated: report.dateCreated || null });
    const ins = await db.prepare(`INSERT INTO credit_checks (cpf, asaas_customer_id, report_id, status, details, checked_at, checked_by_admin_id, created_at, updated_at)
      VALUES (?, ?, ?, 'consultado', ?, ?, ?, ?, ?)`)
      .run(cpf, asaasCustomerId, report.id || null, details, now, a.admin.id, now, now);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, NULL, ?, ?)')
      .run('credit_check', a.admin.id, `Consulta Serasa do CPF ${fmtCPF(cpf)} — relatório ${report.id || 'sem id'} em ${now}.`, now);
    const row = await db.prepare('SELECT * FROM credit_checks WHERE id = ?').get(Number(ins.lastInsertRowid));
    sendJSON(res, 200, { ok: true, check: creditCheckPublic(row) });
  } catch (e) {
    await db.prepare(`INSERT INTO credit_checks (cpf, status, error_message, checked_at, checked_by_admin_id, created_at, updated_at)
      VALUES (?, 'erro', ?, ?, ?, ?, ?)`)
      .run(cpf, e.message, now, a.admin.id, now, now);
    sendError(res, 400, `A consulta ao Serasa falhou: ${e.message} Se a conta ainda não tem a função "Consultas Serasa" liberada, solicite a liberação ao gerente de contas Asaas.`);
  }
});

route('GET', '/api/admin/credit-check/:cpf', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const settings = await getAsaasSettings();
  const sd = await getSerasaDirectSettings();
  const row = await latestCreditCheck(params.cpf);
  sendJSON(res, 200, { ok: true, check: creditCheckPublic(row), asaasConnected: !!(settings && settings.api_key), serasaDirectConfigured: !!(sd && sd.client_id && sd.client_secret) });
});

// ------------------------------------------- Serasa direto (Serasa Experian)
// GET /api/admin/serasa-direct-settings — se o Serasa direto está
// configurado (o segredo nunca volta para o navegador). POST — salva
// clientId, clientSecret, ambiente e a URL do endpoint de consulta
// (exige a senha do administrador, como a chave do Asaas).
// POST /api/admin/serasa-direct-settings/test — testa só o login OAuth
// (não faz consulta e não cobra nada). As credenciais chegam do
// consultor de vendas da Serasa após o contrato comercial.
route('GET', '/api/admin/serasa-direct-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  sendJSON(res, 200, { ok: true, settings: await serasaDirectPublicSettings() });
});

route('POST', '/api/admin/serasa-direct-settings', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  if (hashPassword(b.adminPassword || '', a.admin.salt) !== a.admin.password_hash) {
    return sendError(res, 401, 'Senha do administrador não confere.');
  }
  const clientId = String(b.clientId || '').trim();
  const clientSecret = String(b.clientSecret || '').trim();
  const environment = b.environment === 'producao' ? 'producao' : 'homologacao';
  const endpointUrl = String(b.endpointUrl || '').trim();
  if (!clientId || !clientSecret) {
    return sendError(res, 400, 'Informe o Client ID e o Client Secret do Serasa direto (enviados pelo consultor de vendas da Serasa).');
  }
  if (endpointUrl) {
    let u = null;
    try { u = new URL(endpointUrl); } catch {}
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) {
      return sendError(res, 400, 'A URL do endpoint de consulta é inválida (precisa começar com https://).');
    }
  }
  const now = nowISO();
  await db.prepare(`INSERT INTO serasa_direct_settings (id, client_id, client_secret, environment, endpoint_url, created_at, updated_at)
    VALUES (1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET client_id = excluded.client_id, client_secret = excluded.client_secret,
    environment = excluded.environment, endpoint_url = excluded.endpoint_url, updated_at = excluded.updated_at`)
    .run(clientId, clientSecret, environment, endpointUrl || null, now, now);
  sendJSON(res, 200, { ok: true, settings: await serasaDirectPublicSettings() });
});

route('POST', '/api/admin/serasa-direct-settings/test', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const s = await getSerasaDirectSettings();
  if (!s || !s.client_id || !s.client_secret) return sendError(res, 400, 'Serasa direto não configurado. Salve o Client ID e o Client Secret primeiro.');
  try {
    await serasaDirectToken(s);
    sendJSON(res, 200, { ok: true });
  } catch (e) {
    sendError(res, 400, `O login na Serasa falhou: ${e.message} Confira o Client ID, o Client Secret e o ambiente (Homologação ou Produção) com o consultor da Serasa.`);
  }
});

// POST /api/admin/credit-check/serasa-direct {cpf} — consulta o CPF no
// Serasa Experian direto (OAuth + endpoint configurável) e guarda o
// resultado na mesma tabela das consultas via Asaas, com
// provider='serasa-direct'. Se a resposta trouxer o resumo das dívidas
// (PEFIN/REFIN/protesto e score), o resultado já fica registrado; se
// não trouxer, a consulta fica como "aguardando leitura" e o
// administrador registra o resultado manualmente. Nunca bloqueia o
// pedido sozinha.
route('POST', '/api/admin/credit-check/serasa-direct', async (req, res) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const b = await readBody(req);
  const cpf = digits(b.cpf);
  if (cpf.length !== 11) return sendError(res, 400, 'Informe um CPF válido com 11 dígitos.');
  const settings = await getSerasaDirectSettings();
  if (!settings || !settings.client_id || !settings.client_secret) {
    return sendError(res, 400, 'Serasa direto não configurado. Salve o Client ID e o Client Secret nas configurações (aba Asaas → cartão "Serasa direto").');
  }
  const now = nowISO();
  try {
    const { data, parsed } = await runSerasaDirectCreditCheck(settings, cpf);
    const reportId = (data && (data.numero_proposta || data.proposalNumber || data.id)) || null;
    const details = JSON.stringify({ provider: 'serasa-direct', endpoint: String(settings.endpoint_url || ''), raw: data });
    const ins = await db.prepare(`INSERT INTO credit_checks (cpf, report_id, status, provider, negativado, debts_count, total_amount, score, details, checked_at, checked_by_admin_id, created_at, updated_at)
      VALUES (?, ?, 'consultado', 'serasa-direct', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(cpf, reportId ? String(reportId) : null,
        parsed.negativado === null ? null : (parsed.negativado ? 1 : 0),
        parsed.debtsCount, parsed.totalAmount === null ? null : round2(parsed.totalAmount), parsed.score,
        details, now, a.admin.id, now, now);
    await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, NULL, ?, ?)')
      .run('credit_check', a.admin.id, `Consulta Serasa direto do CPF ${fmtCPF(cpf)}${parsed.negativado === true ? ` — negativado, ${parsed.debtsCount} dívida(s), total ${fmtBRL(parsed.totalAmount || 0)}` : parsed.negativado === false ? ' — sem dívidas encontradas' : ' — aguardando leitura do resultado'} em ${now}.`, now);
    const row = await db.prepare('SELECT * FROM credit_checks WHERE id = ?').get(Number(ins.lastInsertRowid));
    sendJSON(res, 200, { ok: true, check: creditCheckPublic(row) });
  } catch (e) {
    await db.prepare(`INSERT INTO credit_checks (cpf, status, provider, error_message, checked_at, checked_by_admin_id, created_at, updated_at)
      VALUES (?, 'erro', 'serasa-direct', ?, ?, ?, ?, ?)`)
      .run(cpf, e.message, now, a.admin.id, now, now);
    sendError(res, 400, `A consulta ao Serasa direto falhou: ${e.message} Se as credenciais ou o endpoint estiverem errados, confira com o consultor da Serasa.`);
  }
});

route('POST', '/api/admin/credit-check/:id/result', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const row = await db.prepare('SELECT * FROM credit_checks WHERE id = ?').get(Number(params.id));
  if (!row) return sendError(res, 404, 'Consulta não encontrada.');
  const b = await readBody(req);
  if (typeof b.negativado !== 'boolean') return sendError(res, 400, 'Informe se o cliente está negativado (sim ou não).');
  let debtsCount = b.debtsCount === null || b.debtsCount === undefined || b.debtsCount === '' ? 0 : Math.floor(Number(b.debtsCount));
  let totalAmount = b.totalAmount === null || b.totalAmount === undefined || b.totalAmount === '' ? 0 : Number(b.totalAmount);
  if (!Number.isFinite(debtsCount) || debtsCount < 0) return sendError(res, 400, 'Informe o número de dívidas (0 ou mais).');
  if (!Number.isFinite(totalAmount) || totalAmount < 0) return sendError(res, 400, 'Informe o valor total das dívidas (0 ou mais).');
  if (!b.negativado) { debtsCount = 0; totalAmount = 0; }
  const now = nowISO();
  await db.prepare('UPDATE credit_checks SET negativado = ?, debts_count = ?, total_amount = ?, result_recorded_at = ?, updated_at = ? WHERE id = ?')
    .run(b.negativado ? 1 : 0, debtsCount, round2(totalAmount), now, now, row.id);
  await db.prepare('INSERT INTO admin_audit (action, admin_id, target_loan_id, amount, details, created_at) VALUES (?, ?, NULL, NULL, ?, ?)')
    .run('credit_check_result', a.admin.id, `Resultado da consulta Serasa do CPF ${fmtCPF(row.cpf)}: ${b.negativado ? `negativado, ${debtsCount} dívida(s), total ${fmtBRL(round2(totalAmount))}` : 'sem dívidas encontradas'}.`, now);
  const updated = await db.prepare('SELECT * FROM credit_checks WHERE id = ?').get(row.id);
  sendJSON(res, 200, { ok: true, check: creditCheckPublic(updated) });
});

route('GET', '/api/admin/credit-check/:id/download', async (req, res, params) => {
  const a = await adminFromSession(req, res); if (!a) return;
  const row = await db.prepare('SELECT * FROM credit_checks WHERE id = ?').get(Number(params.id));
  if (!row || !row.report_id) return sendError(res, 404, 'Relatório não encontrado.');
  const settings = await getAsaasSettings();
  if (!settings || !settings.api_key) return sendError(res, 400, 'Asaas não conectado.');
  try {
    const url = asaasBase(settings.environment) + `/creditBureauReport/${encodeURIComponent(row.report_id)}/download`;
    const r = await fetch(url, { headers: { 'access_token': settings.api_key } });
    if (!r.ok) throw new Error(`Asaas respondeu ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="consulta-serasa-${row.cpf}.pdf"` });
    res.end(buf);
  } catch (e) {
    sendError(res, 400, 'O relatório em PDF não está mais disponível para download (o PDF do Serasa só fica disponível no dia da consulta). Faça uma nova consulta.');
  }
});

// ------------------------------------------- página pública do contrato
// Link enviado por e-mail ao cliente: mostra o contrato completo e, se
// ainda pendente, o formulário de assinatura digital (nome + CPF + aceite).
function contractPageHTML(contract) {
  const signed = contract && contract.status === 'signed';
  const title = 'Contrato de empréstimo — Agora Empréstimos';
  const body = !contract
    ? `<div class="card"><h1>Contrato não encontrado</h1>
       <p>Este link de contrato não é válido ou o contrato não existe mais. Confira o link recebido por e-mail ou fale com o Agora Empréstimos.</p></div>`
    : `<div class="card">
       <h1>Contrato de empréstimo nº ${contract.loan_id}</h1>
       <p>${signed
         ? `<span class="badge ok">Contrato assinado ✓</span> Assinado em ${escapeHtml(fmtDateTimeBR(contract.signed_at))} por ${escapeHtml(contract.signed_name || '')} (CPF ${escapeHtml(fmtCPF(contract.signed_cpf || ''))}).`
         : '<span class="badge wait">Aguardando assinatura</span> Leia o contrato completo abaixo e assine digitalmente no fim da página.'}</p>
       <p class="small">Código de verificação do documento (hash SHA-256):<br><code>${escapeHtml(contract.contract_hash)}</code></p>
       <p><a class="btn-pdf" href="/contrato/${contract.token}/pdf">Baixar contrato em PDF</a></p>
       <pre class="contract">${escapeHtml(contract.contract_text)}</pre>
       ${signed
         ? `<div class="ok-box"><strong>Assinatura registrada.</strong><br>Assinado em ${escapeHtml(fmtDateTimeBR(contract.signed_at))} por ${escapeHtml(contract.signed_name || '')} (CPF ${escapeHtml(fmtCPF(contract.signed_cpf || ''))}).<br>Código de verificação (hash SHA-256): <code>${escapeHtml(contract.contract_hash)}</code>${contract.signed_face_data ? '<br>📸 Assinatura com leitura facial registrada.' : ''}</div>`
         : `<h2>Assinar digitalmente</h2>
            <div id="msg"></div>
            <form id="f-sign">
              <label>Nome completo</label>
              <input name="name" required autocomplete="name" placeholder="Seu nome completo">
              <label>CPF</label>
              <input name="cpf" required inputmode="numeric" placeholder="000.000.000-00">
              <label>📸 Leitura facial (selfie ao vivo)</label>
              <p class="small">Toque em abrir a câmera, enquadre seu rosto no círculo e capture. A foto fica registrada junto da assinatura do contrato.</p>
              <div style="text-align:center">
                <video id="face-video" autoplay playsinline muted style="display:none;width:260px;height:260px;object-fit:cover;border-radius:50%;border:4px solid var(--green)"></video>
                <img id="face-preview" alt="Sua selfie de assinatura" style="display:none;width:260px;height:260px;object-fit:cover;border-radius:50%;border:4px solid var(--green)">
                <canvas id="face-canvas" width="480" height="480" style="display:none"></canvas>
              </div>
              <div id="face-status" class="small" style="text-align:center;margin:8px 0"></div>
              <button class="btn" type="button" id="btn-face-open">📸 Abrir câmera para leitura facial</button>
              <button class="btn" type="button" id="btn-face-capture" style="display:none;margin-top:8px">Capturar meu rosto</button>
              <button class="btn" type="button" id="btn-face-retake" style="display:none;margin-top:8px;background:#fff;color:var(--green-d);border:2px solid var(--green)">Refazer selfie</button>
              <label class="check"><input type="checkbox" name="accepted" required> Li e concordo com os termos do contrato</label>
              <button class="btn" type="submit">Assinar com leitura facial</button>
              <p class="small">A assinatura eletrônica registra nome, CPF, selfie ao vivo (leitura facial), data e hora, endereço IP e navegador, junto do código de verificação do documento (art. 10, § 2º, da MP nº 2.200-2/2001).</p>
            </form>
            <script>
            var faceImage = '';
            var faceStream = null;
            var vEl = document.getElementById('face-video');
            var pEl = document.getElementById('face-preview');
            var stEl = document.getElementById('face-status');
            document.getElementById('btn-face-open').addEventListener('click', async function () {
              try {
                faceStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
                vEl.srcObject = faceStream; vEl.style.display = 'inline-block'; pEl.style.display = 'none';
                this.style.display = 'none';
                document.getElementById('btn-face-capture').style.display = 'block';
                stEl.textContent = 'Enquadre seu rosto no círculo e toque em Capturar.';
              } catch (err) { stEl.textContent = 'Não foi possível abrir a câmera. Permita o acesso à câmera no navegador e tente de novo.'; }
            });
            document.getElementById('btn-face-capture').addEventListener('click', async function () {
              var c = document.getElementById('face-canvas'); var ctx = c.getContext('2d');
              var side = Math.min(vEl.videoWidth, vEl.videoHeight);
              ctx.drawImage(vEl, (vEl.videoWidth - side) / 2, (vEl.videoHeight - side) / 2, side, side, 0, 0, 480, 480);
              if ('FaceDetector' in window) {
                try {
                  var faces = await new FaceDetector({ fastMode: true }).detect(c);
                  if (!faces.length) { stEl.textContent = 'Não detectei um rosto. Centralize o rosto, melhore a luz e capture de novo.'; return; }
                } catch (e) {}
              }
              faceImage = c.toDataURL('image/jpeg', 0.82);
              pEl.src = faceImage; pEl.style.display = 'inline-block'; vEl.style.display = 'none';
              this.style.display = 'none';
              document.getElementById('btn-face-retake').style.display = 'block';
              stEl.textContent = '✅ Leitura facial capturada. Agora marque o aceite e assine.';
              if (faceStream) faceStream.getTracks().forEach(function (t) { t.stop(); });
            });
            document.getElementById('btn-face-retake').addEventListener('click', function () {
              faceImage = ''; pEl.style.display = 'none'; this.style.display = 'none';
              document.getElementById('btn-face-open').style.display = 'block';
              stEl.textContent = '';
            });
            document.getElementById('f-sign').addEventListener('submit', async function (e) {
              e.preventDefault();
              var fd = new FormData(e.target);
              var msg = document.getElementById('msg');
              var btn = e.target.querySelector('button[type="submit"]');
              btn.disabled = true; btn.textContent = 'Assinando…';
              try {
                var res = await fetch('/api/contract/${contract.token}/sign', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name: fd.get('name'), cpf: fd.get('cpf'), accepted: !!fd.get('accepted'), faceImage: faceImage }),
                });
                var data = await res.json().catch(function () { return {}; });
                if (!faceImage) throw new Error('Faça a leitura facial (selfie ao vivo) antes de assinar.');
                if (!res.ok || !data.ok) throw new Error(data.error || 'Não foi possível assinar agora. Tente de novo.');
                msg.innerHTML = '<div class="ok-box"><strong>Contrato assinado com sucesso!</strong> Recarregando a confirmação…</div>';
                setTimeout(function () { location.reload(); }, 900);
              } catch (err) {
                msg.innerHTML = '<div class="err-box">' + String(err.message || err).replace(/</g, '&lt;') + '</div>';
                btn.disabled = false; btn.textContent = 'Assinar digitalmente';
              }
            });
            <\/script>`}
       </div>`;
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title}</title>
<style>
:root{--green:#0b7a3e;--green-d:#075c2e;--gold:#f2b705;--bg:#f4f7f5;--text:#14201a;--muted:#5b6b62;--border:#dfe7e1;--red:#c0392b}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;background:var(--bg);color:var(--text)}
header{background:var(--green);color:#fff;padding:16px;text-align:center}
header .name{font-size:24px;font-weight:800}
header .sub{letter-spacing:4px;font-size:12px}
main{max-width:820px;margin:0 auto;padding:16px}
.card{background:#fff;border:1px solid var(--border);border-radius:12px;padding:20px;margin:12px 0}
h1{color:var(--green-d);font-size:22px;margin:0 0 10px}
h2{color:var(--green-d);font-size:18px;margin:20px 0 8px}
.small{font-size:13px;color:var(--muted)}
.badge{display:inline-block;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:700}
.badge.ok{background:#e7f6ec;color:var(--green-d)}
.badge.wait{background:#fff3cd;color:#7a5b00}
pre.contract{white-space:pre-wrap;word-break:break-word;font-family:inherit;font-size:15px;line-height:1.65;background:#fbfdfb;border:1px solid var(--border);border-radius:10px;padding:16px}
code{word-break:break-all;font-size:12px}
label{display:block;font-size:13px;font-weight:600;margin:12px 0 4px}
input[type="text"],input:not([type]){width:100%}
input[name="name"],input[name="cpf"]{width:100%;padding:12px;border:1.5px solid var(--border);border-radius:10px;font-size:16px}
label.check{display:flex;gap:10px;align-items:flex-start;font-size:15px;font-weight:600;margin:16px 0}
label.check input{width:20px;height:20px;margin-top:2px;flex:0 0 auto}
.btn{background:var(--green);color:#fff;border:0;border-radius:10px;padding:13px 20px;font-size:16px;font-weight:700;cursor:pointer;width:100%}
.btn:hover{background:var(--green-d)}
.btn[disabled]{opacity:.6;cursor:wait}
.btn-pdf{display:inline-block;background:#fff;color:var(--green-d);border:2px solid var(--green);border-radius:10px;padding:11px 18px;font-size:15px;font-weight:700;text-decoration:none}
.btn-pdf:hover{background:#e7f6ec}
.ok-box{background:#e7f6ec;color:var(--green-d);border:1px solid #bfe6cc;border-radius:10px;padding:14px;margin:14px 0;line-height:1.6}
.err-box{background:#fdecea;color:var(--red);border:1px solid #f5c6c0;border-radius:10px;padding:12px;margin:12px 0}
footer{text-align:center;color:var(--muted);font-size:13px;padding:18px}
</style>
</head>
<body>
<header><div class="name">Agora</div><div class="sub">EMPRÉSTIMOS</div></header>
<main>${body}</main>
<footer>Agora Empréstimos — Surubim/PE</footer>
</body>
</html>`;
}
async function handleContractPage(req, res, token) {
  const contract = await db.prepare('SELECT * FROM loan_contracts WHERE token = ?').get(token);
  const html = contractPageHTML(contract || null);
  res.writeHead(contract ? 200 : 404, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
  });
  res.end(html);
}
// PDF público do contrato pelo mesmo token do link de assinatura
// (download antes e depois de assinar). Token inválido = 404.
async function handleContractPdf(req, res, token) {
  const contract = await db.prepare('SELECT * FROM loan_contracts WHERE token = ?').get(token);
  if (!contract) return sendError(res, 404, 'Contrato não encontrado. Confira o link recebido por e-mail.');
  sendContractPdf(res, contract);
}

// ------------------------------------------------------- arquivos estáticos
// Servidos pelo próprio servidor (Render/local), com cache, ETag e
// gzip. Na Vercel (legado), a CDN servia public/ e a função só /api/*.
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};
// Cache dos estáticos (plano grátis: cada download conta transferência):
// página sempre revalidada (ETag -> 304 sem corpo quando não mudou),
// service worker sem cache longo (atualização chega na hora) e
// ícones/manifest/robots/sitemap com 1 dia de cache.
function staticCacheControl(fileName) {
  if (fileName === 'sw.js') return 'no-cache';
  if (fileName.endsWith('.html')) return 'public, max-age=0, must-revalidate';
  return 'public, max-age=86400';
}
const staticGzipCache = new Map(); // caminho -> { mtimeMs, size, gz }
function serveStatic(req, res, filePath) {
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const etag = `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': staticCacheControl(path.basename(filePath)),
    ETag: etag,
    Vary: 'Accept-Encoding',
  };
  if (String(req.headers['if-none-match'] || '') === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const compressible = ['.html', '.css', '.js', '.json', '.svg', '.webmanifest', '.txt', '.xml'].includes(ext);
  if (compressible && stat.size > 1024 && acceptsGzip(req)) {
    let cached = staticGzipCache.get(filePath);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, gz: zlib.gzipSync(fs.readFileSync(filePath)) };
      staticGzipCache.set(filePath, cached);
    }
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': cached.gz.length });
    res.end(req.method === 'HEAD' ? undefined : cached.gz);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(filePath).pipe(res);
}

// Handler de requisição (servidor Node do Render/local e, no legado,
// a função serverless da Vercel em api/index.js). Garante o banco
// inicializado antes de atender (uma única vez por processo/cold start),
// exceto no /healthz, que responde sem banco.
async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    // Health check do Render: responde sem tocar no banco (nem acordar
    // o Turso), para o serviço saber que o processo está de pé.
    if (pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      const body = JSON.stringify({ ok: true });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    await ensureInit();
    if (pathname.startsWith('/api/')) {
      const m = matchRoute(req.method, pathname);
      if (!m) return sendError(res, 404, 'Rota não encontrada.');
      // Repassa a query para handlers que leem req.url (ex.: /api/cashflow).
      await m.handler(req, res, m.params);
      return;
    }
    // Página pública de assinatura do contrato (link enviado por e-mail)
    // e o PDF do contrato pelo mesmo token.
    const contractPdfMatch = /^\/contrato\/([A-Za-z0-9_-]+)\/pdf\/?$/.exec(pathname);
    if (contractPdfMatch && req.method === 'GET') {
      await handleContractPdf(req, res, decodeURIComponent(contractPdfMatch[1]));
      return;
    }
    const contractMatch = /^\/contrato\/([A-Za-z0-9_-]+)\/?$/.exec(pathname);
    if (contractMatch && req.method === 'GET') {
      await handleContractPage(req, res, decodeURIComponent(contractMatch[1]));
      return;
    }
    let filePath = pathname === '/' ? '/index.html' : pathname;
    filePath = path.normalize(path.join(PUBLIC_DIR, filePath));
    if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    }
    serveStatic(req, res, filePath);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendError(res, 500, 'Erro interno do servidor.');
  }
}

module.exports = { handleRequest, ensureInit };

// Servidor (npm start / Render): só escuta a porta quando executado
// direto (`node server.js`), em PORT/HOST do ambiente. Quando importado
// pela função serverless legada (api/index.js), não escuta nada.
if (require.main === module) {
  const server = http.createServer((req, res) => { handleRequest(req, res); });
  server.listen(PORT, HOST, () => {
    console.log(`Agora Empréstimos rodando em http://${HOST}:${PORT}`);
    console.log(`Banco de dados: ${DB_URL}`);
    // Cobrança automática por e-mail com Pix: verificação de hora em
    // hora (e uma primeira 1 minuto após subir), só age se o
    // administrador tiver ligado o interruptor na aba E-mails.
    const autoChargeTick = () => { runAutoChargeEmails('timer').catch((e) => console.error('Cobrança automática por e-mail falhou:', e.message)); };
    setTimeout(autoChargeTick, 60 * 1000).unref();
    setInterval(autoChargeTick, 5 * 60 * 1000).unref();
  });
}
