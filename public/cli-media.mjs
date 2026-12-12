import { cleanImage, IMAGE_LIMIT } from "./cli-image-privacy.mjs";
import { isSafeCageUploadPath } from "./cli-helpers.mjs";

// A template is inert: no scripts, remote images or clipboard markup in the live DOM.
function tableText(html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  template.content.querySelectorAll('script, style, template').forEach(el => el.remove());
  template.content.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
  const tables = Array.from(template.content.querySelectorAll('table'));
  if (tables.some(table => table.querySelector('table'))) return ''; // ambiguous nested grid
  let budget = 200000;
  return tables.map(table => {
    const rows = Array.from(table.rows, () => []);
    Array.from(table.rows).forEach((row, index) => {
      let col = 0;
      for (const cell of row.cells) {
        while (rows[index][col] !== undefined) col++;
        const height = Math.min(cell.rowSpan || rows.length, rows.length - index);
        if ((budget -= height * cell.colSpan) < 0) throw Error('Clipboard table is too large');
        for (let i = index; i < index + height; ++i) {
          for (let j = col; j < col + cell.colSpan; ++j) {
            if (rows[i][j] !== undefined) throw Error('Ambiguous table');
            rows[i][j] = i === index && j === col ? cell.textContent : '';
          }
        }
        col += cell.colSpan;
      }
    });
    return rows.map(row => row.join('\t')).join('\n');
  }).join('\n\n');
}

export function clipboardPlan(data, extractTable = tableText) {
  if (!data) return { kind: "native" };
  const read = type => { try { return data.getData(type) || ""; } catch { return ""; } };
  const plain = read("text/plain");
  // Preserve tabs, line endings, empty cells and browser undo on normal text paste.
  if (plain.trim() || /[\t\r\n]/.test(plain)) return { kind: "text", text: plain, native: true };
  const alternate = read("text/tab-separated-values") || read("text/tsv") || read("text/csv");
  if (alternate) return { kind: "text", text: alternate };
  const html = read("text/html");
  const types = [...(data.types || []), ...Array.from(data.items || [], item => item.type)];
  if (/<table\b|<tr\b|<td\b|urn:schemas-microsoft-com:office:excel|mso-number-format/i.test(html) ||
      types.some(t => /excel|spreadsheet|tab-separated-values|text\/(csv|tsv)|biff|openoffice.*calc/i.test(t))) {
    let text = "";
    try { if (html) text = extractTable(html); } catch {}
    return text ? { kind: "text", text } : { kind: "table-unreadable" };
  }
  const images = [];
  for (const item of data.items || []) {
    if (item.kind !== "file" || !/^image\//i.test(item.type)) continue;
    const file = item.getAsFile?.();
    if (file) images.push(file);
  }
  if (!images.length) for (const file of data.files || []) {
    if (/^image\//i.test(file.type) || /\.(png|jpe?g|webp|gif)$/i.test(file.name)) images.push(file);
  }
  return images.length ? { kind: "images", images } : { kind: "native" };
}

// Canvas is only used for a known single JPEG, not for GIF, APNG or animated WebP.
async function orientJpeg(file, info) {
  if (info.width * info.height > 24000000 || Math.max(info.width, info.height) > 16384) return null;
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const swap = info.orientation >= 5;
    if (bitmap.width !== (swap ? info.height : info.width) || bitmap.height !== (swap ? info.width : info.height)) return null;
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    return await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.95));
  } finally { bitmap.close(); }
}

export async function prepareImage(file, confirmOriginal, rotate = orientJpeg) {
  if (!file?.size) return { error: "图片为空" };
  if (file.size > IMAGE_LIMIT) return { error: "单张图片不能超过 12 MB" };
  const original = new Uint8Array(await file.arrayBuffer());
  let result = cleanImage(original);
  if (result.error) return result;
  if (result.rotate) {
    try {
      const copy = await rotate(file, result);
      if (copy && copy.size <= IMAGE_LIMIT) {
        const filtered = cleanImage(new Uint8Array(await copy.arrayBuffer()));
        if (filtered.bytes && filtered.ext === "jpg") result = filtered;
      }
    } catch { /* Explicit consent below, never silently send the original. */ }
  }
  if (!result.bytes && confirmOriginal(`无法在保留方向或多帧内容的同时可靠清理「${file.name || "图片"}」。原图可能含 EXIF、GPS 定位、设备及时间等隐私信息。是否仍将这张原图上传到远端？取消则不上传。`) !== true) {
    return { cancelled: true, error: "已取消原图上传" };
  }
  return { body: new Blob([result.bytes || original], { type: result.mime }), original: !result.bytes, name: `image.${result.ext}` };
}

const unknown = () => ({ ok: false, state: "unknown", error: "上传超时或回执丢失，结果未知，未重复上传" });
export async function sendImage(copy, request = fetch, wait = ms => new Promise(r => setTimeout(r, ms))) {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
  const url = "/api/cli/upload-image";
  async function call(endpoint, options, timeout) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await request(endpoint, { ...options, redirect: "error", cache: "no-store", signal: ctrl.signal });
      if (res.status === 404 && endpoint === url) return { ok: false, error: "请重启 Cage 后台服务后再试" };
      if (endpoint === url && (res.status === 401 || res.status === 403)) return {ok:false, state:'rejected', error:'授权未通过，图片未上传。请先核对 Cage 授权。'};
      const data = await res.json();
      if (data?.ok === false && (data.error || data.state)) return data;
      if (res.ok && data?.ok && isSafeCageUploadPath(data.remotePath) && data.remotePath === data.remotePath.trim()) {
        return { ...data, previewUrl: `/api/cli/image?path=${encodeURIComponent(data.remotePath)}` };
      }
    } catch { /* Only a bounded read-only status check is allowed after an ambiguous response. */ }
    finally { clearTimeout(timer); }
    return null;
  }
  let result = await call(url, {
    method: "POST", body: copy.body,
    headers: { "Content-Type": copy.body.type, "X-Filename": copy.name, "X-Cage-Upload-Id": id,
      ...(copy.original ? { "X-Cage-Allow-Original": "1" } : {}) }
  }, 32000);
  if (result && result.state !== "pending") return result;
  const deadline = Date.now() + 30000;
  for (let n = 0; n < 30 && Date.now() < deadline; n++) {
    await wait(1000);
    result = await call(`${url}?id=${id}`, { method: "GET" }, 3000);
    if (!result) return unknown();
    if (result.state !== "pending") return result;
  }
  return unknown();
}
