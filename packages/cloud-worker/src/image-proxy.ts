import { HOUSEHOLD_EPOCH_HEADER, IMAGE_CONTENT_SHA256_HEADER } from '@dafan/shared/sync';

import type { HouseholdHub } from './household-hub';
import { cloudError } from './http';
import {
  IMAGE_CHUNK_BYTES,
  type ImageRead,
  type ImageTarget,
  type PendingImageUpload,
} from './image-protocol';

const INTERNAL_ERROR = { code: 'INTERNAL_ERROR', status: 500 } as const;
const INVALID_FILE = { code: 'INVALID_FILE', status: 400 } as const;
const NOT_FOUND = { code: 'NOT_FOUND', status: 404 } as const;

export async function proxyImage(
  request: Request,
  url: URL,
  assetSha256: string,
  hub: DurableObjectStub<HouseholdHub>,
): Promise<Response> {
  const target: ImageTarget = { assetSha256, variant: url.searchParams.get('variant') };
  const authorization = request.headers.get('authorization');

  if (request.method === 'GET') {
    return readImageResponse(request, authorization, target, hub);
  }

  const preflight = await hub.preflightImage(authorization, {
    ...target,
    epoch: request.headers.get(HOUSEHOLD_EPOCH_HEADER),
    contentType: request.headers.get('content-type'),
    contentLength: request.headers.get('content-length'),
    contentSha256: request.headers.get(IMAGE_CONTENT_SHA256_HEADER),
  });
  if ('code' in preflight) return cloudError(preflight);
  if (preflight.kind === 'existing') return new Response(null, { status: 204 });
  if (!request.body) return cloudError(INVALID_FILE);

  const { upload } = preflight;
  // 先完整读取并校验，再写分块，避免校验失败留下孤儿块。
  const bytes = await readUploadBody(request.body, upload);
  if (!bytes) return cloudError(INVALID_FILE);

  const digest = await crypto.subtle.digest('SHA-256', bytes);
  if (toHex(digest) !== upload.contentSha256) return cloudError(INVALID_FILE);

  const writeFailure = await writeImageChunks(hub, upload, bytes);
  if (writeFailure) return writeFailure;

  try {
    const commit = await hub.commitImage(authorization, upload);
    if ('code' in commit) {
      return await dropChunks(hub, upload.objectKey, cloudError(commit));
    }
    const success = new Response(null, { status: 204 });
    return commit.kind === 'registered'
      ? success
      : await dropChunks(hub, upload.objectKey, success);
  } catch {
    return dropChunks(hub, upload.objectKey, cloudError(INTERNAL_ERROR));
  }
}

/** 首读 → 逐块拼装 → 末读复核；复核失败绝不返回字节。 */
async function readImageResponse(
  request: Request,
  authorization: string | null,
  target: ImageTarget,
  hub: DurableObjectStub<HouseholdHub>,
): Promise<Response> {
  const epoch = request.headers.get(HOUSEHOLD_EPOCH_HEADER);
  // 保持原有调用形状：未带 epoch 头时只传两个参数。
  const lookup =
    epoch === null
      ? await hub.readImage(authorization, target)
      : await hub.readImage(authorization, target, epoch);
  if ('code' in lookup) return cloudError(lookup);

  const bytes = await assembleImage(hub, lookup);
  if (!bytes) return cloudError(NOT_FOUND);

  const current =
    epoch === null
      ? await hub.readImage(authorization, target)
      : await hub.readImage(authorization, target, epoch);
  if ('code' in current || current.objectKey !== lookup.objectKey) {
    return cloudError('code' in current ? current : NOT_FOUND);
  }

  const headers = new Headers({
    'cache-control': 'private, no-store',
    'content-type': lookup.mimeType,
    'content-length': String(lookup.sizeBytes),
    'x-content-type-options': 'nosniff',
  });
  headers.set('etag', `"${lookup.contentSha256}"`);
  headers.set(IMAGE_CONTENT_SHA256_HEADER, lookup.contentSha256);
  return new Response(bytes, { headers });
}

async function assembleImage(
  hub: DurableObjectStub<HouseholdHub>,
  lookup: Extract<ImageRead, { kind: 'found' }>,
): Promise<Uint8Array | undefined> {
  // 块数与登记大小必须自洽；损坏数据按 404 处理，绝不越界写缓冲。
  if (lookup.chunkCount !== Math.ceil(lookup.sizeBytes / IMAGE_CHUNK_BYTES)) return undefined;
  const bytes = new Uint8Array(lookup.sizeBytes);
  for (let index = 0; index < lookup.chunkCount; index++) {
    const chunk = await hub.readImageChunk(lookup.objectKey, index);
    if (!chunk) return undefined;
    const expected = Math.min(IMAGE_CHUNK_BYTES, lookup.sizeBytes - index * IMAGE_CHUNK_BYTES);
    // 损坏或错位的块一律按 404 处理，绝不让 set 抛异常变成 500。
    if (chunk.byteLength !== expected) return undefined;
    bytes.set(new Uint8Array(chunk), index * IMAGE_CHUNK_BYTES);
  }
  return bytes;
}

/** 读完整个上传体并校验长度；超长或长度不符返回 undefined。 */
async function readUploadBody(
  body: ReadableStream,
  upload: PendingImageUpload,
): Promise<Uint8Array | undefined> {
  const reader = body.getReader();
  const bytes = new Uint8Array(upload.sizeBytes);
  let offset = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      offset += chunk.value.byteLength;
      if (offset > upload.sizeBytes) {
        await reader.cancel();
        return undefined;
      }
      bytes.set(chunk.value, offset - chunk.value.byteLength);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
  return offset === upload.sizeBytes ? bytes : undefined;
}

/** 按 1 MiB 切片写入暂存块；任一块失败时清理已写块并返回失败响应。 */
async function writeImageChunks(
  hub: DurableObjectStub<HouseholdHub>,
  upload: PendingImageUpload,
  bytes: Uint8Array,
): Promise<Response | undefined> {
  const chunkCount = Math.ceil(upload.sizeBytes / IMAGE_CHUNK_BYTES);
  for (let index = 0; index < chunkCount; index++) {
    const start = index * IMAGE_CHUNK_BYTES;
    // slice 复制出独立 ArrayBuffer，避免把整个上传体钉在内存里。
    const chunk = bytes.slice(start, Math.min(start + IMAGE_CHUNK_BYTES, bytes.length)).buffer;
    const result = await hub.putImageChunk(upload.objectKey, index, chunk);
    if ('code' in result) {
      return await dropChunks(hub, upload.objectKey, cloudError(result));
    }
  }
  return undefined;
}

async function dropChunks(
  hub: DurableObjectStub<HouseholdHub>,
  objectKey: string,
  response: Response,
): Promise<Response> {
  try {
    await hub.deleteImageChunks(objectKey);
    return response;
  } catch {
    return cloudError(INTERNAL_ERROR);
  }
}

function toHex(digest: ArrayBuffer): string {
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
