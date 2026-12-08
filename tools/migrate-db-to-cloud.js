#!/usr/bin/env node
'use strict';
/* 把本机 data/skyline-db.json 迁移到云 PostgreSQL。
   用法：DATABASE_URL="postgres://..." node tools/migrate-db-to-cloud.js ./data/skyline-db.json [--force]
   默认云库已有数据时拒绝覆盖；--force 才会覆盖。 */
const fs = require('fs');
const path = require('path');
let pg;
try { pg = require('pg'); } catch (e) {
  console.error('缺少 pg，请先在项目目录执行 npm install');
  process.exit(1);
}
const url = String(process.env.DATABASE_URL || '').trim();
if (!url) { console.error('请设置 DATABASE_URL'); process.exit(1); }
const file = path.resolve(process.argv[2] || 'data/skyline-db.json');
const force = process.argv.includes('--force');
if (!fs.existsSync(file)) { console.error('找不到文件:', file); process.exit(1); }
let payload;
try { payload = JSON.parse(fs.readFileSync(file, 'utf8')); }
catch (e) { console.error('JSON 读取失败:', e.message); process.exit(1); }
function poolConfig() {
  let local = false;
  try { local = ['localhost', '127.0.0.1', '::1', 'db', 'postgres', 'database'].includes(new URL(url).hostname); } catch (_) { }
  const mode = String(process.env.PGSSL || '').toLowerCase();
  let ssl = local ? false : { rejectUnauthorized: false };
  if (mode === 'disable' || mode === '0' || mode === 'false') ssl = false;
  else if (mode === 'require') ssl = { rejectUnauthorized: false };
  return { connectionString: url, ssl, max: 2, connectionTimeoutMillis: 12000 };
}
(async () => {
  const pool = new pg.Pool(poolConfig());
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS skyline_state (
      id SMALLINT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT skyline_state_single_row CHECK (id = 1)
    )`);
    const cur = await pool.query('SELECT updated_at FROM skyline_state WHERE id = 1');
    if (cur.rows.length && !force) {
      console.error('云库已有数据。为防误覆盖已停止；确认要覆盖请加 --force');
      process.exit(2);
    }
    await pool.query(
      'INSERT INTO skyline_state (id, payload, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()',
      [JSON.stringify(payload)]
    );
    console.log('迁移完成：', file, '→ PostgreSQL');
  } catch (e) {
    console.error('迁移失败:', e.message);
    process.exit(1);
  } finally {
    await pool.end().catch(() => {});
  }
})();
