// Função serverless da Vercel (Node). Reutiliza o MESMO handler de
// requisição do server.js — sem duplicar nenhuma regra de negócio.
// A Vercel preserva o req.url original quando a rota vem de um rewrite
// (vercel.json), então o roteamento de /api/* funciona igual ao local.
// O banco é inicializado (ensureInit) no primeiro uso de cada cold start.
'use strict';

const { handleRequest } = require('../server.js');

module.exports = async (req, res) => {
  // A função só atende a API; o resto (páginas e arquivos) é servido pela
  // CDN da Vercel a partir de public/ (vercel.json).
  if (!req.url || !req.url.startsWith('/api/')) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Rota não encontrada.' }));
    return;
  }
  await handleRequest(req, res);
};
