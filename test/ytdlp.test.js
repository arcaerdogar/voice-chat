'use strict';
// yt-dlp sarmalayıcısı: çerez dosyası (salt okunur kaynak, eşzamanlı kullanım, yenileme), tek sorgu, hata metinleri.
// Gerçek yt-dlp çalıştırılmaz; komutu taklit eden bir işlev verilir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createYtDlp } = require('../ytdlp');

const ID = 'jNQXAC9IVRw';
const URL_OK = 'https://rr1---sn-x.googlevideo.com/videoplayback?expire=' + (Math.floor(Date.now() / 1000) + 6 * 3600);

function fake(behave = {}) {
  const calls = [];
  const execFile = (bin, args, o, cb) => {
    const i = args.indexOf('--cookies');
    const jar = i >= 0 ? args[i + 1] : null;
    calls.push({ args, jar, content: jar && fs.readFileSync(jar, 'utf8') });
    setTimeout(() => {
      // Gerçek yt-dlp gibi: çıkarken çerez dosyasını yeniden yaz
      if (jar) fs.writeFileSync(jar, behave.rotated || fs.readFileSync(jar, 'utf8'));
      const error = typeof behave.error === 'function' ? behave.error(jar, calls.length) : behave.error;
      if (error) return cb(new Error('çıkış 1'), '', error);
      if (args.includes('-j')) return cb(null, JSON.stringify({ id: ID, title: 'Me at the zoo', channel: 'jawed', duration: 19, ext: 'webm', url: behave.url || URL_OK, available_at: 1000 }), '');
      cb(null, 'webm\n' + URL_OK + '\nNA\n', '');
    }, 20);
  };
  return { calls, execFile };
}

const BOT = 'ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies-from-browser';
const needsLogin = (jar) => (jar ? null : BOT); // çerezsiz istek engellenir

function cookieFile(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanki-test-'));
  const file = path.join(dir, 'youtube-cookies.txt');
  fs.writeFileSync(file, text);
  t.after(() => {
    fs.chmodSync(file, 0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return file;
}

test('bilgi ve ses adresi tek sorguyla alınır', async () => {
  const f = fake();
  const y = createYtDlp({ execFile: f.execFile });
  assert.equal((await y.info(ID, true)).title, 'Me at the zoo');
  const a = await y.audioUrl(ID);
  assert.equal(a.url, URL_OK);
  assert.equal(a.mime, 'audio/webm');
  assert.equal(a.readyAt, 1000 * 1000);
  assert.equal(f.calls.length, 1);
  assert.equal((await y.audioUrl(ID, { fresh: true })).readyAt, 0); // adres geçersizse yenisi istenebilir
  assert.equal(f.calls.length, 2);
});

test('YouTube dışı bir adres ses diye saklanmaz', async () => {
  const f = fake({ url: 'https://example.com/x' });
  const y = createYtDlp({ execFile: f.execFile });
  await y.info(ID, true);
  assert.equal((await y.audioUrl(ID)).url, URL_OK);
  assert.equal(f.calls.length, 2);
});

test('salt okunur çerez: kopyası kullanılır, kaynağa dokunulmaz, yenilenen çerez hatırlanır', async (t) => {
  const file = cookieFile(t, 'ilk');
  fs.chmodSync(file, 0o444);
  const f = fake({ rotated: 'yenilendi', error: needsLogin });
  const y = createYtDlp({ execFile: f.execFile, cookies: file });
  await y.info(ID, true);
  await y.info(ID, true);
  assert.equal(f.calls[0].jar, null, 'önce çerezsiz denenir');
  assert.notEqual(f.calls[1].jar, file);
  assert.equal(f.calls[1].content, 'ilk');
  assert.equal(f.calls[2].content, 'yenilendi', 'engelden sonra doğrudan çerezle başlanır');
  assert.equal(f.calls.length, 3);
  assert.equal(fs.readFileSync(file, 'utf8'), 'ilk');
});

test('eşzamanlı çalıştırmalar ayrı dosya kullanır, arkada kopya kalmaz', async (t) => {
  const f = fake({ error: needsLogin });
  const y = createYtDlp({ execFile: f.execFile, cookies: cookieFile(t, 'x') });
  await Promise.all([1, 2, 3, 4].map(() => y.info(ID, true)));
  const jars = f.calls.map((c) => c.jar).filter(Boolean);
  assert.equal(new Set(jars).size, 4);
  assert.deepEqual(fs.readdirSync(path.dirname(jars[0])), ['cookies.txt']);
});

test('başarısız çalıştırmanın çerezleri saklanmaz', async (t) => {
  const f = fake({ rotated: 'bozuk', error: BOT });
  const y = createYtDlp({ execFile: f.execFile, cookies: cookieFile(t, 'iyi') });
  await assert.rejects(y.info(ID, true));
  await assert.rejects(y.info(ID, true));
  assert.deepEqual(f.calls.map((c) => c.content), [null, 'iyi', null, 'iyi']);
});

test('çerez sonradan eklenince ya da değişince yeniden başlatmadan kullanılır', async (t) => {
  const file = cookieFile(t, 'eski');
  const f = fake({ error: needsLogin });
  const yok = createYtDlp({ execFile: f.execFile, cookies: file + '.yok', retryDelayMs: 1 });
  await assert.rejects(yok.info(ID, true));
  assert.ok(f.calls.every((c) => !c.jar));
  const y = createYtDlp({ execFile: f.execFile, cookies: file });
  await y.info(ID, true);
  const slow = y.info(ID, true); // sürerken dosya değişir: eskisi yenisinin üzerine yazmamalı
  fs.writeFileSync(file, 'yeni çerez');
  await y.info(ID, true);
  await slow;
  await y.info(ID, true);
  assert.equal(f.calls.at(-1).content, 'yeni çerez');
});

test('çerez, YouTube giriş istemedikçe kullanılmaz', async (t) => {
  const f = fake();
  const y = createYtDlp({ execFile: f.execFile, cookies: cookieFile(t, 'x') });
  await y.info(ID, true);
  await y.search('x').catch(() => {});
  assert.ok(f.calls.every((c) => !c.jar));
});

test('geçici bot hatası: çerez yoksa bir kez daha denenir; başka hatalar tekrarlanmaz', async () => {
  const f = fake({ error: (jar, n) => (n === 1 ? BOT : null) });
  assert.equal((await createYtDlp({ execFile: f.execFile, retryDelayMs: 1 }).info(ID, true)).id, ID);
  assert.equal(f.calls.length, 2);
  const g = fake({ error: 'ERROR: [youtube] x: Private video' });
  await assert.rejects(createYtDlp({ execFile: g.execFile, retryDelayMs: 1 }).info(ID, true));
  assert.equal(g.calls.length, 1);
});

test('videonun kendi sorunu ile sunucu engeli ayrılır', () => {
  const y = createYtDlp({});
  for (const s of ['Private video', 'Video unavailable', 'Sign in to confirm your age']) assert.equal(y.videoFault({ stderr: s }), true, s);
  for (const s of [BOT, "Video unavailable. This content isn't available, try again later.", 'Requested format is not available', 'HTTP Error 429']) assert.equal(y.videoFault({ stderr: s }), false, s);
});

test('hata metinleri: bot engeli ve yaş sınırı ayrılır, çerez durumuna göre yönlendirir', (t) => {
  const bot = { stderr: 'ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies-from-browser' };
  const age = { stderr: 'ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate for some users.' };
  const without = createYtDlp({});
  const withC = createYtDlp({ cookies: cookieFile(t, 'x') });
  assert.match(without.explain(bot), /bot sandı.*eklenmeli/);
  assert.match(withC.explain(bot), /bot sandı.*yenilenmeli/);
  assert.match(without.explain(age), /yaş sınırlı/);
  assert.match(withC.explain(age), /yaş sınırlı/);
});

test('sunucu: henüz açılmamış ses adresi (403) beklenir, yeni adres istenmez; bozuk adres yenilenir', async (t) => {
  const http = require('http');
  const WebSocket = require('ws');
  const { createServer } = require('../server');
  const openAt = Date.now() + 1500;
  const cdn = http.createServer((req, res) => {
    const ok = req.url === '/yeni' || (req.url === '/gec' && Date.now() >= openAt);
    res.writeHead(ok ? 200 : 403);
    res.end(ok ? 'ses' : '');
  });
  await new Promise((r) => cdn.listen(0, r));
  const at = 'http://127.0.0.1:' + cdn.address().port;
  let fresh = 0;
  let first = { url: at + '/gec', mime: 'audio/webm', readyAt: openAt };
  const ytdlp = {
    available: async () => true,
    explain: () => '',
    info: async () => ({ id: ID, title: 'x', author: null, duration: 60 }),
    audioUrl: async (id, o = {}) => (o.fresh ? (fresh++, { url: at + '/yeni', mime: 'audio/webm', readyAt: 0 }) : first),
  };
  const srv = createServer({ quiet: true, env: {}, ytdlp });
  await new Promise((r) => srv.server.listen(0, r));
  const port = srv.server.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(async () => {
    ws.terminate();
    await srv.close();
    cdn.close();
  });
  const wait = (ok) => new Promise((r) => ws.on('message', (d) => ok(JSON.parse(d)) && r(JSON.parse(d))));
  await new Promise((r) => ws.once('open', r));
  const welcome = wait((m) => m.t === 'welcome');
  ws.send(JSON.stringify({ t: 'join', room: 'bekle', id: 'abcdefgh12345678', name: 'Ahri' }));
  const { streamToken } = await welcome;
  const playing = wait((m) => m.t === 'music' && m.current);
  ws.send(JSON.stringify({ t: 'music-add', url: 'https://youtu.be/' + ID }));
  await playing;
  const get = () => fetch(`http://127.0.0.1:${port}/music/audio/${ID}?k=${streamToken}`);
  let r = await get();
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'ses');
  assert.equal(fresh, 0, 'beklemek yeterliyken YouTube\'dan yeni adres istenmemeli');
  first = { url: at + '/bozuk', mime: 'audio/webm', readyAt: 0 };
  r = await get();
  assert.equal(r.status, 200);
  assert.equal(fresh, 1);
});
