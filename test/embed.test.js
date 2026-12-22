'use strict';
// YouTube sunucuyu engelleyince (yt-dlp "bot" hatası) şarkı hata vermemeli: herkesin tarayıcısında resmi
// YouTube oynatıcısıyla çalmalı. yt-dlp taklit edilir; oynatıcı gerçektir (YouTube'a erişilemiyorsa atlanır).
const test = require('node:test');
const assert = require('node:assert');
const { chromium } = require('playwright');
const { createServer } = require('../server');

const LONG = 'aqz-KE-bpKQ'; // Big Buck Bunny
const botError = () => Object.assign(new Error('Sign in to confirm you’re not a bot'), { stderr: 'Sign in to confirm you’re not a bot' });

test('sunucu engellenince şarkı resmi oynatıcıyla çalar', { timeout: 120000 }, async (t) => {
  const ok = await fetch('https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=' + LONG, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
  if (!ok) return t.skip('YouTube erişilemiyor');

  let infoWorks = false;
  const ytdlp = {
    available: async () => true,
    explain: () => 'bot',
    videoFault: () => false,
    info: async (x) => {
      if (!infoWorks) throw botError();
      return { id: LONG, title: 'Bunny', author: null, duration: 634 };
    },
    audioUrl: async () => {
      throw botError();
    },
    search: async () => [{ id: LONG, title: 'Aramadan gelen', author: 'x', duration: 634 }],
  };
  const srv = createServer({ quiet: true, env: {}, ytdlp });
  await new Promise((r) => srv.server.listen(0, r));
  const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  t.after(async () => {
    await browser.close().catch(() => {});
    await srv.close();
  });
  const pages = [];
  for (const name of ['Ahri', 'Brand']) {
    const page = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
    await page.goto(`http://localhost:${srv.server.address().port}/r/embed`);
    await page.fill('#name-input', name);
    await page.click('#join-btn');
    await page.waitForSelector('#room-view:not([hidden])');
    pages.push(page);
  }
  const plays = (page, title) =>
    page.waitForFunction(
      (title) => {
        const { music, player } = window.__rv;
        const c = music.current;
        return c && c.embed && c.title.includes(title) && player && player.kind === 'yt' && player.state() === 'playing' && player.time() > 1;
      },
      title,
      { timeout: 30000 }
    );
  const add = async (text) => {
    await pages[0].evaluate(() => (window.__rv.music.current = null));
    await pages[0].evaluate((url) => window.__rv.ws.send(JSON.stringify({ t: 'music-add', url })), text);
  };
  const skip = () => pages[0].evaluate(() => window.__rv.ws.send(JSON.stringify({ t: 'music-skip' })));

  // Link: bilgi oEmbed'den gelir
  await add('https://youtu.be/' + LONG);
  await Promise.all(pages.map((p) => plays(p, 'Bunny')));
  // Şarkı adı: arama listesinden
  await skip();
  await add('tavşan');
  await Promise.all(pages.map((p) => plays(p, 'Aramadan')));
  // Bilgi alındı ama ses alınamadı: çalarken geçiş
  await skip();
  infoWorks = true;
  await add('https://youtu.be/' + LONG);
  await Promise.all(pages.map((p) => plays(p, 'Bunny')));

  for (const p of pages) {
    const chat = await p.textContent('#chat-log');
    assert.doesNotMatch(chat, /alınamadı|Oynatılamadı|çalınamadı/);
    assert.equal(await p.evaluate(() => window.__rv.music.queue.length), 0);
  }
  if (process.env.SHOT) await pages[0].screenshot({ path: process.env.SHOT });
});
