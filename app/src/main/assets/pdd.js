// ==UserScript==
// @name         ПДД-помощник для телефона (поиск ответа)
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Кнопка «ПДД» на сайте Экзамен-ПДД.рф: ответ по номеру билета/вопроса, по тексту или по фото вопроса.
// @match        *://xn----7sbnackuskv0m.xn--p1ai/*
// @match        *://*.xn----7sbnackuskv0m.xn--p1ai/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const DB_KEY = 'pdd_phone_db_v1';
    const CATEGORIES = ['abm'];            // для грузовых/автобусов: ['abm', 'cd']
    const CONCURRENCY = 4;

    let db = null;
    let loading = false;

    /* ---------- разбор страниц билетов ---------- */

    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NAV', 'HEADER', 'FOOTER', 'A', 'BUTTON', 'SELECT', 'OPTION', 'TABLE', 'TR', 'TD']);
    const CORRECT_TEXT_RE = /Верн(ый|о)\b|Правильн/i;
    const CORRECT_CLASS_RE = /correct|right|verny|verno|\btrue\b|success|\bok\b/i;
    const IMG_RE = /билет\s*(\d+)\s*вопрос\s*(\d+)/i;

    const classOf = (el) => { const c = el.className; return (c && c.toString) ? c.toString() : ''; };

    function isCorrectMarked(el) {
        if (CORRECT_TEXT_RE.test(el.textContent || '')) return true;
        if (CORRECT_CLASS_RE.test(classOf(el))) return true;
        return !!el.querySelector('[class*="correct" i],[class*="verny" i],[class*="verno" i],[class*="right" i]');
    }

    function cleanRaw(el) {
        return (el.textContent || '')
            .replace(/Верн(ый|о)\b/gi, '')
            .replace(/\s+/g, ' ')
            .replace(/^\s*\d+\s*[.)]\s*/, '')
            .trim();
    }

    function normalize(str) {
        return (str || '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
    }

    function tokens(s) {
        return new Set((s || '').split(' ').filter((w) => w.length > 3));
    }

    function findDocGroups(root) {
        const groups = [];
        for (const parent of root.querySelectorAll('*')) {
            if (SKIP_TAGS.has(parent.tagName)) continue;
            const kids = Array.from(parent.children);
            if (kids.length < 2 || kids.length > 9) continue;
            const tag = kids[0].tagName;
            if (SKIP_TAGS.has(tag) || tag === 'IMG' || tag === 'SVG') continue;
            if (!kids.every((k) => k.tagName === tag)) continue;
            if (!kids.every((k) => { const t = (k.textContent || '').trim(); return t.length >= 2 && t.length <= 700; })) continue;
            groups.push({ parent, members: kids });
        }
        return groups;
    }

    function ticketNumbersFor(group) {
        let node = group.parent;
        for (let i = 0; i < 8 && node; i++) {
            const found = new Map();
            node.querySelectorAll('img[alt]').forEach((im) => {
                const m = (im.alt || '').match(IMG_RE);
                if (m) found.set(m[1] + '-' + m[2], { t: +m[1], n: +m[2] });
            });
            if (found.size === 1) return Array.from(found.values())[0];
            if (found.size > 1) return null;
            node = node.parentElement;
        }
        return null;
    }

    function extractFromDoc(doc, ticketFromUrl) {
        const out = [];
        for (const g of findDocGroups(doc.body || doc)) {
            const marked = g.members.filter(isCorrectMarked);
            if (marked.length !== 1) continue;
            const raw = g.members.map(cleanRaw);
            const ci = g.members.indexOf(marked[0]);
            // первый элемент — сам вопрос, если он оканчивается на «?» или «:»
            const hasQ = /[?:]\s*$/.test(raw[0]) && ci !== 0;
            const qRaw = hasQ ? raw[0] : '';
            const options = hasQ ? raw.slice(1) : raw;
            const oi = hasQ ? ci - 1 : ci;
            if (!options.length || oi < 0) continue;
            const tn = ticketNumbersFor(g);
            out.push({
                t: tn ? tn.t : ticketFromUrl,
                n: tn ? tn.n : 0,
                q: qRaw,
                o: options,
                c: oi
            });
        }
        return out;
    }

    async function fetchDoc(url) {
        const resp = await fetch(url, { credentials: 'same-origin' });
        return new DOMParser().parseFromString(await resp.text(), 'text/html');
    }

    function prepare(list) {
        for (const e of list) e._t = tokens(normalize(e.q + ' ' + e.o.join(' ')));
        return list;
    }

    async function ensureDb(setStatus) {
        if (db || loading) return db;
        try {
            const cached = localStorage.getItem(DB_KEY);
            if (cached) {
                const parsed = JSON.parse(cached);
                if (parsed && parsed.length) { db = prepare(parsed); return db; }
            }
        } catch (_) { /* ignore */ }

        loading = true;
        try {
            const queue = [];
            for (const c of CATEGORIES) for (let i = 1; i <= 40; i++) queue.push({ url: `${location.origin}/bilety-pdd/${c}bilet${i}/`, t: i });
            const total = queue.length;
            const entries = [];
            const seen = new Set();
            let done = 0;
            async function worker() {
                while (queue.length) {
                    const { url, t } = queue.shift();
                    try {
                        const doc = await fetchDoc(url);
                        for (const e of extractFromDoc(doc, t)) {
                            const k = e.t + '-' + e.n + '-' + e.o.join('|') + '>' + e.c;
                            if (seen.has(k)) continue;
                            seen.add(k);
                            entries.push(e);
                        }
                    } catch (err) { console.warn('[ПДД] ошибка загрузки', url, err); }
                    done++;
                    setStatus(`Загружаю базу: ${done}/${total}`);
                }
            }
            await Promise.all(Array.from({ length: CONCURRENCY }, worker));
            if (entries.length) {
                try { localStorage.setItem(DB_KEY, JSON.stringify(entries)); } catch (_) { /* квота */ }
            }
            db = prepare(entries);
        } finally {
            loading = false;
        }
        return db;
    }

    /* ---------- поиск ---------- */

    function byNumber(t, n) {
        return db.filter((e) => e.t === t && e.n === n);
    }

    function searchText(query) {
        const qt = tokens(normalize(query));
        if (qt.size < 2) return [];
        const res = [];
        for (const e of db) {
            let inter = 0;
            for (const w of qt) if (e._t.has(w)) inter++;
            if (inter < 2) continue;
            const score = inter / Math.sqrt(qt.size * Math.max(1, e._t.size));
            res.push({ e, score });
        }
        res.sort((a, b) => b.score - a.score);
        return res.slice(0, 3);
    }

    /* ---------- интерфейс ---------- */

    const css = `
    #pddp-fab{position:fixed;right:14px;bottom:90px;z-index:2147483646;background:#15803d;color:#fff;font:bold 15px sans-serif;padding:12px 16px;border-radius:26px;box-shadow:0 3px 12px rgba(0,0,0,.4)}
    #pddp{position:fixed;inset:0;z-index:2147483647;background:#0f172a;color:#e5e7eb;font:16px/1.4 sans-serif;display:none;flex-direction:column}
    #pddp.open{display:flex}
    #pddp .top{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:#14532d;color:#fff;font-weight:bold}
    #pddp .tabs{display:flex}
    #pddp .tabs button{flex:1;padding:12px 4px;background:#1e293b;color:#cbd5e1;border:0;font-size:14px}
    #pddp .tabs button.on{background:#0f172a;color:#4ade80;border-bottom:3px solid #4ade80}
    #pddp .body{flex:1;overflow:auto;padding:14px}
    #pddp input,#pddp textarea{width:100%;box-sizing:border-box;padding:12px;font-size:18px;border-radius:10px;border:1px solid #475569;background:#1e293b;color:#fff}
    #pddp .row{display:flex;gap:10px;margin-bottom:12px}
    #pddp label{display:block;font-size:13px;color:#94a3b8;margin-bottom:4px}
    #pddp .go{width:100%;padding:14px;border:0;border-radius:10px;background:#16a34a;color:#fff;font-size:18px;font-weight:bold;margin-top:6px}
    #pddp .go.sec{background:#334155;margin-top:10px}
    #pddp .card{background:#1e293b;border-radius:12px;padding:12px;margin-top:14px}
    #pddp .big{font-size:26px;font-weight:bold;color:#4ade80;margin-bottom:8px}
    #pddp .q{font-weight:bold;margin-bottom:8px}
    #pddp .opt{padding:8px 10px;border-radius:8px;margin:5px 0;background:#334155}
    #pddp .opt.ok{background:#166534;border:2px solid #4ade80;color:#fff;font-weight:bold}
    #pddp .muted{color:#94a3b8;font-size:13px}
    #pddp .st{margin-top:10px;color:#fbbf24;font-size:14px}`;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    const fab = document.createElement('div');
    fab.id = 'pddp-fab';
    fab.textContent = 'ПДД';
    document.body.appendChild(fab);

    const root = document.createElement('div');
    root.id = 'pddp';
    root.innerHTML = `
      <div class="top"><span>ПДД-помощник</span><span id="pddp-x" style="font-size:22px;padding:0 6px">✕</span></div>
      <div class="tabs">
        <button data-tab="num" class="on">Билет / вопрос</button>
        <button data-tab="txt">Текст</button>
        <button data-tab="img">Фото</button>
      </div>
      <div class="body">
        <div id="pddp-status" class="st"></div>
        <div id="tab-num">
          <div class="row">
            <div style="flex:1"><label>Билет (1–40)</label><input id="pddp-t" type="number" inputmode="numeric" min="1" max="40"></div>
            <div style="flex:1"><label>Вопрос (1–20)</label><input id="pddp-n" type="number" inputmode="numeric" min="1" max="20"></div>
          </div>
          <button class="go" id="pddp-next">Далее</button>
        </div>
        <div id="tab-txt" style="display:none">
          <label>Вставьте или напишите вопрос (можно вместе с вариантами)</label>
          <textarea id="pddp-q" rows="5"></textarea>
          <button class="go" id="pddp-find">Найти ответ</button>
        </div>
        <div id="tab-img" style="display:none">
          <label>Сфотографируйте вопрос (текст крупно, без бликов)</label>
          <input id="pddp-file" type="file" accept="image/*" capture="environment">
          <textarea id="pddp-ocr" rows="4" style="margin-top:10px" placeholder="Здесь появится распознанный текст — его можно поправить"></textarea>
          <button class="go sec" id="pddp-find2">Найти по тексту</button>
        </div>
        <div id="pddp-result"></div>
      </div>`;
    document.body.appendChild(root);

    const $ = (id) => root.querySelector(id);
    const setStatus = (s) => { $('#pddp-status').textContent = s || ''; };

    fab.addEventListener('click', async () => {
        root.classList.add('open');
        if (!db) {
            setStatus('Загружаю базу ответов…');
            try { await ensureDb(setStatus); } catch (err) { setStatus('Ошибка загрузки: ' + err); return; }
            setStatus(db && db.length ? `База готова: ${db.length} вопросов` : 'База пуста — откройте сайт без VPN и попробуйте ещё раз');
        }
    });
    $('#pddp-x').addEventListener('click', () => root.classList.remove('open'));

    root.querySelectorAll('.tabs button').forEach((b) => {
        b.addEventListener('click', () => {
            root.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
            for (const t of ['num', 'txt', 'img']) $('#tab-' + t).style.display = (b.dataset.tab === t) ? '' : 'none';
            $('#pddp-result').innerHTML = '';
        });
    });

    function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

    function cardHtml(e, title) {
        const opts = e.o.map((o, i) => `<div class="opt${i === e.c ? ' ok' : ''}">${i + 1}. ${esc(o)}${i === e.c ? ' ✔' : ''}</div>`).join('');
        return `<div class="card">
            ${title ? `<div class="muted">${esc(title)}</div>` : ''}
            <div class="big">Ответ: ${e.c + 1}</div>
            ${e.q ? `<div class="q">${esc(e.q)}</div>` : '<div class="muted">(текст вопроса не определён)</div>'}
            ${opts}</div>`;
    }

    function showNumber() {
        const t = +$('#pddp-t').value, n = +$('#pddp-n').value;
        const out = $('#pddp-result');
        if (!db) { out.innerHTML = '<div class="card">База ещё не загружена.</div>'; return; }
        if (!(t >= 1 && t <= 40 && n >= 1 && n <= 20)) { out.innerHTML = '<div class="card">Введите билет 1–40 и вопрос 1–20.</div>'; return; }
        const list = byNumber(t, n);
        if (!list.length) {
            out.innerHTML = `<div class="card">Билет ${t}, вопрос ${n}: в базе нет (у некоторых вопросов нет номера). Попробуйте вкладку «Текст» или «Фото».</div>`;
            return;
        }
        out.innerHTML = list.map((e, i) => cardHtml(e, `Билет ${t}, вопрос ${n}` + (list.length > 1 ? ` (вариант ${i + 1})` : ''))).join('');
        // «Далее» — подготовить следующий вопрос
        if (n < 20) $('#pddp-n').value = n + 1;
        else if (t < 40) { $('#pddp-t').value = t + 1; $('#pddp-n').value = 1; }
    }

    function showText(query) {
        const out = $('#pddp-result');
        if (!db) { out.innerHTML = '<div class="card">База ещё не загружена.</div>'; return; }
        const res = searchText(query);
        if (!res.length) { out.innerHTML = '<div class="card">Не нашёл. Добавьте больше слов вопроса.</div>'; return; }
        out.innerHTML = res.map((r, i) => cardHtml(r.e, `Совпадение ${Math.round(r.score * 100)}%` + (r.e.n ? ` · билет ${r.e.t}, вопрос ${r.e.n}` : ''))).join('');
    }

    $('#pddp-next').addEventListener('click', showNumber);
    $('#pddp-find').addEventListener('click', () => showText($('#pddp-q').value));
    $('#pddp-find2').addEventListener('click', () => showText($('#pddp-ocr').value));

    /* ---------- фото → текст (OCR) ---------- */

    function loadTesseract() {
        return new Promise((resolve, reject) => {
            if (window.Tesseract) return resolve(window.Tesseract);
            const s = document.createElement('script');
            s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
            s.onload = () => resolve(window.Tesseract);
            s.onerror = () => reject(new Error('не удалось загрузить модуль распознавания (нужен интернет)'));
            document.head.appendChild(s);
        });
    }

    function fileToCanvas(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                const max = 1600;
                const k = Math.min(1, max / Math.max(img.width, img.height));
                const c = document.createElement('canvas');
                c.width = Math.round(img.width * k);
                c.height = Math.round(img.height * k);
                const ctx = c.getContext('2d');
                ctx.drawImage(img, 0, 0, c.width, c.height);
                URL.revokeObjectURL(url);
                resolve(c);
            };
            img.onerror = () => reject(new Error('не удалось открыть фото'));
            img.src = url;
        });
    }

    $('#pddp-file').addEventListener('change', async (ev) => {
        const file = ev.target.files && ev.target.files[0];
        if (!file) return;
        try {
            setStatus('Готовлю фото…');
            const canvas = await fileToCanvas(file);
            setStatus('Загружаю модуль распознавания (первый раз ~10–20 сек)…');
            const T = await loadTesseract();
            const res = await T.recognize(canvas, 'rus', {
                logger: (m) => { if (m.status) setStatus(`Распознаю: ${m.status} ${m.progress ? Math.round(m.progress * 100) + '%' : ''}`); }
            });
            const text = (res && res.data && res.data.text || '').replace(/\s+/g, ' ').trim();
            $('#pddp-ocr').value = text;
            setStatus(text ? 'Текст распознан' : 'Текст не распознан — сфотографируйте крупнее');
            if (text) showText(text);
        } catch (err) {
            setStatus('Ошибка: ' + (err && err.message || err));
        }
    });
})();
