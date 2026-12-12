import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { clipboardPlan, prepareImage, sendImage } from "../public/cli-media.mjs";
import { cleanImage, IMAGE_LIMIT } from "../public/cli-image-privacy.mjs";
import { createImageUploads, publishImage } from "../cli-image-upload.mjs";
import { isSafeCageUploadPath, buildPromptDeliveryPlan, buildPromptWithImagesPlan } from "../public/cli-helpers.mjs";

test('TSV-only data wins over a bitmap and preserves empty edge cells to the terminal', () => {
  const text='\t/A\tB\t';
  const plan=clipboardPlan({getData:t=>t==='text/tsv'?text:'', files:[{type:'image/png'}]});
  assert.equal(plan.text,text);
  assert.equal(buildPromptDeliveryPlan(plan.text).isSlash,false);
  assert.equal(buildPromptWithImagesPlan(plan.text).payload,`\x1b[200~${text}\x1b[201~`);
  assert.equal(clipboardPlan({types:['text/tsv'],files:[{type:'image/png'}]}).kind,'table-unreadable');
});
test('license denial is final and does not initiate a receipt search',async()=>{
  let count=0;
  const result=await sendImage({body:new Blob(['sample'])},async()=>{++count;return Response.json({error:'LICENSE_REQUIRED'},{status:403})},async()=>{});
  assert.equal(count,1);assert.equal(result.state,'rejected');
});

const join = (...args) => Buffer.concat(args.map(value => Buffer.from(value)));
const sample = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXmQAAAAASUVORK5CYII=", "base64");
const path = "/home/dev/.claude/cage-uploads/20261212/image-1234.png";
const sha = data => createHash("sha256").update(data).digest("hex");
const exif = rotation => join(Buffer.from("49492a000800000001001201030001000000", "hex"), [rotation, 0, 0, 0, 0, 0, 0, 0], "GPS");
function chunk(name, data, riff = false) {
  const size = Buffer.alloc(4);
  if (riff) {
    size.writeUInt32LE(data.length);
    return join(name, size, data, Buffer.alloc(data.length & 1));
  }
  size.writeUInt32BE(data.length);
  return join(size, name, data, Buffer.alloc(4)); // Parser checks container boundaries, not pixel/CRC validity.
}
const png = (...chunks) => join(sample.subarray(0, 33), ...chunks, sample.subarray(33));
const tagged = png(chunk("tEXt", "GPS"), chunk("iTXt", "XMP"), chunk("eXIf", exif(1)));
function jpeg(rotation) {
  const segment = (tag, data) => join([255, tag, 0, data.length + 2], data);
  return join([255, 216], rotation ? segment(225, join("Exif\0\0", exif(rotation))) : [],
    segment(194, [8, 0, 1, 0, 2, 1, 1, 17, 0]), segment(218, [1, 1, 0, 0, 0, 0]), [5, 255, 0],
    segment(254, "GPS"), segment(225, "XMP"), segment(218, [1, 1, 0, 1, 63, 0]), [1, 255, 217], "trailer");
}

test("Excel mixed paste prefers untrimmed text, including one cell and empty cells", () => {
  for (const plain of ["a\tb\r\n1\t2\r\n", "\t\r\n", "单格", "ordinary text"]) {
    const result = clipboardPlan({ getData: type => type === "text/plain" ? plain : "", get items() { throw Error("image access"); } });
    assert.deepEqual(result, { kind: "text", text: plain, native: true });
  }
});

test("HTML or spreadsheet-only clipboard never uploads its bitmap; screenshots still work", () => {
  const shot = { type: "image/png" };
  const data = { files: [shot], items: [{ kind: "file", type: shot.type, getAsFile: () => shot }] };
  assert.deepEqual(clipboardPlan(data).images, [shot]);
  assert.deepEqual(clipboardPlan({ files: [shot] }).images, [shot]);
  assert.equal(clipboardPlan({ ...data, types: ["application/vnd.ms-excel"] }).kind, "table-unreadable");
  const table = { ...data, getData: t => t === "text/html" ? "<table><tr><td>1</td></tr></table>" : "" };
  assert.equal(clipboardPlan(table, () => "1\t2").text, "1\t2");
  assert.equal(clipboardPlan(table, () => { throw Error(); }).kind, "table-unreadable");
  assert.equal(clipboardPlan({ ...data, getData: t => t === "text/csv" ? "a,b" : "" }).text, "a,b");
});

test("PNG copy removes metadata/trailer without changing the original or APNG controls", async () => {
  const before = Buffer.from(tagged);
  const file = new Blob([tagged], { type: "image/jpeg" });
  const copy = await prepareImage(file, assert.fail);
  assert.equal(copy.name, "image.png");
  assert.deepEqual(Buffer.from(await copy.body.arrayBuffer()), sample);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), before);
  assert.deepEqual(tagged, before);
  const anim = chunk("acTL", Buffer.alloc(8));
  assert.deepEqual(Buffer.from(cleanImage(join(png(anim, chunk("zTXt", "GPS")), "trailer")).bytes), png(anim));
});

test("progressive JPEG strips metadata between scans; orientation failure requires per-file consent", async () => {
  const filtered = Buffer.from(cleanImage(jpeg(1)).bytes);
  for (const name of ["GPS", "Exif", "XMP", "trailer"]) assert.equal(filtered.includes(name), false);
  const rotated = jpeg(6), file = new Blob([rotated]);
  const fail = async () => { throw Error(); };
  const cancelled = await prepareImage(file, msg => { assert.match(msg, /GPS/); return false; }, fail);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.body, undefined);
  const ok = await prepareImage(file, () => true, fail);
  assert.equal(ok.original, true);
  assert.deepEqual(Buffer.from(await ok.body.arrayBuffer()), rotated);
  const baked = await prepareImage(file, assert.fail, async (_, info) => {
    assert.equal(info.orientation, 6);
    return new Blob([filtered]);
  });
  assert.equal(baked.original, false);
  assert.deepEqual(Buffer.from(await baked.body.arrayBuffer()), filtered);
});

test("animated GIF and WebP keep frames, loop controls and valid RIFF size without comments or XMP", () => {
  const start = join("GIF89a", [1, 0, 1, 0, 0, 0, 0, 33, 255, 11], "NETSCAPE2.0", [3, 1, 0, 0, 0]);
  const frame = [33, 249, 4, 0, 1, 0, 0, 0, 44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0];
  const gif = join(start, frame, [33, 254, 3], "GPS", [0], frame, [59]);
  assert.deepEqual(Buffer.from(cleanImage(gif).bytes), join(start, frame, frame, [59]));
  const riff = (tag, payload) => chunk(tag, payload, true);
  const anim = riff("ANMF", join(Buffer.alloc(16), riff("VP8L", [47, 0, 0, 0, 0])));
  const webp = join("RIFF", Buffer.alloc(4), "WEBP", riff("VP8X", [46, 0, 0, 0, 0, 0, 0, 0, 0, 0]), riff("ANIM", Buffer.alloc(6)), anim, anim, riff("XMP ", "GPS"), riff("EXIF", exif(1)));
  webp.writeUInt32LE(webp.length - 8, 4);
  const output = Buffer.from(cleanImage(webp).bytes);
  assert.equal(output[20], 2);
  assert.equal(output.readUInt32LE(4), output.length - 8);
  assert.equal(output.includes("GPS"), false);
  assert.ok(output.includes(join(anim, anim)));
  assert.equal(webp[20], 46);
});

test("invalid, truncated and oversized input never reaches confirmation or transport", async () => {
  for (const input of [Buffer.alloc(0), Buffer.from("<svg></svg>"), sample.subarray(0, 40), jpeg(1).subarray(0, 42)]) {
    assert.ok((await prepareImage(new Blob([input]), assert.fail)).error);
  }
  assert.ok((await prepareImage({ size: IMAGE_LIMIT + 1, arrayBuffer: assert.fail }, assert.fail)).error);
  assert.equal(cleanImage({ length: IMAGE_LIMIT + 1 }).status, 413);
});

// No process, filesystem writes, remote host, network, or model. Only simulate stream events.
function transport(...responses) {
  const calls = [];
  const spawn = (_, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = new EventEmitter();
    const call = { command: args.at(-1), stdin: options.stdio[0] };
    calls.push(call);
    child.kill = () => { call.killed = true; };
    child.stdin.end = b => { call.bytes = Buffer.from(b); };
    const response = responses.shift();
    if (response) queueMicrotask(() => {
      const [code, text] = typeof response === "function" ? response(call) : response;
      child.stdout.emit("data", Buffer.from(text));
      child.emit("close", code);
    });
    return child;
  };
  return { spawn, calls };
}
const receipt = call => [0, `SAVED ${sha(call.bytes)}\n`];

test("server filters again, uses anonymous safe paths and only publishes verified temporary files", async () => {
  const mock = transport(receipt);
  const store = createImageUploads(mock.spawn, () => []);
  const id = "a".repeat(32);
  const pending = store.upload(tagged, { id, name: "../../private;filename.jpeg" });
  assert.equal(store.lookup(id).state, "pending");
  const result = await pending;
  assert.equal(result.confirmedBy, "receipt");
  assert.equal(result.sha256, sha(sample));
  assert.equal(result.sizeBytes, sample.length);
  assert.ok(isSafeCageUploadPath(result.remotePath));
  assert.equal(store.lookup(id).remotePath, result.remotePath);
  assert.equal((await store.upload(tagged, { id })).remotePath, result.remotePath);
  assert.equal((await store.upload(jpeg(1), { id })).status, 409);
  assert.equal(mock.calls.length, 1);
  const [{ bytes, command }] = mock.calls;
  assert.deepEqual(bytes, sample);
  assert.doesNotMatch(command, /private|filename|chmod 644/);
  assert.match(command, /umask 077[\s\S]*mktemp[\s\S]*trap[\s\S]*sha256sum[\s\S]*MISMATCH[\s\S]*mv -T[\s\S]*SAVED[\s\S]*-mtime \+7/);
  assert.equal(store.lookup("bad").status, 400);
  assert.equal(store.lookup("b".repeat(32)).state, "unknown");
});

test("server denies unconfirmed originals, even with an invalid truthy flag", async () => {
  const mock = transport(receipt), store = createImageUploads(mock.spawn, () => []);
  for (const allowOriginal of [false, "true", 1]) assert.equal((await store.upload(jpeg(6), { allowOriginal })).status, 409);
  assert.equal((await store.upload(sample.subarray(0, 35), { allowOriginal: true })).status, 400);
  assert.equal(mock.calls.length, 0);
  const r = await store.upload(jpeg(6), { allowOriginal: true });
  assert.equal(r.privacy, "original-confirmed");
  assert.deepEqual(mock.calls[0].bytes, jpeg(6));
});

test("lost receipt or timeout permits only one read-only SHA-256 probe", async () => {
  for (const first of [null, [255, ""], [0, ""], [0, "SAVED wrong"]]) {
    const mock = transport(first, [0, `${sha(sample)}  -\n`]);
    const r = await publishImage(mock.spawn, [], path, sample, 8, 8);
    assert.equal(r.confirmedBy, "probe");
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.calls[1].stdin, "ignore");
    assert.equal(mock.calls[1].bytes, undefined);
    assert.match(mock.calls[1].command, /sha256sum </);
    assert.doesNotMatch(mock.calls[1].command, /mktemp|mkdir|mv |cat |find |>/);
  }
});

test("mismatch is not success, double timeout explicitly unknown, unsafe paths refused", async () => {
  const mismatch = transport([42, "MISMATCH"]);
  assert.equal((await publishImage(mismatch.spawn, [], path, sample)).status, 502);
  assert.equal(mismatch.calls.length, 1);
  const wrong = transport([1, ""], [0, `${"0".repeat(64)}  -`]);
  assert.equal((await publishImage(wrong.spawn, [], path, sample)).status, 502);
  const timeout = transport(null, null);
  assert.equal((await publishImage(timeout.spawn, [], path, sample, 5, 5)).state, "unknown");
  assert.ok(timeout.calls.every(c => c.killed));
  await assert.rejects(publishImage(timeout.spawn, [], path + ";exit", sample));
  assert.equal(timeout.calls.length, 2);
});

test("lost HTTP receipt only polls GET; no original filename, POST replay or unconfirmed flag", async () => {
  const copy = await prepareImage(new Blob([tagged]), assert.fail);
  const calls = [];
  const r = await sendImage(copy, async (url, options) => {
    calls.push({ url, ...options });
    if (calls.length === 1) throw Error();
    return { ok: true, json: async () => calls.length === 2 ? { ok: false, state: "pending" } : { ok: true, remotePath: path } };
  }, async () => {});
  assert.equal(r.remotePath, path);
  assert.deepEqual(calls.map(c => c.method), ["POST", "GET", "GET"]);
  assert.equal(calls[0].headers["X-Cage-Allow-Original"], undefined);
  assert.equal(calls[0].headers["X-Filename"], "image.png");
  assert.equal(calls[1].url, `/api/cli/upload-image?id=${calls[0].headers["X-Cage-Upload-Id"]}`);
  assert.equal(calls[1].body, undefined);
  assert.equal((await sendImage(copy, async () => { throw Error(); }, async () => {})).state, "unknown");
});

test("workbench sends a single bracketed path with source escapes, not literal ESC or double backslashes", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const lines = html.split("\n").filter(l => l.includes("active.ws.send(") && l.includes("r.remotePath"));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes("`\\x1b[200~${r.remotePath}\\x1b[201~ `"));
  assert.ok(!lines[0].includes("\x1b"));
});
