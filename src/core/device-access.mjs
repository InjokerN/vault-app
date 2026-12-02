// src/core/device-access.mjs — FR-K7 设备接入码：用恢复码派生的独立密钥
// 加密 repo / branch / PAT，让第二台设备无需重跑 GitHub PAT 流程即可配置同步。
// 规格：AGENT.md ② §3「设备接入码格式」、③ §1.1–1.6（白名单 / AAD / 用途分离）。
// 纯逻辑，不触网、不依赖浏览器 API，node 侧可测。
//
// 安全边界（规则 5 不假装安全）：
//  · 接入码含明文 PAT，仅靠恢复码派生的密钥保护 —— 必须与恢复码分开传；
//  · 轮换恢复码后 Secret Key 改变，旧接入码立即作废；
//  · 解析失败一律 E_ACCESS_CODE，绝不回填任何配置（避免半配置状态）。
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { encryptRecord, decryptRecord, NONCE_LEN } from './aead.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();

const PREFIX = 'VAULT-ACCESS-v1.';
const A_SALT = enc.encode('vault/access/salt/v1');
const A_INFO = enc.encode('vault/access/v1');

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function b64uEnc(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 3) {
    const a = u8[i], b = i + 1 < u8.length ? u8[i + 1] : 0, c = i + 2 < u8.length ? u8[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    s += B64U[(n >>> 18) & 63] + B64U[(n >>> 12) & 63];
    if (i + 1 < u8.length) s += B64U[(n >>> 6) & 63];
    if (i + 2 < u8.length) s += B64U[n & 63];
  }
  return s;
}
function b64uDec(str) {
  const s = String(str).replace(/[^A-Za-z0-9_-]/g, '');
  const v = ch => { const i = B64U.indexOf(ch); return i < 0 ? 0 : i; };
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const a = v(s[i]), b = v(s[i + 1]), c = v(s[i + 2]), d = v(s[i + 3]);
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out.push((n >>> 16) & 255);
    if (i + 2 < s.length) out.push((n >>> 8) & 255);
    if (i + 3 < s.length) out.push(n & 255);
  }
  return new Uint8Array(out);
}

function deriveAccessKey(secretKey) {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== 16) {
    throw new Error('E_ACCESS_CODE');
  }
  return hkdf(sha256, secretKey, A_SALT, A_INFO, 32);
}

function accessAAD(vaultId) {
  return enc.encode('vault-access:v1|vaultId=' + String(vaultId || ''));
}

function fail() { throw new Error('E_ACCESS_CODE'); }

// 生成接入码。需要 secretKey（16B，恢复码二进制）与 vaultId。
// config = { repo, branch, pat }。返回带前缀的文本码。
export function generateAccessCode(secretKey, vaultId, config) {
  const key = deriveAccessKey(secretKey);
  const repo = String((config && config.repo) || '').trim();
  const branch = String((config && config.branch) || '').trim() || 'main';
  // 兼容调用方字段名：pat（规格）或 token（syncConfig 的字段名）。
  const pat = String((config && (config.pat || config.token)) || '').trim();
  if (repo.split('/').length !== 2 || !pat) fail();
  const payload = {
    v: 1, repo, branch, pat,
    created: new Date().toISOString(),
  };
  const { nonce, ct } = encryptRecord(enc.encode(JSON.stringify(payload)), key, {
    aad: accessAAD(vaultId),
  });
  // vaultId 明文放外层供无 meta 的恢复端构造 AAD；它同时被 AEAD 的 AAD 保护，改即解密失败。
  const body = b64uEnc(enc.encode(JSON.stringify({
    v: 1, vaultId: String(vaultId || ''), n: b64uEnc(nonce), ct: b64uEnc(ct),
  })));
  return PREFIX + body;
}

// 解析接入码。需要 secretKey（由用户手输的恢复码解码）。
// vaultId 从码内明文读取（无 meta 的恢复端也能用），且被 AAD 保护，篡改即失败。
// 成功返回 { vaultId, repo, branch, pat, created }；任何失败抛 E_ACCESS_CODE。
export function parseAccessCode(code, secretKey, expectedVaultId) {
  try {
    if (typeof code !== 'string' || !code.startsWith(PREFIX)) fail();
    const key = deriveAccessKey(secretKey);
    const raw = dec.decode(b64uDec(code.slice(PREFIX.length)));
    const env = JSON.parse(raw);
    if (!env || env.v !== 1 || typeof env.n !== 'string' || typeof env.ct !== 'string'
      || typeof env.vaultId !== 'string' || !env.vaultId) fail();
    // 若调用方提供了期望 vaultId（已有 meta 的设备），必须匹配，防止接错金库。
    if (expectedVaultId && env.vaultId !== expectedVaultId) fail();
    const nonce = b64uDec(env.n), ct = b64uDec(env.ct);
    if (nonce.length !== NONCE_LEN || ct.length === 0) fail();
    const pt = dec.decode(decryptRecord({ nonce, ct }, key, accessAAD(env.vaultId)));
    const payload = JSON.parse(pt);
    if (!payload || payload.v !== 1) fail();
    const repo = String(payload.repo || '').trim();
    const branch = String(payload.branch || '').trim() || 'main';
    const pat = String(payload.pat || '').trim();
    if (repo.split('/').length !== 2 || !pat) fail();
    return { vaultId: env.vaultId, repo, branch, pat, created: String(payload.created || '') };
  } catch {
    fail();
  }
}
