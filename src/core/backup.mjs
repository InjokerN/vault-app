// src/core/backup.mjs — 导出 / 导入加密备份、重新生成恢复码
// 规格：AGENT.md ② §3「加密备份格式」、ADR-020 / ADR-021、FR-SET2 / FR-SET3 / FR-K5、§5 验收第 8 条。
// 纯函数式，node 侧可测；不直接依赖任何浏览器 API。
//
// 设计要点：
//  · head 明文且自包含 wrapped_dek —— 本地数据清空后仍能靠「主密码 + 恢复码」解开 DEK
//  · payload 用 k_backup（从 DEK 派生的用途分离子密钥）再封一层，与记录密文格式不通用（ADR-021）
//  · 备份不含恢复码（Q11）；digest 先校验再解密，损坏明确报错、绝不静默清库（规则 6）
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { equalBytes } from '@noble/ciphers/utils.js';
import { encryptRecord, decryptRecord, buildAAD } from './aead.mjs';
import {
  deriveRawKey, deriveKEK, wrapDEK, unwrapDEK,
  generateSecretKey, secretKeyToBase32, base32ToSecretKey,
} from './keys.mjs';
import { verifyChain, recordHash, GENESIS, bytesToHex } from './hashchain.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();

// ADR-021：k_backup 从 DEK 派生，用途与「记录加密用的 DEK」分离。
// [未确认] 规格只要求用途分离，未规定常量；以下为推荐值，改动会使旧备份不可读。
const BK_SALT = enc.encode('vault/backup/salt/v1');
const BK_INFO = enc.encode('vault/backup/v1');
function deriveBackupKey(dek) {
  return hkdf(sha256, dek, BK_SALT, BK_INFO, 32);
}

// AAD 绑定规范化的 head，防止把别处密文替换进来 / 参数降级
function backupAAD(head) {
  return enc.encode('vault-backup:v1|' + JSON.stringify(head));
}

// [未确认] 容器为 JSON、摘要为 BLAKE2b-256。输入含 canonical(head)，任何字段被改都 detectable。
function digestOf(file) {
  const s = [
    file.format, String(file.schema), file.created,
    JSON.stringify(file.head), file.nonce, file.payload,
  ].join('|');
  // BLAKE2b-256：@noble/hashes 的 blake2b 默认输出 64B，须显式 dkLen:32 才与规格 <hex 64> 一致
  return bytesToHex(blake2b(enc.encode(s), { dkLen: 32 }));
}

// ── 纯 JS base64：node 与浏览器行为一致，不依赖 btoa/atob 的二进制字符串差异 ──
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function b64enc(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 3) {
    const a = u8[i];
    const b = i + 1 < u8.length ? u8[i + 1] : 0;
    const c = i + 2 < u8.length ? u8[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    s += B64[(n >>> 18) & 63] + B64[(n >>> 12) & 63]
      + (i + 1 < u8.length ? B64[(n >>> 6) & 63] : '=')
      + (i + 2 < u8.length ? B64[n & 63] : '=');
  }
  return s;
}
function b64dec(str) {
  const s = String(str).replace(/[^A-Za-z0-9+/=]/g, '');
  const v = ch => { const i = B64.indexOf(ch); return i < 0 ? 0 : i; };
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const n = (v(s[i]) << 18) | (v(s[i + 1]) << 12) | (v(s[i + 2]) << 6) | v(s[i + 3]);
    out.push((n >>> 16) & 255);
    if (s[i + 2] !== '=') out.push((n >>> 8) & 255);
    if (s[i + 3] !== '=') out.push(n & 255);
  }
  return new Uint8Array(out);
}

// 记录数组里的 Uint8Array 用 {__b64} 中转，与 browser-store.mjs 的约定一致
const replacer = (_k, v) => (v instanceof Uint8Array ? { __b64: b64enc(v) } : v);
const reviver = (_k, v) =>
  (v && typeof v === 'object' && typeof v.__b64 === 'string' ? b64dec(v.__b64) : v);

function assertShape(file) {
  const h = file && file.head;
  if (!file || file.format !== 'vault-backup' || file.schema !== 1
    || !h || typeof h.vaultId !== 'string' || typeof h.deviceId !== 'string'
    || !h.kdf || typeof h.salt !== 'string'
    || !h.wrapped_dek || typeof h.wrapped_dek.nonce !== 'string' || typeof h.wrapped_dek.ct !== 'string'
    || typeof file.nonce !== 'string' || typeof file.payload !== 'string'
    || typeof file.digest !== 'string' || typeof file.created !== 'string'
    || typeof h.segment_id === 'undefined') {
    throw new Error('E_BACKUP_FORMAT');
  }
}

// 导出：先校验哈希链完整（不导出损坏库），再用 k_backup 封装整条链。
export async function exportBackup(store, session, opts = {}) {
  const meta = await store.loadMeta();
  if (!meta) throw new Error('E_NO_VAULT');
  if (!(session && session.dek instanceof Uint8Array)) throw new Error('E_NO_VAULT');
  const records = await store.loadShard(meta.deviceId);
  // ctx 字段名沿用 session.mjs（vaultId / deviceId），否则 record_hash 重算不一致会误判损坏
  const v = verifyChain(records, {
    vaultId: meta.vaultId, deviceId: meta.deviceId, segment_id: meta.segment_id,
  });
  if (!v.ok) throw new Error('E_INTEGRITY_FAIL');
  const w = meta.wrapped_dek;
  const wct = w.ct ?? w.ciphertext;
  const head = {
    vaultId: meta.vaultId,
    deviceId: meta.deviceId,
    kdf: meta.kdf,
    salt: b64enc(meta.salt),
    wrapped_dek: { nonce: b64enc(w.nonce), ct: b64enc(wct) },
    segment_id: meta.segment_id,
    count: records.length,
    head_hash: v.head_hash,
  };
  const bk = deriveBackupKey(session.dek);
  const { nonce, ct } = encryptRecord(
    enc.encode(JSON.stringify(records, replacer)), bk, { aad: backupAAD(head) },
  );
  const file = {
    format: 'vault-backup',
    schema: 1,
    created: opts.created || new Date().toISOString(),
    head,
    nonce: b64enc(nonce),
    payload: b64enc(ct),
  };
  file.digest = digestOf(file);
  return file;
}

// 恢复净化（FR-SET3，YG 2026-11-17 拍板）：校验原始完整链通过后调用。
// 判定 tombstone 需解密看明文 {id,deleted:true}；过滤后重排 sequence + 重算
// record_hash 重建链（verifyChain 要求从 0 连续、prev_hash 严格链接，不能挖空）。
// 密文与 nonce 原样保留 → AAD 不变 → DEK 仍能解；只重建链外壳。
// 返回新链与新的 head_hash / count；若全被过滤则返回空链 + GENESIS。
function stripTombstones(records, dek, aad, chainCtx) {
  // 第一遍：解密每条，收集「被删除的 id」集合。
  // 一个 id 只要出现过 tombstone，就视为已删除——它和它的全部历史版本一并丢弃，
  // 否则过滤掉 tombstone 后旧版本会以「活跃条目」身份复活（不符「清空回收站」语义）。
  const decoded = [];
  const deletedIds = new Set();
  for (const rec of records) {
    let pt = null;
    try {
      const ptBytes = decryptRecord({ nonce: rec.nonce, ct: rec.ciphertext }, dek, aad);
      pt = JSON.parse(dec.decode(ptBytes));
    } catch {
      // 解密失败不应走到这里——importBackup 已在校验阶段验过链与摘要。
      // 保守起见：解不开的记录不参与删除判断、且一律保留（规则 6：不静默丢数据）。
      pt = null;
    }
    decoded.push({ rec, pt });
    if (pt && pt.deleted === true && pt.id) deletedIds.add(pt.id);
  }
  // 第二遍：丢弃 tombstone 本身，以及所有 id 属于 deletedIds 的历史版本。
  const kept = decoded
    .filter(({ pt }) => {
      if (!pt) return true;                       // 解不开的：保留
      if (pt.deleted === true) return false;      // tombstone：丢弃
      if (pt.id && deletedIds.has(pt.id)) return false; // 已删条目的旧版本：丢弃
      return true;
    })
    .map(x => x.rec);
  if (kept.length === records.length) {
    // 没有 tombstone，原链原样返回，head_hash 用校验阶段算出的值
    return { records: kept, head_hash: kept.length ? kept[kept.length - 1].record_hash : GENESIS };
  }
  // 重建链：sequence 从 0 递增，prev_hash 接前一条，record_hash 用与 verifyChain
  // 相同的 ctx 重算（保持字段名一致，hash 输入口径不变）。
  let prev = GENESIS;
  const rebuilt = kept.map((rec, seq) => {
    const rh = recordHash({
      ...chainCtx, sequence: seq, prev_hash: prev, nonce: rec.nonce, ciphertext: rec.ciphertext,
    });
    const out = { ...rec, sequence: seq, prev_hash: prev, record_hash: rh };
    prev = rh;
    return out;
  });
  return { records: rebuilt, head_hash: prev };
}

// 导入：整库覆盖（M1 范围）。任一环节失败都必须抛错且不写 store。
// FR-K7：额外接受 secretKey（16B）以复用接入码解析时解出的 Secret Key。
// 传入时忽略 recoveryCode，避免让用户为解快照再输一次同一恢复码；不传时行为完全不变。
export async function importBackup(store, file, { masterPassword, recoveryCode, secretKey } = {}) {
  assertShape(file);
  if (digestOf(file) !== file.digest) throw new Error('E_BACKUP_CORRUPT');
  if (!masterPassword || (!recoveryCode && !(secretKey instanceof Uint8Array))) {
    throw new TypeError('importBackup 需要 masterPassword 与 recoveryCode 或 secretKey');
  }
  const h = file.head;
  const salt = b64dec(h.salt);
  const wrapped = {
    nonce: b64dec(h.wrapped_dek.nonce),
    ct: b64dec(h.wrapped_dek.ct),
  };
  const sk = secretKey instanceof Uint8Array ? secretKey : base32ToSecretKey(String(recoveryCode).trim());
  if (sk.length !== 16) throw new Error('E_UNLOCK');
  const raw = deriveRawKey(masterPassword, salt);
  const kek = deriveKEK(raw, sk);
  const aad = buildAAD({
    vaultId: h.vaultId, deviceId: h.deviceId, schema: 1, kdf: h.kdf,
  });
  let dek;
  try {
    dek = unwrapDEK(wrapped, kek, aad);
  } catch {
    throw new Error('E_UNLOCK');
  }
  let records;
  try {
    const pt = decryptRecord(
      { nonce: b64dec(file.nonce), ct: b64dec(file.payload) },
      deriveBackupKey(dek), backupAAD(h),
    );
    records = JSON.parse(dec.decode(pt), reviver);
  } catch {
    throw new Error('E_BACKUP_CORRUPT');
  }
  if (!Array.isArray(records)) throw new Error('E_BACKUP_CORRUPT');
  const chainCtx = { vaultId: h.vaultId, deviceId: h.deviceId, segment_id: h.segment_id };
  const v = verifyChain(records, chainCtx);
  if (!v.ok) throw new Error('E_INTEGRITY_FAIL');
  if (h.head_hash && h.head_hash !== v.head_hash) throw new Error('E_BACKUP_CORRUPT');

  // 恢复净化（FR-SET3）：原始链已校验通过，落盘前丢弃所有 tombstone 并重建链。
  // 这样恢复完回收站为空、不留历史删除痕迹。密文/AAD 不动，只重建 sequence 与 hash 外壳。
  const clean = stripTombstones(records, dek, aad, chainCtx);
  const outRecords = clean.records;
  const meta = {
    vaultId: h.vaultId,
    deviceId: h.deviceId,
    salt,
    kdf: h.kdf,
    wrapped_dek: wrapped,
    segment_id: h.segment_id,
    count: outRecords.length,
    head_hash: clean.head_hash,
  };
  // FR-SET6：净化后的链必须先自检通过，才允许写盘。自检放在写盘之后会导致
  // 「抛错但新数据已落盘」，与「任一失败本机数据不动」的承诺冲突。
  const recheck = verifyChain(outRecords, chainCtx);
  if (!recheck.ok) throw new Error('E_INTEGRITY_FAIL');

  // FR-SET6：写盘顺序「先 shard 后 meta」。meta 是启动判定开关，最后写它，
  // 这样 shard 失败时用户看到的仍是旧金库，不会出现「新 meta + 旧 shard」的半写库。
  // 写前备份现场：目标 deviceId 的分片，以及旧 meta（用于失败回滚）。
  const prevMeta = await store.loadMeta();
  const prevShard = await store.loadShard(h.deviceId);
  let shardWritten = false;
  try {
    await store.saveShard(h.deviceId, outRecords);
    shardWritten = true;
    await store.saveMeta(meta);
  } catch (e) {
    // 尽力回滚：localStorage.setItem 是单键原子（失败时旧值不变），
    // 故只需在分片已写入、meta 写入失败时把分片写回；meta 若写失败则本来就没变。
    if (shardWritten) {
      try { await store.saveShard(h.deviceId, prevShard); } catch {}
    }
    if (prevMeta) {
      try { await store.saveMeta(prevMeta); } catch {}
    }
    throw new Error('E_RESTORE_WRITE: ' + ((e && e.message) || 'unknown'));
  }
  // count = 净化后落盘的记录数；UI 显示「恢复 N 条」以 loadEntries() 去重结果为准。
  return { meta, count: outRecords.length, dek, secretKey: sk };
}

// FR-K5：换 Secret Key 并重新封装同一个 DEK（记录不重加密）。
// 主密码必须先验证：否则会用错误 KEK 封装 DEK，导致金库连新恢复码都打不开。
export async function rotateRecoveryCode(store, session, { masterPassword } = {}) {
  const meta = await store.loadMeta();
  if (!meta) throw new Error('E_NO_VAULT');
  if (!(session && session.dek instanceof Uint8Array && session.secretKey instanceof Uint8Array)) {
    throw new Error('E_UNLOCK');
  }
  const aad = buildAAD({
    vaultId: meta.vaultId, deviceId: meta.deviceId, schema: 1, kdf: meta.kdf,
  });
  const raw = deriveRawKey(masterPassword, meta.salt);
  const oldKek = deriveKEK(raw, session.secretKey);
  let check;
  try {
    check = unwrapDEK(meta.wrapped_dek, oldKek, aad);
  } catch {
    throw new Error('E_UNLOCK');
  }
  if (!equalBytes(check, session.dek)) throw new Error('E_UNLOCK');
  const newSk = generateSecretKey();
  const newKek = deriveKEK(raw, newSk);
  meta.wrapped_dek = wrapDEK(session.dek, newKek, aad);
  await store.saveMeta(meta);
  return { recoveryCode: secretKeyToBase32(newSk), secretKey: newSk, meta };
}
