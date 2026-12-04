'use strict';
// Robô de pré-vendas: a cada 5 minutos entra no sistema de Pré-vendas da franquia
// (com o usuário configurado em Configurações), lê os agendamentos e lança na Agenda
// do Vaapty, creditados ao robô de pré-venda (ex.: Fernanda IA).
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');

module.exports = function startPv({ db, q, DATA, broadcast }) {
  db.exec('CREATE TABLE IF NOT EXISTS pvcfg(k TEXT PRIMARY KEY, json TEXT)');
  const getK = db.prepare('SELECT json FROM pvcfg WHERE k=?'), setK = db.prepare('INSERT INTO pvcfg(k,json) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET json=excluded.json');
  const rd = k => { const r = getK.get(k); return r ? JSON.parse(r.json) : null; };
  const wr = (k, v) => setK.run(k, JSON.stringify(v));

  // chave local para guardar a senha criptografada (fica só no servidor)
  const keyFile = path.join(DATA, '.pvkey');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 });
  const KEY = fs.readFileSync(keyFile);
  const enc = s => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const e = Buffer.concat([c.update(String(s), 'utf8'), c.final()]); return [iv, c.getAuthTag(), e].map(b => b.toString('base64')).join('.'); };
  const dec = s => { try { const [iv, tag, e] = s.split('.').map(x => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv); d.setAuthTag(tag); return Buffer.concat([d.update(e), d.final()]).toString('utf8'); } catch { return ''; } };

  // horário de Brasília (UTC-3, sem horário de verão)
  const brNow = () => new Date(Date.now() - 3 * 3600e3).toISOString();
  const today = () => brNow().slice(0, 10);

  const cfg = () => rd('cfg') || {};
  const status = () => rd('status') || {};
  const setStatus = s => wr('status', { ...status(), ...s });

  function req(method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(url), lib = u.protocol === 'http:' ? http : https;
      const ipHost = /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname);
      const data = body ? JSON.stringify(body) : null;
      const r = lib.request({ method, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, timeout: 20000,
        rejectUnauthorized: !ipHost, // o Pré-vendas usa certificado próprio no endereço IP
        headers: { 'Accept': 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
        let b = ''; res.setEncoding('utf8'); res.on('data', d => { b += d; if (b.length > 20e6) r.destroy(); });
        res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { } resolve({ s: res.statusCode, j }); });
      });
      r.on('timeout', () => r.destroy(new Error('tempo esgotado'))); r.on('error', reject);
      if (data) r.write(data); r.end();
    });
  }

  let token = null, lojaId = null;
  async function login(c) {
    const pass = dec(c.pass || '');
    if (!c.url || !c.user || !pass) throw new Error('Robô sem endereço, usuário ou senha.');
    const r = await req('POST', c.url.replace(/\/+$/, '') + '/api/auth/login', { user: c.user, pass });
    if (r.s !== 200 || !r.j || !r.j.success || !r.j.token) throw new Error('Login no Pré-vendas recusado' + (r.j && r.j.message ? ': ' + r.j.message : ` (código ${r.s})`) + '.');
    token = r.j.token; lojaId = c.lojaId || (r.j.user && r.j.user.lojaId) || 1;
  }
  async function listar(c) {
    if (!token) await login(c);
    const go = () => req('GET', c.url.replace(/\/+$/, '') + '/api/agendamentos', null, { Authorization: `Bearer ${token}`, 'X-Loja-Id': String(lojaId) });
    let r = await go();
    if (r.s === 401 || r.s === 403) { token = null; await login(c); r = await go(); }
    if (r.s !== 200) throw new Error(`Pré-vendas respondeu com código ${r.s} ao listar os agendamentos.`);
    const L = Array.isArray(r.j) ? r.j : (r.j && (r.j.agendamentos || r.j.data || r.j.rows)) || null;
    if (!Array.isArray(L)) throw new Error('Formato inesperado na lista de agendamentos do Pré-vendas.');
    return L;
  }

  // "2026-12-05 09:00:00" (hora local) ou ISO com fuso -> {data:'2026-12-05', hora:'09:00'}
  function quando(v) {
    if (!v) return null; const s = String(v).trim();
    if (/[zZ]$|[+-]\d\d:?\d\d$/.test(s)) { const d = new Date(s); if (isNaN(d)) return null; const b = new Date(d.getTime() - 3 * 3600e3).toISOString(); return { data: b.slice(0, 10), hora: b.slice(11, 16) }; }
    const m = s.match(/^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)/); if (m) return { data: m[1], hora: m[2] };
    const m2 = s.match(/^(\d\d)\/(\d\d)\/(\d{4})[ ,]+(\d\d:\d\d)/); if (m2) return { data: `${m2[3]}-${m2[2]}-${m2[1]}`, hora: m2[4] };
    return null;
  }
  const dig = s => String(s || '').replace(/\D/g, '');
  const tel8 = s => dig(s).slice(-8);
  const fd = s => s.split('-').reverse().join('/');
  const pick = (o, ...k) => { for (const x of k) if (o[x] !== undefined && o[x] !== null && o[x] !== '') return o[x]; return ''; };
  const MEIO = p => { const s = String(p || '').toLowerCase(); if (/insta|face|tiktok|meta|social/.test(s)) return 'Redes sociais'; if (/olx|webmotors|market|mercado/.test(s)) return 'Marketplace'; if (/site|google/.test(s)) return 'Site'; if (/whats|direto|org/.test(s)) return 'WhatsApp'; return 'WhatsApp'; };

  const docs = c => db.prepare('SELECT json FROM docs WHERE coll=?').all(c).map(r => JSON.parse(r.json));

  let rodando = false;
  async function rodar(motivo) {
    const c = cfg(); if (rodando) return status(); if (!c.ativo && motivo !== 'manual') return status();
    rodando = true; const t0 = brNow();
    try {
      const L = await listar(c);
      const users = docs('users'), bot = users.find(u => u.id === c.bot) || users.find(u => u.bot && u.ativo) || users.find(u => u.perfil === 'Admin');
      const desde = c.desde || today();
      const ag = docs('agenda'), up = { agenda: [], hist: [] }; let novos = 0, atual = 0, ignor = 0;
      const ts = brNow().slice(0, 16);
      for (const a of L) {
        const w = quando(pick(a, 'data_hora', 'dataHora', 'data'));
        if (!w || w.data < desde) { ignor++; continue; }
        const extId = String(pick(a, 'id', 'agendamento_id', 'agendamentoId') || crypto.createHash('sha1').update(dig(pick(a, 'telefone')) + '|' + pick(a, 'data_hora')).digest('hex').slice(0, 16));
        const st = String(pick(a, 'status', 'situacao')).toLowerCase(), canc = /cancel/.test(st);
        const nome = String(pick(a, 'nome', 'cliente_nome', 'cliente') || 'Cliente').trim(), tel = String(pick(a, 'telefone', 'whatsapp', 'celular'));
        const marca = String(pick(a, 'veiculo_marca', 'marca')), modelo = String(pick(a, 'veiculo_modelo', 'modelo')), ano = String(pick(a, 'veiculo_ano', 'ano')), km = +String(pick(a, 'veiculo_km', 'km')).replace(/\D/g, '') || 0;
        const plat = String(pick(a, 'plataforma', 'origem', 'canal'));
        // já existe? (pelo id do Pré-vendas ou pelo mesmo telefone no mesmo dia)
        let x = ag.find(y => y.pvId === extId) || ag.find(y => !y.pvId && tel8(y.prop && y.prop.tel) && tel8(y.prop.tel) === tel8(tel) && y.data === w.data && y.status !== 'cancelado');
        if (x) {
          let mud = false;
          if (!x.pvId) { x.pvId = extId; mud = true; }
          if (x.status === 'aguardando' && canc) { x.status = 'cancelado'; x.motivo = 'Cancelado no Pré-vendas'; mud = true; up.hist.push({ id: 'hpv-' + crypto.randomBytes(6).toString('hex'), ts, u: bot.id, cat: 'Agenda', step: 'cancel', aid: x.id, txt: `Avaliação de ${x.prop.nome} em ${fd(x.data)} às ${x.hora} cancelada no Pré-vendas.` }); }
          else if (x.status === 'aguardando' && x.pvId === extId && (x.data !== w.data || x.hora !== w.hora)) { const ant = `${fd(x.data)} ${x.hora}`; x.data = w.data; x.hora = w.hora; mud = true; up.hist.push({ id: 'hpv-' + crypto.randomBytes(6).toString('hex'), ts, u: bot.id, cat: 'Agenda', step: 'remarc', aid: x.id, txt: `Avaliação de ${x.prop.nome} remarcada no Pré-vendas de ${ant} para ${fd(w.data)} ${w.hora}.` }); }
          if (mud) { q.upDoc.run('agenda', x.id, JSON.stringify(x), new Date().toISOString()); up.agenda.push(x); atual++; }
          continue;
        }
        if (canc) { ignor++; continue; }
        const criado = quando(pick(a, 'criado_em', 'created_at', 'createdAt', 'data_criacao'));
        const n = { id: 'pv-' + extId, pvId: extId, fonte: 'pre-vendas', por: bot.id, criado: new Date().toISOString(), data: w.data, hora: w.hora, resp: null, canal: 'Receptivo', indic: '', origem: MEIO(plat), plataforma: plat, prop: { nome, tel, email: '', doc: '', cidade: String(pick(a, 'cidade')) }, veic: { marca, modelo, ano, km }, status: 'aguardando' };
        q.upDoc.run('agenda', n.id, JSON.stringify(n), new Date().toISOString()); up.agenda.push(n); ag.push(n); novos++;
        const hts = criado && criado.data >= desde ? `${criado.data}T${criado.hora}` : ts;
        up.hist.push({ id: 'hpv-' + extId, ts: hts, u: bot.id, cat: 'Agenda', step: 'lead', aid: n.id, txt: `Lead ${nome} agendado por ${bot.nome} no Pré-vendas${plat ? ' (' + plat + ')' : ''} com ${[marca, modelo, ano].filter(Boolean).join(' ') || 'veículo não informado'}. Avaliação em ${fd(w.data)} às ${w.hora}.` });
      }
      for (const h of up.hist) q.upDoc.run('hist', h.id, JSON.stringify(h), new Date().toISOString());
      if (up.agenda.length || up.hist.length) broadcast({ from: 'pv', up, del: {}, one: {} });
      const s = { ts: t0, ok: true, msg: `${L.length} agendamentos lidos · ${novos} novos · ${atual} atualizados`, novos, atual, total: L.length, totNovos: (status().totNovos || 0) + novos };
      setStatus(s); return s;
    } catch (e) {
      const s = { ts: t0, ok: false, msg: String(e.message || e) }; setStatus(s); console.error('[pré-vendas]', s.msg); return s;
    } finally { rodando = false; }
  }
  setTimeout(() => rodar('auto'), 20e3).unref();
  setInterval(() => rodar('auto'), 5 * 60e3).unref();

  // ---- rotas (só administrador e gestor; só o administrador muda a configuração) ----
  const pub = () => { const c = cfg(); return { url: c.url || '', user: c.user || '', lojaId: c.lojaId || '', ativo: !!c.ativo, bot: c.bot || '', desde: c.desde || '', temSenha: !!c.pass, status: status() }; };
  return async function rota(p, m, me, readJson, send, res) {
    if (!p.startsWith('/api/pv')) return false;
    const fin = me.perfil === 'Admin' || me.perfil === 'Gestor';
    if (!fin) { send(res, 403, { error: 'Sem permissão.' }); return true; }
    if (p === '/api/pv' && m === 'GET') { send(res, 200, pub()); return true; }
    if (p === '/api/pv' && m === 'POST') {
      if (me.perfil !== 'Admin') { send(res, 403, { error: 'Só o administrador muda o robô.' }); return true; }
      const b = await readJson(), c = cfg();
      const url = String(b.url || '').trim();
      if (url && !/^https?:\/\/[^\s/]+/.test(url)) { send(res, 400, { error: 'Endereço inválido. Ex.: https://76.13.170.252' }); return true; }
      const n = { ...c, url: url.replace(/\/+$/, ''), user: String(b.user || '').trim(), lojaId: b.lojaId ? +b.lojaId || '' : '', ativo: !!b.ativo, bot: String(b.bot || ''), desde: /^\d{4}-\d\d-\d\d$/.test(b.desde || '') ? b.desde : (c.desde || today()) };
      if (typeof b.pass === 'string' && b.pass.length) { if (b.pass.length > 200) { send(res, 400, { error: 'Senha longa demais.' }); return true; } n.pass = enc(b.pass); }
      wr('cfg', n); token = null;
      send(res, 200, pub()); return true;
    }
    if (p === '/api/pv/ativo' && m === 'POST') {
      if (me.perfil !== 'Admin') { send(res, 403, { error: 'Só o administrador liga ou desliga o robô.' }); return true; }
      const b = await readJson(), c = cfg();
      if (b.ativo && (!c.url || !c.user || !c.pass)) { send(res, 400, { error: 'Preencha endereço, usuário e senha e salve antes de ligar.' }); return true; }
      wr('cfg', { ...c, ativo: !!b.ativo, desde: c.desde || today() });
      if (b.ativo) rodar('auto');
      send(res, 200, pub()); return true;
    }
    if (p === '/api/pv/run' && m === 'POST') { await rodar('manual'); send(res, 200, pub()); return true; }
    send(res, 404, { error: 'Não encontrado.' }); return true;
  };
};
