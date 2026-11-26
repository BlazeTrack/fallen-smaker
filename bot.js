import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { createServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { convertMedia } from "./converter.js";

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });
const authDir = process.env.AUTH_DIR || ".auth_info_baileys";
const PORT = Number(process.env.PORT) || 3000;
const mimeExtensions = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/3gpp": ".3gp",
  "video/quicktime": ".mov",
};

const server = createServer((request, response) => {
  if (request.url === "/health" || request.url === "/") {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end("Fallen SMaker WhatsApp bot is running.\n");
    return;
  }
  response.writeHead(404);
  response.end("Not found\n");
});
server.listen(PORT, "0.0.0.0", () => console.log(`Fallen SMaker keep-alive listening on ${PORT}`));

function messageContent(message) {
  let content = message;
  while (content?.ephemeralMessage || content?.viewOnceMessage || content?.viewOnceMessageV2) {
    content = content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message;
  }
  return content || {};
}

function messageText(message) {
  const content = messageContent(message);
  return content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    "";
}

function mediaType(message) {
  const content = messageContent(message);
  if (content.videoMessage) return { type: "video", mime: content.videoMessage.mimetype || "video/mp4" };
  if (content.imageMessage) return { type: "image", mime: content.imageMessage.mimetype || "image/jpeg" };
  return null;
}

function quotedMessage(message) {
  const context = messageContextInfo(message);
  return context?.quotedMessage || null;
}

function messageContextInfo(message) {
  const content = messageContent(message);
  return content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    null;
}

function getCommand(message) {
  const match = messageText(message).trim().match(/^\.p([1-4])$/i);
  return match ? `p${match[1]}` : null;
}

function mediaFileExtension(mime) {
  return mimeExtensions[mime.split(";")[0]] || extname(mime) || ".bin";
}

async function handleCommand(sock, message, command) {
  const quoted = quotedMessage(message.message);
  const target = quoted && mediaType(quoted) ? quoted : message.message;
  const media = mediaType(target);
  if (!media) {
    await sock.sendMessage(message.key.remoteJid, {
      text: "Responde a un video, GIF o imagen con .p1, .p2, .p3 o .p4.",
    }, { quoted: message });
    return;
  }

  let converted;
  let mediaPath;
  let failedWorkDir;
  try {
    const context = quoted ? messageContextInfo(message.message) : null;
    const targetKey = context?.stanzaId
      ? {
          remoteJid: message.key.remoteJid,
          id: context.stanzaId,
          participant: context.participant,
          fromMe: false,
        }
      : message.key;
    const bytes = await downloadMediaMessage(
      { key: targetKey, message: target },
      "buffer",
      {},
      { logger, reuploadRequest: sock.updateMediaMessage },
    );
    mediaPath = join(process.cwd(), "tmp", `${Date.now()}-${Math.random().toString(16).slice(2)}${mediaFileExtension(media.mime)}`);
    await mkdir(join(process.cwd(), "tmp"), { recursive: true });
    await writeFile(mediaPath, bytes);
    await sock.sendMessage(message.key.remoteJid, {
      text: `Fallen SMaker: convirtiendo con .${command}…`,
    }, { quoted: message });
    converted = await convertMedia(mediaPath, command);

    await sock.sendMessage(message.key.remoteJid, {
      sticker: await readFile(converted.webpPath),
      mimetype: "image/webp",
      isAnimated: !converted.isStill,
    }, { quoted: message });
    if (converted.audioPath) {
      // Baileys can send the Ogg/Opus as a separate audio message; it cannot attach it
      // to WhatsApp Web's internal stickerAudio payload or make it play inside the sticker.
      await sock.sendMessage(message.key.remoteJid, {
        audio: await readFile(converted.audioPath),
        mimetype: "audio/ogg; codecs=opus",
        ptt: false,
      }, { quoted: message });
    }
    console.log(`.${command} listo: ${converted.settings.bytes} bytes, ${converted.settings.fps} fps, ${converted.settings.side}px.`);
  } catch (error) {
    failedWorkDir = error.workDir;
    console.error(`Error al procesar .${command}:`, error);
    await sock.sendMessage(message.key.remoteJid, {
      text: `No se pudo crear el sticker: ${error.message}`,
    }, { quoted: message });
  } finally {
    if (mediaPath) await rm(mediaPath, { force: true });
    if (converted?.workDir) await rm(converted.workDir, { recursive: true, force: true });
    if (failedWorkDir) await rm(failedWorkDir, { recursive: true, force: true });
  }
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ["Fallen SMaker", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("Escanea este QR desde WhatsApp > Dispositivos vinculados:");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") console.log("Fallen SMaker conectado a WhatsApp.");
    if (connection === "close") {
      const status = lastDisconnect?.error?.output?.statusCode;
      if (status !== DisconnectReason.loggedOut) {
        console.log("Conexión cerrada; intentando reconectar…");
        startBot().catch((error) => console.error("No se pudo reconectar:", error));
      } else {
        console.error("Sesión cerrada por WhatsApp. Elimina las credenciales locales y vuelve a vincular.");
      }
    }
  });
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;
      const command = getCommand(message.message);
      if (!command) continue;
      await handleCommand(sock, message, command);
    }
  });
}

process.on("SIGINT", () => {
  server.close(() => process.exit(0));
});
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});

startBot().catch((error) => {
  console.error("No se pudo iniciar Fallen SMaker:", error);
  process.exitCode = 1;
});
