// Clipboard image helpers: recognise an image payload by its magic
// bytes and enforce the size cap before anything is copied, shown,
// or offered to a host. Pure logic over raw bytes.

export type ImageKind = 'png' | 'jpeg' | 'gif' | 'webp';

/** Local image handling cap. (Host sync, where a host supports it,
 *  may impose a smaller cap of its own.) */
export const MAX_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024;

export function sniffImageKind(bytes: Uint8Array): ImageKind | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
  ) {
    return 'gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

export function imageMimeType(kind: ImageKind): string {
  return `image/${kind}`;
}

/** Validate bytes as a clipboard image worth handling at all. */
export function checkClipboardImage(bytes: Uint8Array): { kind: ImageKind } | { error: 'too-large' | 'not-image' } {
  if (bytes.length > MAX_CLIPBOARD_IMAGE_BYTES) return { error: 'too-large' };
  const kind = sniffImageKind(bytes);
  return kind ? { kind } : { error: 'not-image' };
}
