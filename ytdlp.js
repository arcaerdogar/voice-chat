'use strict';

// yt-dlp ile YouTube'dan sadece ses akışı.
//
// Gömülü YouTube oynatıcısı yerine sunucu, şarkının ses akışının adresini yt-dlp ile alır ve
// odadaki kişilere aktarır (bkz. server.js /music/audio). Böylece:
//   - "başka sitelerde oynatılamaz" kısıtlaması olmaz,
//   - video indirilmez (Opus ses ~130 kbit/sn, saatte ~60 MB),
//   - reklam olmaz, şarkı adıyla arama API anahtarı gerektirmez.
// Arkadaşlar arası özel kullanım içindir; akış sadece odadaki kişilere açıktır.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// Sadece ses; doğrudan indirilebilen (https) biçimler. HLS listesi tarayıcıya ses diye aktarılamaz.
// Ayrı ses biçimi hiç yoksa son çare: sesli videonun kendisi (tarayıcı sadece sesini çalar).
const AUDIO_FORMAT = 'bestaudio[ext=webm][protocol=https]/bestaudio[ext=m4a][protocol=https]/bestaudio[protocol=https]/best[protocol=https]';

function createYtDlp(opts = {}) {
  const bin = opts.bin || 'yt-dlp';
  const log = opts.log || (() => {});
  const exec = opts.execFile || execFile; // testler için
  const base = ['--no-warnings', '--no-playlist', '--js-runtimes', 'node'];

  // ---- Çerezler: YouTube sunucuyu bot sanarsa tarayıcıdan alınan çerez dosyası kullanılır (yoksa yok sayılır).
  // yt-dlp kapanırken çerez dosyasını yeniden yazar; kaynak dosya ise Docker'da salt okunurdur ve yazılamazsa
  // yt-dlp hata ile çıkar. Bu yüzden özel bir klasörde çalışma kopyası tutulur. Aynı anda birden çok yt-dlp
  // çalışabildiği için her çalıştırma kendi kopyasını alır; başarılı olursa yenilenen çerezler geri konur.
  let cookieDir = null;
  let cookieStamp = null; // çalışma kopyasının alındığı kaynak dosya sürümü
  let runNo = 0;

  /** Çalışma kopyasını hazırla (kaynak değiştiyse yenile); çerez yoksa null */
  function cookieJar() {
    if (!opts.cookies) return null;
    let st;
    try {
      st = fs.statSync(opts.cookies);
    } catch {
      cookieStamp = null;
      return null;
    }
    try {
      if (!cookieDir) cookieDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanki-cookies-'));
      const jar = path.join(cookieDir, 'cookies.txt');
      const stamp = st.mtimeMs + ':' + st.size;
      if (stamp !== cookieStamp || !fs.existsSync(jar)) {
        fs.writeFileSync(jar, fs.readFileSync(opts.cookies), { mode: 0o600 });
        cookieStamp = stamp;
        log('yt-dlp çerez dosyası kullanılıyor:', opts.cookies);
      }
      return jar;
    } catch (err) {
      log('yt-dlp çerez dosyası okunamadı:', err.message);
      return null;
    }
  }

  function run(args, timeoutMs = 30000, withCookies = false) {
    const jar = withCookies ? cookieJar() : null;
    const stamp = cookieStamp;
    let mine = null;
    if (jar) {
      mine = path.join(cookieDir, `run-${++runNo}.txt`);
      fs.copyFileSync(jar, mine);
    }
    const doneCookies = (ok) => {
      if (!mine) return;
      try {
        // Bu arada yeni bir çerez dosyası konduysa eskisiyle üzerine yazma
        if (ok && stamp === cookieStamp) fs.renameSync(mine, jar);
        else fs.rmSync(mine, { force: true });
      } catch (err) {
        log('yt-dlp çerezleri güncellenemedi:', err.message);
      }
    };
    return new Promise((resolve, reject) => {
      exec(bin, [...base, ...(mine ? ['--cookies', mine] : []), ...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        doneCookies(!err);
        if (err) {
          const msg = String(stderr || err.message || '').trim().split('\n').pop();
          return reject(Object.assign(new Error(msg || 'yt-dlp hatası'), { stderr: String(stderr || '') }));
        }
        resolve(String(stdout));
      });
    });
  }

  const errText = (err) => String((err && (err.stderr || err.message)) || '');
  // Yaş sınırı mesajı da "Sign in to confirm" diye başlar; önce o ayrılır
  const isAge = (err) => /confirm your age|age.?restricted|inappropriate for some users/i.test(errText(err));
  const isBot = (err) => !isAge(err) && /confirm you.{0,3}re not a bot|Sign in to confirm/i.test(errText(err));
  // "try again later" istek sınırıdır, video duruyor
  const isGone = (err) => !/try again later/i.test(errText(err)) && /Private video|unavailable|removed|does not exist|(?<!format is )not available/i.test(errText(err));
  /** Sorun videonun kendisinde mi (gizli, silinmiş, yaş sınırlı)? Değilse resmi oynatıcıda çalışabilir. */
  const videoFault = (err) => isAge(err) || isGone(err);

  // YouTube giriş isterse çereze geçilir; sonra bir süre doğrudan çerezle başlanır (her şarkıda boşa istek gitmesin)
  let cookiesFirstUntil = 0;

  /**
   * Video sorgusu. Hesap boşuna kullanılmasın diye önce çerezsiz denenir; YouTube giriş isterse bir kez de
   * çerezle. Bot engeli bazen geçicidir: çerez yoksa kısa bir bekleyişten sonra bir kez daha denenir.
   */
  async function runVideo(args) {
    const first = Date.now() < cookiesFirstUntil && !!cookieJar();
    try {
      return await run(args, 40000, first);
    } catch (err) {
      if (!isBot(err) && !isAge(err)) throw err;
      const second = !first && !!cookieJar();
      if (isAge(err) && !second) throw err;
      log(`yt-dlp: YouTube giriş istedi (${first ? 'çerezle' : 'çerezsiz'}), ${second ? 'çerezle' : 'çerezsiz'} yeniden deneniyor`);
      if (first) cookiesFirstUntil = 0;
      if (!first && !second) await new Promise((ok) => setTimeout(ok, opts.retryDelayMs ?? 2000));
      const out = await run(args, 40000, second);
      if (second && isBot(err)) cookiesFirstUntil = Date.now() + 30 * 60 * 1000;
      return out;
    }
  }

  /** yt-dlp hata metnini kullanıcıya anlaşılır hale getir */
  function explain(err) {
    const s = errText(err);
    const hasCookies = !!opts.cookies && fs.existsSync(opts.cookies);
    if (isAge(err))
      return hasCookies ? 'yaş sınırlı video (çerezin alındığı hesap bu videoyu açamıyor)' : 'yaş sınırlı video (sunucuya YouTube çerezi eklenirse çalışabilir)';
    if (isBot(err))
      return hasCookies
        ? 'YouTube sunucuyu bot sandı; sunucudaki YouTube çerezi geçersiz olmuş olabilir, yenilenmeli (bkz. DEPLOY.md)'
        : 'YouTube sunucuyu bot sandı; sunucuya YouTube çerezi eklenmeli (bkz. DEPLOY.md)';
    if (/Private video/i.test(s)) return 'gizli video';
    if (isGone(err)) return 'video kaldırılmış ya da bu bölgede yok';
    if (/timed out|ETIMEDOUT|killed/i.test(s)) return "YouTube'a ulaşılamadı (zaman aşımı)";
    return "sunucu şarkıyı YouTube'dan alamadı";
  }

  let availability = null;
  /** yt-dlp kurulu ve çalışıyor mu (sonuç önbellekte) */
  function available() {
    if (!availability) {
      availability = run(['--version'], 15000)
        .then((v) => {
          log('yt-dlp', v.trim());
          return true;
        })
        .catch((err) => {
          log('yt-dlp bulunamadı, gömülü oynatıcı kullanılacak:', err.message);
          return false;
        });
    }
    return availability;
  }

  /**
   * Link ya da şarkı adı → { id, title, author, duration }
   * Ses adresi de aynı istekten alınıp saklanır; YouTube'a şarkı başına tek sorgu gider.
   * @param {string} target  YouTube video kimliği ya da arama metni
   */
  async function info(target, isId) {
    const arg = isId ? 'https://www.youtube.com/watch?v=' + target : 'ytsearch1:' + target;
    const out = await runVideo(['-f', AUDIO_FORMAT, '-j', '--skip-download', arg]);
    const line = out.trim().split('\n').filter(Boolean)[0];
    if (!line) throw new Error('sonuç yok');
    const j = JSON.parse(line);
    if (!j.is_live) remember(j.id, j.ext, j.url, j.available_at);
    return {
      id: j.id,
      title: String(j.title || j.id).slice(0, 120),
      author: String(j.channel || j.uploader || '').slice(0, 60) || null,
      duration: Number(j.duration) > 0 ? Number(j.duration) : null,
      isLive: !!j.is_live,
    };
  }

  // Ses adresleri: kimlik → { url, mime, expires, readyAt }. Adresler ~6 saat geçerli ve sunucunun IP'sine bağlı.
  // readyAt: YouTube yeni alınan adresi birkaç saniye açmaz (403 döner); o ana kadar aynı adres tekrar denenir.
  const urls = new Map();
  const pending = new Map();

  /** Ses adresini sakla; geçerli bir YouTube ses adresi değilse null */
  function remember(id, ext, url, availableAt) {
    if (!url || !/^https:\/\/[^/]+\.googlevideo\.com\//.test(url)) return null;
    const exp = Number(new URL(url).searchParams.get('expire')) * 1000 || Date.now() + 3 * 3600 * 1000;
    const entry = { url, mime: ext === 'm4a' || ext === 'mp4' ? 'audio/mp4' : 'audio/webm', expires: exp, readyAt: Number(availableAt) * 1000 || 0 };
    urls.set(id, entry);
    if (urls.size > 300) urls.delete(urls.keys().next().value);
    return entry;
  }

  async function audioUrl(id, { fresh = false } = {}) {
    const hit = urls.get(id);
    if (!fresh && hit && hit.expires - Date.now() > 10 * 60 * 1000) return hit;
    if (pending.has(id)) return pending.get(id);
    const p = (async () => {
      const out = await runVideo(['-f', AUDIO_FORMAT, '--print', '%(ext)s', '--print', 'urls', '--print', '%(available_at)s', 'https://www.youtube.com/watch?v=' + id]);
      const [ext, url, availableAt] = out.trim().split('\n').map((s) => s.trim());
      const entry = remember(id, ext, url, availableAt);
      if (!entry) throw new Error('ses adresi alınamadı');
      return entry;
    })().finally(() => pending.delete(id));
    pending.set(id, p);
    return p;
  }

  /** Şarkı adıyla arama: ilk n sonuç (hızlı, sadece liste bilgisi) */
  async function search(q, n = 6) {
    const out = await run(['--flat-playlist', '-j', `ytsearch${n}:${q}`], 30000);
    return out
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          const j = JSON.parse(line);
          if (j.live_status === 'is_live' || j.live_status === 'is_upcoming') return null;
          return {
            id: j.id,
            title: String(j.title || j.id).slice(0, 120),
            author: String(j.channel || j.uploader || '').slice(0, 60) || null,
            duration: Number(j.duration) > 0 ? Number(j.duration) : null,
          };
        } catch {
          return null;
        }
      })
      .filter((x) => x && /^[A-Za-z0-9_-]{11}$/.test(x.id));
  }

  return { available, info, audioUrl, explain, search, videoFault };
}

/**
 * yt-dlp'yi düzenli güncelle (YouTube değiştikçe eski sürümler çalışmaz).
 * Açılıştan kısa süre sonra ve sonra her gün çalışır; hata olursa sadece loglanır.
 */
function startAutoUpdate({ pip, log = () => {}, firstDelayMs = 60 * 1000, intervalMs = 24 * 3600 * 1000 }) {
  const update = () =>
    execFile(pip, ['install', '-q', '--no-cache-dir', '-U', 'yt-dlp[default]'], { timeout: 5 * 60 * 1000, windowsHide: true }, (err, _out, stderr) => {
      if (err) log('yt-dlp güncellenemedi:', String(stderr || err.message).trim().split('\n').pop());
      else log('yt-dlp güncel');
    });
  const first = setTimeout(update, firstDelayMs);
  const every = setInterval(update, intervalMs);
  first.unref();
  every.unref();
}

module.exports = { createYtDlp, startAutoUpdate };
