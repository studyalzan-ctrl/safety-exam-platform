/* ============================================================
   worker.js — Cloudflare Worker用于同步用户进度
   ------------------------------------------------------------
   该 Worker 模拟 GitHub Contents API 的少量接口，让现有
   cloud.js 只需把 BASE URL 改到本 Worker 即可工作。

   KV 绑定名: SYNC

   端点:
   GET  /health
   POST /auth/register           {id, auth}
   POST /auth/update            {id, oldAuth?, newAuth, adminAuth?}
   GET  /contents/<path>?ref=...
   PUT  /contents/<path>        {content(base64), sha?, branch?}
   DELETE /contents/<path>      {sha?}

   写操作必须在请求头 X-Sync-Auth 中携带由用户 PIN 派生的 auth。
   服务器只保存 auth 的 SHA-256，不保存原文。
   ============================================================ */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Sync-Auth',
  'Access-Control-Max-Age': '86400'
};

addEventListener('fetch', event => {
  event.respondWith(handle(event.request).catch(err => json({ error: String(err && err.message || err) }, 500)));
});

async function handle(req) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/+/, '');

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (path === 'health') return json({ ok: true, service: 'safety-exam-sync' });

  if (path === 'auth/register' && req.method === 'POST') return register(req);
  if (path === 'auth/update' && req.method === 'POST') return updateAuth(req);

  if (path.startsWith('contents/')) return contents(req, path.slice('contents/'.length));
  return json({ error: 'not found' }, 404);
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS)
  });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomSha() {
  const a = new Uint8Array(20);
  crypto.getRandomValues(a);
  return Array.from(a).map(b => b.toString(16).padStart(2, '0')).join('');
}

function b64encode(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function b64decode(str) {
  const bin = atob(String(str || '').replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function getUser(id) {
  return (await SYNC.get('auth:' + id, 'json')) || null;
}

async function getFile(path) {
  return (await SYNC.get('file:' + path, 'json')) || null;
}

async function putFile(path, text, sha) {
  const rec = { text: String(text), sha: randomSha(), updatedAt: new Date().toISOString() };
  await SYNC.put('file:' + path, JSON.stringify(rec));
  return rec;
}

/* anyKnownAuth: 写 index.json 时，任何已注册用户的 auth 都可接受 */
async function authOk(headerAuth, id) {
  if (!headerAuth) return false;
  const h = await sha256(headerAuth);
  if (id) {
    const u = await getUser(id);
    return !!(u && u.authHash === h);
  }
  const list = (await SYNC.list({ prefix: 'auth:' })).keys || [];
  for (const k of list) {
    const u = await SYNC.get(k.name, 'json');
    if (u && u.authHash === h) return true;
  }
  return false;
}

async function register(req) {
  const body = await req.json().catch(() => ({}));
  const id = String(body.id || '');
  const auth = String(body.auth || '');
  if (!id || !/^[A-Za-z0-9_-]{4,64}$/.test(id) || !auth) return json({ error: 'invalid registration' }, 400);
  if (await getUser(id)) return json({ error: 'duplicate id' }, 409);
  await SYNC.put('auth:' + id, JSON.stringify({ authHash: await sha256(auth), createdAt: new Date().toISOString() }));
  return json({ ok: true }, 201);
}

async function updateAuth(req) {
  const body = await req.json().catch(() => ({}));
  const id = String(body.id || '');
  const newAuth = String(body.newAuth || '');
  if (!id || !newAuth) return json({ error: 'invalid request' }, 400);
  const user = await getUser(id);
  if (!user) return json({ error: 'user not found' }, 404);

  let allowed = false;
  if (body.oldAuth && user.authHash === await sha256(body.oldAuth)) allowed = true;
  if (!allowed && body.adminAuth) {
    const h = await sha256(body.adminAuth);
    const index = await getFile('index.json');
    let users = [];
    try { users = (JSON.parse(index ? index.text : '{}').users) || []; } catch (e) {}
    for (const u of users) {
      if (u.role !== 'admin') continue;
      const au = await getUser(u.id);
      if (au && au.authHash === h) { allowed = true; break; }
    }
  }
  if (!allowed) return json({ error: 'unauthorized' }, 403);

  await SYNC.put('auth:' + id, JSON.stringify(Object.assign({}, user, {
    authHash: await sha256(newAuth), updatedAt: new Date().toISOString()
  })));
  return json({ ok: true });
}

async function contents(req, path) {
  if (!path || path.includes('..')) return json({ error: 'invalid path' }, 400);
  const id = path.startsWith('users/') ? path.replace(/^users\//, '').replace(/\.json$/, '') : null;

  if (req.method === 'GET') {
    const rec = await getFile(path);
    if (!rec) return json({ message: 'Not Found', status: 404 }, 404);
    return json({ type: 'file', encoding: 'base64', content: b64encode(rec.text), sha: rec.sha, size: rec.text.length });
  }

  if (req.method === 'PUT' || req.method === 'DELETE') {
    const supplied = req.headers.get('X-Sync-Auth') || '';
    if (!(await authOk(supplied, id))) return json({ error: 'unauthorized' }, 403);

    const current = await getFile(path);
    let body = {};
    if (req.method === 'PUT') body = await req.json().catch(() => ({}));
    else if (current) body = await req.json().catch(() => ({}));

    if (body.sha && current && body.sha !== current.sha) return json({ error: 'conflict' }, 409);

    if (req.method === 'DELETE') {
      await SYNC.delete('file:' + path);
      return json({ ok: true });
    }
    const text = b64decode(body.content || '');
    const rec = await putFile(path, text, current ? current.sha : null);
    return json({ content: { sha: rec.sha } });
  }

  return json({ error: 'method not allowed' }, 405);
}
