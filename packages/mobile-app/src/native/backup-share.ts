import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

export const BACKUP_SHARE_TITLE = '陈饱饱饭桌备份';
export const BACKUP_SHARE_DIALOG_TITLE = '导出本地备份';

/** dafan-backup-YYYY-MM-DD.zip，使用本地时区并补零。 */
export function backupFileName(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `dafan-backup-${year}-${month}-${day}.zip`;
}

export interface BackupShareDeps {
  isNativeAndroid(): boolean;
  writeCacheFile(fileName: string, base64: string): Promise<{ uri: string }>;
  shareFile(options: { title: string; url: string; dialogTitle: string }): Promise<void>;
  deleteCacheFile(fileName: string): Promise<void>;
  blobToBase64(blob: Blob): Promise<string>;
  webDownload(blob: Blob): void;
  now(): Date;
}

export function createBackupShare(deps: BackupShareDeps): {
  export(blob: Blob): Promise<'shared' | 'downloaded'>;
} {
  let exporting = false;
  return {
    async export(blob) {
      if (blob.size === 0) throw new Error('备份内容为空');
      if (exporting) throw new Error('正在导出备份，请稍候');
      exporting = true;
      try {
        if (!deps.isNativeAndroid()) {
          deps.webDownload(blob);
          return 'downloaded';
        }

        const fileName = backupFileName(deps.now());
        const base64 = await deps.blobToBase64(blob);
        const { uri } = await deps.writeCacheFile(fileName, base64);
        try {
          await deps.shareFile({
            title: BACKUP_SHARE_TITLE,
            url: uri,
            dialogTitle: BACKUP_SHARE_DIALOG_TITLE,
          });
          return 'shared';
        } finally {
          try {
            await deps.deleteCacheFile(fileName);
          } catch {
            // 清理失败不掩盖分享结果。
          }
        }
      } finally {
        exporting = false;
      }
    },
  };
}

function blobToBase64ViaFileReader(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result);
      const commaIndex = result.indexOf(',');
      resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取备份内容失败'));
    reader.readAsDataURL(blob);
  });
}

/** 生产适配器：只在被调用时访问 Capacitor 插件。 */
export function createCapacitorBackupShareDeps(): BackupShareDeps {
  return {
    isNativeAndroid() {
      return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    },
    async writeCacheFile(fileName, base64) {
      await Filesystem.writeFile({
        path: fileName,
        data: base64,
        directory: Directory.Cache,
      });
      const uri = await Filesystem.getUri({
        path: fileName,
        directory: Directory.Cache,
      });
      return { uri: uri.uri };
    },
    async shareFile(options) {
      await Share.share(options);
    },
    async deleteCacheFile(fileName) {
      await Filesystem.deleteFile({
        path: fileName,
        directory: Directory.Cache,
      });
    },
    blobToBase64: blobToBase64ViaFileReader,
    webDownload(blob) {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = backupFileName(new Date());
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    },
    now() {
      return new Date();
    },
  };
}
