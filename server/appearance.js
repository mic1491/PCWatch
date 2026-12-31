'use strict';

// 兩張圖跟設定一起寫入 config.json，既有備份及還原會一起處理。
const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_BASE64 = Math.ceil(MAX_IMAGE / 3) * 4;
const MAX_BODY = 2 * MAX_BASE64 + 4096;
const layouts = ['split', 'center', 'wall', 'school'];
const colors = ['purple', 'blue', 'green', 'orange', 'red', 'gray'];
const boards = ['white', 'cream', 'blue', 'kraft', 'plain'];   // 看板背景：四種筆記本和素面
const defaults = { layout: 'split', color: 'purple', board: 'white', name: 'PCWatch 電腦管理系統' };
const images = ['background', 'logo'];

function imageType(b) {
  if (b.length > 45 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      b.readUInt32BE(8) === 13 && b.toString('ascii', 12, 16) === 'IHDR' &&
      b.readUInt32BE(16) && b.readUInt32BE(20) &&
      b.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) return 'image/png';
  if (b.length > 20 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9) {
    // JPEG 必須有圖框與掃描資料，JFIF 或 Exif 並非必要。
    let frame = false;
    for (let i = 2; i + 4 <= b.length;) {
      if (b[i++] !== 0xff) break;
      while (b[i] === 0xff) i++;
      const marker = b[i++], size = i + 2 <= b.length ? b.readUInt16BE(i) : 0;
      if (size < 2 || i + size > b.length - 2) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && size >= 8) frame = true;
      if (marker === 0xda) return frame && size >= 6 && i + size < b.length - 2 ? 'image/jpeg' : '';
      i += size;
    }
  }
  if (b.length > 20 && b.toString('ascii', 0, 4) === 'RIFF' && b.readUInt32LE(4) === b.length - 8 &&
      b.toString('ascii', 8, 12) === 'WEBP') {
    let hasImage = false;
    let i = 12;
    for (; i + 8 <= b.length;) {
      const kind = b.toString('ascii', i, i + 4), size = b.readUInt32LE(i + 4);
      const data = i + 8;
      if (data + size > b.length) return '';
      if (kind === 'VP8 ' && size >= 10 && b.readUIntBE(data + 3, 3) === 0x9d012a) hasImage = true;
      if (kind === 'VP8L' && size >= 5 && b[data] === 0x2f) hasImage = true;
      if (kind === 'ANMF' && size > 24) hasImage = true;
      i = data + size + (size % 2);
    }
    if (hasImage && i === b.length) return 'image/webp';
  }
  return '';
}

function decodeImage(data) {
  if (typeof data !== 'string' || !data || data.length > MAX_BASE64) return null;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_IMAGE || bytes.toString('base64') !== data) return null;
  const type = imageType(bytes);
  return type ? { bytes, type } : null;
}

async function readSettings(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

module.exports = ({ config, saveConfig, send, writable }) => {
  const cache = {};
  const current = () => config.appearance || {};
  const name = (v) => typeof v === 'string' ? v.trim().slice(0, 80) : '';
  function settings() {
    const a = current(), out = {
      layout: layouts.includes(a.layout) ? a.layout : defaults.layout,
      color: colors.includes(a.color) ? a.color : defaults.color,
      board: boards.includes(a.board) ? a.board : defaults.board,
      name: name(a.name) || defaults.name,
    };
    for (const key of images) out[key] = a[key] ? '/api/appearance/' + key + '?v=' + (Number(a.updated) || 0) : '';
    return out;
  }

  function get(p, res) {
    if (p === '/api/appearance') return send(res, 200, settings());
    // 不用登入就能讀，所以解好的圖留在記憶體，免得一直重複解
    const key = p.split('/').pop(), data = current()[key];
    if (!cache[key] || cache[key].data !== data) cache[key] = { data, img: decodeImage(data) };
    const { img } = cache[key];
    if (!img) return send(res, 404, { error: '找不到圖片' });
    res.writeHead(200, { 'Content-Type': img.type, 'Content-Length': img.bytes.length,
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    return res.end(img.bytes);
  }

  async function save(req, res) {
    const tooLarge = () => { req.resume(); return send(res, 413, { error: '每張圖片最多 5 MB' }, { Connection: 'close' }); };
    if (Number(req.headers['content-length']) > MAX_BODY) return tooLarge();
    let b;
    try { b = await readSettings(req); } catch { return send(res, 400, { error: '外觀設定格式錯誤' }); }
    if (b === null) return tooLarge();
    if (!writable()) return send(res, 503, { error: '伺服器正在還原，請稍後再試' });
    const previous = config.appearance;
    if (b.reset === true) {
      delete config.appearance;
    } else {
      if (!layouts.includes(b.layout) || !colors.includes(b.color) || (b.board !== undefined && !boards.includes(b.board)) || !name(b.name) || b.name.trim().length > 80) {
        return send(res, 400, { error: '請選擇版面、主色並輸入 1 至 80 字的名稱' });
      }
      const next = { layout: b.layout, color: b.color, board: b.board || settings().board, name: name(b.name), updated: Math.max(Date.now(), (Number(previous?.updated) || 0) + 1) };
      for (const key of images) {
        if (b[key] === undefined) next[key] = previous?.[key];
        else if (b[key] !== null) {
          if (typeof b[key] === 'string' && (b[key].length > MAX_BASE64 || Buffer.byteLength(b[key], 'base64') > MAX_IMAGE)) return tooLarge();
          if (!decodeImage(b[key])) return send(res, 400, { error: '圖片必須是有效的 PNG、JPG 或 WebP' });
          next[key] = b[key];
        }
      }
      config.appearance = next;
    }
    try { saveConfig(); } catch (e) {
      if (previous === undefined) delete config.appearance;
      else config.appearance = previous;
      throw e;
    }
    return send(res, 200, settings());
  }
  return { get, save };
};
