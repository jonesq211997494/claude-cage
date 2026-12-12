import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

// Ed25519 公钥（仅用于验签，无法伪造或篡改到期时间）
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAtBdXsWm+0Qydpkv7GXS/3jApN/eB3ueRB6wtvZ6coDU=
-----END PUBLIC KEY-----`;

const PUBLIC_KEY = crypto.createPublicKey(PUBLIC_KEY_PEM);

const DATA_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".claude-cage"), "ClaudeCage");
const LICENSE_FILE = path.join(DATA_DIR, "license.key");
const HWM_FILE = path.join(DATA_DIR, ".hwm");

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function fromB64Url(s) {
  let t = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (t.length % 4) t += "=";
  return Buffer.from(t, "base64");
}

let cachedMachineId = null;

export function getMachineId() {
  if (cachedMachineId) return cachedMachineId;
  let seed = os.hostname() + "|" + os.arch() + "|" + (os.cpus()[0]?.model || "");
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid"],
      { encoding: "utf8", timeout: 4000, windowsHide: true }
    ).trim();
    if (out) seed = out;
  } catch {}
  const hex = crypto.createHash("sha256").update("claude-cage-mid:" + seed).digest("hex").toUpperCase();
  cachedMachineId = `CAGE-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
  return cachedMachineId;
}

// 防回调系统时间绕过到期：维护单调递增高水位时间戳
function getMonotonicNow() {
  const realNow = Date.now();
  let hwm = realNow;
  try {
    ensureDataDir();
    if (fs.existsSync(HWM_FILE)) {
      const prev = Number(fs.readFileSync(HWM_FILE, "utf8").trim());
      if (Number.isFinite(prev) && prev > hwm) hwm = prev;
    }
    if (realNow >= hwm) {
      fs.writeFileSync(HWM_FILE, String(realNow), "utf8");
    }
  } catch {}
  return hwm;
}

export function verifyLicenseKey(rawKey) {
  const key = String(rawKey || "").trim();
  const machineId = getMachineId();
  if (!key) {
    return { valid: false, reason: "MISSING", message: "尚未激活授权密钥", machineId };
  }
  if (!key.startsWith("CAGE-") || !key.includes(".")) {
    return { valid: false, reason: "INVALID_FORMAT", message: "密钥格式不正确（应以 CAGE- 开头）", machineId };
  }
  try {
    const body = key.slice(5);
    const dot = body.indexOf(".");
    const payloadB64 = body.slice(0, dot);
    const sigB64 = body.slice(dot + 1);
    const sigBuf = fromB64Url(sigB64);

    const okSig = crypto.verify(null, Buffer.from(payloadB64, "ascii"), PUBLIC_KEY, sigBuf);
    if (!okSig) {
      return { valid: false, reason: "BAD_SIGNATURE", message: "密钥签名无效或已被篡改", machineId };
    }

    const payload = JSON.parse(fromB64Url(payloadB64).toString("utf8"));
    if (!payload || typeof payload.exp !== "number") {
      return { valid: false, reason: "BAD_PAYLOAD", message: "密钥内容损坏", machineId };
    }

    if (payload.mid && String(payload.mid).toUpperCase() !== machineId) {
      return {
        valid: false,
        reason: "MACHINE_MISMATCH",
        message: `此密钥已绑定其他设备 (${payload.mid})，无法在本机 (${machineId}) 使用`,
        machineId
      };
    }

    const now = getMonotonicNow();
    if (now > payload.exp) {
      return {
        valid: false,
        reason: "EXPIRED",
        message: `授权密钥已于 ${new Date(payload.exp).toLocaleString("zh-CN", { hour12: false })} 到期，请联系管理员续期`,
        expiresAt: new Date(payload.exp).toISOString(),
        user: payload.user,
        id: payload.id,
        machineId
      };
    }

    const remainMs = payload.exp - now;
    const remainDays = Math.max(0, Math.ceil(remainMs / 86400000));
    return {
      valid: true,
      id: payload.id,
      user: payload.user || "授权用户",
      boundMachine: payload.mid || "不限设备",
      issuedAt: new Date(payload.iat || now).toISOString(),
      expiresAt: new Date(payload.exp).toISOString(),
      remainDays,
      machineId
    };
  } catch {
    return { valid: false, reason: "PARSE_ERROR", message: "密钥解析失败，请确认复制完整", machineId };
  }
}

export function getLicenseStatus() {
  let raw = "";
  try {
    if (fs.existsSync(LICENSE_FILE)) raw = fs.readFileSync(LICENSE_FILE, "utf8").trim();
  } catch {}
  return verifyLicenseKey(raw);
}

export function activateLicenseKey(rawKey) {
  const check = verifyLicenseKey(rawKey);
  if (!check.valid) return check;
  ensureDataDir();
  fs.writeFileSync(LICENSE_FILE, String(rawKey).trim() + "\n", "utf8");
  return check;
}

export function clearLicenseKey() {
  try { if (fs.existsSync(LICENSE_FILE)) fs.unlinkSync(LICENSE_FILE); } catch {}
  return getLicenseStatus();
}
