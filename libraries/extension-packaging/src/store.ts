import { PackageError } from "./errors";

export interface StoredObject {
  key: string;
  // S3 LastModified; null when the backend does not report one.
  lastModified: string | null;
}

export interface PackageStore {
  put(
    key: string,
    bytes: Uint8Array<ArrayBuffer>,
    checksum: string
  ): Promise<void>;
  // When supplied, the checksum must match the bytes before they are returned.
  get(
    key: string,
    checksum?: string,
    maxBytes?: number
  ): Promise<Uint8Array<ArrayBuffer> | null>;
  delete(key: string): Promise<void>;
  // Keys under prefix, oldest first. Bulk listing for one-off audits —
  // there is no live listing path in request handling.
  list(prefix: string): Promise<StoredObject[]>;
}

export interface PackageUploadStore extends PackageStore {
  authorizeUpload(
    key: string,
    bytes: number,
    checksum: string,
    expiresAt: number
  ): Promise<{ url: string; headers: Record<string, string> }>;
  head(key: string): Promise<{ bytes: number; checksum: string | null } | null>;
}

export async function boundedBytes(
  body: ReadableStream<Uint8Array> | null,
  limit: number
) {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new PackageError(
          "BODY_TOO_LARGE",
          "Upload exceeds size limit",
          413
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
