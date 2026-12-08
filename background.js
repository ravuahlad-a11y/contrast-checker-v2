// background.js (v4.0.9). Runs the deep iframe scan. The popup closes when a new tab opens,
// so the work runs here, and the popup reads the result from chrome.storage when it is ready.
//
// For each iframe on the page:
//   1. open its address in a new background tab (so it gets the full window, not the clipped slot),
//   2. scan that tab with the same scanner,
//   3. close the tab,
//   4. back on the original page, outline the failing text (and the iframe) in red.

const DEFAULT_TIMEOUT_MS = 30000;

// Resolves when the tab finishes loading, or when the timeout passes.
function waitForLoad(tabId, timeoutMs) {
  return new Promise(resolve => {
    const started = Date.now();
    const timer = setInterval(async () => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const finished = !tab || tab.status === 'complete' || Date.now() - started > timeoutMs;
      if (finished) {
        clearInterval(timer);
        setTimeout(resolve, 1500); // give the page's own scripts a moment to draw
      }
    }, 500);
  });
}

async function scanIframeInNewTab(src) {
  const tab = await chrome.tabs.create({ url: src, active: false });
  try {
    await waitForLoad(tab.id, DEFAULT_TIMEOUT_MS);
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['scanner.js'] });
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => (window.__contrastScan ? window.__contrastScan() : null)
    });
    return results.filter(r => r.result).flatMap(r => r.result.items);
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// Runs inside the original page (top frame): outlines the iframe itself in red.
function markIframeInTop(src) {
  let n = 0;
  for (const f of document.querySelectorAll('iframe')) {
    if (f.src === src) {
      f.style.outline = '4px solid #e11d48';
      f.style.outlineOffset = '2px';
      n++;
    }
  }
  return n;
}

// Runs inside the iframe on the original page: outlines every element whose own text is a failing text.
function markFailsInFrame(texts) {
  const wanted = new Set(texts.map(t => t.toLowerCase()));
  let n = 0;
  for (const el of document.querySelectorAll('body *')) {
    const own = [...el.childNodes].filter(c => c.nodeType === Node.TEXT_NODE)
      .map(c => c.textContent).join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
    if (own && wanted.has(own)) {
      el.style.outline = '3px solid #e11d48';
      el.style.outlineOffset = '2px';
      n++;
    }
  }
  return n;
}

async function markOriginal(tabId, src, texts) {
  if (texts.length === 0) return;
  await chrome.scripting.executeScript({ target: { tabId }, func: markIframeInTop, args: [src] }).catch(() => {});
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  for (const f of frames.filter(f => f.url === src || f.url.startsWith(src))) {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [f.frameId] }, func: markFailsInFrame, args: [texts]
    }).catch(() => {});
  }
}

async function deepScan(tabId) {
  const [top] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => [...document.querySelectorAll('iframe')].map(f => f.src).filter(s => /^https?:/.test(s))
  });
  const srcs = [...new Set((top && top.result) || [])];

  const summary = [];
  const items = [];
  for (const src of srcs) {
    const scanned = await scanIframeInNewTab(src);
    const fails = scanned.filter(i => i.status === 'fail');
    summary.push({ src, checked: scanned.length, fails: fails.length });
    for (const f of fails) {
      items.push({ ...f, frame: src, notes: [...(f.notes || []), 'found by opening this iframe in its own tab'] });
    }
    await markOriginal(tabId, src, fails.map(f => f.text));
  }
  await chrome.storage.local.set({ deepScan: { at: Date.now(), summary, items } });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'deepScan') {
    deepScan(msg.tabId).catch(err => chrome.storage.local.set({
      deepScan: { at: Date.now(), error: String((err && err.message) || err), summary: [], items: [] }
    }));
  }
  return false;
});
