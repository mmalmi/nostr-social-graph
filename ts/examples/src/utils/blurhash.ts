const DIGIT_CHARACTERS =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";

const DIGIT_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < DIGIT_CHARACTERS.length; i++) {
  DIGIT_LOOKUP[DIGIT_CHARACTERS.charCodeAt(i)] = i;
}

function decode83(str: string, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) {
    const code = str.charCodeAt(i);
    const digit = code < 128 ? DIGIT_LOOKUP[code] : -1;
    if (digit < 0) return -1;
    value = value * 83 + digit;
  }
  return value;
}

function sRGBToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function linearToSRGB(value: number): number {
  const v = Math.max(0, Math.min(1, value));
  if (v <= 0.0031308) {
    return Math.trunc(v * 12.92 * 255 + 0.5);
  }
  return Math.trunc((1.055 * Math.pow(v, 1 / 2.4) - 0.055) * 255 + 0.5);
}

function signPow(val: number, exp: number): number {
  return Math.sign(val) * Math.pow(Math.abs(val), exp);
}

function decodeDC(value: number): [number, number, number] {
  const intR = value >> 16;
  const intG = (value >> 8) & 255;
  const intB = value & 255;
  return [sRGBToLinear(intR), sRGBToLinear(intG), sRGBToLinear(intB)];
}

function decodeAC(value: number, maximumValue: number): [number, number, number] {
  const quantR = Math.floor(value / (19 * 19));
  const quantG = Math.floor(value / 19) % 19;
  const quantB = value % 19;
  return [
    signPow((quantR - 9) / 9, 2.0) * maximumValue,
    signPow((quantG - 9) / 9, 2.0) * maximumValue,
    signPow((quantB - 9) / 9, 2.0) * maximumValue,
  ];
}

export function isValidBlurhash(hash: string | undefined | null): hash is string {
  if (typeof hash !== "string" || hash.length < 6 || hash.length > 168) {
    return false;
  }
  const sizeFlag = decode83(hash, 0, 1);
  if (sizeFlag < 0) return false;
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;
  if (hash.length !== 4 + 2 * numX * numY) {
    return false;
  }
  for (let i = 1; i < hash.length; i++) {
    const code = hash.charCodeAt(i);
    if (code >= 128 || DIGIT_LOOKUP[code] < 0) return false;
  }
  return true;
}

/**
 * Decode a BlurHash string into RGBA pixel bytes (`width * height * 4`).
 * Pure spec-exact implementation with zero external dependencies.
 */
export function decodeBlurhash(
  hash: string,
  width: number,
  height: number,
  punch = 1
): Uint8ClampedArray | null {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  if (!isValidBlurhash(hash)) return null;

  const sizeFlag = decode83(hash, 0, 1);
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;

  const quantisedMax = decode83(hash, 1, 2);
  const maximumValue = ((quantisedMax + 1) / 166) * Math.max(0.1, punch);

  const count = numX * numY;
  const colorsR = new Float64Array(count);
  const colorsG = new Float64Array(count);
  const colorsB = new Float64Array(count);

  const dc = decodeDC(decode83(hash, 2, 6));
  colorsR[0] = dc[0];
  colorsG[0] = dc[1];
  colorsB[0] = dc[2];

  for (let i = 1; i < count; i++) {
    const ac = decodeAC(decode83(hash, 4 + i * 2, 6 + i * 2), maximumValue);
    colorsR[i] = ac[0];
    colorsG[i] = ac[1];
    colorsB[i] = ac[2];
  }

  const cosX = new Float64Array(w * numX);
  for (let x = 0; x < w; x++) {
    for (let i = 0; i < numX; i++) {
      cosX[x * numX + i] = Math.cos((Math.PI * x * i) / w);
    }
  }
  const cosY = new Float64Array(h * numY);
  for (let y = 0; y < h; y++) {
    for (let j = 0; j < numY; j++) {
      cosY[y * numY + j] = Math.cos((Math.PI * y * j) / h);
    }
  }

  const pixels = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const yOff = y * numY;
    for (let x = 0; x < w; x++) {
      const xOff = x * numX;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let j = 0; j < numY; j++) {
        const cy = cosY[yOff + j];
        const row = j * numX;
        for (let i = 0; i < numX; i++) {
          const basis = cosX[xOff + i] * cy;
          const idx = row + i;
          r += colorsR[idx] * basis;
          g += colorsG[idx] * basis;
          b += colorsB[idx] * basis;
        }
      }
      const p = (y * w + x) * 4;
      pixels[p] = linearToSRGB(r);
      pixels[p + 1] = linearToSRGB(g);
      pixels[p + 2] = linearToSRGB(b);
      pixels[p + 3] = 255;
    }
  }
  return pixels;
}

export function parseImetaDim(raw: string | undefined): { width: number; height: number } | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(\d{1,5})\s*[x×]\s*(\d{1,5})$/i);
  if (!match) return null;
  const width = Number.parseInt(match[1], 10);
  const height = Number.parseInt(match[2], 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

export function resolveBlurhashPreviewDimensions(
  width?: number,
  height?: number,
  maxSize = 32
): { width: number; height: number } {
  const safeMax = Math.max(8, Math.min(64, Math.floor(maxSize)));
  if (width && height && width > 0 && height > 0) {
    const ratio = Math.max(0.25, Math.min(4, width / height));
    if (ratio >= 1) {
      return {
        width: safeMax,
        height: Math.max(4, Math.round(safeMax / ratio)),
      };
    }
    return {
      width: Math.max(4, Math.round(safeMax * ratio)),
      height: safeMax,
    };
  }
  return { width: safeMax, height: Math.max(4, Math.round(safeMax * 0.75)) };
}

const MAX_BLURHASH_CACHE = 256;
const blurhashDataUrlCache = new Map<string, string>();

export function blurhashToDataUrl(
  hash: string | undefined,
  width?: number,
  height?: number,
  maxSize = 32
): string | null {
  if (!isValidBlurhash(hash) || typeof document === "undefined") {
    return null;
  }
  const dims = resolveBlurhashPreviewDimensions(width, height, maxSize);
  const key = `${hash}:${dims.width}x${dims.height}`;
  const cached = blurhashDataUrlCache.get(key);
  if (cached) {
    blurhashDataUrlCache.delete(key);
    blurhashDataUrlCache.set(key, cached);
    return cached;
  }

  const pixels = decodeBlurhash(hash, dims.width, dims.height);
  if (!pixels) return null;

  const canvas = document.createElement("canvas");
  canvas.width = dims.width;
  canvas.height = dims.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const imageData = ctx.createImageData(dims.width, dims.height);
  imageData.data.set(pixels);
  ctx.putImageData(imageData, 0, 0);
  const dataUrl = canvas.toDataURL("image/png");

  if (blurhashDataUrlCache.size >= MAX_BLURHASH_CACHE) {
    const oldest = blurhashDataUrlCache.keys().next().value;
    if (oldest !== undefined) blurhashDataUrlCache.delete(oldest);
  }
  blurhashDataUrlCache.set(key, dataUrl);
  return dataUrl;
}

export interface LoadedImageThumbnail {
  src: string;
  width: number;
  height: number;
  square: boolean;
}

const MAX_THUMBNAIL_CACHE = 256;
const loadedThumbnails = new Map<string, LoadedImageThumbnail>();

/**
 * Remember an already-decoded resized image thumbnail in memory so fullscreen modal opens
 * can show it immediately as a blurred placeholder while the full-resolution image loads.
 */
export function rememberLoadedImageThumbnail(
  originalUrl: string,
  entry: LoadedImageThumbnail
): void {
  const key = originalUrl.trim();
  const src = entry.src.trim();
  if (!key || !src || entry.width <= 0 || entry.height <= 0) return;

  const existing = loadedThumbnails.get(key);
  if (existing) {
    // Prefer non-square over square crops, and higher-resolution over lower-resolution
    if (!existing.square && entry.square) return;
    const sameShape = existing.square === entry.square;
    if (sameShape && existing.width * existing.height > entry.width * entry.height) {
      return;
    }
    loadedThumbnails.delete(key);
  } else if (loadedThumbnails.size >= MAX_THUMBNAIL_CACHE) {
    const oldest = loadedThumbnails.keys().next().value;
    if (oldest !== undefined) loadedThumbnails.delete(oldest);
  }
  loadedThumbnails.set(key, { ...entry, src });
}

export function getLoadedImageThumbnail(originalUrl: string): LoadedImageThumbnail | null {
  const key = originalUrl.trim();
  if (!key) return null;
  return loadedThumbnails.get(key) ?? null;
}

export function clearLoadedImageThumbnails(): void {
  loadedThumbnails.clear();
}

export interface ModalImagePlaceholder {
  src: string;
  kind: "thumbnail" | "blurhash";
  aspectRatio?: number;
  isSquareCrop: boolean;
}

/**
 * Pick the best instant placeholder for a fullscreen modal image:
 * 1) Non-square in-memory loaded thumbnail (exact full-frame detail, blurred smoothly)
 * 2) Decoded NIP-92 BlurHash (exact full-frame color/composition)
 * 3) Square in-memory loaded thumbnail (e.g. avatar or square grid tile without blurhash)
 */
export function selectModalImagePlaceholder(params: {
  url: string;
  blurhash?: string;
  width?: number;
  height?: number;
}): ModalImagePlaceholder | null {
  const thumb = getLoadedImageThumbnail(params.url);
  const metaRatio =
    params.width && params.height && params.width > 0 && params.height > 0
      ? params.width / params.height
      : undefined;

  if (thumb && !thumb.square) {
    return {
      src: thumb.src,
      kind: "thumbnail",
      aspectRatio: metaRatio ?? thumb.width / thumb.height,
      isSquareCrop: false,
    };
  }

  const blurhashUrl = blurhashToDataUrl(params.blurhash, params.width, params.height);
  if (blurhashUrl) {
    return {
      src: blurhashUrl,
      kind: "blurhash",
      aspectRatio: metaRatio ?? 4 / 3,
      isSquareCrop: false,
    };
  }

  if (thumb) {
    return {
      src: thumb.src,
      kind: "thumbnail",
      aspectRatio: metaRatio ?? thumb.width / thumb.height,
      isSquareCrop: thumb.square,
    };
  }

  return null;
}
