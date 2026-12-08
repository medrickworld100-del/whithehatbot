import makeWASocket, { useMultiFileAuthState, DisconnectReason } from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "fs";
import path from "path";
import { config } from "./config.js";

fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
if (!fs.existsSync(config.stateFile)) {
  fs.writeFileSync(config.stateFile, JSON.stringify({ users: {} }, null, 2));
}

function loadState() {
  return JSON.parse(fs.readFileSync(config.stateFile, "utf8"));
}

function saveState(data) {
  fs.writeFileSync(config.stateFile, JSON.stringify(data, null, 2));
}

function hasLinkOrPromo(text = "") {
  const linkPattern = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|whatsapp\.com\/channel\/|t\.me\/|discord\.gg\/)/i;
  const promoPattern = /(promo|code promo|inscription gratuite|gagnez de l'argent|cliquez ici|abonnez-vous|@everyone|@all)/i;
  return linkPattern.test(text) || promoPattern.test(text);
}

function pickReaction(text = "") {
  const lower = text.toLowerCase();
  if (lower.includes("merci") || lower.includes("ok") || lower.includes("super") || lower.includes("bien")) return "✅";
  if (lower.includes("?") || lower.includes("comment") || lower.includes("pourquoi") || lower.includes("quoi")) return "🤔";
  if (lower.includes("http") || lower.includes("www.") || lower.includes("t.me/") || lower.includes("promo")) return "🛡️";
  if (lower.includes("bonjour") || lower.includes("salut") || lower.includes("bonsoir")) return "👋";
  if (lower.includes("haha") || lower.includes("mdr") || lower.includes("lol")) return "😂";
  if (lower.includes("urgent") || lower.includes("alerte") || lower.includes("attention")) return "⚡";
  const idx = Math.floor(Math.random() * config.reactions.length);
  return config.reactions[idx];
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const sock = makeWASocket({
    logger: pino({ level: "silent" }),
    auth: state,
    printQRInTerminal: false
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
    if (connection === "connecting" && !sock.authState.creds.registered && config.phoneNumber) {
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(config.phoneNumber);
          console.log("Code d'appairage WhatsApp pour +" + config.phoneNumber + " :", code);
        } catch (err) {
          console.error("Erreur génération code :", err.message);
        }
      }, 3000);
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code !== DisconnectReason.loggedOut) {
        startBot();
      }
    } else if (connection === "open") {
      console.log("Bot WHITE-HAT connecté avec le numéro +" + config.phoneNumber);
    }
  });

  sock.ev.on("group.join-request", async ({ id, participant }) => {
    try {
      await sock.groupRequestParticipantsUpdate(id, [participant], "approve");
    } catch {}
  });

  setInterval(async () => {
    const db = loadState();
    const now = Date.now();
    const limitMs = config.inactivityDays * 24 * 60 * 60 * 1000;

    for (const [key, user] of Object.entries(db.users)) {
      if (!user.groupId || !user.sender || user.banned) continue;
      if (now - (user.lastActive || now) >= limitMs) {
        try {
          await sock.groupParticipantsUpdate(user.groupId, [user.sender], "remove");
          user.banned = true;
          saveState(db);
        } catch {}
      }
    }
  }, config.checkIntervalHours * 60 * 60 * 1000);

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    const msg = messages[0];
    if (!msg?.message || msg.key.fromMe) return;

    const chatId = msg.key.remoteJid;
    const isGroup = chatId.endsWith("@g.us");
    const sender = isGroup ? msg.key.participant : chatId;
    const text =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      "";
    const mentionedJids = msg.message.extendedTextMessage?.contextInfo?.mentionedJid || [];

    const db = loadState();
    const key = `${chatId}:${sender}`;
    if (!db.users[key]) {
      db.users[key] = {
        groupId: isGroup ? chatId : null,
        sender,
        lastActive: Date.now(),
        linkWarnings: 0,
        loadingCount: 0,
        banned: false
      };
    }
    const user = db.users[key];
    user.lastActive = Date.now();

    if (config.loadingMessageEnabled && user.loadingCount < config.maxLoadingPerUser) {
      user.loadingCount += 1;
      await sock.sendMessage(chatId, { text: config.loadingText }, { quoted: msg });
    }

    const emoji = pickReaction(text);
    await sock.sendMessage(chatId, {
      react: { text: emoji, key: msg.key }
    });

    const mentionsGroup = isGroup && mentionedJids.length >= 5;
    if (isGroup && (hasLinkOrPromo(text) || mentionsGroup)) {
      await sock.sendMessage(chatId, { delete: msg.key });
      user.linkWarnings += 1;

      if (user.linkWarnings === 1) {
        await sock.sendMessage(chatId, {
          text: `⚠️ Avertissement 1/2 : les liens, publicités et mentions massives sont interdits. Une 2e infraction entraîne un bannissement définitif.`,
          mentions: [sender]
        });
      } else if (user.linkWarnings >= config.maxLinkWarnings) {
        await sock.sendMessage(chatId, {
          text: `🚫 Avertissement 2/2 : bannissement définitif pour récidive.`,
          mentions: [sender]
        });
        user.banned = true;
        await sock.groupParticipantsUpdate(chatId, [sender], "remove");
      }
    }

    saveState(db);
  });
}

startBot();
