const makeWASocket = require("@whiskeysockets/baileys").default;
const {
  useMultiFileAuthState,
  DisconnectReason,
} = require("@whiskeysockets/baileys");
const P = require("pino");

const { db, getSetting } = require("./db");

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

// Rule-based promo detector (boleh kita kalibrasi nanti)
function isLikelyPromo(text) {
  const t = (text || "").toLowerCase().trim();
  if (!t) return false;

  const hasLink = /(https?:\/\/|www\.)\S+/i.test(t);
  const hasWA = /\b(wa|whatsapp)\b/i.test(t) && /(\+?62|08)\d{7,}/.test(t);
  const hasPrice = /\b(rp|idr)\s?\d|(\d{1,3}(\.\d{3})+)|\b\d{3,}\b/.test(t);
  const hasPromoWords =
    /\b(promo|diskon|cashback|sale|murah|gratis ongkir|flash sale|stok terbatas|open po|preorder|ready stock|order|checkout|link pembelian)\b/i.test(
      t
    );
  const hasMarketplace =
    /\b(shopee|tokopedia|lazada|blibli|tiktok\s?shop|bukalapak|olx)\b/i.test(t);
  const hasCTA =
    /\b(dm|inbox|minat|hubungi|chat|klik|beli|pesan sekarang|join)\b/i.test(t);

  let score = 0;
  if (hasLink) score += 3;
  if (hasMarketplace) score += 3;
  if (hasPromoWords) score += 2;
  if (hasWA) score += 2;
  if (hasPrice) score += 1;
  if (hasCTA) score += 1;

  return score >= 4;
}

function isTargetGroup(groupJid) {
  const row = db
    .prepare("SELECT 1 FROM groups WHERE jid=? AND is_active=1")
    .get(groupJid);
  return !!row;
}

function isWhitelisted(senderId) {
  const row = db
    .prepare("SELECT 1 FROM whitelist WHERE sender_id=?")
    .get(senderId);
  return !!row;
}

function logEvent(
  kind,
  { groupJid = null, senderId = null, detail = null } = {}
) {
  db.prepare(
    "INSERT INTO events(group_jid, sender_id, kind, detail) VALUES(?,?,?,?)"
  ).run(groupJid, senderId, kind, detail ? String(detail) : null);
}

function getStrike(groupJid, senderId) {
  const row = db
    .prepare("SELECT count FROM strikes WHERE group_jid=? AND sender_id=?")
    .get(groupJid, senderId);
  return row ? row.count : 0;
}

function setStrike(groupJid, senderId, count) {
  db.prepare(`
    INSERT INTO strikes(group_jid, sender_id, count, last_at)
    VALUES(?,?,?,datetime('now'))
    ON CONFLICT(rowid) DO NOTHING
  `);
  const exists = db
    .prepare("SELECT 1 FROM strikes WHERE group_jid=? AND sender_id=?")
    .get(groupJid, senderId);
  if (!exists) {
    db.prepare(
      "INSERT INTO strikes(group_jid, sender_id, count, last_at) VALUES(?,?,?,datetime('now'))"
    ).run(groupJid, senderId, count);
  } else {
    db.prepare(
      "UPDATE strikes SET count=?, last_at=datetime('now') WHERE group_jid=? AND sender_id=?"
    ).run(count, groupJid, senderId);
  }
}

function incStrike(groupJid, senderId) {
  const cur = getStrike(groupJid, senderId);
  const next = cur + 1;
  setStrike(groupJid, senderId, next);
  return next;
}

function parseCommand(text) {
  const t = (text || "").trim();
  if (!t.startsWith("!")) return null;
  const parts = t.split(/\s+/);
  return { cmd: parts[0].toLowerCase(), args: parts.slice(1) };
}

async function isSenderAdmin(sock, groupJid, senderId) {
  try {
    const meta = await sock.groupMetadata(groupJid);
    const p = meta.participants.find((x) => x.id === senderId);
    return !!p && (p.admin === "admin" || p.admin === "superadmin");
  } catch {
    return false;
  }
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState("session");

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: "silent" }),
    printQRInTerminal: true,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === "open") console.log("✅ Bot CONNECTED (online).");
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log("❌ Connection closed. Reconnect?", shouldReconnect);
      if (shouldReconnect) startBot();
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    const msg = messages?.[0];
    if (!msg?.message) return;
    if (msg.key.fromMe) return;

    const groupJid = msg.key.remoteJid;
    const isGroup = groupJid?.endsWith("@g.us");
    if (!isGroup) return;

    // hanya grup target dari DB
    if (!isTargetGroup(groupJid)) return;

    // sender id full, ini yang paling stabil untuk whitelist
    const senderId = msg.key.participant; // bisa @lid atau @s.whatsapp.net
    if (!senderId) return;

    const text = extractText(msg);
    const command = parseCommand(text);

    if (command) {
      const admin = await isSenderAdmin(sock, groupJid, senderId);
      if (!admin) {
        await sock.sendMessage(groupJid, {
          text: "❌ Command hanya untuk admin grup.",
        });
        return;
      }

      // !wl add <sender_id>
      if (command.cmd === "!wl" && command.args[0] === "add") {
        const target = (command.args[1] || "").trim();
        if (!target.includes("@")) {
          await sock.sendMessage(groupJid, {
            text: "Format: !wl add 42000...@lid (atau 628xx@s.whatsapp.net)",
          });
          return;
        }
        try {
          db.prepare("INSERT INTO whitelist(sender_id, note) VALUES(?,?)").run(
            target,
            "added via cmd"
          );
        } catch {}
        await sock.sendMessage(groupJid, {
          text: "✅ Whitelist ditambahkan: " + target,
        });
        return;
      }

      // !wl remove <sender_id>
      if (command.cmd === "!wl" && command.args[0] === "remove") {
        const target = (command.args[1] || "").trim();
        db.prepare("DELETE FROM whitelist WHERE sender_id=?").run(target);
        await sock.sendMessage(groupJid, {
          text: "✅ Whitelist dihapus: " + target,
        });
        return;
      }

      // !wl list
      if (command.cmd === "!wl" && command.args[0] === "list") {
        const rows = db
          .prepare("SELECT sender_id FROM whitelist ORDER BY id DESC LIMIT 20")
          .all();
        const body = rows.length
          ? rows.map((r) => "- " + r.sender_id).join("\n")
          : "(kosong)";
        await sock.sendMessage(groupJid, {
          text: "Whitelist (max 20):\n" + body,
        });
        return;
      }

      // !strike reset <sender_id>
      if (command.cmd === "!strike" && command.args[0] === "reset") {
        const target = (command.args[1] || "").trim();
        db.prepare("DELETE FROM strikes WHERE group_jid=? AND sender_id=?").run(
          groupJid,
          target
        );
        await sock.sendMessage(groupJid, {
          text: "✅ Strike direset untuk: " + target,
        });
        return;
      }

      // !help
      if (command.cmd === "!help") {
        await sock.sendMessage(groupJid, {
          text:
            "Command admin:\n" +
            "!wl add <sender_id>\n" +
            "!wl remove <sender_id>\n" +
            "!wl list\n" +
            "!strike reset <sender_id>\n" +
            "Catatan: sender_id biasanya terlihat di log/events (bisa @lid).",
        });
        return;
      }

      await sock.sendMessage(groupJid, {
        text: "Command tidak dikenal. Ketik !help",
      });
      return;
    }

    if (isWhitelisted(senderId)) return;

    const promo = isLikelyPromo(text);

    if (!promo) return;

    logEvent("PROMO_DETECTED", { groupJid, senderId, detail: text });

    const observeOnly = getSetting("observeOnly", "true") === "true";
    const maxStrikes = Number(getSetting("maxStrikes", "2"));
    const kickAt = maxStrikes + 1;

    const strike = incStrike(groupJid, senderId);

    if (observeOnly) {
      console.log(
        `👀 OBSERVE ONLY promo: group=${groupJid} sender=${senderId} strike=${strike}`
      );
      return;
    }

    // delete message
    try {
      await sock.sendMessage(groupJid, { delete: msg.key });
      logEvent("DELETED", { groupJid, senderId });
    } catch (e) {
      logEvent("DELETED", {
        groupJid,
        senderId,
        detail: "failed:" + (e?.message || e),
      });
    }

    // warn
    if (strike <= maxStrikes) {
      try {
        await sock.sendMessage(groupJid, {
          text: `⚠️ Peringatan ${strike}/${maxStrikes}: Promosi tidak diperbolehkan. Jika mengulang, akan dikeluarkan.`,
        });
        logEvent("WARNED", { groupJid, senderId, detail: `strike=${strike}` });
      } catch (e) {}
    }

    // kick
    if (strike >= kickAt) {
      try {
        await sock.groupParticipantsUpdate(groupJid, [senderId], "remove");
        logEvent("KICKED", { groupJid, senderId, detail: `strike=${strike}` });
      } catch (e) {
        logEvent("KICKED", {
          groupJid,
          senderId,
          detail: "failed:" + (e?.message || e),
        });
      }
    }
  });

  return sock;
}

module.exports = { startBot };
