// popup.js (v3): runs the scanner in every frame. Each frame asks its parent frame
// what covers it (the scanner handles that between frames), and the popup reports
// any frame it could not scan.

const $ = id => document.getElementById(id);
let tabId = null;
let pageUrl = '';
let items = [];
let hiddenCount = 0;
let hiddenList = [];   // v4.0.4: skipped text with reasons, listed in the copied report
let frameAudit = null; // v4.0.5: iframe sandbox and per-frame scan status
let frameSummary = []; // v4.0.8: per-frame counts, so iframe content is visibly reached
let findText = '';     // v4.0.8: text search, lowercased
let unscanned = [];    // v4.0.11: frames that did not answer the scanner, with the reason

// v4.0.8: text search applies to checked items and to not-checked items alike.
function matchesFind(text) {
  return !findText || (text || '').toLowerCase().includes(findText);
}

// v4.0.5: list every iframe on the top page with its sandbox attribute, and which frames were scanned.
// The top page's DOM is readable even when an iframe's content is cross-origin, so the sandbox can be read here.
async function auditFrames(scannedIds, all) {
  const [top] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => [...document.querySelectorAll('iframe')].map(i => ({ src: i.src, sandbox: i.getAttribute('sandbox') }))
  });
  const iframes = (top && top.result) || [];
  const blocked = iframes.filter(i => i.sandbox !== null && !/\ballow-scripts\b/.test(i.sandbox));
  return {
    iframeCount: iframes.length,
    blocked,
    frames: all.map(f => ({ url: f.url, scanned: scannedIds.has(f.frameId) }))
  };
}
const RANK = { fail: 0, review: 1, covered: 2, pass: 3 };
// The on-screen check reads pixels from a screenshot, so it covers the top page only.

function setStatus(text) { $('status').textContent = text; }

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active tab found.');
  return tab;
}

// Returns [{frameId, result}] for every frame where the function ran and returned something.
async function runInAllFrames(fn, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: fn,
    args
  });
  return results.filter(r => r.result !== undefined && r.result !== null)
    .map(r => ({ frameId: r.frameId, result: r.result }));
}

async function ensureScanner() {
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['scanner.js'] });
}

// v4.0.11: ask every frame to scan itself by message. frame-agent.js in each frame answers.
// Frames that do not answer (no content script yet, or sandboxed) get one direct injection.
// Every frame is found through webNavigation, so nested iframes are included.
async function scanAllFrames() {
  const frameList = await chrome.webNavigation.getAllFrames({ tabId });
  const out = [];
  unscanned = [];
  for (const f of frameList) {
    if (!f.url || f.url.startsWith('about:blank')) continue;
    const reply = await chrome.tabs.sendMessage(tabId, { type: 'contrastScanFrame' }, { frameId: f.frameId })
      .catch(err => ({ error: String((err && err.message) || err) }));
    if (reply && reply.result) { out.push({ frameId: f.frameId, result: reply.result }); continue; }

    const retry = await scanOneFrame(f.frameId).catch(err => ({ error: String((err && err.message) || err) }));
    if (retry.result) { out.push({ frameId: f.frameId, result: retry.result }); continue; }

    unscanned.push({
      frameId: f.frameId, url: f.url,
      reason: (reply && reply.error) || retry.error || 'the frame did not answer the scanner (it may be sandboxed, still loading, or blocked by the browser)'
    });
  }
  return out;
}

// Scan one frame by injecting the scanner directly. Fallback for frames without the content script.
async function scanOneFrame(frameId) {
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['scanner.js'] });
  const [r] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: () => (window.__contrastScan ? window.__contrastScan() : null)
  });
  return { result: r && r.result ? r.result : null };
}

async function scan() {
  try {
    const tab = await activeTab();
    tabId = tab.id;
    pageUrl = tab.url || '';
    setStatus('Scanning every frame…');
    await ensureScanner();

    // Every frame scans its own text. Frames ask their parent for overlays and opacity
    // around them while they run, so the order does not matter.
    const frames = await scanAllFrames();
    const scannedIds = new Set(frames.map(f => f.frameId));
    items = frames.flatMap(f => f.result.items);
    hiddenCount = frames.reduce((n, f) => n + (f.result.hidden || 0), 0);
    hiddenList = frames.flatMap(f => f.result.hiddenItems || []);
    frameSummary = frames.map(f => ({
      frame: f.result.frame,
      skipped: f.result.skipped,
      checked: f.result.items.length,
      fail: f.result.items.filter(i => i.status === 'fail').length,
      hidden: f.result.hidden || 0
    }));

    let screenNote = '';
    if ($('screen').checked) {
      try {
        const n = await screenCheck();
        screenNote = ` On-screen pixels checked for ${n} item(s).`;
      } catch (err) {
        screenNote = ' On-screen pixel check unavailable: ' + err.message + '.';
      }
    }

    // Frames Chrome knows about that returned nothing.
    const all = await chrome.webNavigation.getAllFrames({ tabId });
    const missed = all.filter(f => !scannedIds.has(f.frameId) && f.url && !f.url.startsWith('about:blank'));

    if ($('highlight').checked) {
      await runInAllFrames(on => window.__contrastHighlight(on), [true]);
    }
    render();

    const skipped = frames.filter(f => f.result.skipped).length;
    const covered = items.filter(i => i.status === 'covered').length;
    let msg = `Checked ${items.length} text items across ${frames.length} frame(s).${screenNote}`;
    if (covered) msg += ` ${covered} hidden under other elements (not checked).`;
    if (hiddenCount) msg += ` ${hiddenCount} hidden or not displayed (not checked). Text cut off by a scroll box is reported for review instead.`;
    if (skipped) msg += ` ${skipped} frame(s) skipped: hidden or covered by the parent page.`;
    if (missed.length) msg += ` WARNING: ${missed.length} frame(s) could not be scanned: ${missed.map(m => m.url).join(', ')}`;

    // v4.0.3: a scan that checked nothing must not look like a pass.
    if (items.length === 0) {
      msg = 'NOTHING WAS CHECKED. No visible text was found in any frame. Check that the content is on screen (for example, a table has rows showing) and scan again.';
      if (hiddenCount) msg += ` ${hiddenCount} text item(s) were hidden, clipped, or scrolled out of view.`;
    } else if (hiddenCount > items.length) {
      msg += ' WARNING: most text on this page was skipped as hidden or clipped. Scroll the content into view and scan again.';
    }

    // v4.0.5: audit iframes. A sandbox without allow-scripts stops the scanner from running in that frame.
    frameAudit = await auditFrames(scannedIds, all).catch(() => null);
    if (frameAudit && frameAudit.blocked.length) {
      msg += ` WARNING: ${frameAudit.blocked.length} iframe(s) have a sandbox without allow-scripts, so their text cannot be checked: ${frameAudit.blocked.map(b => b.src || '(no src)').join(', ')}`;
    }
    setStatus(msg);
    // v4.0.9: the deep scan runs in background.js, so it keeps going if this popup closes.
    if ($('deep').checked) {
      setStatus(msg + ' Deep iframe scan running in the background: each iframe opens in its own tab, then closes. Results appear here when done.');
      await chrome.runtime.sendMessage({ type: 'deepScan', tabId });
    }
  } catch (err) {
    setStatus('This page cannot be scanned: ' + err.message);
  }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('screenshot could not be read'));
    img.src = src;
  });
}

const toRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const lumOf = ([r, g, b]) => {
  const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const ratioOf = (a, b) => {
  const x = lumOf(a), y = lumOf(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// For each text box, look at the pixels actually painted under it. Quantize the pixels,
// keep colors that cover at least 10% of the box, skip colors close to the text color
// (those are glyph pixels), and report the worst contrast against the text color.
function screenRatio(data, fg) {
  const bins = new Map();
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    total++;
    const key = (data[i] >> 4) << 8 | (data[i + 1] >> 4) << 4 | (data[i + 2] >> 4);
    const b = bins.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    b.n++; b.r += data[i]; b.g += data[i + 1]; b.b += data[i + 2];
    bins.set(key, b);
  }
  let worst = Infinity, worstBg = null;
  for (const b of bins.values()) {
    if (b.n < total * 0.1) continue;
    const avg = [b.r / b.n, b.g / b.n, b.b / b.n];
    if (dist(avg, fg) < 60) continue;
    const r = ratioOf(avg, fg);
    if (r < worst) { worst = r; worstBg = avg; }
  }
  return worst === Infinity ? null : { ratio: worst, bg: worstBg };
}

async function screenCheck() {
  const tab = await chrome.tabs.get(tabId);
  const shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  const img = await loadImage(shot);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let checked = 0;
  for (const item of items) {
    if (!item.topFrame || !item.rect || !item.fg) continue;
    if (item.status === 'fail' || item.status === 'covered') continue;
    if ((item.notes || []).some(n => n.startsWith('disabled control'))) continue;
    if ((item.notes || []).some(n => n.startsWith('logotype'))) continue;
    const [x, y, w, h] = item.rect;
    const [vw, vh] = item.viewport;
    if (x < 0 || y < 0 || x + w > vw || y + h > vh) continue;
    const sx = img.naturalWidth / vw, sy = img.naturalHeight / vh;
    const cw = Math.max(1, Math.round(w * sx)), ch = Math.max(1, Math.round(h * sy));
    canvas.width = cw; canvas.height = ch;
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(img, x * sx, y * sy, w * sx, h * sy, 0, 0, cw, ch);
    const res = screenRatio(ctx.getImageData(0, 0, cw, ch).data, toRgb(item.fg));
    if (!res) continue;
    checked++;
    const ratio = Math.round(res.ratio * 100) / 100;
    item.screen = { ratio, bg: '#' + res.bg.map(v => Math.round(v).toString(16).padStart(2, '0')).join('') };
    if (ratio < item.required) {
      if (item.status !== 'fail') item.status = 'fail';
      item.notes = [...(item.notes || []), `on screen, the pixels under this text give ${ratio}:1`];
    }
  }
  return checked;
}

function render() {
  const counts = { pass: 0, fail: 0, review: 0 };
  items.forEach(i => { if (i.status in counts) counts[i.status]++; });
  $('nPass').textContent = counts.pass;
  $('nFail').textContent = counts.fail;
  $('nReview').textContent = counts.review;
  $('nTotal').textContent = items.length;
  $('summary').hidden = false;
  $('filterRow').hidden = false;
  $('findRow').hidden = false;
  const fs = $('frameSummary');
  fs.textContent = frameSummary.map(f =>
    `${f.skipped ? 'SKIPPED' : 'Scanned'}: ${f.checked} checked, ${f.fail} failing, ${f.hidden} not checked\n${f.frame}`
  ).join('\n\n');
  fs.hidden = frameSummary.length === 0;
  renderList();
}

function emptyNote(list, text) {
  const p = document.createElement('p');
  p.className = 'empty';
  p.textContent = text;
  list.appendChild(p);
}

function renderList() {
  const filter = $('filter').value;
  const list = $('list');
  list.replaceChildren();

  // v4.0.8: "Not checked" lists the skipped text with its reason, so hidden content can be found and reviewed.
  if (filter === 'notchecked') {
    const rows = hiddenList.filter(h => matchesFind(h.text));
    if (rows.length === 0) { emptyNote(list, findText ? `No not-checked text matching "${findText}".` : 'Nothing was left unchecked.'); return; }
    for (const h of rows) {
      const li = document.createElement('li');
      const badge = document.createElement('div');
      badge.className = 'badge review';
      badge.textContent = 'not checked';
      const sample = document.createElement('div');
      sample.className = 'sample';
      sample.textContent = `"${h.text}"`;
      const why = document.createElement('div');
      why.className = 'note';
      why.textContent = `Reason: ${h.reason}`;
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = `${h.selector} · in frame ${h.frame}`;
      li.append(badge, sample, why, meta);
      list.appendChild(li);
    }
    return;
  }

  const shown = items
    .filter(i => matchesFind(i.text))
    .filter(i => filter === 'all' || i.status === filter || (filter === 'problems' && (i.status === 'fail' || i.status === 'review')))
    .sort((a, b) => RANK[a.status] - RANK[b.status]);

  if (shown.length === 0) {
    emptyNote(list, findText ? `No text matching "${findText}" for this filter. Try "Everything".` : 'Nothing to show for this filter.');
    return;
  }

  for (const item of shown) {
    const li = document.createElement('li');

    const badge = document.createElement('div');
    badge.className = 'badge ' + item.status;
    // v4.0.6: "review" is shown as "unable to determine" (the MVP wording).
    const label = item.status === 'review' ? 'unable to determine' : item.status;
    badge.textContent = item.ratio === null
      ? label
      : `${label} · ${item.ratio} : 1 (needs ${item.required} : 1)`;

    const sample = document.createElement('div');
    sample.className = 'sample';
    sample.textContent = `"${item.text}"`;

    li.append(badge, sample);

    if (item.fg && item.bg) {
      const colors = document.createElement('div');
      colors.className = 'meta';
      const fgSw = document.createElement('span');
      fgSw.className = 'swatch';
      fgSw.textContent = 'text ' + item.fg;
      fgSw.style.color = item.fg;
      fgSw.style.background = item.bg;
      const bgSw = document.createElement('span');
      bgSw.className = 'swatch';
      bgSw.textContent = 'bg ' + item.bg;
      bgSw.style.background = item.bg;
      bgSw.style.color = contrastText(item.bg);
      colors.append(fgSw, ' ', bgSw);
      li.append(colors);
    }

    for (const note of item.notes || []) {
      const n = document.createElement('div');
      n.className = 'note';
      n.textContent = note;
      li.append(n);
    }

    if (item.screen) {
      const sc = document.createElement('div');
      sc.className = 'meta';
      sc.textContent = `on screen: ${item.screen.ratio} : 1 against ${item.screen.bg}`;
      li.append(sc);
    }

    const meta = document.createElement('div');
    meta.className = 'meta';
    const where = item.frame && item.frame !== pageUrl ? ` · in frame ${item.frame}` : '';
    meta.textContent = `${item.kind} · ${item.size}px · weight ${item.weight} · ${item.selector}${where}`;
    li.append(meta);

    // v4.0.7: where the background colour came from
    if (item.bgSource) {
      const src = document.createElement('div');
      src.className = 'meta';
      src.textContent = `background from: ${item.bgSource}`;
      li.append(src);
    }

    list.appendChild(li);
  }
}

// v4.0.12: Excel and PDF export of the same scan data. The files are built in export.js.
async function exportReport(kind) {
  if (items.length === 0 && frameSummary.length === 0) {
    setStatus('Scan the page first, then export.');
    return;
  }
  try {
    const src = { items, hiddenList, frameSummary, frameAudit, unscanned, pageUrl, hiddenCount };
    const name = ContrastExport.fileName(pageUrl, kind);
    const blob = kind === 'xlsx' ? ContrastExport.toXlsx(src) : ContrastExport.toPdf(src);
    const n = ContrastExport.failCount(items);
    ContrastExport.download(blob, name);
    setStatus(n
      ? `Downloaded ${name} with ${n} failing item(s).`
      : `Downloaded ${name}. No failing text was found, so the report is empty.`);
  } catch (err) {
    setStatus('Export failed: ' + err.message);
  }
}

// v4.0.15: explain why an element was or was not checked. Runs the explanation in every frame.
async function explainElement() {
  const sel = $('explainSel').value.trim();
  const out = $('explainOut');
  if (!sel) { setStatus('Type a CSS selector to explain.'); return; }
  try {
    const tab = await activeTab();
    tabId = tab.id;
    await ensureScanner();
    const results = await runInAllFrames(s => window.__contrastExplain(s), [sel]);
    const lines = results.flatMap(r => r.result);
    out.hidden = false;
    out.textContent = lines.length
      ? `Matches in ${results.length} frame(s):\n\n` + lines.join('\n')
      : `No element matches "${sel}" in any frame of this tab.`;
    setStatus('Explanation shown below.');
  } catch (err) {
    setStatus('Explain unavailable here: ' + err.message);
  }
}

function contrastText(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.5 ? '#000000' : '#ffffff';
}

async function copyReport() {
  const lines = [
    `Contrast report: ${items.length} items checked, ${hiddenCount} hidden or not displayed (not checked)`,
    ...items.filter(i => i.status !== 'pass').map(i =>
      `[${i.status.toUpperCase()}] ${i.ratio === null ? '-' : i.ratio + ':1'} (needs ${i.required}:1) ` +
      `${i.fg ? 'text ' + i.fg + ' on ' + i.bg + (i.bgSource ? ' (' + i.bgSource + ')' : '') + ' ' : ''}| "${i.text}" | ${i.selector} | ${i.frame}` +
      `${i.notes && i.notes.length ? ' | ' + i.notes.join('; ') : ''}`),
    // v4.0.4: every skipped item, with the reason it was skipped
    ...hiddenList.map(h => `[NOT CHECKED] "${h.text}" | ${h.selector} | ${h.reason} | ${h.frame}`),
    // v4.0.8: per-frame counts, so a report shows which iframes were reached
    ...frameSummary.map(f => `[FRAME SUMMARY] ${f.checked} checked, ${f.fail} failing, ${f.hidden} not checked${f.skipped ? ' (skipped: ' + f.skipped + ')' : ''} | ${f.frame}`),
    // v4.0.5: frame audit
    ...(frameAudit ? frameAudit.blocked.map(b => `[FRAME BLOCKED] sandbox without allow-scripts | ${b.src || '(no src)'} | ${b.sandbox}`) : []),
    ...(frameAudit ? frameAudit.frames.map(f => {
      // v4.0.11: say why a frame was not scanned
      const why = f.scanned ? '' : (unscanned.find(u => u.url === f.url) || {}).reason;
      return `[FRAME ${f.scanned ? 'SCANNED' : 'NOT SCANNED'}] ${f.url}${why ? ' | reason: ' + why : ''}`;
    }) : [])
  ];
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    setStatus('Report copied to clipboard.');
  } catch {
    setStatus('Could not copy. Click inside the popup and try again.');
  }
}

async function toggleHighlight() {
  if (tabId === null) return;
  await runInAllFrames(on => window.__contrastHighlight(on), [$('highlight').checked]);
}

async function toggleLive() {
  try {
    const tab = await activeTab();
    tabId = tab.id;
    await ensureScanner();
    await runInAllFrames((on, hl) => window.__contrastLive(on, hl), [$('live').checked, $('highlight').checked]);
    setStatus($('live').checked ? 'Live mode on. Every frame re-checks as it changes; the badge counts all frames.' : 'Live mode off.');
  } catch (err) {
    setStatus('Live mode unavailable here: ' + err.message);
  }
}

// v4.0.9: deep scan results come from background.js through storage, so they show even if the popup was closed.
function showDeep(d) {
  if (!d) return;
  if (d.error) { setStatus('Deep scan failed: ' + d.error); return; }
  items = items.filter(i => !i.deep).concat(d.items.map(i => ({ ...i, deep: true })));
  frameSummary = frameSummary.filter(f => !f.deep).concat(d.summary.map(s => ({
    frame: s.src, skipped: null, checked: s.checked, fail: s.fails, hidden: 0, deep: true
  })));
  render();
  setStatus(`Deep scan done: ${d.summary.length} iframe(s) opened in their own tabs and marked red on this page. ${d.items.length} failing item(s) found.`);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.deepScan) showDeep(changes.deepScan.newValue);
});
chrome.storage.local.get('deepScan').then(r => {
  if (r.deepScan && Date.now() - r.deepScan.at < 3600000) showDeep(r.deepScan);
});

$('scan').addEventListener('click', scan);
$('copy').addEventListener('click', copyReport);
$('explain').addEventListener('click', explainElement);
$('xlsx').addEventListener('click', () => exportReport('xlsx'));
$('pdf').addEventListener('click', () => exportReport('pdf'));
$('highlight').addEventListener('change', toggleHighlight);
$('live').addEventListener('change', toggleLive);
$('filter').addEventListener('change', renderList);
$('find').addEventListener('input', e => { findText = e.target.value.trim().toLowerCase(); renderList(); });
