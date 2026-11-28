/**
 * Floutage automatique des visages, dans le navigateur.
 *
 * Les photos ne sont jamais modifiées dans le stockage : à l'affichage, on
 * repère les visages avec le détecteur gratuit YuNet (OpenCV, licence MIT,
 * fichier public/models/face_detection_yunet_2023mar.onnx) exécuté par
 * onnxruntime-web, puis on pixelise chaque visage sur une copie de l'image.
 *
 * Pour trouver aussi les petits visages dans les foules, l'image est analysée
 * deux fois : en entier, puis agrandie et découpée en carreaux de 640 px.
 */
import type { InferenceSession, Tensor } from 'onnxruntime-web';

const ORT_VERSION = '1.22.0';
const MODEL_URL = '/models/face_detection_yunet_2023mar.onnx';
const SIZE = 640; // taille d'entrée du modèle
const STEP = 480; // pas entre deux carreaux (chevauchement de 160 px)
const SCORE_MIN = 0.45;
/** Une « grande » détection peu sûre est souvent une pancarte : on l'ignore. */
const BIG_FACE_RATIO = 0.12;
const BIG_FACE_SCORE_MIN = 0.75;

type Box = { x: number; y: number; w: number; h: number; score: number };

let sessionPromise: Promise<{ ort: typeof import('onnxruntime-web'); session: InferenceSession }> | null =
  null;

function loadSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort = await import('onnxruntime-web/wasm');
      ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
      ort.env.wasm.numThreads = 1;
      const session = await ort.InferenceSession.create(MODEL_URL, { executionProviders: ['wasm'] });
      return { ort, session };
    })();
    sessionPromise.catch(() => {
      sessionPromise = null; // nouvel essai au prochain affichage
    });
  }
  return sessionPromise;
}

/** Passe un carreau 640×640 dans le modèle et décode les visages trouvés. */
async function detectTile(
  ort: typeof import('onnxruntime-web'),
  session: InferenceSession,
  ctx: CanvasRenderingContext2D
): Promise<Box[]> {
  const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
  const plane = SIZE * SIZE;
  const input = new Float32Array(3 * plane);
  // Le modèle attend des pixels BGR de 0 à 255, canal par canal.
  for (let i = 0; i < plane; i++) {
    input[i] = data[i * 4 + 2];
    input[plane + i] = data[i * 4 + 1];
    input[2 * plane + i] = data[i * 4];
  }
  const out = await session.run({ input: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });
  const boxes: Box[] = [];
  for (const stride of [8, 16, 32]) {
    const cls = (out[`cls_${stride}`] as Tensor).data as Float32Array;
    const obj = (out[`obj_${stride}`] as Tensor).data as Float32Array;
    const bbox = (out[`bbox_${stride}`] as Tensor).data as Float32Array;
    const cols = SIZE / stride;
    for (let i = 0; i < cls.length; i++) {
      const c = Math.min(Math.max(cls[i], 0), 1);
      const o = Math.min(Math.max(obj[i], 0), 1);
      const score = Math.sqrt(c * o);
      if (score < SCORE_MIN) continue;
      const row = Math.floor(i / cols);
      const col = i % cols;
      const cx = (col + bbox[i * 4]) * stride;
      const cy = (row + bbox[i * 4 + 1]) * stride;
      const w = Math.exp(bbox[i * 4 + 2]) * stride;
      const h = Math.exp(bbox[i * 4 + 3]) * stride;
      boxes.push({ x: cx - w / 2, y: cy - h / 2, w, h, score });
    }
  }
  return boxes;
}

function iou(a: Box, b: Box) {
  const iw = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const ih = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = iw * ih;
  return inter / (a.w * a.h + b.w * b.h - inter + 1e-9);
}

function tileStarts(length: number) {
  if (length <= SIZE) return [0];
  const starts: number[] = [];
  for (let s = 0; s + SIZE <= length; s += STEP) starts.push(s);
  if (starts[starts.length - 1] + SIZE < length) starts.push(length - SIZE);
  return starts;
}

export async function detectFaces(img: HTMLImageElement): Promise<Box[]> {
  const { ort, session } = await loadSession();
  const W = img.naturalWidth;
  const H = img.naturalHeight;
  const longest = Math.max(W, H);
  const tile = document.createElement('canvas');
  tile.width = SIZE;
  tile.height = SIZE;
  const ctx = tile.getContext('2d', { willReadFrequently: true })!;

  const found: Box[] = [];
  for (const target of new Set([SIZE, Math.min(1920, 2 * longest)])) {
    const k = target / longest;
    const sw = Math.round(W * k);
    const sh = Math.round(H * k);
    for (const y0 of tileStarts(sh)) {
      for (const x0 of tileStarts(sw)) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, SIZE, SIZE);
        ctx.drawImage(img, -x0, -y0, sw, sh);
        for (const b of await detectTile(ort, session, ctx)) {
          const box = { x: (b.x + x0) / k, y: (b.y + y0) / k, w: b.w / k, h: b.h / k, score: b.score };
          if (box.w / W > BIG_FACE_RATIO && box.score < BIG_FACE_SCORE_MIN) continue;
          found.push(box);
        }
      }
    }
  }

  // Fusion des doublons (carreaux qui se chevauchent, deux échelles)
  found.sort((a, b) => b.score - a.score);
  const kept: Box[] = [];
  for (const b of found) if (kept.every((k) => iou(b, k) < 0.3)) kept.push(b);
  return kept;
}

/** Pixelise les visages et renvoie l'image floutée sous forme d'URL locale. */
async function blurImage(src: string): Promise<string> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';
  img.src = src;
  await img.decode();

  const faces = await detectFaces(img);
  if (faces.length === 0) return src;

  const W = img.naturalWidth;
  const H = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, 0, 0);

  const small = document.createElement('canvas');
  const sctx = small.getContext('2d')!;
  for (const f of faces) {
    // Zone un peu plus large que le visage (cheveux, menton)
    const x0 = Math.max(0, f.x - f.w * 0.35);
    const y0 = Math.max(0, f.y - f.h * 0.45);
    const x1 = Math.min(W, f.x + f.w * 1.35);
    const y1 = Math.min(H, f.y + f.h * 1.35);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 2 || h < 2) continue;
    // Pixelisation : on réduit la zone à ~7 blocs de large puis on la réagrandit
    const blocks = 7;
    small.width = blocks;
    small.height = Math.max(1, Math.round((blocks * h) / w));
    sctx.drawImage(canvas, x0, y0, w, h, 0, 0, small.width, small.height);
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(x0 + w / 2, y0 + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(small, 0, 0, small.width, small.height, x0, y0, w, h);
    ctx.restore();
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  if (!blob) throw new Error('Image floutée impossible à créer');
  return URL.createObjectURL(blob);
}

// Une photo n'est traitée qu'une fois, et une seule à la fois pour ne pas
// bloquer le navigateur.
const cache = new Map<string, Promise<string>>();
let queue: Promise<unknown> = Promise.resolve();

export function getBlurredUrl(src: string): Promise<string> {
  let result = cache.get(src);
  if (!result) {
    result = queue.then(() => blurImage(src));
    queue = result.catch(() => undefined);
    result.catch(() => cache.delete(src));
    cache.set(src, result);
  }
  return result;
}
