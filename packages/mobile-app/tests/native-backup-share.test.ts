import { describe, expect, it, vi } from 'vitest';
import {
  BACKUP_SHARE_DIALOG_TITLE,
  BACKUP_SHARE_TITLE,
  backupFileName,
  createBackupShare,
  type BackupShareDeps,
} from '../src/native/backup-share.js';

function createDeps(overrides: Partial<BackupShareDeps> = {}): BackupShareDeps & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    isNativeAndroid: () => true,
    async writeCacheFile(fileName, base64) {
      calls.push(`write:${fileName}:${base64}`);
      return { uri: `file://cache/${fileName}` };
    },
    async shareFile(options) {
      calls.push(`share:${options.url}`);
    },
    async deleteCacheFile(fileName) {
      calls.push(`delete:${fileName}`);
    },
    async blobToBase64(blob) {
      calls.push(`b64:${blob.size}`);
      return 'QUJD'; // 'ABC'
    },
    webDownload(blob) {
      calls.push(`web:${blob.size}`);
    },
    now: () => new Date(2026, 11, 3, 9, 30),
    ...overrides,
  };
}

function makeBlob(size = 10): Blob {
  return new Blob([new Uint8Array(size)], { type: 'application/zip' });
}

describe('backupFileName', () => {
  it('按本地时区生成文件名并补零', () => {
    expect(backupFileName(new Date(2026, 0, 3))).toBe('dafan-backup-2026-01-03.zip');
    expect(backupFileName(new Date(2026, 10, 27))).toBe('dafan-backup-2026-11-27.zip');
    expect(backupFileName(new Date(1999, 11, 31))).toBe('dafan-backup-1999-12-31.zip');
  });

  it('使用本地时区字段而非 UTC 字段', () => {
    // 本地时区固定构造：new Date(y, m, d) 使用本地字段，backupFileName 必须回显相同日期。
    expect(backupFileName(new Date(2026, 11, 3, 23, 59))).toBe('dafan-backup-2026-12-03.zip');
    expect(backupFileName(new Date(2027, 0, 1, 0, 0))).toBe('dafan-backup-2027-01-01.zip');
  });
});

describe('createBackupShare.export', () => {
  it('空 blob 抛错，不做任何写入或分享', async () => {
    const deps = createDeps();
    await expect(createBackupShare(deps).export(makeBlob(0))).rejects.toThrow('备份内容为空');
    expect(deps.calls).toEqual([]);
  });

  it('非原生走 webDownload，返回 downloaded，不调用任何原生方法', async () => {
    const deps = createDeps({ isNativeAndroid: () => false });
    const result = await createBackupShare(deps).export(makeBlob());
    expect(result).toBe('downloaded');
    expect(deps.calls).toEqual([`web:${makeBlob().size}`]);
  });

  it('原生调用顺序：base64 → 写缓存 → 分享 → 删除缓存，返回 shared', async () => {
    const deps = createDeps();
    const result = await createBackupShare(deps).export(makeBlob(7));
    expect(result).toBe('shared');
    expect(deps.calls).toEqual([
      'b64:7',
      `write:dafan-backup-2026-12-03.zip:QUJD`,
      'share:file://cache/dafan-backup-2026-12-03.zip',
      'delete:dafan-backup-2026-12-03.zip',
    ]);
  });

  it('share 参数使用常量标题与 dialogTitle', async () => {
    const deps = createDeps();
    const shareFile = vi.spyOn(deps, 'shareFile');
    await createBackupShare(deps).export(makeBlob());
    expect(shareFile).toHaveBeenCalledWith({
      title: BACKUP_SHARE_TITLE,
      url: 'file://cache/dafan-backup-2026-12-03.zip',
      dialogTitle: BACKUP_SHARE_DIALOG_TITLE,
    });
  });

  it('share 失败仍删除缓存并把错误向上抛', async () => {
    const deps = createDeps({
      shareFile: async () => {
        throw new Error('share rejected');
      },
    });
    await expect(createBackupShare(deps).export(makeBlob())).rejects.toThrow('share rejected');
    expect(deps.calls.at(-1)).toBe('delete:dafan-backup-2026-12-03.zip');
  });

  it('deleteCacheFile 清理失败不掩盖分享结果', async () => {
    const deps = createDeps({
      deleteCacheFile: async () => {
        throw new Error('cleanup failure');
      },
    });
    const result = await createBackupShare(deps).export(makeBlob());
    expect(result).toBe('shared');
  });

  it('writeCacheFile 失败时不调用 delete（无文件），错误向上抛', async () => {
    const deps = createDeps({
      writeCacheFile: async () => {
        throw new Error('write failure');
      },
    });
    await expect(createBackupShare(deps).export(makeBlob())).rejects.toThrow('write failure');
    expect(deps.calls.some((call) => call.startsWith('delete:'))).toBe(false);
  });

  it('base64 原样传给 writeCacheFile', async () => {
    const deps = createDeps({
      blobToBase64: async () => 'WFla',
    });
    const writeCacheFile = vi.spyOn(deps, 'writeCacheFile');
    await createBackupShare(deps).export(makeBlob());
    expect(writeCacheFile).toHaveBeenCalledWith('dafan-backup-2026-12-03.zip', 'WFla');
  });

  it('导出进行中再次触发直接拒绝且不并发写删，结束后释放锁可再次导出', async () => {
    let releaseShare: () => void = () => {};
    const shareGate = new Promise<void>((resolve) => {
      releaseShare = resolve;
    });
    let markShareStarted: () => void = () => {};
    const shareStarted = new Promise<void>((resolve) => {
      markShareStarted = resolve;
    });
    let shareCalls = 0;
    const deps = createDeps({
      async shareFile() {
        shareCalls += 1;
        if (shareCalls === 1) {
          markShareStarted();
          await shareGate;
        }
      },
    });
    const backupShare = createBackupShare(deps);

    const first = backupShare.export(makeBlob());
    await shareStarted;
    const callsBeforeSecond = [...deps.calls];
    expect(callsBeforeSecond).toEqual(['b64:10', 'write:dafan-backup-2026-12-03.zip:QUJD']);

    await expect(backupShare.export(makeBlob())).rejects.toThrow('正在导出备份，请稍候');
    expect(deps.calls).toEqual(callsBeforeSecond);
    expect(deps.calls.some((call) => call.startsWith('delete:'))).toBe(false);

    releaseShare();
    await expect(first).resolves.toBe('shared');
    expect(deps.calls.at(-1)).toBe('delete:dafan-backup-2026-12-03.zip');

    const third = await backupShare.export(makeBlob());
    expect(third).toBe('shared');
    expect(shareCalls).toBe(2);
    expect(deps.calls.filter((call) => call.startsWith('write:'))).toHaveLength(2);
    expect(deps.calls.filter((call) => call.startsWith('delete:'))).toHaveLength(2);
  });
});
