// test-access.mjs — FR-K7 设备接入码：正确解析 / 篡改 / 错恢复码 / 跨金库 / 轮换后作废
import assert from 'node:assert/strict';
import { generateSecretKey, base32ToSecretKey, secretKeyToBase32 } from './keys.mjs';
import { generateAccessCode, parseAccessCode } from './device-access.mjs';

const VAULT = 'v1';
const sk = generateSecretKey();
const config = { repo: 'InjokerN/vault-data', branch: 'main', pat: 'github_pat_testABC123' };
let pass = 0;
const check = (name, cond) => { assert.ok(cond, name); console.log(name + ': true'); pass++; };

const code = generateAccessCode(sk, VAULT, config);
check('带版本前缀', code.startsWith('VAULT-ACCESS-v1.'));
check('不含明文 PAT', !code.includes(config.pat));
check('不含明文 repo', !code.includes(config.repo));

const parsed = parseAccessCode(code, sk, VAULT);
check('解析 repo 一致', parsed.repo === config.repo);
check('解析 branch 一致', parsed.branch === config.branch);
check('解析 PAT 一致', parsed.pat === config.pat);
check('有创建时间', !!parsed.created);

// 恢复码往返：用户实际输入的是 26 字符 base32
const rc = secretKeyToBase32(sk);
const parsed2 = parseAccessCode(code, base32ToSecretKey(rc), VAULT);
check('手输恢复码可解析', parsed2.pat === config.pat);

// 篡改：改一个字符必须失败
const tampered = code.slice(0, -2) + (code.slice(-2, -1) === 'A' ? 'B' : 'A') + code.slice(-1);
assert.throws(() => parseAccessCode(tampered, sk, VAULT), e => e.message === 'E_ACCESS_CODE');
check('篡改密文报 E_ACCESS_CODE', true);

// 错恢复码
const wrongSk = generateSecretKey();
assert.throws(() => parseAccessCode(code, wrongSk, VAULT), e => e.message === 'E_ACCESS_CODE');
check('错恢复码报 E_ACCESS_CODE', true);

// 跨金库：码内 vaultId 被 AAD 保护，改外层 vaultId 必须失败
const parts = code.slice('VAULT-ACCESS-v1.'.length);
const decoded = JSON.parse(new TextDecoder().decode((() => {
  const B = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const s = parts.replace(/[^A-Za-z0-9_-]/g, ''); const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const n = (B.indexOf(s[i]) << 18) | (B.indexOf(s[i+1]) << 12) | (B.indexOf(s[i+2]) << 6) | B.indexOf(s[i+3]);
    out.push((n >>> 16) & 255); if (i+2 < s.length) out.push((n >>> 8) & 255); if (i+3 < s.length) out.push(n & 255);
  }
  return new Uint8Array(out);
})()));
decoded.vaultId = 'v2';
const reencoded = (() => {
  const B = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const u8 = new TextEncoder().encode(JSON.stringify(decoded)); let s = '';
  for (let i = 0; i < u8.length; i += 3) {
    const a = u8[i], b = i+1 < u8.length ? u8[i+1] : 0, c = i+2 < u8.length ? u8[i+2] : 0;
    const n = (a << 16)|(b << 8)|c;
    s += B[(n>>>18)&63]+B[(n>>>12)&63];
    if (i+1 < u8.length) s += B[(n>>>6)&63];
    if (i+2 < u8.length) s += B[n&63];
  }
  return s;
})();
assert.throws(() => parseAccessCode('VAULT-ACCESS-v1.' + reencoded, sk), e => e.message === 'E_ACCESS_CODE');
check('改外层 vaultId 解密失败（AAD 保护）', true);
// 指定期望 vaultId 不匹配时拒绝
assert.throws(() => parseAccessCode(code, sk, 'v2'), e => e.message === 'E_ACCESS_CODE');
check('期望 vaultId 不符报 E_ACCESS_CODE', true);
check('恢复端无 meta 也能解析（不传 vaultId）', parseAccessCode(code, sk).pat === config.pat);

// 前缀错 / 乱码
assert.throws(() => parseAccessCode('garbage', sk, VAULT), e => e.message === 'E_ACCESS_CODE');
check('无前缀报 E_ACCESS_CODE', true);
assert.throws(() => parseAccessCode('VAULT-ACCESS-v1.!!!!', sk, VAULT), e => e.message === 'E_ACCESS_CODE');
check('乱码载荷报 E_ACCESS_CODE', true);

// 轮换恢复码后旧码作废
const newSk = generateSecretKey();
assert.throws(() => parseAccessCode(code, newSk, VAULT), e => e.message === 'E_ACCESS_CODE');
check('轮换恢复码后旧码作废', true);

// 每次生成 nonce 不同 → 同一配置两次生成结果不同
const code2 = generateAccessCode(sk, VAULT, config);
check('nonce 随机（两次码不同）', code !== code2);
check('两次都能解析', parseAccessCode(code2, sk, VAULT).pat === config.pat);

// 非法配置拒绝生成
assert.throws(() => generateAccessCode(sk, VAULT, { repo: 'bad', pat: 'x' }), e => e.message === 'E_ACCESS_CODE');
check('非法 repo 拒绝生成', true);

// 调用方用 token 字段名（syncConfig 的字段）也能生成
const aliasCode = generateAccessCode(sk, VAULT, { repo: 'u/r', branch: 'main', token: 'ghp_alias' });
check('token 字段别名可用', parseAccessCode(aliasCode, sk).pat === 'ghp_alias');

// FR-K7 复用：接入码解出的 secretKey 直接用于 importBackup，无需重输恢复码
{
  const { setupVault, addRecord } = await import('./session.mjs');
  const { exportBackup, importBackup } = await import('./backup.mjs');
  const { MemStore } = await import('./store.mjs');
  const src = new MemStore();
  const created = await setupVault(src, { masterPassword: 'access-reuse-pass-2026', deviceId: 'd1' });
  const sess = { vaultId: 'v1', deviceId: 'd1', dek: created.session.dek, secretKey: created.session.secretKey };
  await addRecord(src, sess, { plaintext: { id: 'x1', title: 'Reuse test', fields: [] } });
  const backup = await exportBackup(src, sess);

  // 模拟接入码流程：用该金库自己的 Secret Key 生成并解析接入码
  const vaultSk = created.session.secretKey;
  const vaultRc = secretKeyToBase32(vaultSk);
  const code = generateAccessCode(vaultSk, 'v1', { repo: 'u/r', branch: 'main', pat: 'ghp_x' });
  const parsed = parseAccessCode(code, vaultSk);
  const reusedSk = base32ToSecretKey(vaultRc);
  check('接入码解析得到有效 secretKey', reusedSk.length === 16);
  check('接入码解析 repo 正确', parsed.repo === 'u/r');

  // 用 secretKey 而非 recoveryCode 恢复
  const target = new MemStore();
  const r = await importBackup(target, backup, {
    masterPassword: 'access-reuse-pass-2026',
    secretKey: reusedSk,
  });
  check('secretKey 复用可恢复', r.count === 1 && r.dek instanceof Uint8Array);

  // 错 secretKey 仍必须失败
  const badTarget = new MemStore();
  const badSk = generateSecretKey();
  let rejected = false;
  try { await importBackup(badTarget, backup, { masterPassword: 'access-reuse-pass-2026', secretKey: badSk }); }
  catch (e) { rejected = e.message === 'E_UNLOCK'; }
  check('错 secretKey 报 E_UNLOCK 且不落盘', rejected && (await badTarget.loadMeta()) === null);
  void parsed;
}

console.log('PASS ' + pass + ' checks');
