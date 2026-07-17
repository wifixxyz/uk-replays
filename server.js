#!/usr/bin/env node
'use strict';
// ═══ Хранилище повторов: приём с оверлея + веб-морда с плеером ═══
// Без единой зависимости — только то, что есть в Node.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CFG = {
  port:     +(process.env.PORT || 8080),
  host:     process.env.HOST || '127.0.0.1',      // наружу выставляет Caddy
  dir:      process.env.DATA_DIR || path.join(__dirname, 'data'),
  password: process.env.PASSWORD || '',
  token:    process.env.TOKEN || '',
  maxGb:    +(process.env.MAX_GB || 20),
  secret:   process.env.SECRET || ''
};

if (!CFG.password || !CFG.token) {
  console.error('Не заданы PASSWORD и TOKEN. Запускай через systemd или задай переменные окружения.');
  process.exit(1);
}
if (!CFG.secret) CFG.secret = crypto.randomBytes(32).toString('hex');

const FILES = path.join(CFG.dir, 'files');
const INDEX = path.join(CFG.dir, 'index.json');
const SETTINGS = path.join(CFG.dir, 'settings.json');
fs.mkdirSync(FILES, { recursive: true });

// Настройки из веб-морды лежат вместе с данными и не затираются обновлением приложения.
function loadSettings () {
  try {
    const data = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
    if (Number.isFinite(data.maxGb) && data.maxGb >= 1 && data.maxGb <= 10000) CFG.maxGb = data.maxGb;
  } catch (_) {}
}
function saveSettings () {
  const tmp = SETTINGS + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ maxGb: CFG.maxGb }, null, 2));
  fs.renameSync(tmp, SETTINGS);
}
loadSettings();

// ——— индекс ———
function load () { try { return JSON.parse(fs.readFileSync(INDEX, 'utf8')); } catch (_) { return []; } }
function save (list) { fs.writeFileSync(INDEX, JSON.stringify(list, null, 1)); }
let items = load();

// ——— вычистка старого, чтобы диск не кончился ———
function prune () {
  const limit = CFG.maxGb * 1024 ** 3;
  let total = items.reduce((s, i) => s + (i.size || 0), 0);
  items.sort((a, b) => b.t - a.t);
  let deleted = 0;
  while (total > limit && items.length > 1) {
    const old = items.pop();
    try { fs.unlinkSync(path.join(FILES, old.id + '.mp4')); } catch (_) {}
    total -= old.size || 0;
    deleted++;
    console.log('вычистил старый повтор:', old.id);
  }
  save(items);
  return deleted;
}

// ——— подписанные куки без библиотек ———
function sign (v) {
  return v + '.' + crypto.createHmac('sha256', CFG.secret).update(v).digest('hex').slice(0, 32);
}
function verify (s) {
  if (!s || !s.includes('.')) return false;
  const i = s.lastIndexOf('.');
  const v = s.slice(0, i);
  if (sign(v) !== s) return false;
  return Date.now() - (+v) < 30 * 24 * 3600e3;      // сессия живёт 30 дней
}
function authed (req) {
  const c = /(?:^|;\s*)s=([^;]+)/.exec(req.headers.cookie || '');
  return c && verify(decodeURIComponent(c[1]));
}
// сравнение без утечки времени — чтобы пароль нельзя было подобрать по задержке
function equals (a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

// ——— простая защита от перебора пароля ———
const tries = new Map();
function throttled (ip) {
  const t = tries.get(ip);
  if (!t) return false;
  if (t.n >= 5 && Date.now() - t.at < 15 * 60e3) return true;
  if (Date.now() - t.at > 15 * 60e3) tries.delete(ip);
  return false;
}
function failed (ip) {
  const t = tries.get(ip) || { n: 0, at: Date.now() };
  t.n++; t.at = Date.now(); tries.set(ip, t);
}

const json = (res, code, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
};

const { execFile } = require('child_process');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // ═══ приём повтора с оверлея ═══
  if (p === '/api/upload' && req.method === 'POST') {
    const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!equals(auth, CFG.token)) return json(res, 401, { error: 'неверный токен' });

    const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const file = path.join(FILES, id + '.mp4');
    const out = fs.createWriteStream(file);
    let size = 0;
    req.on('data', c => { size += c.length; });
    req.pipe(out);
    out.on('finish', () => {
      const dec = s => { try { return decodeURIComponent(s || ''); } catch (_) { return ''; } };
      const item = {
        id, size,
        t: Date.now(),
        name: dec(req.headers['x-name']) || (id + '.mp4'),
        note: dec(req.headers['x-note']).slice(0, 2000),
        secs: +(req.headers['x-secs'] || 0)
      };
      items.unshift(item);
      save(items); prune();
      console.log('принят повтор', id, (size / 1048576).toFixed(1), 'МБ от', ip);
      json(res, 200, { ok: true, id, url: '/v/' + id });
    });
    out.on('error', e => json(res, 500, { error: e.message }));
    return;
  }

  // ═══ вход ═══
  if (p === '/api/login' && req.method === 'POST') {
    if (throttled(ip)) return json(res, 429, { error: 'слишком много попыток, подожди 15 минут' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on('end', () => {
      let pw = '';
      try { pw = JSON.parse(body).password || ''; } catch (_) {}
      if (!equals(pw, CFG.password)) { failed(ip); return json(res, 401, { error: 'неверный пароль' }); }
      tries.delete(ip);
      res.setHeader('Set-Cookie', `s=${encodeURIComponent(sign(String(Date.now())))}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}`);
      json(res, 200, { ok: true });
    });
    return;
  }
  if (p === '/api/logout') {
    res.setHeader('Set-Cookie', 's=; Path=/; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  // ═══ дальше только для своих ═══
  if (p.startsWith('/api/') || p.startsWith('/v/')) {
    if (!authed(req)) return json(res, 401, { error: 'нужен вход' });
  }

  if (p === '/api/update' && req.method === 'POST') {
    execFile(
      '/usr/bin/sudo',
      ['/usr/bin/systemctl', 'start', '--no-block', 'uk-replays-update.service'],
      { timeout: 5000 },
      (err, stdout, stderr) => {
        if (err) {
          console.error('ошибка запуска обновления:', stderr || err.message);
          return json(res, 500, {
            error: 'не удалось запустить обновление',
            detail: String(stderr || err.message).slice(0, 500)
          });
        }
        json(res, 202, {
          ok: true,
          message: 'обновление запущено'
        });
      }
    );
    return;
  }

  if (p === '/api/list') {
    return json(res, 200, {
      items: items.map(i => ({ ...i, url: '/v/' + i.id })),
      usedGb: +(items.reduce((s, i) => s + i.size, 0) / 1024 ** 3).toFixed(2),
      maxGb: CFG.maxGb
    });
  }

  if (p === '/api/settings' && req.method === 'POST') {
    let body = '';
    req.on('data', c => {
      body += c;
      if (body.length > 1e4) req.destroy();
    });
    req.on('end', () => {
      let maxGb;
      try { maxGb = Number(JSON.parse(body).maxGb); } catch (_) {}
      if (!Number.isFinite(maxGb) || maxGb < 1 || maxGb > 10000) {
        return json(res, 400, { error: 'лимит должен быть от 1 до 10000 ГБ' });
      }
      CFG.maxGb = Math.round(maxGb * 100) / 100;
      try {
        saveSettings();
        const deleted = prune();
        const usedGb = +(items.reduce((s, i) => s + (i.size || 0), 0) / 1024 ** 3).toFixed(2);
        console.log('лимит хранилища изменён:', CFG.maxGb, 'ГБ; удалено повторов:', deleted);
        return json(res, 200, { ok: true, maxGb: CFG.maxGb, usedGb, deleted });
      } catch (e) {
        console.error('не удалось сохранить настройки:', e.message);
        return json(res, 500, { error: 'не удалось сохранить настройки' });
      }
    });
    return;
  }

  if (p.startsWith('/api/del/') && req.method === 'DELETE') {
    const id = p.slice(9);
    const i = items.findIndex(x => x.id === id);
    if (i < 0) return json(res, 404, { error: 'нет такого' });
    try { fs.unlinkSync(path.join(FILES, id + '.mp4')); } catch (_) {}
    items.splice(i, 1); save(items);
    return json(res, 200, { ok: true });
  }

  if (p.startsWith('/api/note/') && req.method === 'POST') {
    const id = p.slice(10);
    const it = items.find(x => x.id === id);
    if (!it) return json(res, 404, { error: 'нет такого' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', () => {
      try { it.note = String(JSON.parse(body).note || '').slice(0, 2000); save(items); } catch (_) {}
      json(res, 200, { ok: true });
    });
    return;
  }

  // ═══ отдача видео с поддержкой перемотки ═══
  if (p.startsWith('/v/')) {
    const id = p.slice(3).replace(/[^a-z0-9]/gi, '');
    const file = path.join(FILES, id + '.mp4');
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('нет файла'); }
    const size = fs.statSync(file).size;
    const range = req.headers.range;
    const dl = url.searchParams.has('dl');
    const head = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' };
    if (dl) head['Content-Disposition'] = `attachment; filename="${id}.mp4"`;

    if (range) {   // без этого плеер не умеет перематывать
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      const start = m[1] ? +m[1] : 0;
      const end = m[2] ? +m[2] : size - 1;
      if (start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...head, 'Content-Length': size });
    return fs.createReadStream(file).pipe(res);
  }

  if (p === '/' || p === '/index.html') {
    const html = PAGE(authed(req));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  res.writeHead(404); res.end('404');
});

server.listen(CFG.port, CFG.host, () =>
  console.log(`повторы: http://${CFG.host}:${CFG.port} · хранилище ${CFG.dir} · лимит ${CFG.maxGb} ГБ`));

// ═══════════ веб-морда ═══════════
const PAGE = (ok) => `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Повторы</title>
<style>
:root{--ink:#0d1117;--panel:#161b22;--line:#2a323d;--text:#e6edf3;--dim:#7d8590;--signal:#ff8c1a;--danger:#e5484d}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--ink);color:var(--text);font-family:system-ui,sans-serif;padding:16px;max-width:1100px;margin:0 auto}
h1{font-size:18px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center}
h1 span{font-size:11px;color:var(--dim);font-weight:400}
input,button{font-family:inherit;font-size:14px}
input{background:var(--panel);border:1px solid var(--line);color:var(--text);padding:9px 11px;border-radius:6px;outline:none}
input:focus{border-color:var(--signal)}
button{background:var(--panel);border:1px solid var(--line);color:var(--text);padding:9px 14px;border-radius:6px;cursor:pointer}
button:hover{border-color:var(--signal)}
.login{max-width:320px;margin:18vh auto;display:flex;flex-direction:column;gap:10px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;overflow:hidden}
.card video{width:100%;display:block;background:#000;aspect-ratio:16/9}
.meta{padding:8px 10px;font-size:12px;color:var(--dim);display:flex;justify-content:space-between;gap:8px}
.note{padding:0 10px 8px;font-size:12px}
.note textarea{width:100%;background:var(--ink);border:1px solid var(--line);color:var(--text);border-radius:5px;
  padding:6px;font-family:inherit;font-size:12px;resize:vertical;min-height:38px;outline:none}
.note textarea:focus{border-color:var(--signal)}
.acts{display:flex;gap:6px;padding:0 10px 10px}
.acts a,.acts button{font-size:11px;padding:5px 9px;text-decoration:none;color:var(--text);
  background:var(--ink);border:1px solid var(--line);border-radius:5px;cursor:pointer}
.acts .del:hover{border-color:var(--danger);color:var(--danger)}
.err{color:var(--danger);font-size:12px;min-height:16px}
.empty{color:var(--dim);text-align:center;padding:40px}
.toolbar{display:flex;align-items:center;gap:10px;margin-bottom:14px}
.toolbar button{font-size:12px;padding:7px 11px}
.storage{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dim);margin-left:auto}
.storage input{width:90px;padding:7px 8px;font-size:12px}
.update-status{font-size:12px;color:var(--dim)}
.update-status.ok{color:#3fb950}
.update-status.bad{color:var(--danger)}
</style>
<body>
<div id="app"></div>
<script>
const app = document.getElementById('app');
const authed = ${ok ? 'true' : 'false'};
const fmt = t => new Date(t).toLocaleString('ru-RU');
const mb = b => (b/1048576).toFixed(0) + ' МБ';

function loginView(){
  app.innerHTML = \`<div class="login">
    <h1>Повторы</h1>
    <input id="pw" type="password" placeholder="Пароль" autofocus>
    <button id="go">Войти</button><div class="err" id="e"></div></div>\`;
  const go = async () => {
    const r = await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({password:document.getElementById('pw').value})});
    const d = await r.json();
    if(d.ok) listView(); else document.getElementById('e').textContent = d.error;
  };
  document.getElementById('go').onclick = go;
  document.getElementById('pw').onkeydown = e => { if(e.key==='Enter') go(); };
}

async function listView(){
  const r = await fetch('/api/list');
  if(r.status === 401) return loginView();
  const d = await r.json();
  app.innerHTML = \`<h1>Повторы <span>\${d.items.length} шт · \${d.usedGb} / \${d.maxGb} ГБ ·
    <a href="#" id="out" style="color:var(--dim)">выйти</a></span></h1>
    <div class="toolbar">
      <button id="update">🔄 Обновить с GitHub</button>
      <span id="update-status" class="update-status"></span>
      <label class="storage">Хранить до
        <input id="max-gb" type="number" min="1" max="10000" step="1" value="\${d.maxGb}">
        ГБ <button id="save-storage">Сохранить</button>
      </label>
    </div>
    \${d.items.length ? '<div class="grid" id="g"></div>' : '<div class="empty">Пока пусто</div>'}\`;
  document.getElementById('out').onclick = async e => { e.preventDefault(); await fetch('/api/logout'); loginView(); };

  document.getElementById('save-storage').onclick = async () => {
    const input = document.getElementById('max-gb');
    const btn = document.getElementById('save-storage');
    const maxGb = Number(input.value);
    if(!Number.isFinite(maxGb) || maxGb < 1 || maxGb > 10000){
      alert('Укажи лимит от 1 до 10000 ГБ'); return;
    }
    if(maxGb < d.usedGb && !confirm('Новый лимит меньше занятого места. Старые повторы будут удалены сразу. Продолжить?')) return;
    btn.disabled = true;
    try{
      const r = await fetch('/api/settings', { method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ maxGb }) });
      const result = await r.json();
      if(!r.ok) throw new Error(result.error || 'не удалось сохранить');
      alert(result.deleted ? 'Лимит сохранён. Удалено старых повторов: ' + result.deleted : 'Лимит сохранён');
      listView();
    }catch(e){ alert(e.message); btn.disabled = false; }
  };

  document.getElementById('update').onclick = async () => {
    const btn = document.getElementById('update');
    const status = document.getElementById('update-status');

    btn.disabled = true;
    btn.textContent = '⏳ Проверяю GitHub…';
    status.className = 'update-status';
    status.textContent = '';

    try {
      const r = await fetch('/api/update', { method: 'POST' });
      const d = await r.json();

      if (!r.ok) {
        throw new Error(d.detail || d.error || 'ошибка обновления');
      }

      status.className = 'update-status ok';
      status.textContent = 'Обновление запущено. Страница перезагрузится.';
      btn.textContent = '✅ Запущено';

      setTimeout(() => location.reload(), 7000);
    } catch (e) {
      status.className = 'update-status bad';
      status.textContent = e.message;
      btn.disabled = false;
      btn.textContent = '🔄 Повторить обновление';
    }
  };
  const g = document.getElementById('g'); if(!g) return;
  g.innerHTML = d.items.map(i => \`<div class="card">
      <video src="\${i.url}" controls preload="metadata"></video>
      <div class="meta"><span>\${fmt(i.t)}</span><span>\${i.secs ? i.secs+' сек · ' : ''}\${mb(i.size)}</span></div>
      <div class="note"><textarea data-id="\${i.id}" placeholder="Заметка: кто, за что, статьи…">\${(i.note||'').replace(/</g,'&lt;')}</textarea></div>
      <div class="acts">
        <a href="\${i.url}?dl=1">Скачать</a>
        <button class="copy" data-id="\${i.id}">Ссылка</button>
        <button class="del" data-id="\${i.id}">Удалить</button>
      </div></div>\`).join('');

  g.querySelectorAll('textarea').forEach(t => {
    let timer;
    t.oninput = () => { clearTimeout(timer); timer = setTimeout(() =>
      fetch('/api/note/'+t.dataset.id,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({note:t.value})}), 700); };
  });
  g.querySelectorAll('.del').forEach(b => b.onclick = async () => {
    if(!confirm('Удалить повтор?')) return;
    await fetch('/api/del/'+b.dataset.id,{method:'DELETE'}); listView();
  });
  g.querySelectorAll('.copy').forEach(b => b.onclick = () => {
    navigator.clipboard.writeText(location.origin + '/v/' + b.dataset.id);
    b.textContent = 'Скопировано'; setTimeout(() => b.textContent = 'Ссылка', 1200);
  });
}

authed ? listView() : loginView();
</script>
</body></html>`;
