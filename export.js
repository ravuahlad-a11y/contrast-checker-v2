// export.js (v4.0.12): Excel (.xlsx) and PDF export of the scan report.
// No libraries. An .xlsx is a zip of XML parts written here. A PDF is written as plain PDF objects.
(() => {
  const ORDER = { fail: 0, review: 1, covered: 2, pass: 3 };
  const TITLE = { fail: 'fail', review: 'unable to determine', covered: 'hidden under other elements', pass: 'pass' };
  const LABEL = { fail: 'FAIL', review: 'UNABLE TO DETERMINE', covered: 'HIDDEN UNDER OTHER ELEMENTS', pass: 'PASS' };
  const RED = [0.6, 0.07, 0.07];
  const AMBER = [0.47, 0.25, 0.03];
  const GREY = [0.3, 0.3, 0.3];

  // ---------- Report data: one row per failing text item ----------

  const TITLE_TEXT = 'Text not meeting minimum color contrast ratio';
  const HEADERS = [
    'S/no', 'Title', 'Current ratios (foreground, background)',
    'Expected ratios (foreground, background)', 'Location (code of the issue)', 'Fix (code to fix the issue)'
  ];

  // Colour maths, the same WCAG formulas the scanner uses.
  const hexToRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const rgbToHex = c => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  const lumOf = ([r, g, b]) => {
    const lin = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const ratioOf = (a, b) => {
    const x = lumOf(a), y = lumOf(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const round2 = n => Math.round(n * 100) / 100;

  // Move `hex` toward black or white, one step at a time, until it meets `required` against the
  // fixed colour `otherRgb`. Both directions are tried and the smaller move is kept.
  // Returns the new hex, or null if no colour in either direction passes.
  function nearestPassing(hex, otherRgb, required) {
    const start = hexToRgb(hex);
    let best = null;
    for (const target of [[0, 0, 0], [255, 255, 255]]) {
      for (let step = 1; step <= 100; step++) {
        const t = step / 100;
        const c = start.map((v, i) => Math.round(v + (target[i] - v) * t));
        if (ratioOf(c, otherRgb) >= required) {
          if (!best || step < best.step) best = { hex: rgbToHex(c), step };
          break;
        }
      }
    }
    return best ? best.hex : null;
  }

  // One row per failing item: [S/no, title, current, expected, location, fix].
  function failRows(items) {
    return items.filter(i => i.status === 'fail' && i.fg && i.bg).map((i, n) => {
      const fg = i.fg.toLowerCase();
      const bg = i.bg.toLowerCase();
      const need = i.required;
      const fgRgb = hexToRgb(fg);
      const bgRgb = hexToRgb(bg);
      const fgOk = nearestPassing(fg, bgRgb, need);   // new text colour, background kept
      const bgOk = nearestPassing(bg, fgRgb, need);   // new background, text colour kept
      const cur = round2(ratioOf(fgRgb, bgRgb));

      const current = `Foreground: ${fg}\nBackground: ${bg}\nContrast: ${cur}:1 (needs ${need}:1)`;
      const expected = [
        'Foreground: ' + (fgOk ? `${fgOk} (${round2(ratioOf(hexToRgb(fgOk), bgRgb))}:1 on current background)` : 'no passing colour found'),
        'Background: ' + (bgOk ? `${bgOk} (${round2(ratioOf(hexToRgb(bgOk), fgRgb))}:1 with current text)` : 'no passing colour found')
      ].join('\n');
      const location = i.snippet || i.selector || '';
      const fix = [
        fgOk ? `${i.selector} { color: ${fgOk}; }` : '/* no passing text colour found */',
        bgOk ? `${i.selector} { background-color: ${bgOk}; }` : '/* no passing background found */'
      ].join('\n');
      return [n + 1, TITLE_TEXT, current, expected, location, fix];
    });
  }

  function buildSheets(src) {
    return [{
      name: 'Contrast issues',
      rows: [HEADERS, ...failRows(src.items)],
      widths: [8, 36, 40, 46, 60, 60],
      filter: true
    }];
  }

  // ---------- Zip (stored, no compression) ----------

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  // files: [{name, data: Uint8Array}] -> Uint8Array of a zip archive
  function zip(files) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    const DOS_DATE = (1 << 5) | 1; // 1980-01-01
    let offset = 0;
    for (const f of files) {
      const nameBytes = enc.encode(f.name);
      const len = f.data.length;
      const crc = crc32(f.data);

      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true); // UTF-8 names
      lh.setUint16(8, 0, true);      // stored
      lh.setUint16(12, DOS_DATE, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, len, true);
      lh.setUint32(22, len, true);
      lh.setUint16(26, nameBytes.length, true);
      parts.push(new Uint8Array(lh.buffer), nameBytes, f.data);

      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);
      ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true);
      ch.setUint16(14, DOS_DATE, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, len, true);
      ch.setUint32(24, len, true);
      ch.setUint16(28, nameBytes.length, true);
      ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), nameBytes);

      offset += 30 + nameBytes.length + len;
    }
    let cdSize = 0;
    for (const c of central) cdSize += c.length;
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);

    const total = offset + cdSize + 22;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of [...parts, ...central, new Uint8Array(end.buffer)]) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  }

  // ---------- XLSX ----------

  const colName = i => {
    let s = '';
    let n = i + 1;
    while (n > 0) {
      const m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  };

  // XML-safe text; Excel's cell limit is 32767 characters.
  const esc = v => String(v)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .slice(0, 32000)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  function sheetXml(s) {
    const last = s.rows.length;
    const cols = s.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
    const data = s.rows.map((row, r) => {
      const cells = row.map((v, c) => {
        const ref = colName(c) + (r + 1);
        if (r === 0) return `<c r="${ref}" s="1" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
        if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"><v>${v}</v></c>`;
        if (v === '' || v === null || v === undefined) return '';
        return `<c r="${ref}" s="2" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
      }).join('');
      return `<row r="${r + 1}">${cells}</row>`;
    }).join('');
    const filter = s.filter ? `<autoFilter ref="A1:${colName(s.widths.length - 1)}${last}"/>` : '';
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      `<cols>${cols}</cols><sheetData>${data}</sheetData>${filter}</worksheet>`;
  }

  const STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE5E7EB"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="3">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

  function toXlsx(src) {
    const sheets = buildSheets(src);
    const enc = new TextEncoder();
    const files = [];
    const add = (name, xml) => files.push({ name, data: enc.encode(xml) });
    const n = sheets.length;

    add('[Content_Types].xml', XML_HEAD +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>');

    add('_rels/.rels', XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>` +
      '</Relationships>');

    const defined = sheets.map((s, i) => s.filter
      ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${s.name}'!$A$1:$${colName(s.widths.length - 1)}$${s.rows.length}</definedName>`
      : '').join('');
    add('xl/workbook.xml', XML_HEAD +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}">` +
      '<sheets>' + sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets>' +
      (defined ? `<definedNames>${defined}</definedNames>` : '') +
      '</workbook>');

    add('xl/_rels/workbook.xml.rels', XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
      `<Relationship Id="rId${n + 1}" Type="${REL}/styles" Target="styles.xml"/>` +
      '</Relationships>');

    add('xl/styles.xml', STYLES);
    sheets.forEach((s, i) => add(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)));

    return new Blob([zip(files)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  // ---------- PDF ----------

  const PAGE_W = 595;
  const PAGE_H = 842;
  const MARGIN = 40;
  const TOP = PAGE_H - 50;
  const BOTTOM = 50;
  const USABLE = PAGE_W - 2 * MARGIN;

  // Map text to WinAnsi (Latin-1 plus a few typographic characters); anything else becomes "?".
  const PDF_MAP = {
    '‘': "'", '’': "'", '“': '"', '”': '"',
    '–': '-', '—': '-', '…': '...', '→': '->', '≤': '<=', '≥': '>='
  };
  function winAnsi(s) {
    let out = '';
    for (const ch of String(s)) {
      const c = ch.codePointAt(0);
      if (PDF_MAP[ch] !== undefined) out += PDF_MAP[ch];
      else if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff)) out += ch;
      else out += '?';
    }
    return out.replace(/\s+/g, ' ');
  }

  const pdfEsc = s => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  function wrap(text, size, factor = 0.56) {
    const max = Math.floor(USABLE / (size * factor));
    const out = [];
    let line = '';
    for (const word of String(text).split(' ')) {
      let w = word;
      while (w.length > max) {
        if (line) { out.push(line); line = ''; }
        out.push(w.slice(0, max));
        w = w.slice(max);
      }
      if (!line) line = w;
      else if (line.length + 1 + w.length <= max) line += ' ' + w;
      else { out.push(line); line = w; }
    }
    out.push(line);
    return out;
  }

  // lines: [{text, size, bold, color, space}] -> pages of positioned rows
  function layout(lines) {
    const pages = [[]];
    let y = TOP;
    for (const ln of lines) {
      const size = ln.size || 9;
      const lead = size * 1.35;
      if (ln.space) y -= ln.space;
      for (const part of wrap(winAnsi(ln.text), size, ln.mono ? 0.6 : 0.56)) {
        if (y - lead < BOTTOM) { pages.push([]); y = TOP; }
        pages[pages.length - 1].push({ text: part, size, bold: !!ln.bold, mono: !!ln.mono, color: ln.color || null, y });
        y -= lead;
      }
    }
    return pages;
  }

  function reportLines(src) {
    const rows = failRows(src.items);
    const L = [];
    L.push({ text: 'Contrast report', size: 16, bold: true });
    L.push({ text: 'Page: ' + (src.pageUrl || '(unknown)'), size: 9 });
    L.push({ text: `${rows.length} text item(s) with a failing colour contrast.`, size: 10, space: 6 });
    const block = (label, value, mono) => {
      L.push({ text: label, size: 8.5, bold: true, space: 3 });
      for (const line of String(value).split('\n')) L.push({ text: line, size: 8.5, mono: !!mono });
    };
    for (const [n, title, current, expected, location, fix] of rows) {
      L.push({ text: `${n}. ${title}`, size: 11, bold: true, color: RED, space: 14 });
      block('Current ratios (foreground, background)', current);
      block('Expected ratios (foreground, background)', expected);
      block('Location (code of the issue)', location, true);
      block('Fix (code to fix the issue)', fix, true);
    }
    if (!rows.length) L.push({ text: 'No failing text was found.', size: 10, space: 8 });
    return L;
  }

  function toPdf(src) {
    const pages = layout(reportLines(src));
    const N = pages.length;
    const objs = [];
    objs.push('<< /Type /Catalog /Pages 2 0 R >>');
    objs.push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${6 + 2 * i} 0 R`).join(' ')}] /Count ${N} >>`);
    objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
    pages.forEach((rows, i) => {
      const ops = [];
      for (const r of rows) {
        const [cr, cg, cb] = r.color || [0, 0, 0];
        ops.push(`${cr} ${cg} ${cb} rg`);
        ops.push(`BT /${r.mono ? 'F3' : (r.bold ? 'F2' : 'F1')} ${r.size} Tf 1 0 0 1 ${MARGIN} ${r.y.toFixed(2)} Tm (${pdfEsc(r.text)}) Tj ET`);
      }
      ops.push('0.4 0.4 0.4 rg');
      ops.push(`BT /F1 8 Tf 1 0 0 1 ${MARGIN} 22 Tm (${pdfEsc(`Contrast report, page ${i + 1} of ${N}`)}) Tj ET`);
      const content = ops.join('\n');
      objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${7 + 2 * i} 0 R >>`);
      objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    });

    let out = '%PDF-1.4\n%âãÏÓ\n';
    const offsets = [];
    objs.forEach((o, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) out += String(o).padStart(10, '0') + ' 00000 n \n';
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

    const bytes = Uint8Array.from(out, ch => ch.charCodeAt(0) & 255);
    return new Blob([bytes], { type: 'application/pdf' });
  }

  // ---------- Download ----------

  function fileName(pageUrl, ext) {
    let host = 'page';
    try { host = new URL(pageUrl).hostname.replace(/[^a-z0-9.-]+/gi, '_') || host; } catch (e) { /* keep default */ }
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    return `contrast-report_${host}_${stamp}.${ext}`;
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
  }

  const failCount = items => items.filter(i => i.status === 'fail' && i.fg && i.bg).length;

  window.ContrastExport = { toXlsx, toPdf, fileName, download, failCount };
})();
