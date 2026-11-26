import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { createHash } from "node:crypto";

const execFileAsync = promisify(execFile);
const MAX_FILE_BYTES = readLimit();
const SHORT_LIMIT_SECONDS = 10;
const SIDES = [512, 384, 256, 192, 128, 64];
const FPS_VALUES = [30, 25, 20, 15, 12, 10, 8, 6, 5, 4, 3, 2, 1];

function readLimit() {
  const parsed = Number.parseInt(process.env.MAX_STICKER_BYTES || "1000000", 10);
  if (!Number.isInteger(parsed) || parsed < 100_000 || parsed > 1_000_000) {
    throw new Error("MAX_STICKER_BYTES debe ser un entero entre 100000 y 1000000.");
  }
  return parsed;
}

function executable(envName, fallback) {
  return process.env[envName] || fallback;
}

async function run(command, args, timeout = 120_000) {
  try {
    return await execFileAsync(command, args, {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout,
      windowsHide: true,
    });
  } catch (error) {
    const detail = error.stderr?.trim() || error.message;
    throw new Error(`${command} falló: ${detail}`, { cause: error });
  }
}

async function probe(inputPath) {
  const { stdout } = await run(executable("FFPROBE_PATH", "ffprobe"), [
    "-v", "error",
    "-show_entries", "format=duration,format_name:stream=codec_type,width,height,duration,pix_fmt",
    "-of", "json",
    inputPath,
  ]);
  const result = JSON.parse(stdout);
  const streams = result.streams || [];
  const video = streams.find((stream) => stream.codec_type === "video");
  if (!video) throw new Error("El archivo no contiene una pista de video o imagen compatible.");
  const formatDuration = Number(result.format?.duration);
  const streamDuration = Number(video.duration);
  const parsedDuration = Number.isFinite(formatDuration) && formatDuration > 0
    ? formatDuration
    : streamDuration;
  const suffix = extname(inputPath).toLowerCase();
  const isGif = suffix === ".gif" || result.format?.format_name?.split(",").includes("gif");
  const isKnownStill = [".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff"].includes(suffix);
  const isStill = isKnownStill || ((!Number.isFinite(parsedDuration) || parsedDuration <= 0) && !isGif);
  return {
    duration: isStill ? 1 : (Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 10),
    hasAudio: streams.some((stream) => stream.codec_type === "audio"),
    hasAlpha: /rgba|argb|bgra|abgr|yuva|gbrap|ya\d+|pal8/i.test(video.pix_fmt || ""),
    width: Number(video.width),
    height: Number(video.height),
    isStill,
  };
}

export function videoFilter({ mode, side, fps }) {
  if (mode === "p1") {
    return `fps=${fps},format=rgba,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
  }
  if (mode === "p2") {
    return `fps=${fps},scale=512:512:force_original_aspect_ratio=increase,crop=512:512`;
  }
  if (mode === "p3") {
    return `fps=${fps},format=rgba,scale=${side}:${side}:force_original_aspect_ratio=decrease,pad=${side}:${side}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
  }
  if (mode === "p4") {
    return `fps=${fps},scale=${side}:${side}:force_original_aspect_ratio=increase,crop=${side}:${side}`;
  }
  throw new Error(`Modo de conversión no reconocido: ${mode}`);
}

function candidateSettings(mode, duration) {
  const short = mode === "p1" || mode === "p2";
  const budgetFps = short || duration <= 10
    ? 30
    : duration <= 20
      ? 25
      : duration <= 40
        ? 20
        : duration <= 80
          ? 15
          : 12;
  const fpsValues = FPS_VALUES.filter((fps) => fps <= budgetFps);
  const sides = short ? [512] : SIDES;
  const qualities = [55, 70, 85, 96];
  const settings = [];

  for (const fps of fpsValues) {
    for (const side of sides) {
      for (const quality of qualities) settings.push({ fps, side, quality });
    }
  }
  return settings;
}

async function encodeWebp(inputPath, outputPath, mode, media, duration, alpha) {
  const settings = candidateSettings(mode, duration);
  let lastBytes = 0;
  for (let index = 0; index < settings.length; index++) {
    const { fps, side, quality } = settings[index];
    const filter = videoFilter({ mode, side, fps });
    const args = [
      "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
      "-i", inputPath,
      "-t", duration.toFixed(3),
      "-an", "-vf", filter,
      "-c:v", "libwebp",
      "-quality", String(quality),
      "-compression_level", "6",
      "-loop", "0",
      "-vsync", "0",
      "-f", "webp",
    ];
    if (media.isStill) args.push("-frames:v", "1");
    args.push(outputPath);
    await run(executable("FFMPEG_PATH", "ffmpeg"), args, Math.max(120_000, duration * 30_000));
    const outputStat = await stat(outputPath);
    lastBytes = outputStat.size;
    if (lastBytes > 0 && lastBytes <= MAX_FILE_BYTES) {
      const sticker = addStickerExif(await readFile(outputPath), {
        alpha,
        side: mode === "p1" || mode === "p2" ? 512 : side,
      });
      lastBytes = sticker.length;
      if (lastBytes <= MAX_FILE_BYTES) {
        return { bytes: sticker, fps, side, quality, attempts: index + 1 };
      }
    }
  }
  throw new Error(
    `No se logró ajustar el WebP al límite de ${MAX_FILE_BYTES} bytes tras ${settings.length} intentos (último: ${lastBytes} bytes).`,
  );
}

async function encodeAudio(inputPath, outputPath, duration) {
  const targetBytes = Math.min(MAX_FILE_BYTES, 900_000);
  const bitrate = Math.max(6_000, Math.min(32_000, Math.floor((targetBytes * 8 * 0.9) / duration)));
  await run(executable("FFMPEG_PATH", "ffmpeg"), [
    "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
    "-i", inputPath,
    "-t", duration.toFixed(3),
    "-map", "0:a:0", "-vn",
    "-ac", "1", "-ar", "48000",
    "-c:a", "libopus", "-b:a", String(bitrate),
    "-vbr", "on", "-application", "voip", "-frame_duration", "20",
    "-f", "ogg", outputPath,
  ], Math.max(120_000, duration * 10_000));
  const outputStat = await stat(outputPath);
  if (outputStat.size > MAX_FILE_BYTES) {
    throw new Error(`El audio Ogg/Opus resultante pesa ${outputStat.size} bytes y supera ${MAX_FILE_BYTES}.`);
  }
}

function encodeStickerExif(packName, publisher) {
  const idBytes = createHash("sha256").update(`fallen-smaker|${packName}|${publisher}`).digest().subarray(0, 16);
  const packId = [
    idBytes.subarray(0, 4).toString("hex"),
    idBytes.subarray(4, 6).toString("hex"),
    idBytes.subarray(6, 8).toString("hex"),
    idBytes.subarray(8, 10).toString("hex"),
    idBytes.subarray(10, 16).toString("hex"),
  ].join("-");
  const metadata = Buffer.from(JSON.stringify({
    "sticker-pack-id": packId,
    "sticker-pack-name": packName,
    "sticker-pack-publisher": publisher,
    emojis: ["🔊"],
  }), "utf8");
  const tiff = Buffer.alloc(26 + metadata.length);
  tiff.write("MM", 0, "ascii");
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x5741, 10);
  tiff.writeUInt16BE(7, 12);
  tiff.writeUInt32BE(metadata.length, 14);
  tiff.writeUInt32BE(26, 18);
  tiff.writeUInt32BE(0, 22);
  metadata.copy(tiff, 26);
  return tiff;
}

function readWebpChunks(webp) {
  if (webp.toString("ascii", 0, 4) !== "RIFF" || webp.toString("ascii", 8, 12) !== "WEBP") {
    throw new Error("FFmpeg no produjo un WebP RIFF válido.");
  }
  const chunks = [];
  for (let offset = 12; offset + 8 <= webp.length;) {
    const fourcc = webp.toString("ascii", offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > webp.length) throw new Error("El WebP contiene un chunk truncado.");
    chunks.push({ fourcc, data: webp.subarray(start, end) });
    offset = end + (size & 1);
  }
  return chunks;
}

function webpChunk(fourcc, data) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, "ascii");
  header.writeUInt32LE(data.length, 4);
  return data.length % 2 ? Buffer.concat([header, data, Buffer.alloc(1)]) : Buffer.concat([header, data]);
}

export function addStickerExif(webp, { packName = "Fallen SMaker", publisher = "FallenRF", alpha = false, side = 512 } = {}) {
  const chunks = readWebpChunks(webp).filter((chunk) => chunk.fourcc !== "EXIF");
  let extended = chunks.find((chunk) => chunk.fourcc === "VP8X");
  if (!extended) {
    const imageChunk = chunks.find((chunk) => ["VP8 ", "VP8L"].includes(chunk.fourcc));
    if (!imageChunk) throw new Error("No se encontró el payload de imagen WebP.");
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x08 | (alpha ? 0x10 : 0);
    vp8x.writeUIntLE(side - 1, 4, 3);
    vp8x.writeUIntLE(side - 1, 7, 3);
    extended = { fourcc: "VP8X", data: vp8x };
    chunks.splice(chunks.indexOf(imageChunk), 0, extended);
  } else {
    const vp8x = Buffer.from(extended.data);
    vp8x[0] |= 0x08;
    if (alpha) vp8x[0] |= 0x10;
    extended.data = vp8x;
  }
  const allChunks = [...chunks, { fourcc: "EXIF", data: encodeStickerExif(packName, publisher) }];
  const body = Buffer.concat([
    Buffer.from("WEBP", "ascii"),
    ...allChunks.map(({ fourcc, data }) => webpChunk(fourcc, data)),
  ]);
  const riffHeader = Buffer.alloc(8);
  riffHeader.write("RIFF", 0, "ascii");
  riffHeader.writeUInt32LE(body.length, 4);
  return Buffer.concat([riffHeader, body]);
}

export async function convertMedia(inputPath, command) {
  if (!["p1", "p2", "p3", "p4"].includes(command)) {
    throw new Error("Comando inválido. Usa .p1, .p2, .p3 o .p4.");
  }
  const workDir = await mkdtemp(join(tmpdir(), "fallen-smaker-"));
  try {
    const media = await probe(inputPath);
    const isShort = command === "p1" || command === "p2";
    const duration = media.isStill ? 1 : (isShort ? Math.min(media.duration, SHORT_LIMIT_SECONDS) : media.duration);
    const rawWebpPath = join(workDir, "sticker-raw.webp");
    const webpPath = join(workDir, "sticker.webp");
    const audioPath = media.hasAudio ? join(workDir, "audio.ogg") : null;
    const alpha = media.hasAlpha ||
      ((command === "p1" || command === "p3") && media.width !== media.height);
    const encoded = await encodeWebp(inputPath, rawWebpPath, command, media, duration, alpha);
    await writeFile(webpPath, encoded.bytes);
    if (audioPath) await encodeAudio(inputPath, audioPath, duration);
    return {
      workDir,
      webpPath,
      audioPath,
      duration,
      isStill: media.isStill,
      settings: { ...encoded, bytes: encoded.bytes.length },
    };
  } catch (error) {
    throw Object.assign(error, { workDir });
  }
}
