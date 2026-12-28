// Vaapty — servidor do sistema de intermediação de veículos.
// Sem dependências externas: Node 22+ (http, crypto, node:sqlite).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
const FILES = path.join(DATA, 'files');
fs.mkdirSync(FILES, { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'vapt.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS docs(coll TEXT, id TEXT, json TEXT, updated TEXT, PRIMARY KEY(coll,id));
CREATE TABLE IF NOT EXISTS singles(k TEXT PRIMARY KEY, json TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS auth(uid TEXT PRIMARY KEY, hash TEXT, salt TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY, uid TEXT, created TEXT, seen TEXT);
CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, name TEXT, ct TEXT, size INTEGER, uid TEXT, created TEXT);`);

const COLLS = ['users', 'tipos', 'agenda', 'veic', 'vendas', 'prods', 'desp', 'gastos', 'compradores', 'hist'];
const SINGLES = ['loja', 'cfgAg', 'metas', 'metaPad', 'skip', 'tvVal', 'tvSom', 'seq'];
const FIN_SINGLES = new Set(['loja', 'cfgAg', 'metas', 'metaPad', 'tvVal']);
const now = () => new Date().toISOString();
const rid = (n = 18) => crypto.randomBytes(n).toString('base64url');

const q = {
  docs: db.prepare('SELECT coll,json FROM docs'),
  doc: db.prepare('SELECT json FROM docs WHERE coll=? AND id=?'),
  upDoc: db.prepare('INSERT INTO docs(coll,id,json,updated) VALUES(?,?,?,?) ON CONFLICT(coll,id) DO UPDATE SET json=excluded.json,updated=excluded.updated'),
  delDoc: db.prepare('DELETE FROM docs WHERE coll=? AND id=?'),
  singles: db.prepare('SELECT k,json FROM singles'),
  upSingle: db.prepare('INSERT INTO singles(k,json,updated) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET json=excluded.json,updated=excluded.updated'),
  authCount: db.prepare('SELECT COUNT(*) n FROM auth'),
  auth: db.prepare('SELECT * FROM auth WHERE uid=?'),
  upAuth: db.prepare('INSERT INTO auth(uid,hash,salt,updated) VALUES(?,?,?,?) ON CONFLICT(uid) DO UPDATE SET hash=excluded.hash,salt=excluded.salt,updated=excluded.updated'),
  sess: db.prepare('SELECT * FROM sessions WHERE sid=?'),
  newSess: db.prepare('INSERT INTO sessions(sid,uid,created,seen) VALUES(?,?,?,?)'),
  seenSess: db.prepare('UPDATE sessions SET seen=? WHERE sid=?'),
  delSess: db.prepare('DELETE FROM sessions WHERE sid=?'),
  delUserSess: db.prepare('DELETE FROM sessions WHERE uid=? AND sid<>?'),
  oldSess: db.prepare('DELETE FROM sessions WHERE seen<?'),
  file: db.prepare('SELECT * FROM files WHERE id=?'),
  newFile: db.prepare('INSERT INTO files(id,name,ct,size,uid,created) VALUES(?,?,?,?,?,?)'),
  delFile: db.prepare('DELETE FROM files WHERE id=?'),
};

const getUser = id => { const r = q.doc.get('users', id); return r ? JSON.parse(r.json) : null; };
const allUsers = () => q.docs.all().filter(r => r.coll === 'users').map(r => JSON.parse(r.json));
const isFin = u => u && (u.perfil === 'Admin' || u.perfil === 'Gestor');
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 64).toString('hex');
const pwOk = pw => typeof pw === 'string' && pw.length >= 8 && pw.length <= 100;

// ---------- respostas ----------
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' };
function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, { ...SEC, 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}
function readBody(req, limit) {
  return new Promise((ok, bad) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { bad(Object.assign(new Error('Arquivo ou dados grandes demais'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', bad);
  });
}
const readJson = async req => { const b = await readBody(req, 8 * 1048576); try { return JSON.parse(b.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('JSON inválido'), { code: 400 }); } };
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const isHttps = req => req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
function setSid(req, res, sid, maxAge) {
  res.setHeader('Set-Cookie', `vsid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`);
}
function who(req) {
  const sid = cookies(req).vsid; if (!sid) return null;
  const s = q.sess.get(sid); if (!s) return null;
  const u = getUser(s.uid); if (!u || !u.ativo) { q.delSess.run(sid); return null; }
  q.seenSess.run(now(), sid);
  return { sid, u };
}

// ---------- tempo real (SSE) ----------
const streams = new Set();
function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const s of streams) { try { s.res.write(data); } catch { streams.delete(s); } }
}
setInterval(() => { for (const s of streams) { try { s.res.write(': ping\n\n'); } catch { streams.delete(s); } } }, 25000).unref();
const pvRoute = require('./pv')({ db, q, DATA, broadcast });
// ---- backup: cópia diária do banco (fica 30 dias) + baixar e restaurar pelo administrador ----
const BK = process.env.BACKUP_DIR || path.join(DATA, 'backups');
fs.mkdirSync(BK, { recursive: true });
function fazerBackup(tag) {
  const nome = `vaapty-${new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 16).replace(/[:T]/g, '-')}${tag ? '-' + tag : ''}.db`, alvo = path.join(BK, nome);
  try { if (fs.existsSync(alvo)) fs.unlinkSync(alvo); db.exec(`VACUUM INTO '${alvo.replace(/'/g, "''")}'`);
    const L = fs.readdirSync(BK).filter(f => /^vaapty-.*\.db$/.test(f)).sort(), dia = f => f.slice(7, 17), keep = new Set(L.slice(-10)); const vistos = new Set(); for (const f of [...L].reverse()) if (!vistos.has(dia(f))) { vistos.add(dia(f)); if (vistos.size <= 30) keep.add(f); } for (const f of L) if (!keep.has(f)) fs.unlinkSync(path.join(BK, f));
    // fotos e documentos: copia para a pasta de backup só os que ainda não estão lá
    try { const FD = path.join(DATA, 'files'), BF = path.join(BK, 'files'); if (fs.existsSync(FD)) { fs.mkdirSync(BF, { recursive: true }); for (const f of fs.readdirSync(FD)) { const d = path.join(BF, f); if (!fs.existsSync(d)) fs.copyFileSync(path.join(FD, f), d); } } } catch (e) { console.error('Falha ao copiar fotos para o backup:', e.message); }
    console.log('Backup salvo em', alvo); return alvo; } catch (e) { console.error('Falha no backup:', e.message); return null; }
}
setTimeout(() => { // ao ligar: só faz backup se o último tiver mais de 6 horas (evita encher a pasta se o sistema reiniciar várias vezes)
  try { const L = fs.readdirSync(BK).filter(f => /^vaapty-.*\.db$/.test(f)).map(f => fs.statSync(path.join(BK, f)).mtimeMs); if (L.length && Date.now() - Math.max(...L) < 6 * 3600e3) return; } catch { }
  fazerBackup('inicio'); }, 30e3).unref();
setInterval(() => fazerBackup(), 24 * 3600e3).unref();
function estadoJson() { const st = {}; for (const c of COLLS) st[c] = []; for (const r of q.docs.all()) if (st[r.coll]) st[r.coll].push(JSON.parse(r.json)); for (const r of q.singles.all()) st[r.k] = JSON.parse(r.json); return st; }

setInterval(() => q.oldSess.run(new Date(Date.now() - 30 * 864e5).toISOString()), 3600e3).unref();

// ---------- limite de tentativas de login ----------
const tries = new Map();
const limited = ip => { const t = (tries.get(ip) || []).filter(x => Date.now() - x < 10 * 60e3); tries.set(ip, t); return t.length >= 10; };
const ipOf = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname, m = req.method;

  if (p === '/api/setup' && m === 'GET') return send(res, 200, { needed: q.authCount.get().n === 0 });
  if (p === '/api/setup' && m === 'POST') {
    if (q.authCount.get().n > 0) return send(res, 409, { error: 'O sistema já foi configurado.' });
    const b = await readJson(req);
    const nome = String(b.nome || '').trim(), email = String(b.email || '').trim().toLowerCase();
    if (!nome || !/^\S+@\S+\.\S+$/.test(email)) return send(res, 400, { error: 'Informe nome e e-mail válidos.' });
    if (!pwOk(b.senha)) return send(res, 400, { error: 'A senha precisa ter pelo menos 8 caracteres.' });
    const u = { id: 'u' + rid(6), nome, email, perfil: 'Admin', ativo: true };
    q.upDoc.run('users', u.id, JSON.stringify(u), now());
    const salt = rid(16); q.upAuth.run(u.id, hashPw(b.senha, salt), salt, now());
    const sid = rid(); q.newSess.run(sid, u.id, now(), now()); setSid(req, res, sid, 30 * 86400);
    return send(res, 200, { ok: true, me: u.id });
  }
  if (p === '/api/login' && m === 'POST') {
    const ip = ipOf(req); if (limited(ip)) return send(res, 429, { error: 'Muitas tentativas. Aguarde 10 minutos.' });
    const b = await readJson(req), email = String(b.email || '').trim().toLowerCase();
    const u = allUsers().find(x => String(x.email || '').toLowerCase() === email && x.ativo);
    const a = u && q.auth.get(u.id);
    if (!a || !crypto.timingSafeEqual(Buffer.from(a.hash, 'hex'), Buffer.from(hashPw(b.senha || '', a.salt), 'hex'))) {
      tries.get(ip).push(Date.now()); return send(res, 401, { error: 'E-mail ou senha incorretos.' });
    }
    const sid = rid(); q.newSess.run(sid, u.id, now(), now()); setSid(req, res, sid, 30 * 86400);
    return send(res, 200, { ok: true, me: u.id });
  }
  if (p === '/api/logout' && m === 'POST') { const s = cookies(req).vsid; if (s) q.delSess.run(s); setSid(req, res, '', 0); return send(res, 200, { ok: true }); }

  const W = who(req);
  if (!W) return send(res, 401, { error: 'Faça login.' });
  const me = W.u;

  if (p === '/api/me') return send(res, 200, { me: me.id });
  if (await pvRoute(p, m, me, () => readJson(req), send, res)) return;
  if (p === '/api/versao' && m === 'GET') {
    let v = ''; try { v = fs.readFileSync(path.join(__dirname, 'versao.txt'), 'utf8').trim(); } catch { }
    return send(res, 200, { versao: v || 'desconhecida' });
  }
  if (p === '/api/atualizar' && m === 'POST') {
    if (me.perfil !== 'Admin') return send(res, 403, { error: 'Só o administrador atualiza o sistema.' });
    const REPO = 'https://raw.githubusercontent.com/gustavoneponuceno03-eng/Vaapty';
    try {
      const head = await (await fetch('https://api.github.com/repos/gustavoneponuceno03-eng/Vaapty/commits/main', { headers: { 'User-Agent': 'vaapty', Accept: 'application/vnd.github+json' } })).json();
      const sha = head && head.sha; if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new Error('não consegui ler a versão no GitHub');
      const F = [['server.js', 'http.createServer'], ['pv.js', 'module.exports'], ['public/index.html', '<!DOCTYPE html']], got = [];
      for (const [f, mark] of F) { const r = await fetch(`${REPO}/${sha}/${f}`); const t = r.ok ? await r.text() : ''; if (!t.includes(mark)) throw new Error('download incompleto de ' + f); got.push([f, t]); }
      try { fazerBackup('antes-de-atualizar'); } catch { }
      for (const [f, t] of got) { const fp = path.join(__dirname, f), tmp = fp + '.novo'; fs.writeFileSync(tmp, t); fs.renameSync(tmp, fp); }
      fs.writeFileSync(path.join(__dirname, 'versao.txt'), sha + ' ' + new Date().toISOString());
      send(res, 200, { ok: true, versao: sha });
      console.log('Atualizado para ' + sha.slice(0, 7) + '. Reiniciando...');
      setTimeout(() => process.exit(0), 800);
      return;
    } catch (e) { return send(res, 500, { error: 'Falha ao atualizar: ' + e.message }); }
  }
  if (p === '/api/backup' && m === 'GET') {
    if (me.perfil !== 'Admin') return send(res, 403, { error: 'Só o administrador baixa o backup.' });
    const body = JSON.stringify({ geradoEm: new Date().toISOString(), state: estadoJson() });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="vaapty-backup-${new Date().toISOString().slice(0, 10)}.json"`, 'Cache-Control': 'no-store' });
    return res.end(body);
  }
  if (p === '/api/restore' && m === 'POST') {
    if (me.perfil !== 'Admin') return send(res, 403, { error: 'Só o administrador restaura backup.' });
    const b = await readJson(req); const st = b && (b.state || b);
    if (!st || typeof st !== 'object') return send(res, 400, { error: 'Arquivo de backup inválido.' });
    fazerBackup('antes-de-restaurar');
    const now = new Date().toISOString(); let n = 0, ign = 0;
    db.exec('BEGIN');
    try {
      for (const c of COLLS) for (const d of (Array.isArray(st[c]) ? st[c] : [])) {
        if (!d || typeof d.id !== 'string' || !d.id) { ign++; continue; }
        if (c === 'users' && d.id === me.id) { ign++; continue; } // não sobrescreve quem está restaurando
        if (c === 'users' && d.perfil === 'Admin' && q.docs.all().some(r => r.coll === 'users' && JSON.parse(r.json).email === d.email && JSON.parse(r.json).id !== d.id)) { ign++; continue; }
        if (d.u === '__ADMIN__') d.u = me.id; if (d.por === '__ADMIN__') d.por = me.id;
        q.upDoc.run(c, d.id, JSON.stringify(d), now); n++;
      }
      for (const k of SINGLES) if (st[k] !== undefined && st[k] !== null) q.upSingle.run(k, JSON.stringify(st[k]), now);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); return send(res, 500, { error: 'Falha ao restaurar: ' + e.message }); }
    broadcast({ reload: true });
    return send(res, 200, { ok: true, registros: n, ignorados: ign });
  }

  if (p === '/api/state' && m === 'GET') {
    const st = {}; COLLS.forEach(c => st[c] = []);
    for (const r of q.docs.all()) if (st[r.coll]) st[r.coll].push(JSON.parse(r.json));
    for (const r of q.singles.all()) st[r.k] = JSON.parse(r.json);
    return send(res, 200, { me: me.id, state: st });
  }

  if (p === '/api/sync' && m === 'POST') {
    const b = await readJson(req), up = b.up || {}, del = b.del || {}, one = b.one || {}, out = { up: {}, del: {}, one: {} };
    const deny = msg => { throw Object.assign(new Error(msg), { code: 403 }); };
    db.exec('BEGIN');
    try {
      for (const [c, recs] of Object.entries(up)) {
        if (!COLLS.includes(c) || !Array.isArray(recs)) continue;
        for (const r of recs) {
          if (!r || typeof r.id !== 'string' || r.id.length > 80) continue;
          const prev = q.doc.get(c, r.id);
          if (c === 'hist' && prev) continue; // histórico não se altera
          if (c === 'users') {
            const old = prev ? JSON.parse(prev.json) : null;
            if (!isFin(me)) { // só a própria foto
              if (!old || r.id !== me.id) deny('Sem permissão para alterar funcionários.');
              const keep = { ...old, foto: r.foto }; if (!r.foto) delete keep.foto;
              Object.keys(r).forEach(k => delete r[k]); Object.assign(r, keep);
            } else if (me.perfil === 'Gestor' && ((old && old.perfil === 'Admin') || r.perfil === 'Admin')) deny('Gestor não altera administradores.');
            if (r.id === me.id) { r.ativo = true; if (old) r.perfil = old.perfil; }
            if (old && old.ativo && !r.ativo) q.delUserSess.run(r.id, '');
          }
          q.upDoc.run(c, r.id, JSON.stringify(r), now());
          (out.up[c] = out.up[c] || []).push(r);
        }
      }
      for (const [c, ids] of Object.entries(del)) {
        if (!COLLS.includes(c) || !Array.isArray(ids) || c === 'hist') continue;
        if ((c === 'users' || c === 'gastos' || c === 'tipos') && !isFin(me)) deny('Sem permissão para excluir.');
        for (const id of ids) { q.delDoc.run(c, String(id)); (out.del[c] = out.del[c] || []).push(String(id)); }
      }
      for (const [k, v] of Object.entries(one)) {
        if (!SINGLES.includes(k)) continue;
        if (FIN_SINGLES.has(k) && !isFin(me)) continue;
        q.upSingle.run(k, JSON.stringify(v), now()); out.one[k] = v;
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    broadcast({ from: req.headers['x-client'] || '', ...out });
    return send(res, 200, { ok: true });
  }

  if (p === '/api/pass' && m === 'POST') {
    const b = await readJson(req);
    if (!pwOk(b.senha)) return send(res, 400, { error: 'A senha precisa ter pelo menos 8 caracteres.' });
    const target = b.uid ? getUser(b.uid) : me;
    if (!target) return send(res, 404, { error: 'Funcionário não encontrado.' });
    if (target.id === me.id) {
      const a = q.auth.get(me.id);
      if (a && hashPw(b.atual || '', a.salt) !== a.hash) return send(res, 400, { error: 'A senha atual está incorreta.' });
    } else {
      if (!isFin(me)) return send(res, 403, { error: 'Sem permissão.' });
      if (me.perfil === 'Gestor' && target.perfil === 'Admin') return send(res, 403, { error: 'Gestor não altera a senha de administradores.' });
    }
    const salt = rid(16); q.upAuth.run(target.id, hashPw(b.senha, salt), salt, now());
    q.delUserSess.run(target.id, target.id === me.id ? W.sid : '');
    return send(res, 200, { ok: true });
  }

  if (p === '/api/upload' && m === 'POST') {
    const buf = await readBody(req, 20 * 1048576);
    if (!buf.length) return send(res, 400, { error: 'Arquivo vazio.' });
    const ct = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0];
    if (!/^(image\/(png|jpe?g|webp|gif|svg\+xml)|application\/pdf)$/.test(ct)) return send(res, 415, { error: 'Envie PDF ou imagem.' });
    const id = rid(12), name = decodeURIComponent(String(req.headers['x-filename'] || 'arquivo')).slice(0, 200);
    fs.writeFileSync(path.join(FILES, id), buf);
    q.newFile.run(id, name, ct, buf.length, me.id, now());
    return send(res, 200, { id, url: '/files/' + id, ct, size: buf.length });
  }
  const mf = p.match(/^\/api\/files\/([\w-]+)$/);
  if (mf && m === 'DELETE') {
    if (!isFin(me)) return send(res, 403, { error: 'Sem permissão.' });
    q.delFile.run(mf[1]); fs.rmSync(path.join(FILES, mf[1]), { force: true });
    return send(res, 200, { ok: true });
  }

  if (p === '/api/events') {
    res.writeHead(200, { ...SEC, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    const s = { res, uid: me.id }; streams.add(s);
    req.on('close', () => streams.delete(s));
    return;
  }
  return send(res, 404, { error: 'Não encontrado.' });
}

// ---------- servidor ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const mf = url.pathname.match(/^\/files\/([\w-]+)$/);
    if (mf) {
      if (!who(req)) return send(res, 401, 'Faça login para ver este arquivo.');
      const f = q.file.get(mf[1]); if (!f) return send(res, 404, 'Arquivo não encontrado.');
      const fp = path.join(FILES, f.id);
      if (!fs.existsSync(fp)) return send(res, 404, 'Arquivo não encontrado neste servidor.');
      res.writeHead(200, { ...SEC, 'Content-Type': f.ct, 'Content-Length': f.size, 'Cache-Control': 'private, max-age=86400', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" });
      const st = fs.createReadStream(fp); st.on('error', () => { if (!res.headersSent) res.writeHead(404); res.end(); }); return st.pipe(res);
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { ...SEC, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      { const st = fs.createReadStream(path.join(PUB, 'index.html')); st.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); }); return st.pipe(res); }
    }
    if (url.pathname === '/health') return send(res, 200, { ok: true });
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    return send(res, 404, 'Não encontrado.');
  } catch (e) {
    if (!res.headersSent) send(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.code ? e.message : 'Erro no servidor.' });
    if (!e.code) console.error(e);
  }
});
process.on('uncaughtException', e => console.error('Erro inesperado (o sistema continua no ar):', e && e.message));
process.on('unhandledRejection', e => console.error('Erro inesperado (o sistema continua no ar):', e && e.message));
server.on('error', e => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`\n  A porta ${PORT} ja esta em uso: o Vaapty ja esta aberto em outra janela deste computador.\n  Feche TODAS as janelas pretas do Vaapty e abra so uma.\n  Tentando de novo em 30 segundos...`);
    setTimeout(() => server.listen(PORT), 30e3);
  } else console.error('Erro no servidor:', e && e.message);
});
server.listen(PORT, () => console.log(`Vaapty no ar na porta ${PORT}`));
