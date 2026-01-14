const fs = require("fs");
const path = require("path");

const makeWASocket = require("@whiskeysockets/baileys").default;
const { useMultiFileAuthState, DisconnectReason } = require("@whiskeysockets/baileys");
const P = require("pino");
const qrcode = require("qrcode-terminal");

process.on("unhandledRejection", (err) => console.log("❌ unhandledRejection:", err));
process.on("uncaughtException", (err) => console.log("❌ uncaughtException:", err));

const CONFIG_PATH = path.join(__dirname, "config.json");
const DATA_PATH = path.join(__dirname, "data.json");

function readJSON(p) {
  return JSON.parse(fs.readFileSync(p, "utf-8"));
}
function writeJSON(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf-8");
}

function normalizeNumber(raw) {
  let n = String(raw).trim();
  n = n.replace(/[^\d]/g, "");
  if (n.startsWith("0")) n = "62" + n.slice(1);
  return n;
}
function jidToNumber(jid) {
  return jid?.split("@")?.[0] || "";
}

function extractText(msg) {
  const m = msg.message;
  if (!m) return "";
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption;
  if (m.videoMessage?.caption) return m.videoMessage.caption;
  if (m.documentMessage?.caption) return m.documentMessage.caption;
  return "";
}

function isLikelyPromo(text) {
  const t = (text || "").toLowerCase().trim();
  if (!t) return false;

  const hasLink = /(https?:\/\/|www\.)\S+/i.test(t);
  const hasWA = /\b(wa|whatsapp)\b/i.test(t) && /(\+?62|08)\d{7,}/.test(t);
  const hasPrice = /\b(rp|idr)\s?\d|(\d{1,3}(\.\d{3})+)|\b\d{3,}\b/.test(t);
  const hasPromoWords = /\b(promo|diskon|cashback|sale|murah|gratis ongkir|flash sale|stok terbatas|open po|preorder|ready stock|order|checkout|link pembelian)\b/i.test(t);
  const hasMarketplace = /\b(shopee|tokopedia|lazada|blibli|tiktok\s?shop|bukalapak|olx)\b/i.test(t);
  const hasCTA = /\b(dm|inbox|minat|hubungi|chat|klik|beli|pesan sekarang|join)\b/i.test(t);

  let score = 0;
  if (hasLink) score += 3;
  if (hasMarketplace) score += 3;
  if (hasPromoWords) score += 2;
  if (hasWA) score += 2;
  if (hasPrice) score += 1;
  if (hasCTA) score += 1;

  return score >= 4;
}

function strikeKey(groupJid, number) {
  return `${groupJid}::${number}`;
}
function addStrike(data, groupJid, number) {
  const key = strikeKey(groupJid, number);
  const current = data.strikes[key]?.count || 0;
  data.strikes[key] = { count: current + 1, lastAt: new Date().toISOString() };
  return data.strikes[key].count;
}

async function start() {
  const config = readJSON(CONFIG_PATH);

  const { state, saveCreds } = await useMultiFileAuthState("session");

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: "info" }), // DEBUG: biar keliatan kalau ada error internal
    printQRInTerminal: false
  });

  sock.ev.on("connection.update", (update) => {
    console.log("🔌 connection.update:", update.connection, update.lastDisconnect?.error?.output?.statusCode || "");
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("Scan QR ini pakai WhatsApp nomor bot (Linked Devices):");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      console.log("✅ Bot CONNECTED (online).");
      console.log("ℹ️ Kirim pesan di grup untuk cek apakah bot menerima event.");
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log("❌ Connection closed. Reconnect?", shouldReconnect);
      if (shouldReconnect) start();
      else console.log("⚠️ Logged out. Hapus folder session lalu login ulang.");
    }
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    console.log("📥 messages.upsert FIRED:", type, "count:", messages?.length || 0);

    const msg = messages?.[0];
    if (!msg?.message) return;

    const remoteJid = msg.key.remoteJid;
    const isGroup = remoteJid?.endsWith("@g.us");

    console.log("🧾 incoming:", {
      remoteJid,
      isGroup,
      fromMe: msg.key.fromMe,
      participant: msg.key.participant
    });

    if (!isGroup) return;
    if (msg.key.fromMe) return;

    // DEBUG: kalau targetGroups kosong, print jid grup
    if (!config.targetGroups || config.targetGroups.length === 0) {
      console.log("📌 Grup terdeteksi:", remoteJid, " -> masukkan ke config.json targetGroups");
    }

    // Hanya grup target
    if (config.targetGroups?.length && !config.targetGroups.includes(remoteJid)) {
      console.log("⏭️ Skip, bukan target group:", remoteJid);
      return;
    }

    const senderJid = msg.key.participant;
    const senderNumber = normalizeNumber(jidToNumber(senderJid));

    const whitelist = (config.whitelistNumbers || []).map(normalizeNumber);
    if (whitelist.includes(senderNumber)) {
      console.log("✅ whitelist sender, skip:", senderNumber);
      return;
    }

    const text = extractText(msg);
    const promo = isLikelyPromo(text);

    console.log("🧠 classified:", { senderNumber, promo, text });

    if (!promo) return;

    const data = readJSON(DATA_PATH);
    const newCount = addStrike(data, remoteJid, senderNumber);
    writeJSON(DATA_PATH, data);

    const maxStrikes = Number(config.maxStrikes ?? 2);
    const kickAt = maxStrikes + 1;

    if (config.observeOnly) {
      console.log(`👀 OBSERVE ONLY: strike=${newCount}/${kickAt - 1}, no action taken.`);
      return;
    }

    try {
      await sock.sendMessage(remoteJid, { delete: msg.key });
      console.log("🗑️ Message deleted.");
    } catch (e) {
      console.log("⚠️ Failed to delete message:", e?.message || e);
    }

    try {
      if (newCount <= maxStrikes) {
        await sock.sendMessage(remoteJid, {
          text: `⚠️ Peringatan ${newCount}/${maxStrikes}: Promosi tidak diperbolehkan di grup ini.\nJika mengulang lagi, kamu akan dikeluarkan.`
        });
      }
    } catch (e) {
      console.log("⚠️ Failed to send warning:", e?.message || e);
    }

    if (newCount >= kickAt) {
      try {
        await sock.groupParticipantsUpdate(remoteJid, [senderJid], "remove");
        console.log("👢 User kicked:", senderNumber);
      } catch (e) {
        console.log("⚠️ Failed to kick user:", e?.message || e);
      }
    }
  });

  // Paksa proses tetap hidup (kalau ada sesuatu yang bikin event loop kosong)
  setInterval(() => {}, 1000);
}

start();
