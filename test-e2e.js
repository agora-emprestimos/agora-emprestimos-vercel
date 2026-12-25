// Teste ponta a ponta do Agora Empréstimos (versão Vercel) com banco local libSQL.
// Uso: node test-e2e.js  (sobe o servidor sozinho numa porta de teste)
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createClient: createLibsqlClient } = require('@libsql/client');

const PORT = 3457;
const DB_DIR = '/tmp/ae-test-vercel';
const DB_URL = `file:${DB_DIR}/agora.db`;
const BASE = `http://127.0.0.1:${PORT}`;

fs.rmSync(DB_DIR, { recursive: true, force: true });
fs.mkdirSync(DB_DIR, { recursive: true });

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BUF = Buffer.from(PNG_1X1, 'base64');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`); }
}
async function api(p, opts, token) {
  const res = await fetch(BASE + p, {
    ...(opts || {}),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...((opts && opts.headers) || {}) },
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, raw: text };
}
// Validador EMV do Pix copia e cola (BR Code): percorre os campos e
// confere os comprimentos; CRC16-CCITT (polinômio 0x1021, início 0xFFFF).
function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
function parseEmv(payload) {
  const fields = [];
  let i = 0;
  while (i + 4 <= payload.length) {
    const id = payload.slice(i, i + 2);
    const len = parseInt(payload.slice(i + 2, i + 4), 10);
    if (Number.isNaN(len) || i + 4 + len > payload.length) return { ok: false, error: `campo ${id} com comprimento inválido na posição ${i}`, fields };
    fields.push({ id, len, value: payload.slice(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  if (i !== payload.length) return { ok: false, error: `sobra de ${payload.length - i} caracteres no fim`, fields };
  return { ok: true, fields };
}
function startServer(extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), TURSO_DATABASE_URL: DB_URL, ...(extraEnv || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => process.stdout.write('[srv] ' + d));
    child.stderr.on('data', (d) => process.stdout.write('[srv:err] ' + d));
    const t0 = Date.now();
    const tick = async () => {
      try { const r = await fetch(BASE + '/api/auth-status'); if (r.ok) return resolve(child); } catch {}
      if (Date.now() - t0 > 20000) return reject(new Error('servidor não subiu'));
      setTimeout(tick, 300);
    };
    tick();
  });
}

(async () => {
  console.log('== 1. subir servidor (banco local limpo) ==');
  let server = await startServer();
  console.log('  servidor no ar');

  console.log('== 2. administrador ==');
  let r = await api('/api/auth-status');
  check('auth-status hasAdmin=false', r.data.ok && r.data.hasAdmin === false, r.data);
  r = await api('/api/setup-admin', { method: 'POST', body: JSON.stringify({ name: 'Diego Teste', email: 'admin@teste.com', cpf: '12345678909', password: 'Admin123' }) });
  check('setup-admin ok', r.status === 200 && r.data.ok && r.data.token, r.data);
  const adminToken = r.data.token;
  r = await api('/api/login', { method: 'POST', body: JSON.stringify({ email: 'admin@teste.com', cpf: '12345678909', password: 'Admin123' }) });
  check('login admin ok', r.status === 200 && r.data.role === 'admin', r.data);
  r = await api('/api/auth-status');
  check('auth-status hasAdmin=true', r.data.hasAdmin === true, r.data);

  console.log('== 3. cliente + comprovante ==');
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('client-register ok', r.status === 200 && r.data.ok && r.data.token, r.data);
  const clientToken = r.data.token;
  const clientId = r.data.client.id;
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
    proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comprovante.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  }) }, clientToken);
  check('update-profile com comprovante, documento e selfie', r.status === 200 && r.data.ok && r.data.profile.hasProof === true && r.data.profile.hasIdDocument === true && r.data.profile.hasSelfie === true, r.data);
  // baixar o comprovante de volta e comparar os bytes
  const pr = await fetch(BASE + '/api/my-proof', { headers: { Authorization: 'Bearer ' + clientToken } });
  const buf = Buffer.from(await pr.arrayBuffer());
  check('my-proof devolve os mesmos bytes', pr.status === 200 && buf.equals(PNG_BUF), { status: pr.status, len: buf.length, ct: pr.headers.get('content-type') });
  const prId = await fetch(BASE + '/api/my-id-document', { headers: { Authorization: 'Bearer ' + clientToken } });
  const bufId = Buffer.from(await prId.arrayBuffer());
  check('my-id-document devolve os mesmos bytes', prId.status === 200 && bufId.equals(PNG_BUF), { status: prId.status, len: bufId.length });
  const prSel = await fetch(BASE + '/api/my-selfie', { headers: { Authorization: 'Bearer ' + clientToken } });
  const bufSel = Buffer.from(await prSel.arrayBuffer());
  check('my-selfie devolve os mesmos bytes', prSel.status === 200 && bufSel.equals(PNG_BUF), { status: prSel.status, len: bufSel.length });

  console.log('== 4. pedido R$ 100 em 5x ==');
  // Validação do cadastro: sem chave Pix e sem documento de identificação
  // o pedido é recusado (segundo cliente, sem perfil salvo).
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Joao Teste', cpf: '52998224725', email: 'joao@teste.com', phone: '81991000002', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('client-register segundo cliente ok', r.status === 200 && r.data.ok && r.data.token, r.data);
  const client2Token = r.data.token;
  const appBody2 = {
    fullName: 'Joao Teste', cpf: '52998224725', email: 'joao@teste.com', phone: '81991000002',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE',
    proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comprovante.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  };
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({ ...appBody2, pixKey: '' }) }, client2Token);
  check('pedido sem chave Pix é recusado', r.status === 400, r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({ ...appBody2, pixKey: 'joao@teste.com', idDocument: undefined }) }, client2Token);
  check('pedido sem documento de identificação é recusado', r.status === 400, r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({ ...appBody2, pixKey: 'joao@teste.com', selfie: undefined }) }, client2Token);
  check('pedido sem selfie (cliente sem selfie salva) é recusado', r.status === 400 && /selfie/i.test(r.data.error || ''), r.data);
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({ addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro', addressCity: 'Surubim', addressState: 'PE' }) }, client2Token);
  check('salvar perfil sem chave Pix é recusado', r.status === 400, r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
    proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comprovante.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  }) }, clientToken);
  check('submit-application ok', r.status === 200 && r.data.ok, r.data);
  check('resposta do pedido ao cliente sem valor da parcela/total', r.data.installmentAmount === undefined && r.data.totalToPay === undefined && r.data.amount === 100 && r.data.installments === 5, r.data);
  const appId = r.data.id;

  console.log('== 5. validação de parcelas na aprovação ==');
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId, approve: true, approvedAmount: 150, approvedInstallments: 31 }) }, adminToken);
  check('aprovar com 31 parcelas é recusado', r.status === 400, r.data);
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId, approve: true, approvedAmount: 150, approvedInstallments: 0 }) }, adminToken);
  check('aprovar com 0 parcelas é recusado', r.status === 400, r.data);
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId, approve: true, approvedAmount: 600, approvedInstallments: 5 }) }, adminToken);
  check('aprovar R$ 600 é recusado (teto 500)', r.status === 400, r.data);

  console.log('== 6. aprovação maior (R$ 150) -> aguardando aceite ==');
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId, approve: true, approvedAmount: 150, approvedInstallments: 5 }) }, adminToken);
  check('review -> awaiting_acceptance', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  r = await api('/api/client/notifications', { method: 'GET' }, clientToken);
  check('notificação de aceite existe', r.status === 200 && r.data.notifications.length === 1, r.data);
  const n = r.data.notifications[0];
  check('notificação de aceite sem valor da parcela/total', n.approvedInstallment === undefined && n.approvedTotal === undefined && n.requestedInstallment === undefined && n.approvedAmount === 150 && n.approvedInstallments === 5, n);

  console.log('== 7. aceite do cliente (valor aprovado) ==');
  r = await api(`/api/client/applications/${appId}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'approved' }) }, clientToken);
  check('respond-acceptance ok', r.status === 200 && r.data.status === 'approved', r.data);
  check('empréstimo criado com R$ 150', r.data.chosenAmount === 150, r.data);
  const loanId = r.data.loanId;
  r = await api(`/api/client/applications/${appId}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'approved' }) }, clientToken);
  check('segunda resposta é recusada', r.status === 400, r.data);
  r = await api('/api/my-account', { method: 'GET' }, clientToken);
  const loan = (r.data.loans || []).find((l) => l.id === loanId);
  check('empréstimo aparece na conta do cliente', !!loan, r.data.loans);
  check('parcela do empréstimo R$ 40,50', loan && loan.installment_amount === 40.5, loan);
  check('total do empréstimo R$ 202,50', loan && loan.total_to_pay === 202.5, loan);

  console.log('== 8. cobrança Pix + pagamentos ==');
  // Sem a chave Pix de recebimento, o código local não pode ser gerado:
  // o erro é claro em vez de um código que nenhum banco aceita.
  r = await api('/api/app-settings', { method: 'GET' }, adminToken);
  check('app-settings começa sem chave Pix', r.status === 200 && r.data.settings && r.data.settings.configured === false, r.data);
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId, installment: 1, method: 'pix' }) }, clientToken);
  check('generate-charge pix local sem chave é 400', r.status === 400, r.data);
  r = await api('/api/app-settings', { method: 'POST', body: JSON.stringify({ receivePixKey: 'maria@teste.com', receivePixName: 'Agora Emprestimos', receivePixCity: 'Surubim', adminPassword: 'errada' }) }, adminToken);
  check('salvar chave Pix com senha errada é 401', r.status === 401, r.data);
  r = await api('/api/app-settings', { method: 'POST', body: JSON.stringify({ receivePixKey: 'x', receivePixName: 'Agora', receivePixCity: 'Surubim', adminPassword: 'Admin123' }) }, adminToken);
  check('salvar chave Pix inválida é 400', r.status === 400, r.data);
  r = await api('/api/app-settings', { method: 'POST', body: JSON.stringify({ receivePixKey: 'maria@teste.com', receivePixName: 'Agora Emprestimos', receivePixCity: 'Surubim', adminPassword: 'Admin123' }) }, adminToken);
  check('salvar chave Pix ok', r.status === 200 && r.data.ok && r.data.settings.configured === true, r.data);
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId, installment: 1, method: 'pix' }) }, clientToken);
  check('generate-charge pix local', r.status === 200 && r.data.ok && r.data.provider === 'local' && !!r.data.code, r.data);
  const emv = parseEmv(r.data.code || '');
  check('código Pix local é um EMV válido', emv.ok, emv);
  const f26b = emv.fields && emv.fields.find((f) => f.id === '26');
  check('código Pix local traz a chave de quem recebe', !!(f26b && f26b.value.includes('maria@teste.com')), f26b);
  const crcF = emv.fields && emv.fields.find((f) => f.id === '63');
  check('código Pix local tem CRC16 válido', !!(crcF && crcF.value === crc16((r.data.code || '').slice(0, (r.data.code || '').indexOf('6304') + 4))), crcF);
  for (let i = 1; i <= 5; i++) {
    r = await api('/api/record-payment', { method: 'POST', body: JSON.stringify({ loanId, installment: i, amount: 40.5, method: 'Pix' }) }, adminToken);
    check(`pagamento parcela ${i} (R$ 40,50)`, r.status === 200 && r.data.ok, r.data);
  }
  r = await api(`/api/loan/${loanId}`, { method: 'GET' }, adminToken);
  check('empréstimo quitado após 5 parcelas', r.data.loan.status === 'paid' && r.data.loan.remaining === 0, r.data.loan);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa: saída R$ 150,00 (empréstimo)', r.data.outTotal === 150, r.data);
  check('caixa: entrada R$ 202,50 (pagamentos)', r.data.inTotal === 202.5, r.data);
  check('caixa: saldo R$ 52,50', r.data.balance === 52.5, r.data);

  console.log('== 9. atendimento ==');
  r = await api('/api/support/chat', { method: 'GET' }, clientToken);
  check('support/chat lista 11 tópicos', r.status === 200 && r.data.topics.length === 11, r.data.topics && r.data.topics.length);
  r = await api('/api/support/message', { method: 'POST', body: JSON.stringify({ message: 'quanto custa os juros da parcela?' }) }, clientToken);
  check('resposta de valores sem juros/parcela/total, com análise e 1 a 30', r.status === 200 && !/juros|7%|R\$ 27/.test(r.data.reply) && /análise de crédito/.test(r.data.reply) && /1 a 30/.test(r.data.reply), r.data);
  r = await api('/api/support/message', { method: 'POST', body: JSON.stringify({ message: 'quais documentos preciso para pedir?' }) }, clientToken);
  check('resposta de documentos menciona RG/CNH', r.status === 200 && r.data.reply.includes('RG'), r.data);
  check('resposta de documentos menciona chave Pix', r.data.reply.includes('chave Pix'), r.data);
  check('resposta de documentos menciona a selfie com o documento', /selfie/i.test(r.data.reply), r.data);
  check('resposta de documentos não menciona conta bancária', !r.data.reply.includes('conta bancária'), r.data);
  r = await api('/api/support/message', { method: 'POST', body: JSON.stringify({ topic: 'aprovado' }) }, clientToken);
  check('resposta sobre aprovação menciona que recusar cancela o pedido', r.status === 200 && r.data.reply.includes('recusar') && r.data.reply.includes('cancelado'), r.data);
  check('resposta sobre aprovação não oferece manter o valor pedido', !r.data.reply.includes('manter o valor'), r.data);

  console.log('== 10. segundo empréstimo: cancelar e excluir ==');
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 50, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
  }) }, clientToken);
  const appId2 = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId2, approve: true, approvedAmount: 50, approvedInstallments: 5 }) }, adminToken);
  check('aprovação direta (valor igual) cria empréstimo', r.status === 200 && r.data.status === 'approved', r.data);
  const loanId2 = r.data.loanId;
  const pr2 = await fetch(BASE + '/api/application/' + appId2 + '/proof', { headers: { Authorization: 'Bearer ' + adminToken } });
  const buf2b = Buffer.from(await pr2.arrayBuffer());
  check('admin baixa comprovante do pedido (mesmos bytes)', pr2.status === 200 && buf2b.equals(PNG_BUF), { status: pr2.status });
  const prId2 = await fetch(BASE + '/api/application/' + appId2 + '/id-document', { headers: { Authorization: 'Bearer ' + adminToken } });
  const bufId2 = Buffer.from(await prId2.arrayBuffer());
  check('admin baixa documento de identificação do pedido (mesmos bytes)', prId2.status === 200 && bufId2.equals(PNG_BUF), { status: prId2.status });
  const prId3 = await fetch(BASE + '/api/admin/id-document/11144477735', { headers: { Authorization: 'Bearer ' + adminToken } });
  const bufId3 = Buffer.from(await prId3.arrayBuffer());
  check('admin baixa documento pela ficha do cliente (mesmos bytes)', prId3.status === 200 && bufId3.equals(PNG_BUF), { status: prId3.status });
  const prSel2 = await fetch(BASE + '/api/application/' + appId2 + '/selfie', { headers: { Authorization: 'Bearer ' + adminToken } });
  const bufSel2 = Buffer.from(await prSel2.arrayBuffer());
  check('admin baixa selfie do pedido (mesmos bytes, reutilizada do perfil)', prSel2.status === 200 && bufSel2.equals(PNG_BUF), { status: prSel2.status });
  const prSel3 = await fetch(BASE + '/api/admin/selfie/11144477735', { headers: { Authorization: 'Bearer ' + adminToken } });
  const bufSel3 = Buffer.from(await prSel3.arrayBuffer());
  check('admin baixa selfie pela ficha do cliente (mesmos bytes)', prSel3.status === 200 && bufSel3.equals(PNG_BUF), { status: prSel3.status });
  r = await api('/api/application/' + appId2, { method: 'GET' }, adminToken);
  check('detalhe do pedido traz hasSelfie=true', r.data.application.hasSelfie === true, r.data.application.hasSelfie);
  r = await api('/api/cancel-loan', { method: 'POST', body: JSON.stringify({ loanId: loanId2 }) }, adminToken);
  check('cancel-loan ok', r.status === 200 && r.data.status === 'cancelled', r.data);
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanId2, installment: 1, method: 'pix' }) }, adminToken);
  check('cobrança em empréstimo cancelado é recusada', r.status === 400, r.data);
  r = await api('/api/delete-loan', { method: 'POST', body: JSON.stringify({ loanId: loanId2, confirmation: 'EXCLUIR' }) }, adminToken);
  check('delete-loan ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('empréstimo excluído some da lista', !(r.data.loans || []).some((l) => l.id === loanId2), (r.data.loans || []).map((l) => l.id));
  check('empréstimo quitado continua na lista', (r.data.loans || []).some((l) => l.id === loanId), (r.data.loans || []).map((l) => l.id));
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa após exclusão: saída só R$ 150,00', r.data.outTotal === 150, r.data);
  r = await api('/api/admin-audit', { method: 'GET' }, adminToken);
  check('auditoria registra cancelamento e exclusão', (r.data.audit || []).some((a) => a.action === 'cancel_loan') && (r.data.audit || []).some((a) => a.action === 'delete_loan'), (r.data.audit || []).map((a) => a.action));

  console.log('== 11. aprovação MENOR (R$ 100 -> R$ 80) também aguarda aceite ==');
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
  }) }, clientToken);
  check('terceiro pedido ok', r.status === 200 && r.data.ok, r.data);
  const appId3 = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId3, approve: true, approvedAmount: 80, approvedInstallments: 10 }) }, adminToken);
  check('aprovação menor -> awaiting_acceptance', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  r = await api('/api/client/notifications', { method: 'GET' }, clientToken);
  check('notificação de aceite existe (valor menor)', r.status === 200 && r.data.notifications.length === 1, r.data);
  const n3 = r.data.notifications[0];
  check('notificação de aceite (80/10x) sem valor da parcela/total', n3.approvedInstallment === undefined && n3.approvedTotal === undefined && n3.approvedAmount === 80, n3);
  check('notificação traz 10 parcelas aprovadas', n3.approvedInstallments === 10, n3);
  r = await api('/api/my-account', { method: 'GET' }, clientToken);
  const app3 = (r.data.applications || []).find((a) => a.id === appId3);
  check('pedido aparece como aguardando aceite na conta', app3 && app3.status === 'awaiting_acceptance', app3);
  check('conta mostra parcelas aprovadas 10x', app3 && app3.approvedInstallments === 10, app3);
  // Outro cliente não pode responder (403)
  r = await api(`/api/client/applications/${appId3}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'approved', installments: 13 }) }, client2Token);
  check('outro cliente responder é 403', r.status === 403, r.data);
  // Quantidade de parcelas inválida é recusada
  r = await api(`/api/client/applications/${appId3}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'approved', installments: 31 }) }, clientToken);
  check('aceite com 31 parcelas é recusado', r.status === 400, r.data);
  // Cliente aceita o valor aprovado e ajusta as parcelas para 13x
  r = await api(`/api/client/applications/${appId3}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'approved', installments: 13 }) }, clientToken);
  check('aceite com 13 parcelas ok', r.status === 200 && r.data.status === 'approved', r.data);
  check('empréstimo criado com R$ 80 em 13x', r.data.chosenAmount === 80 && r.data.chosenInstallments === 13, r.data);
  const loanId3 = r.data.loanId;
  r = await api('/api/my-account', { method: 'GET' }, clientToken);
  const loan3 = (r.data.loans || []).find((l) => l.id === loanId3);
  check('parcela do empréstimo R$ 80/13x = R$ 11,75', loan3 && loan3.installment_amount === 11.75, loan3);
  check('total do empréstimo R$ 152,75', loan3 && loan3.total_to_pay === 152.75, loan3);
  r = await api(`/api/client/applications/${appId3}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'declined' }) }, clientToken);
  check('segunda resposta é recusada', r.status === 400, r.data);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa: saída R$ 230,00 (150 + 80)', r.data.outTotal === 230, r.data);
  check('caixa: entrada R$ 202,50', r.data.inTotal === 202.5, r.data);
  check('caixa: saldo R$ -27,50', r.data.balance === -27.5, r.data);

  console.log('== 12. recusa da contraproposta cancela o pedido ==');
  // Contraproposta MAIOR (R$ 100 -> R$ 150): cliente recusa
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
  }) }, clientToken);
  check('quarto pedido ok', r.status === 200 && r.data.ok, r.data);
  const appId4 = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId4, approve: true, approvedAmount: 150, approvedInstallments: 5 }) }, adminToken);
  check('aprovação maior -> awaiting_acceptance', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  r = await api(`/api/client/applications/${appId4}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'declined' }) }, clientToken);
  check('recusar contraproposta maior -> pedido recusado', r.status === 200 && r.data.status === 'rejected' && r.data.choice === 'declined', r.data);
  check('recusa não cria empréstimo', r.data.loanId === undefined, r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('nenhum empréstimo novo após a recusa', (r.data.loans || []).length === 2, (r.data.loans || []).map((l) => l.id));
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa sem lançamento da recusa: saída R$ 230,00', r.data.outTotal === 230, r.data);
  check('caixa sem lançamento da recusa: saldo R$ -27,50', r.data.balance === -27.5, r.data);
  r = await api('/api/my-account', { method: 'GET' }, clientToken);
  const app4 = (r.data.applications || []).find((a) => a.id === appId4);
  check('pedido recusado aparece na conta do cliente', app4 && app4.status === 'rejected' && app4.acceptanceChoice === 'declined', app4);
  r = await api(`/api/client/applications/${appId4}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'approved' }) }, clientToken);
  check('segunda resposta após recusa é recusada', r.status === 400, r.data);
  r = await api('/api/admin-audit', { method: 'GET' }, adminToken);
  check('auditoria registra a recusa da contraproposta', (r.data.audit || []).some((a) => a.action === 'client_declined_counteroffer'), (r.data.audit || []).map((a) => a.action));
  r = await api('/api/applications', { method: 'GET' }, adminToken);
  const app4adm = (r.data.applications || []).find((a) => a.id === appId4);
  check('admin vê pedido recusado pelo cliente', app4adm && app4adm.status === 'rejected' && app4adm.acceptance_choice === 'declined', app4adm);

  // Contraproposta MENOR (R$ 100 -> R$ 80): outro cliente 403, cliente recusa
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
  }) }, clientToken);
  check('quinto pedido ok', r.status === 200 && r.data.ok, r.data);
  const appId5 = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId5, approve: true, approvedAmount: 80, approvedInstallments: 10 }) }, adminToken);
  check('aprovação menor -> awaiting_acceptance', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  r = await api(`/api/client/applications/${appId5}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'declined' }) }, client2Token);
  check('outro cliente recusar é 403', r.status === 403, r.data);
  r = await api(`/api/client/applications/${appId5}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'declined' }) }, clientToken);
  check('recusar contraproposta menor -> pedido recusado', r.status === 200 && r.data.status === 'rejected', r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('nenhum empréstimo novo após a segunda recusa', (r.data.loans || []).length === 2, (r.data.loans || []).map((l) => l.id));
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa continua sem lançamento: saída R$ 230,00', r.data.outTotal === 230, r.data);

  // Compatibilidade: a escolha antiga 'requested' passa a valer como recusa
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
  }) }, clientToken);
  check('sexto pedido ok', r.status === 200 && r.data.ok, r.data);
  const appId6 = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId6, approve: true, approvedAmount: 150, approvedInstallments: 5 }) }, adminToken);
  check('aprovação maior -> awaiting_acceptance', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  r = await api(`/api/client/applications/${appId6}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'requested' }) }, clientToken);
  check("escolha antiga 'requested' vale como recusa", r.status === 200 && r.data.status === 'rejected' && r.data.choice === 'declined', r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('nenhum empréstimo novo após escolha antiga', (r.data.loans || []).length === 2, (r.data.loans || []).map((l) => l.id));
  // Escolha inválida é recusada; recusa ignora parcelas inválidas
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
  }) }, clientToken);
  check('sétimo pedido ok', r.status === 200 && r.data.ok, r.data);
  const appId7 = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId7, approve: true, approvedAmount: 150, approvedInstallments: 5 }) }, adminToken);
  check('aprovação maior -> awaiting_acceptance', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  r = await api(`/api/client/applications/${appId7}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'maybe' }) }, clientToken);
  check('escolha inválida é recusada (400)', r.status === 400, r.data);
  r = await api(`/api/client/applications/${appId7}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'declined', installments: 7 }) }, clientToken);
  check('recusa ignora parcelas inválidas', r.status === 200 && r.data.status === 'rejected', r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('nenhum empréstimo novo após recusa com parcelas inválidas', (r.data.loans || []).length === 2, (r.data.loans || []).map((l) => l.id));

  console.log('== 13. persistência ao reiniciar + sessão entre processos ==');
  server.kill('SIGTERM');
  await new Promise((res2) => server.on('exit', res2));
  server = await startServer();
  r = await api('/api/session', { method: 'GET' }, adminToken);
  check('token do admin continua válido após reiniciar', r.status === 200 && r.data.session && r.data.session.role === 'admin', r.data);
  r = await api('/api/session', { method: 'GET' }, clientToken);
  check('token do cliente continua válido após reiniciar', r.status === 200 && r.data.session && r.data.session.role === 'client', r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('empréstimo quitado sobrevive ao reinício', (r.data.loans || []).some((l) => l.id === loanId && l.status === 'paid'), (r.data.loans || []).map((l) => l.id + ':' + l.status));
  const pr3 = await fetch(BASE + '/api/my-proof', { headers: { Authorization: 'Bearer ' + clientToken } });
  const buf3 = Buffer.from(await pr3.arrayBuffer());
  check('comprovante sobrevive ao reinício', pr3.status === 200 && buf3.equals(PNG_BUF), { status: pr3.status });
  const prId4 = await fetch(BASE + '/api/my-id-document', { headers: { Authorization: 'Bearer ' + clientToken } });
  const bufId4 = Buffer.from(await prId4.arrayBuffer());
  check('documento de identificação sobrevive ao reinício', prId4.status === 200 && bufId4.equals(PNG_BUF), { status: prId4.status });
  const prSel4 = await fetch(BASE + '/api/my-selfie', { headers: { Authorization: 'Bearer ' + clientToken } });
  const bufSel4 = Buffer.from(await prSel4.arrayBuffer());
  check('selfie sobrevive ao reinício', prSel4.status === 200 && bufSel4.equals(PNG_BUF), { status: prSel4.status });
  r = await api('/api/my-account', { method: 'GET' }, clientToken);
  check('perfil sem campos de conta bancária', r.status === 200 && r.data.profile && !('bankName' in r.data.profile) && !('bankAccount' in r.data.profile), r.data.profile);
  check('perfil tem chave Pix, documento e selfie', r.data.profile.pixKey === 'maria@teste.com' && r.data.profile.hasIdDocument === true && r.data.profile.hasSelfie === true, r.data.profile);

  console.log('== 14. handler serverless (api/index.js) em processo separado ==');
  const { execFile } = require('node:child_process');
  const handlerTest = await new Promise((resolve) => {
    const child = execFile('node', ['-e', `
      const { handleRequest } = require('./server.js');
      const req = { method: 'GET', url: '/api/auth-status', headers: {} };
      let status = 0, body = '';
      const res = {
        writeHead(s, h) { status = s; },
        end(b) { body = b || ''; console.log(JSON.stringify({ status, body: JSON.parse(body) })); },
      };
      handleRequest(req, res).catch((e) => { console.error('HANDLER ERROR', e); process.exit(1); });
    `], { cwd: __dirname, env: { ...process.env, TURSO_DATABASE_URL: DB_URL } }, (err, stdout, stderr) => {
      resolve({ err, stdout, stderr });
    });
  });
  try {
    const parsed = JSON.parse(handlerTest.stdout.trim().split('\n').pop());
    check('handleRequest via require responde auth-status', parsed.status === 200 && parsed.body.ok && parsed.body.hasAdmin === true, parsed);
  } catch (e) {
    check('handleRequest via require responde auth-status', false, { stdout: handlerTest.stdout, stderr: handlerTest.stderr });
  }

  console.log('== 15. comprovante por CPF + sincronização Asaas aguardada ==');
  const prCp = await fetch(BASE + '/api/admin/proof/11144477735', { headers: { Authorization: 'Bearer ' + adminToken } });
  const bufCp = Buffer.from(await prCp.arrayBuffer());
  check('admin baixa comprovante pela ficha do cliente (mesmos bytes)', prCp.status === 200 && bufCp.equals(PNG_BUF), { status: prCp.status });
  const prCp404 = await fetch(BASE + '/api/admin/proof/00000000000', { headers: { Authorization: 'Bearer ' + adminToken } });
  check('comprovante por CPF inexistente é 404', prCp404.status === 404, { status: prCp404.status });
  // Sem chave do Asaas: a sincronização é aguardada — a linha 'pending' já
  // existe imediatamente após a resposta do cadastro (sem espera).
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'João Sem Chave', cpf: '39042618515', email: 'joao.semchave@teste.com', phone: '81991000012', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('cadastro sem chave retorna 200', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/asaas-customers', { method: 'GET' }, adminToken);
  const joao = (r.data.customers || []).find((c) => c.cpf === '39042618515');
  check('sem chave: linha de sincronização já existe logo após o cadastro', !!joao && joao.status === 'pending' && /não conectado/i.test(joao.errorMessage || ''), joao);
  r = await api('/api/asaas-settings', { method: 'GET' }, adminToken);
  check('aba Asaas mostra configured=false sem chave', r.data.settings && r.data.settings.configured === false, r.data.settings);
  // Com chave FALSA (inserida direto no banco; a rota de salvar validaria
  // contra o Asaas e recusaria): o cadastro ainda retorna 200, mas a
  // resposta só volta depois da sincronização terminar — a linha já está
  // 'failed' com a mensagem de erro imediatamente após a resposta.
  const { createClient } = require('./node_modules/@libsql/client');
  const dbc = createClient({ url: DB_URL });
  await dbc.execute({ sql: `INSERT INTO asaas_settings (id, account_cpf, environment, api_key, account_name, last_checked_at, created_at) VALUES (1, '12345678909', 'sandbox', '$aact_hmlg_chave_falsa_para_teste_123456', 'Conta Teste', ?, ?)`, args: [new Date().toISOString(), new Date().toISOString()] });
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Ana Chave Falsa', cpf: '12345678062', email: 'ana@teste.com', phone: '81991000003', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('cadastro com chave falsa retorna 200 (não trava o cadastro)', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/asaas-customers', { method: 'GET' }, adminToken);
  const ana = (r.data.customers || []).find((c) => c.cpf === '12345678062');
  check('com chave falsa: sincronização já terminou ao voltar a resposta (failed + erro visível)', !!ana && ana.status === 'failed' && !!ana.errorMessage, ana);
  // Chave inválida não é salva pela rota de configurações.
  r = await api('/api/asaas-settings', { method: 'POST', body: JSON.stringify({ accountCpf: '12345678909', environment: 'sandbox', apiKey: '$aact_hmlg_chave_falsa_para_teste_123456', adminPassword: 'Admin123' }) }, adminToken);
  check('salvar chave inválida é recusado (400)', r.status === 400, r.data);
  // Frontend: documentos carregados com o token (blob), sem URL crua.
  const html = fs.readFileSync(require('node:path').join(__dirname, 'public/index.html'), 'utf8');
  check('frontend usa authFileURL/viewDocument para os documentos', html.includes('authFileURL(') && html.includes('viewDocument('), null);
  check('frontend não usa <img>/<iframe> com src="/api/..." de documento', !/src="\/api\/[^"]*(proof|id-document)/.test(html), null);
  check('frontend não usa window.open("/api/...") de documento', !/window\.open\('\/api\/[^']*(proof|id-document)/.test(html), null);
  check('aba Asaas avisa quando a chave não está configurada', html.includes('Enquanto a chave não estiver configurada'), null);

  console.log('== 16. atendimento ampliado: cancelar pelo chat, devolução/estorno, pedido pelo chat ==');
  // Empréstimo #4: R$ 100 em 5x (parcela R$ 27,00) — para o cancelamento pelo chat.
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
  }) }, clientToken);
  check('oitavo pedido ok', r.status === 200 && r.data.ok, r.data);
  const appId8 = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId8, approve: true, approvedAmount: 100, approvedInstallments: 5 }) }, adminToken);
  check('aprovação direta cria empréstimo #4', r.status === 200 && r.data.status === 'approved', r.data);
  const loanId4 = r.data.loanId;
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanId4, installment: 1, method: 'pix' }) }, clientToken);
  check('cobrança Pix local do empréstimo #4', r.status === 200 && r.data.provider === 'local', r.data);
  r = await api('/api/record-payment', { method: 'POST', body: JSON.stringify({ loanId: loanId4, installment: 1, amount: 27, method: 'Pix' }) }, adminToken);
  check('pagamento parcela 1 do empréstimo #4', r.status === 200 && r.data.ok, r.data);
  // Cobrança Asaas FALSA pendente na parcela 2 (chave falsa: o cancelamento
  // no Asaas deve falhar de forma visível, sem impedir o cancelamento local).
  const todayD = new Date().toISOString().slice(0, 10);
  await dbc.execute({ sql: `INSERT INTO installment_charges (loan_id, installment, amount, due_date, method, code, barcode, provider, provider_payment_id, provider_status, created_at) VALUES (?, 2, 27, ?, 'pix', NULL, NULL, 'asaas', 'pay_falso_cancelar_123', 'PENDING', ?)`, args: [loanId4, todayD, new Date().toISOString()] });
  // Tópico 'cancelar' devolve a ação com os empréstimos ativos.
  r = await api('/api/support/message', { method: 'POST', body: JSON.stringify({ topic: 'cancelar' }) }, clientToken);
  check('tópico cancelar devolve ação cancel-loan', r.status === 200 && r.data.action && r.data.action.type === 'cancel-loan', r.data.action);
  check('ação lista o empréstimo #4 ativo', (r.data.action.loans || []).some((l) => l.id === loanId4), r.data.action && r.data.action.loans);
  r = await api('/api/support/message', { method: 'POST', body: JSON.stringify({ message: 'quero cancelar meu empréstimo' }) }, clientToken);
  check('texto livre "quero cancelar" devolve ação cancel-loan', r.status === 200 && r.data.action && r.data.action.type === 'cancel-loan', r.data.action);
  r = await api('/api/support/cancel-loan', { method: 'POST', body: JSON.stringify({ loanId: loanId4 }) }, client2Token);
  check('outro cliente cancelar é 403', r.status === 403, r.data);
  r = await api('/api/support/cancel-loan', { method: 'POST', body: JSON.stringify({ loanId: loanId4 }) }, clientToken);
  check('cancelar pelo chat ok', r.status === 200 && r.data.status === 'cancelled', r.data);
  check('cobrança local marcada como cancelada', r.data.localCancelled === 1, r.data);
  check('tentativa de cancelar cobrança Asaas registrada como falha (chave falsa)', r.data.asaasFailures && r.data.asaasFailures.length === 1, r.data.asaasFailures);
  r = await api(`/api/loan/${loanId4}`, { method: 'GET' }, adminToken);
  check('empréstimo #4 cancelado', r.data.loan.status === 'cancelled', r.data.loan);
  const ch2 = await dbc.execute({ sql: 'SELECT provider_status FROM installment_charges WHERE loan_id = ? AND installment = 2', args: [loanId4] });
  check('cobrança Asaas falsa continua PENDING (não apagada sem sucesso)', ch2.rows[0] && ch2.rows[0].provider_status === 'PENDING', ch2.rows[0]);
  r = await api('/api/support/cancel-loan', { method: 'POST', body: JSON.stringify({ loanId: loanId4 }) }, clientToken);
  check('cancelar empréstimo já cancelado é recusado', r.status === 400, r.data);
  r = await api('/api/support/cancel-loan', { method: 'POST', body: JSON.stringify({ loanId }) }, clientToken);
  check('cancelar empréstimo quitado é recusado', r.status === 400, r.data);
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanId4, installment: 3, method: 'pix' }) }, adminToken);
  check('cobrança em empréstimo cancelado pelo chat é recusada', r.status === 400, r.data);
  r = await api('/api/admin/support-chats', { method: 'GET' }, adminToken);
  const mariaChat = (r.data.chats || []).find((c) => c.clientCpf === '11144477735');
  check('admin vê o cancelamento na conversa do atendimento', mariaChat && mariaChat.messages.some((m) => m.text.includes('cancelado')), mariaChat && mariaChat.messages.map((m) => m.text));

  // Empréstimo #5: R$ 50 em 5x (parcela R$ 13,50) — para a devolução.
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Maria Teste', cpf: '11144477735', email: 'maria@teste.com', phone: '81991000001',
    amount: 50, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'maria@teste.com',
  }) }, clientToken);
  check('nono pedido ok', r.status === 200 && r.data.ok, r.data);
  const appId9 = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appId9, approve: true, approvedAmount: 50, approvedInstallments: 5 }) }, adminToken);
  check('aprovação direta cria empréstimo #5', r.status === 200 && r.data.status === 'approved', r.data);
  const loanId5 = r.data.loanId;
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanId5, installment: 1, method: 'pix' }) }, clientToken);
  check('cobrança Pix local do empréstimo #5', r.status === 200 && r.data.provider === 'local', r.data);
  r = await api('/api/record-payment', { method: 'POST', body: JSON.stringify({ loanId: loanId5, installment: 1, amount: 13.5, method: 'Pix' }) }, adminToken);
  check('pagamento parcela 1 do empréstimo #5', r.status === 200 && r.data.ok, r.data);
  // Cobrança Asaas FALSA recebida na parcela 1 (boleto, para não conflitar
  // com o Pix local): o pedido de devolução a referencia e a aprovação
  // tenta o estorno de verdade no Asaas (que falha com a chave falsa).
  await dbc.execute({ sql: `INSERT INTO installment_charges (loan_id, installment, amount, due_date, method, code, barcode, provider, provider_payment_id, provider_status, created_at) VALUES (?, 1, 13.5, ?, 'boleto', NULL, NULL, 'asaas', 'pay_falso_estornar_123', 'RECEIVED', ?)`, args: [loanId5, todayD, new Date().toISOString()] });
  // Tópico 'devolucao' devolve a ação com as parcelas pagas.
  r = await api('/api/support/message', { method: 'POST', body: JSON.stringify({ topic: 'devolucao' }) }, clientToken);
  check('tópico devolucao devolve ação refund', r.status === 200 && r.data.action && r.data.action.type === 'refund', r.data.action);
  check('ação lista a parcela 1 paga do empréstimo #5', (r.data.action.paidInstallments || []).some((p) => p.loanId === loanId5 && p.installment === 1 && p.amount === 13.5), r.data.action && r.data.action.paidInstallments);
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId: loanId5, installment: 2, reason: 'teste' }) }, clientToken);
  check('devolução de parcela não paga é recusada', r.status === 400, r.data);
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId: loanId5, installment: 1, reason: 'teste' }) }, client2Token);
  check('outro cliente pedir devolução é 403', r.status === 403, r.data);
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId: loanId5, installment: 1, reason: 'cobrei errado' }) }, clientToken);
  check('pedido de devolução criado (pendente, nada estornado)', r.status === 200 && r.data.status === 'pending' && r.data.amount === 13.5, r.data);
  const refundId1 = r.data.id;
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa sem saída de estorno antes da aprovação', !r.data.entries.some((e) => (e.description || '').startsWith('Estorno')), r.data.entries.map((e) => e.description));
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId: loanId5, installment: 1 }) }, clientToken);
  check('segundo pedido pendente da mesma parcela é recusado', r.status === 400, r.data);
  r = await api('/api/support/refunds', { method: 'GET' }, clientToken);
  check('cliente vê o pedido de devolução pendente', (r.data.refunds || []).some((x) => x.id === refundId1 && x.status === 'pending'), r.data.refunds);
  r = await api('/api/admin/refund-requests', { method: 'GET' }, adminToken);
  check('admin vê o pedido de devolução', (r.data.refunds || []).some((x) => x.id === refundId1 && x.status === 'pending'), r.data.refunds);
  // Admin aprova com chave falsa: o estorno falha no Asaas, erro visível, sem mexer no caixa.
  r = await api(`/api/admin/refund-requests/${refundId1}/review`, { method: 'POST', body: JSON.stringify({ approve: true }) }, adminToken);
  check('aprovar com chave falsa -> status failed', r.status === 200 && r.data.status === 'failed' && !!r.data.error, r.data);
  r = await api('/api/admin/refund-requests', { method: 'GET' }, adminToken);
  const failedReq = (r.data.refunds || []).find((x) => x.id === refundId1);
  check('pedido falho guarda a mensagem de erro', failedReq && failedReq.status === 'failed' && !!failedReq.errorMessage, failedReq);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa sem saída de estorno após falha', !r.data.entries.some((e) => (e.description || '').startsWith('Estorno')), r.data.entries.map((e) => e.description));
  r = await api('/api/support/refunds', { method: 'GET' }, clientToken);
  check('cliente vê o pedido como erro no estorno', (r.data.refunds || []).some((x) => x.id === refundId1 && x.status === 'failed'), r.data.refunds);
  // Pedido refeito após a falha é permitido; admin recusa.
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId: loanId5, installment: 1, reason: 'tentar de novo' }) }, clientToken);
  check('pedido após falha pode ser refeito', r.status === 200 && r.data.status === 'pending', r.data);
  const refundId3 = r.data.id;
  r = await api(`/api/admin/refund-requests/${refundId3}/review`, { method: 'POST', body: JSON.stringify({ approve: false }) }, adminToken);
  check('admin recusa o pedido refeito', r.status === 200 && r.data.status === 'rejected', r.data);
  // Admin recusa outro pedido (parcela 1 do empréstimo quitado #1).
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId, installment: 1, reason: 'não quero mais' }) }, clientToken);
  check('pedido de devolução do empréstimo quitado criado', r.status === 200 && r.data.status === 'pending', r.data);
  const refundId2 = r.data.id;
  r = await api(`/api/admin/refund-requests/${refundId2}/review`, { method: 'POST', body: JSON.stringify({ approve: false }) }, adminToken);
  check('admin recusa o pedido', r.status === 200 && r.data.status === 'rejected', r.data);
  r = await api(`/api/admin/refund-requests/${refundId2}/review`, { method: 'POST', body: JSON.stringify({ approve: false }) }, adminToken);
  check('revisar pedido já analisado é recusado', r.status === 400, r.data);
  r = await api('/api/support/refunds', { method: 'GET' }, clientToken);
  check('cliente vê o pedido recusado', (r.data.refunds || []).some((x) => x.id === refundId2 && x.status === 'rejected'), r.data.refunds);

  // Pedido direto no chat.
  r = await api('/api/support/message', { method: 'POST', body: JSON.stringify({ topic: 'pedido-chat' }) }, clientToken);
  check('tópico pedido-chat devolve ação order', r.status === 200 && r.data.action && r.data.action.type === 'order', r.data.action);
  check('perfil da cliente está completo para pedir pelo chat', r.data.action.profileComplete === true, r.data.action);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 5, installments: 5 }) }, clientToken);
  check('pedido pelo chat de R$ 5 é recusado', r.status === 400, r.data);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 600, installments: 5 }) }, clientToken);
  check('pedido pelo chat de R$ 600 é recusado', r.status === 400, r.data);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 100, installments: 31 }) }, clientToken);
  check('pedido pelo chat com 31 parcelas é recusado', r.status === 400, r.data);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 100, installments: 0 }) }, clientToken);
  check('pedido pelo chat com 0 parcelas é recusado', r.status === 400, r.data);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 100, installments: 40 }) }, clientToken);
  check('pedido pelo chat com 40 parcelas é recusado', r.status === 400, r.data);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 100, installments: 5 }) }, client2Token);
  check('pedido pelo chat sem dados completos é recusado', r.status === 400, r.data);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 100, installments: 5 }) }, clientToken);
  check('pedido pelo chat ok', r.status === 200 && r.data.ok && r.data.source === 'chat', r.data);
  check('pedido pelo chat: resposta sem valor da parcela/total', r.data.installmentAmount === undefined && r.data.totalToPay === undefined, r.data);
  const chatAppId = r.data.id;
  r = await api('/api/applications', { method: 'GET' }, adminToken);
  const chatApp = (r.data.applications || []).find((a) => a.id === chatAppId);
  check('admin vê o pedido feito pelo chat', chatApp && chatApp.source === 'chat', chatApp);
  check('pedido do chat traz a selfie salva (hasSelfie)', chatApp && chatApp.hasSelfie === true, chatApp && chatApp.hasSelfie);
  check('pedido do chat começa como não visto', chatApp && chatApp.seenByAdmin === false, chatApp);
  check('contagem de pedidos não vistos inclui o pedido do chat', r.data.unseenPending === 1 && r.data.unseenChatOrders === 1, { unseenPending: r.data.unseenPending, unseenChatOrders: r.data.unseenChatOrders });
  r = await api('/api/summary', { method: 'GET' }, adminToken);
  check('summary traz pedidos não vistos e nenhuma devolução pendente', r.data.unseenPending === 1 && r.data.unseenChatOrders === 1 && r.data.pendingRefunds === 0, { unseenPending: r.data.unseenPending, unseenChatOrders: r.data.unseenChatOrders, pendingRefunds: r.data.pendingRefunds });
  r = await api(`/api/application/${chatAppId}/mark-seen`, { method: 'POST', body: '{}' }, adminToken);
  check('mark-seen ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/applications', { method: 'GET' }, adminToken);
  const chatAppSeen = (r.data.applications || []).find((a) => a.id === chatAppId);
  check('pedido marcado como visto', chatAppSeen && chatAppSeen.seenByAdmin === true, chatAppSeen);
  check('após marcar como visto, nenhum pedido não visto', r.data.unseenPending === 0, { unseenPending: r.data.unseenPending });
  r = await api('/api/admin/support-chats', { method: 'GET' }, adminToken);
  const mariaChat2 = (r.data.chats || []).find((c) => c.clientCpf === '11144477735');
  check('admin vê o pedido do chat na conversa', mariaChat2 && mariaChat2.messages.some((m) => m.text.includes('Pedido #' + chatAppId + ' criado pelo chat')), mariaChat2 && mariaChat2.messages.map((m) => m.text));

  console.log('== 17. excluir cliente + limpar histórico ==');
  // Cliente com empréstimo ativo, cobrança Pix e conversa de atendimento.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Ana Teste', cpf: '98765432100', email: 'ana.teste@teste.com', phone: '81991000021', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('client-register Ana ok', r.status === 200 && r.data.ok && r.data.token, r.data);
  const anaNascToken = r.data.token;
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'ana.teste@teste.com',
    proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comprovante.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  }) }, anaNascToken);
  check('perfil da Ana salvo', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Ana Teste', cpf: '98765432100', email: 'ana.teste@teste.com', phone: '81991000021',
    amount: 100, installments: 5,
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'ana.teste@teste.com',
  }) }, anaNascToken);
  check('pedido da Ana ok', r.status === 200 && r.data.ok, r.data);
  const anaAppId = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: anaAppId, approve: true, approvedAmount: 100, approvedInstallments: 5 }) }, adminToken);
  check('aprovação da Ana cria empréstimo ativo', r.status === 200 && r.data.status === 'approved' && r.data.loanId, r.data);
  const anaLoanId = r.data.loanId;
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: anaLoanId, installment: 1, method: 'pix' }) }, anaNascToken);
  check('cobrança Pix da Ana gerada', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/support/message', { method: 'POST', body: JSON.stringify({ message: 'quanto custa os juros da parcela?' }) }, anaNascToken);
  check('conversa de atendimento da Ana criada', r.status === 200 && r.data.ok, r.data);

  // Guardas da exclusão de cliente.
  r = await api('/api/delete-client', { method: 'POST', body: JSON.stringify({ cpf: '98765432100', confirmation: 'EXCLUIR' }) });
  check('excluir cliente sem token é 401', r.status === 401, r.data);
  r = await api('/api/delete-client', { method: 'POST', body: JSON.stringify({ cpf: '98765432100', confirmation: 'EXCLUIR' }) }, clientToken);
  check('cliente comum excluir é 403', r.status === 403, r.data);
  r = await api('/api/delete-client', { method: 'POST', body: JSON.stringify({ cpf: '98765432100', confirmation: 'errado' }) }, adminToken);
  check('excluir sem digitar EXCLUIR é recusado', r.status === 400, r.data);
  r = await api('/api/delete-client', { method: 'POST', body: JSON.stringify({ cpf: '00000000000', confirmation: 'EXCLUIR' }) }, adminToken);
  check('excluir cliente inexistente é 404', r.status === 404, r.data);

  // O administrador não pode excluir a própria conta.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Admin Como Cliente', cpf: '12345678909', email: 'admincliente@teste.com', phone: '81991000014', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('cadastro de cliente com CPF do admin ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/delete-client', { method: 'POST', body: JSON.stringify({ cpf: '12345678909', confirmation: 'EXCLUIR' }) }, adminToken);
  check('excluir a própria conta de administrador é recusado', r.status === 400, r.data);

  // Exclusão da Ana: cancela o empréstimo ativo e apaga tudo.
  r = await api('/api/delete-client', { method: 'POST', body: JSON.stringify({ cpf: '98765432100', confirmation: 'EXCLUIR' }) }, adminToken);
  check('excluir cliente com empréstimo ativo ok', r.status === 200 && r.data.ok && r.data.loans === 1 && r.data.cancelledLoans === 1 && r.data.applications === 1, r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('empréstimo da Ana some da lista', !(r.data.loans || []).some((l) => l.id === anaLoanId), (r.data.loans || []).map((l) => l.id));
  r = await api('/api/applications', { method: 'GET' }, adminToken);
  check('pedido da Ana some da lista', !(r.data.applications || []).some((a) => a.id === anaAppId), (r.data.applications || []).map((a) => a.id));
  r = await api('/api/asaas-customers', { method: 'GET' }, adminToken);
  check('Ana some da lista de clientes', !(r.data.customers || []).some((c) => c.cpf === '98765432100'), (r.data.customers || []).map((c) => c.cpf));
  r = await api('/api/admin/customers/98765432100/overview', { method: 'GET' }, adminToken);
  check('ficha da Ana não existe mais (404)', r.status === 404, r.data);
  const prSelAna = await fetch(BASE + '/api/admin/selfie/98765432100', { headers: { Authorization: 'Bearer ' + adminToken } });
  check('selfie da Ana é apagada junto com o cliente (404)', prSelAna.status === 404, { status: prSelAna.status });
  r = await api('/api/admin/support-chats', { method: 'GET' }, adminToken);
  check('conversa da Ana some do atendimento', !(r.data.chats || []).some((c) => c.clientCpf === '98765432100'), (r.data.chats || []).map((c) => c.clientCpf));
  r = await api('/api/my-account', { method: 'GET' }, anaNascToken);
  check('sessão da Ana morre com a exclusão', r.status === 401, r.data);
  r = await api('/api/login', { method: 'POST', body: JSON.stringify({ email: 'ana.teste@teste.com', cpf: '98765432100', password: 'Teste1234' }) });
  check('login da Ana não funciona mais', r.status !== 200, r.data);
  r = await api('/api/admin-audit', { method: 'GET' }, adminToken);
  check('auditoria registra delete_client', (r.data.audit || []).some((a) => a.action === 'delete_client'), (r.data.audit || []).map((a) => a.action));

  // Cliente sem empréstimos nem pedidos.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Bruno Teste', cpf: '12312312387', email: 'bruno@teste.com', phone: '81991000022', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('client-register Bruno ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/delete-client', { method: 'POST', body: JSON.stringify({ cpf: '12312312387', confirmation: 'EXCLUIR' }) }, adminToken);
  check('excluir cliente sem empréstimos ok', r.status === 200 && r.data.ok && r.data.loans === 0 && r.data.applications === 0, r.data);
  r = await api('/api/asaas-customers', { method: 'GET' }, adminToken);
  check('Bruno some da lista de clientes', !(r.data.customers || []).some((c) => c.cpf === '12312312387'), (r.data.customers || []).map((c) => c.cpf));

  // Limpar histórico: só os cancelados vão embora.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Carla Teste', cpf: '45645645600', email: 'carla@teste.com', phone: '81991000013', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('client-register Carla ok', r.status === 200 && r.data.ok, r.data);
  const carlaToken = r.data.token;
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({
    addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'carla@teste.com',
    proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comprovante.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  }) }, carlaToken);
  check('perfil da Carla salvo', r.status === 200 && r.data.ok, r.data);
  async function carlaLoan(amount) {
    const rr = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
      fullName: 'Carla Teste', cpf: '45645645600', email: 'carla@teste.com', phone: '81991000013',
      amount, installments: 5,
      addressCep: '55700000', addressStreet: 'Rua Teste', addressNumber: '10', addressNeighborhood: 'Centro',
      addressCity: 'Surubim', addressState: 'PE', pixKey: 'carla@teste.com',
    }) }, carlaToken);
    const rv = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: rr.data.id, approve: true, approvedAmount: amount, approvedInstallments: 5 }) }, adminToken);
    return rv.data.loanId;
  }
  const carlaLoan1 = await carlaLoan(60);
  const carlaLoan2 = await carlaLoan(40);
  check('dois empréstimos da Carla criados', !!carlaLoan1 && !!carlaLoan2, { carlaLoan1, carlaLoan2 });
  r = await api('/api/cancel-loan', { method: 'POST', body: JSON.stringify({ loanId: carlaLoan1 }) }, adminToken);
  check('cancelar primeiro empréstimo da Carla', r.status === 200 && r.data.status === 'cancelled', r.data);
  r = await api('/api/delete-cancelled-loans', { method: 'POST', body: JSON.stringify({ confirmation: 'errado' }) }, adminToken);
  check('limpar histórico sem EXCLUIR é recusado', r.status === 400, r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  const cancelledBefore = (r.data.loans || []).filter((l) => l.status === 'cancelled').length;
  r = await api('/api/delete-cancelled-loans', { method: 'POST', body: JSON.stringify({ confirmation: 'EXCLUIR' }) }, adminToken);
  check('limpar histórico apaga todos os cancelados', r.status === 200 && r.data.ok && r.data.deleted === cancelledBefore && cancelledBefore >= 1, { deleted: r.data.deleted, cancelledBefore });
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('empréstimo cancelado da Carla sumiu', !(r.data.loans || []).some((l) => l.id === carlaLoan1), (r.data.loans || []).map((l) => l.id));
  check('empréstimo ativo da Carla continua', (r.data.loans || []).some((l) => l.id === carlaLoan2 && l.status === 'active'), (r.data.loans || []).map((l) => l.id + ':' + l.status));
  check('empréstimos pagos continuam', (r.data.loans || []).some((l) => l.id === loanId && l.status === 'paid'), (r.data.loans || []).map((l) => l.id + ':' + l.status));

  // Frontend: os fluxos novos existem na tela.
  const html2 = fs.readFileSync(require('node:path').join(__dirname, 'public/index.html'), 'utf8');
  check('frontend tem ação de cancelar no chat', html2.includes('/api/support/cancel-loan'), null);
  check('frontend tem ação de devolução no chat', html2.includes('/api/support/refund-request'), null);
  check('frontend tem pedido pelo chat', html2.includes('/api/support/order'), null);
  check('frontend marca pedido como feito pelo chat', html2.includes('Pelo chat'), null);
  check('frontend tem selo de pedidos não vistos', html2.includes('tab-badge-pedidos') && html2.includes('Não visto'), null);
  check('frontend tem seção de devoluções no atendimento do admin', html2.includes('/api/admin/refund-requests'), null);
  check('frontend mostra devoluções na aba Acompanhar', html2.includes('track-refunds-list'), null);
  check('frontend mostra parcela estornada', html2.includes('Estornada'), null);
  check('frontend tem exclusão de cliente', html2.includes('/api/delete-client') && html2.includes('Excluir cliente'), null);
  check('frontend tem limpar histórico de cancelados', html2.includes('Limpar histórico') && html2.includes('/api/delete-cancelled-loans'), null);
  check('frontend tem solicitação em 3 passos (Dados, Documentos, Revisão)', html2.includes('Passo 1 de 3: Dados') && html2.includes('Passo 2 de 3: Documentos') && html2.includes('Passo 3 de 3: Revisão'), null);
  check('frontend tem documentos guiados um por vez com progresso', html2.includes('Documento ${') && html2.includes('de ${total}') && html2.includes('Toque para enviar'), null);
  check('frontend tem selfie com o documento (regras + dica de memória)', html2.includes('Selfie com o documento') && html2.includes('memória insuficiente') && html2.includes('f-selfie'), null);
  check('frontend mostra selfie ao admin (pedido e ficha)', html2.includes('/selfie') && html2.includes('btn-ov-selfie'), null);

  console.log('== 18. consulta de crédito (Serasa via Asaas simulado) ==');
  // Asaas simulado em HTTP local: responde /myAccount (validação da chave),
  // /customers (sincronização), /payments (inadimplência no Asaas) e
  // /creditBureauReport (a consulta Serasa: devolve um relatório em PDF,
  // como o Asaas de verdade — o JSON só traz id, data, CPF e o link).
  const MOCK_ASAAS_PORT = 3458;
  const FAKE_PDF = Buffer.from('%PDF-1.4\n% relatorio Serasa simulado\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
  const mockAsaas = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && u.pathname === '/myAccount') return send(200, { name: 'Conta Mock Asaas', email: 'mock@asaas.test' });
    if (req.method === 'GET' && u.pathname === '/customers') return send(200, { data: [] });
    if (req.method === 'POST' && u.pathname === '/customers') return send(200, { id: 'cus_mock_1' });
    if (req.method === 'PUT' && u.pathname.startsWith('/customers/')) return send(200, { id: u.pathname.split('/')[2] });
    if (req.method === 'GET' && u.pathname === '/payments') return send(200, { data: [] });
    if (req.method === 'POST' && u.pathname === '/creditBureauReport') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch {}
        send(200, { id: 'rep_mock_1', dateCreated: new Date().toISOString(), cpfCnpj: parsed.cpfCnpj || '11144477735', downloadUrl: `http://127.0.0.1:${MOCK_ASAAS_PORT}/creditBureauReport/rep_mock_1/download`, reportFile: FAKE_PDF.toString('base64') });
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/creditBureauReport/rep_mock_1/download') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="consulta-serasa.pdf"' });
      return res.end(FAKE_PDF);
    }
    send(404, { errors: [{ code: 'not_found', description: 'Rota não encontrada no Asaas simulado' }] });
  });
  await new Promise((resolve) => mockAsaas.listen(MOCK_ASAAS_PORT, '127.0.0.1', resolve));
  // O servidor precisa reiniciar com ASAAS_BASE_URL apontando para o mock.
  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 800));
  server = await startServer({ ASAAS_BASE_URL: `http://127.0.0.1:${MOCK_ASAAS_PORT}` });
  console.log('  servidor reiniciado contra o Asaas simulado');

  // Salvar a chave pela rota: valida contra o mock e migra os clientes.
  r = await api('/api/asaas-settings', { method: 'POST', body: JSON.stringify({ accountCpf: '12345678909', environment: 'sandbox', apiKey: 'mock-chave-asaas-serasa-teste', adminPassword: 'Admin123' }) }, adminToken);
  check('salvar chave do Asaas contra o mock ok', r.status === 200 && r.data.ok, r.data);

  // Guardas da consulta.
  r = await api('/api/admin/credit-check', { method: 'POST', body: JSON.stringify({ cpf: '11144477735' }) });
  check('consultar Serasa sem token é 401', r.status === 401, r.data);
  r = await api('/api/admin/credit-check', { method: 'POST', body: JSON.stringify({ cpf: '11144477735' }) }, clientToken);
  check('cliente comum consultar Serasa é 403', r.status === 403, r.data);
  r = await api('/api/admin/credit-check', { method: 'POST', body: JSON.stringify({ cpf: '123' }) }, adminToken);
  check('consultar Serasa com CPF inválido é 400', r.status === 400, r.data);

  // Consulta com sucesso (mock): relatório guardado, resultado ainda não registrado.
  r = await api('/api/admin/credit-check', { method: 'POST', body: JSON.stringify({ cpf: '11144477735' }) }, adminToken);
  check('consultar Serasa da Maria ok', r.status === 200 && r.data.ok && r.data.check && r.data.check.status === 'consultado' && r.data.check.reportId === 'rep_mock_1', r.data);
  const checkId = r.data.check && r.data.check.id;
  r = await api('/api/admin/credit-check/11144477735', { method: 'GET' }, adminToken);
  check('última consulta da Maria (aguardando leitura)', r.status === 200 && r.data.check && r.data.check.id === checkId && r.data.check.negativado === null && r.data.asaasConnected === true, r.data);
  r = await api('/api/admin/credit-check/11144477735', { method: 'GET' });
  check('última consulta sem token é 401', r.status === 401, r.data);

  // Download do PDF do relatório (via proxy com o token).
  const dl = await fetch(BASE + '/api/admin/credit-check/' + checkId + '/download', { headers: { Authorization: 'Bearer ' + adminToken } });
  const dlBuf = Buffer.from(await dl.arrayBuffer());
  check('baixar relatório em PDF ok', dl.status === 200 && dl.headers.get('content-type') === 'application/pdf' && dlBuf.slice(0, 5).toString() === '%PDF-', { status: dl.status, ct: dl.headers.get('content-type') });
  const dlNo = await fetch(BASE + '/api/admin/credit-check/' + checkId + '/download');
  check('baixar relatório sem token é 401', dlNo.status === 401, dlNo.status);

  // Registrar o resultado lido no PDF: negativada, 2 dívidas, R$ 350,50.
  r = await api('/api/admin/credit-check/' + checkId + '/result', { method: 'POST', body: JSON.stringify({ negativado: true, debtsCount: 2, totalAmount: 350.50 }) }, adminToken);
  check('registrar resultado negativado ok', r.status === 200 && r.data.check.negativado === true && r.data.check.debtsCount === 2 && r.data.check.totalAmount === 350.5, r.data);
  r = await api('/api/admin/credit-check/' + checkId + '/result', { method: 'POST', body: JSON.stringify({ negativado: 'sim' }) }, adminToken);
  check('registrar resultado sem booleano é 400', r.status === 400, r.data);
  r = await api('/api/admin/credit-check/999999/result', { method: 'POST', body: JSON.stringify({ negativado: false }) }, adminToken);
  check('registrar resultado de consulta inexistente é 404', r.status === 404, r.data);

  // A ficha do cliente traz a consulta (selo "Negativado").
  r = await api('/api/admin/customers/11144477735/overview', { method: 'GET' }, adminToken);
  check('ficha da Maria traz a consulta Serasa', r.status === 200 && r.data.creditCheck && r.data.creditCheck.negativado === true && r.data.creditCheck.debtsCount === 2 && r.data.creditCheck.totalAmount === 350.5, r.data.creditCheck);
  r = await api('/api/admin-audit', { method: 'GET' }, adminToken);
  check('auditoria registra credit_check e credit_check_result', (r.data.audit || []).some((a) => a.action === 'credit_check') && (r.data.audit || []).some((a) => a.action === 'credit_check_result'), (r.data.audit || []).map((a) => a.action));

  // A consulta some junto quando o cliente é excluído.
  r = await api('/api/delete-client', { method: 'POST', body: JSON.stringify({ cpf: '45645645600', confirmation: 'EXCLUIR' }) }, adminToken);
  check('excluir a Carla ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/admin/credit-check/45645645600', { method: 'GET' }, adminToken);
  check('consulta da Carla some com a exclusão', r.status === 200 && r.data.check === null, r.data);

  // Caminho de erro: Asaas fora do ar — a tentativa fica registrada como erro.
  await new Promise((resolve) => mockAsaas.close(resolve));
  r = await api('/api/admin/credit-check', { method: 'POST', body: JSON.stringify({ cpf: '13579246828' }) }, adminToken);
  check('consultar Serasa com Asaas fora do ar é 400', r.status === 400, r.data);
  r = await api('/api/admin/credit-check/13579246828', { method: 'GET' }, adminToken);
  check('tentativa que falhou fica registrada como erro', r.status === 200 && r.data.check && r.data.check.status === 'erro' && !!r.data.check.errorMessage, r.data.check);

  // Frontend: a consulta existe na ficha, na análise do pedido e na aba Asaas.
  check('frontend tem consulta Serasa', html2.includes('/api/admin/credit-check') && html2.includes('Consultar Serasa'), null);
  check('frontend tem selo de negativado / sem dívidas / não consultado', html2.includes('Negativado') && html2.includes('Sem dívidas encontradas') && html2.includes('Não consultado'), null);
  check('frontend tem consulta Serasa na análise do pedido', html2.includes('app-credit'), null);
  check('frontend tem cartão da consulta na aba Asaas', html2.includes('Consulta de crédito (Serasa)'), null);

  console.log('== 19. consulta de crédito (Serasa direto simulado) ==');
  // Serasa simulado em HTTP local: login OAuth no IAM (Basic Auth com
  // clientId:clientSecret, devolve bearer token de 1 hora) e o endpoint
  // de consulta de crédito (resposta no formato "Serasa Recomenda":
  // anotacoesNegativas com totais de PEFIN/REFIN e bloco score).
  const MOCK_SERASA_PORT = 3459;
  let serasaLoginCount = 0;
  const mockSerasa = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'POST' && u.pathname === '/security/iam/v1/client-identities/login') {
      serasaLoginCount++;
      const want = 'Basic ' + Buffer.from('mock-serasa-client-id:mock-serasa-client-secret').toString('base64');
      if (req.headers.authorization !== want) return send(401, { message: 'credenciais inválidas' });
      return send(201, { accessToken: 'mock-serasa-token', tokenType: 'Bearer', expiresIn: 3600 });
    }
    if (req.method === 'POST' && u.pathname === '/consulta') {
      if (req.headers.authorization !== 'Bearer mock-serasa-token') return send(401, { message: 'token inválido' });
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch {}
        const cpf = String(parsed.cpf || '');
        if (cpf === '11144477735') {
          return send(200, {
            numero_proposta: 'prop_mock_1',
            anotacoesNegativas: {
              quantidadeTotalPefin: 2, valorTotalPefin: 350.50,
              quantidadeTotalRefin: 1, valorTotalRefin: 120.00,
              quantidadeTotalDividaVencida: 0, valorTotalDividaVencida: 0,
              quantidadeTotalProtesto: 0, valorTotalProtesto: 0,
            },
            score: { score: 420, probabilidadePagamento: 0.35, mensagemScore: 'Score baixo' },
          });
        }
        if (cpf === '24681357928') {
          return send(200, {
            numero_proposta: 'prop_mock_2',
            anotacoesNegativas: {
              quantidadeTotalPefin: 0, valorTotalPefin: 0,
              quantidadeTotalRefin: 0, valorTotalRefin: 0,
              quantidadeTotalDividaVencida: 0, valorTotalDividaVencida: 0,
              quantidadeTotalProtesto: 0, valorTotalProtesto: 0,
            },
            score: { score: 800, probabilidadePagamento: 0.92, mensagemScore: 'Score alto' },
          });
        }
        if (cpf === '22233344405') return send(200, { formatoDesconhecido: true, detalhe: 'resposta sem o resumo das dívidas' });
        return send(404, { message: 'CPF não encontrado no Serasa simulado' });
      });
      return;
    }
    send(404, { message: 'Rota não encontrada no Serasa simulado' });
  });
  await new Promise((resolve) => mockSerasa.listen(MOCK_SERASA_PORT, '127.0.0.1', resolve));
  // O servidor precisa reiniciar com SERASA_DIRECT_BASE_URL apontando
  // para o mock (o Asaas simulado da seção 18 já foi fechado).
  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 800));
  server = await startServer({ SERASA_DIRECT_BASE_URL: `http://127.0.0.1:${MOCK_SERASA_PORT}` });
  console.log('  servidor reiniciado contra o Serasa simulado');

  // Guardas da consulta direta.
  r = await api('/api/admin/credit-check/serasa-direct', { method: 'POST', body: JSON.stringify({ cpf: '11144477735' }) });
  check('consultar Serasa direto sem token é 401', r.status === 401, r.data);
  r = await api('/api/admin/credit-check/serasa-direct', { method: 'POST', body: JSON.stringify({ cpf: '11144477735' }) }, clientToken);
  check('cliente comum consultar Serasa direto é 403', r.status === 403, r.data);
  r = await api('/api/admin/credit-check/serasa-direct', { method: 'POST', body: JSON.stringify({ cpf: '11144477735' }) }, adminToken);
  check('consultar Serasa direto sem configurar é 400', r.status === 400, r.data);
  r = await api('/api/admin/serasa-direct-settings', { method: 'GET' }, adminToken);
  check('config do Serasa direto começa vazia', r.status === 200 && r.data.settings && r.data.settings.configured === false, r.data);
  r = await api('/api/admin/serasa-direct-settings', { method: 'GET' });
  check('ver config do Serasa direto sem token é 401', r.status === 401, r.data);

  // Salvar as credenciais: senha errada, campos faltando, URL inválida.
  r = await api('/api/admin/serasa-direct-settings', { method: 'POST', body: JSON.stringify({ clientId: 'mock-serasa-client-id', clientSecret: 'mock-serasa-client-secret', environment: 'homologacao', endpointUrl: `http://127.0.0.1:${MOCK_SERASA_PORT}/consulta`, adminPassword: 'errada' }) }, adminToken);
  check('salvar Serasa direto com senha errada é 401', r.status === 401, r.data);
  r = await api('/api/admin/serasa-direct-settings', { method: 'POST', body: JSON.stringify({ clientId: 'mock-serasa-client-id', clientSecret: '', environment: 'homologacao', adminPassword: 'Admin123' }) }, adminToken);
  check('salvar Serasa direto sem o segredo é 400', r.status === 400, r.data);
  r = await api('/api/admin/serasa-direct-settings', { method: 'POST', body: JSON.stringify({ clientId: 'mock-serasa-client-id', clientSecret: 'x', environment: 'homologacao', endpointUrl: 'notaurl', adminPassword: 'Admin123' }) }, adminToken);
  check('salvar Serasa direto com URL inválida é 400', r.status === 400, r.data);

  // Credenciais erradas: o teste de login falha e a consulta também.
  r = await api('/api/admin/serasa-direct-settings', { method: 'POST', body: JSON.stringify({ clientId: 'mock-serasa-client-id', clientSecret: 'segredo-errado', environment: 'homologacao', endpointUrl: `http://127.0.0.1:${MOCK_SERASA_PORT}/consulta`, adminPassword: 'Admin123' }) }, adminToken);
  check('salvar Serasa direto com credencial errada ok (só valida no login)', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/admin/serasa-direct-settings/test', { method: 'POST', body: '{}' }, adminToken);
  check('testar login do Serasa direto com credencial errada é 400', r.status === 400, r.data);
  r = await api('/api/admin/credit-check/serasa-direct', { method: 'POST', body: JSON.stringify({ cpf: '11144477735' }) }, adminToken);
  check('consultar Serasa direto com credencial errada é 400', r.status === 400, r.data);
  r = await api('/api/admin/credit-check/11144477735', { method: 'GET' }, adminToken);
  check('tentativa direta que falhou fica registrada como erro', r.status === 200 && r.data.check && r.data.check.status === 'erro' && r.data.check.provider === 'serasa-direct', r.data.check);

  // Credenciais certas: o segredo nunca volta para o navegador.
  r = await api('/api/admin/serasa-direct-settings', { method: 'POST', body: JSON.stringify({ clientId: 'mock-serasa-client-id', clientSecret: 'mock-serasa-client-secret', environment: 'homologacao', endpointUrl: `http://127.0.0.1:${MOCK_SERASA_PORT}/consulta`, adminPassword: 'Admin123' }) }, adminToken);
  check('salvar Serasa direto ok', r.status === 200 && r.data.ok && r.data.settings.configured === true && r.data.settings.endpointConfigured === true, r.data);
  r = await api('/api/admin/serasa-direct-settings', { method: 'GET' }, adminToken);
  check('segredo do Serasa direto não volta na leitura (só máscara do client id)', r.status === 200 && !JSON.stringify(r.data).includes('mock-serasa-client-secret') && (r.data.settings.maskedClientId || '').endsWith('t-id'), r.data);

  // Testar só o login (não consulta, não cobra): o token é gerado 1 vez.
  // (contagem: 1 no teste com a credencial errada, 1 na consulta com a
  // credencial errada, 1 agora com a credencial certa.)
  r = await api('/api/admin/serasa-direct-settings/test', { method: 'POST', body: '{}' }, adminToken);
  check('testar login do Serasa direto ok', r.status === 200 && r.data.ok && serasaLoginCount === 3, { status: r.status, logins: serasaLoginCount });

  // Consulta com dívidas (Maria): o resumo já vem registrado (3 dívidas,
  // total R$ 470,50, score 420) e o token é reutilizado (login só 2 vezes).
  r = await api('/api/admin/credit-check/serasa-direct', { method: 'POST', body: JSON.stringify({ cpf: '11144477735' }) }, adminToken);
  check('consultar Serasa direto da Maria ok (negativada, 3 dívidas)', r.status === 200 && r.data.ok && r.data.check && r.data.check.status === 'consultado' && r.data.check.provider === 'serasa-direct' && r.data.check.negativado === true && r.data.check.debtsCount === 3 && r.data.check.totalAmount === 470.5 && r.data.check.score === 420 && r.data.check.reportId === 'prop_mock_1', r.data);
  check('token da Serasa reutilizado (sem novo login)', serasaLoginCount === 3, { logins: serasaLoginCount });

  // Consulta sem dívidas: negativado false, 0 dívidas, score 800.
  r = await api('/api/admin/credit-check/serasa-direct', { method: 'POST', body: JSON.stringify({ cpf: '24681357928' }) }, adminToken);
  check('consultar Serasa direto sem dívidas ok', r.status === 200 && r.data.check.negativado === false && r.data.check.debtsCount === 0 && r.data.check.totalAmount === 0 && r.data.check.score === 800, r.data);

  // Resposta em formato desconhecido: fica aguardando leitura e o
  // administrador registra o resultado manualmente (mesmo fluxo da Asaas).
  r = await api('/api/admin/credit-check/serasa-direct', { method: 'POST', body: JSON.stringify({ cpf: '22233344405' }) }, adminToken);
  check('consultar Serasa direto com formato desconhecido fica aguardando leitura', r.status === 200 && r.data.check.status === 'consultado' && r.data.check.negativado === null, r.data);
  const sdCheckId = r.data.check && r.data.check.id;
  r = await api('/api/admin/credit-check/' + sdCheckId + '/result', { method: 'POST', body: JSON.stringify({ negativado: true, debtsCount: 1, totalAmount: 50 }) }, adminToken);
  check('registrar resultado manual da consulta direta ok', r.status === 200 && r.data.check.negativado === true && r.data.check.debtsCount === 1 && r.data.check.totalAmount === 50, r.data);

  // A última consulta e a ficha trazem o provedor Serasa direto.
  r = await api('/api/admin/credit-check/11144477735', { method: 'GET' }, adminToken);
  check('última consulta da Maria é Serasa direto', r.status === 200 && r.data.check && r.data.check.provider === 'serasa-direct' && r.data.check.negativado === true && r.data.serasaDirectConfigured === true, r.data);
  r = await api('/api/admin/customers/11144477735/overview', { method: 'GET' }, adminToken);
  check('ficha da Maria traz a consulta Serasa direto', r.status === 200 && r.data.creditCheck && r.data.creditCheck.provider === 'serasa-direct' && r.data.creditCheck.debtsCount === 3 && r.data.serasaDirectConfigured === true, r.data.creditCheck);
  r = await api('/api/admin-audit', { method: 'GET' }, adminToken);
  check('auditoria registra a consulta Serasa direto', (r.data.audit || []).some((a) => a.action === 'credit_check' && String(a.details || '').includes('Serasa direto')), (r.data.audit || []).map((a) => a.action));

  // A via Asaas não foi quebrada: a tentativa antiga (erro) continua lá
  // com o provedor asaas-serasa e a chave do Asaas continua salva.
  r = await api('/api/admin/credit-check/13579246828', { method: 'GET' }, adminToken);
  check('consulta antiga via Asaas continua registrada', r.status === 200 && r.data.check && r.data.check.status === 'erro' && r.data.check.provider === 'asaas-serasa' && r.data.asaasConnected === true, r.data.check);
  r = await api('/api/asaas-settings', { method: 'GET' }, adminToken);
  check('chave do Asaas continua configurada', r.status === 200 && r.data.settings && r.data.settings.configured === true, r.data.settings);

  // Caminho de erro: Serasa fora do ar — a tentativa fica registrada.
  await new Promise((resolve) => mockSerasa.close(resolve));
  r = await api('/api/admin/credit-check/serasa-direct', { method: 'POST', body: JSON.stringify({ cpf: '13579246828' }) }, adminToken);
  check('consultar Serasa direto com Serasa fora do ar é 400', r.status === 400, r.data);
  r = await api('/api/admin/credit-check/13579246828', { method: 'GET' }, adminToken);
  check('tentativa direta que falhou fica registrada como erro', r.status === 200 && r.data.check && r.data.check.status === 'erro' && r.data.check.provider === 'serasa-direct' && !!r.data.check.errorMessage, r.data.check);

  // Frontend: o botão do Serasa direto e o cartão de credenciais existem.
  check('frontend tem botão do Serasa direto', html2.includes('Consultar Serasa direto') && html2.includes('/api/admin/credit-check/serasa-direct'), null);
  check('frontend tem cartão do Serasa direto na aba Asaas', html2.includes('Serasa direto (API)') && html2.includes('/api/admin/serasa-direct-settings'), null);

  console.log('== 20. correções da auditoria (exclusão, caixa e Pix local) ==');
  // Novo cliente + empréstimo para os testes de caixa e pagamento.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Joao Auditoria', cpf: '11122233396', email: 'joao@auditoria.test', phone: '81992000002', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('cliente da auditoria criado', r.status === 200 && r.data.token, r.data);
  const joaoToken = r.data.token;
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({
    addressCep: '55700000', addressStreet: 'Rua A', addressNumber: '10', addressNeighborhood: 'Centro', addressCity: 'Surubim', addressState: 'PE',
    pixKey: 'joao@auditoria.test', proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comp.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  }) }, joaoToken);
  check('perfil do Joao com comprovante e documento', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Joao Auditoria', cpf: '11122233396', email: 'joao@auditoria.test', phone: '81992000002',
    addressCep: '55700000', addressStreet: 'Rua A', addressNumber: '10', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'joao@auditoria.test', amount: 100, installments: 5,
  }) }, joaoToken);
  check('pedido do Joao ok', r.status === 200 && r.data.ok, r.data);
  const joaoApp = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: joaoApp, approve: true, approvedAmount: 100, approvedInstallments: 5 }) }, adminToken);
  check('pedido do Joao aprovado', r.status === 200 && r.data.status === 'approved', r.data);
  const joaoLoan = r.data.loanId;

  // Pagamento + exclusão de pagamento: o caixa volta junto.
  r = await api('/api/record-payment', { method: 'POST', body: JSON.stringify({ loanId: joaoLoan, installment: 1, amount: 27, method: 'Pix' }) }, adminToken);
  check('pagamento da parcela 1 do Joao', r.status === 200 && r.data.ok, r.data);
  r = await api(`/api/loan/${joaoLoan}`, { method: 'GET' }, adminToken);
  const joaoPayId = (r.data.payments || [])[0] && r.data.payments[0].id;
  check('pagamento registrado no empréstimo', !!joaoPayId, r.data.payments);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  const joaoEntry = (r.data.entries || []).find((e) => e.loan_id === joaoLoan && e.type === 'in' && e.amount === 27);
  check('caixa tem a entrada do pagamento do Joao', !!joaoEntry, (r.data.entries || []).map((e) => e.id + ':' + e.loan_id + ':' + e.amount));
  r = await api(`/api/cash-entry/${joaoEntry.id}`, { method: 'DELETE' }, adminToken);
  check('excluir lançamento ligado a empréstimo é 400', r.status === 400, r.data);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('lançamento do pagamento continua no caixa', (r.data.entries || []).some((e) => e.id === joaoEntry.id), null);
  r = await api(`/api/payment/${joaoPayId}`, { method: 'DELETE' }, adminToken);
  check('excluir pagamento ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('excluir pagamento remove a entrada do caixa', !(r.data.entries || []).some((e) => e.id === joaoEntry.id), null);
  r = await api(`/api/loan/${joaoLoan}`, { method: 'GET' }, adminToken);
  check('empréstimo volta ao total após excluir o pagamento', r.data.loan.remaining === 135 && r.data.loan.status === 'active', r.data.loan);
  r = await api(`/api/payment/${joaoPayId}`, { method: 'DELETE' }, adminToken);
  check('excluir pagamento inexistente é 404', r.status === 404, r.data);
  r = await api('/api/cash-entry/999999', { method: 'DELETE' }, adminToken);
  check('excluir lançamento inexistente é 404', r.status === 404, r.data);

  // Lançamento manual pode ser excluído (com o caixa coerente).
  r = await api('/api/cash-entry', { method: 'POST', body: JSON.stringify({ type: 'in', amount: 10, method: 'Dinheiro', description: 'teste auditoria' }) }, adminToken);
  check('lançamento manual criado', r.status === 200 && r.data.id, r.data);
  const manualId = r.data.id;
  r = await api(`/api/cash-entry/${manualId}`, { method: 'DELETE' }, adminToken);
  check('lançamento manual pode ser excluído', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('lançamento manual sumiu do caixa', !(r.data.entries || []).some((e) => e.id === manualId), null);

  // Exclusão de cliente pela rota simples agora é completa: a conta de
  // acesso não loga mais e os empréstimos somem junto.
  r = await api('/api/clients', { method: 'GET' }, adminToken);
  const joaoClient = (r.data.clients || []).find((c) => c.cpf === '11122233396');
  check('Joao está na lista de clientes', !!joaoClient, (r.data.clients || []).map((c) => c.cpf));
  r = await api(`/api/client/${joaoClient.id}`, { method: 'DELETE' }, adminToken);
  check('DELETE /api/client/:id exclui tudo', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/login', { method: 'POST', body: JSON.stringify({ email: 'joao@auditoria.test', cpf: '11122233396', password: 'Teste1234' }) });
  check('conta do cliente excluído não loga mais', r.status === 401, r.data);
  r = await api('/api/loans', { method: 'GET' }, adminToken);
  check('empréstimo do cliente excluído sumiu', !(r.data.loans || []).some((l) => l.id === joaoLoan), (r.data.loans || []).map((l) => l.id));
  r = await api('/api/clients', { method: 'GET' }, adminToken);
  check('cliente excluído sumiu da lista', !(r.data.clients || []).some((c) => c.cpf === '11122233396'), null);

  // Frontend: os textos e fluxos corrigidos existem na tela.
  check('frontend tem cartão da chave Pix no Caixa', html2.includes('Chave Pix para receber pagamentos') && html2.includes('/api/app-settings'), null);
  check('frontend não mostra mais "enviado em" no pedido', !html2.includes('enviado em'), null);
  check('frontend não oferece mais "manter o valor pedido"', !html2.includes('manter o valor pedido'), null);
  check('frontend tem mensagem de sucesso que sobrevive ao redesenho', html2.includes('showFlash') && html2.includes('flashMsg'), null);
  check('frontend exclui cliente da aba Clientes pelo fluxo completo', html2.includes('openDeleteClientModal'), null);
  check('frontend protege lançamento ligado a empréstimo', html2.includes('não pode ser excluído sozinho'), null);
  check('frontend desabilita consulta Serasa sem Asaas', html2.includes('Asaas não conectado — cole a chave na aba Asaas'), null);
  check('frontend tem botão para Meus dados no pedido pelo chat', html2.includes('btn-go-profile') && html2.includes('Ir para Meus dados'), null);

  console.log('== 21. fluxos de dinheiro no Asaas (desembolso e recebimentos, simulado) ==');
  // Asaas simulado com os endpoints de dinheiro: /transfers (envio Pix),
  // /payments (cobrança Pix + QR Code), /payments/:id (consulta de status),
  // DELETE /payments/:id (cancelamento) e POST /payments/:id/refund (estorno).
  // Os status de envio e de pagamento são controlados pelo teste para
  // simular o Asaas confirmando cada operação.
  const MOCK_MONEY_PORT = 3460;
  const moneyState = { transfers: [], payments: [], deletes: [], refunds: [], transferStatus: 'PENDING', paymentStatus: 'PENDING', paymentStatuses: {}, failTransfers: false };
  let moneyPaySeq = 0;
  const readJsonBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } }); });
  const mockMoney = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && u.pathname === '/myAccount') return send(200, { name: 'Conta Mock Asaas Dinheiro', email: 'mock@asaas.test' });
    if (req.method === 'GET' && u.pathname === '/customers') return send(200, { data: [] });
    if (req.method === 'POST' && u.pathname === '/customers') return send(200, { id: 'cus_money_1' });
    if (req.method === 'PUT' && u.pathname.startsWith('/customers/')) return send(200, { id: u.pathname.split('/')[2] });
    if (req.method === 'GET' && u.pathname === '/payments') return send(200, { data: [] });
    if (req.method === 'POST' && u.pathname === '/transfers') {
      const body = await readJsonBody(req);
      if (moneyState.failTransfers) return send(400, { errors: [{ code: 'insufficient_balance', description: 'Chave sem permissão de saque via API (simulado)' }] });
      moneyState.transfers.push(body);
      return send(200, { id: 'tra_money_' + moneyState.transfers.length, status: 'PENDING' });
    }
    if (req.method === 'GET' && u.pathname.startsWith('/transfers/')) {
      return send(200, { id: u.pathname.split('/')[2], status: moneyState.transferStatus });
    }
    if (req.method === 'POST' && u.pathname === '/payments') {
      const body = await readJsonBody(req);
      moneyPaySeq++;
      const id = 'pay_money_' + moneyPaySeq;
      moneyState.payments.push({ id, ...body });
      if (body.billingType === 'BOLETO') {
        return send(200, { id, status: 'PENDING', dueDate: body.dueDate, bankSlipUrl: 'https://asaas.test/boleto/' + id, invoiceUrl: 'https://asaas.test/fatura/' + id });
      }
      return send(200, { id, status: 'PENDING' });
    }
    const payQr = u.pathname.match(/^\/payments\/([^/]+)\/pixQrCode$/);
    if (req.method === 'GET' && payQr) {
      return send(200, { payload: '00020126580014BR.GOV.BCB.PIX0136123abc-1234-1234-1234-123456789012520400005303986540527.005802BR5908AGORA EM6007SURUBIM62070503***6304ABCD', encodedImage: PNG_1X1 });
    }
    const paySlip = u.pathname.match(/^\/payments\/([^/]+)\/identificationField$/);
    if (req.method === 'GET' && paySlip) {
      return send(200, { identificationField: '34191.79001 01043.510047 91020.150004 8 0000000002700', barCode: '34198790000000027001094351004791020150004000' });
    }
    const payRefund = u.pathname.match(/^\/payments\/([^/]+)\/refund$/);
    if (req.method === 'POST' && payRefund) {
      const body = await readJsonBody(req);
      moneyState.refunds.push({ id: payRefund[1], ...body });
      return send(200, { id: 'ref_money_1' });
    }
    const payOne = u.pathname.match(/^\/payments\/([^/]+)$/);
    if (req.method === 'GET' && payOne) {
      return send(200, { id: payOne[1], status: moneyState.paymentStatuses[payOne[1]] || moneyState.paymentStatus });
    }
    if (req.method === 'DELETE' && payOne) {
      moneyState.deletes.push(payOne[1]);
      return send(200, { deleted: true });
    }
    send(404, { errors: [{ code: 'not_found', description: 'Rota não encontrada no Asaas simulado' }] });
  });
  await new Promise((resolve) => mockMoney.listen(MOCK_MONEY_PORT, '127.0.0.1', resolve));
  server.kill('SIGTERM');
  await new Promise((rr) => setTimeout(rr, 800));
  server = await startServer({ ASAAS_BASE_URL: `http://127.0.0.1:${MOCK_MONEY_PORT}` });
  console.log('  servidor reiniciado contra o Asaas simulado (dinheiro)');

  // CPFs válidos gerados no teste (dígitos verificadores calculados).
  function makeCpf(base9) {
    const calc = (s, f) => { let t = 0; for (let i = 0; i < s.length; i++) t += Number(s[i]) * (f - i); const rr = (t * 10) % 11; return rr === 10 ? 0 : rr; };
    const d1 = calc(base9, 10);
    const d2 = calc(base9 + String(d1), 11);
    return base9 + d1 + d2;
  }
  const pauloCpf = makeCpf('864209753'); // 86420975310
  const ritaCpf = makeCpf('246813579'); // 24681357928

  // Salvar a chave do Asaas (valida contra o mock e migra os clientes).
  r = await api('/api/asaas-settings', { method: 'POST', body: JSON.stringify({ accountCpf: '12345678909', environment: 'sandbox', apiKey: 'mock-chave-dinheiro-teste', adminPassword: 'Admin123' }) }, adminToken);
  check('salvar chave do Asaas (dinheiro) ok', r.status === 200 && r.data.ok, r.data);

  // Cliente com chave Pix = telefone (11 dígitos): o envio precisa ir
  // como pixKeyType PHONE, não CPF.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Paulo Fone', cpf: pauloCpf, email: 'paulo@teste.com', phone: '81992207503', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('cliente Paulo (chave Pix telefone) criado', r.status === 200 && r.data.token, r.data);
  const pauloToken = r.data.token;
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({
    addressCep: '55700000', addressStreet: 'Rua B', addressNumber: '20', addressNeighborhood: 'Centro', addressCity: 'Surubim', addressState: 'PE',
    pixKey: '81992207503', proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comp.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  }) }, pauloToken);
  check('perfil do Paulo com chave Pix telefone', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Paulo Fone', cpf: pauloCpf, email: 'paulo@teste.com', phone: '81992207503',
    addressCep: '55700000', addressStreet: 'Rua B', addressNumber: '20', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: '81992207503', amount: 100, installments: 5,
  }) }, pauloToken);
  check('pedido do Paulo ok', r.status === 200 && r.data.ok, r.data);
  const pauloApp = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: pauloApp, approve: true, approvedAmount: 100, approvedInstallments: 5 }) }, adminToken);
  check('pedido do Paulo aprovado com envio Asaas', r.status === 200 && r.data.status === 'approved' && r.data.disbursement && r.data.disbursement.ok === true, r.data);
  const pauloLoan = r.data.loanId;
  check('envio do Paulo foi como PHONE (não CPF)', moneyState.transfers.length === 1 && moneyState.transfers[0].pixKeyType === 'PHONE' && moneyState.transfers[0].pixAddressKey === '81992207503' && moneyState.transfers[0].value === 100, moneyState.transfers);
  r = await api('/api/asaas-transfers', { method: 'GET' }, adminToken);
  const pauloTr = (r.data.transfers || []).find((t) => t.loan_id === pauloLoan);
  check('envio do Paulo registrado como pendente no Asaas', !!pauloTr && pauloTr.provider === 'asaas' && pauloTr.provider_status === 'PENDING' && pauloTr.status === 'pending', pauloTr);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa tem a saída do empréstimo do Paulo', (r.data.entries || []).some((e) => e.loan_id === pauloLoan && e.type === 'out' && e.amount === 100), null);

  // O Asaas confirma o envio: a sincronização marca como concluído.
  moneyState.transferStatus = 'DONE';
  r = await api('/api/sync-asaas-transfers', { method: 'POST', body: '{}' }, adminToken);
  check('sincronizar envios conclui o do Paulo', r.status === 200 && r.data.done === 1, r.data);
  r = await api('/api/asaas-transfers', { method: 'GET' }, adminToken);
  check('envio do Paulo está concluído', ((r.data.transfers || []).find((t) => t.loan_id === pauloLoan) || {}).status === 'done', r.data.transfers);
  r = await api('/api/send-transfer', { method: 'POST', body: JSON.stringify({ loanId: pauloLoan }) }, adminToken);
  check('reenviar envio concluído é recusado', r.status === 400, r.data);

  // Cobrança Pix da parcela 1 pelo Asaas (QR Code do Asaas).
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: pauloLoan, installment: 1, method: 'pix' }) }, pauloToken);
  check('cobrança Pix da parcela 1 pelo Asaas', r.status === 200 && r.data.ok && r.data.provider === 'asaas' && !!r.data.code && !!r.data.providerPaymentId, r.data);
  check('cobrança Pix traz o payload do Asaas', (r.data.code || '').startsWith('000201'), r.data.code);
  check('cobrança criada no Asaas como PIX de R$ 27,00', moneyState.payments.length === 1 && moneyState.payments[0].billingType === 'PIX' && moneyState.payments[0].value === 27, moneyState.payments);
  // O cliente paga no Asaas: a sincronização baixa a parcela e o caixa.
  moneyState.paymentStatus = 'RECEIVED';
  r = await api('/api/sync-asaas-payments', { method: 'POST', body: '{}' }, adminToken);
  check('sincronizar recebimentos baixa a parcela 1', r.status === 200 && r.data.done === 1, r.data);
  r = await api(`/api/loan/${pauloLoan}`, { method: 'GET' }, adminToken);
  check('parcela 1 do Paulo paga via Asaas', (r.data.payments || []).some((p) => p.installment === 1 && p.amount === 27 && p.method === 'Pix'), r.data.payments);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa tem a entrada da parcela 1 do Paulo', (r.data.entries || []).some((e) => e.loan_id === pauloLoan && e.type === 'in' && e.amount === 27), null);
  // Pagar as parcelas 2 a 5 do mesmo jeito: gerar cobrança + sincronizar.
  for (let i = 2; i <= 5; i++) {
    r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: pauloLoan, installment: i, method: 'pix' }) }, pauloToken);
    check(`cobrança Pix da parcela ${i} pelo Asaas`, r.status === 200 && r.data.ok && r.data.provider === 'asaas', r.data);
    r = await api('/api/sync-asaas-payments', { method: 'POST', body: '{}' }, adminToken);
    check(`sincronizar recebimentos baixa a parcela ${i}`, r.status === 200 && r.data.done === 1, r.data);
  }
  r = await api(`/api/loan/${pauloLoan}`, { method: 'GET' }, adminToken);
  check('empréstimo do Paulo quitado via Asaas', r.data.loan.status === 'paid' && r.data.loan.remaining === 0, r.data.loan);

  // Devolução da parcela 1: o estorno vai para o Asaas e sai do caixa.
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId: pauloLoan, installment: 1, reason: 'teste de estorno' }) }, pauloToken);
  check('pedido de devolução da parcela 1 criado', r.status === 200 && r.data.ok && r.data.status === 'pending', r.data);
  const refundId = r.data.id;
  r = await api(`/api/admin/refund-requests/${refundId}/review`, { method: 'POST', body: JSON.stringify({ approve: true }) }, adminToken);
  check('estorno aprovado no Asaas', r.status === 200 && r.data.status === 'refunded', r.data);
  check('estorno chamado no Asaas com o valor certo', moneyState.refunds.length === 1 && moneyState.refunds[0].value === 27, moneyState.refunds);
  r = await api('/api/cashflow', { method: 'GET' }, adminToken);
  check('caixa tem a saída do estorno', (r.data.entries || []).some((e) => e.loan_id === pauloLoan && e.type === 'out' && e.amount === 27 && /Estorno/.test(e.description || '')), null);

  // Cliente com chave Pix = CPF: o envio vai como CPF. E o cancelamento
  // apaga a cobrança pendente no Asaas (DELETE /payments/:id).
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Rita Cpf', cpf: ritaCpf, email: 'rita@teste.com', phone: '81992000003', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('cliente Rita (chave Pix CPF) criada', r.status === 200 && r.data.token, r.data);
  const ritaToken = r.data.token;
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({
    addressCep: '55700000', addressStreet: 'Rua C', addressNumber: '30', addressNeighborhood: 'Centro', addressCity: 'Surubim', addressState: 'PE',
    pixKey: ritaCpf, proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comp.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  }) }, ritaToken);
  check('perfil da Rita com chave Pix CPF', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Rita Cpf', cpf: ritaCpf, email: 'rita@teste.com', phone: '81992000003',
    addressCep: '55700000', addressStreet: 'Rua C', addressNumber: '30', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: ritaCpf, amount: 50, installments: 5,
  }) }, ritaToken);
  check('pedido da Rita ok', r.status === 200 && r.data.ok, r.data);
  const ritaApp = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: ritaApp, approve: true, approvedAmount: 50, approvedInstallments: 5 }) }, adminToken);
  check('pedido da Rita aprovado', r.status === 200 && r.data.status === 'approved', r.data);
  const ritaLoan = r.data.loanId;
  const ritaTr = moneyState.transfers.find((t) => t.pixAddressKey === ritaCpf);
  check('envio da Rita foi como CPF', !!ritaTr && ritaTr.pixKeyType === 'CPF' && ritaTr.value === 50, ritaTr);
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: ritaLoan, installment: 1, method: 'pix' }) }, ritaToken);
  check('cobrança Pix da Rita pelo Asaas', r.status === 200 && r.data.ok && r.data.provider === 'asaas', r.data);
  const ritaPayId = r.data.providerPaymentId;
  r = await api('/api/cancel-loan', { method: 'POST', body: JSON.stringify({ loanId: ritaLoan }) }, adminToken);
  check('cancelar empréstimo da Rita', r.status === 200 && r.data.status === 'cancelled', r.data);
  check('cancelamento apagou a cobrança no Asaas', moneyState.deletes.includes(ritaPayId), moneyState.deletes);
  r = await api('/api/asaas-charges', { method: 'GET' }, adminToken);
  const ritaCharge = (r.data.charges || []).find((c) => c.loan_id === ritaLoan && c.installment === 1);
  check('cobrança da Rita marcada como DELETED', !!ritaCharge && ritaCharge.provider_status === 'DELETED', ritaCharge);

  // Frontend: a aba Asaas tem os botões de sincronizar envios e recebimentos.
  check('frontend tem sincronizar envios e recebimentos', html2.includes('Sincronizar envios') && html2.includes('Sincronizar recebimentos') && html2.includes('/api/sync-asaas-payments') && html2.includes('/api/sync-asaas-transfers') && html2.includes('/api/send-transfer'), null);

  console.log('== 22. CPF válido + data de nascimento ==');
  // Asaas simulado que grava os cadastros de clientes recebidos, para
  // conferir se a data de nascimento chega como birthDate.
  const MOCK_BD_PORT = 3461;
  const bdCustomers = [];
  const mockBd = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && u.pathname === '/myAccount') return send(200, { name: 'Conta Mock Asaas', email: 'mock@asaas.test' });
    if (req.method === 'GET' && u.pathname === '/customers') return send(200, { data: [] });
    if (req.method === 'POST' && u.pathname === '/customers') { const body = await readJsonBody(req); bdCustomers.push({ method: 'POST', ...body }); return send(200, { id: 'cus_bd_1' }); }
    if (req.method === 'PUT' && u.pathname.startsWith('/customers/')) { const body = await readJsonBody(req); bdCustomers.push({ method: 'PUT', ...body }); return send(200, { id: u.pathname.split('/')[2] }); }
    if (req.method === 'GET' && u.pathname === '/payments') return send(200, { data: [] });
    send(404, { errors: [{ code: 'not_found', description: 'Rota não encontrada no Asaas simulado' }] });
  });
  await new Promise((resolve) => mockBd.listen(MOCK_BD_PORT, '127.0.0.1', resolve));
  server.kill('SIGTERM');
  await new Promise((rr) => setTimeout(rr, 800));
  server = await startServer({ ASAAS_BASE_URL: `http://127.0.0.1:${MOCK_BD_PORT}` });
  console.log('  servidor reiniciado contra o Asaas simulado (nascimento)');

  const bdCpf = makeCpf('246801357');
  const legacyCpf = makeCpf('975318642');
  const fmtLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const yearsAgo = (n) => { const d = new Date(); d.setFullYear(d.getFullYear() - n); return fmtLocal(d); };
  const ageOf = (iso) => { const [y, m, dd] = iso.split('-').map(Number); const t = new Date(); let a = t.getFullYear() - y; if (t.getMonth() + 1 < m || (t.getMonth() + 1 === m && t.getDate() < dd)) a--; return a; };

  // CPF inválido (dígitos verificadores não conferem) é recusado no cadastro.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Cpf Errado', cpf: '11144477736', email: 'cpferrado@teste.com', phone: '81993000001', password: 'Teste1234', birthDate: '1990-05-15' }) });
  check('cadastro com CPF inválido é 400 com mensagem clara', r.status === 400 && /CPF inválido/.test(r.data.error || ''), r.data);
  // Data de nascimento obrigatória no cadastro.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Sem Data', cpf: bdCpf, email: 'semdata@teste.com', phone: '81993000002', password: 'Teste1234' }) });
  check('cadastro sem data de nascimento é 400', r.status === 400 && /data de nascimento/i.test(r.data.error || ''), r.data);
  // Data no futuro é recusada.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Futuro', cpf: bdCpf, email: 'futuro@teste.com', phone: '81993000003', password: 'Teste1234', birthDate: '2999-01-01' }) });
  check('cadastro com data futura é 400', r.status === 400 && /futuro/i.test(r.data.error || ''), r.data);
  // Data que não existe no calendário é recusada.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Data Ruim', cpf: bdCpf, email: 'dataruim@teste.com', phone: '81993000004', password: 'Teste1234', birthDate: '1990-02-30' }) });
  check('cadastro com data inexistente (30/02) é 400', r.status === 400, r.data);
  // Menor de 18 anos é recusado.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Menor', cpf: bdCpf, email: 'menor@teste.com', phone: '81993000005', password: 'Teste1234', birthDate: yearsAgo(17) }) });
  check('cadastro de menor de 18 anos é 400', r.status === 400 && /18 anos/.test(r.data.error || ''), r.data);
  // Quem faz 18 anos hoje é aceito.
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Ana Nascimento', cpf: bdCpf, email: 'ana.nasc@teste.com', phone: '81993000006', password: 'Teste1234', birthDate: yearsAgo(18) }) });
  check('cadastro de quem faz 18 anos hoje ok', r.status === 200 && r.data.ok && r.data.client.birthDate === yearsAgo(18), r.data);
  const nascToken = r.data.token;
  check('cadastro envia birthDate ao Asaas', bdCustomers.some((c) => c.cpfCnpj === bdCpf && c.birthDate === yearsAgo(18)), bdCustomers);
  // A data salva aparece no perfil do cliente.
  r = await api('/api/my-account', { method: 'GET' }, nascToken);
  check('Meus dados traz a data de nascimento', r.status === 200 && r.data.profile && r.data.profile.birthDate === yearsAgo(18), r.data.profile);
  // Corrigir a data em "Meus dados" e ver a correção chegar ao Asaas.
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({ pixKey: 'ana.nasc@teste.com', birthDate: '1985-03-20' }) }, nascToken);
  check('corrigir a data em Meus dados ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/my-account', { method: 'GET' }, nascToken);
  check('Meus dados traz a data corrigida', r.status === 200 && r.data.profile && r.data.profile.birthDate === '1985-03-20', r.data.profile);
  check('correção da data chega ao Asaas como birthDate', bdCustomers.some((c) => c.cpfCnpj === bdCpf && c.birthDate === '1985-03-20'), bdCustomers);
  // Corrigir para menor de 18 anos é recusado.
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({ pixKey: 'ana.nasc@teste.com', birthDate: yearsAgo(10) }) }, nascToken);
  check('corrigir para menor de 18 anos é 400', r.status === 400, r.data);
  // A ficha do administrador mostra a data e a idade.
  r = await api('/api/admin/customers/' + bdCpf + '/overview', { method: 'GET' }, adminToken);
  check('ficha do administrador traz data de nascimento e idade', r.status === 200 && r.data.profile.birthDate === '1985-03-20' && r.data.profile.age === ageOf('1985-03-20'), r.data.profile);

  // Cliente antigo, sem data de nascimento no perfil: o próximo pedido
  // pede a data (sem travar sem orientação) e a salva quando informada.
  // (Estado antigo simulado direto no banco, como era antes desta mudança.)
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Seu Antigo', cpf: legacyCpf, email: 'antigo@teste.com', phone: '81993000007', password: 'Teste1234', birthDate: '1992-08-10' }) });
  check('cliente antigo criado', r.status === 200 && r.data.token, r.data);
  const legacyToken = r.data.token;
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({
    addressCep: '55700000', addressStreet: 'Rua D', addressNumber: '40', addressNeighborhood: 'Centro', addressCity: 'Surubim', addressState: 'PE',
    pixKey: 'antigo@teste.com', proof: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'comp.png' },
    idDocument: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'rg.png' },
    selfie: { dataBase64: PNG_1X1, mimeType: 'image/png', fileName: 'selfie.png' },
  }) }, legacyToken);
  check('perfil do cliente antigo completo', r.status === 200 && r.data.ok, r.data);
  {
    const dbTest = createLibsqlClient({ url: DB_URL });
    const acc = await dbTest.execute({ sql: 'SELECT id FROM client_accounts WHERE cpf = ?', args: [legacyCpf] });
    await dbTest.execute({ sql: 'UPDATE client_profiles SET birth_date = NULL WHERE client_account_id = ?', args: [Number(acc.rows[0].id)] });
  }
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Seu Antigo', cpf: legacyCpf, email: 'antigo@teste.com', phone: '81993000007',
    addressCep: '55700000', addressStreet: 'Rua D', addressNumber: '40', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'antigo@teste.com', amount: 100, installments: 5,
  }) }, legacyToken);
  check('pedido sem data de nascimento (cliente antigo) é 400 com orientação', r.status === 400 && /data de nascimento/i.test(r.data.error || '') && /Meus dados/.test(r.data.error || ''), r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Seu Antigo', cpf: legacyCpf, email: 'antigo@teste.com', phone: '81993000007',
    addressCep: '55700000', addressStreet: 'Rua D', addressNumber: '40', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'antigo@teste.com', amount: 100, installments: 5, birthDate: '1988-07-07',
  }) }, legacyToken);
  check('pedido com a data de nascimento ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/my-account', { method: 'GET' }, legacyToken);
  check('pedido salva a data no perfil do cliente antigo', r.status === 200 && r.data.profile && r.data.profile.birthDate === '1988-07-07', r.data.profile);

  // Frontend: campo de data de nascimento, validação de CPF na hora e
  // data/idade na ficha do administrador.
  check('frontend tem campo de data de nascimento no cadastro', html2.includes('name="birthDate"') && html2.includes('Data de nascimento'), null);
  check('frontend valida CPF na hora (válido/inválido)', html2.includes('CPF válido') && html2.includes('CPF inválido, confira os números'), null);
  check('frontend mostra data de nascimento e idade na ficha', html2.includes('Data de nascimento:') && html2.includes('anos)'), null);
  check('frontend pede a data no pedido quando falta', html2.includes('Complete sua data de nascimento'), null);

  console.log('== 23. notificações por e-mail (Brevo simulado) ==');
  // Brevo simulado: guarda cada e-mail "enviado" e pode ser colocado em
  // modo de falha para provar que o fluxo principal não quebra.
  const MOCK_BREVO_PORT = 3462;
  const brevoState = { emails: [], fail: false, failRecipients: [] };
  const mockBrevo = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'POST' && u.pathname === '/smtp/email') {
      const body = await readJsonBody(req);
      brevoState.emails.push({ apiKey: req.headers['api-key'], ...body });
      if (brevoState.fail || (body.to || []).some((t) => brevoState.failRecipients.includes(t.email))) return send(500, { code: 'internal_error', message: 'falha simulada' });
      return send(201, { messageId: 'mock-brevo-' + brevoState.emails.length });
    }
    return send(404, { code: 'not_found' });
  });
  await new Promise((resolve) => mockBrevo.listen(MOCK_BREVO_PORT, '127.0.0.1', resolve));
  server.kill('SIGTERM');
  await new Promise((res2) => setTimeout(res2, 800));
  server = await startServer({
    ASAAS_BASE_URL: `http://127.0.0.1:${MOCK_MONEY_PORT}`,
    BREVO_BASE_URL: `http://127.0.0.1:${MOCK_BREVO_PORT}`,
  });
  const emailsTo = (addr) => brevoState.emails.filter((e) => (e.to || []).some((t) => t.email === addr));
  const lastSubjectTo = (addr) => { const l = emailsTo(addr); return l.length ? l[l.length - 1].subject : null; };

  // Sem chave configurada: configuração mostra os padrões e nenhum
  // e-mail é enviado, sem quebrar a solicitação.
  r = await api('/api/admin/email-settings', { method: 'GET' }, adminToken);
  check('email-settings sem chave: não configurada, padrões do negócio', r.status === 200 && r.data.settings.configured === false && r.data.settings.senderEmail === 'agoraemprestimos@yahoo.com' && r.data.settings.adminEmail === 'agoraemprestimos@yahoo.com', r.data);
  r = await api('/api/admin/email-settings', { method: 'GET' }, legacyToken);
  check('email-settings é só do administrador (cliente 403)', r.status === 403, r.data);
  r = await api('/api/admin/email-settings/test', { method: 'POST', body: '{}' }, adminToken);
  check('e-mail de teste sem chave é 400 orientando salvar antes', r.status === 400 && /Brevo/.test(r.data.error || ''), r.data);
  const legacyApplication = (amount, installments) => api('/api/submit-application', { method: 'POST', body: JSON.stringify({
    fullName: 'Seu Antigo', cpf: legacyCpf, email: 'antigo@teste.com', phone: '81993000007',
    addressCep: '55700000', addressStreet: 'Rua D', addressNumber: '40', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'antigo@teste.com', amount, installments,
  }) }, legacyToken);
  r = await legacyApplication(100, 5);
  check('pedido sem chave do Brevo continua ok', r.status === 200 && r.data.ok, r.data);
  check('sem chave do Brevo nenhum e-mail é enviado', brevoState.emails.length === 0, brevoState.emails.length);
  const appSemEmailId = r.data.id;

  // Salvar a configuração exige a senha do administrador; a chave nunca
  // volta por completo na leitura.
  r = await api('/api/admin/email-settings', { method: 'POST', body: JSON.stringify({ brevoApiKey: 'mock-brevo-key-teste-1234', senderEmail: 'agoraemprestimos@yahoo.com', adminEmail: 'agoraemprestimos@yahoo.com', adminPassword: 'errada' }) }, adminToken);
  check('salvar notificações com senha errada é 401', r.status === 401, r.data);
  r = await api('/api/admin/email-settings', { method: 'POST', body: JSON.stringify({ brevoApiKey: 'mock-brevo-key-teste-1234', senderEmail: 'agoraemprestimos@yahoo.com', adminEmail: 'agoraemprestimos@yahoo.com', adminPassword: 'Admin123' }) }, adminToken);
  check('salvar notificações ok', r.status === 200 && r.data.ok && r.data.settings.configured === true, r.data);
  check('chave do Brevo não volta por completo (só máscara)', !JSON.stringify(r.data).includes('mock-brevo-key-teste-1234') && (r.data.settings.maskedKey || '').endsWith('1234'), r.data);
  r = await api('/api/admin/email-settings/test', { method: 'POST', body: '{}' }, adminToken);
  check('e-mail de teste enviado ao administrador', r.status === 200 && r.data.ok && r.data.sentTo === 'agoraemprestimos@yahoo.com' && /teste/i.test(lastSubjectTo('agoraemprestimos@yahoo.com') || ''), r.data);
  check('envio usa a chave no cabeçalho api-key e o remetente do negócio', brevoState.emails[0].apiKey === 'mock-brevo-key-teste-1234' && brevoState.emails[0].sender.email === 'agoraemprestimos@yahoo.com', brevoState.emails[0]);

  // Novo pedido pelo formulário: avisa o administrador e confirma ao cliente.
  r = await legacyApplication(100, 5);
  check('pedido com notificações ativas ok', r.status === 200 && r.data.ok, r.data);
  const appEmailId = r.data.id;
  check('administrador avisado do novo pedido', /Novo pedido de empréstimo/.test(lastSubjectTo('agoraemprestimos@yahoo.com') || ''), lastSubjectTo('agoraemprestimos@yahoo.com'));
  check('cliente recebe confirmação de pedido recebido sob análise', /Recebemos seu pedido/.test(lastSubjectTo('antigo@teste.com') || '') && /análise de crédito/.test(emailsTo('antigo@teste.com').slice(-1)[0].textContent), lastSubjectTo('antigo@teste.com'));

  // Pedido pelo chat: avisa o administrador.
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 50, installments: 5 }) }, legacyToken);
  check('pedido pelo chat ok', r.status === 200 && r.data.ok, r.data);
  const chatAppEmailId = r.data.id;
  check('administrador avisado do pedido pelo chat', /Novo pedido pelo chat/.test(lastSubjectTo('agoraemprestimos@yahoo.com') || ''), lastSubjectTo('agoraemprestimos@yahoo.com'));

  // Contraproposta: cliente é avisado para aceitar no site; recusa avisa o administrador.
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: chatAppEmailId, approve: true, approvedAmount: 40, approvedInstallments: 5 }) }, adminToken);
  check('contraproposta registrada', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  check('cliente avisado da contraproposta para confirmar no site', /valor diferente/.test(lastSubjectTo('antigo@teste.com') || '') && /confirme se aceita/.test(emailsTo('antigo@teste.com').slice(-1)[0].textContent), lastSubjectTo('antigo@teste.com'));
  r = await api(`/api/client/applications/${chatAppEmailId}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'declined' }) }, legacyToken);
  check('recusa da contraproposta ok', r.status === 200 && r.data.choice === 'declined', r.data);
  check('administrador avisado da contraproposta recusada', /Contraproposta recusada/.test(lastSubjectTo('agoraemprestimos@yahoo.com') || ''), lastSubjectTo('agoraemprestimos@yahoo.com'));

  // Aprovação direta: cliente avisado; baixa manual avisa o cliente.
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appEmailId, approve: true, approvedAmount: 100, approvedInstallments: 5 }) }, adminToken);
  check('aprovação direta ok', r.status === 200 && r.data.status === 'approved' && r.data.loanId, r.data);
  const loanEmailId = r.data.loanId;
  check('cliente avisado da aprovação', /Pedido aprovado/.test(lastSubjectTo('antigo@teste.com') || ''), lastSubjectTo('antigo@teste.com'));
  r = await api('/api/record-payment', { method: 'POST', body: JSON.stringify({ loanId: loanEmailId, installment: 1, amount: 27, method: 'Pix' }) }, adminToken);
  check('baixa manual da parcela 1 ok', r.status === 200 && r.data.ok, r.data);
  check('cliente avisado do pagamento confirmado (baixa manual)', /Pagamento confirmado/.test(lastSubjectTo('antigo@teste.com') || ''), lastSubjectTo('antigo@teste.com'));

  // Devolução pelo chat: avisa o administrador.
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId: loanEmailId, installment: 1, reason: 'paguei em duplicidade' }) }, legacyToken);
  check('pedido de devolução ok', r.status === 200 && r.data.ok, r.data);
  check('administrador avisado do pedido de devolução', /Pedido de devolução/.test(lastSubjectTo('agoraemprestimos@yahoo.com') || ''), lastSubjectTo('agoraemprestimos@yahoo.com'));

  // Pagamento confirmado na sincronização do Asaas: avisa cliente e
  // administrador uma única vez (sincronizar de novo não duplica).
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanEmailId, installment: 2, method: 'pix' }) }, legacyToken);
  check('cobrança Pix da parcela 2 gerada no Asaas simulado', r.status === 200 && r.data.ok && r.data.provider === 'asaas', r.data);
  moneyState.paymentStatus = 'RECEIVED';
  const emailsAntesSync = brevoState.emails.length;
  r = await api('/api/sync-asaas-payments', { method: 'POST', body: '{}' }, adminToken);
  check('sincronização de recebimentos ok', r.status === 200 && r.data.ok && r.data.done >= 1, r.data);
  check('cliente e administrador avisados do pagamento via Asaas', /Pagamento confirmado/.test(lastSubjectTo('antigo@teste.com') || '') && /Pagamento recebido/.test(lastSubjectTo('agoraemprestimos@yahoo.com') || ''), { cliente: lastSubjectTo('antigo@teste.com'), admin: lastSubjectTo('agoraemprestimos@yahoo.com') });
  const emailsDepoisSync = brevoState.emails.length;
  check('sincronização gerou exatamente os dois avisos novos', emailsDepoisSync === emailsAntesSync + 2, { antes: emailsAntesSync, depois: emailsDepoisSync });
  r = await api('/api/sync-asaas-payments', { method: 'POST', body: '{}' }, adminToken);
  check('sincronizar de novo não duplica avisos', r.status === 200 && brevoState.emails.length === emailsDepoisSync, { total: brevoState.emails.length });

  // Recusa da solicitação: cliente avisado de forma cordial.
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appSemEmailId, approve: false }) }, adminToken);
  check('recusa da solicitação ok', r.status === 200 && r.data.status === 'rejected', r.data);
  check('cliente avisado da recusa', /Atualização sobre seu pedido/.test(lastSubjectTo('antigo@teste.com') || ''), lastSubjectTo('antigo@teste.com'));

  // Falha do Brevo não quebra o fluxo principal.
  brevoState.fail = true;
  r = await legacyApplication(60, 5);
  check('pedido continua criado mesmo com o Brevo falhando', r.status === 200 && r.data.ok && r.data.id, r.data);
  brevoState.fail = false;

  // Frontend: cartão de configuração na aba Minha conta.
  check('frontend tem cartão de notificações por e-mail', html2.includes('Notificações por e-mail') && html2.includes('/api/admin/email-settings'), null);
  check('frontend tem botão de e-mail de teste', html2.includes('Enviar e-mail de teste'), null);


  console.log('== 24. painel fluido + notificações diretas (Web Push simulado) ==');
  // Serviço de push simulado: guarda cada envio (cabeçalhos + corpo
  // criptografado) e pode responder 410 (assinatura vencida) ou 500.
  const nodeCrypto = require('node:crypto');
  const MOCK_PUSH_PORT = 3463;
  const pushState = { requests: [], mode: 'ok' };
  const mockPush = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      pushState.requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      if (pushState.mode === 'gone') { res.writeHead(410); return res.end(); }
      if (pushState.mode === 'fail') { res.writeHead(500); return res.end(); }
      res.writeHead(201); res.end();
    });
  });
  await new Promise((resolve) => mockPush.listen(MOCK_PUSH_PORT, '127.0.0.1', resolve));
  const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64url = (str) => Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  // Assinatura como a de um navegador real: par ECDH P-256 + segredo auth.
  function makePushSubscription(pathName) {
    const ecdh = nodeCrypto.createECDH('prime256v1');
    const publicKey = ecdh.generateKeys();
    const auth = nodeCrypto.randomBytes(16);
    return {
      ecdh, auth,
      subscription: {
        endpoint: `http://127.0.0.1:${MOCK_PUSH_PORT}${pathName}`,
        keys: { p256dh: b64url(publicKey), auth: b64url(auth) },
      },
    };
  }
  // Descriptografa o payload aes128gcm (RFC 8291) como o navegador faria:
  // prova que o servidor criptografou certo para aquele aparelho.
  function decryptPush(body, sub) {
    const salt = body.subarray(0, 16);
    const idlen = body[20];
    const asPublic = body.subarray(21, 21 + idlen);
    const ciphertext = body.subarray(21 + idlen);
    const uaPublic = unb64url(sub.subscription.keys.p256dh);
    const secret = sub.ecdh.computeSecret(asPublic);
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
    const ikm = Buffer.from(nodeCrypto.hkdfSync('sha256', secret, sub.auth, keyInfo, 32));
    const cek = Buffer.from(nodeCrypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
    const nonce = Buffer.from(nodeCrypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));
    const decipher = nodeCrypto.createDecipheriv('aes-128-gcm', cek, nonce);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
    const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
    return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8')); // remove o delimitador 0x02
  }
  const pushesTo = (pathName) => pushState.requests.filter((x) => x.url === pathName);
  const lastPushTo = (pathName, sub) => {
    const list = pushesTo(pathName);
    return list.length ? decryptPush(list[list.length - 1].body, sub) : null;
  };

  // Rotas de push e de contadores exigem login; contadores são só do admin.
  r = await api('/api/push/public-key', { method: 'GET' });
  check('push public-key sem login é 401', r.status === 401, r.data);
  r = await api('/api/push/subscribe', { method: 'POST', body: '{}' });
  check('push subscribe sem login é 401', r.status === 401, r.data);
  r = await api('/api/admin/badges', { method: 'GET' });
  check('badges sem login é 401', r.status === 401, r.data);
  r = await api('/api/admin/badges', { method: 'GET' }, legacyToken);
  check('badges é só do administrador (cliente 403)', r.status === 403, r.data);

  // Chave pública VAPID: ponto P-256 de 65 bytes, estável, sem a privada.
  r = await api('/api/push/public-key', { method: 'GET' }, adminToken);
  const vapidPublicKey = r.data.publicKey;
  check('chave pública VAPID é ponto P-256 de 65 bytes', r.status === 200 && unb64url(vapidPublicKey || '').length === 65 && unb64url(vapidPublicKey)[0] === 4, r.data);
  check('resposta da chave pública não expõe chave privada', !/private/i.test(JSON.stringify(r.data)), r.data);
  r = await api('/api/push/public-key', { method: 'GET' }, legacyToken);
  check('chave pública VAPID é a mesma para cliente e administrador', r.data.publicKey === vapidPublicKey, r.data);

  // Assinatura inválida é recusada; válida salva e não duplica no mesmo aparelho.
  r = await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: { endpoint: 'https://push.exemplo.com/x', keys: { p256dh: 'curta', auth: 'curta' } } }) }, adminToken);
  check('assinatura push inválida é 400', r.status === 400, r.data);
  const adminSub = makePushSubscription('/push/admin');
  const clientSub = makePushSubscription('/push/client');
  r = await api('/api/push/test', { method: 'POST', body: '{}' }, adminToken);
  check('push de teste sem aparelho ativado é 400 orientando ativar', r.status === 400 && /Ativar notificações/.test(r.data.error || ''), r.data);
  r = await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: adminSub.subscription }) }, adminToken);
  check('administrador assina notificações neste aparelho', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: adminSub.subscription }) }, adminToken);
  check('assinar de novo no mesmo aparelho não duplica', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/push/status', { method: 'GET' }, adminToken);
  check('status do administrador: 1 aparelho', r.status === 200 && r.data.devices === 1, r.data);
  r = await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: clientSub.subscription }) }, legacyToken);
  check('cliente assina notificações neste aparelho', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/push/status', { method: 'GET' }, legacyToken);
  check('status do cliente: 1 aparelho', r.status === 200 && r.data.devices === 1, r.data);

  // Push de teste: chega criptografado, descriptografa e o VAPID confere.
  r = await api('/api/push/test', { method: 'POST', body: '{}' }, adminToken);
  check('push de teste do administrador enviado', r.status === 200 && r.data.ok && pushesTo('/push/admin').length === 1, r.data);
  const testPush = pushesTo('/push/admin')[0];
  check('push usa Content-Encoding aes128gcm', testPush.headers['content-encoding'] === 'aes128gcm', testPush.headers);
  check('payload do push descriptografa no aparelho', /teste/i.test((lastPushTo('/push/admin', adminSub) || {}).title || ''), lastPushTo('/push/admin', adminSub));
  {
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(testPush.headers.authorization || '');
    const [jwtHeader, jwtPayload, jwtSig] = (m ? m[1] : '').split('.');
    const payload = JSON.parse(unb64url(jwtPayload || '').toString('utf8'));
    const pubRaw = unb64url(vapidPublicKey);
    const verifyKey = nodeCrypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64url(pubRaw.subarray(1, 33)), y: b64url(pubRaw.subarray(33, 65)) }, format: 'jwk' });
    const sigOk = nodeCrypto.verify('sha256', Buffer.from(`${jwtHeader}.${jwtPayload}`), { key: verifyKey, dsaEncoding: 'ieee-p1363' }, unb64url(jwtSig || ''));
    check('VAPID: assinatura ES256 válida, aud do serviço de push e exp no futuro',
      !!m && m[2] === vapidPublicKey && sigOk && payload.aud === `http://127.0.0.1:${MOCK_PUSH_PORT}` && payload.exp > Math.floor(Date.now() / 1000),
      { aud: payload.aud });
  }

  // Eventos principais disparam push para administrador e cliente.
  r = await legacyApplication(100, 5);
  check('pedido com push ativo ok', r.status === 200 && r.data.ok, r.data);
  const appPushId = r.data.id;
  check('push ao administrador: novo pedido', /Novo pedido de empréstimo/.test((lastPushTo('/push/admin', adminSub) || {}).title || ''), lastPushTo('/push/admin', adminSub));
  check('push ao cliente: pedido recebido sob análise', /Recebemos seu pedido/.test((lastPushTo('/push/client', clientSub) || {}).title || '') && /análise de crédito/.test((lastPushTo('/push/client', clientSub) || {}).body || ''), lastPushTo('/push/client', clientSub));
  r = await api('/api/admin/badges', { method: 'GET' }, adminToken);
  check('badges traz contadores leves do painel', r.status === 200 && r.data.pending >= 1 && r.data.unseenPending >= 1 && r.data.latestApplicationId >= appPushId, r.data);
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appPushId, approve: true, approvedAmount: 100, approvedInstallments: 5 }) }, adminToken);
  check('aprovação com push ok', r.status === 200 && r.data.status === 'approved' && r.data.loanId, r.data);
  const loanPushId = r.data.loanId;
  check('push ao cliente: pedido aprovado', /Pedido aprovado/.test((lastPushTo('/push/client', clientSub) || {}).title || ''), lastPushTo('/push/client', clientSub));
  r = await api('/api/record-payment', { method: 'POST', body: JSON.stringify({ loanId: loanPushId, installment: 1, amount: 27, method: 'Pix' }) }, adminToken);
  check('baixa manual com push ok', r.status === 200 && r.data.ok, r.data);
  check('push ao cliente: pagamento confirmado', /Pagamento confirmado/.test((lastPushTo('/push/client', clientSub) || {}).title || ''), lastPushTo('/push/client', clientSub));
  r = await api('/api/support/refund-request', { method: 'POST', body: JSON.stringify({ loanId: loanPushId, installment: 1, reason: 'teste push' }) }, legacyToken);
  check('devolução com push ok', r.status === 200 && r.data.ok, r.data);
  check('push ao administrador: pedido de devolução', /Pedido de devolução/.test((lastPushTo('/push/admin', adminSub) || {}).title || ''), lastPushTo('/push/admin', adminSub));
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 50, installments: 5 }) }, legacyToken);
  check('pedido pelo chat com push ok', r.status === 200 && r.data.ok, r.data);
  const chatPushId = r.data.id;
  check('push ao administrador: novo pedido pelo chat', /Novo pedido pelo chat/.test((lastPushTo('/push/admin', adminSub) || {}).title || ''), lastPushTo('/push/admin', adminSub));
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: chatPushId, approve: true, approvedAmount: 40, approvedInstallments: 5 }) }, adminToken);
  check('contraproposta com push ok', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  check('push ao cliente: contraproposta para confirmar', /valor diferente/.test((lastPushTo('/push/client', clientSub) || {}).title || ''), lastPushTo('/push/client', clientSub));
  r = await api(`/api/client/applications/${chatPushId}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'declined' }) }, legacyToken);
  check('recusa da contraproposta com push ok', r.status === 200 && r.data.choice === 'declined', r.data);
  check('push ao administrador: contraproposta recusada', /Contraproposta recusada/.test((lastPushTo('/push/admin', adminSub) || {}).title || ''), lastPushTo('/push/admin', adminSub));

  // Assinatura vencida (410) é removida sozinha; reassinar volta a funcionar.
  pushState.mode = 'gone';
  r = await api('/api/push/test', { method: 'POST', body: '{}' }, adminToken);
  check('push para assinatura vencida não quebra e avisa', r.status === 400, r.data);
  r = await api('/api/push/status', { method: 'GET' }, adminToken);
  check('assinatura vencida foi removida', r.status === 200 && r.data.devices === 0, r.data);
  pushState.mode = 'ok';
  r = await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: adminSub.subscription }) }, adminToken);
  check('administrador reassina depois da remoção', r.status === 200 && r.data.ok, r.data);

  // Falha do serviço de push (500) não quebra o fluxo principal.
  pushState.mode = 'fail';
  r = await legacyApplication(60, 5);
  check('pedido continua criado mesmo com o push falhando', r.status === 200 && r.data.ok && r.data.id, r.data);
  pushState.mode = 'ok';

  // Desativar neste aparelho remove a assinatura do cliente.
  r = await api('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: clientSub.subscription.endpoint }) }, legacyToken);
  check('cliente desativa notificações neste aparelho', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/push/status', { method: 'GET' }, legacyToken);
  check('status do cliente depois de desativar: 0 aparelhos', r.status === 200 && r.data.devices === 0, r.data);

  // Frontend/estáticos: service worker, manifest instalável, ícones e
  // painel por etapas com polling e buscas.
  {
    const sw = await (await fetch(BASE + '/sw.js')).text();
    check('service worker recebe push e mostra notificação', sw.includes("addEventListener('push'") && sw.includes('showNotification') && sw.includes('notificationclick'), null);
    const manifest = await (await fetch(BASE + '/manifest.webmanifest')).json();
    check('manifest instalável com nome e ícones 192/512', manifest.name === 'Agora Empréstimos' && manifest.display === 'standalone'
      && manifest.icons.some((i) => i.sizes === '192x192') && manifest.icons.some((i) => i.sizes === '512x512'), manifest);
    const icon = Buffer.from(await (await fetch(BASE + '/icon-192.png')).arrayBuffer());
    check('ícone PNG 192 servido', icon.length > 100 && icon[0] === 0x89 && icon[1] === 0x50, icon.length);
  }
  check('frontend tem botão de ativar notificações neste aparelho', html2.includes('Ativar notificações neste aparelho') && html2.includes('/api/push/subscribe'), null);
  check('frontend registra o service worker', html2.includes("serviceWorker.register('/sw.js')"), null);
  check('painel do administrador numerado por etapas', html2.includes('Visão geral') && html2.includes('admin-tabs') && html2.includes('step-num'), null);
  check('análise do pedido guiada em 4 etapas', html2.includes('Etapa 1 de 4') && html2.includes('Etapa 4 de 4') && html2.includes('data-review-step'), null);
  check('polling leve do painel com aviso de novidades', html2.includes('/api/admin/badges') && html2.includes('25000') && html2.includes('Há novidades'), null);
  check('buscas rápidas em pedidos e clientes', html2.includes('apps-search') && html2.includes('clients-search'), null);


  console.log('== 25. pedidos por situação (sub-abas do administrador) ==');
  // Contadores por status batem com a classificação da lista e a soma
  // fecha com o total, tanto em /api/applications quanto nos selos leves.
  r = await api('/api/applications', { method: 'GET' }, adminToken);
  const countsAntes = r.data.counts;
  const classificar = (apps) => ({
    pending: apps.filter((a) => a.status === 'pending').length,
    awaitingAcceptance: apps.filter((a) => a.status === 'awaiting_acceptance').length,
    approved: apps.filter((a) => a.status === 'approved').length,
    rejected: apps.filter((a) => a.status === 'rejected').length,
    total: apps.length,
  });
  check('contadores de pedidos presentes e batem com a lista', r.status === 200 && countsAntes
    && JSON.stringify(countsAntes) === JSON.stringify(classificar(r.data.applications)), countsAntes);
  check('soma das situações fecha com o total de pedidos', countsAntes.pending + countsAntes.awaitingAcceptance
    + countsAntes.approved + countsAntes.rejected === countsAntes.total, countsAntes);
  r = await api('/api/admin/badges', { method: 'GET' }, adminToken);
  check('selos leves trazem os mesmos contadores por situação', r.status === 200
    && JSON.stringify(r.data.counts) === JSON.stringify(countsAntes), r.data.counts);
  check('selos leves não expõem dados do cliente', !JSON.stringify(r.data).includes('full_name')
    && !JSON.stringify(r.data).includes('cpf'), r.data);

  // Um pedido novo em cada situação: pendente, aprovado direto (enviado
  // para pagamento), contraproposta aguardando aceite, recusado pelo
  // administrador e cancelado pelo cliente ao recusar a contraproposta.
  r = await legacyApplication(50, 5);
  const appPendenteId = r.data.id;
  r = await legacyApplication(100, 5);
  const appAprovadoId = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appAprovadoId, approve: true, approvedAmount: 100, approvedInstallments: 5 }) }, adminToken);
  check('aprovação direta para a sub-aba de enviados ok', r.status === 200 && r.data.status === 'approved' && r.data.loanId, r.data);
  r = await legacyApplication(100, 5);
  const appAceiteId = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appAceiteId, approve: true, approvedAmount: 80, approvedInstallments: 5 }) }, adminToken);
  check('contraproposta para a sub-aba de aceite ok', r.status === 200 && r.data.status === 'awaiting_acceptance', r.data);
  r = await legacyApplication(60, 5);
  const appRecusadoId = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appRecusadoId, approve: false }) }, adminToken);
  check('recusa do administrador ok', r.status === 200 && r.data.status === 'rejected', r.data);
  r = await legacyApplication(100, 5);
  const appCanceladoId = r.data.id;
  await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appCanceladoId, approve: true, approvedAmount: 70, approvedInstallments: 5 }) }, adminToken);
  r = await api(`/api/client/applications/${appCanceladoId}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'declined' }) }, legacyToken);
  check('cliente recusa contraproposta (pedido cancelado) ok', r.status === 200 && r.data.choice === 'declined', r.data);

  r = await api('/api/applications', { method: 'GET' }, adminToken);
  const appsPorId = new Map(r.data.applications.map((a) => [a.id, a]));
  const countsDepois = r.data.counts;
  check('contadores sobem certo em cada situação', countsDepois.pending === countsAntes.pending + 1
    && countsDepois.awaitingAcceptance === countsAntes.awaitingAcceptance + 1
    && countsDepois.approved === countsAntes.approved + 1
    && countsDepois.rejected === countsAntes.rejected + 2
    && countsDepois.total === countsAntes.total + 5, { countsAntes, countsDepois });
  check('pedido pendente classificado como pending', appsPorId.get(appPendenteId).status === 'pending', appsPorId.get(appPendenteId));
  const appAprovado = appsPorId.get(appAprovadoId);
  check('pedido aprovado com empréstimo, parcela aprovada e envio Pix registrado',
    appAprovado.status === 'approved' && appAprovado.loan_id > 0 && appAprovado.approvedAmount === 100
    && appAprovado.approvedInstallments === 5 && appAprovado.approvedInstallmentAmount === 27
    && appAprovado.approvedTotalToPay === 135 && appAprovado.transfer
    && ['pending', 'failed', 'done'].includes(appAprovado.transfer.status), appAprovado);
  const appAceite = appsPorId.get(appAceiteId);
  check('contraproposta mostra pedido x aprovado aguardando aceite', appAceite.status === 'awaiting_acceptance'
    && appAceite.amount === 100 && appAceite.approvedAmount === 80 && appAceite.approvedInstallmentAmount === 21.6, appAceite);
  check('recusado pelo administrador classificado como rejected', appsPorId.get(appRecusadoId).status === 'rejected'
    && appsPorId.get(appRecusadoId).acceptance_choice !== 'declined', appsPorId.get(appRecusadoId));
  check('cancelado pelo cliente é rejected com acceptance_choice declined',
    appsPorId.get(appCanceladoId).status === 'rejected'
    && appsPorId.get(appCanceladoId).acceptance_choice === 'declined', appsPorId.get(appCanceladoId));
  r = await api('/api/admin/badges', { method: 'GET' }, adminToken);
  check('selos leves acompanham os novos contadores', JSON.stringify(r.data.counts) === JSON.stringify(countsDepois), r.data.counts);

  // Frontend: sub-abas com contadores, selos de situação em pt-BR, busca
  // combinada e atalhos de analisar/empréstimo.
  check('frontend tem as sub-abas de pedidos por situação', html2.includes('data-apps-tab')
    && html2.includes('Pendentes') && html2.includes('Aguardando aceite do cliente')
    && html2.includes('Enviados para pagamento') && html2.includes('Recusados e cancelados'), null);
  check('frontend tem contadores nas sub-abas', html2.includes('data-apps-count') && html2.includes('appsCounts'), null);
  check('frontend tem selos de situação em pt-BR', html2.includes('Pendente de análise')
    && html2.includes('Aprovado — enviado para pagamento') && html2.includes('Cancelado'), null);
  check('frontend mantém busca e ações por situação', html2.includes('apps-search')
    && html2.includes('Analisar pedido') && html2.includes('Ver empréstimo')
    && html2.includes('transferStatusText'), null);

  console.log('== 26. parcelas 1 a 30 + cliente sem juros/parcela/total ==');
  // Cliente pede 1 e 30 parcelas ok; 0 e 31 recusados (formulário e chat).
  r = await legacyApplication(100, 1);
  check('cliente pede 1 parcela ok', r.status === 200 && r.data.ok && r.data.installments === 1, r.data);
  const app1Id = r.data.id;
  r = await legacyApplication(100, 30);
  check('cliente pede 30 parcelas ok', r.status === 200 && r.data.ok && r.data.installments === 30, r.data);
  const app30Id = r.data.id;
  r = await legacyApplication(100, 0);
  check('cliente pedir 0 parcelas é recusado', r.status === 400, r.data);
  r = await legacyApplication(100, 31);
  check('cliente pedir 31 parcelas é recusado', r.status === 400, r.data);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 100, installments: 1 }) }, legacyToken);
  check('pedido pelo chat com 1 parcela ok', r.status === 200 && r.data.ok, r.data);
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 100, installments: 30 }) }, legacyToken);
  check('pedido pelo chat com 30 parcelas ok', r.status === 200 && r.data.ok, r.data);
  // E-mail ao cliente do pedido recebido: só valor + nº de parcelas.
  {
    const cli = emailsTo('antigo@teste.com').slice(-1)[0];
    check('e-mail de pedido recebido sem parcela/total/juros', cli && /análise de crédito/.test(cli.textContent) && !/total|juros|7%/.test(cli.textContent), cli && cli.textContent);
  }
  // Administrador aprova 1 e 30 parcelas; fórmula interna intacta.
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: app1Id, approve: true, approvedAmount: 100, approvedInstallments: 1 }) }, adminToken);
  check('administrador aprova 1 parcela ok', r.status === 200 && r.data.status === 'approved' && r.data.loanId, r.data);
  const loan1Id = r.data.loanId;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: app30Id, approve: true, approvedAmount: 100, approvedInstallments: 30 }) }, adminToken);
  check('administrador aprova 30 parcelas ok', r.status === 200 && r.data.status === 'approved' && r.data.loanId, r.data);
  const loan30Id = r.data.loanId;
  // Cliente continua vendo as parcelas do empréstimo para pagar.
  r = await api('/api/my-account', { method: 'GET' }, legacyToken);
  const loan1 = (r.data.loans || []).find((l) => l.id === loan1Id);
  const loan30 = (r.data.loans || []).find((l) => l.id === loan30Id);
  check('empréstimo 1x: parcela visível para pagamento (R$ 107,00)', loan1 && loan1.installmentsDetail.length === 1 && loan1.installmentsDetail[0].amount === 107, loan1);
  check('empréstimo 30x: 30 parcelas visíveis para pagamento', loan30 && loan30.installmentsDetail.length === 30 && loan30.installment_amount === 10.33, loan30 && loan30.installment_amount);
  check('pedidos do cliente sem installmentAmount/totalToPay', (r.data.applications || []).every((a) => a.installmentAmount === undefined && a.totalToPay === undefined), r.data.applications && r.data.applications[0]);
  // Fórmula interna: R$ 100 em 5x = R$ 27,00 (visão do administrador).
  r = await api('/api/applications', { method: 'GET' }, adminToken);
  const appAdmin5 = (r.data.applications || []).find((a) => a.id === appAprovadoId);
  check('administrador continua vendo parcela/total (R$ 100/5x = R$ 27,00, total R$ 135,00)', appAdmin5 && appAdmin5.approvedInstallmentAmount === 27 && appAdmin5.approvedTotalToPay === 135, appAdmin5);
  // Aceite com quantidade fora da antiga lista fixa (ex.: 7) funciona.
  r = await legacyApplication(100, 5);
  const appAceite7Id = r.data.id;
  await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appAceite7Id, approve: true, approvedAmount: 80, approvedInstallments: 7 }) }, adminToken);
  r = await api(`/api/client/applications/${appAceite7Id}/respond-acceptance`, { method: 'POST', body: JSON.stringify({ choice: 'approved', installments: 7 }) }, legacyToken);
  check('aceite com 7 parcelas (fora da lista antiga) ok', r.status === 200 && r.data.status === 'approved' && r.data.chosenInstallments === 7, r.data);
  // E-mails ao cliente (aprovação/contraproposta) sem parcela/total/juros.
  {
    const textosCliente = emailsTo('antigo@teste.com').map((e) => e.textContent).join('\n');
    check('e-mails ao cliente sem juros nem total a pagar', !/juros|7%|\(total/.test(textosCliente), textosCliente.slice(-400));
  }
  // Frontend do cliente sem juros/prévia; administrador mantém.
  check('frontend cliente: solicitação 1 a 30 sem simulação de parcela/total', html2.includes('Nº de parcelas diárias (1 a 30)') && html2.includes('sob análise de crédito') && !html2.includes('Simulação:') && !html2.includes('Prévia:'), null);
  check('frontend cliente: contraproposta só valor liberado e nº de parcelas', html2.includes('Valor liberado, sob análise de crédito') && html2.includes('Valor liberado: ${BRL(approved)} em ${n} parcela(s)'), null);
  check('frontend administrador mantém juros/parcela/total', html2.includes('juros de 7%') && html2.includes('approvedInstallmentAmount'), null);


  console.log('== 27. documentos obrigatórios + Asaas Pix/boleto + aprovados por e-mail ==');
  // --- Documentos: não avança/envia sem os 3 (novo ou salvo no perfil).
  const docCpf = makeCpf('135792468');
  r = await api('/api/client-register', { method: 'POST', body: JSON.stringify({ name: 'Doc Teste', cpf: docCpf, email: 'doc@teste.com', phone: '81994000008', password: 'Teste1234', birthDate: '1991-02-03' }) });
  check('cliente Doc Teste criado', r.status === 200 && r.data.token, r.data);
  const docToken = r.data.token;
  const docFile = (name) => ({ dataBase64: PNG_1X1, mimeType: 'image/png', fileName: name });
  const docPayload = (extra) => ({
    fullName: 'Doc Teste', cpf: docCpf, email: 'doc@teste.com', phone: '81994000008',
    addressCep: '55700000', addressStreet: 'Rua E', addressNumber: '50', addressNeighborhood: 'Centro',
    addressCity: 'Surubim', addressState: 'PE', pixKey: 'doc@teste.com', amount: 100, installments: 5,
    idDocument: docFile('rg.png'), proof: docFile('comp.png'), selfie: docFile('selfie.png'),
    ...(extra || {}),
  });
  const appsCountBeforeDocs = (await api('/api/applications', { method: 'GET' }, adminToken)).data.applications.length;
  for (const [field, label] of [['idDocument', 'documento de identificação'], ['proof', 'comprovante de endereço'], ['selfie', 'selfie']]) {
    const payload = docPayload(); delete payload[field];
    r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify(payload) }, docToken);
    check(`solicitação sem ${label} é recusada indicando o documento`, r.status === 400 && /Falta anexar/.test(r.data.error || ''), r.data);
  }
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 100, installments: 5 }) }, docToken);
  check('pedido pelo chat sem documentos salvos é recusado', r.status === 400 && /comprovante de endereço/.test(r.data.error || '') && /selfie/.test(r.data.error || ''), r.data);
  const appsCountAfterDocs = (await api('/api/applications', { method: 'GET' }, adminToken)).data.applications.length;
  check('nenhum pedido incompleto foi criado', appsCountAfterDocs === appsCountBeforeDocs, { antes: appsCountBeforeDocs, depois: appsCountAfterDocs });
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify(docPayload({ proof: { dataBase64: Buffer.from('texto').toString('base64'), mimeType: 'text/plain', fileName: 'comp.txt' } })) }, docToken);
  check('comprovante em formato não aceito é recusado com orientação', r.status === 400 && /formato não aceito/.test(r.data.error || ''), r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify(docPayload({ selfie: { dataBase64: PNG_1X1, mimeType: 'application/pdf', fileName: 'selfie.pdf' } })) }, docToken);
  check('selfie em PDF é recusada (só foto)', r.status === 400 && /formato não aceito/.test(r.data.error || ''), r.data);
  r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify(docPayload({ proof: { dataBase64: Buffer.alloc(3 * 1024 * 1024 + 1).toString('base64'), mimeType: 'image/png', fileName: 'comp-grande.png' } })) }, docToken);
  check('documento maior que 3 MB é recusado com orientação', r.status === 400 && /muito grande \(máx\. 3 MB\)/.test(r.data.error || ''), r.data);
  r = await api('/api/update-client-profile', { method: 'POST', body: JSON.stringify({
    addressCep: '55700000', addressStreet: 'Rua E', addressNumber: '50', addressNeighborhood: 'Centro', addressCity: 'Surubim', addressState: 'PE',
    pixKey: 'doc@teste.com', proof: docFile('comp.png'), idDocument: docFile('rg.png'), selfie: docFile('selfie.png'),
  }) }, docToken);
  check('perfil do Doc Teste com os 3 documentos salvos', r.status === 200 && r.data.profile.hasProof && r.data.profile.hasIdDocument && r.data.profile.hasSelfie, r.data);
  {
    const payload = docPayload(); delete payload.idDocument; delete payload.proof; delete payload.selfie;
    r = await api('/api/submit-application', { method: 'POST', body: JSON.stringify(payload) }, docToken);
    check('solicitação reaproveitando documentos salvos ok', r.status === 200 && r.data.ok, r.data);
  }
  r = await api('/api/support/order', { method: 'POST', body: JSON.stringify({ amount: 50, installments: 5 }) }, docToken);
  check('pedido pelo chat com documentos salvos ok', r.status === 200 && r.data.ok, r.data);
  check('frontend trava documentos com destaque e mensagem do que falta', html2.includes('validateDocFile') && html2.includes('markDocMissing') && html2.includes('firstMissingDoc') && html2.includes('Falta anexar:') && html2.includes('.doc-card.missing'), null);

  // --- Asaas: Pix e boleto da mesma parcela, sem duplicar.
  moneyState.paymentStatus = 'PENDING';
  r = await legacyApplication(100, 5);
  const appBoletoId = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appBoletoId, approve: true, approvedAmount: 100, approvedInstallments: 5 }) }, adminToken);
  check('empréstimo para Pix/boleto aprovado', r.status === 200 && r.data.loanId, r.data);
  const loanBoletoId = r.data.loanId;
  const paymentsBeforeCharges = moneyState.payments.length;
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanBoletoId, installment: 1, method: 'pix' }) }, legacyToken);
  check('cobrança Pix gerada no Asaas', r.status === 200 && r.data.provider === 'asaas' && !!r.data.code, r.data);
  const pixChargeId = r.data.providerPaymentId;
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanBoletoId, installment: 1, method: 'pix' }) }, legacyToken);
  check('cobrança Pix pendente reaproveitada sem duplicar', r.status === 200 && r.data.providerPaymentId === pixChargeId && r.data.reused === true && moneyState.payments.length === paymentsBeforeCharges + 1, r.data);
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanBoletoId, installment: 1, method: 'boleto' }) }, legacyToken);
  check('cobrança boleto gerada no Asaas com linha digitável e link', r.status === 200 && r.data.provider === 'asaas' && !!r.data.identificationField && !!r.data.bankSlipUrl, r.data);
  const boletoChargeId = r.data.providerPaymentId;
  check('boleto criado no Asaas como BOLETO', moneyState.payments.some((p) => p.id === boletoChargeId && p.billingType === 'BOLETO' && p.value === 27), moneyState.payments.slice(-2));
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanBoletoId, installment: 1, method: 'boleto' }) }, legacyToken);
  check('cobrança boleto pendente reaproveitada sem duplicar', r.status === 200 && r.data.providerPaymentId === boletoChargeId && r.data.reused === true && moneyState.payments.length === paymentsBeforeCharges + 2, r.data);
  // Baixa via boleto na sincronização (Pix continua pendente).
  moneyState.paymentStatuses[boletoChargeId] = 'RECEIVED';
  moneyState.paymentStatuses[pixChargeId] = 'PENDING';
  r = await api('/api/sync-asaas-payments', { method: 'POST', body: '{}' }, adminToken);
  check('sincronização baixa parcela paga via boleto', r.status === 200 && r.data.done >= 1, r.data);
  r = await api(`/api/loan/${loanBoletoId}`, { method: 'GET' }, adminToken);
  check('parcela 1 registrada como paga via Boleto', (r.data.payments || []).some((p) => p.installment === 1 && p.method === 'Boleto' && p.amount === 27), r.data.payments);
  check('cliente avisado do pagamento via boleto', /via Boleto/.test(emailsTo('antigo@teste.com').slice(-1)[0].textContent), emailsTo('antigo@teste.com').slice(-1)[0].textContent);
  // Baixa via Pix em outra parcela.
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanBoletoId, installment: 2, method: 'pix' }) }, legacyToken);
  const pix2ChargeId = r.data.providerPaymentId;
  moneyState.paymentStatuses[pix2ChargeId] = 'CONFIRMED';
  r = await api('/api/sync-asaas-payments', { method: 'POST', body: '{}' }, adminToken);
  r = await api(`/api/loan/${loanBoletoId}`, { method: 'GET' }, adminToken);
  check('parcela 2 registrada como paga via Pix', (r.data.payments || []).some((p) => p.installment === 2 && p.method === 'Pix' && p.amount === 27), r.data.payments);
  // Parcela vencida: vencimento da cobrança ajustado para hoje.
  r = await api('/api/clients', { method: 'GET' }, adminToken);
  const legacyClient = (r.data.clients || []).find((c) => c.cpf === legacyCpf);
  r = await api('/api/create-loan', { method: 'POST', body: JSON.stringify({ clientId: legacyClient.id, dailyAmount: 20, installments: 5, startDate: '2026-01-01' }) }, adminToken);
  const overdueLoanId = r.data.loanId;
  r = await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: overdueLoanId, installment: 1, method: 'boleto', today: '2026-01-10' }) }, adminToken);
  check('boleto de parcela vencida ajusta vencimento para hoje', r.status === 200 && r.data.dueDate === '2026-01-10' && r.data.originalDueDate === '2026-01-01' && r.data.dueDateAdjusted === true, r.data);
  // Cancelamento cancela Pix e boleto pendentes.
  r = await legacyApplication(50, 5);
  const appCancelId = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appCancelId, approve: true, approvedAmount: 50, approvedInstallments: 5 }) }, adminToken);
  const loanCancelId = r.data.loanId;
  const cancelPix = (await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanCancelId, installment: 1, method: 'pix' }) }, legacyToken)).data;
  const cancelBoleto = (await api('/api/generate-charge', { method: 'POST', body: JSON.stringify({ loanId: loanCancelId, installment: 1, method: 'boleto' }) }, legacyToken)).data;
  r = await api('/api/cancel-loan', { method: 'POST', body: JSON.stringify({ loanId: loanCancelId }) }, adminToken);
  check('cancelamento cancela cobranças Pix e boleto no Asaas', r.status === 200 && moneyState.deletes.includes(cancelPix.providerPaymentId) && moneyState.deletes.includes(cancelBoleto.providerPaymentId), moneyState.deletes);
  r = await api('/api/asaas-charges', { method: 'GET' }, adminToken);
  check('cobranças canceladas marcadas DELETED (Pix e boleto)', (r.data.charges || []).filter((c) => c.loan_id === loanCancelId).every((c) => c.provider_status === 'DELETED'), (r.data.charges || []).filter((c) => c.loan_id === loanCancelId));
  check('frontend cliente escolhe Pix ou boleto e copia linha digitável', html2.includes('Pagar por boleto') && html2.includes('Copiar linha digitável') && html2.includes('Abrir boleto') && html2.includes('Gerar boleto'), null);

  // --- Reenvio do desembolso após falha, sem duplicar sucesso.
  moneyState.failTransfers = true;
  r = await legacyApplication(80, 5);
  const appRetryId = r.data.id;
  r = await api('/api/review-application', { method: 'POST', body: JSON.stringify({ id: appRetryId, approve: true, approvedAmount: 80, approvedInstallments: 5 }) }, adminToken);
  check('aprovação com envio falho registra erro sem travar', r.status === 200 && r.data.loanId && r.data.disbursement && r.data.disbursement.ok === false, r.data);
  const loanRetryId = r.data.loanId;
  r = await api('/api/asaas-transfers', { method: 'GET' }, adminToken);
  check('envio falho visível ao administrador com o erro', (r.data.transfers || []).some((t) => t.loan_id === loanRetryId && t.status === 'failed' && /permissão de saque/.test(t.error_message || '')), (r.data.transfers || []).filter((t) => t.loan_id === loanRetryId));
  moneyState.failTransfers = false;
  const transfersBeforeRetry = moneyState.transfers.length;
  r = await api('/api/send-transfer', { method: 'POST', body: JSON.stringify({ loanId: loanRetryId }) }, adminToken);
  check('tentar enviar novamente após falha funciona', r.status === 200 && r.data.ok === true && moneyState.transfers.length === transfersBeforeRetry + 1, r.data);
  r = await api('/api/send-transfer', { method: 'POST', body: JSON.stringify({ loanId: loanRetryId }) }, adminToken);
  check('reenvio em processamento é recusado sem duplicar', r.status === 400 && moneyState.transfers.length === transfersBeforeRetry + 1, r.data);
  moneyState.transferStatus = 'DONE';
  await api('/api/sync-asaas-transfers', { method: 'POST', body: '{}' }, adminToken);
  r = await api('/api/send-transfer', { method: 'POST', body: JSON.stringify({ loanId: loanRetryId }) }, adminToken);
  check('reenvio após sucesso é recusado sem duplicar', r.status === 400 && moneyState.transfers.length === transfersBeforeRetry + 1, r.data);
  check('frontend tem Tentar enviar novamente e aviso de Sandbox', html2.includes('Tentar enviar novamente') && html2.includes('Testes (Sandbox)') && html2.includes('não movimentam dinheiro real'), null);

  // --- Notificar clientes já aprovados por e-mail (retroativo).
  {
    const dbTest = createLibsqlClient({ url: DB_URL });
    const approvedRows = (await dbTest.execute("SELECT id FROM loan_applications WHERE status = 'approved' ORDER BY id ASC")).rows;
    check('há pedidos aprovados para a notificação retroativa', approvedRows.length >= 3, approvedRows.length);
    await dbTest.execute("UPDATE loan_applications SET approval_email_sent_at = '2026-01-01T00:00:00.000Z' WHERE status = 'approved'");
    const okId = Number(approvedRows[0].id);
    const invalidId = Number(approvedRows[1].id);
    const failId = Number(approvedRows[2].id);
    await dbTest.execute({ sql: "UPDATE loan_applications SET approval_email_sent_at = NULL, email = 'aprovado-ok@teste.com' WHERE id = ?", args: [okId] });
    await dbTest.execute({ sql: "UPDATE loan_applications SET approval_email_sent_at = NULL, email = 'invalido' WHERE id = ?", args: [invalidId] });
    await dbTest.execute({ sql: "UPDATE loan_applications SET approval_email_sent_at = NULL, email = 'aprovado-falha@teste.com' WHERE id = ?", args: [failId] });
    r = await api('/api/admin/approved-email-notifications', { method: 'GET' }, adminToken);
    check('prévia da notificação aos aprovados conta elegíveis/inválidos/já avisados', r.status === 200 && r.data.preview.brevoConfigured === true && r.data.preview.eligible === 2 && r.data.preview.invalidEmail === 1 && r.data.preview.alreadyNotified === r.data.preview.totalApproved - 3, r.data.preview);
    brevoState.failRecipients = ['aprovado-falha@teste.com'];
    const emailsBeforeApproved = brevoState.emails.length;
    r = await api('/api/admin/approved-email-notifications/send', { method: 'POST', body: '{}' }, adminToken);
    check('envio retroativo: 1 enviado, 1 falha parcial, 1 sem e-mail válido', r.status === 200 && r.data.report.sent === 1 && r.data.report.failed === 1 && r.data.report.invalidEmail === 1, r.data.report);
    check('e-mail retroativo só valor liberado e parcelas, com link do site', emailsTo('aprovado-ok@teste.com').length === 1 && /valor liberado de/.test(emailsTo('aprovado-ok@teste.com')[0].textContent) && /agora-emprestimos-vercel\.vercel\.app/.test(emailsTo('aprovado-ok@teste.com')[0].textContent) && !/juros|7%/.test(emailsTo('aprovado-ok@teste.com')[0].textContent), emailsTo('aprovado-ok@teste.com')[0] && emailsTo('aprovado-ok@teste.com')[0].textContent);
    brevoState.failRecipients = [];
    r = await api('/api/admin/approved-email-notifications/send', { method: 'POST', body: '{}' }, adminToken);
    check('segundo envio alcança quem falhou, sem duplicar quem já recebeu', r.status === 200 && r.data.report.sent === 1 && emailsTo('aprovado-ok@teste.com').length === 1 && emailsTo('aprovado-falha@teste.com').length === 2, r.data.report);
    const emailsAfterApproved = brevoState.emails.length;
    r = await api('/api/admin/approved-email-notifications/send', { method: 'POST', body: '{}' }, adminToken);
    check('terceiro clique não envia nada de novo', r.status === 200 && r.data.report.sent === 0 && brevoState.emails.length === emailsAfterApproved, r.data.report);
    check('envio retroativo não mandou e-mail para endereço inválido', emailsTo('invalido').length === 0 && emailsAfterApproved > emailsBeforeApproved, null);
    // Sem Brevo configurado: mensagem clara e nada é enviado.
    await dbTest.execute('UPDATE app_settings SET brevo_api_key = NULL WHERE id = 1');
    r = await api('/api/admin/approved-email-notifications', { method: 'GET' }, adminToken);
    check('prévia sem Brevo mostra não configurado', r.status === 200 && r.data.preview.brevoConfigured === false, r.data.preview);
    r = await api('/api/admin/approved-email-notifications/send', { method: 'POST', body: '{}' }, adminToken);
    check('envio retroativo sem Brevo é recusado sem enviar', r.status === 400 && /Brevo/.test(r.data.error || '') && brevoState.emails.length === emailsAfterApproved, r.data);
    r = await api('/api/admin/email-settings', { method: 'POST', body: JSON.stringify({ brevoApiKey: 'mock-brevo-key-teste-1234', senderEmail: 'agoraemprestimos@yahoo.com', adminEmail: 'agoraemprestimos@yahoo.com', adminPassword: 'Admin123' }) }, adminToken);
    check('configuração do Brevo restaurada após o teste', r.status === 200 && r.data.settings.configured === true, r.data);
  }
  check('frontend tem notificar aprovados com prévia e relatório', html2.includes('Notificar clientes aprovados por e-mail') && html2.includes('/api/admin/approved-email-notifications') && html2.includes('já tinham sido notificados'), null);

  await new Promise((resolve) => mockPush.close(resolve));
  console.log(`\n== RESULTADO: ${pass} PASS, ${fail} FAIL ==`);
  if (fail > 0) process.exitCode = 1;

  await new Promise((resolve) => mockBrevo.close(resolve));
  await new Promise((resolve) => mockBd.close(resolve));

  await new Promise((resolve) => mockMoney.close(resolve));
  server.kill('SIGTERM');
})().catch((e) => { console.error('ERRO NO TESTE:', e); process.exit(1); });
