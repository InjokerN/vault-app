// test-atomic-restore.mjs — FR-SET6：自检前置 + 写盘失败回滚
import assert from 'node:assert/strict';
import { setupVault, addRecord, unlockVault } from './session.mjs';
import { exportBackup, importBackup } from './backup.mjs';

const MP = 'correct-horse-battery-staple-2026';
const gen = () => Math.random().toString(16).slice(2);

class MemStore {
  constructor() { this.meta = null; this.shards = new Map(); }
  async loadMeta() { return this.meta ? structuredClone(this.meta) : null; }
  async saveMeta(m) { this.meta = structuredClone(m); }
  async loadShard(d) { return this.shards.has(d) ? structuredClone(this.shards.get(d)) : []; }
  async saveShard(d, r) { this.shards.set(d, structuredClone(r)); }
}

function snapshot(store) {
  return JSON.stringify({ meta: store.meta, shards: [...store.shards.entries()] });
}

const source = new MemStore();
const created = await setupVault(source, { masterPassword: MP, deviceId: 'd1' });
const session = { vaultId: 'v1', deviceId: 'd1', dek: created.session.dek, secretKey: created.session.secretKey };
for (const title of ['alpha', 'beta', 'gamma']) {
  await addRecord(source, session, { plaintext: { id: gen(), title, fields: [] } });
}
const backup = await exportBackup(source, session);
const creds = { masterPassword: MP, recoveryCode: created.recoveryCode };

let pass = 0;
const check = (name, cond) => { assert.ok(cond, name); console.log(name + ': true'); pass++; };

// 1) 基准：正常恢复路径不受影响
{
  const target = new MemStore();
  const r = await importBackup(target, backup, creds);
  check('正常恢复写入 meta', (await target.loadMeta()) !== null);
  check('正常恢复写入 shard', (await target.loadShard('d1')).length === 3);
  check('正常恢复返回 dek', r.dek instanceof Uint8Array);
}

// 2) 写盘失败回滚：saveMeta 抛错时，shard 必须写回原值，meta 保持原值
{
  const target = new MemStore();
  const oldMeta = await setupVault(target, { masterPassword: 'old-vault-password-2026', deviceId: 'olddev' });
  const oldMetaSnap = await target.loadMeta();
  const oldShardSnap = await target.loadShard('olddev');
  await target.saveShard('d1', [{ old: true }]);

  const originalSaveMeta = target.saveMeta.bind(target);
  let calls = 0;
  target.saveMeta = async (m) => {
    calls++;
    if (calls === 1) throw new Error('E_QUOTA_SIM');
    return originalSaveMeta(m);
  };

  await assert.rejects(
    () => importBackup(target, backup, creds),
    (e) => e.message.includes('E_RESTORE_WRITE') && e.message.includes('E_QUOTA_SIM'),
  );
  check('meta 回滚为写前值', JSON.stringify(await target.loadMeta()) === JSON.stringify(oldMetaSnap));
  check('shard 回滚为写前值', JSON.stringify(await target.loadShard('d1')) === JSON.stringify([{ old: true }]));
  check('旧设备分片未被触碰', JSON.stringify(await target.loadShard('olddev')) === JSON.stringify(oldShardSnap));
  check('写前旧金库仍可解锁', !!(await unlockVault(target, {
    masterPassword: 'old-vault-password-2026',
    recoveryCode: oldMeta.recoveryCode,
    deviceId: 'olddev',
  })));
}

// 3) 失败不得留下「新 meta + 旧 shard」：saveShard 抛错时 meta 完全不动
{
  const target = new MemStore();
  await setupVault(target, { masterPassword: 'old-vault-password-2026', deviceId: 'd1' });
  const metaSnap = await target.loadMeta();
  const shardSnap = await target.loadShard('d1');
  target.saveShard = async () => { throw new Error('E_QUOTA_SIM'); };
  await assert.rejects(
    () => importBackup(target, backup, creds),
    (e) => e.message.includes('E_RESTORE_WRITE'),
  );
  check('shard 写失败时 meta 未动', JSON.stringify(await target.loadMeta()) === JSON.stringify(metaSnap));
  check('shard 写失败时 shard 未动', JSON.stringify(await target.loadShard('d1')) === JSON.stringify(shardSnap));
}

console.log('PASS ' + pass + ' checks');
