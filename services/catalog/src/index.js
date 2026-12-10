// Сервис каталога: шаблоны, сборка приглашения из шаблона, музыка, медиа, шрифты, превью.
// Ни о каких других сервисах не знает. Данные — папка content/ (только чтение).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { env, json, send, notFound, readJson, sendFile, inside, HttpError, createService, TYPES } = require('../lib/http');
const T = require('./templates');

const CONTENT = path.resolve(env('CONTENT_DIR', path.join(__dirname, '..', 'content')));
// all — все шаблоны (архив + свои), catalog — те, что видны в каталоге (главная, посадочные, sitemap)
let all = [], catalog = [];
const cache = new Map();
// цена шаблона: PRICE — для всех (в тенге), content/prices.json { "<id>": цена } — исключения
const PRICE = Number(env('PRICE', 3500)), CURRENCY = env('CURRENCY', 'KZT');
let prices = {};
const price = id => { const p = Number(prices[id]); return Number.isFinite(p) && p >= 0 ? p : PRICE; };
let music = null, extraMusic = [];
// своя музыка сверх песен из шаблонов: content/music.json { "tracks": [{ "url": "/media/ab/….mp3", "title": "Исполнитель — Песня" }] }
// и content/music-<N>.json из следующих архивов (каждый архив добавляет свой файл списка, ничего не перезаписывая)
// (приходит вместе с файлами отдельным архивом, см. tools/fetch-content.js --extra: песни не кладём в публичный git)
const MUSIC_URL = /^\/media\/[0-9a-f]{2}\/[0-9a-f]+\.(mp3|m4a|ogg|wav)$/i;   // как проверяет поле music в templates.js
// исправления шаблонов и шрифтов храним в git (content/ — архив из Google Drive, его не правим):
//   fixes/templates.json — { templates: { "<id>": [{ id | type, text?, set: { "data.mainColor": "#fff", "size.height": 400 } }] } }
//   fixes/fonts.css      — дописывается к content/fonts.css (казахские буквы из шрифтов, где они нарисованы неверно)
//   fixes/custom.json    — заказные копии шаблонов: { templates: { "<новый id>": { base: 150, set: [ …как в templates.json… ] } } };
//                          в каталоге не видны, открываются по номеру; картинки — только из content/media
const FIXES = path.join(__dirname, '..', 'fixes');
let fixes = {}, custom = {};
// свои шаблоны (рисуем сами, права наши — лежат в git): own/catalog.json — карточки каталога, own/templates/<id>.json,
// own/media/* (адрес /media/own/…), own/previews/<id>.webp; собираются скриптом own/build.js
const OWN = path.join(__dirname, '..', 'own');

function load() {
  const f = path.join(CONTENT, 'templates.json');
  const archive = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : [];
  const of = path.join(OWN, 'catalog.json');
  const ownCards = fs.existsSync(of) ? JSON.parse(fs.readFileSync(of, 'utf8')) : [];
  const known = new Set(archive.map(t => t.id));
  all = archive.concat(ownCards.filter(t => !known.has(t.id)));   // свои — в конце каталога
  // Шаблоны архива (content/templates.json) в каталоге скрыты: показываем только свои (own/).
  // По номеру архивные открываются как раньше — на них живут уже опубликованные приглашения и черновики клиентов.
  // Вернуть их в каталог: SHOW_ARCHIVE=1
  const ownIds = new Set(ownCards.map(t => t.id));
  catalog = env('SHOW_ARCHIVE', '') === '1' ? all : all.filter(t => ownIds.has(t.id));
  const pf = path.join(CONTENT, 'prices.json');
  prices = fs.existsSync(pf) ? JSON.parse(fs.readFileSync(pf, 'utf8')) : {};
  const ff = path.join(FIXES, 'templates.json');
  fixes = fs.existsSync(ff) ? JSON.parse(fs.readFileSync(ff, 'utf8')).templates || {} : {};
  const cf = path.join(FIXES, 'custom.json');
  custom = fs.existsSync(cf) ? JSON.parse(fs.readFileSync(cf, 'utf8')).templates || {} : {};
  // новые части — первыми: music-3.json, music-2.json, затем music.json
  const parts = fs.existsSync(CONTENT) ? fs.readdirSync(CONTENT).filter(f => /^music(-\d+)?\.json$/.test(f))
    .sort((a, b) => (Number((b.match(/-(\d+)/) || [])[1]) || 1) - (Number((a.match(/-(\d+)/) || [])[1]) || 1)) : [];
  extraMusic = parts.flatMap(f => { try { return JSON.parse(fs.readFileSync(path.join(CONTENT, f), 'utf8')).tracks || []; } catch { return []; } });
  cache.clear();
  lights.clear();
  music = null;
  console.log(`[catalog] шаблонов: ${all.length}, в каталоге: ${catalog.length}`);
}
function template(id) {
  id = Number(id);
  if (!Number.isInteger(id)) return null;
  if (!cache.has(id)) {
    const own = custom[id];
    if (own) {
      const base = own.base !== id && template(own.base);
      if (!base) return null;
      // sample — свой пример для демо (имя, текст), если общий для вида праздника не подходит
      cache.set(id, patch({ ...structuredClone(base), id, ...(own.sample ? { sample: own.sample } : {}) }, own.set || []));
    } else {
      const f = [path.join(OWN, 'templates', `${id}.json`), path.join(CONTENT, 'templates', `${id}.json`)].find(x => fs.existsSync(x));
      if (!f) return null;
      cache.set(id, patch(JSON.parse(fs.readFileSync(f, 'utf8'))));
    }
  }
  return cache.get(id);
}
// компонент выбирается по id или по типу (+ точному тексту); set — значения по путям «data.x», «position.y»…;
// remove: true — убрать компонент. { block: N, height: px } — новая высота блока N: позиции (в % высоты блока)
// пересчитываются, всё остаётся на своих местах — так обрезают пустой низ после убранного
function patch(tpl, list = fixes[tpl.id] || []) {
  for (const f of list) {
    if (f.block != null) { resizeBlock(tpl, f); continue; }
    let hit = 0;
    for (const b of tpl.blocks || []) b.components = (b.components || []).filter(c => {
      if (f.id ? c.id !== f.id : c.type !== f.type) return true;
      if (f.text != null && String((c.data && (c.data.text ?? c.data.content)) || '').trim() !== f.text) return true;
      hit++;
      if (f.remove) return false;
      for (const [k, v] of Object.entries(f.set || {})) {
        const keys = k.split('.');
        let o = c;
        for (const key of keys.slice(0, -1)) o = o[key] ??= {};
        o[keys.at(-1)] = v;
      }
      return true;
    });
    if (!hit) console.warn(`[catalog] исправление шаблона #${tpl.id} ни к чему не подошло: ${JSON.stringify(f)}`);
  }
  return tpl;
}
function resizeBlock(tpl, f) {
  const b = (tpl.blocks || [])[f.block];
  const old = b && parseFloat((b.style || {}).height);
  // { block, insert: px, at: px } — вставить пустую полосу: всё, что ниже at (по центру компонента), опускается
  // на insert px, блок становится выше; то, что выше, остаётся на месте
  if (f.insert != null) {
    const d = Number(f.insert), at = Number(f.at);
    if (!old || !(d > 0) || !(at >= 0)) return console.warn(`[catalog] полоса в шаблон #${tpl.id} не вставлена: ${JSON.stringify(f)}`);
    for (const c of b.components || []) {
      const y = c.position.y * old / 100;
      c.position.y = +((y > at ? y + d : y) / (old + d) * 100).toFixed(4);
    }
    b.style.height = (old + d) + 'px';
    return;
  }
  const h = Number(f.height);
  if (!old || !(h > 0)) return console.warn(`[catalog] высота блока шаблона #${tpl.id} не изменена: ${JSON.stringify(f)}`);
  for (const c of b.components || []) c.position.y = +(c.position.y * old / h).toFixed(4);
  b.style.height = h + 'px';
}
const need = id => { const t = template(id); if (!t) throw new HttpError(404, 'Шаблон не найден'); return t; };
// Тяжёлые анимации (lottie) — отдельными файлами: вшитые в страницу, они раздували её до 2,6 МБ, причём одна и та же
// анимация повторялась по 2–4 раза. light() — копия шаблона, где вместо data.animationData стоит
// data.animationUrl = /media/anim/<id>-<хеш>.json: одинаковые качаются один раз и остаются в кеше браузера.
const ANIM_MIN = 10000;   // мельче — выгоднее оставить в странице
const lights = new Map();
function light(tpl) {
  if (!lights.has(tpl.id)) {
    const anims = new Map();
    const blocks = (tpl.blocks || []).map(b => ({ ...b, components: (b.components || []).map(c => {
      const a = c.type === 'lottie' && c.data && c.data.animationData;
      if (!a || typeof a !== 'object') return c;
      const body = JSON.stringify(a);
      if (body.length < ANIM_MIN) return c;
      const hash = crypto.createHash('sha1').update(body).digest('hex').slice(0, 16);
      anims.set(hash, body);
      const { animationData, ...data } = c.data;
      return { ...c, data: { ...data, animationUrl: `/media/anim/${tpl.id}-${hash}.json` } };
    }) }));
    lights.set(tpl.id, { tpl: { ...tpl, blocks }, anims });
  }
  return lights.get(tpl.id);
}
const preview = id => [CONTENT, OWN].some(d => fs.existsSync(path.join(d, 'previews', `${id}.webp`))) ? `/previews/${id}.webp` : null;

// названия треков из тегов mp3 (если есть)
function mp3Title(file) {
  try {
    const b = fs.readFileSync(file).subarray(0, 65536);
    if (b.toString('latin1', 0, 3) !== 'ID3') return null;
    const ver = b[3];
    const size = (b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9];
    const tags = {};
    for (let pos = 10; pos + 10 < Math.min(10 + size, b.length);) {
      const id = b.toString('latin1', pos, pos + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const len = ver >= 4 ? (b[pos + 4] << 21) | (b[pos + 5] << 14) | (b[pos + 6] << 7) | b[pos + 7] : b.readUInt32BE(pos + 4);
      if (id === 'TIT2' || id === 'TPE1') {
        let data = b.subarray(pos + 11, pos + 10 + len);
        const enc = b[pos + 10];
        let s;
        if (enc === 1 || enc === 2) {
          const be = enc === 2 || (data[0] === 0xfe && data[1] === 0xff);
          if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) data = data.subarray(2);
          s = new TextDecoder(be ? 'utf-16be' : 'utf-16le').decode(data);
        } else if (enc === 3) s = data.toString('utf8');
        else s = new TextDecoder(data.some(x => x >= 0xc0) ? 'windows-1251' : 'latin1').decode(data);   // старые теги часто в cp1251
        // теги, когда-то перекодированные из cp1251 как latin1 («Øîïåí» вместо «Шопен»), — обратно
        if (/[À-ÿ]{3}/.test(s) && !/[Ѐ-ӿ]/.test(s) && [...s].every(ch => ch.charCodeAt(0) < 256))
          s = new TextDecoder('windows-1251').decode(Buffer.from(s, 'latin1'));
        tags[id] = s.replace(/\u0000|﻿|￾/g, '').replace(/\s*[\[(](sefon|muzzonas|lmusic|agugai|kztrack|muzdown)[^\])]*[\])]/ig, '').trim();
      }
      pos += 10 + len;
    }
    return [tags.TPE1, tags.TIT2].filter(Boolean).join(' — ') || null;
  } catch { return null; }
}
function musicLibrary() {
  if (music) return music;
  const set = new Set();
  // по всем шаблонам, а не только видимым: номера «Әуен N» и музыка в уже созданных приглашениях не меняются
  for (const t of all) { const tpl = template(t.id); if (tpl) T.templateMusic(tpl).forEach(u => set.add(u)); }
  const own = extraMusic.filter(t => t && MUSIC_URL.test(t.url) && fs.existsSync(path.join(CONTENT, t.url)))
    .map(t => ({ url: t.url, title: String(t.title || '').trim() || mp3Title(path.join(CONTENT, t.url)) || 'Әуен' }));
  const ownUrls = new Set(own.map(t => t.url));
  // своя музыка — первой; номер «Әуен N» у песен из шаблонов не меняется
  music = own.concat([...set].filter(u => fs.existsSync(path.join(CONTENT, u))).map((url, i) => ({ url, title: mp3Title(path.join(CONTENT, url)) || `Әуен ${i + 1}` })).filter(t => !ownUrls.has(t.url)));
  return music;
}

load();
// кеш в браузере — Cache-Control из sendFile (lib/http.js): 'long' — медиа и шрифты (30 дней: адреса с хешем
// содержимого, меняются только с новым архивом), 'day' — превью (сутки: перерисовываются при исправлении шаблона)
const file = (req, res, f, cache) => f ? sendFile(req, res, f, { cache }) : notFound(res);
const files = (dir, cache) => (req, res, { params }) => file(req, res, inside(path.join(CONTENT, dir), params.rest), cache);
// /media/own/… — из own/media; /previews/… — из content, иначе из own/previews
const media = (req, res, { params }) => params.rest.startsWith('own/')
  ? file(req, res, inside(path.join(OWN, 'media'), params.rest.slice(4)), 'long')
  : files('media', 'long')(req, res, { params });
// заказная копия (fixes/custom.json) своего превью не имеет — отдаём превью исходного шаблона (картинка ссылки в WhatsApp)
const previews = (req, res, { params }) => {
  const find = name => [CONTENT, OWN].map(d => inside(path.join(d, 'previews'), name)).find(f => f && fs.existsSync(f));
  const m = params.rest.match(/^(\d+)(\.[a-z]+)$/);
  const base = m && custom[m[1]] && custom[m[1]].base;
  return file(req, res, find(params.rest) || (base && find(base + m[2])) || inside(path.join(OWN, 'previews'), params.rest), 'day');
};

createService('catalog', [
  ['GET', '/api/templates', (req, res) => json(res, 200, catalog.map(t => ({ ...t, preview: preview(t.id), price: price(t.id), currency: CURRENCY })))],

  ['GET', '/api/templates/:id', (req, res, { params }) => {
    const tpl = need(params.id);
    json(res, 200, { id: tpl.id, category: tpl.category, lang: tpl.lang, tokens: T.tokensOf(tpl), sample: T.sampleFields(tpl), default_text: T.defaultText(tpl), music: T.templateMusic(tpl), preview: preview(tpl.id), price: price(tpl.id), currency: CURRENCY });
  }],

  // собрать приглашение: { fields } → данные для страницы; { sample: true } — с примером; { raw: true } — как есть;
  // { animations: 'url' } — тяжёлые анимации ссылками (data.animationUrl), иначе вшиты (data.animationData)
  ['POST', '/api/templates/:id/render', async (req, res, { params }) => {
    const tpl = need(params.id);
    const b = await readJson(req);
    json(res, 200, T.render(b.animations === 'url' ? light(tpl).tpl : tpl, b.sample ? T.sampleFields(tpl) : b.fields || {}, { raw: !!b.raw }));
  }],

  ['GET', '/api/music', (req, res) => json(res, 200, musicLibrary())],
  ['GET', '/fonts.css', (req, res) => {
    const f = path.join(CONTENT, 'fonts.css');
    if (!fs.existsSync(f)) return notFound(res);
    // шрифты архива + исправления (fixes/) + шрифты своих шаблонов (own/)
    const body = [f, path.join(FIXES, 'fonts.css'), path.join(OWN, 'fonts.css')].filter(x => fs.existsSync(x)).map(x => fs.readFileSync(x, 'utf8')).join('\n');
    // сутки в кэше, затем браузер сверяется по ETag (не изменился — короткий ответ 304): исправления шрифтов
    // видны не позже чем через день; страницы подключают /fonts.css?v=N — новый номер обновляет сразу
    const etag = '"' + require('crypto').createHash('sha1').update(body).digest('hex').slice(0, 16) + '"';
    const headers = { 'Cache-Control': 'public, max-age=86400', ETag: etag };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    send(res, 200, TYPES['.css'], body, headers);
  }],
  // хеш содержимого в адресе — кешируется на год; шаблон изменился — старый адрес 404, страница уже даёт новый
  ['GET', '/media/anim/:file', (req, res, { params }) => {
    const m = /^(\d+)-([0-9a-f]{16})\.json$/.exec(params.file);
    const body = m && light(need(m[1])).anims.get(m[2]);
    if (!body) return notFound(res);
    send(res, 200, TYPES['.json'], body, { 'Cache-Control': 'public, max-age=31536000, immutable' });
  }],
  ['GET', '/media/*', media],
  ['GET', '/fonts/*', (req, res, { params }) => params.rest.startsWith('own/')
    ? file(req, res, inside(path.join(OWN, 'fonts'), params.rest.slice(4)), 'long') : files('fonts', 'long')(req, res, { params })],
  ['GET', '/previews/*', previews],
  // перечитать content/ после обновления шаблонов (шлюз /_internal наружу не пускает)
  ['POST', '/_internal/reload', (req, res) => { load(); json(res, 200, { templates: catalog.length }); }],
]);
