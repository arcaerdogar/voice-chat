'use strict';

// RiftVoice sinyal sunucusu.
// Ses verisi bu sunucudan GEÇMEZ: oyuncular WebRTC ile doğrudan (P2P) bağlanır.
// Sunucu sadece odaları ve bağlantı kurulum mesajlarını (SDP/ICE) taşır.
// Bu yüzden sunucu yeniden başlasa bile devam eden konuşmalar kesilmez;
// istemciler otomatik olarak yeniden bağlanıp odaya geri katılır.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Readable } = require('stream');
const { createYouTube, parseYouTubeId, parseSoundCloudUrl, looksLikeUrl, cleanTitle } = require('./sources');
const { createYtDlp } = require('./ytdlp');
const { createAdmin } = require('./admin');
const { createUploads } = require('./uploads');
const { createSounds } = require('./sounds');

// Mesajlara bırakılabilecek tepkiler
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥', '🎉', '👀', '💯', '🙏', '😡', '✅'];
const CHAT_HISTORY = 100;
const ytThumb = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

const PUBLIC_DIR = path.join(__dirname, 'public');

/**
 * HTML'deki yerel CSS/JS linklerine dosya içeriğinin özetini ekler (style.css?v=ab12…).
 * Dosya değişince adres de değişir; tarayıcı ya da Cloudflare önbelleği eski dosyayı veremez.
 */
const assetHashes = new Map(); // dosya -> { mtime, hash }
function withAssetVersions(html, dir, prefix) {
  // prefix sabit ve düz metin ('/' ya da '/admin/'), kaçırma gerekmez
  const re = new RegExp('(href|src)="(' + prefix + ')([\\w./-]+\\.(?:css|js))"', 'g');
  return html.replace(re, (all, attr, pre, rel) => {
    const file = path.join(dir, rel);
    try {
      const st = fs.statSync(file);
      let h = assetHashes.get(file);
      if (!h || h.mtime !== st.mtimeMs) {
        h = { mtime: st.mtimeMs, hash: crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10) };
        assetHashes.set(file, h);
      }
      return `${attr}="${pre}${rel}?v=${h.hash}"`;
    } catch {
      return all;
    }
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

const ROOM_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function cleanName(name) {
  if (typeof name !== 'string') return '';
  // Kontrol karakterlerini at, boşlukları sadeleştir.
  return name.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
}

function normalizeRoom(room) {
  if (typeof room !== 'string') return '';
  const r = room.trim().toLowerCase();
  return ROOM_RE.test(r) ? r : '';
}

function buildIceServers(env) {
  const stun = (env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302,stun:stun.cloudflare.com:3478')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const servers = [];
  if (stun.length) servers.push({ urls: stun });

  const turnUrls = (env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (turnUrls.length) {
    if (env.TURN_SECRET) {
      // coturn "use-auth-secret" (REST API) uyumlu, süreli kimlik bilgisi.
      const expiry = Math.floor(Date.now() / 1000) + 24 * 3600;
      const username = `${expiry}:riftvoice`;
      const credential = crypto.createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
      servers.push({ urls: turnUrls, username, credential });
    } else if (env.TURN_USERNAME && env.TURN_CREDENTIAL) {
      servers.push({ urls: turnUrls, username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL });
    } else {
      servers.push({ urls: turnUrls });
    }
  }
  return servers;
}

// ---------- Müzik (ortak YouTube çalma listesi) ----------

const MUSIC_QUEUE_MAX = 50;
const MUSIC_START_DELAY_MS = 1500; // hazır bildirimi göndermeyen (eski) istemciler için: şarkı biraz ileride başlar
// Şarkı herkes "hazırım" deyince başlar (ilk saniyeler kaçmasın). Yavaş biri herkesi bekletmesin:
// ilk kişi hazır olduktan en fazla 3 sn sonra, her durumda en fazla 10 sn sonra başlar.
const MUSIC_READY_AFTER_FIRST_MS = 3000;
const MUSIC_READY_MAX_MS = 10000;
const MUSIC_READY_LEAD_MS = 300; // başlama komutu herkese ulaşsın diye küçük pay
// Şarkı, bilinen süresi + bu pay dolunca sunucu tarafından geçilir. Pay, reklam izleyen
// birinin gerçek süreyi bildirmesine ve yavaş yükleyenlere zaman tanır.
const MUSIC_END_GRACE_MS = 8000;

/** YouTube oynatıcı hata kodlarının açıklaması */
function youtubeErrorText(code) {
  if (code === 'stream-error') return 'sunucu şarkıyı akıtamadı';
  if (code === 'sc-snip') return 'SoundCloud bu parçanın sadece 30 sn önizlemesini veriyor';
  if (code === 'sc-block') return 'SoundCloud bu parçayı burada çalmıyor';
  if (code === 'sc-error') return 'SoundCloud oynatıcı hatası';
  if (code === 101 || code === 150 || code === 152) return 'YouTube bu videonun başka sitelerde oynatılmasına izin vermiyor (telif ya da yaş sınırı)';
  if (code === 100) return 'video kaldırılmış ya da gizli';
  if (code === 2) return 'geçersiz video';
  if (code === 5) return 'tarayıcı bu videoyu oynatamadı';
  return 'YouTube hatası' + (code != null ? ' ' + code : '');
}

const IP_RE = /^[0-9a-fA-F:.]{3,45}$/;

/** Yerel/özel ağ adresi mi (nginx aynı makinede, Docker köprüsü 172.x) */
function isPrivateAddr(a) {
  return /^(::1$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd|fe80)/i.test(a);
}

/**
 * İstemcinin gerçek IP'si ve ülkesi. Cloudflare + nginx arkasında bağlantı nginx'ten (yerel ağ) gelir;
 * o zaman Cloudflare'in CF-Connecting-IP / X-Forwarded-For başlıkları kullanılır. Dışarıdan doğrudan
 * gelen bağlantılarda başlıklar YOK SAYILIR (sahte IP gösterilemesin). TRUST_PROXY=all her durumda güvenir.
 */
function clientInfo(req, env) {
  const remote = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const trust = env.TRUST_PROXY === 'all' || (env.TRUST_PROXY !== 'none' && isPrivateAddr(remote));
  let ip = remote;
  let country = null;
  if (trust) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const xr = String(req.headers['x-real-ip'] || '').trim();
    ip = [cf, xff, xr].find((v) => v && IP_RE.test(v)) || remote;
    const c = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(c) && c !== 'XX') country = c;
  }
  return { ip: ip.replace(/^::ffff:/, ''), country };
}

function createServer(options = {}) {
  const env = options.env || process.env;
  const maxRoomSize = options.maxRoomSize || Number(env.MAX_ROOM_SIZE) || 12;
  const graceMs = options.graceMs ?? (Number(env.RECONNECT_GRACE_MS) || 20000);
  const heartbeatMs = options.heartbeatMs || 15000;
  const log = options.quiet ? () => {} : (...a) => console.log(new Date().toISOString(), ...a);
  const youtube =
    options.youtube ||
    createYouTube({
      apiKey: env.YOUTUBE_API_KEY,
      region: env.MUSIC_REGION || 'TR',
      oembed: options.fetchVideoInfo,
      soundcloud: options.fetchSoundCloud,
      log,
    });
  // Ses akışı (yt-dlp): varsa YouTube şarkıları gömülü oynatıcı yerine sunucudan sadece ses
  // olarak akar (telif/gömme engeli yok, video yok). MUSIC_STREAM=off ile kapatılabilir.
  const ytdlp =
    options.ytdlp !== undefined
      ? options.ytdlp
      : env.MUSIC_STREAM === 'off'
        ? null
        : createYtDlp({ bin: env.YTDLP_BIN || 'yt-dlp', cookies: env.YTDLP_COOKIES || null, log });
  let streamOn = false;
  const streamReady = ytdlp ? Promise.resolve(ytdlp.available()).then((ok) => (streamOn = !!ok)) : Promise.resolve(false);
  // ---- Yönetim (admin paneli) için durum ----
  const startedAt = Date.now();
  const roomMeta = new Map(); // oda → { createdAt, locked }
  const bans = new Map(); // ip → { until (0 = kalıcı), reason, by, at }
  const events = []; // son olaylar (bellekte)
  function logEvent(type, text) {
    events.push({ ts: Date.now(), type, text });
    if (events.length > 300) events.splice(0, events.length - 300);
    log(`[${type}] ${text}`);
  }
  function banOf(ip) {
    const b = ip && bans.get(ip);
    if (!b) return null;
    if (b.until && b.until < Date.now()) {
      bans.delete(ip);
      return null;
    }
    return b;
  }

  /** Akış izni: kişiye özel anahtar → üye */
  const streamTokens = new Map();
  const musicStartDelay = options.musicStartDelayMs ?? MUSIC_START_DELAY_MS;
  const musicReadyAfterFirst = options.musicReadyAfterFirstMs ?? MUSIC_READY_AFTER_FIRST_MS;
  const musicReadyMax = options.musicReadyMaxMs ?? MUSIC_READY_MAX_MS;

  // Sohbet geçmişi (oda başına son 100 mesaj, bellekte) ve paylaşılan dosyalar
  const roomChat = new Map();
  const uploads =
    options.uploads ||
    createUploads({
      dir: env.UPLOAD_DIR || path.join(__dirname, 'uploads'),
      maxBytes: (Number(env.UPLOAD_MAX_MB) || 25) * 1048576,
      maxTotalBytes: (Number(env.UPLOAD_MAX_TOTAL_MB) || 2048) * 1048576,
      ttlMs: (Number(env.UPLOAD_TTL_HOURS) || 24) * 3600 * 1000,
      log,
    });
  // Ses tahtası: sabit liste (uygulamayla gelen ./sounds + sunucudaki SOUNDS_DIR)
  const sounds = options.sounds || createSounds({ dirs: [path.join(__dirname, 'sounds'), env.SOUNDS_DIR], log });

  function chatOf(roomName) {
    let c = roomChat.get(roomName);
    if (!c) roomChat.set(roomName, (c = []));
    return c;
  }
  function pushChat(roomName, msg) {
    const c = chatOf(roomName);
    c.push(msg);
    if (c.length > CHAT_HISTORY) c.splice(0, c.length - CHAT_HISTORY);
  }
  const musicEndGrace = options.musicEndGraceMs ?? MUSIC_END_GRACE_MS;

  /**
   * Oda başına müzik durumu:
   *   queue:   sıradaki şarkılar   [{ key, id, title, author, by, duration }]
   *   current: çalan şarkı         { ...şarkı, key: çalma kimliği, itemKey, startedAt, pausedAt }
   *            (aynı şarkı tekrar çalınınca yeni çalma kimliği alır ki herkes baştan başlasın)
   *   history: çalınmış şarkılar, en yenisi başta (önceki şarkıya dönmek için)
   *   loop:    'off' | 'all' (liste tekrarı) | 'one' (tek şarkı tekrarı)
   */
  const music = new Map();
  const HISTORY_MAX = 30;
  const newKey = () => crypto.randomBytes(6).toString('hex');

  function musicOf(roomName) {
    let m = music.get(roomName);
    if (!m) {
      m = { queue: [], current: null, history: [], loop: 'off' };
      music.set(roomName, m);
    }
    return m;
  }

  function musicSnapshot(roomName) {
    const m = music.get(roomName);
    return {
      queue: m ? m.queue : [],
      current: m ? m.current : null,
      history: m ? m.history.slice(0, 15) : [],
      loop: m ? m.loop : 'off',
      search: youtube.searchEnabled || streamOn,
      stream: streamOn,
      serverNow: Date.now(),
    };
  }

  function broadcastMusic(roomName, event) {
    broadcast(roomName, { t: 'music', ...musicSnapshot(roomName), event: event || null });
  }

  /** Çalan şarkının sıra/geçmiş için sade hali */
  function asItem(cur) {
    return { key: cur.itemKey, source: cur.source || 'yt', id: cur.id, title: cur.title, author: cur.author, by: cur.by, duration: cur.duration || null, thumb: cur.thumb || null };
  }

  /** Hazır bildirimi gönderebilen (yeni sürüm) çevrimiçi üyeler */
  function readyCapable(roomName) {
    const room = rooms.get(roomName);
    return room ? [...room.values()].filter((x) => x.online && x.musicReady) : [];
  }

  function startItem(roomName, item) {
    const m = musicOf(roomName);
    clearTimeout(m.readyTimer);
    clearTimeout(m.firstReadyTimer);
    m.readyTimer = m.firstReadyTimer = null;
    m.ready = new Set();
    // Hazır bildirebilen biri varsa şarkı "hazırlanıyor" durumunda başta bekler (pausedAt: 0, loading),
    // herkes yükleyince birlikte başlar. Yoksa eski davranış: biraz ileride başla.
    const wait = item && musicReadyMax > 0 && readyCapable(roomName).length > 0;
    m.current = item
      ? {
          ...item,
          itemKey: item.key,
          key: newKey(),
          startedAt: wait ? null : Date.now() + musicStartDelay,
          pausedAt: wait ? 0 : null,
          loading: wait,
          duration: item.duration || null,
        }
      : null;
    if (wait) {
      const key = m.current.key;
      m.readyTimer = setTimeout(() => beginPlayback(roomName, key), musicReadyMax);
    }
    m.failedBy = new Set();
    m.altPending = false;
    scheduleMusicEnd(roomName);
    // Çalan ve sıradaki şarkının ses adresini önceden hazırla (geçişte bekleme olmasın)
    if (streamOn) {
      const cur = m.current;
      for (const it of [cur, m.queue[0]]) {
        if (it && it.source !== 'sc' && !it.embed)
          Promise.resolve(ytdlp.audioUrl(it.id)).catch((err) => it === cur && embedCurrent(roomName, cur, err));
      }
    }
  }

  /** Hata videonun kendisinde değilse (ör. YouTube sunucuyu bot sandı) resmi gömülü oynatıcı çalabilir */
  const embedMayWork = (err) => !(ytdlp.videoFault && ytdlp.videoFault(err));

  /**
   * Sunucu çalan şarkının sesini alamadı: şarkıyı kaldığı yerden herkesin tarayıcısında resmi YouTube
   * oynatıcısıyla çal. Yeni çalma kimliği alır; eski oynatıcının geç gelen hata bildirimleri yok sayılır.
   */
  function embedCurrent(roomName, cur, err) {
    const m = music.get(roomName);
    if (!m || m.current !== cur || cur.embed || !embedMayWork(err)) return;
    log('yt-dlp ses alınamadı, YouTube oynatıcısına geçiliyor:', cur.id, err.message);
    const paused = cur.pausedAt != null && !cur.loading;
    const pos = Math.max(0, cur.pausedAt != null ? cur.pausedAt : (Date.now() - cur.startedAt) / 1000);
    startItem(roomName, { ...asItem(cur), embed: true, tried: cur.tried });
    const next = m.current;
    if (paused) {
      clearTimeout(m.readyTimer);
      m.readyTimer = null;
      next.loading = false;
      next.pausedAt = pos;
    } else if (next.loading) next.pausedAt = pos;
    else next.startedAt -= pos * 1000;
    scheduleMusicEnd(roomName);
    broadcastMusic(roomName, null);
  }

  /** Hazırlanan şarkıyı herkeste aynı anda başlat (kaldığı konumdan; normalde baştan) */
  function beginPlayback(roomName, key) {
    const m = music.get(roomName);
    const cur = m && m.current;
    if (!cur || cur.key !== key || !cur.loading) return;
    clearTimeout(m.readyTimer);
    m.readyTimer = null;
    cur.loading = false;
    cur.startedAt = Date.now() + MUSIC_READY_LEAD_MS - (cur.pausedAt || 0) * 1000;
    cur.pausedAt = null;
    scheduleMusicEnd(roomName);
    broadcastMusic(roomName, null);
  }

  /** Bir üye hazır olunca (ya da odadan çıkınca) başlama koşulunu yeniden değerlendir */
  function checkReady(roomName) {
    const m = music.get(roomName);
    const cur = m && m.current;
    if (!cur || !cur.loading) return;
    const waiting = readyCapable(roomName).filter((x) => !m.ready.has(x.id));
    if (!waiting.length) return beginPlayback(roomName, cur.key);
    // İlk kişi hazır: diğerlerini en fazla birkaç saniye daha bekle
    if (m.ready.size && !m.firstReadyTimer) {
      const key = cur.key;
      m.firstReadyTimer = setTimeout(() => {
        m.firstReadyTimer = null;
        beginPlayback(roomName, key);
      }, musicReadyAfterFirst);
    }
  }

  /** Kullanıcının yazdığını şarkıya çevir: akış açıksa yt-dlp, değilse gömülü oynatıcı yolu */
  async function resolveSong(input) {
    if (streamOn && !parseSoundCloudUrl(input)) {
      const id = parseYouTubeId(input);
      if (!id && looksLikeUrl(input)) return { error: 'Sadece YouTube ve SoundCloud linkleri destekleniyor.' };
      try {
        const v = await ytdlp.info(id || input, !!id);
        if (v.isLive) return { error: 'Canlı yayınlar desteklenmiyor.' };
        Promise.resolve(ytdlp.audioUrl(v.id)).catch(() => {});
        return { item: { source: 'yt', id: v.id, title: v.title, author: v.author, duration: v.duration } };
      } catch (err) {
        log('yt-dlp', err.message);
        const item = embedMayWork(err) ? await embedSong(id, input) : null;
        return item ? { item } : { error: `Şarkı alınamadı: ${ytdlp.explain(err)}.` };
      }
    }
    return youtube.resolve(input);
  }

  /**
   * Sunucu sesi alamıyorsa şarkının resmi oynatıcıda çalınacak hali (embed). Bilgi, engellenen video
   * sorgusu yerine oEmbed'den (link) ya da arama listesinden (şarkı adı) gelir. Bulunamazsa null.
   */
  async function embedSong(id, text, exclude = []) {
    try {
      if (id) {
        const res = await youtube.resolve(id);
        return res && res.item ? { ...res.item, source: 'yt', embed: true } : null;
      }
      const v = (await ytdlp.search(text, 5)).find((x) => !exclude.includes(x.id));
      return v ? { ...v, source: 'yt', embed: true } : null;
    } catch (err) {
      log('yt-dlp arama', err.message);
      return null;
    }
  }

  /** Çalınamayan şarkıya alternatif: akış açıksa aynı şarkının başka bir yüklemesi */
  async function alternativeSong(cur) {
    if (streamOn) {
      const tried = [...(cur.tried || []), cur.id];
      if (tried.length > 3) return null; // sonsuza kadar yükleme değiştirme
      const q = (cur.source === 'sc' ? `${cur.author || ''} ${cur.title}` : cleanTitle(cur.title)).trim() + ' audio';
      // Gömülü oynatıcıya zaten sunucu engellendiği için düşüldü: aynı engele yeniden gitme
      if (cur.embed) return embedSong(null, q, tried);
      try {
        const v = await ytdlp.info(q, false);
        return v && !tried.includes(v.id) && !v.isLive ? v : null;
      } catch (err) {
        return embedMayWork(err) ? embedSong(null, q, tried) : null;
      }
    }
    return youtube.alternativeFor(cur);
  }

  /**
   * Ses akışı: GET /music/audio/<videoId>?k=<kişi anahtarı>
   * Sadece odadaki kişilere ve sadece o odanın çalan/sıradaki/son çalınan şarkıları için açıktır
   * (sunucu herkese açık bir YouTube aktarıcısına dönüşmez). Sarma (Range) desteklenir.
   */
  async function serveAudio(req, res, url, id) {
    await streamReady;
    const mem = streamTokens.get(url.searchParams.get('k') || '');
    const room = mem && rooms.get(mem.room);
    const m = mem && music.get(mem.room);
    const allowed =
      m && ((m.current && m.current.id === id) || m.queue.some((q) => q.id === id) || m.history.slice(0, 5).some((q) => q.id === id));
    if (!streamOn || !/^[A-Za-z0-9_-]{11}$/.test(id) || !room || room.get(mem.id) !== mem || !allowed) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('izin yok');
      return;
    }
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    // YouTube yeni bir adresi ilk birkaç saniye 403 ile kapalı tutar: yeni adres istemek yerine aynısını bekle
    const upstream = async (entry) => {
      const until = Math.min((entry.readyAt || 0) + 2000, Date.now() + 15000);
      for (;;) {
        const r = await fetch(entry.url, { headers: req.headers.range ? { Range: req.headers.range } : {}, signal: ac.signal });
        if (r.status !== 403 || Date.now() >= until) return r;
        if (r.body) r.body.cancel().catch(() => {});
        await new Promise((ok) => setTimeout(ok, 700));
      }
    };
    // Ses alınamazsa çalan şarkı resmi oynatıcıya geçer
    const playing = m.current && m.current.id === id ? m.current : null;
    const audioUrl = (o) =>
      Promise.resolve(ytdlp.audioUrl(id, o)).catch((err) => {
        if (playing) embedCurrent(mem.room, playing, err);
        throw err;
      });
    let entry = await audioUrl();
    let up = await upstream(entry);
    if ([403, 404, 410].includes(up.status)) {
      // Adresin süresi dolmuş ya da geçersiz: yenisini al
      entry = await audioUrl({ fresh: true });
      up = await upstream(entry);
    }
    if (!up.ok) {
      if (playing && up.status !== 416) embedCurrent(mem.room, playing, new Error('ses adresi ' + up.status));
      res.writeHead(up.status === 416 ? 416 : 502);
      res.end();
      return;
    }
    const headers = { 'Content-Type': entry.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    for (const k of ['content-length', 'content-range']) {
      const v = up.headers.get(k);
      if (v) headers[k] = v;
    }
    res.writeHead(up.status, headers);
    if (req.method === 'HEAD' || !up.body) {
      ac.abort();
      res.end();
      return;
    }
    Readable.fromWeb(up.body)
      .on('data', (chunk) => (mem.audioBytes = (mem.audioBytes || 0) + chunk.length))
      .on('error', () => res.destroy())
      .pipe(res);
  }

  /**
   * Sıradakine geç. how: 'ended' (şarkı bitti), 'skip' (biri geçti), 'failed' (çalınamadı).
   * Tek şarkı tekrarında biten şarkı baştan çalar; liste tekrarında biten/geçilen şarkı sıranın sonuna eklenir.
   */
  function advance(roomName, how) {
    const m = musicOf(roomName);
    const cur = m.current;
    if (cur) {
      if (how === 'ended' && m.loop === 'one') return startItem(roomName, asItem(cur));
      if (how !== 'failed') {
        m.history.unshift(asItem(cur));
        if (m.history.length > HISTORY_MAX) m.history.pop();
        if (m.loop === 'all' && m.queue.length < MUSIC_QUEUE_MAX) m.queue.push(asItem(cur));
      }
    }
    startItem(roomName, m.queue.shift() || null);
  }

  /** Önceki şarkıya dön; çalan şarkı sıranın başına geri konur. Geçmiş boşsa çalanı baştan başlatır. */
  function previous(roomName) {
    const m = musicOf(roomName);
    const cur = m.current;
    const prev = m.history.shift();
    if (!prev) {
      if (!cur) return null;
      startItem(roomName, asItem(cur));
      return asItem(cur);
    }
    // Liste tekrarında önceki şarkı bittiğinde sıranın sonuna eklenmişti; çift olmasın
    if (m.loop === 'all') {
      const last = m.queue.length - 1;
      if (last >= 0 && m.queue[last].key === prev.key) m.queue.pop();
    }
    if (cur) m.queue.unshift(asItem(cur));
    startItem(roomName, prev);
    return prev;
  }

  /**
   * Şarkının bitişini sunucu yönetir: süre bilindiğinde, süre + pay dolunca sıradakine geçer.
   * Böylece istemcilerin "bitti" bildirimi kaybolsa ya da hatalı gelse (ör. reklam bitişi)
   * müzik ne takılır ne de erken kesilir.
   */
  function scheduleMusicEnd(roomName) {
    const m = music.get(roomName);
    if (!m) return;
    clearTimeout(m.endTimer);
    m.endTimer = null;
    const cur = m.current;
    if (!cur || cur.pausedAt != null || !cur.duration) return;
    const at = cur.startedAt + cur.duration * 1000 + musicEndGrace;
    const key = cur.key;
    m.endTimer = setTimeout(() => {
      const mm = music.get(roomName);
      if (!mm || !mm.current || mm.current.key !== key || mm.current.pausedAt != null) return;
      advance(roomName, 'ended');
      broadcastMusic(roomName, null);
    }, Math.max(0, at - Date.now()));
    if (m.endTimer.unref) m.endTimer.unref();
  }

  function onlineCount(roomName) {
    const room = rooms.get(roomName);
    let n = 0;
    if (room) for (const mm of room.values()) if (mm.online) n++;
    return n;
  }

  /** @type {Map<string, Map<string, Member>>} */
  const rooms = new Map();

  // ---------- HTTP (statik dosyalar + sağlık kontrolü) ----------
  const server = http.createServer((req, res) => {
    try {
      handleHttp(req, res);
    } catch (err) {
      log('http error', err);
      if (!res.headersSent) res.writeHead(500);
      res.end('error');
    }
  });

  function securityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // YouTube gömülü oynatıcısı Referer ister (yoksa "Hata 153"); sadece origin gönderilir.
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(self), display-capture=(self)');
  }

  /** POST /upload?k=<kişi anahtarı>&name=<dosya adı>&w=&h= — gövde dosyanın kendisidir */
  async function handleUpload(req, res, url) {
    await streamReady;
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const mem = streamTokens.get(url.searchParams.get('k') || '');
    const room = mem && rooms.get(mem.room);
    if (!room || room.get(mem.id) !== mem) {
      req.resume();
      return reply(403, { error: 'Dosya yüklemek için kanalda olmalısın.' });
    }
    const now = Date.now();
    mem.uploadTimes = (mem.uploadTimes || []).filter((t) => now - t < 60000);
    if (mem.uploadTimes.length >= 20) {
      req.resume();
      return reply(429, { error: 'Çok hızlı dosya yüklüyorsun, biraz bekle.' });
    }
    mem.uploadTimes.push(now);
    try {
      const f = await uploads.save(req, {
        room: mem.room,
        uploader: mem.id,
        name: url.searchParams.get('name'),
        type: req.headers['content-type'],
        width: url.searchParams.get('w'),
        height: url.searchParams.get('h'),
      });
      reply(200, uploads.publicInfo(f));
    } catch (err) {
      reply(err.status || 500, { error: err.status ? err.message : 'Dosya kaydedilemedi.' });
    }
  }

  function handleHttp(req, res) {
    securityHeaders(res);
    const url = new URL(req.url, 'http://x');
    let pathname = decodeURIComponent(url.pathname);

    if (pathname.startsWith('/music/audio/')) {
      serveAudio(req, res, url, pathname.slice('/music/audio/'.length)).catch((err) => {
        log('audio', err.message);
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      return;
    }

    if (pathname === '/healthz') {
      let members = 0;
      for (const r of rooms.values()) members += r.size;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, members, uptime: Math.round(process.uptime()) }));
      return;
    }

    if (pathname === '/upload' && req.method === 'POST') {
      handleUpload(req, res, url).catch((err) => {
        log('upload', err.message);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    if (pathname.startsWith('/sounds/') && (req.method === 'GET' || req.method === 'HEAD')) {
      // Sadece kanaldaki biri (anahtarıyla) indirebilir
      if (!streamTokens.has(url.searchParams.get('k') || '')) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('izin yok');
      }
      sounds.serve(req, res, pathname.split('/')[2] || '');
      return;
    }
    if (pathname.startsWith('/files/') && (req.method === 'GET' || req.method === 'HEAD')) {
      uploads.serve(req, res, pathname.split('/')[2] || '');
      return;
    }

    if (pathname === '/admin' || pathname.startsWith('/admin/')) {
      admin.handle(req, res, pathname, clientInfo(req, env).ip).catch((err) => {
        log('admin', err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }

    // Oda linkleri (/r/oda-adi) aynı tek sayfalık uygulamayı açar.
    if (pathname === '/' || pathname.startsWith('/r/')) pathname = '/index.html';

    const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
    if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bulunamadı');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.html') {
        const html = withAssetVersions(fs.readFileSync(filePath, 'utf8'), PUBLIC_DIR, '/');
        res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache' });
        return res.end(req.method === 'HEAD' ? undefined : html);
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        // Yeni sürüm deploy edildiğinde herkes hemen güncel dosyaları alsın.
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(filePath).pipe(res);
    });
  }

  // ---------- WebSocket sinyal ----------
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  function send(ws, msg) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(msg));
      } catch (e) {
        /* bağlantı kapanıyor olabilir */
      }
    }
  }

  function publicMember(m) {
    return { id: m.id, name: m.name, muted: m.muted, deafened: m.deafened, online: m.online, sharing: !!m.sharing, camera: !!m.camera, fx: m.fx || '' };
  }

  function broadcast(roomName, msg, exceptId) {
    const room = rooms.get(roomName);
    if (!room) return;
    for (const m of room.values()) {
      if (m.id !== exceptId && m.online) send(m.ws, msg);
    }
  }

  function removeMember(roomName, id, reason) {
    const room = rooms.get(roomName);
    if (!room) return;
    const m = room.get(id);
    if (!m) return;
    clearTimeout(m.graceTimer);
    streamTokens.delete(m.streamToken);
    room.delete(id);
    logEvent('leave', `${m.name} "${roomName}" kanalından ayrıldı${reason ? ' (' + reason + ')' : ''}`);
    if (room.size === 0) {
      rooms.delete(roomName);
      roomMeta.delete(roomName);
      roomChat.delete(roomName);
      uploads.removeRoom(roomName);
      const m = music.get(roomName);
      if (m) {
        clearTimeout(m.endTimer);
        clearTimeout(m.readyTimer);
        clearTimeout(m.firstReadyTimer);
      }
      music.delete(roomName);
    }
    broadcast(roomName, { t: 'peer-left', id });
    checkReady(roomName); // beklenen kişi ayrıldıysa şarkı başlasın
    log(`leave room=${roomName} id=${id} size=${room.size}`);
  }

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    const info = clientInfo(req, env);
    ws.ip = info.ip;
    ws.country = info.country;
    ws.ua = String(req.headers['user-agent'] || '').slice(0, 300);
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // Basit hız sınırı: saniyede en fazla 200 mesaj.
    let windowStart = Date.now();
    let windowCount = 0;
    let chatTimes = [];
    let searchTimes = [];
    let musicTimes = [];

    /** Bu soket şu an hangi üyeye bağlı */
    let member = null;

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      const now = Date.now();
      if (now - windowStart > 1000) {
        windowStart = now;
        windowCount = 0;
      }
      if (++windowCount > 200) return;

      if (member && member.ws === ws) member.lastSeen = now;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      switch (msg.t) {
        case 'ping':
          send(ws, { t: 'pong', serverNow: Date.now() });
          return;

        case 'join': {
          const roomName = normalizeRoom(msg.room);
          const id = typeof msg.id === 'string' && ID_RE.test(msg.id) ? msg.id : null;
          const name = cleanName(msg.name);
          if (!roomName || !id || !name) {
            send(ws, { t: 'error', code: 'bad-join', message: 'Geçersiz oda adı veya kullanıcı adı.' });
            return;
          }
          const ban = banOf(ws.ip);
          if (ban) {
            const left = ban.until ? ` (${Math.ceil((ban.until - Date.now()) / 60000)} dk)` : '';
            send(ws, { t: 'error', code: 'banned', message: `Bu sunucuya girişin yönetici tarafından engellendi${left}.` });
            try {
              ws.close(4003, 'banned');
            } catch {}
            return;
          }
          // Bu soket daha önce başka bir odaya katıldıysa oradan çıkar.
          if (member && (member.room !== roomName || member.id !== id)) {
            removeMember(member.room, member.id);
            member = null;
          }

          let room = rooms.get(roomName);
          const existing = room && room.get(id);
          if (!existing && room && roomMeta.get(roomName) && roomMeta.get(roomName).locked) {
            send(ws, { t: 'error', code: 'room-locked', message: 'Bu kanal yönetici tarafından kilitlendi; şu an yeni kimse giremez.' });
            return;
          }
          if (!existing && room && room.size >= maxRoomSize) {
            send(ws, { t: 'error', code: 'room-full', message: `Oda dolu (en fazla ${maxRoomSize} kişi).` });
            return;
          }
          if (!room) {
            room = new Map();
            rooms.set(roomName, room);
            roomMeta.set(roomName, { createdAt: Date.now(), locked: false });
          }

          if (existing) {
            // Yeniden bağlanma: aynı kimlik, yeni soket. P2P bağlantılar zaten
            // çalışıyor olabilir; diğerlerine sadece "tekrar çevrimiçi" deriz.
            clearTimeout(existing.graceTimer);
            existing.graceTimer = null;
            if (existing.ws && existing.ws !== ws) {
              const old = existing.ws;
              existing.ws = null;
              old.replaced = true;
              try {
                old.close(4000, 'replaced');
              } catch {}
            }
            existing.ws = ws;
            existing.online = true;
            existing.name = name;
            existing.muted = !!msg.muted;
            existing.deafened = !!msg.deafened;
            existing.sharing = !!msg.sharing;
            existing.camera = !!msg.camera;
            existing.musicReady = !!msg.musicReady;
            existing.fx = typeof msg.fx === 'string' ? msg.fx.slice(0, 16) : '';
            existing.ip = ws.ip;
            existing.country = ws.country;
            existing.ua = ws.ua;
            existing.connectedAt = Date.now();
            existing.lastSeen = Date.now();
            existing.reconnects = (existing.reconnects || 0) + 1;
            member = existing;
            broadcast(roomName, { t: 'peer-state', ...publicMember(existing) }, id);
            log(`rejoin room=${roomName} id=${id}`);
          } else {
            member = {
              id,
              room: roomName,
              name,
              muted: !!msg.muted,
              deafened: !!msg.deafened,
              sharing: !!msg.sharing,
              camera: !!msg.camera,
              musicReady: !!msg.musicReady, // şarkı yüklenince "hazırım" bildirir
              fx: typeof msg.fx === 'string' ? msg.fx.slice(0, 16) : '', // açık ses efekti
              online: true,
              ws,
              graceTimer: null,
              streamToken: crypto.randomBytes(16).toString('hex'),
              ip: ws.ip,
              country: ws.country,
              ua: ws.ua,
              joinedAt: Date.now(),
              connectedAt: Date.now(),
              lastSeen: Date.now(),
              reconnects: 0,
              chatCount: 0,
            };
            streamTokens.set(member.streamToken, member);
            room.set(id, member);
            broadcast(roomName, { t: 'peer-joined', peer: publicMember(member) }, id);
            logEvent('join', `${name} "${roomName}" kanalına katıldı (${ws.ip}${ws.country ? ', ' + ws.country : ''})`);
          }

          const peers = [];
          for (const m of room.values()) if (m.id !== id) peers.push(publicMember(m));
          send(ws, {
            t: 'welcome',
            id,
            room: roomName,
            peers,
            iceServers: buildIceServers(env),
            music: musicSnapshot(roomName),
            streamToken: member.streamToken,
            chat: chatOf(roomName),
            uploadMaxMB: Math.round(uploads.maxBytes / 1048576),
            sounds: sounds.list(),
          });
          return;
        }

        case 'signal': {
          if (!member || member.ws !== ws) return;
          const room = rooms.get(member.room);
          const target = room && typeof msg.to === 'string' && room.get(msg.to);
          if (!target || !target.online) return;
          send(target.ws, { t: 'signal', from: member.id, data: msg.data });
          return;
        }

        case 'state': {
          if (!member || member.ws !== ws) return;
          member.muted = !!msg.muted;
          member.deafened = !!msg.deafened;
          member.sharing = !!msg.sharing; // ekran paylaşıyor mu (görüntü P2P akar, sunucudan geçmez)
          member.camera = !!msg.camera; // kamerası açık mı
          member.fx = typeof msg.fx === 'string' ? msg.fx.slice(0, 16) : ''; // açık ses efekti (kutuda gösterilir)
          if (typeof msg.name === 'string' && cleanName(msg.name)) member.name = cleanName(msg.name);
          broadcast(member.room, { t: 'peer-state', ...publicMember(member) }, member.id);
          return;
        }

        case 'chat': {
          if (!member || member.ws !== ws) return;
          const text = typeof msg.text === 'string' ? msg.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 2000) : '';
          // Ekler: bu kişinin bu kanala yüklediği dosyalar (en fazla 10)
          const files = (Array.isArray(msg.files) ? msg.files : [])
            .slice(0, 10)
            .map((id) => uploads.get(String(id)))
            .filter((f) => f && f.room === member.room && f.uploader === member.id)
            .map((f) => uploads.publicInfo(f));
          if (!text && !files.length) return;
          chatTimes = chatTimes.filter((t) => now - t < 5000);
          if (chatTimes.length >= 8) return;
          chatTimes.push(now);
          member.chatCount = (member.chatCount || 0) + 1;
          const out = { id: crypto.randomBytes(8).toString('hex'), from: member.id, name: member.name, text, ts: now, files, reactions: {} };
          pushChat(member.room, out);
          broadcast(member.room, { t: 'chat', ...out });
          return;
        }

        case 'chat-delete': {
          // Sadece kendi mesajını silebilir; ekleri de silinir
          if (!member || member.ws !== ws) return;
          const c = chatOf(member.room);
          const i = c.findIndex((m) => m.id === msg.id);
          if (i < 0 || c[i].from !== member.id) return;
          const [gone] = c.splice(i, 1);
          for (const f of gone.files || []) uploads.remove(f.id);
          broadcast(member.room, { t: 'chat-delete', id: gone.id });
          return;
        }

        case 'chat-react': {
          if (!member || member.ws !== ws || !REACTIONS.includes(msg.emoji)) return;
          const m = chatOf(member.room).find((x) => x.id === msg.id);
          if (!m || m.admin) return;
          const list = m.reactions[msg.emoji] || [];
          const i = list.indexOf(member.id);
          if (i >= 0) list.splice(i, 1);
          else list.push(member.id);
          if (list.length) m.reactions[msg.emoji] = list;
          else delete m.reactions[msg.emoji];
          broadcast(member.room, { t: 'chat-react', id: m.id, reactions: m.reactions });
          return;
        }

        case 'typing': {
          if (!member || member.ws !== ws) return;
          if (member.typingAt && now - member.typingAt < 1500) return;
          member.typingAt = now;
          broadcast(member.room, { t: 'typing', from: member.id, name: member.name }, member.id);
          return;
        }

        case 'sound-play': {
          // Ses tahtası: herkeste aynı anda çalar (ses sunucudan geçmez, herkes kendisi çalar)
          if (!member || member.ws !== ws || typeof msg.id !== 'string' || !sounds.has(msg.id)) return;
          member.sbTimes = (member.sbTimes || []).filter((t) => now - t < 10000);
          if (member.sbTimes.length >= 8 || (member.sbTimes.length && now - member.sbTimes[member.sbTimes.length - 1] < 400)) return;
          member.sbTimes.push(now);
          broadcast(member.room, { t: 'sound', id: msg.id, from: member.id, name: member.name, at: now + 250, play: newKey() });
          return;
        }

        case 'sound-stop': {
          if (!member || member.ws !== ws) return;
          broadcast(member.room, { t: 'sound-stop', by: member.name, from: member.id });
          return;
        }

        case 'music-search': {
          // Şarkı adıyla arama: sonuçlar sadece arayan kişiye gider, o seçer
          if (!member || member.ws !== ws) return;
          const q = typeof msg.q === 'string' ? msg.q.trim().slice(0, 200) : '';
          if (!q) return;
          searchTimes = searchTimes.filter((t) => now - t < 30000);
          if (searchTimes.length >= 10) return send(ws, { t: 'music-results', q, error: 'Çok hızlı arıyorsun, biraz bekle.' });
          searchTimes.push(now);
          const asker = ws;
          const run = streamOn ? ytdlp.search(q, 6) : youtube.searchList(q);
          Promise.resolve(run)
            .then((items) => send(asker, { t: 'music-results', q, items: items.map((v) => ({ ...v, thumb: ytThumb(v.id) })) }))
            .catch((err) => send(asker, { t: 'music-results', q, error: streamOn ? `Arama başarısız: ${ytdlp.explain(err)}.` : err.message }));
          return;
        }

        case 'stats': {
          // İstemci 10 sn'de bir diğer kişilerle bağlantı durumunu bildirir (sadece yönetici panelinde gösterilir)
          if (!member || member.ws !== ws || !Array.isArray(msg.peers)) return;
          member.peerStats = msg.peers.slice(0, 20).map((p) => ({
            id: typeof p.id === 'string' ? p.id.slice(0, 64) : '',
            state: typeof p.state === 'string' ? p.state.slice(0, 20) : '',
            rtt: Number.isFinite(p.rtt) ? Math.round(p.rtt) : null,
            relay: !!p.relay,
          }));
          member.statsAt = now;
          return;
        }

        case 'music-add': {
          if (!member || member.ws !== ws) return;
          const input = typeof msg.url === 'string' ? msg.url.trim() : '';
          if (!input) return;
          musicTimes = musicTimes.filter((t) => now - t < 10000);
          if (musicTimes.length >= 5) {
            send(ws, { t: 'music-error', message: 'Çok hızlı ekliyorsun, biraz bekle.' });
            return;
          }
          musicTimes.push(now);
          if (musicOf(member.room).queue.length >= MUSIC_QUEUE_MAX) {
            send(ws, { t: 'music-error', message: `Sıra dolu (en fazla ${MUSIC_QUEUE_MAX} şarkı).` });
            return;
          }
          const adder = member;
          Promise.resolve(resolveSong(input))
            .then((res) => {
              // Bu sırada kişi ayrılmış veya oda kapanmış olabilir
              const room = rooms.get(adder.room);
              if (!room || room.get(adder.id) !== adder) return;
              if (!res || res.error) {
                send(adder.ws, { t: 'music-error', message: (res && res.error) || 'Şarkı eklenemedi.' });
                return;
              }
              const m = musicOf(adder.room);
              if (m.queue.length >= MUSIC_QUEUE_MAX) return;
              const v = res.item;
              const source = v.source || 'yt';
              const item = { key: newKey(), source, id: v.id, title: v.title, author: v.author || null, by: adder.name, duration: v.duration || null, thumb: v.thumb || (source === 'yt' ? ytThumb(v.id) : null) };
              if (v.embed) item.embed = true;
              m.queue.push(item);
              const startNow = !m.current;
              if (startNow) startItem(adder.room, m.queue.shift());
              let event = startNow ? `🎵 ${adder.name} çalıyor: ${item.title}` : `🎵 ${adder.name} sıraya ekledi: ${item.title}`;
              if (res.replaced) event += ` (orijinali "${res.replaced.title}" çalınamıyor: ${res.replaced.reason}; çalınabilen versiyonu eklendi)`;
              broadcastMusic(adder.room, event);
            })
            .catch((err) => log('music-add', err));
          return;
        }

        case 'music-seek': {
          // Herkes için belirli bir konuma sar
          if (!member || member.ws !== ws) return;
          const m = music.get(member.room);
          const cur = m && m.current;
          let pos = Number(msg.pos);
          if (!cur || !Number.isFinite(pos)) return;
          pos = Math.max(0, cur.duration ? Math.min(pos, cur.duration - 1) : pos);
          if (cur.pausedAt != null) cur.pausedAt = pos;
          else cur.startedAt = now - pos * 1000;
          scheduleMusicEnd(member.room);
          const mm = Math.floor(pos / 60);
          broadcastMusic(member.room, `⏩ ${member.name} şarkıyı ${mm}:${String(Math.floor(pos % 60)).padStart(2, '0')} konumuna sardı`);
          return;
        }

        case 'music-shuffle': {
          if (!member || member.ws !== ws) return;
          const m = music.get(member.room);
          if (!m || m.queue.length < 2) return;
          for (let i = m.queue.length - 1; i > 0; i--) {
            const j = crypto.randomInt(i + 1);
            [m.queue[i], m.queue[j]] = [m.queue[j], m.queue[i]];
          }
          broadcastMusic(member.room, `🔀 ${member.name} sırayı karıştırdı`);
          return;
        }

        case 'music-move': {
          // Sıradaki şarkıyı "sıradaki" yap (en başa al)
          if (!member || member.ws !== ws) return;
          const m = music.get(member.room);
          const i = m ? m.queue.findIndex((q) => q.key === msg.key) : -1;
          if (i <= 0) return;
          const [it] = m.queue.splice(i, 1);
          m.queue.unshift(it);
          broadcastMusic(member.room, `⏫ ${member.name} sıradakine aldı: ${it.title}`);
          return;
        }

        case 'music-prev': {
          if (!member || member.ws !== ws) return;
          const prev = previous(member.room);
          if (!prev) return;
          broadcastMusic(member.room, `⏮️ ${member.name} önceki şarkıya döndü: ${prev.title}`);
          return;
        }

        case 'music-loop': {
          if (!member || member.ws !== ws) return;
          if (!['off', 'all', 'one'].includes(msg.mode)) return;
          const m = musicOf(member.room);
          if (m.loop === msg.mode) return;
          m.loop = msg.mode;
          const names = { off: 'kapalı', all: 'liste tekrarı', one: 'tek şarkı tekrarı' };
          broadcastMusic(member.room, `🔁 ${member.name}: tekrar modu ${names[msg.mode]}`);
          return;
        }

        case 'music-requeue': {
          // Geçmişteki bir şarkıyı tekrar sıraya ekle
          if (!member || member.ws !== ws) return;
          const m = music.get(member.room);
          const h = m && m.history.find((x) => x.key === msg.key);
          if (!h || m.queue.length >= MUSIC_QUEUE_MAX) return;
          const item = { ...h, key: newKey(), by: member.name };
          m.queue.push(item);
          if (!m.current) startItem(member.room, m.queue.shift());
          broadcastMusic(member.room, `🎵 ${member.name} tekrar sıraya ekledi: ${item.title}`);
          return;
        }

        case 'music-ready': {
          // Bu kişinin oynatıcısı şarkıyı çalmaya hazır (ya da müziği kendinde kapattı)
          if (!member || member.ws !== ws) return;
          const m = music.get(member.room);
          const cur = m && m.current;
          if (!cur || !cur.loading || msg.key !== cur.key) return;
          m.ready.add(member.id);
          checkReady(member.room);
          return;
        }

        case 'music-duration': {
          // İstemciler oynatıcının bildirdiği süreyi gönderir. Reklam sırasında reklamın
          // süresi gelebilir; bu yüzden en büyük değer geçerlidir.
          if (!member || member.ws !== ws) return;
          const m = music.get(member.room);
          const cur = m && m.current;
          const d = Number(msg.duration);
          if (!cur || msg.key !== cur.key || !Number.isFinite(d) || d < 1 || d > 12 * 3600) return;
          if (cur.duration && d <= cur.duration + 0.5) return;
          cur.duration = Math.round(d * 10) / 10;
          scheduleMusicEnd(member.room);
          broadcastMusic(member.room, null);
          return;
        }

        case 'music-skip':
        case 'music-stop':
        case 'music-pause':
        case 'music-resume':
        case 'music-remove':
        case 'music-ended':
        case 'music-failed': {
          if (!member || member.ws !== ws) return;
          const m = music.get(member.room);
          if (!m) return;
          const cur = m.current;
          let event = null;
          if (msg.t === 'music-skip') {
            if (!cur) return;
            advance(member.room, 'skip');
            event = `⏭️ ${member.name} geçti: ${cur.title}`;
          } else if (msg.t === 'music-stop') {
            if (!cur && !m.queue.length) return;
            if (cur) {
              m.history.unshift(asItem(cur));
              if (m.history.length > HISTORY_MAX) m.history.pop();
            }
            m.queue = [];
            m.current = null;
            scheduleMusicEnd(member.room);
            event = `⏹️ ${member.name} müziği durdurdu`;
          } else if (msg.t === 'music-pause') {
            if (cur && cur.loading) {
              // Hazırlanırken duraklatıldı: hazır olunca kendiliğinden başlamasın
              cur.loading = false;
              clearTimeout(m.readyTimer);
              clearTimeout(m.firstReadyTimer);
              m.readyTimer = m.firstReadyTimer = null;
              broadcastMusic(member.room, `⏸️ ${member.name} duraklattı`);
              return;
            }
            if (!cur || cur.pausedAt != null) return;
            cur.pausedAt = Math.max(0, (now - cur.startedAt) / 1000);
            scheduleMusicEnd(member.room);
            event = `⏸️ ${member.name} duraklattı`;
          } else if (msg.t === 'music-resume') {
            if (cur && cur.loading) return beginPlayback(member.room, cur.key); // beklemeden başlat
            if (!cur || cur.pausedAt == null) return;
            cur.startedAt = now - cur.pausedAt * 1000;
            cur.pausedAt = null;
            scheduleMusicEnd(member.room);
            event = `▶️ ${member.name} devam ettirdi`;
          } else if (msg.t === 'music-remove') {
            const i = m.queue.findIndex((q) => q.key === msg.key);
            if (i < 0) return;
            const [removed] = m.queue.splice(i, 1);
            event = `🗑️ ${member.name} sıradan çıkardı: ${removed.title}`;
          } else {
            // music-ended / music-failed: sadece şu anki şarkı için ve bir kez işlenir
            if (!cur || msg.key !== cur.key) return;
            if (msg.t === 'music-ended') {
              // Süresi dolmadan gelen "bitti" bildirimi yok sayılır: reklam bitişi ya da eski oynatıcı
              // durumu şarkıyı herkes için kesmesin. Süre (istemciler videoda 20 sn'yi geçince bildirir)
              // biliniyorsa dolmuş olmalı; bilinmiyorsa (çok kısa video) en az 25 sn geçmiş olmalı.
              if (cur.pausedAt != null) return;
              const elapsed = (now - cur.startedAt) / 1000;
              if (cur.duration ? elapsed < cur.duration - 5 : elapsed < 25) return;
              advance(member.room, 'ended');
            } else {
              // Oynatılamama: bir kişideki sorun herkesin müziğini kesmesin.
              // Ancak odadakilerin yarısından fazlası oynatamıyorsa geçilir.
              // Hazırlanırken oynatamayan kişi beklenmez
              if (cur.loading) {
                m.ready.add(member.id);
                checkReady(member.room);
              }
              if (!m.failedBy) m.failedBy = new Set();
              m.failedBy.add(member.id);
              const code = typeof msg.code === 'number' || ['sc-snip', 'sc-block', 'sc-error', 'stream-error'].includes(msg.code) ? msg.code : null;
              const reason = youtubeErrorText(code);
              if (m.failedBy.size * 2 <= onlineCount(member.room)) {
                send(ws, { t: 'music-error', message: `Bu video sende oynatılamıyor: ${reason}. Diğerlerinde çalmaya devam ediyor.` });
                return;
              }
              // Çoğunluk oynatamıyor: API anahtarı varsa aynı şarkının çalınabilen versiyonunu dene
              if (m.altPending) return;
              m.altPending = true;
              const roomName = member.room;
              Promise.resolve(alternativeSong(cur))
                .then((alt) => {
                  const mm = music.get(roomName);
                  if (!mm || mm.current !== cur) return; // bu arada değişti
                  if (alt) {
                    startItem(roomName, { key: cur.itemKey, source: 'yt', id: alt.id, title: alt.title, author: alt.author, by: cur.by, duration: alt.duration, thumb: ytThumb(alt.id), embed: !!alt.embed, tried: [...(cur.tried || []), cur.id] });
                    broadcastMusic(roomName, `🔄 "${cur.title}" çalınamadı (${reason}); yerine çalınabilen versiyonu: ${alt.title}`);
                  } else {
                    advance(roomName, 'failed');
                    broadcastMusic(roomName, `⚠️ Oynatılamadı, geçildi: ${cur.title} (${reason})`);
                  }
                })
                .catch((err) => log('music-alt', err));
              return;
            }
          }
          broadcastMusic(member.room, event);
          return;
        }

        case 'leave': {
          if (!member || member.ws !== ws) return;
          removeMember(member.room, member.id);
          member = null;
          return;
        }

        default:
          return;
      }
    });

    ws.on('close', () => {
      if (!member || member.ws !== ws || ws.replaced) return;
      const m = member;
      m.online = false;
      m.ws = null;
      // Kısa kopmalarda odadan atmıyoruz; P2P ses devam ediyor olabilir.
      broadcast(m.room, { t: 'peer-state', ...publicMember(m) }, m.id);
      m.graceTimer = setTimeout(() => removeMember(m.room, m.id), graceMs);
    });

    ws.on('error', () => {});
  });

  // Ölü soketleri temizle.
  const hb = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {}
    }
  }, heartbeatMs);
  hb.unref();

  server.on('close', () => clearInterval(hb));

  function close() {
    uploads.close();
    return new Promise((resolve) => {
      for (const room of rooms.values()) for (const m of room.values()) clearTimeout(m.graceTimer);
      for (const m of music.values()) clearTimeout(m.endTimer);
      music.clear();
      rooms.clear();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.close(() => resolve());
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }

  streamReady.then(() => {
    if (streamOn) for (const roomName of music.keys()) broadcastMusic(roomName, null);
  });

  // ---- Yönetici işlemleri (admin.js kullanır) ----
  function findMember(roomName, id) {
    const room = rooms.get(roomName);
    return (room && room.get(id)) || null;
  }

  /** Kişiyi çıkar: önce sebebini bildir, sonra bağlantısını kapat (otomatik geri bağlanmaz) */
  function kickMember(roomName, id, message, by) {
    const m = findMember(roomName, id);
    if (!m) throw new Error('kişi bulunamadı');
    const ws = m.ws;
    m.ws = null; // kapanış olayı "kısa kopma" sayılmasın
    if (ws) {
      send(ws, { t: 'kicked', message });
      setTimeout(() => {
        try {
          ws.close(4001, 'kicked');
        } catch {}
      }, 50);
    }
    removeMember(roomName, id, 'yönetici çıkardı');
    logEvent('admin', `${by}: ${m.name} "${roomName}" kanalından çıkarıldı`);
    return { name: m.name };
  }

  function banIp(ip, minutes, reason, by) {
    if (!IP_RE.test(ip)) throw new Error('geçersiz IP');
    bans.set(ip, { until: minutes > 0 ? Date.now() + minutes * 60000 : 0, reason: reason || '', by, at: Date.now() });
    // Bu IP'deki herkesi çıkar
    let kicked = 0;
    for (const [roomName, room] of rooms) {
      for (const m of [...room.values()]) {
        if (m.ip === ip) {
          kickMember(roomName, m.id, 'Yönetici tarafından sunucudan uzaklaştırıldın.', by);
          kicked++;
        }
      }
    }
    logEvent('admin', `${by}: ${ip} yasaklandı (${minutes > 0 ? minutes + ' dk' : 'kalıcı'})${reason ? ' — ' + reason : ''}`);
    return { kicked };
  }

  function unbanIp(ip, by) {
    if (!bans.delete(ip)) throw new Error('yasak bulunamadı');
    logEvent('admin', `${by}: ${ip} yasağı kaldırıldı`);
  }

  function muteMember(roomName, id, by) {
    const m = findMember(roomName, id);
    if (!m) throw new Error('kişi bulunamadı');
    m.muted = true;
    if (m.ws) send(m.ws, { t: 'admin-mute' });
    broadcast(roomName, { t: 'peer-state', ...publicMember(m) }, m.id);
    logEvent('admin', `${by}: ${m.name} susturuldu`);
  }

  function lockRoom(roomName, locked, by) {
    const meta = roomMeta.get(roomName);
    if (!meta) throw new Error('kanal bulunamadı');
    meta.locked = locked;
    broadcast(roomName, { t: 'chat', from: 'admin', admin: true, name: 'Yönetici', text: locked ? 'Kanal kilitlendi; yeni kimse giremez.' : 'Kanalın kilidi açıldı.', ts: Date.now() });
    logEvent('admin', `${by}: "${roomName}" ${locked ? 'kilitlendi' : 'kilidi açıldı'}`);
  }

  function closeRoom(roomName, by) {
    const room = rooms.get(roomName);
    if (!room) throw new Error('kanal bulunamadı');
    let n = 0;
    for (const m of [...room.values()]) {
      kickMember(roomName, m.id, 'Kanal yönetici tarafından kapatıldı.', by);
      n++;
    }
    logEvent('admin', `${by}: "${roomName}" kapatıldı (${n} kişi çıkarıldı)`);
    return { kicked: n };
  }

  function musicControl(roomName, what, by) {
    const m = music.get(roomName);
    if (!m || (!m.current && !m.queue.length)) throw new Error('çalan müzik yok');
    if (what === 'skip') {
      advance(roomName, 'skip');
      broadcastMusic(roomName, '⏭️ Yönetici şarkıyı geçti');
    } else {
      m.queue = [];
      m.current = null;
      scheduleMusicEnd(roomName);
      broadcastMusic(roomName, '⏹️ Yönetici müziği durdurdu');
    }
    logEvent('admin', `${by}: "${roomName}" müzik ${what === 'skip' ? 'geçildi' : 'durduruldu'}`);
  }

  function clearChat(roomName, by) {
    if (!rooms.has(roomName)) throw new Error('kanal bulunamadı');
    for (const m of chatOf(roomName)) for (const f of m.files || []) uploads.remove(f.id);
    roomChat.set(roomName, []);
    broadcast(roomName, { t: 'chat-clear' });
    logEvent('admin', `${by}: "${roomName}" sohbeti temizlendi`);
  }

  function announce(roomName, text, by) {
    const targets = roomName ? [roomName] : [...rooms.keys()];
    for (const r of targets) {
      const msg = { id: crypto.randomBytes(8).toString('hex'), from: 'admin', admin: true, name: 'Yönetici', text, ts: Date.now(), files: [], reactions: {} };
      pushChat(r, msg);
      broadcast(r, { t: 'chat', ...msg });
    }
    logEvent('admin', `${by}: duyuru (${roomName ? '"' + roomName + '"' : 'tüm kanallar'}): ${text}`);
    return { rooms: targets.length };
  }

  const admin = createAdmin(
    {
      log,
      logEvent,
      rooms,
      roomMeta,
      music,
      bans,
      events,
      startedAt,
      maxRoomSize,
      turnConfigured: !!env.TURN_URLS,
      streamOn: () => streamOn,
      socketCount: () => wss.clients.size,
      uploadStats: () => uploads.stats(),
      withAssetVersions,
      chatCount: (roomName) => chatOf(roomName).length,
      clearChat,
      findMember,
      kickMember,
      banIp,
      unbanIp,
      muteMember,
      lockRoom,
      closeRoom,
      musicControl,
      announce,
    },
    env
  );

  return { server, wss, rooms, close, musicForTest: (room) => music.get(room), streamReady };
}

module.exports = { createServer, buildIceServers, normalizeRoom, cleanName, parseYouTubeId };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server, close } = createServer();
  server.listen(port, () => console.log(`RiftVoice http://localhost:${port}`));
  // Docker imajında yt-dlp kendi kendini günceller (bkz. Dockerfile)
  if (process.env.YTDLP_PIP && process.env.MUSIC_STREAM !== 'off') {
    require('./ytdlp').startAutoUpdate({ pip: process.env.YTDLP_PIP, log: (...a) => console.log(new Date().toISOString(), ...a) });
  }

  // Beklenmeyen hatalar süreci düşürmesin; logla ve devam et.
  process.on('uncaughtException', (err) => console.error('uncaughtException', err));
  process.on('unhandledRejection', (err) => console.error('unhandledRejection', err));

  const shutdown = () => {
    close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
