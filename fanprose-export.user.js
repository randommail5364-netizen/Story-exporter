// ==UserScript==
// @name         FanProse Story Exporter
// @namespace    local.fanprose.exporter
// @version      0.6.0
// @updateURL    https://raw.githubusercontent.com/randommail5364-netizen/story-exporter/main/fanprose-export.user.js
// @downloadURL  https://raw.githubusercontent.com/randommail5364-netizen/story-exporter/main/fanprose-export.user.js
// @description  Export a FanProse story (all chapters) to one Markdown file, using your own browser session.
// @match        https://fanprose.com/*
// @match        https://www.fanprose.com/*
// @run-at       document-end
// @grant        none
// ==/UserScript==

(function () {
  'use strict';
  try { if (!sessionStorage.getItem('fpx')) { sessionStorage.setItem('fpx', '1'); alert('Exporter started'); } } catch (e) {}
  window.addEventListener('error', (e) => alert('Error: ' + e.message + ' (line ' + e.lineno + ')'));

  const DELAY_MIN = 1500, DELAY_MAX = 2800; // polite pause between chapter requests (ms)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = () => DELAY_MIN + Math.random() * (DELAY_MAX - DELAY_MIN);

  // ---------- UI ----------
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;right:8px;bottom:100px;z-index:2147483647;font:14px sans-serif;max-width:92vw;';
  const mkBtn = (t) => {
    const b = document.createElement('button');
    b.textContent = t;
    b.style.cssText = 'display:block;margin:4px 0 0 auto;padding:10px 14px;background:#222;color:#fff;border:1px solid #888;border-radius:8px;font-size:15px;';
    return b;
  };
  const exportBtn = mkBtn('Export Story');
  const diagBtn = mkBtn('Diagnose');
  const panel = document.createElement('div');
  panel.style.cssText = 'display:none;background:#fff;color:#000;border:2px solid #222;border-radius:8px;padding:8px;margin-bottom:4px;max-height:60vh;overflow:auto;';
  const logEl = document.createElement('pre');
  logEl.style.cssText = 'white-space:pre-wrap;word-break:break-word;margin:0;font:12px monospace;';
  const outArea = document.createElement('textarea');
  outArea.style.cssText = 'display:none;width:80vw;height:30vh;font:11px monospace;';
  const actions = document.createElement('div');
  panel.append(logEl, outArea, actions);
  box.append(panel, exportBtn, diagBtn);
  const mount = () => { if (!box.isConnected) (document.body || document.documentElement).appendChild(box); };
  mount(); setInterval(mount, 1000);

  const log = (m) => { panel.style.display = 'block'; logEl.textContent += m + '\n'; panel.scrollTop = panel.scrollHeight; };
  const setStatus = (m) => { panel.style.display = 'block'; const l = logEl.textContent.split('\n'); l[l.length - 1] === '' && l.pop(); const idx = l.findIndex((x) => x.startsWith('» ')); if (idx >= 0) l[idx] = '» ' + m; else l.push('» ' + m); logEl.textContent = l.join('\n') + '\n'; };
  const clearUI = () => { logEl.textContent = ''; actions.textContent = ''; outArea.style.display = 'none'; outArea.value = ''; };
  const addAction = (label, fn) => { const b = mkBtn(label); b.style.margin = '6px 6px 0 0'; b.style.display = 'inline-block'; b.onclick = fn; actions.appendChild(b); };

  // ---------- helpers ----------
  function storyPath() {
    const seg = location.pathname.split('/').filter(Boolean);
    return '/' + seg.slice(0, 2).join('/'); // /stories/<slug>
  }

  async function fetchDoc(url) {
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(url, { credentials: 'include', headers: { Accept: 'text/html' } });
      if (r.status === 429 || r.status === 403) {
        lastErr = new Error('HTTP ' + r.status + ' (site restriction / rate limit)');
        if (attempt === 0) { await sleep(8000); continue; }
        throw lastErr;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const html = await r.text();
      return new DOMParser().parseFromString(html, 'text/html');
    }
    throw lastErr;
  }

  // Load the chapter in a hidden same-origin frame so the page renders as it does for you (signed in),
  // then wait until the sign-in gate is gone and the paragraph count stops changing.
  function renderChapter(url, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;left:-9999px;width:800px;height:600px;';
      f.src = url;
      document.body.appendChild(f);
      const t0 = Date.now();
      let last = -1, stable = 0;
      const iv = setInterval(() => {
        try {
          const d = f.contentDocument;
          const timedOut = Date.now() - t0 > timeout;
          if (!d || !d.body || d.readyState === 'loading') {
            if (timedOut) { clearInterval(iv); f.remove(); reject(new Error('frame did not load')); }
            return;
          }
          const gate = !!d.querySelector('[class*="chapter-body-gate"]');
          const n = d.querySelectorAll('p').length;
          if (n === last && n > 3) stable++; else stable = 0;
          last = n;
          if ((!gate && stable >= 3) || timedOut) { clearInterval(iv); resolve({ doc: d, done: () => f.remove(), timedOut }); }
        } catch (e) { clearInterval(iv); f.remove(); reject(e); }
      }, 700);
    });
  }

  const NOISE_SEL = 'script,style,noscript,nav,header,footer,aside,form,iframe,button,svg,select,input,textarea,[role=navigation],[role=banner],[role=complementary],[aria-hidden=true]';
  const NOISE_RE = /(^|[-_\s])(ads?|advert\w*|sponsor\w*|comments?|disqus|sidebar|nav\w*|menu|share|social|footer|related|breadcrumbs?|pagination|cookie\w*|newsletter|toolbar|reactions?)([-_\s]|$)/i;

  function cleanDoc(doc) {
    const root = doc.body.cloneNode(true);
    root.querySelectorAll('script,style,noscript,svg,iframe,template').forEach((e) => e.remove());
    return root;
  }

  const INNER_NOISE = 'nav,footer,aside,form,button,select,input,textarea,[role=navigation],[role=complementary]';
  function pruneNoise(cont) {
    const total = pTotal(cont) || 1;
    const small = (e) => pTotal(e) < total * 0.3; // never remove something holding most of the story text
    cont.querySelectorAll(INNER_NOISE).forEach((e) => { if (e.isConnected && small(e)) e.remove(); });
    [...cont.querySelectorAll('[class],[id]')].forEach((e) => {
      if (!e.isConnected) return;
      const k = (e.getAttribute('class') || '') + ' ' + (e.id || '');
      if (NOISE_RE.test(k) && small(e)) e.remove();
    });
  }

  function pTotal(el) {
    let n = 0;
    el.querySelectorAll('p').forEach((p) => { n += p.textContent.trim().length; });
    return n;
  }

  function findContainer(root) {
    const els = [root, ...root.querySelectorAll('article,main,section,div')];
    let max = 0;
    const totals = els.map((e) => { const t = pTotal(e); if (t > max) max = t; return t; });
    if (max < 200) return root.querySelector('article,[itemprop=articleBody],main') || root;
    let best = null, bestSize = Infinity;
    els.forEach((e, i) => {
      if (totals[i] >= max * 0.9) {
        const size = e.getElementsByTagName('*').length;
        if (size < bestSize) { best = e; bestSize = size; }
      }
    });
    return best || root;
  }

  function inline(node) {
    let s = '';
    node.childNodes.forEach((c) => {
      if (c.nodeType === 3) s += c.textContent.replace(/\s+/g, ' ');
      else if (c.nodeType === 1) {
        const t = c.tagName;
        if (t === 'BR') s += '\n';
        else if (t === 'EM' || t === 'I') { const x = inline(c).trim(); s += x ? '*' + x + '*' : ''; }
        else if (t === 'STRONG' || t === 'B') { const x = inline(c).trim(); s += x ? '**' + x + '**' : ''; }
        else if (t === 'IMG') { /* skip */ }
        else s += inline(c);
      }
    });
    return s;
  }

  const BLOCK_DESC = 'p,hr,h1,h2,h3,h4,h5,h6,blockquote,ul,ol';
  function walk(el, out) {
    el.childNodes.forEach((c) => {
      if (c.nodeType === 3) { const t = c.textContent.replace(/\s+/g, ' ').trim(); if (t) out.push(t); return; }
      if (c.nodeType !== 1) return;
      const t = c.tagName;
      if (t === 'P') { const x = inline(c).replace(/[ \t]+\n/g, '\n').trim(); if (x) out.push(/^(#+|[*~•·\-\s]{3,})$/.test(x) ? '* * *' : x); }
      else if (/^H[1-6]$/.test(t)) { const x = inline(c).trim(); if (x) out.push('### ' + x); }
      else if (t === 'HR') out.push('---');
      else if (t === 'BLOCKQUOTE') { const x = inline(c).trim(); if (x) out.push(x.split('\n').map((l) => '> ' + l).join('\n')); }
      else if (t === 'UL' || t === 'OL') { c.querySelectorAll('li').forEach((li) => { const x = inline(li).trim(); if (x) out.push('- ' + x); }); }
      else if (c.querySelector(BLOCK_DESC)) walk(c, out);
      else { const x = inline(c).replace(/[ \t]+\n/g, '\n').trim(); if (x) out.push(x); }
    });
  }

  function extractChapter(doc, fallbackTitle) {
    const root = cleanDoc(doc);
    const cont = findContainer(root);
    pruneNoise(cont);
    let title = '';
    const h = cont.querySelector('h1,h2') || root.querySelector('h1');
    if (h) { title = h.textContent.trim(); if (cont.contains(h)) h.remove(); }
    if (!title) title = fallbackTitle || (doc.title || '').trim();
    const out = [];
    walk(cont, out);
    const body = out.join('\n\n');
    return { title, body, chars: body.length, pcount: cont.querySelectorAll('p').length, gated: !!doc.querySelector('[class*="chapter-body-gate"]') };
  }

  function findChapterLinks(doc, base) {
    const sp = storyPath();
    const seen = new Set(), list = [];
    doc.querySelectorAll('a[href]').forEach((a) => {
      let u;
      try { u = new URL(a.getAttribute('href'), base); } catch (e) { return; }
      if (u.origin !== location.origin) return;
      const p = u.pathname.replace(/\/+$/, '');
      if (!p.startsWith(sp + '/') || p === sp) return;
      if (seen.has(p)) return;
      seen.add(p);
      list.push({ url: u.origin + p, label: (a.textContent || '').replace(/\s+/g, ' ').trim() });
    });
    return list;
  }

  async function copyText(t, ta) {
    try { await navigator.clipboard.writeText(t); return true; } catch (e) { /* fall through */ }
    try { ta.style.display = 'block'; ta.focus(); ta.select(); ta.setSelectionRange(0, t.length); return document.execCommand('copy'); } catch (e) { return false; }
  }

  function download(name, text) {
    const blob = new Blob(['﻿' + text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000);
  }

  async function getIndexDoc() {
    const sp = storyPath();
    if (location.pathname.replace(/\/+$/, '') === sp) return document;
    return fetchDoc(location.origin + sp);
  }

  async function getChapter(url, label) {
    const doc = await fetchDoc(url);
    let ch = extractChapter(doc, label);
    if (ch.gated || ch.chars < 300) { // preview only, or rendered client-side: use the fully rendered page
      try {
        const { doc: d, done } = await renderChapter(url);
        try { const c2 = extractChapter(d, label); if (c2.chars >= ch.chars) ch = c2; } finally { done(); }
      } catch (e) { /* keep the static version; gate/short checks will flag it */ }
    }
    return ch;
  }

  // ---------- Export ----------
  let running = false;
  exportBtn.onclick = async () => {
    if (running) return;
    running = true; clearUI();
    try {
      if (!/^\/stories\/[^/]+/.test(location.pathname)) { log('Open the story page (https://fanprose.com/stories/eleven-to-one) first.'); return; }
      log('Finding chapters...');
      const idx = await getIndexDoc();
      const links = findChapterLinks(idx, location.href);
      log('Found ' + links.length + ' candidate chapter links (expected 18).');
      links.forEach((l, i) => log((i + 1) + '. ' + (l.label || '(no label)').slice(0, 60) + '  ' + new URL(l.url).pathname));
      if (!links.length) { log('No chapters found. Run Diagnose and send me the report.'); return; }
      if (!confirm('Found ' + links.length + ' links (expected 18). Check the list, then OK to start export, Cancel to stop.')) { log('Cancelled.'); return; }

      const storyTitle = (idx.querySelector('h1') || {}).textContent || document.title;
      const parts = [], failed = [], thin = [], gated = [];
      let abortGate = false;
      log('» starting');
      for (let i = 0; i < links.length; i++) {
        setStatus('Chapter ' + (i + 1) + '/' + links.length + ': ' + (links[i].label || links[i].url).slice(0, 40));
        try {
          const ch = await getChapter(links[i].url, links[i].label);
          if (ch.chars < 200) thin.push(i + 1);
          if (ch.gated) {
            gated.push(i + 1);
            if (i === 0) { abortGate = true; log('STOP: the site still shows the "Continue reading - Sign in" gate even after the page fully rendered. Open chapter 1 in this browser: if it also stops partway, your account is not allowed to read it yet (sign in again, check account/adult-content settings) and nothing can be exported. If chapter 1 reads fully there, send me a Diagnose report. Nothing was downloaded.'); break; }
          }
          parts.push('## ' + (ch.title || links[i].label || 'Chapter ' + (i + 1)) + '\n\n' + ch.body);
        } catch (e) {
          failed.push({ n: i + 1, url: links[i].url, err: e.message });
          parts.push('## Chapter ' + (i + 1) + ' [FAILED TO DOWNLOAD]\n\n' + links[i].url);
          if (/429|403/.test(e.message)) { log('Blocked by site (' + e.message + '). Stopping to respect restrictions.'); break; }
        }
        if (i < links.length - 1) await sleep(jitter());
      }
      if (abortGate) return;
      const md = '# ' + storyTitle.trim() + '\n\nSource: ' + location.origin + storyPath() + '\nExported: ' + new Date().toISOString() + '\nChapters: ' + links.length + '\n\n---\n\n' + parts.join('\n\n---\n\n') + '\n';
      const fname = storyPath().split('/').pop() + '.md';
      log('Done. ' + parts.length + '/' + links.length + ' chapters processed, ' + md.length + ' characters.');
      if (failed.length) log('FAILED: ' + failed.map((f) => '#' + f.n + ' (' + f.err + ')').join(', '));
      if (thin.length) log('SUSPICIOUSLY SHORT (check these): ' + thin.join(', '));
      if (gated.length) log('PREVIEW ONLY (sign-in gate shown - session may have expired): chapters ' + gated.join(', '));
      if (!failed.length && !thin.length && !gated.length) log('No failures detected.');
      download(fname, md);
      addAction('Download again', () => download(fname, md));
      addAction('Copy all text', async () => { outArea.style.display = 'block'; outArea.value = md; log((await copyText(md, outArea)) ? 'Copied to clipboard.' : 'Copy failed - long-press the box, Select all, Copy.'); });
    } catch (e) {
      log('Error: ' + e.message);
    } finally { running = false; }
  };

  // ---------- Diagnostic ----------
  diagBtn.onclick = async () => {
    if (running) return;
    running = true; clearUI();
    const R = [];
    try {
      R.push('URL: ' + location.href);
      R.push('Title: ' + document.title);
      R.push('Generator meta: ' + ((document.querySelector('meta[name=generator]') || {}).content || 'none'));
      R.push('Has __NEXT_DATA__: ' + !!document.getElementById('__NEXT_DATA__') + ' | astro-island: ' + !!document.querySelector('astro-island') + ' | JSON-LD: ' + document.querySelectorAll('script[type="application/ld+json"]').length);
      const idx = await getIndexDoc();
      const links = findChapterLinks(idx, location.href);
      R.push('Chapter-like links: ' + links.length);
      links.forEach((l, i) => R.push((i + 1) + '. [' + l.label.slice(0, 50) + '] ' + new URL(l.url).pathname));
      const allA = [...idx.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).filter((h) => h && !h.startsWith('#'));
      R.push('All distinct hrefs on index (' + new Set(allA).size + '), first 40:');
      [...new Set(allA)].slice(0, 40).forEach((h) => R.push('  ' + h.slice(0, 100)));
      if (links.length) {
        await sleep(1500);
        const d = await fetchDoc(links[0].url);
        R.push('--- First chapter (static HTML fetch): ' + links[0].url);
        R.push('p count: ' + d.querySelectorAll('p').length + ', body length: ' + d.body.textContent.length);
        const root = cleanDoc(d), cont = findContainer(root);
        const chain = []; let e = cont;
        while (e && e !== root && chain.length < 6) { chain.push(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\s+/).slice(0, 3).join('.') : '')); e = e.parentElement; }
        R.push('Chosen container (inner->outer): ' + chain.join(' < '));
        const ps = [...root.querySelectorAll('p')].sort((a, b) => b.textContent.length - a.textContent.length);
        if (ps[0]) { const c2 = []; let q = ps[0]; while (q && c2.length < 8) { c2.push(q.tagName.toLowerCase() + (q.id ? '#' + q.id : '') + (typeof q.className === 'string' && q.className ? '.' + q.className.trim().split(/\s+/).slice(0, 3).join('.') : '')); q = q.parentElement; } R.push('Longest <p> ancestors: ' + c2.join(' < ')); }
        R.push('Container p-text chars: ' + pTotal(cont) + ', total p-text: ' + pTotal(root));
        const raw = d.body;
        const desc = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).slice(0, 3).join('.') : '');
        R.push('Container <p> count: ' + cont.querySelectorAll('p').length + ' | data-attrs: ' + [...cont.attributes].map((a) => a.name + '=' + a.value.slice(0, 40)).join(' '));
        R.push('link rel=next/prev in head: ' + [...d.querySelectorAll('link[rel=next],link[rel=prev],link[rel=canonical]')].map((l) => l.rel + '=' + l.getAttribute('href')).join(', '));
        let anc = cont, depth = 0;
        while (anc && anc.parentElement && depth < 4) { let sib = anc.nextElementSibling; while (sib) { R.push('After ' + desc(anc) + ' -> sibling ' + desc(sib) + ' text:[' + sib.textContent.replace(/\s+/g, ' ').trim().slice(0, 90) + '] hrefs:' + [...sib.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).slice(0, 6).join(',')); sib = sib.nextElementSibling; } anc = anc.parentElement; depth++; }
        const ctl = [...raw.querySelectorAll('a,button,[role=button],input[type=button]')].filter((e) => /^(next|prev|previous|more|continue|load|show|read|page|\d+$)/i.test((e.textContent || '').trim()) || /page|more|load/i.test(e.getAttribute('href') || ''));
        R.push('Paging-like controls (' + ctl.length + '): ' + ctl.slice(0, 12).map((e) => desc(e) + '[' + e.textContent.trim().slice(0, 25) + '|' + (e.getAttribute('href') || '') + ']').join(' ; '));
        R.push('Elements with data-page/chunk/offset/cursor attrs: ' + [...raw.querySelectorAll('*')].filter((e) => [...e.attributes].some((a) => /page|chunk|offset|cursor|total|part/i.test(a.name))).slice(0, 8).map((e) => desc(e) + ' ' + [...e.attributes].filter((a) => /page|chunk|offset|cursor|total|part/i.test(a.name)).map((a) => a.name + '=' + a.value.slice(0, 30)).join(' ')).join(' ; '));
        R.push('JSON-LD: ' + [...d.querySelectorAll('script[type="application/ld+json"]')].map((j) => { try { const o = JSON.parse(j.textContent); const x = Array.isArray(o) ? o[0] : o; return JSON.stringify({ type: x['@type'], keys: Object.keys(x).join('/'), wordCount: x.wordCount, pages: x.numberOfPages, bodyLen: (x.articleBody || x.text || '').length }); } catch (e) { return 'unparsed'; } }).join(' || '));
        R.push('Inline script tags w/ "page" or "chapter" keywords: ' + [...d.querySelectorAll('script:not([src]):not([type="application/ld+json"])')].filter((x) => /nextPage|totalPages|pageCount|chunk|cursor|hasMore/i.test(x.textContent)).map((x) => (x.textContent.match(/.{0,50}(nextPage|totalPages|pageCount|chunk|cursor|hasMore).{0,70}/i) || [''])[0].replace(/\s+/g, ' ')).slice(0, 4).join(' || '));
        R.push('Sign-in gate present on chapter 1: ' + !!d.querySelector('[class*="chapter-body-gate"]') + ' | sign-in link visible: ' + !!d.querySelector('a[href^="/sign-in"]'));
        try {
          await sleep(1500);
          const rr = await renderChapter(links[0].url);
          const c2 = extractChapter(rr.doc, links[0].label);
          R.push('RENDERED chapter 1 in hidden frame: gate=' + c2.gated + ' timedOut=' + rr.timedOut + ' chars=' + c2.chars + ' p-count=' + c2.pcount + ' signed-in marker (/users/ link)=' + !!rr.doc.querySelector('a[href^="/users/"]') + ' sign-in link=' + !!rr.doc.querySelector('a[href^="/sign-in"]'));
          R.push('Rendered ends with: [' + c2.body.slice(-30).replace(/\n/g, '\\n') + '] ; separators(* * *)=' + (c2.body.match(/^\* \* \*$/gm) || []).length);
          rr.done();
        } catch (e) { R.push('Render test failed: ' + e.message); }
        const ch = extractChapter(d, links[0].label);
        R.push('Extracted title: ' + ch.title + ' | chars: ' + ch.chars);
        R.push('Text start: ' + ch.body.slice(0, 300).replace(/\n/g, '\\n'));
        R.push('Text end: ' + ch.body.slice(-300).replace(/\n/g, '\\n'));
        R.push('Separators seen (--- count): ' + (ch.body.match(/^---$/gm) || []).length);
        R.push('Headings in container: ' + [...cont.querySelectorAll('h1,h2,h3')].map((h) => h.tagName + ':' + h.textContent.trim().slice(0, 40)).join(' | '));
        R.push('Next/prev links: ' + [...d.querySelectorAll('a[rel=next],a[rel=prev]')].map((a) => a.rel + '=' + a.getAttribute('href')).join(', '));
      }
    } catch (e) { R.push('ERROR: ' + e.message); }
    const text = R.join('\n');
    log('Diagnostic complete. Tap "Select all + copy", then paste it to Claude.');
    outArea.style.display = 'block'; outArea.value = text;
    addAction('Select all + copy', async () => { outArea.focus(); outArea.select(); log((await copyText(text, outArea)) ? 'Copied to clipboard.' : 'Copy failed - long-press the box, Copy.'); });
    running = false;
  };
})();
