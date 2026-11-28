/* ============================================================
   cloud.js — المزامنة السحابية عبر Cloudflare Worker + تشفير البيانات
   ------------------------------------------------------------
   1) CloudCrypto : مشتقات المفتاح والتشفير (PBKDF2 + AES-GCM)
   2) Gh          : عميل بوابة المزامنة (قراءة/كتابة الملفات)
   3) Cloud       : منطق المزامنة، الحسابات، الدخول، الإدارة
   ============================================================ */
'use strict';

/* ============================================================
   1) أدوات التشفير
   ============================================================ */
const CloudCrypto = (function () {
  const ITER = 150000;                 /* عدد دورات اشتقاق المفتاح */
  const te = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const td = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

  function ok() {
    return !!(window.crypto && window.crypto.subtle && te && td && window.btoa && window.atob);
  }

  function b64(buf) {
    const a = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unb64(str) {
    const bin = atob(String(str == null ? '' : str));
    const a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }
  function rnd(n) {
    const a = new Uint8Array(n);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(a);
    else for (let i = 0; i < n; i++) a[i] = Math.floor(Math.random() * 256);
    return a;
  }
  function b64OfText(s) { return b64(te.encode(String(s))); }
  function textOfB64(s) { return td.decode(unb64(s)); }

  /* اشتقاق 64 بايت من الرمز: أول 32 = مفتاح التشفير، آخر 32 = بصمة التحقق */
  async function derive(pin, saltB64) {
    const km = await crypto.subtle.importKey('raw', te.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: unb64(saltB64), iterations: ITER, hash: 'SHA-256' }, km, 512);
    const bytes = new Uint8Array(bits);
    return { key: b64(bytes.subarray(0, 32)), mac: b64(bytes.subarray(32, 64)) };
  }

  async function aes(keyB64) {
    return crypto.subtle.importKey('raw', unb64(keyB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  async function encrypt(keyB64, obj) {
    const iv = rnd(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, await aes(keyB64), te.encode(JSON.stringify(obj)));
    return { v: 1, iv: b64(iv), data: b64(ct) };
  }

  async function decrypt(keyB64, payload) {
    if (!payload || !payload.iv || !payload.data) throw new Error('لا توجد بيانات مشفّرة');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(payload.iv) }, await aes(keyB64), unb64(payload.data));
    return JSON.parse(td.decode(pt));
  }

  function newSalt() { return b64(rnd(16)); }

  /* بصمة الدخول للخادم: تُشتق من الرمز منفصلة عن مفتاح التشفير */
  async function auth(pin, saltB64) {
    return (await derive(String(pin) + '|auth', saltB64)).key;
  }

  /* تجزئة قديمة (للإصدارات السابقة) — تُستخدم مرة واحدة للترقية فقط */
  function legacyHash(pin, salt) {
    const text = 'apb|' + salt + '|' + pin;
    let h1 = 0x811c9dc5, h2 = 0x1000193;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = ((h1 ^ c) * 16777619) >>> 0;
      h2 = (((h2 * 31) >>> 0) + c) >>> 0;
    }
    return h1.toString(36) + '-' + h2.toString(36);
  }

  return { ok, derive, auth, encrypt, decrypt, newSalt, b64, unb64, b64OfText, textOfB64, legacyHash, rnd, ITER };
})();

/* ============================================================
   2) عميل بوابة المزامنة (واجهة Contents API)
   ============================================================ */
const Gh = (function () {
  function cfg() { return window.APP_SYNC || {}; }
  function confOk() {
    const c = cfg();
    return !!(c.enabled && c.api);
  }
  function headers(extra) {
    return Object.assign({
      'Accept': 'application/json',
      'X-Sync-Auth': window.__syncAuth || ''
    }, extra || {});
  }
  function timed(url, opts, ms) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const o = Object.assign({}, opts || {});
    if (ctrl) o.signal = ctrl.signal;
    let id = null;
    if (ctrl) id = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 20000);
    return fetch(url, o).then(function (r) { if (id) clearTimeout(id); return r; },
      function (e) { if (id) clearTimeout(id); throw e; });
  }
  async function bodyText(r) {
    try { return (await r.text()).slice(0, 300); } catch (e) { return ''; }
  }
  function apiUrl(path) {
    return String(cfg().api || '').replace(/\/$/, '') + '/' + String(path).replace(/^\//, '');
  }
  function contentsUrl(path) {
    return apiUrl('contents/' + path);
  }
  async function post(path, body) {
    const r = await timed(apiUrl(path), {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body || {})
    });
    if (!r.ok) throw new Error('sync ' + r.status + ' ' + (await bodyText(r)));
    return r.json().catch(function () { return { ok: true }; });
  }
  async function registerAuth(id, auth) {
    return post('auth/register', { id: id, auth: auth });
  }
  async function updateAuth(id, oldAuth, newAuth, adminAuth) {
    return post('auth/update', { id: id, oldAuth: oldAuth || '', newAuth: newAuth, adminAuth: adminAuth || '' });
  }

  /* قراءة ملف — يعيد { text, sha } أو null إن لم يوجد
     نلجزم على المتصفح بتجاهل ذاكرة التخزين المؤقت هنا، وإلا تُقرأ
     البيانات القديمة بعد أي عملية كتابة (وبخاصة بعد تغيير رمز الدخول). */
  async function getFile(path) {
    const r = await timed(contentsUrl(path) + '?ref=' + encodeURIComponent(cfg().branch),
      { headers: headers(), cache: 'no-store' });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('sync ' + r.status + (r.status === 403 ? ' — رمز الدخول غير صالح' : '') + ' ' + (await bodyText(r)));
    const j = await r.json();
    if (!j || j.type !== 'file' || !j.content) return null;
    return { text: CloudCrypto.textOfB64(String(j.content).replace(/\s+/g, '')), sha: j.sha };
  }

  /* كتابة ملف (مع إعادة المحاولة عند تعارض النسخ) */
  async function putFile(path, text, sha, message) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const body = {
        message: message || 'sync',
        content: CloudCrypto.b64OfText(text),
        branch: cfg().branch
      };
      if (sha) body.sha = sha;
      const r = await timed(contentsUrl(path), {
        method: 'PUT',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body)
      });
      if (r.ok) {
        const j = await r.json();
        return { sha: (j && j.content && j.content.sha) || null };
      }
      if (r.status === 409 || r.status === 422 || r.status === 404) {
        /* نسخة قديمة/sha قديم → نقرأ الحالة الحالية ونعيد المحاولة */
        const cur = await getFile(path).catch(function () { return null; });
        sha = cur ? cur.sha : null;
        continue;
      }
      throw new Error('sync ' + r.status + ' ' + (await bodyText(r)));
    }
    throw new Error('تعذّر الحفظ على السحابة بعد عدة محاولات');
  }

  async function deleteFile(path, sha, message) {
    const body = { message: message || 'sync delete', branch: cfg().branch };
    if (sha) body.sha = sha;
    const r = await timed(contentsUrl(path), {
      method: 'DELETE',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    });
    if (r.ok || r.status === 404) return true;
    return false;
  }

  return { confOk, getFile, putFile, deleteFile, registerAuth, updateAuth };
})();

/* ============================================================
   3) وحدة المزامنة
   ============================================================ */
const Cloud = (function () {
  const G_INDEX = 'cloudIndex';        /* نسخة محلية من فهرس الحسابات */
  const G_KEYS = 'cloudKeys';          /* مفاتيح التشفير لكل مستخدم (على هذا الجهاز) */
  const G_AUTH = 'cloudAuth';          /* بصمات الدخول لكل مستخدم (على هذا الجهاز) */
  const USER_FILE = function (id) { return (window.APP_SYNC.usersDir || 'users/') + id + '.json'; };

  let status = { state: 'off', lastAt: 0, error: '', note: '' };
  let pushTimer = null;
  let pushing = false;
  const lastSha = {};                  /* آخر sha معروف لملف كل مستخدم */
  let applying = false;                /* أثناء تطبيق بيانات قادمة من السحابة */
  let listeners = [];

  /* ---------- حالة المزامنة ---------- */
  function onStatus(cb) { listeners.push(cb); }
  function emit() { listeners.forEach(function (f) { try { f(status); } catch (e) {} }); }
  function setStatus(patch) { status = Object.assign({}, status, patch); emit(); }
  function getStatus() { return Object.assign({}, status); }

  function available() {
    if (!(window.APP_SYNC && window.APP_SYNC.enabled)) return false;
    if (!Gh.confOk()) return false;
    if (!CloudCrypto.ok()) return false;
    if (location.protocol === 'file:') return false;
    return true;
  }
  function reason() {
    if (!(window.APP_SYNC && window.APP_SYNC.enabled)) return 'المزامنة معطّلة في إعدادات المنصة';
    if (!(window.APP_SYNC && window.APP_SYNC.api)) return 'لم يُضبط رابط خادم المزامنة بعد';
    if (!CloudCrypto.ok()) return 'هذا المتصفح لا يدعم التشفير (افتح المنصة من الرابط الرسمي)';
    if (location.protocol === 'file:') return 'المزامنة لا تعمل عند فتح الملف مباشرة (file://)';
    return '';
  }

  /* ---------- فهرس الحسابات ---------- */
  function cachedIndex() {
    const v = Store.getGlobal(G_INDEX, null);
    if (!v || !Array.isArray(v.users)) return { users: [], sha: null, fetchedAt: 0 };
    return v;
  }
  function saveIndexCache(users, sha) {
    Store.setGlobal(G_INDEX, { users: users, sha: sha || null, fetchedAt: Date.now() });
  }

  async function fetchIndex() {
    const file = await Gh.getFile(window.APP_SYNC.indexFile || 'index.json');
    if (!file) return { users: [], sha: null };
    let data = null;
    try { data = JSON.parse(file.text); } catch (e) { data = null; }
    const users = (data && Array.isArray(data.users)) ? data.users : [];
    return { users: users, sha: file.sha };
  }

  async function pushIndex(users, sha) {
    const payload = { v: 1, updatedAt: new Date().toISOString(), users: users };
    const res = await Gh.putFile(window.APP_SYNC.indexFile || 'index.json',
      JSON.stringify(payload, null, 2), sha, 'تحديث فهرس الحسابات');
    saveIndexCache(users, res.sha);
    return res.sha;
  }

  /* دمج فهرس السحابة مع المحلي: لا نُسقط أي حساب */
  function mergeProfiles(cloudUsers, localUsers) {
    const map = new Map();
    (localUsers || []).forEach(function (u) { if (u && u.id) map.set(u.id, u); });
    (cloudUsers || []).forEach(function (u) {
      if (!u || !u.id) return;
      const local = map.get(u.id);
      if (!local) { map.set(u.id, u); return; }
      const ct = u.updatedAt || 0, lt = local.updatedAt || 0;
      map.set(u.id, ct > lt ? Object.assign({}, local, u) : Object.assign({}, u, local));
    });
    return Array.from(map.values());
  }

  /* تحديث النسخة المحلية من الفهرس */
  function applyIndexLocally(users) {
    Users.replaceAll(users);
  }

  /* ---------- مفاتيح التشفير على هذا الجهاز ---------- */
  function keys() { return Store.getGlobal(G_KEYS, {}) || {}; }
  function keyOf(id) { return keys()[id] || null; }
  function setKey(id, keyB64) {
    const k = keys();
    if (keyB64) k[id] = keyB64; else delete k[id];
    Store.setGlobal(G_KEYS, k);
  }

  /* ---------- بصمات الدخول المحلية ---------- */
  function auths() { return Store.getGlobal(G_AUTH, {}) || {}; }
  function authOf(id) { return auths()[id] || null; }
  function setAuth(id, value) {
    const a = auths();
    if (value) a[id] = value; else delete a[id];
    Store.setGlobal(G_AUTH, a);
    if (value && Session.current() && Session.current().id === id) window.__syncAuth = value;
  }

  /* ---------- بناء/تطبيق حمولة البيانات ---------- */
  function buildPayload() {
    const me = Session.current();
    return {
      v: 1,
      app: 'apb-exam',
      updatedAt: new Date().toISOString(),
      stamps: SyncMeta.all(),
      settings: Settings.all(),
      wrongBank: Bank.all(),
      history: History.all(),
      summary: {
        attempts: History.all().length,
        best: History.best() ? History.best().scorePercent : 0,
        bank: Bank.size(),
        name: me ? me.name : ''
      }
    };
  }

  function mergeBank(a, b) {
    const map = new Map();
    (a || []).concat(b || []).forEach(function (it) {
      if (!it || !it.uid) return;
      const cur = map.get(it.uid);
      if (!cur) { map.set(it.uid, it); return; }
      const merged = (it.lastAt || 0) > (cur.lastAt || 0) ? Object.assign({}, cur, it) : Object.assign({}, it, cur);
      merged.wrongCount = Math.max(cur.wrongCount || 1, it.wrongCount || 1);
      merged.addedAt = Math.min(cur.addedAt || 0, it.addedAt || 0) || cur.addedAt || it.addedAt;
      map.set(it.uid, merged);
    });
    return Array.from(map.values()).sort(function (x, y) { return (y.lastAt || 0) - (x.lastAt || 0); });
  }

  function mergeHistory(a, b) {
    const map = new Map();
    (a || []).concat(b || []).forEach(function (h) {
      if (!h || !h.id) return;
      const cur = map.get(h.id);
      if (!cur || (h.ts || 0) > (cur.ts || 0)) map.set(h.id, h);
    });
    return Array.from(map.values()).sort(function (x, y) { return (y.ts || 0) - (x.ts || 0); });
  }

  /* يُطبّق بيانات السحابة على المخزن المحلي ويدمج بدل الاستبدال */
  function applyPayload(remote) {
    if (!remote || typeof remote !== 'object') return;
    applying = true;
    try {
      const localStamps = SyncMeta.all();
      const remoteStamps = remote.stamps || {};

      /* البنك: دمج كامل */
      if (Array.isArray(remote.wrongBank)) {
        const merged = mergeBank(Bank.all(), remote.wrongBank);
        Store.set('wrongBank', merged);
      }
      /* السجل: دمج كامل */
      if (Array.isArray(remote.history)) {
        const merged = mergeHistory(History.all(), remote.history).slice(0, 60);
        Store.set('history', merged);
      }
      /* الإعدادات: الأحدث يفوز */
      if (remote.settings && typeof remote.settings === 'object') {
        if ((remoteStamps.settingsAt || 0) > (localStamps.settingsAt || 0)) {
          Store.set('settings', Object.assign({}, Settings.DEFAULTS, remote.settings));
        }
      }
      SyncMeta.bump(remoteStamps);
    } finally {
      applying = false;
    }
    reloadModules();
  }

  /* إعادة تحميل الوحدات من المخزن */
  function reloadModules() {
    if (typeof Settings !== 'undefined' && Settings.reload) Settings.reload();
    if (typeof Bank !== 'undefined' && Bank.reload) Bank.reload();
    if (typeof History !== 'undefined' && History.reload) History.reload();
  }

  /* ---------- السحب / الدفع ---------- */
  async function pull(silent) {
    const me = Session.current();
    if (!available() || !me) return { error: 'المزامنة غير متاحة' };
    const key = keyOf(me.id);
    if (!key) return { error: 'لا يوجد مفتاح تشفير لهذا الحساب على هذا الجهاز — أدخل رمز الدخول مرة أخرى' };
    setStatus({ state: 'syncing', error: '' });
    try {
      const file = await Gh.getFile(USER_FILE(me.id));
      if (!file) { lastSha[me.id] = null; setStatus({ state: 'synced', lastAt: Date.now(), error: '', note: '' }); return { ok: true, empty: true }; }
      lastSha[me.id] = file.sha;
      let wrapped = null;
      try { wrapped = JSON.parse(file.text); } catch (e) { wrapped = null; }
      if (!wrapped) throw new Error('ملف البيانات غير صالح');
      const remote = await CloudCrypto.decrypt(key, wrapped);
      applyPayload(remote);
      setStatus({ state: 'synced', lastAt: Date.now(), error: '', note: '' });
      return { ok: true, merged: true };
    } catch (e) {
      if (!silent) setStatus({ state: 'error', error: e.message || 'تعذّرت المزامنة' });
      return { error: e.message || 'تعذّرت المزامنة' };
    }
  }

  async function push(silent) {
    const me = Session.current();
    if (!available() || !me) return { error: 'المزامنة غير متاحة' };
    const key = keyOf(me.id);
    if (!key) return { error: 'لا يوجد مفتاح تشفير لهذا الحساب' };
    if (pushing) return { error: 'المزامنة جارية' };
    pushing = true;
    setStatus({ state: 'syncing', error: '' });
    try {
      const payload = buildPayload();
      const wrapped = await CloudCrypto.encrypt(key, payload);
      let sha = lastSha[me.id];
      if (!sha) {
        const cur = await Gh.getFile(USER_FILE(me.id)).catch(function () { return null; });
        sha = cur ? cur.sha : null;
      }
      const res = await Gh.putFile(USER_FILE(me.id), JSON.stringify(wrapped), sha, 'مزامنة تقدم المستخدم');
      lastSha[me.id] = res.sha || null;
      /* تحديث ملخص المستخدم في الفهرس (ليراه المدير) */
      await updateSummary(me.id, payload.summary).catch(function () {});
      setStatus({ state: 'synced', lastAt: Date.now(), error: '' });
      return { ok: true };
    } catch (e) {
      setStatus({ state: 'error', error: e.message || 'تعذّر رفع البيانات' });
      return { error: e.message || 'تعذّر رفع البيانات' };
    } finally {
      pushing = false;
    }
  }

  function schedule(delay) {
    if (!available() || applying) return;
    const me = Session.current();
    if (!me || !keyOf(me.id)) return;
    if (pushTimer) clearTimeout(pushTimer);
    setStatus({ state: 'pending', error: '' });
    pushTimer = setTimeout(function () { pushTimer = null; push(true); }, delay || 12000);
  }

  /* ---------- قراءة فهرس محدّث (سحابة + محلي) ---------- */
  async function refreshIndex() {
    const local = Users.all();
    if (!available()) { applyIndexLocally(local); return { users: local, online: false }; }
    try {
      const cloud = await fetchIndex();
      const merged = mergeProfiles(cloud.users, local);
      saveIndexCache(merged, cloud.sha);
      applyIndexLocally(merged);
      return { users: merged, online: true };
    } catch (e) {
      const cached = cachedIndex();
      const merged = mergeProfiles(cached.users, local);
      applyIndexLocally(merged);
      setStatus({ state: 'error', error: e.message || 'تعذّر الاتصال' });
      return { users: merged, online: false, error: e.message };
    }
  }

  async function updateSummary(id, summary) {
    if (!available()) return;
    const cached = cachedIndex();
    const users = cached.users.length ? cached.users.slice() : Users.all();
    const i = users.findIndex(function (u) { return u.id === id; });
    if (i < 0) return;
    const before = JSON.stringify(users[i].summary || {});
    users[i] = Object.assign({}, users[i], { summary: summary, updatedAt: Date.now() });
    if (JSON.stringify(summary) === before) return;
    const sha = await pushIndex(users, cached.sha);
    applyIndexLocally(users);
    return sha;
  }

  /* ---------- الحسابات ---------- */
  function profilesByName(name) {
    const key = Users.nameKey(name);
    return Users.all().filter(function (u) { return Users.nameKey(u.name) === key; });
  }
  function nameTaken(name, exceptId) {
    return profilesByName(name).some(function (u) { return u.id !== exceptId; });
  }

  async function publishProfiles() {
    if (!available()) return { ok: false, error: reason() };
    const cached = cachedIndex();
    const users = mergeProfiles(cached.users, Users.all());
    const sha = await pushIndex(users, cached.sha);
    applyIndexLocally(users);
    return { ok: true, sha: sha };
  }

  function makeId() {
    return 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /* إنشاء حساب (المدير ينشئ لغيره — يحمل بلاغ استعادة الرمز) */
  async function createAccount(opts) {
    const name = Users.normalizeName(opts.name);
    const pin = String(opts.pin == null ? '' : opts.pin);
    const role = opts.role === 'admin' ? 'admin' : 'user';
    const firstAccount = Users.count() === 0;
    if (!name) return { error: 'يرجى إدخال الاسم' };
    if (name.length < 3) return { error: 'الاسم قصير جداً' };
    if (pin.length < 4) return { error: 'رمز الدخول يجب أن يكون 4 خانات على الأقل' };
    if (nameTaken(name)) return { error: 'يوجد حساب بهذا الاسم بالفعل — الأسماء غير مكررة' };

    /* تحديث الفهرس من السحابة قبل الإنشاء لمنع التكرار بين الأجهزة */
    if (available() && !opts.skipRefresh) {
      try {
        const cloud = await fetchIndex();
        const merged = mergeProfiles(cloud.users, Users.all());
        saveIndexCache(merged, cloud.sha);
        applyIndexLocally(merged);
        if (nameTaken(name)) return { error: 'يوجد حساب بهذا الاسم بالفعل على المنصة — اختر اسماً آخر' };
      } catch (e) {
        /* بلا اتصال: نتابع محلياً وسيُدمج لاحقاً */
      }
    }

    const salt = CloudCrypto.newSalt();
    const d = await CloudCrypto.derive(pin, salt);
    /* مفتاح بيانات عشوائي ثابت للحساب — يُخزَّن مشفّراً بمفتاح الرمز */
    const dataKey = CloudCrypto.b64(CloudCrypto.rnd(32));
    const wrapped = await CloudCrypto.encrypt(d.key, { key: dataKey });
    const now = Date.now();
    const profile = {
      id: makeId(), name: name, salt: salt, mac: d.mac, alg: 'pbkdf2',
      key: wrapped, role: role, createdAt: now, updatedAt: now, lastSeen: now,
      recovery: null, summary: { attempts: 0, best: 0, bank: 0, name: name }
    };

    /* بلاغ استعادة الرمز للمدير (يُبنى بمفتاح المدير المحفوظ على هذا الجهاز) */
    if (opts.adminId) {
      const adminKey = keyOf(opts.adminId);
      if (adminKey) {
        try { profile.recovery = await CloudCrypto.encrypt(adminKey, { key: dataKey }); } catch (e) {}
      }
    }

    Users.replaceAll(Users.all().concat([profile]));
    setKey(profile.id, dataKey);
    const newAuth = await CloudCrypto.auth(pin, salt);
    setAuth(profile.id, newAuth);
    if (available()) await Gh.registerAuth(profile.id, newAuth).catch(function () {});
    if (firstAccount) Store.migrateLegacy(profile.id);
    await publishProfiles().catch(function () {});
    return { user: profile, error: '' };
  }

  /* تعديل حساب موجود */
  async function updateAccount(id, patch) {
    const u = Users.find(id);
    if (!u) return { error: 'الحساب غير موجود' };
    const next = Object.assign({}, u, patch, { updatedAt: Date.now() });
    Users.replaceAll(Users.all().map(function (x) { return x.id === id ? next : x; }));
    await publishProfiles().catch(function () {});
    return { user: next };
  }

  async function renameAccount(id, name) {
    const clean = Users.normalizeName(name);
    if (!clean) return { error: 'يرجى إدخال الاسم' };
    if (nameTaken(clean, id)) return { error: 'يوجد حساب آخر بهذا الاسم' };
    return updateAccount(id, { name: clean });
  }

  async function deleteAccount(id) {
    const u = Users.find(id);
    if (!u) return { error: 'الحساب غير موجود' };
    Users.replaceAll(Users.all().filter(function (x) { return x.id !== id; }));
    Store.dropUserData(id);
    setKey(id, null);
    delete lastSha[id];
    try {
      if (available()) {
        const f = await Gh.getFile(USER_FILE(id));
        if (f) await Gh.deleteFile(USER_FILE(id), f.sha, 'حذف بيانات حساب');
      }
    } catch (e) { /* نتجاهل */ }
    await publishProfiles().catch(function () {});
    return { ok: true };
  }

  /* تغيير رمز الدخول (صاحب الحساب) — يُعاد تغليف مفتاح البيانات فقط */
  async function changePin(id, oldPin, newPin) {
    const u = Users.find(id);
    if (!u) return { error: 'الحساب غير موجود' };
    if (String(newPin).length < 4) return { error: 'رمز الدخول يجب أن يكون 4 خانات على الأقل' };
    if (String(newPin) === String(oldPin)) return { error: 'الرمز الجديد مطابق للقديم' };

    let dataKey = keyOf(id);
    if (u.alg === 'pbkdf2') {
      const old = await CloudCrypto.derive(oldPin, u.salt);
      if (old.mac !== u.mac) return { error: 'رمز الدخول الحالي غير صحيح' };
      if (u.key) {
        try { dataKey = (await CloudCrypto.decrypt(old.key, u.key)).key; } catch (e) { /* نستخدم المفتاح المحفوظ */ }
      }
    } else {
      if (CloudCrypto.legacyHash(oldPin, u.salt) !== u.pin) return { error: 'رمز الدخول الحالي غير صحيح' };
      if (!dataKey) dataKey = CloudCrypto.b64(CloudCrypto.rnd(32));
    }
    if (!dataKey) return { error: 'تعذّر فتح مفتاح الحساب — أدخل رمز الدخول الحالي بشكل صحيح' };

    const salt = CloudCrypto.newSalt();
    const nd = await CloudCrypto.derive(newPin, salt);
    const wrapped = await CloudCrypto.encrypt(nd.key, { key: dataKey });
    const newAuth = await CloudCrypto.auth(newPin, salt);
    if (available()) await Gh.updateAuth(id, authOf(id), newAuth).catch(function () {});
    setKey(id, dataKey);
    setAuth(id, newAuth);
    return updateAccount(id, { salt: salt, mac: nd.mac, alg: 'pbkdf2', pin: '', key: wrapped });
  }

  /* إعادة تعيين رمز الدخول من قِبل المدير (عبر بلاغ الاستعادة) */
  async function adminResetPin(adminId, targetId, newPin) {
    const admin = Users.find(adminId);
    const target = Users.find(targetId);
    if (!admin || !target) return { error: 'الحساب غير موجود' };
    if (String(newPin).length < 4) return { error: 'رمز الدخول يجب أن يكون 4 خانات على الأقل' };
    if (!Users.isAdmin(adminId)) return { error: 'هذه العملية للمدير فقط' };
    const adminKey = keyOf(adminId);
    if (!adminKey) return { error: 'مفتاح المدير غير متوفر على هذا الجهاز — سجّل الدخول من جهاز المدير' };
    if (!target.recovery) return { error: 'هذا الحساب لا يملك بلاغ استعادة (أُنشئ بنفسه) — يمكن لصاحبه تغيير رمزه من إعداداته' };

    let dataKey = null;
    try {
      const r = await CloudCrypto.decrypt(adminKey, target.recovery);
      dataKey = r && r.key;
    } catch (e) { return { error: 'تعذّر فك بلاغ الاستعادة (تغيّر مفتاح المدير)' }; }
    if (!dataKey) return { error: 'تعذّر استعادة مفتاح الحساب' };

    const salt = CloudCrypto.newSalt();
    const nd = await CloudCrypto.derive(newPin, salt);
    const wrapped = await CloudCrypto.encrypt(nd.key, { key: dataKey });
    const newAuth = await CloudCrypto.auth(newPin, salt);
    if (available()) await Gh.updateAuth(targetId, null, newAuth, authOf(adminId)).catch(function () {});
    setKey(targetId, dataKey);
    setAuth(targetId, newAuth);
    return updateAccount(targetId, { salt: salt, mac: nd.mac, alg: 'pbkdf2', pin: '', key: wrapped });
  }

  async function setRole(id, role) {
    return updateAccount(id, { role: role === 'admin' ? 'admin' : 'user' });
  }

  /* ---------- الدخول ---------- */
  async function findProfile(name) {
    const key = Users.nameKey(name);
    /* أولاً: الفهرس السحابي المحدّث */
    if (available()) {
      try {
        const cloud = await fetchIndex();
        const merged = mergeProfiles(cloud.users, Users.all());
        saveIndexCache(merged, cloud.sha);
        applyIndexLocally(merged);
        const hit = merged.find(function (u) { return Users.nameKey(u.name) === key; });
        if (hit) return { profile: hit, online: true };
      } catch (e) { /* نعود للمحلي */ }
    }
    const local = Users.all().find(function (u) { return Users.nameKey(u.name) === key; });
    return { profile: local || null, online: false };
  }

  /* الدخول: التحقق من الرمز + سحب البيانات وتطبيقها */
  async function login(name, pin) {
    const clean = Users.normalizeName(name);
    if (!clean) return { error: 'يرجى إدخال اسم المستخدم' };
    if (!pin) return { error: 'يرجى إدخال رمز الدخول' };

    setStatus({ state: 'syncing', error: '' });
    const found = await findProfile(clean);
    const prof = found.profile;
    if (!prof) {
      setStatus({ state: found.online ? 'synced' : 'error', error: found.online ? '' : 'لا يوجد اتصال بالإنترنت' });
      return { error: found.online
        ? 'لا يوجد حساب بهذا الاسم — تأكد من الاسم أو أنشئ حساباً جديداً'
        : 'لا يمكن الاتصال بالإنترنت للدخول من هذا المتصفح' };
    }

    let key = null;
    if (prof.alg === 'pbkdf2') {
      const d = await CloudCrypto.derive(pin, prof.salt);
      if (d.mac !== prof.mac) { setStatus({ state: 'idle', error: '' }); return { error: 'رمز الدخول غير صحيح' }; }
      if (prof.key) {
        try { key = (await CloudCrypto.decrypt(d.key, prof.key)).key; }
        catch (e) { return { error: 'تعذّر فتح مفتاح الحساب — قد يكون رمز الدخول قد تغيّر من جهاز آخر' }; }
      } else {
        /* حساب بلا مفتاح مخزّن: نستخدم مفتاح الرمز مباشرة */
        key = d.key;
      }
    } else {
      /* حساب قديم: نتحقق بالتجزئة القديمة ثم نحوّله للنظام الجديد بنفس الرمز */
      if (CloudCrypto.legacyHash(pin, prof.salt) !== prof.pin) {
        setStatus({ state: 'idle', error: '' });
        return { error: 'رمز الدخول غير صحيح' };
      }
      key = CloudCrypto.b64(CloudCrypto.rnd(32));
      const salt = CloudCrypto.newSalt();
      const d = await CloudCrypto.derive(pin, salt);
      prof.salt = salt;
      prof.mac = d.mac;
      prof.alg = 'pbkdf2';
      prof.pin = '';
      prof.key = await CloudCrypto.encrypt(d.key, { key: key });
      if (!prof.recovery) {
        const adminId = (Users.admins()[0] || {}).id;
        const adminKey = adminId && adminId !== prof.id ? keyOf(adminId) : null;
        if (adminKey) { try { prof.recovery = await CloudCrypto.encrypt(adminKey, { key: key }); } catch (e) {} }
      }
      prof.updatedAt = Date.now();
      Users.replaceAll(Users.all().map(function (u) { return u.id === prof.id ? prof : u; }));
      publishProfiles().catch(function () {});
    }

    /* حفظ الحساب محلياً وتفعيل الجلسة */
    if (!Users.find(prof.id)) Users.replaceAll(Users.all().concat([prof]));
    setKey(prof.id, key);
    const auth = await CloudCrypto.auth(pin, prof.salt);
    setAuth(prof.id, auth);
    if (available() && prof.alg === 'pbkdf2') Gh.registerAuth(prof.id, auth).catch(function () {});
    Store.setUser(prof.id);
    window.__syncAuth = auth;

    /* سحب بيانات المستخدم من السحابة */
    let pulled = { ok: false };
    if (available()) {
      try {
        const f = await Gh.getFile(USER_FILE(prof.id));
        if (f) {
          lastSha[prof.id] = f.sha;
          const wrapped = JSON.parse(f.text);
          const remote = await CloudCrypto.decrypt(key, wrapped);
          applying = true;
          try {
            if (remote.settings) Store.set('settings', Object.assign({}, Settings.DEFAULTS, remote.settings));
            if (Array.isArray(remote.wrongBank)) Store.set('wrongBank', remote.wrongBank);
            if (Array.isArray(remote.history)) Store.set('history', remote.history.slice(0, 60));
            SyncMeta.bump(remote.stamps || {});
          } finally {
            applying = false;
          }
          pulled = { ok: true };
        }
      } catch (e) {
        pulled = { error: e.message };
      }
    }

    prof.lastSeen = Date.now();
    prof.updatedAt = prof.updatedAt || Date.now();
    Users.replaceAll(Users.all().map(function (u) { return u.id === prof.id ? Object.assign({}, u, { lastSeen: prof.lastSeen }) : u; }));
    publishProfiles().catch(function () {});
    Store.setUser(null);
    setStatus({ state: pulled.ok ? 'synced' : 'idle', lastAt: pulled.ok ? Date.now() : 0, error: '' });
    return { user: prof, pulled: pulled };
  }

  /* تحميل المزامنة عند فتح المنصة لحساب مسجّل دخوله */
  async function syncOnStart() {
    const me = Session.current();
    if (!available() || !me) return;
    if (authOf(me.id)) window.__syncAuth = authOf(me.id);
    if (!keyOf(me.id)) { setStatus({ state: 'idle', note: 'أدخل رمز الدخول لتفعيل المزامنة' }); return; }
    await pull(true);
    schedule(1200);
  }

  /* دفع فوري عند إغلاق الصفحة */
  function flush() {
    if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    if (!available()) return;
    const me = Session.current();
    if (!me || !keyOf(me.id)) return;
    /* محاولة أخيرة سريعة */
    try { push(true); } catch (e) {}
  }

  function init() {
    /* أي تغيير في بيانات المستخدم الحالي يُجدول مزامنة تلقائية */
    Store.onChange = function (key) {
      if (applying) return;
      const which = SyncMeta.keyOf(key);
      if (which) SyncMeta.touch(which);
      schedule(5000);
    };
    if (!available()) {
      setStatus({ state: 'off', note: reason() });
      return;
    }
    setStatus({ state: 'idle', note: '' });
  }

  return {
    available, reason, init, onStatus, getStatus,
    refreshIndex, fetchIndex, cachedIndex, publishProfiles,
    createAccount, updateAccount, renameAccount, deleteAccount, changePin, adminResetPin, setRole,
    createFirstAdmin: function (name, pin) { return createAccount({ name: name, pin: pin, role: 'admin' }); },
    selfRegister: function (name, pin) { return createAccount({ name: name, pin: pin, role: 'user' }); },
    login, pull, push, schedule, syncOnStart, flush,
    nameTaken, findProfile, keyOf, setKey, mergeProfiles, applyIndexLocally
  };
})();

/* ============================================================
   4) طوابع زمنية لكل نوع بيانات (لمعرفة الأحدث عند الدمج)
   ============================================================ */
const SyncMeta = (function () {
  const KEY = 'syncStamps';
  function all() { return Store.get(KEY, { settingsAt: 0, bankAt: 0, historyAt: 0 }); }
  function save(v) { Store.set(KEY, v); }
  function touch(which) {
    const v = all();
    v[which + 'At'] = Date.now();
    save(v);
  }
  function bump(remote) {
    const v = all();
    Object.keys(v).forEach(function (k) {
      v[k] = Math.max(v[k] || 0, remote[k] || 0);
    });
    save(v);
  }
  function bumpAll() { touch('settings'); touch('bank'); touch('history'); }
  function keyOf(storeKey) {
    if (storeKey === 'settings') return 'settings';
    if (storeKey === 'wrongBank') return 'bank';
    if (storeKey === 'history') return 'history';
    return null;
  }
  return { all, save, touch, bump, bumpAll, keyOf };
})();
