// Servidor de Zelöa Store: sirve la web y guarda los precios que Zoe carga en /admin.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || '/data';
const DIR = fs.existsSync(DATA_DIR) ? DATA_DIR : ROOT;
const FILE = path.join(DIR, 'precios.json');
const STOCK = path.join(DIR, 'stock.json');
const VENTAS = path.join(DIR, 'ventas.json');
const PASSWORD = process.env.ADMIN_PASSWORD || '';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

const readJSON = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return def; } };
const writeJSON = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1)); fs.renameSync(f + '.tmp', f); };
const readPrices = () => readJSON(FILE, {});
const writePrices = (p) => writeJSON(FILE, p);

// Stock: { "02": { "38": 3, "39": 0 }, "00": { "u": 5 } }. "u" = pantuflas (talle único).
// Un modelo o talle sin número = sin cargar (la web lo muestra como siempre).
const cleanStock = (raw) => {
  const out = {};
  for (const [id, tal] of Object.entries(raw || {})) {
    if (!/^\d{2}$/.test(id) || !tal || typeof tal !== 'object') continue;
    const t = {};
    for (const [k, v] of Object.entries(tal)) {
      if (!/^(\d{2}|u)$/.test(k) || v === '' || v === null || v === undefined) continue;
      const n = Math.max(0, Math.min(9999, parseInt(v, 10)));
      if (!Number.isNaN(n)) t[k] = n;
    }
    if (Object.keys(t).length) out[id] = t;
  }
  return out;
};

const okPass = (given) => {
  if (!PASSWORD || typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
};

// Freno simple a intentos de clave
const fails = new Map();
const blocked = (ip) => { const f = fails.get(ip); return f && f.n >= 8 && Date.now() - f.t < 10 * 60 * 1000; };
const fail = (ip) => { const f = fails.get(ip) || { n: 0, t: 0 }; f.n++; f.t = Date.now(); fails.set(ip, f); };

const send = (res, code, body, type = 'application/json', extra = {}) => {
  res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

const readBody = (req) => new Promise((resolve) => {
  let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e5) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain', { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type' });

  if (url.pathname === '/api/precios' && req.method === 'GET') return send(res, 200, readPrices(), 'application/json', { 'Cache-Control': 'no-store' });

  if (url.pathname === '/api/stock' && req.method === 'GET') return send(res, 200, readJSON(STOCK, {}), 'application/json', { 'Cache-Control': 'no-store' });

  if (['/api/login', '/api/precios', '/api/stock', '/api/vendi', '/api/ventas'].includes(url.pathname) && req.method === 'POST') {
    if (blocked(ip)) return send(res, 429, { error: 'Demasiados intentos. Probá de nuevo en 10 minutos.' });
    const body = await readBody(req);
    if (!okPass(body.clave)) { fail(ip); return send(res, 401, { error: 'Clave incorrecta.' }); }
    fails.delete(ip);
    if (url.pathname === '/api/login') return send(res, 200, { ok: true });
    if (url.pathname === '/api/stock') { const st = cleanStock(body.stock); writeJSON(STOCK, st); return send(res, 200, { ok: true, stock: st }); }
    if (url.pathname === '/api/ventas') return send(res, 200, { ventas: readJSON(VENTAS, []).slice(-100).reverse() });
    if (url.pathname === '/api/vendi') {
      // Vendí: descuenta 1 par del talle. Con deshacer: true, lo devuelve y borra la última venta igual.
      const id = String(body.id || ''), talle = String(body.talle || '');
      if (!/^\d{2}$/.test(id) || !/^(\d{2}|u)$/.test(talle)) return send(res, 400, { error: 'Falta el modelo o el talle.' });
      const st = readJSON(STOCK, {}), ventas = readJSON(VENTAS, []);
      const cur = st[id] && typeof st[id][talle] === 'number' ? st[id][talle] : null;
      if (body.deshacer) {
        let i = ventas.length - 1; while (i >= 0 && !(ventas[i].id === id && ventas[i].talle === talle)) i--;
        if (i < 0) return send(res, 400, { error: 'No hay una venta para deshacer.' });
        ventas.splice(i, 1);
        if (cur !== null) st[id][talle] = cur + 1;
      } else {
        if (cur === 0) return send(res, 409, { error: 'Ese talle ya figura sin stock.' });
        if (cur !== null) st[id][talle] = cur - 1;
        ventas.push({ id, talle, fecha: new Date().toISOString() });
        if (ventas.length > 2000) ventas.splice(0, ventas.length - 2000);
      }
      writeJSON(STOCK, st); writeJSON(VENTAS, ventas);
      return send(res, 200, { ok: true, stock: st, quedan: st[id] ? st[id][talle] : null });
    }
    const clean = {};
    for (const [k, v] of Object.entries(body.precios || {})) {
      if (/^\d{2}$/.test(k)) { const n = String(v).replace(/\D/g, '').slice(0, 9); if (n) clean[k] = n; }
    }
    writePrices(clean);
    return send(res, 200, { ok: true, precios: clean });
  }

  // Archivos de la web
  let p = decodeURIComponent(url.pathname);
  if (p === '/' ) p = '/index.html';
  if (p === '/admin' || p === '/admin/') p = '/admin.html';
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT + path.sep) || /(^|\/)(server\.js|package\.json|precios\.json|stock\.json|ventas\.json|\.git)/.test(p)) return send(res, 404, 'No encontrado', 'text/plain');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'No encontrado', 'text/plain');
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const cache = type.startsWith('image/') ? 'public, max-age=86400' : 'no-cache';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
    res.end(data);
  });
}).listen(PORT, () => console.log('Zelöa en puerto ' + PORT + ', precios en ' + FILE));
