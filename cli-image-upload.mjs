import { createHash, randomBytes } from "node:crypto";
import { isSafeCageUploadPath } from "./public/cli-helpers.mjs";
import { cleanImage } from "./public/cli-image-privacy.mjs";

const ROOT = "/home/dev/.claude/cage-uploads";
const unknown = () => ({ ok: false, status: 504, state: "unknown", error: "图片上传超时或回执丢失，结果未知，未重复上传" });
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

// The SSH process and its output are both bounded. Never forward stderr or exception details.
function exchange(spawn, args, command, bytes, timeout) {
  return new Promise(resolve => {
    let child, stdout = "", done = false;
    const finish = (code, stop = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (stop) { try { child?.kill(); } catch {} }
      resolve({ code, reply: stdout.trim() });
    };
    const timer = setTimeout(() => finish(null, true), timeout);
    try {
      child = spawn("ssh", ["-T", ...args, command], { windowsHide: true, stdio: [bytes ? "pipe" : "ignore", "pipe", "ignore"] });
      child.once("error", () => finish(null, true));
      child.once("close", code => finish(code));
      child.stdout.on("error", () => finish(null, true));
      child.stdout.on("data", chunk => {
        if (done) return;
        if (stdout.length + chunk.length > 256) return finish(null, true);
        stdout += chunk.toString("utf8");
      });
      if (bytes) {
        child.stdin.on("error", () => finish(null, true));
        child.stdin.end(bytes);
      }
    } catch { finish(null, true); }
  });
}

export async function publishImage(spawn, args, path, bytes, writeMs = 20000, verifyMs = 7000) {
  if (!isSafeCageUploadPath(path) || path !== path.trim()) throw new Error("Invalid image path");
  const dir = path.slice(0, path.lastIndexOf("/")), sha256 = hash(bytes);
  const guard = `[ ! -L '${ROOT}' ] && [ ! -L '${dir}' ]`;
  const command = `set -eu
umask 077
${guard} || exit 1
mkdir -p -- '${dir}'
tmp=$(mktemp '${dir}/.upload-XXXXXXXXXX')
trap 'rm -f -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$tmp"
sum=$(sha256sum < "$tmp")
[ "\${sum%% *}" = '${sha256}' ] || { printf 'MISMATCH\\n'; exit 42; }
mv -T -- "$tmp" '${path}'
trap - EXIT
printf 'SAVED %s\\n' '${sha256}'
find '${ROOT}' -type f -mtime +7 -delete 2>/dev/null || true`;
  const written = await exchange(spawn, args, command, bytes, writeMs);
  if (written.code === 0 && written.reply === `SAVED ${sha256}`) return { ok: true, sha256, confirmedBy: "receipt" };
  if (written.code === 42 && written.reply === "MISMATCH") {
    return { ok: false, status: 502, error: "图片 SHA-256 校验失败，未保存" };
  }
  // A disconnect can occur after rename. Never run a second writer, including on timeout.
  const probe = `${guard} && [ ! -L '${path}' ] && [ -f '${path}' ] && sha256sum < '${path}'`;
  const verified = await exchange(spawn, args, probe, null, verifyMs);
  if (verified.code === 0 && verified.reply === `${sha256}  -`) return { ok: true, sha256, confirmedBy: "probe" };
  if (verified.code === 0 && /^[a-f0-9]{64}  -$/.test(verified.reply)) {
    return { ok: false, status: 502, error: "远端图片 SHA-256 校验不一致" };
  }
  return unknown();
}

// Keep only short-lived receipts, never files. GET can recover a lost HTTP response without a POST replay.
export function createImageUploads(spawn, getArgs) {
  const receipts = new Map();
  const valid = id => typeof id === "string" && /^[0-9a-f]{32}$/.test(id);
  const invalid = { ok: false, status: 400, error: "图片请求标识无效" };
  function prune() {
    for (const [id, entry] of receipts) if (entry.expires <= Date.now()) receipts.delete(id);
  }
  return {
    lookup(id) {
      if (!valid(id)) return invalid;
      prune();
      return receipts.get(id)?.result ?? unknown();
    },
    async upload(input, { id = "", allowOriginal = false, name = "" } = {}) {
      if (id !== "" && !valid(id)) return invalid;
      const fmt = cleanImage(input);
      if (fmt.error) return { ok: false, ...fmt };
      if (fmt.needsConfirmation && allowOriginal !== true) {
        return { ok: false, status: 409, needsConfirmation: true, error: "无法可靠清理图片元数据，请先确认是否原样上传" };
      }
      const bytes = fmt.bytes ?? input;
      const entry = { digest: id && hash(bytes), expires: Date.now() + 300000, result: { ok: false, state: "pending", status: 202 } };
      if (id) {
        prune();
        const prior = receipts.get(id);
        if (prior) return prior.digest === entry.digest ? prior.result : { ...invalid, status: 409 };
        if (receipts.size >= 512) return { ok: false, status: 429, error: "图片请求过多，请稍后再试" };
        receipts.set(id, entry);
      }
      const now = new Date();
      const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(v => String(v).padStart(2, "0")).join("");
      const file = `image-${randomBytes(16).toString("hex")}.${fmt.ext}`;
      const remotePath = `${ROOT}/${day}/${file}`;
      const result = await publishImage(spawn, [...getArgs()], remotePath, bytes);
      entry.result = result.ok ? {
        ...result, remotePath, previewUrl: `/api/cli/image?path=${encodeURIComponent(remotePath)}`,
        name: file, mimeType: fmt.mime, sizeBytes: bytes.length, privacy: fmt.bytes ? "filtered" : "original-confirmed"
      } : result;
      // Old clients expect the display name on POST; don't store it or include it in the SSH command.
      return result.ok && name ? { ...entry.result, name: String(name).split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 180) || file } : entry.result;
    }
  };
}
