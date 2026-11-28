/**
 * Prepares a company ID file in the browser before upload. Phone photos are often larger than the request size the host
 * accepts, so a large image is resized and re-encoded as JPEG until it fits. A PDF can't be shrunk here, so a large PDF is
 * refused with a clear message. The server still checks the type and size, as before.
 */

/** The server's own limit (see app/api/it-run/upload/company-id/route.ts). */
export const SERVER_MAX_BYTES = 5 * 1024 * 1024;
/** Kept below the host's request limit, with room for the form fields. */
export const TARGET_BYTES = 3.5 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_DIMENSION = 2200;
const QUALITIES = [0.85, 0.75, 0.65, 0.55];

export type PreparedUpload = { ok: true; file: File } | { ok: false; error: string };

/** Whether a file can be sent as it is. */
export function fitsWithoutChange(file: { size: number }): boolean {
  return file.size <= TARGET_BYTES;
}

/** Re-encodes an image as JPEG within the size target. Returns null when no setting gets it small enough. */
export function encodeWithinTarget(
  width: number,
  height: number,
  encode: (w: number, h: number, quality: number) => Promise<Blob | null>,
): Promise<Blob | null> {
  const scale = Math.min(1, MAX_DIMENSION / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  return (async () => {
    for (const q of QUALITIES) {
      const blob = await encode(w, h, q);
      if (blob && blob.size <= TARGET_BYTES) return blob;
    }
    return null;
  })();
}

export async function prepareCompanyIdFile(file: File): Promise<PreparedUpload> {
  if (fitsWithoutChange(file)) return { ok: true, file };
  if (!IMAGE_TYPES.includes(file.type)) {
    return { ok: false, error: "This PDF is too large to upload. Please upload a JPG or PNG photo instead, or a smaller PDF." };
  }
  try {
    const bitmap = await createImageBitmap(file);
    const encode = async (w: number, h: number, quality: number): Promise<Blob | null> => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      // White behind the image, so transparent PNGs don't turn black when encoded as JPEG
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap, 0, 0, w, h);
      return new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
    };
    const blob = await encodeWithinTarget(bitmap.width, bitmap.height, encode);
    bitmap.close();
    if (!blob) return { ok: false, error: "This photo is too large to upload. Please take it again at a lower resolution, or choose another photo." };
    const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
    return { ok: true, file: new File([blob], name, { type: "image/jpeg" }) };
  } catch {
    return { ok: false, error: "We couldn't prepare this photo. Please try a different photo." };
  }
}
