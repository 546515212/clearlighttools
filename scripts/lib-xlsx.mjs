// Zero-dependency .xlsx reader (ZIP + SpreadsheetML), for the authoring scripts only.
//
// Why hand-rolled: this site is pure static HTML + Node with no runtime dependency, and CI runs
// `npm ci` from the lockfile. Pulling in a spreadsheet package just so a local batch script can read
// the owner's keyword workbook would put a dependency on the deploy path for zero product benefit.
// An .xlsx is a ZIP of XML parts, and node:zlib already has inflateRawSync, so the reader is ~100
// lines and stays inside the repo.
//
// Scope is deliberately narrow: it reads cell *values* (shared strings, inline strings, formula
// results, numbers) as strings, which is all the keyword tables need. It does not do styles, number
// formats, merged ranges, charts or formulas — a spreadsheet-aware tool would be the right choice for
// those, and this file says so instead of silently returning something wrong.
//
//   import { readWorkbook } from './lib-xlsx.mjs';
//   const wb = readWorkbook('path/to/file.xlsx');      // { sheets: { Name: string[][] }, names: [] }
//
// Every row is padded to the widest row and empty rows are dropped, so callers can index by column
// name without guarding for the ragged shapes Excel writes.
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

// ---------------------------------------------------------------- ZIP container
function unzip(buf) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  const floor = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('xlsx: not a ZIP archive (no end-of-central-directory record)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`xlsx: broken central directory at ${p}`);
    const method = buf.readUInt16LE(p + 10);
    const flags = buf.readUInt16LE(p + 8);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    const lho = buf.readUInt32LE(p + 42);
    // local headers repeat the name/extra lengths; the data offset must be read from the local header
    const lnlen = buf.readUInt16LE(lho + 26), lelen = buf.readUInt16LE(lho + 28);
    const start = lho + 30 + lnlen + lelen;
    // flag bit 3 = sizes live only in the data descriptor, so trust the central directory
    const raw = buf.subarray(start, start + csize);
    if (!(flags & 0x08) && method === 0) files[name] = Buffer.from(raw);
    else if (method === 8) files[name] = inflateRawSync(raw);
    else if (method === 0) files[name] = Buffer.from(raw);
    else throw new Error(`xlsx: unsupported ZIP compression method ${method} for ${name}`);
    p += 46 + nlen + elen + clen;
  }
  if (!Object.keys(files).length) throw new Error('xlsx: archive contains no entries');
  return files;
}

// ---------------------------------------------------------------- XML bits
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = s => String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(parseInt(e[1] === 'x' || e[1] === 'X' ? e.slice(2) : e.slice(1), e[1] === 'x' || e[1] === 'X' ? 16 : 10));
  return ENT[e] !== undefined ? ENT[e] : m;
});
const attrs = tag => {
  const o = {};
  for (const m of tag.matchAll(/([\w:]+)\s*=\s*"([^"]*)"/g)) o[m[1]] = decode(m[2]);
  return o;
};
const colIndex = ref => {
  let n = 0;
  for (const ch of String(ref).match(/^[A-Z]+/)[0]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};
// text inside <si>/<c>: every <t> node, including the ones split across <r> rich-text runs
const textOf = xml => [...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => decode(m[1])).join('');

// ---------------------------------------------------------------- workbook
export function readWorkbook(file) {
  const zip = unzip(readFileSync(file));
  const wbXml = zip['xl/workbook.xml'];
  const relsXml = zip['xl/_rels/workbook.xml.rels'];
  if (!wbXml || !relsXml) throw new Error('xlsx: missing xl/workbook.xml or its relationships');

  const rels = {};
  for (const m of relsXml.toString('utf8').matchAll(/<Relationship\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (a.Id && a.Target) rels[a.Id] = a.Target.replace(/^\/?xl\//, '').replace(/^\//, '');
  }
  const shared = [];
  if (zip['xl/sharedStrings.xml']) {
    for (const m of zip['xl/sharedStrings.xml'].toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]));
  }
  const sheets = {};
  const names = [];
  for (const m of wbXml.toString('utf8').matchAll(/<sheet\b[^>]*\/?>/g)) {
    const a = attrs(m[0]);
    const rid = a['r:id'];
    let path = rels[rid];
    if (path && !path.startsWith('worksheets/')) path = 'worksheets/' + path.replace(/^.*\/?/, '');
    const xml = (zip['xl/' + path] || zip[path] || '').toString('utf8');
    if (!xml) throw new Error(`xlsx: sheet "${a.name}" points at ${path || rid} which is not in the archive`);
    const rows = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const a = attrs(c[1]);
        const body = c[2] || '';
        let v = '';
        if (a.t === 's') v = shared[Number((body.match(/<v>([\s\S]*?)<\/v>/) || [])[1])] ?? '';
        else if (a.t === 'inlineStr') v = textOf(body);
        else if (a.t === 'str' || a.t === 'e') v = decode((body.match(/<v>([\s\S]*?)<\/v>/) || [])[1] ?? '');
        else {
          const num = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          v = num === undefined ? '' : num;
        }
        if (a.r) cells[colIndex(a.r)] = String(v).trim();
      }
      rows.push(cells);
    }
    const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
    const grid = rows.map(r => Array.from({ length: width }, (_, i) => (r[i] === undefined ? '' : r[i])))
      .filter(r => r.some(x => x !== ''));
    if (!grid.length) throw new Error(`xlsx: sheet "${a.name}" parsed to zero non-empty rows`);
    sheets[a.name] = grid;
    names.push(a.name);
  }
  if (!names.length) throw new Error('xlsx: workbook declares no sheets');
  return { names, sheets };
}

// header row -> objects, so callers read by column name instead of by index
export function toObjects(grid, headerRow = 0) {
  const head = grid[headerRow].map(h => String(h).trim());
  return grid.slice(headerRow + 1).map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}
