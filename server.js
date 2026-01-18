const express = require("express");
const cookieParser = require("cookie-parser");
const path = require("path");
const fs = require("fs");
const { db, getSetting, setSetting } = require("./db");

function startServer(runtime) {
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  const PORT = 3005;

  const DASH_PASS = process.env.DASH_PASS || "admin123";
  function requireAuth(req, res, next) {
    if (req.cookies?.dash === "ok") return next();
    return res.redirect("/login");
  }

  app.get("/login", (req, res) =>
    res.sendFile(path.join(__dirname, "views/login.html"))
  );
  app.post("/login", (req, res) => {
    const pass = req.body.pass || "";
    if (pass === DASH_PASS) {
      res.cookie("dash", "ok", { httpOnly: true });
      return res.redirect("/");
    }
    return res.status(401).send("Password salah.");
  });
  app.get("/logout", (req, res) => {
    res.clearCookie("dash");
    res.redirect("/login");
  });

  // ===== API: scan grup dari WA (paling penting untuk tau ID grup) =====
  app.get("/api/groups-scan", requireAuth, async (req, res) => {
    try {
      if (!runtime.sock)
        return res
          .status(503)
          .json({ ok: false, error: "Bot belum connected" });

      // Ambil semua grup yang bot ikuti
      const groupsObj = await runtime.sock.groupFetchAllParticipating();
      const groups = Object.values(groupsObj).map((g) => ({
        id: g.id, // JID grup @g.us
        subject: g.subject,
        participantsCount: (g.participants || []).length,
      }));

      res.json({ ok: true, groups });
    } catch (e) {
      res.status(500).json({ ok: false, error: e?.message || String(e) });
    }
  });

  app.post("/groups/scan-save", requireAuth, async (req, res) => {
    try {
      if (!runtime.sock) return res.status(503).send("Bot belum connected.");

      const groupsObj = await runtime.sock.groupFetchAllParticipating();
      const groups = Object.values(groupsObj).map((g) => ({
        jid: g.id,
        name: g.subject || null,
        participantsCount: (g.participants || []).length,
      }));

      const insert = db.prepare(`
      INSERT INTO groups(jid, name, is_active, last_seen_at)
      VALUES(?, ?, COALESCE((SELECT is_active FROM groups WHERE jid=?), 0), datetime('now'))
      ON CONFLICT(jid) DO UPDATE SET
        name=excluded.name,
        last_seen_at=excluded.last_seen_at
    `);

      const tx = db.transaction((items) => {
        for (const it of items) {
          // default is_active untuk grup baru = 0 (nonaktif)
          // untuk grup lama, pertahankan is_active sebelumnya
          insert.run(it.jid, it.name, it.jid);
        }
      });

      tx(groups);

      return res.redirect("/groups");
    } catch (e) {
      return res.status(500).send("Scan gagal: " + (e?.message || String(e)));
    }
  });

  app.post("/groups/toggle-one", requireAuth, (req, res) => {
    const jid = (req.body.jid || "").trim();
    const row = db.prepare("SELECT is_active FROM groups WHERE jid=?").get(jid);
    if (row) {
      const next = row.is_active ? 0 : 1;
      db.prepare("UPDATE groups SET is_active=? WHERE jid=?").run(next, jid);
    }
    res.redirect("/groups");
  });

  app.get("/", requireAuth, (req, res) => {
    const groups = db
      .prepare("SELECT * FROM groups ORDER BY is_active DESC, id DESC")
      .all();
    const wl = db
      .prepare("SELECT * FROM whitelist ORDER BY id DESC LIMIT 20")
      .all();
    const observeOnly = getSetting("observeOnly", "true");
    const maxStrikes = getSetting("maxStrikes", "2");
    const events = db
      .prepare("SELECT * FROM events ORDER BY id DESC LIMIT 30")
      .all();

    let html = fs.readFileSync(
      path.join(__dirname, "views/dashboard.html"),
      "utf-8"
    );
    html = html.replace("{{GROUPS}}", JSON.stringify(groups));
    html = html.replace("{{WL}}", JSON.stringify(wl));
    html = html.replace("{{OBSERVE}}", observeOnly);
    html = html.replace("{{MAXSTRIKES}}", maxStrikes);
    html = html.replace("{{EVENTS}}", JSON.stringify(events));
    res.send(html);
  });

  // groups page
  app.get("/groups", requireAuth, (req, res) => {
    const groups = db.prepare("SELECT jid, name, is_active, last_seen_at FROM groups ORDER BY is_active DESC, name ASC").all();

    let html = fs.readFileSync(
      path.join(__dirname, "views/groups.html"),
      "utf-8"
    );
    html = html.replace("{{GROUPS}}", JSON.stringify(groups));
    res.send(html);
  });

  app.post("/groups/add", requireAuth, (req, res) => {
    const jid = (req.body.jid || "").trim();
    const name = (req.body.name || "").trim();
    if (!jid.endsWith("@g.us"))
      return res.status(400).send("JID grup harus berakhiran @g.us");
    try {
      db.prepare("INSERT INTO groups(jid, name, is_active) VALUES(?,?,1)").run(
        jid,
        name || null
      );
    } catch {}
    res.redirect("/groups");
  });

  app.post("/groups/toggle", requireAuth, (req, res) => {
    const jid = (req.body.jid || "").trim();
    const row = db.prepare("SELECT is_active FROM groups WHERE jid=?").get(jid);
    if (row) {
      const next = row.is_active ? 0 : 1;
      db.prepare("UPDATE groups SET is_active=? WHERE jid=?").run(next, jid);
    }
    res.redirect("/groups");
  });

  // whitelist
  app.get("/whitelist", requireAuth, (req, res) => {
    const wl = db.prepare("SELECT * FROM whitelist ORDER BY id DESC").all();
    let html = fs.readFileSync(
      path.join(__dirname, "views/whitelist.html"),
      "utf-8"
    );
    html = html.replace("{{WL}}", JSON.stringify(wl));
    res.send(html);
  });

  app.post("/whitelist/add", requireAuth, (req, res) => {
    const sender_id = (req.body.sender_id || "").trim();
    const note = (req.body.note || "").trim();
    if (!sender_id.includes("@"))
      return res.status(400).send("sender_id harus JID (ada @)");
    try {
      db.prepare("INSERT INTO whitelist(sender_id, note) VALUES(?,?)").run(
        sender_id,
        note || null
      );
    } catch {}
    res.redirect("/whitelist");
  });

  app.post("/whitelist/remove", requireAuth, (req, res) => {
    const sender_id = (req.body.sender_id || "").trim();
    db.prepare("DELETE FROM whitelist WHERE sender_id=?").run(sender_id);
    res.redirect("/whitelist");
  });

  // settings
  app.get("/settings", requireAuth, (req, res) => {
    let html = fs.readFileSync(
      path.join(__dirname, "views/settings.html"),
      "utf-8"
    );

    const obs = getSetting("observeOnly", "true"); // "true" / "false"

    html = html.replace("{{OBSERVE_TRUE}}", obs === "true" ? "selected" : "");
    html = html.replace("{{OBSERVE_FALSE}}", obs === "false" ? "selected" : "");
    html = html.replace("{{MAXSTRIKES}}", getSetting("maxStrikes", "2"));

    res.send(html);
  });

  app.post("/settings/save", requireAuth, (req, res) => {
    const observeOnly = req.body.observeOnly === "true" ? "true" : "false";
    const maxStrikes = String(Number(req.body.maxStrikes || "2"));
    setSetting("observeOnly", observeOnly);
    setSetting("maxStrikes", maxStrikes);
    res.redirect("/settings");
  });

  // ===== Upgrade C: reset strike via dashboard =====
  app.post("/strikes/reset", requireAuth, (req, res) => {
    const group_jid = (req.body.group_jid || "").trim();
    const sender_id = (req.body.sender_id || "").trim();
    if (!group_jid || !sender_id)
      return res.status(400).send("group_jid & sender_id wajib");
    db.prepare("DELETE FROM strikes WHERE group_jid=? AND sender_id=?").run(
      group_jid,
      sender_id
    );
    res.redirect("/");
  });

  app.listen(PORT, () => {
    console.log(`🧩 Dashboard running: http://localhost:${PORT}`);
  });
}

module.exports = { startServer };
