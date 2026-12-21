import { expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/db/database';
import { BUSINESS_INDEX_DDL, BUSINESS_TABLE_DDL, LOCAL_TABLE_DDL } from '../src/db/schema';
import { createNodeSqliteDriver, createTempDatabasePath } from './helpers/node-sqlite-driver';

const v1Outbox = `CREATE TABLE "sync_outbox" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "opId" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('upsert', 'delete')),
  "baseVersion" INTEGER,
  "payloadJson" TEXT,
  "epoch" INTEGER NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'pending' CHECK ("state" IN ('pending', 'inflight', 'dead')),
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "nextAttemptAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  UNIQUE ("opId"),
  UNIQUE ("entity", "entityId")
)`;
const now = '2026-11-20T00:00:00.000Z';

it('v1 库迁移失败可重试，迁移后重开保留业务数据、PIN 配置、游标及发件箱状态', async () => {
  const fixture = createTempDatabasePath('version-2');
  const driver = createNodeSqliteDriver({ path: fixture.path });
  try {
    for (const statement of [
      ...BUSINESS_TABLE_DDL,
      ...BUSINESS_INDEX_DDL,
      ...LOCAL_TABLE_DDL.filter(
        (ddl) =>
          !ddl.startsWith('CREATE TABLE "sync_outbox"') &&
          !ddl.startsWith('CREATE TABLE "sync_init_pages"'),
      ).map((ddl) => ddl.replace('    "latestSafetyBackup" TEXT,\n', '')),
    ]) {
      await driver.exec(statement);
    }
    await driver.exec(v1Outbox);
    await driver.exec(
      `CREATE INDEX "sync_outbox_state_createdAt_idx" ON "sync_outbox" ("state", "createdAt")`,
    );
    await driver.exec('PRAGMA user_version = 1');
    await driver.run(`INSERT INTO "Diner" ("id", "name", "updatedAt") VALUES ('d1', '甲', ?)`, [
      now,
    ]);
    await driver.run(
      `INSERT INTO "device_local_config" ("id", "pinEnabled", "updatedAt") VALUES (1, 1, ?)`,
      [now],
    );
    await driver.run(
      `INSERT INTO "sync_state" ("id", "epoch", "last_sync_seq", "updatedAt") VALUES (1, 7, 'cursor-7', ?)`,
      [now],
    );
    await driver.run(
      `INSERT INTO "sync_outbox" ("id", "opId", "entity", "entityId", "kind", "baseVersion", "payloadJson", "epoch", "state", "attemptCount", "lastError", "nextAttemptAt", "createdAt", "updatedAt")
      VALUES ('row1', 'op1', 'Diner', 'd1', 'upsert', 4, '{"name":"甲"}', 7, 'inflight', 2, 'retry', ?, ?, ?)`,
      [now, now, now],
    );
    const original = await driver.query<object>('SELECT * FROM "sync_outbox"');

    const failMigration = await openDatabase({
      migrate: false,
      driver: {
        ...driver,
        async exec(sql) {
          if (sql.startsWith('DROP TABLE "sync_outbox_v1"'))
            throw new Error('migration interrupted');
          await driver.exec(sql);
        },
      },
    });
    await expect(migrate(failMigration)).rejects.toThrow('migration interrupted');
    await expect(driver.query('PRAGMA user_version')).resolves.toEqual([{ user_version: 1 }]);
    await expect(driver.query('SELECT * FROM "sync_outbox"')).resolves.toEqual(original);
    await failMigration.close();

    for (let times = 0; times < 2; times += 1) {
      const migrated = await openDatabase({
        driver: createNodeSqliteDriver({ path: fixture.path }),
      });
      try {
        await migrate(migrated);
        await expect(migrated.query('PRAGMA user_version')).resolves.toEqual([{ user_version: 4 }]);
        await expect(migrated.query('SELECT * FROM "sync_outbox"')).resolves.toEqual(
          original.map((row) => ({ ...row, commandType: null, payloadHash: null })),
        );
        await expect(migrated.query('SELECT "name" FROM "Diner"')).resolves.toEqual([
          { name: '甲' },
        ]);
        await expect(
          migrated.query('SELECT "pinEnabled" FROM "device_local_config"'),
        ).resolves.toEqual([{ pinEnabled: 1 }]);
        await expect(
          migrated.query('SELECT "epoch", "last_sync_seq" FROM "sync_state"'),
        ).resolves.toEqual([{ epoch: 7, last_sync_seq: 'cursor-7' }]);
        await expect(migrated.query('PRAGMA foreign_key_check')).resolves.toEqual([]);
      } finally {
        await migrated.close();
      }
    }
  } finally {
    await driver.close();
    fixture.cleanup();
  }
});

it('v3 → v4 迁移幂等补齐 userOverride，并无损规整 Store（纯外卖清地址、双栖保留、avoidDishes 并入 notes 且不入发件箱）', async () => {
  const fixture = createTempDatabasePath('version-4');
  const driver = createNodeSqliteDriver({ path: fixture.path });
  try {
    for (const statement of [
      ...BUSINESS_TABLE_DDL.map((ddl) =>
        ddl.startsWith('CREATE TABLE "ShoppingListItem"')
          ? ddl.replace('    "userOverride" BOOLEAN NOT NULL DEFAULT false,\n', '')
          : ddl,
      ),
      ...BUSINESS_INDEX_DDL,
      ...LOCAL_TABLE_DDL,
    ]) {
      await driver.exec(statement);
    }
    await driver.exec('PRAGMA user_version = 3');
    await driver.run(
      `INSERT INTO "ShoppingList" ("id","name","status","version","createdAt","updatedAt")
       VALUES ('list-1','默认清单','ACTIVE',1,?,?)`,
      [now, now],
    );
    await driver.run(
      `INSERT INTO "ShoppingListItem"
        ("id","shoppingListId","ingredientNameSnapshot","sourceType","completed","sortOrder","createdAt","updatedAt")
       VALUES ('item-1','list-1','番茄','MANUAL',0,0,?,?)`,
      [now, now],
    );
    // 1. 纯外卖店铺：清空 address，avoidDishes 去前缀并入空 notes
    await driver.run(
      `INSERT INTO "Store"
        ("id","name","address","supportsDineIn","supportsTakeout","avoidDishes","notes","version","createdAt","updatedAt")
       VALUES ('s-takeout','纯外卖粥铺','老地址1号',0,1,'⚠️ 避雷：咸蛋黄偏咸',NULL,2,?,?)`,
      [now, now],
    );
    // 2. 双栖老店铺：保留 address，avoidDishes 追加到已有 notes
    await driver.run(
      `INSERT INTO "Store"
        ("id","name","address","supportsDineIn","supportsTakeout","avoidDishes","notes","version","createdAt","updatedAt")
       VALUES ('s-both','堂食外卖小馆','中山路88号',1,1,'踩雷: 柠檬茶太甜','周末排队久',3,?,?)`,
      [now, now],
    );
    // 3. 纯堂食店铺：保留 address，notes 已含该内容时不重复拼接
    await driver.run(
      `INSERT INTO "Store"
        ("id","name","address","supportsDineIn","supportsTakeout","avoidDishes","notes","version","createdAt","updatedAt")
       VALUES ('s-dinein','巷口面馆','延安路12号',1,0,'避雷：牛腩偏柴','牛腩偏柴，浇头不错',1,?,?)`,
      [now, now],
    );

    for (let times = 0; times < 2; times += 1) {
      const migrated = await openDatabase({
        driver: createNodeSqliteDriver({ path: fixture.path }),
      });
      try {
        await expect(migrated.query('PRAGMA user_version')).resolves.toEqual([{ user_version: 4 }]);
        await expect(
          migrated.query('SELECT "id", "userOverride" FROM "ShoppingListItem"'),
        ).resolves.toEqual([{ id: 'item-1', userOverride: 0 }]);
        await expect(
          migrated.query(
            'SELECT "id", "address", "avoidDishes", "notes", "version" FROM "Store" ORDER BY "id"',
          ),
        ).resolves.toEqual([
          {
            id: 's-both',
            address: '中山路88号',
            avoidDishes: '踩雷: 柠檬茶太甜',
            notes: '周末排队久\n柠檬茶太甜',
            version: 3,
          },
          {
            id: 's-dinein',
            address: '延安路12号',
            avoidDishes: '避雷：牛腩偏柴',
            notes: '牛腩偏柴，浇头不错',
            version: 1,
          },
          {
            id: 's-takeout',
            address: null,
            avoidDishes: '⚠️ 避雷：咸蛋黄偏咸',
            notes: '咸蛋黄偏咸',
            version: 2,
          },
        ]);
        await expect(migrated.query('SELECT * FROM "sync_outbox"')).resolves.toEqual([]);
        await expect(migrated.query('PRAGMA foreign_key_check')).resolves.toEqual([]);
      } finally {
        await migrated.close();
      }
    }
  } finally {
    await driver.close();
    fixture.cleanup();
  }
});
