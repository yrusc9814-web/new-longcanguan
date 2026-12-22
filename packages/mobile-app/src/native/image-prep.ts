export const HD_UPLOAD_MAX_DIMENSION = 1920;
export const HD_UPLOAD_QUALITY = 0.85;
export const HD_UPLOAD_MAX_BYTES = 8 * 1024 * 1024;
export const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

export interface ResizedDimensions {
  width: number;
  height: number;
  scaled: boolean;
}

export interface PrepareImageOptions {
  maxDimension?: number;
  quality?: number;
  maxBytes?: number;
  fileName?: string;
}

/**
 * 解析 JPEG EXIF APP1 Orientation 标签（1..8）；非 JPEG 或无 EXIF 时返回 1（正向）。
 * 纯二进制解析，零三方依赖，用于不支持 `createImageBitmap({ imageOrientation: 'from-image' })` 的回退路径。
 */
export function parseJpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    const marker = view.getUint16(offset, false);
    offset += 2;
    if (marker === 0xffd9 || marker === 0xffda) break;
    if ((marker & 0xff00) !== 0xff00) break;
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
    if (marker === 0xffe1 && segmentLength >= 16) {
      const exifStart = offset + 2;
      if (
        bytes[exifStart] === 0x45 &&
        bytes[exifStart + 1] === 0x78 &&
        bytes[exifStart + 2] === 0x69 &&
        bytes[exifStart + 3] === 0x66 &&
        bytes[exifStart + 4] === 0x00 &&
        bytes[exifStart + 5] === 0x00
      ) {
        const tiffStart = exifStart + 6;
        if (tiffStart + 8 <= offset + segmentLength) {
          const byteOrder = view.getUint16(tiffStart, false);
          const littleEndian = byteOrder === 0x4949;
          if (littleEndian || byteOrder === 0x4d4d) {
            const firstIfdOffset = view.getUint32(tiffStart + 4, littleEndian);
            const ifdStart = tiffStart + firstIfdOffset;
            if (ifdStart + 2 <= offset + segmentLength) {
              const entries = view.getUint16(ifdStart, littleEndian);
              for (let i = 0; i < entries; i += 1) {
                const entryOffset = ifdStart + 2 + i * 12;
                if (entryOffset + 12 > offset + segmentLength) break;
                if (view.getUint16(entryOffset, littleEndian) === 0x0112) {
                  const orientation = view.getUint16(entryOffset + 8, littleEndian);
                  return orientation >= 1 && orientation <= 8 ? orientation : 1;
                }
              }
            }
          }
        }
      }
    }
    offset += segmentLength;
  }
  return 1;
}

/** 计算等比缩放后的目标宽高（最长边 <= maxDimension），支持 EXIF 5..8 旋转轴交换。 */
export function computeResizedDimensions(
  naturalWidth: number,
  naturalHeight: number,
  maxDimension = HD_UPLOAD_MAX_DIMENSION,
  orientation = 1,
): ResizedDimensions {
  const swapAxes = orientation >= 5 && orientation <= 8;
  const srcW = Math.max(1, Math.round(swapAxes ? naturalHeight : naturalWidth));
  const srcH = Math.max(1, Math.round(swapAxes ? naturalWidth : naturalHeight));
  const maxSide = Math.max(srcW, srcH);
  const limit = Math.max(1, Math.round(maxDimension));
  if (maxSide <= limit) {
    return { width: srcW, height: srcH, scaled: false };
  }
  const ratio = limit / maxSide;
  return {
    width: Math.max(1, Math.round(srcW * ratio)),
    height: Math.max(1, Math.round(srcH * ratio)),
    scaled: true,
  };
}

/** 在 Canvas 上应用 EXIF Orientation 变换矩阵，使绘制结果方向正置。 */
export function applyExifCanvasTransform(
  ctx: CanvasRenderingContext2D,
  orientation: number,
  targetWidth: number,
  targetHeight: number,
): void {
  switch (orientation) {
    case 2:
      ctx.transform(-1, 0, 0, 1, targetWidth, 0);
      break;
    case 3:
      ctx.transform(-1, 0, 0, -1, targetWidth, targetHeight);
      break;
    case 4:
      ctx.transform(1, 0, 0, -1, 0, targetHeight);
      break;
    case 5:
      ctx.transform(0, 1, 1, 0, 0, 0);
      break;
    case 6:
      ctx.transform(0, 1, -1, 0, targetWidth, 0);
      break;
    case 7:
      ctx.transform(0, -1, -1, 0, targetWidth, targetHeight);
      break;
    case 8:
      ctx.transform(0, -1, 1, 0, 0, targetHeight);
      break;
    default:
      break;
  }
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
      return;
    }
    try {
      const dataUrl = canvas.toDataURL(mimeType, quality);
      const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl);
      if (!match) {
        resolve(null);
        return;
      }
      const binary = atob(match[2]);
      const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
      resolve(new Blob([bytes], { type: match[1] }));
    } catch {
      resolve(null);
    }
  });
}

function normalizedFileName(originalName: string | undefined, mimeType: string): string {
  const base = String(originalName || 'upload')
    .replace(/\.[^.]+$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .slice(0, 48);
  const ext = mimeType === 'image/webp' ? 'webp' : 'jpg';
  return `${base || 'upload'}.${ext}`;
}

async function decodeWithImageElement(
  file: Blob,
): Promise<{ source: HTMLImageElement; width: number; height: number; close(): void }> {
  const url =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(file)
      : await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(reader.error || new Error('图片读取失败'));
          reader.readAsDataURL(file);
        });
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width || 0,
        height: img.naturalHeight || img.height || 0,
        close: () => {
          if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        },
      });
    };
    img.onerror = () => {
      if (url.startsWith('blob:')) URL.revokeObjectURL(url);
      reject(new Error('图片解码失败，请换一张重试'));
    };
    img.src = url;
  });
}

/**
 * 正式版 Android / Web 端上传前高清 EXIF 预压缩（对齐 V3_FULLSTACK_PLAN §4.11）：
 * - 按 EXIF 方向正置并等比缩放到最长边 <= 1920px（绝不触发后端 4096px / 10MB 413/422）；
 * - 优先导出 `image/webp`（质量 0.85），不支持时回退 `image/jpeg`（质量 0.85，透明图铺暖白底）；
 * - 若导出结果仍超过 8MB，自动降质重试至 <= 8MB。
 */
export async function prepareImageForUpload(
  file: Blob,
  options: PrepareImageOptions = {},
): Promise<File> {
  const maxDimension = options.maxDimension ?? HD_UPLOAD_MAX_DIMENSION;
  const baseQuality = options.quality ?? HD_UPLOAD_QUALITY;
  const maxBytes = options.maxBytes ?? HD_UPLOAD_MAX_BYTES;
  const rawType = String(file.type || '').toLowerCase();
  const rawName = options.fileName ?? (file instanceof File ? file.name : 'photo');
  if (rawType && !ALLOWED_IMAGE_MIME.has(rawType)) {
    throw new Error('仅支持 JPG / PNG / WebP 图片');
  }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    if (file instanceof File) return file;
    return new File([file], normalizedFileName(rawName, rawType || 'image/jpeg'), {
      type: rawType || 'image/jpeg',
    });
  }

  let orientation = 1;
  let drawSource: CanvasImageSource | null = null;
  let naturalWidth = 0;
  let naturalHeight = 0;
  let release = () => {};

  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      drawSource = bitmap;
      naturalWidth = bitmap.width;
      naturalHeight = bitmap.height;
      orientation = 1;
      release = () => {
        try {
          bitmap.close();
        } catch {
          // ignore
        }
      };
    } catch {
      // 回退到 Image + 手动 EXIF 方向解析
    }
  }

  if (!drawSource) {
    try {
      const headSlice = new Uint8Array(await file.slice(0, 128 * 1024).arrayBuffer());
      orientation = parseJpegExifOrientation(headSlice);
    } catch {
      orientation = 1;
    }
    const decoded = await decodeWithImageElement(file);
    drawSource = decoded.source;
    naturalWidth = decoded.width;
    naturalHeight = decoded.height;
    release = decoded.close;
  }

  try {
    if (!(naturalWidth > 0) || !(naturalHeight > 0)) {
      throw new Error('图片尺寸无效');
    }
    const target = computeResizedDimensions(naturalWidth, naturalHeight, maxDimension, orientation);
    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('当前环境不支持图片压缩画布');
    }
    const swapAxes = orientation >= 5 && orientation <= 8;
    const drawW = swapAxes ? target.height : target.width;
    const drawH = swapAxes ? target.width : target.height;
    const drawOnCanvas = (fillOpaqueBg: boolean) => {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (fillOpaqueBg) {
        ctx.fillStyle = '#FFFDF9';
        ctx.fillRect(0, 0, target.width, target.height);
      } else {
        ctx.clearRect(0, 0, target.width, target.height);
      }
      if (orientation !== 1) {
        applyExifCanvasTransform(ctx, orientation, target.width, target.height);
      }
      ctx.drawImage(drawSource!, 0, 0, drawW, drawH);
      ctx.restore();
    };

    const qualities = [baseQuality, Math.min(baseQuality, 0.75), 0.65];
    let encoded: Blob | null = null;
    for (const q of qualities) {
      drawOnCanvas(false);
      const webp = await canvasToBlob(canvas, 'image/webp', q);
      if (webp && webp.type === 'image/webp' && webp.size > 0) {
        encoded = webp;
      } else {
        drawOnCanvas(true);
        const jpeg = await canvasToBlob(canvas, 'image/jpeg', q);
        if (jpeg && jpeg.size > 0) encoded = jpeg;
      }
      if (encoded && encoded.size <= maxBytes) break;
    }
    if (!encoded || encoded.size === 0) {
      throw new Error('图片预压缩失败，请换一张重试');
    }
    if (encoded.size > maxBytes) {
      throw new Error('图片压缩后仍超出体积限制，请换一张较小的图片');
    }
    const outType = encoded.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
    return new File([encoded], normalizedFileName(rawName, outType), { type: outType });
  } finally {
    release();
  }
}

export interface ImagePrepBridge {
  readonly HD_UPLOAD_MAX_DIMENSION: number;
  readonly HD_UPLOAD_QUALITY: number;
  readonly HD_UPLOAD_MAX_BYTES: number;
  parseJpegExifOrientation: typeof parseJpegExifOrientation;
  computeResizedDimensions: typeof computeResizedDimensions;
  prepareImageForUpload: typeof prepareImageForUpload;
}

export const imagePrepBridge: ImagePrepBridge = Object.freeze({
  HD_UPLOAD_MAX_DIMENSION,
  HD_UPLOAD_QUALITY,
  HD_UPLOAD_MAX_BYTES,
  parseJpegExifOrientation,
  computeResizedDimensions,
  prepareImageForUpload,
});
