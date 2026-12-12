// Container-only filtering, shared by the workbench and the local HTTP boundary.
// Never mutate the source, decompress pixels or silently turn animations into stills.
export const IMAGE_LIMIT = 12 * 1024 * 1024;
const formats = { jpg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };
const tag = (b, i, n = 4) => String.fromCharCode(...b.subarray(i, i + n));
const view = b => new DataView(b.buffer, b.byteOffset, b.byteLength);
function check(ok) { if (!ok) throw new RangeError("invalid image"); }

export function imageFormat(b) {
  if (!(b instanceof Uint8Array) || b.length < 12) return null;
  let ext;
  if (tag(b, 0, 8) === "\x89PNG\r\n\x1a\n") ext = "png";
  else if (tag(b, 0, 3) === "\xff\xd8\xff") ext = "jpg";
  else if (/^GIF8[79]a$/.test(tag(b, 0, 6))) ext = "gif";
  else if (tag(b, 0) === "RIFF" && tag(b, 8) === "WEBP") ext = "webp";
  return ext ? { ext, mime: formats[ext] } : null;
}

// Only IFD0 can define the main image orientation. Don't follow GPS, thumbnail or maker pointers.
function orientation(exif) {
  if (tag(exif, 0, 6) === "Exif\0\0") exif = exif.subarray(6);
  const d = view(exif), le = tag(exif, 0, 2) === "II";
  if ((!le && tag(exif, 0, 2) !== "MM") || exif.length < 8 || d.getUint16(2, le) !== 42) return 0;
  const off = d.getUint32(4, le);
  if (off < 8 || off + 2 > exif.length) return 0;
  const count = d.getUint16(off, le);
  if (off + 2 + count * 12 > exif.length) return 0;
  let value = null;
  for (let i = 0, p = off + 2; i < count; i++, p += 12) {
    if (d.getUint16(p, le) !== 274) continue;
    if (value !== null || d.getUint16(p + 2, le) !== 3 || d.getUint32(p + 4, le) !== 1) return 0;
    value = d.getUint16(p + 8, le);
    if (value < 1 || value > 8) return 0;
  }
  return value ?? 1;
}

function jpeg(b, d, keep, info) {
  keep(0, 2);
  let scan = false;
  for (let i = 2; i < b.length;) {
    const start = i;
    check(b[i++] === 255);
    while (b[i] === 255) i++;
    const marker = b[i++];
    if (marker === 0xd9) {
      check(scan && info.width && info.height);
      keep(start, i);
      return;
    }
    const end = i + d.getUint16(i);
    check(end >= i + 2 && end <= b.length);
    if (marker >= 0xe0 && marker <= 0xef) {
      if (marker === 0xe1 && tag(b, i + 2, 4) === "Exif") info.exif(b.subarray(i + 2, end));
      if (marker === 0xe2 && tag(b, i + 2) === "MPF\0") info.uncertain = true;
      // Preserve the fixed Adobe colour transform, not arbitrary APP payloads or thumbnails.
      if (marker === 0xee && end === i + 14 && tag(b, i + 2, 5) === "Adobe") keep(start, end);
    } else if (marker !== 0xfe) {
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        check(end >= i + 8);
        info.height = d.getUint16(i + 3);
        info.width = d.getUint16(i + 5);
      } else check([0xc4, 0xda, 0xdb, 0xdd].includes(marker));
      keep(start, end);
    }
    i = end;
    if (marker !== 0xda) continue;
    scan = true;
    // Progressive JPEGs can contain more metadata between scans.
    while (i < b.length) {
      if (b[i] !== 255) { i++; continue; }
      if (b[i + 1] === 0 || (b[i + 1] >= 0xd0 && b[i + 1] <= 0xd7)) i += 2;
      else break;
    }
    keep(end, i);
  }
  check(false);
}

function png(b, d, keep, info) {
  keep(0, 8);
  let pixels = false;
  for (let i = 8; i < b.length;) {
    const n = d.getUint32(i), type = tag(b, i + 4), end = i + 12 + n;
    check(end <= b.length && /^[A-Za-z]{4}$/.test(type));
    if (i === 8) check(type === "IHDR" && n === 13 && d.getUint32(i + 8) && d.getUint32(i + 12));
    if (type === "eXIf") info.exif(b.subarray(i + 8, end - 4));
    if (type === "IDAT" && n) pixels = true;
    if (["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "sRGB", "gAMA", "cHRM", "acTL", "fcTL", "fdAT"].includes(type)) {
      keep(i, end); // Preserve APNG frame data, ordering and CRCs verbatim.
    } else check(type[0] === type[0].toLowerCase());
    if (type === "IEND") { check(n === 0 && pixels); return; }
    i = end;
  }
  check(false);
}

function gif(b, d, keep) {
  const palette = flags => flags & 128 ? 3 << ((flags & 7) + 1) : 0;
  let i = 13 + palette(b[10]), pixels = false;
  check(d.getUint16(6, true) && d.getUint16(8, true) && i < b.length);
  keep(0, i);
  while (i < b.length) {
    const start = i, kind = b[i++];
    if (kind === 0x3b) { check(pixels); keep(start, i); return; }
    let copy = true;
    if (kind === 0x2c) {
      i += 9 + palette(b[i + 8]);
      check(b[i] >= 2 && b[i] <= 8 && b[i + 1]);
      i++;
      pixels = true;
    } else {
      check(kind === 0x21);
      const label = b[i++];
      const loop = label === 0xff && b[i] === 11 && ["NETSCAPE2.0", "ANIMEXTS1.0"].includes(tag(b, i + 1, 11));
      if (loop) check(b[i + 12] === 3 && b[i + 13] === 1 && b[i + 16] === 0);
      if (label === 0xf9) check(b[i] === 4 && b[i + 5] === 0);
      if (label === 0x01) check(b[i] === 12); // GIF89a Plain Text is a visible graphic, not a comment.
      copy = label === 0xf9 || label === 0x01 || loop;
    }
    while (i < b.length && b[i]) i += 1 + b[i];
    check(i < b.length);
    i++;
    if (copy) keep(start, i);
  }
  check(false);
}

function webp(b, d, keep, info) {
  const limit = d.getUint32(4, true) + 8;
  check(limit <= b.length);
  keep(0, 12);
  function chunks(i, stop, frame) {
    let pixels = false;
    while (i < stop) {
      const type = tag(b, i), n = d.getUint32(i + 4, true), end = i + 8 + n, next = end + (n & 1);
      check(next <= stop && (!(n & 1) || b[end] === 0));
      if (frame) check(["VP8 ", "VP8L", "ALPH"].includes(type));
      if (type === "EXIF") info.exif(b.subarray(i + 8, end));
      if (type === "VP8X") { check(i === 12 && n === 10); info.extended = true; }
      if (type === "ANMF") { check(n > 16); chunks(i + 24, end, true); pixels = true; }
      if (type === "VP8 " || type === "VP8L") { check(n > 0); pixels = true; }
      if (!frame && ["VP8X", "VP8 ", "VP8L", "ALPH", "ANIM", "ANMF"].includes(type)) keep(i, next);
      i = next;
    }
    check(pixels);
  }
  chunks(12, limit, false);
}

export function cleanImage(bytes) {
  if (bytes?.length > IMAGE_LIMIT) return { error: "单张图片不能超过 12 MB", status: 413 };
  const fmt = imageFormat(bytes);
  if (!fmt) return { error: "仅支持 PNG / JPG / WEBP / GIF 图片格式", status: 400 };
  const out = new Uint8Array(bytes.length);
  let size = 0, sections = 0;
  function keep(start, end) {
    check(++sections <= 100000);
    out.set(bytes.subarray(start, end), size);
    size += end - start;
  }
  const info = {
    exif(data) {
      if (this.orientation !== undefined) this.uncertain = true;
      this.orientation = orientation(data);
    }
  };
  try {
    ({ jpg: jpeg, png, gif, webp })[fmt.ext](bytes, view(bytes), keep, info);
  } catch {
    return { error: "图片结构损坏或不支持，请另存为 PNG 或 JPG", status: 400 };
  }
  if (info.uncertain || (info.orientation !== undefined && info.orientation !== 1)) {
    const rotate = fmt.ext === "jpg" && !info.uncertain && info.orientation > 1;
    return { ...fmt, needsConfirmation: true, rotate, width: info.width, height: info.height, orientation: info.orientation };
  }
  if (fmt.ext === "webp") {
    view(out).setUint32(4, size - 8, true);
    if (info.extended) out[20] &= ~0x2c; // Clear ICC, EXIF and XMP flags only.
  }
  return { ...fmt, bytes: out.slice(0, size) };
}
