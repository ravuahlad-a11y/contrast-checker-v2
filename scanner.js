// scanner.js (v3)
// Injected into every frame. Exposes:
//   __contrastScan()        -> async. Checks every visible text item in this frame. Asks the parent
//                              frame (by postMessage, so it works across origins and redirects) what
//                              covers this frame, cell by cell.
//   __contrastHighlight(on) -> outlines failing items in this frame.
//   __contrastLive(on, hl)  -> re-checks when the page changes. Counts roll up to the top frame's badge.
//   __contrastRuns()        -> how many live re-checks this frame has run (for tests).
(() => {
  if (window.__contrastScan) return;

  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const WCAG_NORMAL = 4.5;
  const WCAG_LARGE = 3;
  const OPAQUE = 0.999;
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK',
    'TITLE', 'IFRAME', 'OBJECT', 'EMBED', 'CANVAS', 'VIDEO', 'AUDIO', 'MATH']);
  const MEDIA_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'PICTURE', 'IFRAME', 'OBJECT', 'EMBED']);
  const SVG_SHAPES = new Set(['rect', 'circle', 'ellipse', 'path', 'polygon', 'polyline', 'line']);
  const SVG_TEXT = new Set(['text', 'tspan']);
  const SKIP_INPUT_TYPES = new Set(['hidden', 'password', 'checkbox', 'radio', 'range', 'color', 'file', 'image']);
  const HL_CLASS = 'cc-contrast-fail';
  const LIGHT_DEFAULT = [255, 255, 255];
  const DARK_DEFAULT = [18, 18, 18];

  const MAX_RECTS = 12;      // text boxes sampled per item (long inline text can span many lines)
  const GRID = [0.1, 0.5, 0.9];
  const CELLS = 8;           // parent-page grid over each iframe (8 x 8)
  const MAX_BASES = 8;
  const PARENT_TIMEOUT_MS = 1500;

  const MSG = {
    overlay: 'frame sits under a translucent overlay in the parent page',
    coveredCell: 'part of this frame is covered by an element in the parent page',
    unknownCell: 'part of this frame is outside the visible area or not hit-testable in the parent page, so overlays there were not checked',
    unavailable: 'the parent page could not be read for this frame, so overlays and opacity around it were not checked',
    outside: 'part of the text is outside the visible area, so overlays there were not checked',
    notHit: 'not hit-testable (pointer-events: none?), so overlays there were not checked',
    partly: 'partly covered by another element',
    shadow: 'text shadow changes the color around each letter',
    disabled: 'disabled control: WCAG 1.4.3 exempts inactive components, so check only if the label carries meaning',
    clipped: 'cut off by a scroll box or an ancestor, so the colors behind the visible part were not fully checked',
    // v4.0.7: no opaque background was found, so the page's dark default was assumed.
    darkCanvas: 'page canvas is dark by color-scheme and no solid background was found, so the background was assumed'
  };
  // WCAG 1.4.3 exempts text that is part of a logo or brand name. Matched on the element
  // and up to four ancestors (id or class names such as 'logo', 'brand', 'wordmark').
  const LOGO_RE = /(^|[\s_-])(logo|logotype|brand|wordmark)([\s_-]|$)/i;
  function isLogotype(el) {
    for (let e = el, i = 0; e && e.nodeType === 1 && i < 5; e = parentOf(e), i++) {
      const cls = e.getAttribute('class') || '';
      if (LOGO_RE.test(e.id || '') || LOGO_RE.test(cls)) return true;
    }
    return false;
  }
  const MSG_LOGO = 'logotype: WCAG 1.4.3 exempts text that is part of a logo or brand name, so it is not judged';

  // Effects the color stack cannot measure exactly.
  const UNMEASURED_RE = /^(background image|image|gradient|CSS filter|backdrop blur|blend mode|decorative|gradient-clipped)/;
  // Parent-page overlays are read per 8x8 cell, so their colors are approximate too.
  const isUnmeasured = r => r.startsWith('parent page: ') || r === MSG.overlay || UNMEASURED_RE.test(r);

  // Nearest text color that passes: keep the hue, move each channel toward black (on a
  // light background) or white (on a dark background) in small steps, and stop at the first
  // color that meets the required ratio. Returns null if none is found.
  function suggestTextColor(fgRgb, bgRgb, required) {
    const lightBg = luminance(bgRgb) > 0.179;
    const target = lightBg ? [0, 0, 0] : [255, 255, 255];
    for (let step = 1; step <= 100; step++) {
      const t = step / 100;
      const c = fgRgb.map((v, i) => Math.round(v + (target[i] - v) * t));
      if (contrastRatio(c, bgRgb) >= required) return { hex: toHex(c), ratio: round2(contrastRatio(c, bgRgb)) };
    }
    return null;
  }
  // Reasons that stop a verdict. Everything else is measured and kept as a note.
  const HARD_REASONS = new Set([MSG.coveredCell, MSG.unknownCell, MSG.unavailable, MSG.outside, MSG.notHit, MSG.partly, MSG.disabled, MSG.clipped, MSG.darkCanvas]);

  const state = { failing: [], marked: [] };
  const live = {
    on: false, highlightOn: false, observer: null, timer: null, badge: null,
    running: false, queued: false, runs: 0,
    own: { fails: 0, reviews: 0 }, children: new Map()
  };
  const pending = new Map();

  // ---------- Color math ----------

  // A 1x1 canvas turns any CSS color into sRGB numbers.
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
  const colorCache = new Map();

  function toRGBA(css) {
    if (colorCache.has(css)) return colorCache.get(css).slice();
    ctx2d.clearRect(0, 0, 1, 1);
    ctx2d.fillStyle = 'rgba(0, 0, 0, 0)';
    ctx2d.fillStyle = css;               // invalid CSS is ignored, leaving transparent
    ctx2d.fillRect(0, 0, 1, 1);
    const d = ctx2d.getImageData(0, 0, 1, 1).data;
    const value = [d[0], d[1], d[2], d[3] / 255];
    colorCache.set(css, value);
    return value.slice();
  }

  // Lay a translucent color (top) over another color (bottom).
  function over(top, bottom) {
    const a = top[3] + bottom[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    const mix = i => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a;
    return [mix(0), mix(1), mix(2), a];
  }

  // layers: colors top-first, painted over one base color. Returns the resulting RGB.
  function composeOver(layers, base) {
    let bg = [...base, 1];
    for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
    return bg.slice(0, 3);
  }

  function luminance([r, g, b]) {
    const lin = c => {
      c /= 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }
  function contrastRatio(c1, c2) {
    const a = luminance(c1);
    const b = luminance(c2);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  const toHex = ([r, g, b]) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  const round1 = n => Math.round(n * 10) / 10;
  const round2 = n => Math.round(n * 100) / 100;

  // ---------- DOM helpers ----------

  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  }

  function chainOpacity(el) {
    let o = 1;
    for (let e = el; e && e.nodeType === 1; e = parentOf(e)) o *= parseFloat(getComputedStyle(e).opacity);
    return o;
  }

  function pageDefaultBg() {
    const scheme = getComputedStyle(document.documentElement).colorScheme || '';
    return scheme.includes('dark') && !scheme.includes('light') ? DARK_DEFAULT : LIGHT_DEFAULT;
  }

  function allElements(root = document, out = []) {
    for (const el of root.querySelectorAll('*')) {
      out.push(el);
      if (el.shadowRoot) allElements(el.shadowRoot, out);
    }
    return out;
  }

  // Opening HTML of the element, for the report (first 300 characters).
  function snippetOf(el) {
    const html = (el && el.outerHTML) || '';
    return html.length > 300 ? html.slice(0, 300) + '...' : html;
  }

  function selectorFor(el) {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 5; e = parentOf(e)) {
      if (e.id) {
        parts.unshift(e.tagName.toLowerCase() + '#' + CSS.escape(e.id));
        break;
      }
      const cls = [...(e.classList || [])].filter(c => !c.startsWith('cc-')).slice(0, 2)
        .map(c => '.' + CSS.escape(c)).join('');
      parts.unshift(e.localName + cls);
    }
    return parts.join(' > ');
  }

  // Is the element actually displayed (not display:none, not zero-size)?
  function isRendered(el) {
    if (chainOpacity(el) === 0) return false;
    if (getComputedStyle(el).visibility !== 'visible') return false;
    if (getComputedStyle(el).display === 'contents') return true;
    return el.getClientRects().length > 0;
  }

  // Is the element cut off by an ancestor with overflow (height:0 menus, scrolled-out rows)?
  function isClipped(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return true;
    for (let e = parentOf(el); e && e.nodeType === 1; e = parentOf(e)) {
      const cs = getComputedStyle(e);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const b = e.getBoundingClientRect();
      const ix = Math.min(r.right, b.right) - Math.max(r.left, b.left);
      const iy = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
      if (ix <= 0 || iy <= 0) return true;
    }
    return false;
  }

  // Parked off the left/right edge (the common "hidden until focused" trick).
  function isOffscreenHorizontally(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && (r.right <= 0 || r.left >= window.innerWidth);
  }

  // ---------- Paint layers: what an element paints ----------

  // An element's own paint, as a layer: its background (HTML) or its fill (SVG shapes).
  function describeLayer(e, env) {
    const cached = env.cache.get(e);
    if (cached) return cached;

    const cs = getComputedStyle(e);
    const reasons = [];
    const isSvg = e.namespaceURI === SVG_NS;
    let c = [0, 0, 0, 0];
    let factor = 1;

    if (isSvg) {
      if (SVG_SHAPES.has(e.localName)) {
        if (cs.fill.startsWith('url(')) reasons.push('gradient or pattern fill');
        else {
          c = toRGBA(cs.fill);
          factor = parseFloat(cs.fillOpacity);
          if (Number.isNaN(factor)) factor = 1;
        }
      } else if (e.localName === 'svg') {
        c = toRGBA(cs.backgroundColor);
      } else if (e.localName === 'image') {
        reasons.push('image behind text');
      }
    } else {
      c = toRGBA(cs.backgroundColor);
    }

    if (!isSvg && cs.backgroundImage && cs.backgroundImage !== 'none') reasons.push('background image or gradient');
    if (cs.filter && cs.filter !== 'none') reasons.push('CSS filter');
    if (cs.backdropFilter && cs.backdropFilter !== 'none') reasons.push('backdrop blur');
    if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') reasons.push('blend mode');
    if (!isSvg && MEDIA_TAGS.has(e.tagName)) reasons.push('image, video or frame behind text');
    if (!isSvg) {
      for (const p of ['::before', '::after']) {
        const pc = getComputedStyle(e, p);
        const hasContent = pc.content && pc.content !== 'none' && pc.content !== 'normal';
        const painted = (pc.backgroundImage && pc.backgroundImage !== 'none') || toRGBA(pc.backgroundColor)[3] > 0;
        if (hasContent && painted) reasons.push('decorative ' + p + ' background');
      }
    }

    const layer = {
      color: [c[0], c[1], c[2], c[3] * factor * chainOpacity(e) * env.frameOpacity],
      reasons
    };
    env.cache.set(e, layer);
    return layer;
  }

  // The iframe element itself is not a paint layer for its own content: its reasons belong to the parent.
  function reasonsFor(e, target, layer) {
    return (e === target && target.tagName === 'IFRAME') ? [] : layer.reasons;
  }

  // Ask the browser which elements are at a point, top to bottom, and analyze that stack.
  function hitTest(target, x, y) {
    const root = target.getRootNode();
    return (root instanceof ShadowRoot ? root : document).elementsFromPoint(x, y);
  }

  function analyzePoint(target, x, y, env) {
    const list = hitTest(target, x, y);
    const idx = list.findIndex(e => e === target || target.contains(e));
    if (idx === -1) return null; // not hit-testable (for example pointer-events: none)

    // Elements painted ON TOP of the target at this point.
    const reasons = new Set();
    let overlay = false;
    for (const e of list.slice(0, idx)) {
      if (e.contains(target)) continue;
      const L = describeLayer(e, env);
      if (L.color[3] >= OPAQUE) {
        return { covered: true, overlay, reasons: [...reasons], layers: [] };
      }
      const rs = reasonsFor(e, target, L);
      if (L.color[3] > 0 || rs.length) {
        overlay = true;
        (rs.length ? rs : ['translucent layer on top of text']).forEach(r => reasons.add(r));
      }
    }

    // Everything painted at or below the target at this point, top first, down to the first opaque layer.
    const layers = [];
    for (const e of list.slice(idx)) {
      const L = describeLayer(e, env);
      reasonsFor(e, target, L).forEach(r => reasons.add(r));
      if (L.color[3] > 0) layers.push(L.color);
      if (L.color[3] >= OPAQUE) break;
    }
    return { covered: false, overlay, reasons: [...reasons], layers };
  }

  // Sample points across each text box, in a 3 x 3 grid per box.
  function samplePoints(el) {
    const rects = [...el.getClientRects()].filter(r => r.width > 0 && r.height > 0).slice(0, MAX_RECTS);
    const pts = [];
    for (const r of rects) {
      for (const fx of GRID) for (const fy of GRID) pts.push([r.left + r.width * fx, r.top + r.height * fy]);
    }
    return pts;
  }

  // Per point: is it covered, what paints behind it, and which parent-page cell it falls in.
  function evaluateItem(el, env, own) {
    const reasons = new Set();
    const points = [];
    const pts = samplePoints(el);
    let outside = 0;
    let notHit = 0;

    for (const [x, y] of pts) {
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) { outside++; continue; }
      const cell = own ? cellAt(own, x, y) : null;
      if (cell && cell.covered) { points.push({ covered: true, layers: [], bases: [], cellCovered: true }); continue; }
      const a = analyzePoint(el, x, y, env);
      if (!a) { notHit++; continue; }
      if (cell) cell.reasons.forEach(r => reasons.add(r));
      const bases = cell && cell.bases.length ? cell.bases : env.bases;
      points.push({ covered: a.covered, layers: a.layers, bases, reasons: a.reasons });
    }

    if (outside) reasons.add(MSG.outside);
    if (notHit) reasons.add(MSG.notHit);

    if (points.length === 0) {
      // Nothing could be hit-tested: fall back to the element's ancestors.
      const seq = [];
      for (let e = el; e && e.nodeType === 1; e = parentOf(e)) seq.push(e);
      const layers = [];
      const rs = new Set();
      for (const e of seq) {
        const L = describeLayer(e, env);
        L.reasons.forEach(r => rs.add(r));
        if (L.color[3] > 0) layers.push(L.color);
        if (L.color[3] >= OPAQUE) break;
      }
      points.push({ covered: false, layers, bases: env.bases, reasons: [...rs] });
    }
    for (const p of points) (p.reasons || []).forEach(r => reasons.add(r));
    return { points, reasons: [...reasons] };
  }

  function cellAt(own, x, y) {
    const N = own.N;
    const cx = Math.min(N - 1, Math.max(0, Math.floor(x / window.innerWidth * N)));
    const cy = Math.min(N - 1, Math.max(0, Math.floor(y / window.innerHeight * N)));
    return own.cells[cy * N + cx] || null;
  }

  // ---------- Collect text ----------

  // v4.0.10: TEXT CONTENT ONLY. Checks the text a reader sees in the page's content:
  //   interactive: links, buttons, button-style inputs, select values, text typed into fields
  //   non-interactive: headings, paragraphs, labels, table cells, spans, list items, and so on
  // Not checked: SVG graphics text, CSS-generated text (::before / ::after, often icon glyphs),
  // placeholder hints, and images. Those are not reported at all.
  // v4.0.16: only real text counts. Icon-font glyphs (private-use characters), bullets, arrows and
  // other symbols with no letter or digit are ignored, so they never produce a finding.
  function textOf(el) {
    const raw = [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE)
      .map(n => n.textContent).join(' ')
      .replace(/[\uE000-\uF8FF\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ').trim();
    return /[\p{L}\p{N}]/u.test(raw) ? raw : '';
  }

  function collectTargets() {
    const targets = [];
    for (const el of allElements()) {
      if (SKIP_TAGS.has(el.tagName) || el.id === 'cc-badge') continue;
      // v4.0.15: SVG <text> is checked again (skipped since 4.0.10).
      if (el.namespaceURI === SVG_NS) {
        if (!SVG_TEXT.has(el.localName)) continue;
        const svgOwn = textOf(el);
        if (svgOwn) targets.push({ el, kind: 'svg text', text: svgOwn, pseudo: null });
        continue;
      }
      if (el.namespaceURI !== HTML_NS) continue;

      if (el.tagName === 'SELECT') {
        const opt = el.selectedOptions && el.selectedOptions[0];
        if (opt && opt.text.trim()) targets.push({ el, kind: 'select value', text: opt.text.trim(), pseudo: null });
        continue;
      }

      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        const type = (el.type || 'text').toLowerCase();
        if (SKIP_INPUT_TYPES.has(type)) continue;
        const isButton = ['submit', 'button', 'reset'].includes(type);
        if (el.value) {
          targets.push({ el, kind: isButton ? 'button text' : 'input text', text: el.value, pseudo: null });
        }
        continue;
      }

      const own = textOf(el);
      if (own) targets.push({ el, kind: 'text', text: own, pseudo: null });
    }
    return targets;
  }

  // ---------- Parent side: describe what covers an iframe, cell by cell ----------

  function contextFor(iframe, own, isTop) {
    const N = CELLS;
    const ctx = { hidden: false, covered: false, opacity: 1, bases: [], reasons: [], N, cells: [] };
    ctx.opacity = chainOpacity(iframe) * (own ? own.opacity : 1);
    if (!isTop && !own) ctx.reasons.push(MSG.unavailable);
    if ((own && own.hidden) || !isRendered(iframe) || isClipped(iframe) || isOffscreenHorizontally(iframe) || ctx.opacity === 0) {
      ctx.hidden = true;
      return ctx;
    }
    if (own && own.covered) { ctx.covered = true; return ctx; }

    const env = {
      bases: own && own.bases.length ? own.bases : [pageDefaultBg()],
      frameOpacity: own ? own.opacity : 1,
      cache: new WeakMap()
    };
    const r = iframe.getBoundingClientRect();
    const cw = iframe.clientWidth || r.width;
    const ch = iframe.clientHeight || r.height;
    const ox = r.left + (iframe.clientLeft || 0);
    const oy = r.top + (iframe.clientTop || 0);
    const union = new Map();
    let inView = 0;
    let coveredCount = 0;

    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const x = ox + (i + 0.5) * cw / N;
        const y = oy + (j + 0.5) * ch / N;
        const cell = { covered: false, overlay: false, reasons: [], bases: [] };
        ctx.cells.push(cell);
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
          cell.reasons.push(MSG.unknownCell);
          continue;
        }
        inView++;
        const a = analyzePoint(iframe, x, y, env);
        if (!a) { cell.reasons.push(MSG.unknownCell); continue; }
        if (a.covered) { cell.covered = true; coveredCount++; continue; }
        if (a.overlay) { cell.overlay = true; cell.reasons.push(MSG.overlay); }
        a.reasons.forEach(x2 => cell.reasons.push('parent page: ' + x2));
        for (const b of env.bases) {
          const bg = composeOver(a.layers, b);
          cell.bases.push(bg);
          union.set(toHex(bg), bg);
        }
      }
    }

    if (inView > 0 && coveredCount === inView) {
      ctx.covered = true;
      ctx.cells = [];
      return ctx;
    }
    ctx.bases = (union.size ? [...union.values()] : env.bases).slice(0, MAX_BASES);
    for (const cell of ctx.cells) cell.reasons = [...new Set(cell.reasons)];
    ctx.reasons = [...new Set(ctx.reasons)];
    return ctx;
  }

  // ---------- Child side: ask the parent for this frame's context ----------

  function requestParentContext() {
    if (window.parent === window) return Promise.resolve(null);
    return new Promise(resolve => {
      const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
      const timer = setTimeout(() => { pending.delete(nonce); resolve(null); }, PARENT_TIMEOUT_MS);
      pending.set(nonce, value => { clearTimeout(timer); resolve(value); });
      window.parent.postMessage({ __cc: 'need', nonce }, '*');
    });
  }

  // Parent side: answer a child's request. The child is identified by its window, not by its URL.
  async function answer(source) {
    const iframe = [...document.querySelectorAll('iframe')].find(f => f.contentWindow === source);
    if (!iframe) return null;
    const isTop = window.parent === window;
    const own = isTop ? null : await requestParentContext();
    return contextFor(iframe, own, isTop);
  }

  // ---------- Scan ----------

  function skippedResult(frame, why) {
    return { frame, checked: 0, covered: 0, hidden: 0, items: [], skipped: why };
  }

  async function scan() {
    const frame = location.href;
    state.failing = [];
    const isTop = window.parent === window;
    const own = isTop ? null : await requestParentContext();

    if (own && own.hidden) return skippedResult(frame, 'this frame is hidden or clipped by the parent page');
    if (own && own.covered) return skippedResult(frame, 'this frame is covered by an element in the parent page');

    const env = {
      bases: own && own.bases.length ? own.bases : [pageDefaultBg()],
      frameOpacity: own ? own.opacity : 1,
      cache: new WeakMap()
    };
    const frameReasons = [];
    if (!isTop && !own) frameReasons.push(MSG.unavailable);
    if (own) own.reasons.forEach(r => frameReasons.push(r));

    const items = [];
    const hiddenItems = [];
    let hidden = 0;
    let covered = 0;
    // v4.0.4: skipped text is listed with its reason, so it is never dropped silently.
    const recordHidden = (t, why) => {
      if (hiddenItems.length < 100) hiddenItems.push({ text: t.text.slice(0, 80), selector: selectorFor(t.el), reason: why, frame });
    };

    for (const t of collectTargets()) {
      const el = t.el;
      if (!isRendered(el) || isOffscreenHorizontally(el)) { hidden++; recordHidden(t, 'not displayed'); continue; }
      // Zero-size boxes have nothing to measure. Text that is only cut off by a scroll box is still
      // measured below, and reported for review (MSG.clipped), not skipped.
      const clipped = isClipped(el);
      if (clipped && el.getBoundingClientRect().width === 0 && el.getBoundingClientRect().height === 0) {
        hidden++; recordHidden(t, 'zero size'); continue;
      }

      const cs = getComputedStyle(el, t.pseudo);
      const size = parseFloat(cs.fontSize);
      const weight = parseInt(cs.fontWeight, 10) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      const required = large ? WCAG_LARGE : WCAG_NORMAL;
      const base = {
        kind: t.kind, text: t.text.slice(0, 120), required, large,
        size: round1(size), weight, selector: selectorFor(el), frame,
        snippet: snippetOf(el)
      };

      const isSvgText = el.namespaceURI === SVG_NS;
      const clipText = !isSvgText && (cs.backgroundClip === 'text' || cs.webkitBackgroundClip === 'text');
      const paint = isSvgText ? (cs.fill !== 'none' ? cs.fill : cs.stroke)
        : (clipText ? cs.webkitTextFillColor : cs.color);

      if (paint === 'none') { hidden++; continue; }
      if (paint.startsWith('url(')) {
        items.push({ ...base, status: 'review', ratio: null, fg: null, bg: null,
          notes: ['gradient or pattern fill: the color comes from the paint server, check visually'] });
        continue;
      }

      const fg = toRGBA(paint);
      const svgOpacity = isSvgText ? (parseFloat(cs.fill !== 'none' ? cs.fillOpacity : cs.strokeOpacity) || 0) : 1;
      fg[3] *= chainOpacity(el) * env.frameOpacity * svgOpacity;
      if (fg[3] === 0 && clipText) {
        // Text painted by a gradient through background-clip: the fill is transparent, so the color comes from the background.
        items.push({ ...base, status: 'review', ratio: null, fg: null, bg: null,
          notes: ['gradient-filled text: the color comes from the background, check visually'] });
        continue;
      }
      if (fg[3] === 0) { hidden++; continue; }

      const itemReasons = [];
      if (!clipText && cs.textShadow && cs.textShadow !== 'none') itemReasons.push(MSG.shadow);
      if (el.matches(':disabled')) itemReasons.push(MSG.disabled);
      if (clipped) itemReasons.push(MSG.clipped);

      const ev = evaluateItem(el, env, own);
      const considered = ev.points.filter(p => !p.covered);
      if (considered.length === 0) {
        covered++;
        items.push({ ...base, status: 'covered', ratio: null, fg: null, bg: null,
          notes: ['hidden under another element, not checked'] });
        continue;
      }

      let worst = Infinity;
      let worstBg = null;
      let worstFg = null;
      for (const p of considered) {
        for (const b of p.bases) {
          const bg = composeOver(p.layers, b);
          const solid = over(fg, [...bg, 1]).slice(0, 3);
          const ratio = contrastRatio(solid, bg);
          if (ratio < worst) { worst = ratio; worstBg = bg; worstFg = solid; }
        }
      }

      if (isLogotype(el)) {
        items.push({ ...base, status: 'pass', ratio: round2(worst), fg: toHex(worstFg), bg: toHex(worstBg),
          notes: [MSG_LOGO], rect: null, topFrame: false, viewport: null, screen: null });
        continue;
      }

      const reasons = new Set([...itemReasons, ...frameReasons, ...ev.reasons]);
      if (ev.points.length > considered.length) reasons.add(MSG.partly);

      // v4.0.7: say where the background came from, and flag a guessed dark canvas.
      const hasOpaqueLayer = considered.some(p => p.layers.length && p.layers[p.layers.length - 1][3] >= OPAQUE);
      let bgSource;
      if (hasOpaqueLayer) bgSource = 'element and its ancestors';
      else if (own) bgSource = 'parent page background';
      else if (pageDefaultBg() === DARK_DEFAULT) { bgSource = 'page canvas (assumed dark)'; reasons.add(MSG.darkCanvas); }
      else bgSource = 'page canvas (default white)';
      if (clipText) reasons.add('gradient-clipped text: the color behind it is not solid');

      // Hard reasons: part of the text was not checked, so no verdict is safe.
      // Soft reasons (shadows, gradients, filters, overlays): the colors were measured
      // with them included as far as the DOM allows. A measured fail stays a fail.
      const reviewReasons = [...reasons];
      const hard = reviewReasons.filter(r => HARD_REASONS.has(r));
      // Unmeasured effects (gradients, pseudo-element backgrounds, filters, blend modes,
      // images behind text) are not in the color stack, so a measured number under them
      // is not trustworthy. A fail is only reported when every reason is measured.
      const unmeasured = reviewReasons.filter(isUnmeasured);
      let status;
      if (hard.length) status = 'review';
      else if (worst < required && unmeasured.length === 0) status = 'fail';
      else if (worst < required) status = 'review';
      else status = reviewReasons.length ? 'review' : 'pass';
      const notes = [...reviewReasons];
      if (status === 'fail') {
        const fix = suggestTextColor(worstFg, worstBg, required);
        if (fix) notes.push(`suggested text color: ${fix.hex} (${fix.ratio}:1)`);
      }
      if (status === 'fail' && reviewReasons.length) {
        notes.push('fails on the measured colors; the effects above may change what the reader sees');
      }
      if (status === 'review' && worst < required) {
        notes.push(`would fail at ${round2(worst)}:1 if the background is solid`);
      }

      const r0 = el.getClientRects()[0];
      items.push({
        ...base, status, ratio: round2(worst), bgSource,
        fg: toHex(worstFg), bg: toHex(worstBg), notes,
        rect: r0 && r0.width > 0 ? [r0.left, r0.top, r0.width, r0.height] : null,
        topFrame: window === window.top,
        viewport: [window.innerWidth, window.innerHeight],
        screen: null
      });
      if (status === 'fail') state.failing.push({ el });
    }

    return { frame, checked: items.length, covered, hidden, items, hiddenItems, skipped: null };
  }

  // ---------- Highlighting ----------

  function ensureStyle(root) {
    if (root.querySelector('#cc-style')) return;
    const style = document.createElement('style');
    style.id = 'cc-style';
    style.textContent = `.${HL_CLASS}{outline:3px solid #e11d48 !important;outline-offset:2px !important;}`;
    (root instanceof ShadowRoot ? root : document.head || document.documentElement).appendChild(style);
  }

  function highlight(on) {
    state.failing = state.failing.filter(f => f.el.isConnected);
    for (const el of state.marked) el.classList.remove(HL_CLASS);
    state.marked = [];
    if (!on) return;
    for (const { el } of state.failing) {
      if (!el.isConnected) continue;
      const root = el.getRootNode();
      ensureStyle(root instanceof ShadowRoot ? root : document);
      el.classList.add(HL_CLASS);
      state.marked.push(el);
    }
  }

  // ---------- Live mode ----------

  function renderBadge(t) {
    if (window.top !== window) return;
    if (!live.badge) {
      live.badge = document.createElement('div');
      live.badge.id = 'cc-badge';
      Object.assign(live.badge.style, {
        position: 'fixed', right: '12px', bottom: '12px', zIndex: '2147483647',
        font: '14px/1.4 system-ui, sans-serif', padding: '8px 12px', borderRadius: '8px',
        background: '#1f2937', color: '#ffffff', boxShadow: '0 2px 8px rgba(0,0,0,.3)'
      });
      (document.body || document.documentElement).appendChild(live.badge);
    }
    live.badge.textContent = `Contrast (live): ${t.fails} failing, ${t.reviews} to review`;
  }

  function removeBadge() {
    if (live.badge) live.badge.remove();
    live.badge = null;
  }

  function isChildWindow(win) {
    return [...document.querySelectorAll('iframe')].some(f => f.contentWindow === win);
  }

  // This frame's counts plus every child frame's counts.
  function totals() {
    for (const k of [...live.children.keys()]) if (!isChildWindow(k)) live.children.delete(k);
    let fails = live.own.fails;
    let reviews = live.own.reviews;
    for (const c of live.children.values()) { fails += c.fails; reviews += c.reviews; }
    return { fails, reviews };
  }

  function reportUp() {
    const t = totals();
    if (window.parent === window) renderBadge(t);
    else window.parent.postMessage({ __cc: 'counts', fails: t.fails, reviews: t.reviews }, '*');
  }

  function pushDown() {
    for (const f of document.querySelectorAll('iframe')) {
      try { if (f.contentWindow) f.contentWindow.postMessage({ __cc: 'refresh' }, '*'); } catch (e) { /* ignore */ }
    }
  }

  // Changes we make ourselves (outline class, badge, our style tag) must not trigger a re-check.
  function isOwnMutation(m) {
    if (m.type === 'attributes' && m.attributeName === 'class') {
      const before = (m.oldValue || '').split(/\s+/).filter(c => c && c !== HL_CLASS).sort().join(' ');
      const after = [...m.target.classList].filter(c => c !== HL_CLASS).sort().join(' ');
      return before === after;
    }
    const node = m.target;
    if (node.id === 'cc-badge' || (node.closest && node.closest('#cc-badge'))) return true;
    if (m.type === 'childList') {
      return [...m.addedNodes, ...m.removedNodes].every(n => n.id === 'cc-style' || n.id === 'cc-badge');
    }
    return false;
  }

  function scheduleLive() {
    if (!live.on) return;
    clearTimeout(live.timer);
    live.timer = setTimeout(runLive, 700);
  }

  async function runLive() {
    if (!live.on) return;
    if (live.running) { live.queued = true; return; }
    live.running = true;
    live.runs++;
    try {
      const res = await scan();
      live.own = {
        fails: res.items.filter(i => i.status === 'fail').length,
        reviews: res.items.filter(i => i.status === 'review').length
      };
      highlight(live.highlightOn);
      reportUp();
      pushDown();
    } catch (err) {
      console.warn('[contrast] live re-check failed', err);
    } finally {
      live.running = false;
      if (live.queued) { live.queued = false; scheduleLive(); }
    }
  }

  function setLive(on, highlightOn) {
    live.highlightOn = !!highlightOn;
    if (on === live.on) {
      if (on) runLive();
      return;
    }
    live.on = !!on;
    if (live.on) {
      live.observer = new MutationObserver(records => {
        if (records.every(isOwnMutation)) return;
        scheduleLive();
      });
      live.observer.observe(document.documentElement, {
        subtree: true, childList: true, characterData: true,
        attributes: true, attributeOldValue: true,
        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden']
      });
      runLive();
    } else {
      clearTimeout(live.timer);
      if (live.observer) live.observer.disconnect();
      live.observer = null;
      highlight(false);
      live.own = { fails: 0, reviews: 0 };
      live.children.clear();
      removeBadge();
    }
  }

  // ---------- Messages between frames ----------

  window.addEventListener('message', async e => {
    const d = e.data;
    if (!d || typeof d !== 'object' || typeof d.__cc !== 'string') return;

    if (d.__cc === 'need') {
      const ctx = await answer(e.source);
      if (e.source) e.source.postMessage({ __cc: 'ctx', nonce: d.nonce, ctx }, '*');
    } else if (d.__cc === 'ctx') {
      const cb = pending.get(d.nonce);
      if (cb && e.source === window.parent) { pending.delete(d.nonce); cb(d.ctx); }
    } else if (d.__cc === 'refresh') {
      if (e.source === window.parent && live.on) scheduleLive();
    } else if (d.__cc === 'counts') {
      if (!live.on) return;
      live.children.set(e.source, { fails: Number(d.fails) || 0, reviews: Number(d.reviews) || 0 });
      reportUp();
    }
  });

  // ---------- Debug: explain why an element was or was not checked ----------
  // The popup calls this with a CSS selector. Returns lines of text, or null if nothing matches here.

  function notCollectedReason(el, ownText) {
    if (SKIP_TAGS.has(el.tagName)) return `<${el.localName}> is never checked (scripts, media and similar)`;
    if (el.namespaceURI === SVG_NS) {
      if (SVG_TEXT.has(el.localName)) return 'SVG <' + el.localName + '> has no text of its own; the text sits in its parent <text>, which is checked instead';
      return `SVG <${el.localName}> is a graphic, not text. Select its <text> child instead`;
    }
    if (el.namespaceURI !== HTML_NS) return 'unknown element type';
    if (el.tagName === 'SELECT') return 'no option is selected, so there is no value to check';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      return 'input has no value, or its type (checkbox, radio, hidden, password and so on) is not checked';
    }
    if (!ownText) return 'no text sits directly inside this element; its text is in a child element, so select that child';
    return 'not collected for a reason this explanation does not cover';
  }

  function findClipper(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return 'zero-size box';
    for (let e = parentOf(el); e && e.nodeType === 1; e = parentOf(e)) {
      const cs = getComputedStyle(e);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const b = e.getBoundingClientRect();
      const ix = Math.min(r.right, b.right) - Math.max(r.left, b.left);
      const iy = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
      if (ix <= 0 || iy <= 0) return `<${e.localName}${e.id ? '#' + e.id : ''}> (overflow ${cs.overflowY})`;
    }
    return null;
  }

  function explainSelector(sel) {
    let els;
    try { els = [...document.querySelectorAll(sel)]; } catch (e) { return ['Invalid selector: ' + e.message]; }
    if (els.length === 0) return null;
    const collected = new Set(collectTargets().map(t => t.el));
    const lines = [];
    for (const el of els.slice(0, 10)) {
      const isSvg = el.namespaceURI === SVG_NS;
      const ownText = textOf(el);
      lines.push(`Element: ${selectorFor(el)}`);
      lines.push(`  type: ${isSvg ? 'SVG' : 'HTML'} <${el.localName}>`);
      lines.push(`  own text: ${ownText ? '"' + ownText.slice(0, 80) + '"' : 'none'}`);
      if (!collected.has(el)) {
        lines.push('  collected for checking: NO');
        lines.push('  reason: ' + notCollectedReason(el, ownText));
        lines.push('');
        continue;
      }
      lines.push('  collected for checking: yes');
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      lines.push(`  display: ${cs.display}, visibility: ${cs.visibility}, opacity with ancestors: ${round2(chainOpacity(el))}`);
      lines.push(`  box: ${round1(r.width)} x ${round1(r.height)} at (${round1(r.left)}, ${round1(r.top)})`);
      if (!isRendered(el)) lines.push('  SKIPPED: not rendered (display:none, visibility hidden, or no layout box)');
      if (isOffscreenHorizontally(el)) lines.push('  SKIPPED: parked off the left or right edge');
      const clipper = findClipper(el);
      if (clipper) lines.push(`  CUT OFF by ${clipper}: reported for review, not skipped`);
      const paint = isSvg ? (cs.fill !== 'none' ? cs.fill : cs.stroke) : cs.color;
      lines.push(`  text colour (${isSvg ? 'fill' : 'color'}): ${paint}`);
      const env = { bases: [pageDefaultBg()], frameOpacity: 1, cache: new WeakMap() };
      const ev = evaluateItem(el, env, null);
      const coveredPts = ev.points.filter(p => p.covered).length;
      lines.push(`  sample points: ${ev.points.length}, covered by another element: ${coveredPts}`);
      if (ev.points.length && coveredPts === ev.points.length) lines.push('  SKIPPED: hidden under another element');
      if (ev.reasons.length) lines.push('  review reasons: ' + ev.reasons.join('; '));
      let worst = Infinity;
      for (const p of ev.points.filter(p => !p.covered)) {
        for (const b of p.bases) {
          const bg = composeOver(p.layers, b);
          const solid = over(toRGBA(paint), [...bg, 1]).slice(0, 3);
          worst = Math.min(worst, contrastRatio(solid, bg));
        }
      }
      const size = parseFloat(cs.fontSize);
      const weight = parseInt(cs.fontWeight, 10) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      if (worst !== Infinity) lines.push(`  measured contrast: ${round2(worst)}:1 (needs ${large ? 3 : 4.5}:1)`);
      lines.push('');
    }
    return lines;
  }

  // ---------- Expose ----------

  window.__contrastScan = () => scan();
  window.__contrastHighlight = on => {
    live.highlightOn = !!on;
    highlight(!!on);
  };
  window.__contrastLive = (on, highlightOn) => setLive(on, highlightOn);
  window.__contrastRuns = () => live.runs;
  window.__contrastExplain = sel => explainSelector(sel);
})();
