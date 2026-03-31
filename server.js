/**
 * TechMarqX AI Outreach — Complete Backend Server
 * ================================================
 * Single file. Run: node server.js
 * Serves the frontend dashboard at http://localhost:4000
 */

require("dotenv").config();

const http        = require("http");
const https       = require("https");
const fs          = require("fs");
const path        = require("path");
const os          = require("os");

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG  (reads from .env, falls back to defaults)
// ─────────────────────────────────────────────────────────────────────────────
function env(k, def = "") {
  const v = process.env[k] || def;
  return v.trim().replace(/^["']|["']$/g, "").replace(/\r/g, "");
}

const CFG = {
  PORT          : parseInt(env("PORT", "4000")),
  OPENAI_KEY    : env("OPENAI_API_KEY"),
  SMTP_HOST     : env("SMTP_HOST", "smtp.hostinger.com"),
  SMTP_PORT     : parseInt(env("SMTP_PORT", "465")),
  SMTP_USER     : env("SMTP_USER"),
  SMTP_PASS     : env("SMTP_PASSWORD"),
  SENDER_NAME   : env("SENDER_NAME", "TechMarqX"),
  SENDER_EMAIL  : env("SENDER_EMAIL") || env("SMTP_USER"),
  CALENDLY      : env("CALENDLY_LINK", "https://calendly.com/techmarqx-growth"),
  WEBSITE       : env("WEBSITE_LINK", "https://techmarqx.com"),
  DAILY_LIMIT   : parseInt(env("DAILY_LIMIT", "50")),
  DELAY_MS      : parseInt(env("DELAY_SECONDS", "5")) * 1000,
};

const LOG_FILE  = path.join(__dirname, "sent_log.json");
const LOGO_URL  = "https://img.mailinblue.com/10847076/images/content_library/original/69bd33a62a1c09c41f6b079f.png";

// ─────────────────────────────────────────────────────────────────────────────
// SENT LOG  (JSON file on disk)
// ─────────────────────────────────────────────────────────────────────────────
function loadLog() {
  try { return JSON.parse(fs.readFileSync(LOG_FILE, "utf8")); } catch { return {}; }
}
function saveLog(log) {
  fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
}
function alreadySent(email, log) {
  const e = email.toLowerCase();
  return Object.keys(log).some(k => k.toLowerCase() === e);
}

// ─────────────────────────────────────────────────────────────────────────────
// IN-MEMORY LEAD STORE
// ─────────────────────────────────────────────────────────────────────────────
let _leads = [];
function getLeads()   { return _leads; }
function setLeads(l)  { _leads = l; }
function clearLeads() { _leads = []; }

// ─────────────────────────────────────────────────────────────────────────────
// CSV PARSER  (no external deps)
// ─────────────────────────────────────────────────────────────────────────────
function parseCSV(raw) {
  // Remove BOM
  const text = raw.replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) throw new Error("CSV has no data rows");

  // Parse header
  const headers = splitCSVLine(lines[0]).map(h => h.trim().replace(/^"|"$/g, ""));

  function col(row, ...names) {
    for (const name of names) {
      const idx = headers.findIndex(h => h.toLowerCase() === name.toLowerCase());
      if (idx !== -1 && row[idx]) return row[idx].trim().replace(/^"|"$/g, "");
    }
    return "";
  }

  const seen  = new Set();
  const leads = [];

  for (let i = 1; i < lines.length; i++) {
    const row    = splitCSVLine(lines[i]).map(v => v.trim().replace(/^"|"$/g, ""));
    const email  = col(row, "Email", "email", "Email Address").toLowerCase();
    const status = col(row, "Final Status", "Status", "status").toLowerCase();

    if (!email || !email.includes("@")) continue;
    if (!status.includes("qualified"))  continue;
    if (seen.has(email))                continue;
    seen.add(email);

    const firstName = col(row, "First Name", "firstname", "fname");
    const lastName  = col(row, "Last Name",  "lastname",  "lname");
    leads.push({
      email,
      firstName,
      lastName,
      fullName   : [firstName, lastName].filter(Boolean).join(" ") || email,
      company    : col(row, "Company Name", "Company", "company")   || "your company",
      jobTitle   : col(row, "Job Title",    "Title",   "Position")  || "professional",
      domain     : col(row, "Domain", "Website", "company website") || "",
      industry   : col(row, "Industry")    || "",
      seniority  : col(row, "Job Title Level", "Seniority") || "",
      empSize    : col(row, "Employee Size", "Employees")   || "",
      department : col(row, "Job Title Department", "Department") || "",
    });
  }

  if (leads.length === 0)
    throw new Error("No qualified leads found. Check 'Final Status' column contains 'Qualified'.");
  return leads;
}

function splitCSVLine(line) {
  const result = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { inQ = !inQ; }
    else if (c === "," && !inQ) { result.push(cur); cur = ""; }
    else { cur += c; }
  }
  result.push(cur);
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// WEBSITE SCRAPER  (no external deps)
// ─────────────────────────────────────────────────────────────────────────────
function scrapeCompany(domain) {
  return new Promise(resolve => {
    if (!domain || domain === "NA" || domain.trim() === "") return resolve("");
    const url = domain.startsWith("http") ? domain : `https://${domain}`;
    const lib = url.startsWith("https") ? https : http;
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    try {
      const req = lib.get(url, {
        timeout: 6000,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; TechMarqX/1.0)" },
      }, res => {
        if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) {
          return finish(scrapeCompany(res.headers.location));
        }
        let data = "";
        res.on("data", c => { data += c; if (data.length > 60000) req.destroy(); });
        res.on("end", () => {
          const txt = data
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ").trim();
          finish(txt.slice(0, 400));
        });
      });
      req.on("error",   () => finish(""));
      req.on("timeout", () => { req.destroy(); finish(""); });
    } catch { finish(""); }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// OPENAI EMAIL GENERATOR  (native https, no SDK needed)
// ─────────────────────────────────────────────────────────────────────────────
const BRAND = `TechMarqX is an AI Automation Agency for global B2B clients.
We build AI-powered systems that automate B2B lead generation and outreach —
replacing manual research, data cleaning, and email campaigns with one unified
AI platform. What costs $15,000+/month manually, we do in one system.
Website: https://techmarqx.com`;

function generateEmail(lead, snippet = "", retry = true) {
  return new Promise((resolve, reject) => {
    const websiteCtx = snippet ? `\nWebsite context:\n${snippet}\n` : "";
    const prompt = `You are writing a cold outreach email from Tushar Jain at TechMarqX.

About TechMarqX:
${BRAND}

Recipient:
- Name: ${lead.firstName} ${lead.lastName}
- Title: ${lead.jobTitle} (${lead.seniority})
- Department: ${lead.department}
- Company: ${lead.company} (${lead.empSize} employees)
- Industry: ${lead.industry}
- Website: ${lead.domain}
${websiteCtx}

Write exactly THREE fields:
1. subject — under 50 chars, specific to role/industry, no emojis, not clickbait
2. opener — ONE sentence max 20 words, references their company or role. Never start with "I hope", "I wanted to", "I came across"
3. value_paragraph — max 2 sentences under 60 words, tie TechMarqX value to THIS person's pain points.

Return ONLY valid JSON: {"subject":"...","opener":"...","value_paragraph":"..."}`;

    const body = JSON.stringify({
      model          : "gpt-4o-mini",
      temperature    : 0.85,
      response_format: { type: "json_object" },
      messages       : [{ role: "user", content: prompt }],
    });

    const req = https.request({
      hostname: "api.openai.com",
      path    : "/v1/chat/completions",
      method  : "POST",
      headers : {
        "Content-Type" : "application/json",
        "Authorization": `Bearer ${CFG.OPENAI_KEY}`,
        "Content-Length": Buffer.byteLength(body),
      },
      timeout: 35000,
    }, res => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode === 401) return reject(new Error("OpenAI key rejected. Check your .env file."));
          if (res.statusCode === 429) return reject(new Error("OpenAI rate limit. Wait 60s and retry."));
          if (res.statusCode !== 200) return reject(new Error(`OpenAI error ${res.statusCode}: ${parsed.error?.message}`));
          const content = JSON.parse(parsed.choices[0].message.content);
          resolve({
            subject        : (content.subject         || "Quick note from TechMarqX").trim(),
            opener         : (content.opener          || "").trim(),
            value_paragraph: (content.value_paragraph || "").trim(),
          });
        } catch(e) { reject(new Error("Failed to parse OpenAI response: " + e.message)); }
      });
    });
    req.on("error",   e => reject(new Error("OpenAI network error: " + e.message)));
    req.on("timeout", () => {
      req.destroy();
      if (retry) generateEmail(lead, snippet, false).then(resolve).catch(reject);
      else reject(new Error("OpenAI timed out twice."));
    });
    req.write(body);
    req.end();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// SMTP EMAIL SENDER  (pure Node.js net/tls, no nodemailer)
// ─────────────────────────────────────────────────────────────────────────────
const tls = require("tls");
const net = require("net");

function buildEmailHTML(firstName, company, opener, valuePara) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>TechMarqX</title></head>
<body style="margin:0;padding:0;background:#f4f6fb;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:40px 16px;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0"
  style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);max-width:600px;">
<tr><td style="background:linear-gradient(135deg,#0f1c2e,#1a2d44);padding:32px 40px;text-align:center;">
  <img src="${LOGO_URL}" alt="TechMarqX" width="140" style="display:block;margin:0 auto 12px;border:0;"/>
  <p style="margin:0;color:rgba(255,255,255,0.5);font-size:11px;letter-spacing:2px;text-transform:uppercase;">AI-Powered B2B Outreach</p>
</td></tr>
<tr><td style="padding:40px 40px 28px;">
  <p style="margin:0 0 18px;font-size:16px;color:#1a202c;line-height:1.6;">Hi ${firstName || "there"},</p>
  <p style="margin:0 0 18px;font-size:15px;color:#2d3748;line-height:1.75;">${opener}</p>
  <p style="margin:0 0 28px;font-size:15px;color:#2d3748;line-height:1.75;">${valuePara}</p>
  <p style="margin:0 0 28px;font-size:15px;color:#2d3748;line-height:1.75;">Would it make sense to connect for a quick 15-minute call? Just reply with a <strong>yes</strong> and I'll send over time slots — or grab one directly here:</p>
  <table cellpadding="0" cellspacing="0" style="margin:0 0 32px;">
    <tr><td style="background:#e85d1a;border-radius:6px;">
      <a href="${CFG.CALENDLY}" target="_blank" style="display:inline-block;padding:14px 32px;color:#fff;font-size:14px;font-weight:700;text-decoration:none;">Book a 15-Minute Call →</a>
    </td></tr>
  </table>
  <p style="margin:0;font-size:14px;color:#718096;">See exactly how it works: <a href="${CFG.WEBSITE}" style="color:#e85d1a;text-decoration:none;">${CFG.WEBSITE}</a></p>
</td></tr>
<tr><td style="padding:0 40px;"><hr style="border:none;border-top:1px solid #e2e8f0;margin:0;"/></td></tr>
<tr><td style="padding:24px 40px 32px;">
  <p style="margin:0;font-size:14px;color:#1a202c;font-weight:700;">Tushar Jain</p>
  <p style="margin:4px 0 0;font-size:13px;color:#718096;">TechMarqX — AI Automation for B2B Growth<br>
  <a href="${CFG.WEBSITE}" style="color:#e85d1a;text-decoration:none;">${CFG.WEBSITE}</a></p>
</td></tr>
<tr><td style="background:#f7fafc;padding:16px 40px;border-top:1px solid #e2e8f0;text-align:center;">
  <p style="margin:0;font-size:11px;color:#a0aec0;line-height:1.6;">You're receiving this because you match our ideal client profile.<br>Reply <strong>unsubscribe</strong> to be removed instantly.</p>
</td></tr>
</table></td></tr></table></body></html>`;
}

function buildEmailPlain(firstName, opener, valuePara) {
  return `Hi ${firstName || "there"},\n\n${opener}\n\n${valuePara}\n\nWould it make sense to connect for a quick 15-minute call? Just reply yes and I'll send over time slots — or book directly: ${CFG.CALENDLY}\n\nSee how it works: ${CFG.WEBSITE}\n\nBest,\nTushar Jain\nTechMarqX — AI Automation for B2B Growth\n${CFG.WEBSITE}\n\n---\nReply "unsubscribe" to be removed.`;
}

function base64(str) { return Buffer.from(str).toString("base64"); }
function qpEncode(str) { return str.replace(/[^\x20-\x7E]/g, c => `=${c.charCodeAt(0).toString(16).toUpperCase().padStart(2,"0")}`); }

function sendSMTPEmail({ toEmail, toName, subject, opener, valuePara, firstName, company }) {
  return new Promise((resolve, reject) => {
    const boundary  = `boundary_${Date.now()}`;
    const msgId     = `<${Date.now()}@techmarqx.digital>`;
    const fromLine  = `"${CFG.SENDER_NAME}" <${CFG.SENDER_EMAIL}>`;
    const toLine    = toName ? `"${toName}" <${toEmail}>` : toEmail;
    const htmlBody  = buildEmailHTML(firstName, company, opener, valuePara);
    const plainBody = buildEmailPlain(firstName, opener, valuePara);

    const msg = [
      `From: ${fromLine}`,
      `To: ${toLine}`,
      `Reply-To: ${CFG.SENDER_EMAIL}`,
      `Subject: =?UTF-8?B?${base64(subject)}?=`,
      `Message-ID: ${msgId}`,
      `Date: ${new Date().toUTCString()}`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset=UTF-8`,
      `Content-Transfer-Encoding: quoted-printable`,
      ``,
      qpEncode(plainBody),
      ``,
      `--${boundary}`,
      `Content-Type: text/html; charset=UTF-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      ...chunkBase64(base64(htmlBody)),
      ``,
      `--${boundary}--`,
    ].join("\r\n");

    function smtpConverse(socket) {
      let state = 0;
      const next = [
        () => socket.write(`EHLO techmarqx.digital\r\n`),
        () => socket.write(`AUTH LOGIN\r\n`),
        () => socket.write(base64(CFG.SMTP_USER) + "\r\n"),
        () => socket.write(base64(CFG.SMTP_PASS) + "\r\n"),
        () => socket.write(`MAIL FROM:<${CFG.SENDER_EMAIL}>\r\n`),
        () => socket.write(`RCPT TO:<${toEmail}>\r\n`),
        () => socket.write(`DATA\r\n`),
        () => socket.write(msg + "\r\n.\r\n"),
        () => { socket.write(`QUIT\r\n`); resolve(); socket.destroy(); },
      ];

      socket.on("data", buf => {
        const line = buf.toString();
        const code = parseInt(line.slice(0, 3));
        if ([421,450,451,452,500,501,502,503,504,535,550,551,552,553,554].includes(code)) {
          socket.destroy();
          return reject(new Error(`SMTP ${code}: ${line.slice(4).trim()}`));
        }
        if (next[state]) next[state++]();
      });
      socket.on("error", reject);
    }

    if (CFG.SMTP_PORT === 465) {
      const socket = tls.connect({ host: CFG.SMTP_HOST, port: 465, rejectUnauthorized: false }, () => {
        smtpConverse(socket);
      });
      socket.on("error", reject);
    } else {
      const socket = net.connect(CFG.SMTP_PORT, CFG.SMTP_HOST, () => {
        socket.write(`EHLO techmarqx.digital\r\n`);
        let starttlsDone = false;
        socket.once("data", () => {
          socket.write(`STARTTLS\r\n`);
          socket.once("data", () => {
            const upgraded = tls.connect({ socket, rejectUnauthorized: false }, () => {
              if (!starttlsDone) { starttlsDone = true; smtpConverse(upgraded); }
            });
            upgraded.on("error", reject);
          });
        });
      });
      socket.on("error", reject);
    }
  });
}

function chunkBase64(str, size = 76) {
  const chunks = [];
  for (let i = 0; i < str.length; i += size) chunks.push(str.slice(i, i + size));
  return chunks;
}

// ─────────────────────────────────────────────────────────────────────────────
// SYSTEM TEST
// ─────────────────────────────────────────────────────────────────────────────
async function runSystemTest() {
  const checks = [];

  // 1. OpenAI key format
  const keyOk = CFG.OPENAI_KEY.startsWith("sk-") && CFG.OPENAI_KEY.length > 20;
  checks.push({ name: "OpenAI API Key", ok: keyOk,
    detail: keyOk ? `Key loaded (…${CFG.OPENAI_KEY.slice(-6)})` : "Key missing or doesn't start with sk-" });

  // 2. OpenAI live ping
  let aiOk = false, aiDetail = "";
  if (keyOk) {
    try {
      await generateEmail({ firstName:"Test", lastName:"", jobTitle:"CTO", company:"Acme", domain:"", industry:"Tech", seniority:"", empSize:"", department:"" }, "", false);
      aiOk = true; aiDetail = "Connected successfully";
    } catch(e) { aiDetail = e.message; }
  } else { aiDetail = "Skipped — fix API key first"; }
  checks.push({ name: "OpenAI Live Ping", ok: aiOk, detail: aiDetail });

  // 3. SMTP  (just TCP connect check to avoid sending)
  let smtpOk = false, smtpDetail = "";
  await new Promise(res => {
    const sock = (CFG.SMTP_PORT === 465 ? tls : net).connect(
      { host: CFG.SMTP_HOST, port: CFG.SMTP_PORT, rejectUnauthorized: false, timeout: 8000 },
      () => { smtpOk = true; smtpDetail = `Connected to ${CFG.SMTP_HOST}:${CFG.SMTP_PORT}`; sock.destroy(); res(); }
    );
    sock.on("error", e => { smtpDetail = `SMTP error: ${e.message}`; res(); });
    sock.on("timeout", () => { smtpDetail = "SMTP connection timed out"; sock.destroy(); res(); });
  });
  checks.push({ name: "SMTP Connection", ok: smtpOk, detail: smtpDetail });

  // 4. Leads
  const leads  = getLeads();
  const log    = loadLog();
  const unsent = leads.filter(l => !alreadySent(l.email, log));
  const leadsOk = leads.length > 0;
  checks.push({ name: "Lead List", ok: leadsOk,
    detail: leadsOk ? `${leads.length} qualified | ${unsent.length} unsent` : "No leads loaded — upload a CSV first" });

  return { allOk: checks.every(c => c.ok), checks };
}

// ─────────────────────────────────────────────────────────────────────────────
// IN-MEMORY JOB STATE
// ─────────────────────────────────────────────────────────────────────────────
let JOB = { running: false, mode: null, total: 0, done: 0, sent: 0, failed: 0, previews: [], log: [], startedAt: null };

function resetJob(mode, total) {
  JOB = { running: true, mode, total, done: 0, sent: 0, failed: 0, previews: [], log: [], startedAt: new Date().toISOString() };
}

function jobStatus() {
  return { ...JOB, totalEverSent: Object.keys(loadLog()).length };
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP SERVER  (no express — pure Node.js)
// ─────────────────────────────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end",  () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseMultipart(buffer, boundary) {
  const sep   = Buffer.from("--" + boundary);
  const parts = [];
  let start   = 0;

  for (let i = 0; i < buffer.length; i++) {
    if (buffer.slice(i, i + sep.length).equals(sep)) {
      if (start > 0) parts.push(buffer.slice(start, i - 2));
      start = i + sep.length + 2;
    }
  }

  for (const part of parts) {
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd === -1) continue;
    const headers = part.slice(0, headerEnd).toString();
    const body    = part.slice(headerEnd + 4);
    const nameM   = headers.match(/name="([^"]+)"/);
    const fileM   = headers.match(/filename="([^"]+)"/);
    if (nameM && fileM) return { name: nameM[1], filename: fileM[1], buffer: body };
  }
  return null;
}

function json(res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

function serveFile(res, filePath) {
  try {
    const ext = path.extname(filePath);
    const types = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };
    const data = fs.readFileSync(filePath);
    res.writeHead(200, { "Content-Type": types[ext] || "text/plain", "Content-Length": data.length });
    res.end(data);
  } catch {
    res.writeHead(404); res.end("Not found");
  }
}

const server = http.createServer(async (req, res) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
    return res.end();
  }

  const url = req.url.split("?")[0];

  // ── API routes ──────────────────────────────────────────────────────────
  if (url.startsWith("/api/")) {

    // POST /api/leads/upload
    if (url === "/api/leads/upload" && req.method === "POST") {
      try {
        const body     = await readBody(req);
        const ct       = req.headers["content-type"] || "";
        const boundaryM = ct.match(/boundary=([^\s;]+)/);
        if (!boundaryM) return json(res, { error: "No boundary in multipart" }, 400);
        const file = parseMultipart(body, boundaryM[1]);
        if (!file) return json(res, { error: "No file field found in upload" }, 400);
        const leads = parseCSV(file.buffer.toString("utf8"));
        setLeads(leads);
        return json(res, { success: true, total: leads.length, message: `${leads.length} qualified leads loaded` });
      } catch(e) { return json(res, { error: e.message }, 400); }
    }

    // GET /api/leads
    if (url === "/api/leads" && req.method === "GET") {
      const leads  = getLeads();
      const log    = loadLog();
      const unsent = leads.filter(l => !alreadySent(l.email, log));
      return json(res, { total: leads.length, sent: leads.length - unsent.length, remaining: unsent.length, leads: leads.slice(0, 200) });
    }

    // DELETE /api/leads/reset
    if (url === "/api/leads/reset" && req.method === "DELETE") {
      clearLeads();
      return json(res, { success: true });
    }

    // GET /api/outreach/status
    if (url === "/api/outreach/status" && req.method === "GET") {
      return json(res, jobStatus());
    }

    // GET /api/outreach/log
    if (url === "/api/outreach/log" && req.method === "GET") {
      const log     = loadLog();
      const entries = Object.entries(log).map(([email, d]) => ({ email, ...d }));
      entries.sort((a, b) => new Date(b.sent_at) - new Date(a.sent_at));
      return json(res, { total: entries.length, entries });
    }

    // POST /api/test
    if (url === "/api/test" && req.method === "POST") {
      try { return json(res, await runSystemTest()); }
      catch(e) { return json(res, { error: e.message }, 500); }
    }

    // POST /api/outreach/preview
    if (url === "/api/outreach/preview" && req.method === "POST") {
      if (JOB.running) return json(res, { error: "A job is already running" }, 409);
      let limit = 5;
      try { const b = JSON.parse((await readBody(req)).toString()); limit = b.limit || 5; } catch {}
      const leads   = getLeads();
      const log     = loadLog();
      const unsent  = leads.filter(l => !alreadySent(l.email, log)).slice(0, Math.min(limit, 20));
      if (!unsent.length) return json(res, { previews: [], message: "No unsent leads" });
      resetJob("preview", unsent.length);
      json(res, { message: `Generating ${unsent.length} previews…` });
      (async () => {
        for (const lead of unsent) {
          try {
            const snippet = await scrapeCompany(lead.domain);
            const result  = await generateEmail(lead, snippet);
            JOB.previews.push({ id: Date.now() + Math.random(), lead, ...result });
            JOB.sent++;
          } catch(e) { JOB.failed++; JOB.log.push({ email: lead.email, error: e.message }); }
          JOB.done++;
        }
        JOB.running = false;
      })();
      return;
    }

    // POST /api/outreach/send
    if (url === "/api/outreach/send" && req.method === "POST") {
      if (JOB.running) return json(res, { error: "A job is already running" }, 409);
      let limit = CFG.DAILY_LIMIT;
      try { const b = JSON.parse((await readBody(req)).toString()); if (b.limit) limit = b.limit; } catch {}
      const leads  = getLeads();
      const log    = loadLog();
      const unsent = leads.filter(l => !alreadySent(l.email, log)).slice(0, limit);
      if (!unsent.length) return json(res, { message: "All leads contacted!" });
      resetJob("live", unsent.length);
      json(res, { message: `Sending ${unsent.length} emails…` });
      (async () => {
        const today = new Date().toISOString().split("T")[0];
        for (let i = 0; i < unsent.length; i++) {
          const lead = unsent[i];
          try {
            const snippet = await scrapeCompany(lead.domain);
            const { subject, opener, value_paragraph } = await generateEmail(lead, snippet);
            await sendSMTPEmail({ toEmail: lead.email, toName: lead.fullName, subject, opener, valuePara: value_paragraph, firstName: lead.firstName, company: lead.company });
            const currentLog = loadLog();
            currentLog[lead.email] = { name: lead.fullName, company: lead.company, job_title: lead.jobTitle, subject, sent_at: new Date().toISOString(), date: today };
            saveLog(currentLog);
            JOB.sent++;
            JOB.log.push({ email: lead.email, subject, status: "sent" });
          } catch(e) {
            JOB.failed++;
            JOB.log.push({ email: lead.email, error: e.message, status: "failed" });
          }
          JOB.done++;
          if (i < unsent.length - 1) await new Promise(r => setTimeout(r, CFG.DELAY_MS));
        }
        JOB.running = false;
      })();
      return;
    }

    return json(res, { error: "Not found" }, 404);
  }

  // ── Serve static frontend ────────────────────────────────────────────────
  const staticDir = path.join(__dirname, "public");
  if (url === "/" || url === "/index.html") {
    return serveFile(res, path.join(staticDir, "index.html"));
  }
  const filePath = path.join(staticDir, url);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    return serveFile(res, filePath);
  }
  // SPA fallback
  serveFile(res, path.join(staticDir, "index.html"));
});

server.listen(CFG.PORT, () => {
  console.log(`\n╔══════════════════════════════════════════════╗`);
  console.log(`║   TechMarqX AI Outreach — Server Running     ║`);
  console.log(`║   http://localhost:${CFG.PORT}                       ║`);
  console.log(`╚══════════════════════════════════════════════╝\n`);
});
