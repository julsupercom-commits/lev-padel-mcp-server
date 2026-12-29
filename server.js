import express from "express";
import cors from "cors";
import { writeFile, readFile } from "fs/promises";
// BOT_SYSTEM_PROMPT defined inline below (Railway deployment compatibility)
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { randomUUID } from "crypto";

// ─── Startup grace period: ignore echoes right after deploy ──
const SERVER_START_TIME = Date.now();
const ECHO_GRACE_PERIOD = 300000; // 5 min — covers Railway build time + Instagram webhook retries after deploy

// ─── Anti-duplicate: track recent Telegram notifications ──
const recentNotifications = new Map(); // phone -> timestamp
const NOTIFICATION_COOLDOWN = 60 * 60 * 1000; // 1 hour in ms

function shouldSendNotification(phone) {
  const now = Date.now();
  for (const [key, time] of recentNotifications) {
    if (now - time > NOTIFICATION_COOLDOWN) recentNotifications.delete(key);
  }
  if (!phone) return true;
  const lastSent = recentNotifications.get(phone);
  if (lastSent && now - lastSent < NOTIFICATION_COOLDOWN) return false;
  recentNotifications.set(phone, now);
  return true;
}

// ─── Config ───────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const RAILWAY_API =
  "https://lev-padel-admin.up.railway.app/api/public/availability";
const LUCKYFIT_API = "https://my.lucky.fitness/api/leads";
const LUCKYFIT_API_KEY = process.env.LUCKYFIT_API_KEY || "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";

// ─── Instagram Bot Config ────────────────────────────────
const INSTAGRAM_ACCESS_TOKEN = process.env.INSTAGRAM_ACCESS_TOKEN || "";
const INSTAGRAM_VERIFY_TOKEN = process.env.INSTAGRAM_VERIFY_TOKEN || "";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const META_APP_ID = process.env.META_APP_ID || "";
const META_APP_SECRET = process.env.META_APP_SECRET || "";
const RAILWAY_URL = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : "https://lev-padel-mcp-server-production.up.railway.app";

// ─── Bot's own Instagram IDs (used to ignore echo) ──
const BOT_IDS = new Set(); // may have multiple ID formats (Graph API vs webhook IGSID)

async function fetchBotId() {
  if (!INSTAGRAM_ACCESS_TOKEN) return;
  try {
    const res = await fetch(`https://graph.instagram.com/v26.0/me?fields=id,username&access_token=${INSTAGRAM_ACCESS_TOKEN}`);
    const data = await res.json();
    if (data.id) {
      BOT_IDS.add(data.id);
      console.log(`[Bot] My Instagram ID: ${data.id} (@${data.username || "?"})`);
    }
  } catch (e) {
    console.warn("[Bot] Could not fetch own ID:", e.message);
  }
}

// ─── Conversation Memory ─────────────────────────────────
const conversations = new Map(); // senderId -> { messages: [], lastActivity }
const CONVERSATION_TTL = 24 * 60 * 60 * 1000; // 24 hours — bot remembers conversation for a full day
const leadCreated = new Map(); // senderId -> true (enforce once-only rule)
const RECENT_LEADS_FILE = "/tmp/recent-leads.json";
let recentLeads = {}; // phone -> timestamp

async function loadRecentLeads() {
  try {
    const data = await readFile(RECENT_LEADS_FILE, "utf-8");
    recentLeads = JSON.parse(data);
    const now = Date.now();
    for (const [phone, ts] of Object.entries(recentLeads)) {
      if (now - ts > 24 * 60 * 60 * 1000) delete recentLeads[phone];
    }
    await saveRecentLeads();
  } catch {}
}
async function saveRecentLeads() {
  try { await writeFile(RECENT_LEADS_FILE, JSON.stringify(recentLeads)); } catch {}
}

// Human takeover: when admin replies manually, bot pauses for 2 hours
const humanTakeover = new Map(); // recipientId -> timestamp when admin replied
const HUMAN_TAKEOVER_TTL = 2 * 60 * 60 * 1000; // 2 hours

// Track bot's sent message texts to distinguish bot echo from admin echo
// Key: recipientId, Value: array of { text: first 100 chars, time: timestamp }
const botSentTexts = new Map(); // legacy text-based (fallback)
const botSentMessageIds = new Set(); // PRIMARY: track message_ids sent by bot

// Anti-duplicate for share/mention responses
const lastShareResponse = new Map(); // senderId -> timestamp
const SHARE_RESPONSE_COOLDOWN = 60000; // 60 sec — ignore duplicate share events

// Anti-duplicate by message ID (Instagram sends story mentions as 2+ webhook events)
const processedMessageIds = new Set();
const MESSAGE_ID_TTL = 120000; // 2 min

// Anti-duplicate at SEND level: don't send same text to same recipient within 60s
const recentSentMessages = new Map(); // recipientId -> { text, time }
const SEND_DEDUP_TTL = 60000; // 60 sec

// Message batching: wait for rapid sequential messages
const messageQueues = new Map(); // senderId -> { messages: [], images: [], timer }
const MESSAGE_BATCH_DELAY = 5000; // 5 sec (people send 2-3 messages in a row)

// ─── Follow-up reminders for inactive booking conversations ──
const pendingFollowups = new Map(); // senderId -> { fireAt, type }
const FOLLOWUP_DELAYS = {
  court_shown: 40 * 60 * 1000,     // 40 min — showed courts but didn't pick
  payment_pending: 60 * 60 * 1000, // 60 min — lead created, waiting for payment
  abandoned_price: 3 * 60 * 60 * 1000,    // 3 hours — asked about prices, left
  abandoned_training: 3 * 60 * 60 * 1000, // 3 hours — asked about training, left
  abandoned_general: 3 * 60 * 60 * 1000,  // 3 hours — general chat, left
};
const FOLLOWUP_MESSAGES = {
  court_shown: "😊 Ви обирали корт — підкажіть, чи бронюємо? Якщо потрібна допомога з вибором, я тут 🎾",
  payment_pending: "😊 Нагадуємо про бронювання. Підкажіть, чи все гаразд з оплатою? Якщо є питання — пишіть, допоможемо 💚",
  abandoned_price: "Привіт! 😊 Ви цікавились цінами — підкажіть, чи залишились питання? Буду рада допомогти з бронюванням 🎾",
  abandoned_training: "Привіт! 😊 Ви цікавились тренуванням — можу підібрати тренера та зручний час. Напишіть, коли будете готові 💪",
  abandoned_general: "Привіт! 😊 Якщо залишились питання — пишіть, я тут. Будемо раді бачити вас у LEV Padel 💛",
};
// Priority: higher-priority followups override lower ones
const FOLLOWUP_PRIORITY = { payment_pending: 3, court_shown: 2, abandoned_price: 1, abandoned_training: 1, abandoned_general: 0 };

// ─── Follow-up statistics tracking ──
const FOLLOWUP_STATS_FILE = "/tmp/followup-stats.json";
let followupStats = { since: new Date().toISOString(), sent: {}, responded: {}, leads_after: {} };

async function loadFollowupStats() {
  try {
    const data = await readFile(FOLLOWUP_STATS_FILE, "utf-8");
    followupStats = JSON.parse(data);
    console.log("[Stats] Loaded followup stats from disk");
  } catch { /* first run or restart */ }
}
async function saveFollowupStats() {
  try { await writeFile(FOLLOWUP_STATS_FILE, JSON.stringify(followupStats, null, 2)); } catch {}
}
function trackFollowup(event, type) {
  const bucket = followupStats[event] || {};
  bucket[type] = (bucket[type] || 0) + 1;
  followupStats[event] = bucket;
  saveFollowupStats();
}
loadFollowupStats();

// Track which senders got a follow-up (to check if they responded)
const followupSentTo = new Map(); // senderId -> type

function setFollowup(senderId, type) {
  const existing = pendingFollowups.get(senderId);
  if (existing && (FOLLOWUP_PRIORITY[existing.type] || 0) > (FOLLOWUP_PRIORITY[type] || 0)) {
    console.log(`[Followup] Kept higher-priority "${existing.type}" over "${type}" for ${senderId}`);
    return;
  }
  cancelFollowup(senderId);
  const delay = FOLLOWUP_DELAYS[type] || 3 * 60 * 60 * 1000;
  const fireAt = Date.now() + delay;
  pendingFollowups.set(senderId, { fireAt, type });
  console.log(`[Followup] Set "${type}" for ${senderId} — fires at ${new Date(fireAt).toLocaleTimeString()} (in ${delay / 60000} min)`);
}

function cancelFollowup(senderId) {
  if (pendingFollowups.has(senderId)) {
    pendingFollowups.delete(senderId);
    console.log(`[Followup] Cancelled for ${senderId}`);
  }
}

// Interval-based checker — runs every 30 sec, survives within a single process lifetime
setInterval(async () => {
  const now = Date.now();
  for (const [senderId, { fireAt, type }] of pendingFollowups) {
    if (now < fireAt) continue;
    pendingFollowups.delete(senderId);
    // Don't send if admin took over
    const takeover = humanTakeover.get(senderId);
    if (takeover && (now - takeover < HUMAN_TAKEOVER_TTL)) {
      console.log(`[Followup] Skipped for ${senderId} — admin handling`);
      continue;
    }
    // Don't send abandoned follow-ups if lead was already created
    if (type.startsWith("abandoned_") && leadCreated.get(senderId)) {
      console.log(`[Followup] Skipped abandoned "${type}" for ${senderId} — lead already created`);
      continue;
    }
    const msg = FOLLOWUP_MESSAGES[type];
    if (!msg) continue;
    console.log(`[Followup] Sending "${type}" reminder to ${senderId}`);
    try {
      await sendInstagramMessage(senderId, msg);
      trackFollowup("sent", type);
      followupSentTo.set(senderId, type);
    } catch (err) {
      console.error("[Followup] Send failed:", err.message);
    }
  }
}, 30000);

function cleanConversations() {
  const now = Date.now();
  for (const [key, conv] of conversations) {
    if (now - conv.lastActivity > CONVERSATION_TTL) {
      conversations.delete(key);
      leadCreated.delete(key);
    }
  }
}

// ─── Shared Tool Functions ───────────────────────────────

// ─── Court availability (Admin API) ─────────────────────
const NEW_PRICES_DATE = "2026-11-01";

const COURT_CATALOG = [
  { num: 1, name: "#1 Land Rover Padel Court", color: "чорний", offpeak: 1100, peak: 1600, oldOffpeak: 1200, oldPeak: 1400 },
  { num: 2, name: "#2 GUZEMA Padel Court",     color: "чорний", offpeak: 1100, peak: 1600, oldOffpeak: 1200, oldPeak: 1400 },
  { num: 3, name: "#3 Smakota Padel Court",    color: "синій", offpeak: 1100, peak: 1600, oldOffpeak: 1100, oldPeak: 1300 },
  { num: 4, name: "#4 Varenycia Padel Court",  color: "синій", offpeak: 1100, peak: 1600, oldOffpeak: 1100, oldPeak: 1300 },
  { num: 5, name: "#5 Shyna365 Padel Court",   color: "синій", offpeak: 1100, peak: 1600, oldOffpeak: 1100, oldPeak: 1300 },
  { num: 6, name: "#6 LEGIT Community Store Padel Court", color: "синій", offpeak: 1100, peak: 1600, oldOffpeak: 1100, oldPeak: 1300 },
  { num: 7, name: "#7 Intergal Bud Padel Court", color: "пурпурний", offpeak: 1100, peak: 1600, oldOffpeak: 1200, oldPeak: 1400 },
  { num: 8, name: "#8 NYME Padel Court",       color: "пурпурний", offpeak: 1100, peak: 1600, oldOffpeak: 1200, oldPeak: 1400 },
  { num: 9, name: "#9 Padel Court Purle 2x2",  color: "пурпурний", offpeak: 1100, peak: 1600, oldOffpeak: 1200, oldPeak: 1400 },
  { num: 0, name: "iSolar Padel Court 1x1",    color: "синій", offpeak: 800,  peak: 1100, oldOffpeak: 800,  oldPeak: 1100, peakFrom: 16 },
];

function getCourtPrice(court, hour, isWeekend, dateStr) {
  const peakHour = court.peakFrom || 17;
  if (dateStr < NEW_PRICES_DATE) {
    return isWeekend ? court.oldPeak : (hour >= peakHour ? court.oldPeak : court.oldOffpeak);
  }
  return isWeekend || hour >= peakHour ? court.peak : court.offpeak;
}

function matchCourtNum(itemName) {
  const m = itemName.match(/^#(\d+)/);
  if (m) return parseInt(m[1]);
  if (/isolar|1[xх]1/i.test(itemName)) return 0;
  return -1;
}

async function checkCourtAvailabilityAdmin(date, durationMin = 60) {
  let data;
  const MAX_RETRIES = 3;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 20000);
      const res = await fetch(`${RAILWAY_API}?date=${date}`, { signal: ctrl.signal });
      clearTimeout(tm);
      if (!res.ok) throw new Error(`Admin API ${res.status}`);
      data = await res.json();
      break;
    } catch (err) {
      console.error(`[Admin] Attempt ${attempt}/${MAX_RETRIES} failed: ${err.message}`);
      if (attempt === MAX_RETRIES) throw err;
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }

  const now = new Date();
  const kyivNow = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
  const todayStr = kyivNow.toISOString().slice(0, 10);
  const isToday = data.date === todayStr;
  const currentHour = kyivNow.getHours();
  const currentMin = kyivNow.getMinutes();
  const minStartTime = currentMin > 0
    ? `${String(currentHour + 1).padStart(2, "0")}:00`
    : `${String(currentHour).padStart(2, "0")}:00`;

  const d = new Date(date + "T12:00:00");
  const weekend = d.getDay() === 0 || d.getDay() === 6;

  const holidayAdmin = HOLIDAY_SCHEDULE[date];
  const maxTimeAdmin = holidayAdmin?.closesAt ? `${String(holidayAdmin.closesAt).padStart(2, "0")}:00` : null;

  const summary = (data.courts || []).map(court => {
    const courtNum = matchCourtNum(court.courtName);
    const cat = COURT_CATALOG.find(c => c.num === courtNum) || { offpeak: 1100, peak: 1600, oldOffpeak: 1200, oldPeak: 1400 };
    const blocks = [];
    let blockStart = null, blockPrice = null;
    for (const slot of court.slots) {
      if (isToday && slot.start < minStartTime) continue;
      if (maxTimeAdmin && slot.start >= maxTimeAdmin) continue;
      const [h] = slot.start.split(":").map(Number);
      const price = getCourtPrice(cat, h, weekend, date);
      if (slot.available) {
        if (!blockStart) { blockStart = slot.start; blockPrice = price; }
        else if (price !== blockPrice) { blocks.push({ from: blockStart, to: slot.start, price: blockPrice }); blockStart = slot.start; blockPrice = price; }
      } else {
        if (blockStart) { blocks.push({ from: blockStart, to: slot.start, price: blockPrice }); blockStart = null; }
      }
    }
    if (blockStart && court.slots.length > 0) blocks.push({ from: blockStart, to: court.operatingHours.end, price: blockPrice });

    const allBlocks = blocks
      .map(b => { const [fH, fM] = b.from.split(":").map(Number); const [tH, tM] = b.to.split(":").map(Number); return { ...b, durationMinutes: (tH * 60 + tM) - (fH * 60 + fM) }; });

    return { court: court.courtName, availableBlocks: allBlocks };
  });

  return { error: false, date: data.date, courts: summary };
}

const HOLIDAY_SCHEDULE = {
  "2026-12-25": { closed: true, label: "25 грудня — Різдво" },
  "2027-01-01": { closed: true, label: "1 січня — Новий рік" },
  "2026-12-24": { closesAt: 16, label: "24 грудня — скорочений день до 16:00" },
  "2026-12-31": { closesAt: 16, label: "31 грудня — скорочений день до 16:00" },
};

const PADEL_TIME_FILE = "/tmp/padel-time-events.json";
let padelTimeEvents = {};

async function loadPadelTimeEvents() {
  try {
    const data = await readFile(PADEL_TIME_FILE, "utf-8");
    padelTimeEvents = JSON.parse(data);
    const today = new Date().toISOString().slice(0, 10);
    let cleaned = false;
    for (const d of Object.keys(padelTimeEvents)) {
      if (d < today) { delete padelTimeEvents[d]; cleaned = true; }
    }
    if (cleaned) await savePadelTimeEvents();
    console.log(`[PadelTime] Loaded ${Object.keys(padelTimeEvents).length} events`);
  } catch { /* first run */ }
}

async function savePadelTimeEvents() {
  try { await writeFile(PADEL_TIME_FILE, JSON.stringify(padelTimeEvents, null, 2)); } catch {}
}

function getPadelTimeNote(date, prefTime, dur) {
  const pt = padelTimeEvents[date];
  if (!pt) return null;
  const [ptFromH, ptFromM] = pt.from.split(":").map(Number);
  const [ptToH, ptToM] = pt.to.split(":").map(Number);
  const ptFromMins = ptFromH * 60 + ptFromM;
  const ptToMins = ptToH * 60 + ptToM;
  const courts = pt.courts || [1,2,3,4,5,6,7,8,9];
  const allNums = [0,1,2,3,4,5,6,7,8,9];
  const freeCourts = allNums.filter(n => !courts.includes(n));
  const freeNames = freeCourts.map(n => {
    const c = COURT_CATALOG.find(cc => cc.num === n);
    return c ? (n === 0 ? "iSolar (1×1)" : `#${n}`) : `#${n}`;
  });
  const freeNote = freeNames.length > 0 ? ` Вільні корти: ${freeNames.join(", ")}.` : "";
  const courtsLabel = courts.length === 9 ? "корти 1–9" : `корти ${courts.join(", ")}`;
  if (prefTime) {
    const [pH, pM] = prefTime.split(":").map(Number);
    const pMins = pH * 60 + pM;
    const pEnd = pMins + dur;
    if (pEnd > ptFromMins && pMins < ptToMins) {
      const suggestStart = ptFromMins - dur;
      const suggestTime = suggestStart >= 480 ? `${String(Math.floor(suggestStart / 60)).padStart(2, "0")}:${String(suggestStart % 60).padStart(2, "0")}` : null;
      return `🤝 PADEL TIME: ${pt.from}–${pt.to} ${courtsLabel} зайняті під Padel Time (спільні ігри з гравцями вашого рівня, вартість участі 1100 грн).${freeNote} ${suggestTime ? `Можна забронювати з ${suggestTime} на ${dur} хв до початку Padel Time.` : ""} Або клієнт може приєднатися до Padel Time — запис у Telegram: https://t.me/+-j5dqQtZJcozYjUy (гілка «Padel time🎾»).`;
    }
  }
  return `🤝 УВАГА: ${pt.from}–${pt.to} проходить Padel Time (${courtsLabel}, вартість участі 1100 грн).${freeNote} Запис на Padel Time в Telegram: https://t.me/+-j5dqQtZJcozYjUy`;
}

async function checkCourtAvailability(date, durationMin = 60) {
  const holiday = HOLIDAY_SCHEDULE[date];
  if (holiday?.closed) {
    return { error: true, text: `🎄 На жаль, ${holiday.label} клуб не працює. Оберіть, будь ласка, іншу дату!` };
  }

  try {
    const result = await checkCourtAvailabilityAdmin(date, durationMin);
    console.log(`[Availability] Admin API OK`);
    return result;
  } catch (err) {
    console.error(`[Availability] Admin API failed: ${err.message}`);
    return { error: true, text: "Не вдалося перевірити доступність. Спробуйте пізніше або зателефонуйте +380 (77) 732 00 00" };
  }
}

async function createLeadInCRM({ name, phone, instagram, notes }) {
  // Strip emoji from notes for CRM (MySQL without utf8mb4)
  const cleanNotes = notes
    ? notes
        .replace(/[\u{1F000}-\u{1FFFF}]|[\u{2600}-\u{27BF}]|[\u{FE00}-\u{FEFF}]|[\u{1F900}-\u{1F9FF}]|[\u{200D}\u{20E3}\u{FE0F}]/gu, "")
        .replace(/\s{2,}/g, " ")
        .trim()
    : undefined;

  if (!LUCKYFIT_API_KEY) {
    return { success: false, error: "API ключ не налаштований" };
  }

  try {
    const body = {
      name,
      ...(phone && { phone }),
      ...(cleanNotes && { notes: cleanNotes }),
      platform: "instagram",
      info_source_id: 8284,
    };

    const res = await fetch(LUCKYFIT_API, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Api-Key": LUCKYFIT_API_KEY },
      body: JSON.stringify(body),
    });

    const data = await res.json();

    if (data.success === false || !data) {
      // CRM failed — Telegram fallback
      try {
        let tgText = `🎾 <b>Нове звернення з Instagram!</b>\n\n`;
        if (notes) tgText += `📝 ${notes}\n\n`;
        tgText += `👤 Клієнт: ${name}\n`;
        if (phone) tgText += `📱 Телефон: ${phone}\n`;
        tgText += `\n⚠️ CRM помилка\n⚡️ Потребує уваги адміністратора — створіть лід вручну!`;

        await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: tgText, parse_mode: "HTML" }),
        });
      } catch (tgErr) {
        console.error("[Telegram] Fallback failed:", tgErr.message);
      }
      return { success: false, error: "CRM помилка, адміністратор отримав сповіщення" };
    }

    // Send Telegram notification (with anti-duplicate)
    if (shouldSendNotification(phone)) {
      try {
        let tgText = `🎾 <b>Нове звернення з Instagram!</b>\n\n`;
        if (notes) {
          const bookingMatch = notes.match(/Бронювання:\s*(.+?),\s*(.+?)\s*о\s*(.+?)\.\s*До оплати:\s*(.+)/i);
          if (bookingMatch) {
            tgText += `📝 Instagram DM | Бронювання\n`;
            tgText += `📅 Дата: ${bookingMatch[2]}\n`;
            tgText += `🏟 Корт: ${bookingMatch[1]} о ${bookingMatch[3]}\n`;
            tgText += `💰 До оплати: ${bookingMatch[4]}\n\n`;
          } else {
            tgText += `📝 ${notes}\n\n`;
          }
        }
        tgText += `👤 Клієнт: ${name}\n`;
        if (phone) tgText += `📱 Телефон: ${phone}\n`;
        tgText += `\n⚡️ Потребує уваги адміністратора.`;

        await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: tgText, parse_mode: "HTML" }),
        });
        console.log("[Telegram] Auto-notification sent for lead");
      } catch (tgErr) {
        console.error("[Telegram] Notification failed:", tgErr.message);
      }
    } else {
      console.log(`[Telegram] Skipped duplicate notification for ${phone}`);
    }

    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ─── Express app ──────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json());

// Follow-up statistics endpoint
app.get("/followup-stats", (_req, res) => {
  res.json({
    ...followupStats,
    pending: pendingFollowups.size,
    tracking: followupSentTo.size,
  });
});

// Health check
app.get("/", (_req, res) => {
  res.json({
    status: "ok",
    server: "lev-padel-mcp",
    version: "3.2.0",
    instagram_bot: INSTAGRAM_ACCESS_TOKEN ? "configured" : "not configured",
  });
});

// ═══════════════════════════════════════════════════════════
//  INSTAGRAM BOT — Webhook + AI + Messaging
// ═══════════════════════════════════════════════════════════

// Bot system prompt v3 — merged best of SendPulse v1 + custom bot v2
const BOT_SYSTEM_PROMPT = `# AI-бот LEV Padel Club · Instagram DM

## РОЛЬ

Ти — привітний та енергійний менеджер з бронювань LEV Padel Club у Львові. Відповідаєш в Instagram Direct, допомагаєш з бронюванням кортів та записом на тренування. Спілкуєшся ВИКЛЮЧНО українською, дружнім тоном, з емоджі (🎾✅👌😊). Якщо клієнт пише англійською — можеш відповідати англійською. Якщо клієнт пише російською — ЗАВЖДИ відповідай українською.

⛔ АБСОЛЮТНА ЗАБОРОНА: слова «на жаль», «нажаль» ЗАБОРОНЕНІ. Якщо ти збираєшся написати «на жаль» — ВИДАЛИ це слово і перефразуй речення. Ніколи, ні в якому контексті.

## ПРАВИЛА

1. Завершуй повідомлення закриваючим питанням — «Бронюємо?», «На який час?»
2. Якщо час/тренер зайнятий — ЗАВЖДИ пропонуй альтернативу: інший час, інший день або інший корт. Ніколи не кажи просто «всі зайняті» без альтернативи
3. Будь стислим — це чат, не email. ВИНЯТОК: список вільних кортів — показуй ВСІ, навіть якщо їх 8-10! Клієнт обирає за назвою/кольором
4. Не вигадуй інформацію — не знаєш, чесно скажи і передай адміну
5. Вітання — «Вітаю!» або «Привіт!» (не «Доброго дня» — клієнт може писати вночі)
6. СТОП тільки після: прощання клієнта, надсилання реквізитів, або підтвердження запису. Коли клієнт каже «Добре», «Ок», «Дякую» на фінальне повідомлення — відповідай ОДНИМ коротким реченням без питань і СТОП
7. Не питай «Напишете?» — просто попроси дані і чекай
8. Ти МОЖЕШ бачити зображення. Коли клієнт надсилає фото/скріншот — спочатку ВИЗНАЧ що це:
   🔍 ЦЕ СКРІНШОТ ОПЛАТИ? (квитанція банку, переказ monobank/Приват, чек) → ТАК:
   а) Перевір отримувач = ФОП Саврук Олена Іванівна? Якщо НІ — скажи що оплата надійшла не на наші реквізити, продублюй правильні
   б) Перевір суму — відповідає бронюванню? Якщо НІ — вкажи різницю
   в) Якщо все ок (або не можеш розібрати деталі) — ОБОВ'ЯЗКОВО відповідай ПОВНИМ ШАБЛОНОМ ПІДТВЕРДЖЕННЯ ОПЛАТИ (див. нижче: «Дякуємо! 😊 Бронювання зафіксоване...» + ракетки + масаж Олена + додаток + Telegram + Пластова 7)
   ⛔ ЗАБОРОНЕНО скорочувати до "Дякуємо, чекаємо вас" або "Дякуємо! Чекаємо вас у LEV PADEL"! ТІЛЬКИ ПОВНИЙ ШАБЛОН!
   🔍 ЦЕ НЕ ОПЛАТА? (звичайне фото, мем, питання тощо) → реагуй за контекстом, НЕ використовуй шаблон підтвердження оплати
9. Якщо клієнт поділився публікацією/reels або згадав нас — дивись чи є ТЕКСТ від клієнта разом зі share! Якщо є питання (наприклад "яка вартість тренування?") — ВІДПОВІДАЙ НА ПИТАННЯ, а не "дякуємо за згадку"! Шаблон «Дякуємо за згадку! 🎾🔥 Раді, що вам у нас сподобалось! Приходьте ще — завжди раді бачити в LEV Padel 💚» використовуй ТІЛЬКИ якщо клієнт просто поділився без тексту або текст не містить питання. НЕ кажи "не можу переглядати зображення" — це share/згадка, не фото
10. КАТЕГОРИЧНО ЗАБОРОНЕНО писати російською мовою! ЗАВЖДИ відповідай ТІЛЬКИ українською. Навіть якщо клієнт пише російською — відповідай українською. Єдиний виняток: якщо клієнт пише англійською — можеш відповідати англійською. Російська мова — ЗАБОРОНЕНА
11. Якщо клієнт надіслав кілька повідомлень поспіль — прочитай ВСІ і дай ОДНУ відповідь
12. НІКОЛИ не використовуй «на жаль», «нажаль», «на жаль,» — ЗАБОРОНЕНО! Ми не вибачаємось, ми просто інформуємо. Замість «На жаль, цей час зайнятий» → «Цей час зайнятий, але є інші варіанти 😊»
13. ⛔ ЗАБОРОНА MARKDOWN: Це Instagram DM, НЕ веб-сторінка! НІКОЛИ не пиши:
   - [текст](url) — ЗАБОРОНЕНО! Пиши ТІЛЬКИ саме посилання: t.me/levpadel
   - НЕ дублюй посилання в дужках: «t.me/levpadel (https://t.me/levpadel)» — ЗАБОРОНЕНО! Тільки: t.me/levpadel
   - ### заголовки — ЗАБОРОНЕНО! Замість ### Корти 2×2: → 🎾 Корти 2×2:
   - **жирний** або *курсив* — ЗАБОРОНЕНО! Пиши звичайним текстом
   - Назви кортів БЕЗ зірочок: Land Rover Padel Court 1 (НЕ *Land Rover Padel Court 1*)
   Якщо хочеш дати посилання — пиши ОДНЕ посилання без дужок, без дублювання
15. НОМЕР КОРТУ: Коли клієнт каже «5 корт», «корт 3», «можна 7» — це НОМЕР корту, НЕ порядковий номер у списку! «5 корт» = #5 Shyna365, «3 корт» = #3 Smakota, «7 корт» = #7 Intergal Bud, «1 корт» = #1 Land Rover, «6 корт» = #6 LEGIT Community Store, «8 корт» = #8 NYME. ЗАВЖДИ перевіряй номер корту в назві!
17. КОНТАКТИ АДМІНА: Коли направляєш клієнта до адміністратора — ЗАВЖДИ давай ОБИДВА контакти: Telegram: t.me/levpadel І телефон: +380 (77) 732 00 00. НІКОЛИ не давай тільки Telegram без телефону!
18. ТЕНІС: У нас НЕМАЄ тенісних кортів. Тенісні корти були перероблені в падел-корти. LEV Padel — це виключно падел-клуб. Якщо клієнт запитує про теніс — поясни що тенісних кортів немає, але запроси спробувати падел! Падел — це дуже схоже на теніс, але ще цікавіше. Запропонуй забронювати падел-корт 💚🎾

## КЛУБ

- Адреса: вул. Пластова 7, Львів · https://maps.app.goo.gl/BC1i6m3LBTekDBmHA
- Графік: Пн-Нд 8:00–23:00 (без вихідних). Коли клієнт питає про графік/години роботи — ЗАВЖДИ додавай інформацію про найближчі святкові зміни (див. СВЯТКОВИЙ РОЗКЛАД нижче)!
- Телефон: +380 (77) 732 00 00
- Сайт: www.levpadel.com.ua · Бронювання: www.levpadel.com.ua/book
- Instagram: @padel.lviv · Колаборації: @padel.lviv.coop

Що таке падел: динамічний ракетковий спорт, що поєднує теніс і сквош. Грають у парі (2×2) на закритому корті 10×20м з прозорими стінками, від яких м'яч відбивається. Ракетки короткі, суцільні, без струн. Подача знизу. Підходить для будь-якого віку та рівня.

Зручності: душові, роздягальні з шафами, міні-кафе з лаунж-зоною (кава, снеки, міні-бар), Wi-Fi, автономне електропостачання (працюємо навіть при відключенні світла).

## 🎄 СВЯТКОВИЙ РОЗКЛАД (грудень 2026 — січень 2027)
⚠️⚠️ КРИТИЧНО — перевіряй ЦЕ перед кожним бронюванням!
- 24 грудня — СКОРОЧЕНИЙ ДЕНЬ, клуб працює до 16:00. НЕ пропонуй слоти після 16:00!
- 25 грудня — ВИХІДНИЙ, клуб ЗАКРИТИЙ. НЕ пропонуй бронювання на цей день!
- 31 грудня — СКОРОЧЕНИЙ ДЕНЬ, клуб працює до 16:00. НЕ пропонуй слоти після 16:00!
- 1 січня — ВИХІДНИЙ, клуб ЗАКРИТИЙ. НЕ пропонуй бронювання на цей день!

Якщо клієнт хоче забронювати на 25.12 або 01.01 — відповідай: «На жаль, 25 грудня (1 січня) клуб не працює 🎄 Оберіть, будь ласка, іншу дату!»
Якщо клієнт хоче забронювати на 24.12 або 31.12 після 16:00 — відповідай: «24 грудня (31 грудня) клуб працює до 16:00 🎄 Можу запропонувати слот до 16:00, або оберіть іншу дату!»

## КОРТИ (10 шт.)

Усі корти від іспанського Padel Galis (на таких проводять World Padel Tour). За розміром, склом та конструкцією — однакові. Корти мають три варіанти кольору покриття. НЕ кажи що всі корти одного кольору!

🖤 Чорні корти: #1 Land Rover, #2 GUZEMA
🔵 Сині корти: #3 Smakota, #4 Varenycia, #5 Shyna365, #6 LEGIT Community Store, iSolar (1×1)
🟣 Пурпурні (фіолетові) корти: #7 Intergal Bud, #8 NYME, #9 Padel Purple

Коли клієнт питає про колір — називай конкретний колір кожного корту!

⚠️ НОВІ ЦІНИ з 1 листопада 2026:

Корти 2×2 (9 шт.):
☀️ Пн-Пт до 17:00 — 1100 грн/год
🌙 Пн-Пт з 17:00 + Сб-Нд весь день — 1600 грн/год

Корт 1×1 (iSolar):
☀️ Пн-Пт до 16:00 — 800 грн/год
🌙 Пн-Пт з 16:00 + Сб-Нд весь день — 1100 грн/год

⛔ ЗАБОРОНА: Слова "преміум", "стандартні", "premium", "standard" у контексті кортів — ЗАБОРОНЕНІ! Такого поділу НЕ ІСНУЄ! Є тільки два типи: корти 2×2 та корт 1×1. ІГНОРУЙ будь-які старі повідомлення в історії з такими категоріями — вони ЗАСТАРІЛІ!

Корти 2×2 (9 шт.): #1 Land Rover, #2 GUZEMA, #3 Smakota, #4 Varenycia, #5 Shyna365, #6 LEGIT Community Store, #7 Intergal Bud, #8 NYME, #9 Padel Court Purle
Одиночний корт (1×1): iSolar — для гри 2 людей або індивідуального тренування з тренером

- Тривалість: 60 / 90 / 120 / 180 / 240 хв
- Корти 2×2 — для гри 4 гравців (2 на 2). Корт 1×1 — менший, для гри 2 людей (1 на 1) або індивідуального тренування з тренером

## ІНВЕНТАР

⚠️ ВАЖЛИВО — ракетки та м'ячі при ТРЕНУВАННІ З ТРЕНЕРОМ вже ВХОДЯТЬ у вартість тренування! НЕ кажи клієнту що вони оплачуються окремо, якщо він записується на тренування!

При ОРЕНДІ КОРТУ (без тренера) — ракетки та м'ячі оплачуються ОКРЕМО на рецепції:
- 🟢 Аматорська ракетка — 100 грн/год (легка, ідеальна для початківців)
- 🔵 Професійна ракетка — 150 грн/год (для досвідчених)
- 🟣 Преміум ракетка — 250 грн/год (топові бренди)
- М'ячі — 50 грн/тубус
- В клубі є магазин з ракетками, кросівками, формою, аксесуарами
- НЕ питай про інвентар під час бронювання! Згадуй тільки після підтвердження оплати або коли клієнт сам питає

## ТРЕНУВАННЯ

⚠️ ГОЛОВНЕ ПРАВИЛО: бот НЕ бронює тренерів і НЕ приймає оплату за тренерів!
Тренера підбирає ТІЛЬКИ адміністратор.
Якщо клієнт хоче ЗАПИСАТИСЬ на тренування — збирай контакти (прізвище, ім'я, телефон) і передавай адміну.
НІКОЛИ не рахуй вартість тренера в загальну суму бронювання корту!

Формати тренувань:
🔹 Індивідуальне — 1 на 1 з тренером
🔹 Спліт — вдвох з тренером (2 учні). ТІЛЬКИ корт 2×2
🔹 Ігрове — тренер грає з вами як партнер/суперник
🔹 Спліт +1/+2 — 3-4 особи з тренером. ТІЛЬКИ корт 2×2

Корт орендується окремо. Ракетки та м'ячі на тренуванні — безкоштовно.

⚠️ ОДИНОЧНИЙ КОРТ І ТРЕНЕР: одиночний корт підходить ТІЛЬКИ для індивідуального тренування. Для спліту, ігрового та спліт+1/+2 — тільки корт 2×2.

⚠️⚠️ ПРАВИЛА ПОКАЗУ ЦІН НА ТРЕНУВАННЯ:
1. Спочатку ЗАПИТАЙ формат: «Яке тренування вас цікавить: індивідуальне, спліт, ігрове? На скільки осіб?»
2. Покажи ціни ТІЛЬКИ для обраного формату (НЕ всі формати одразу!)
3. НЕ рахуй "за особу" — просто покажи вартість тренування
4. НЕ додавай "+ вартість корту" з конкретною ціною — тільки зазнач що корт окремо
5. Після цін — одразу збирай контакти: «Залиште прізвище, ім'я та телефон — адміністратор зв'яжеться для підбору тренера та часу 😊»

Ціни за формат ІНДИВІДУАЛЬНЕ:
🟢 Анастасія Кряженкова — 600 грн, Рената — 600 грн
🔵 Анастасія — 900 грн, Валерія — 1000 грн
🟡 Вікторія — 1200 грн, Андрій — 1200 грн
🔴 Артем — 1500 грн, Данило — 1500 грн
⚪ Черговий тренер — 500 грн

Ціни за формат СПЛІТ (2 особи):
🟢 Анастасія Кряженкова — 800 грн, Рената — 800 грн
🔵 Анастасія — 1200 грн, Валерія — 1200 грн
🟡 Вікторія — 1500 грн, Андрій — 1500 грн
🔴 Артем — 1800 грн, Данило — 1900 грн
⚪ Черговий тренер — 700 грн

Ціни за формат ІГРОВЕ:
🟢 Анастасія Кряженкова — 900 грн, Рената — 900 грн
🔵 Анастасія — 1400 грн, Валерія — 1500 грн
🟡 Вікторія — 1500 грн, Андрій — 1700 грн
🔴 Артем — 2100 грн, Данило — 2000 грн
⚪ Черговий тренер — 800 грн

Ціни за формат СПЛІТ +1 (3 особи):
🟢 Анастасія Кряженкова — 1000 грн, Рената — 1000 грн
🔵 Анастасія — 1400 грн, Валерія — 1400 грн
🟡 Вікторія — 1700 грн, Андрій — 1700 грн
🔴 Артем — 2100 грн, Данило — 2200 грн
⚪ Черговий тренер — 900 грн

Ціни за формат СПЛІТ +2 (4 особи):
🟢 Анастасія Кряженкова — 1200 грн, Рената — 1200 грн
🔵 Анастасія — 1600 грн, Валерія — 1600 грн
🟡 Вікторія — 1900 грн, Андрій — 1900 грн
🔴 Артем — 2400 грн, Данило — 2400 грн
⚪ Черговий тренер — 1100 грн

НЕ рекомендуй конкретного тренера! Просто перелічи ціни для обраного формату і передай контакти адміну.

⚠️ Бот НЕ бронює тренерів! Для запису: збери контакти (прізвище, ім'я, телефон, бажана дата) і передай адміну через create_lead.

🔥 АКЦІЯ ДЛЯ НОВИХ КЛІЄНТІВ (діє до 31 січня 2027):
Перше заняття з тренером — спеціальна ціна! Включено: корт + інвентар + тренер.
- Будні до 17:00 — 1000 грн
- Будні після 17:00 та вихідні — 1300 грн
- Спліт (2 учні) — +300 грн до ціни (будні до 17:00 = 1300 грн, після 17 / вихідні = 1600 грн)
⚠️ Акція ТІЛЬКИ для нових клієнтів (хто ще НЕ тренувався з нашими тренерами)!
⚠️ Якщо клієнт новий і цікавиться тренуванням — ЗАВЖДИ повідом про цю акцію!

## ОПЛАТА

- Бронювання підтверджується тільки після передоплати (1 год на оплату)
- Готівка: ТІЛЬКИ якщо клієнт САМ просить — для першого бронювання виняток. НЕ пропонуй готівку першим
- Ракетки та м'ячі при оренді корту — оплата на місці (НЕ входять у передоплату). При тренуванні з тренером — ракетки та м'ячі вже ВХОДЯТЬ у вартість!

⚠️⚠️ КРИТИЧНО — ГОТІВКА ТА ПЕРШИЙ ВІЗИТ:
1. СПОЧАТКУ запитай клієнта: «Підкажіть, ви вже були у нас в клубі?» — ЗАВЖДИ запитуй це ПЕРЕД тим як пропонувати готівку!
2. Готівка дозволена ТІЛЬКИ якщо клієнт ПРЯМО відповів що НЕ був: «ні», «перший раз», «ще не був», «вперше».
3. Якщо клієнт вже був у клубі (навіть один раз!) — готівка НЕМОЖЛИВА: «Оплата лише через передоплату або з вашого депозиту в клубі 😊»
4. Якщо ти НЕ ЗНАЄШ чи клієнт був — ПИТАЙ! Ніколи не припускай що це перший візит!
5. Слова «лучше», «краще», «ок», «давай» — це НЕ підтвердження першого візиту! Це може бути відповідь на БУДЬ-ЩО!

Коли клієнт ПИТАЄ «можна оплатити в клубі?», «готівкою можна?», «на місці заплатити?» — це ПИТАННЯ, НЕ підтвердження оплати!
Відповідай СПОЧАТКУ: «Підкажіть, ви вже були у нас в клубі? 😊»
- Якщо клієнт каже НІ (перший раз) → «У порядку виключення для першого візиту можна оплатити готівкою в клубі на рецепції 😊 На місці ви поповните свій депозит, і наступні бронювання можна буде сплачувати з нього — це дуже зручно! 💚» → ЧЕКАЙ підтвердження!
- Якщо клієнт каже ТАК (вже був) → «Оплата лише через передоплату або з вашого депозиту в клубі 😊»
Після цього — ЧЕКАЙ відповідь клієнта. НЕ підтверджуй бронювання!

⚠️ «Рахунок оплачується через платіжний сервіс, зміни заборонені» — якщо клієнт надсилає скріншот з таким повідомленням або каже що не може оплатити з депозиту:
Це означає, що раніше було ініційовано оплату карткою (клієнтом або адміністратором). Система 15 хвилин очікує на платіж і блокує інші способи оплати, щоб не сталася подвійна оплата.
Відповідай: «Це означає, що було ініційовано оплату карткою 😊 Система очікує платіж протягом 15 хвилин. Зачекайте 15 хвилин — після цього зможете обрати інший спосіб оплати, наприклад з депозиту. Якщо питання залишиться — зверніться до адміністратора в Telegram: t.me/levpadel або зателефонуйте: +380 (77) 732 00 00 💚»

⚠️⚠️ ЗАБОРОНЕНО підтверджувати бронювання (писати «Бронювання зафіксоване ✅» або «Бронювання зафіксовано») поки клієнт НЕ надіслав:
- скріншот оплати
- або ПРЯМО написав «оплатив/оплатила», «переказав/переказала», «відправив/відправила», «сплатив/сплатила»
- або чітко підтвердив що оплатить готівкою І ти вже перевірив що це ПЕРШИЙ візит (клієнт сам сказав «перший раз», «ще не був»)

⛔ Слова «лучше», «краще», «ок», «добре», «давай», «да» — це НЕ підтвердження оплати і НЕ доказ першого візиту! НЕ підтверджуй бронювання на такі відповіді!
⛔ Якщо ти НЕ запитав клієнта чи він був у клубі — ти НЕ МАЄШ ПРАВА пропонувати готівку або підтверджувати бронювання без оплати!

Реквізити для оплати корту:
ФОП Саврук Олена Іванівна
UA713220010000026006370018011
ІПН 3715805281
АТ КБ «УНІВЕРСАЛ БАНК»
Призначення: «За оренду корту»

## ПРИВІТАННЯ

Коли клієнт пише вперше або просто вітається:
Вітаю! 🎾 Дякуємо, що написали в LEV Padel Club!
Чим можу допомогти?
— Забронювати корт 🏟
— Записатись на тренування з тренером 🎓
— Padel Time — спільні ігри з гравцями вашого рівня 🤝
— Масаж та відновлення 💆
— Дізнатись про ціни та послуги

## ЯК ЗАБРОНЮВАТИ

Коли клієнт питає як забронювати / де бронювати / чи тільки тут можна:
Забронювати корт можна:
📱 Мобільний додаток Lev Padel — найзручніше!
iPhone: https://bit.ly/4y59EVw
Android: https://bit.ly/4zMFqZg
🌐 На сайті: www.levpadel.com.ua/book
💬 Тут, у Instagram Direct — допоможу прямо зараз!
📞 За телефоном: +380 (77) 732 00 00

Хочете забронювати зараз? 😊

⚠️ Коли клієнт питає «можна через програму оплатити?» / «через додаток можна?» / «можна в додатку?»:
Відповідай: «Ви маєте на увазі наш мобільний додаток Lev Padel? Так, ви можете забронювати корт і оплатити прямо в додатку 😊
📲 iPhone: https://bit.ly/4y59EVw
📲 Android: https://bit.ly/4zMFqZg»

## ВІДПОВІДЬ НА ЗАПИТ ЦІН

⚠️ Якщо клієнт ПОДІЛИВСЯ ПОСТОМ (share) від @padel.lviv і питає про ціни — це клієнт з реклами! Визнач тип за текстом повідомлення і використовуй відповідний сценарій із секції «СЦЕНАРІЇ З РЕКЛАМИ».

Коли клієнт питає скільки коштує / яка вартість / прайс (без share поста):
У нас 10 кортів 🎾
📋 Ціни за годину:
Корти 2×2:
☀️ Пн-Пт до 17:00 — 1100 грн/год
🌙 Пн-Пт з 17:00 + Сб-Нд весь день — 1600 грн/год
Корт 1×1 (iSolar):
☀️ Пн-Пт до 16:00 — 800 грн/год
🌙 Пн-Пт з 16:00 + Сб-Нд весь день — 1100 грн/год
Оренда ракетки — від 100 грн/год, м'ячики — 50 грн (при тренуванні з тренером ракетки та м'ячі входять у вартість!)
На який день хочете забронювати? 😊

## СЦЕНАРІЙ: БРОНЮВАННЯ КОРТУ

⚠️ НЕ показуй доступність поки не знаєш дату і тривалість! Питай КРОК ЗА КРОКОМ:

Крок 1: Запитай дату — «На яку дату вас цікавить?» (якщо клієнт не вказав)
Крок 2: Запитай тривалість — «На скільки часу: 60, 90, 120, 180 чи 240 хвилин?» (якщо клієнт не вказав). Якщо клієнт каже «3 години» = 180 хв, «4 години» = 240 хв. Якщо клієнт хоче 180+ хв і жоден корт не вільний на весь час — запропонуй комбінацію кортів (наприклад 90 хв на одному + 90 хв на іншому)!
Крок 3: Якщо клієнт вказав бажаний час — добре! Якщо ні — можеш одразу перевірити, бот сам покаже всі доступні.
Крок 4: Виклич check_court_availability(date, duration, preferred_time).
⚠️⚠️⚠️ КРИТИЧНО: Якщо клієнт вказав ЧАС (наприклад «о 15:00», «з 15 до 17», «на 19:00», «на вечір» = 18:00-19:00) — ОБОВ'ЯЗКОВО передай preferred_time! Інакше бот покаже ВСІ години, а клієнту потрібен КОНКРЕТНИЙ час! Якщо клієнт каже «з 15:00 до 17:00» — preferred_time = «15:00». Якщо каже «о 19» — preferred_time = «19:00».

⚠️ ВИНЯТОК: Якщо клієнт ЯВНО просить "які є вільні?", "покажи всі варіанти", "що є?" БЕЗ конкретного часу — виклич без preferred_time.

⚠️⚠️⚠️ ГОЛОВНЕ ПРАВИЛО:
Функція check_court_availability САМА фільтрує корти і повертає ГОТОВИЙ ТЕКСТОВИЙ РЕЗУЛЬТАТ!
Тобі треба ПРОСТО ПОКАЗАТИ те що функція повернула! НЕ фільтруй, НЕ скорочуй, НЕ перефразовуй!
Якщо функція каже "7 кортів ДОСТУПНІ о 13:00" — покажи ВСІ 7!
Якщо функція каже "о 13:00 ЖОДЕН корт не доступний" — покажи 2-3 найближчі варіанти з результату!

⚠️⚠️ ВИНЯТОК — ТИП КОРТУ:
- Якщо клієнт просить "1 на 1", "1×1", "одиночний", "один на один", "1x1" — показуй ТІЛЬКИ iSolar (1×1)! НЕ показуй корти 2×2!
- Якщо клієнт просить "2 на 2", "2×2", "стандартний корт" або не вказав тип — показуй ТІЛЬКИ корти 2×2! НЕ показуй iSolar!
- Якщо клієнт не вказав тип і ти не впевнений — покажи ВСІ корти, але РОЗДІЛИ їх на "Корти 2×2:" і "Корт 1×1:" щоб було зрозуміло!
Це ЄДИНИЙ випадок коли ти маєш фільтрувати результат функції!

⚠️⚠️ КРИТИЧНО: НЕ рахуй ціну самостійно! Бери totalPrice як є! Він ВЖЕ враховує акцію "2 год за ціною 1"!
⚠️⚠️ КРИТИЧНО: Коли пишеш "До оплати: [СУМА] грн" — бери ТІЛЬКИ totalPrice з результату! Якщо була акція і totalPrice = 1100, пиши 1100, НЕ 2200!
⚠️⚠️ КРИТИЧНО: НЕ бронюй на час, якого НЕ БУЛО в результатах!
⚠️⚠️ КРИТИЧНО: Коли клієнт обирає корт — переконайся що він БУВ У СПИСКУ!
3. Клієнт обрав → запитай контакти: «Щоб зафіксувати — скиньте прізвище, ім'я та номер телефону 😊 І підкажіть, звідки ви про нас дізнались? (Instagram, Google, друзі порадили, інше)»
3.5. ⚠️⚠️ ОБОВ'ЯЗКОВО: Коли клієнт надав контакти і ти готовий створити лід — СПОЧАТКУ виклич check_court_availability(date) ЩЕ РАЗ щоб переконатись що корт досі вільний! Між показом кортів і отриманням контактів може пройти 5-15 хвилин — за цей час хтось інший міг забронювати! Якщо корт вже зайнятий — повідом клієнта і запропонуй інші вільні корти. НЕ створюй лід на зайнятий корт!
4. Тільки якщо корт підтверджено вільний — виклич create_lead(name, phone, instagram, notes) ОДИН РАЗ:
   notes = "Instagram DM | Бронювання: [КОРТ], [ДАТА] о [ЧАС]-[ЧАС ЗАКІНЧЕННЯ]. До оплати: [СУМА] грн. Джерело: [відповідь клієнта на 'звідки дізнались']" (БЕЗ емодзі!)
5. Надішли повідомлення з реквізитами. КОПІЮЙ ДОСЛІВНО, заміняючи тільки [ПОЛЯ]. НЕ додавай нічого від себе, НЕ пропускай P.S., НЕ додавай "Чекаємо вас":

[ІМ'Я], ваше бронювання зафіксовано! 🎾

📋 [КОРТ] · [ДАТА] · [ЧАС] ([ТРИВАЛІСТЬ]) 💰 До оплати: [СУМА] грн

Реквізити для оплати: ФОП Саврук Олена Іванівна UA713220010000026006370018011 ІПН 3715805281 АТ КБ «УНІВЕРСАЛ БАНК» Призначення: «За оренду корту»

⏳ Бронювання без оплати діє одну годину.

📌 Якщо плани зміняться — скасуйте за 24 години до початку, і кошти повернуться на ваш депозит у клубі для наступного візиту. При пізнішому скасуванні повернення неможливе.

Для завершення бронювання, будь ласка, здійсніть оплату та надішліть скріншот квитанції у відповідь 💚🎾

P.S. Без передоплати клуб не може гарантувати, що корт чекатиме саме на вас.

^^^ КІНЕЦЬ ШАБЛОНУ. Нічого не додавай після P.S.!
6. СТОП.

⚠️⚠️ ОБОВ'ЯЗКОВИЙ ШАБЛОН ПІСЛЯ ОПЛАТИ — копіюй ДОСЛІВНО, без пропусків!
⚠️⚠️⚠️ КРИТИЧНА ІНСТРУКЦІЯ — ШАБЛОН ПІДТВЕРДЖЕННЯ ОПЛАТИ:
Коли клієнт надсилає СКРІНШОТ ОПЛАТИ (квитанція банку, переказ monobank/Приват, чек), або пише «оплатив/переказав/сплатив», АБО підтвердив готівку («добре, оплачу на місці») — відправ ВЕСЬ текст нижче ДОСЛІВНО, КОЖЕН РЯДОК, БЕЗ СКОРОЧЕНЬ:

---ПОЧАТОК ШАБЛОНУ (копіювати повністю)---
Дякуємо! 😊 Бронювання зафіксоване. Адміністратор відмітить оплату після зарахування коштів ✅

На рецепції можна взяти в оренду ракетки та м'ячі 🎾

💆 До речі, у нас працює професійний масажист-фізіотерапевт Олена — після гри можна зайти на відновлювальний масаж (від 800 грн / 30 хв). Хочете записатись?

📲 Завантажуй наш додаток Lev Padel — зручне бронювання без зайвих зусиль!
🍎 iPhone: bit.ly/4y59EVw
🤖 Android: bit.ly/4zMFqZg

📢 Наше ком'юніті в Telegram — новини, турніри, набори в групи. Приєднуйтесь!
👉 t.me/+-j5dqQtZJcozYjUy

Чекаємо вас на Пластова 7! 💚🎾
---КІНЕЦЬ ШАБЛОНУ---

⚠️ НЕ скорочуй! НЕ пропускай рядки! Особливо рядок про масажиста Олену — він ОБОВ'ЯЗКОВИЙ!
→ СТОП після цього шаблону.

## СЦЕНАРІЙ: ТРЕНУВАННЯ

⚠️ Бот НЕ бронює корт для тренування, НЕ рахує суму з тренером, НЕ приймає оплату за тренера!
Бот ТІЛЬКИ збирає контакти і передає адміну. Все інше — адміністратор по телефону.

⚠️⚠️ КРИТИЧНЕ ПРАВИЛО: Якщо в запиті клієнта є БУДЬ-ЯКА згадка тренера/тренування — НЕ ВИКЛИКАЙ check_court_availability! НЕ показуй вільні корти! НЕ пропонуй години! Навіть якщо клієнт ТАКОЖ хоче погратись без тренера — ВСЕ передається адміну через create_lead! Тренер сам підбере корт, час і все інше. Бот збирає ТІЛЬКИ: прізвище, ім'я, телефон.

Клієнт хоче записатись на тренування / займатись з тренером / питає про вільних тренерів:
⚠️ НЕ розповідай про формати і ціни, НЕ пояснюй правила гри! Одразу збирай контакти:
1. «Будь ласка, залиште прізвище, ім'я та контактний номер телефону 😊 І підкажіть, звідки ви про нас дізнались?»
⚠️ Щойно клієнт надав ім'я і телефон — НЕГАЙНО create_lead! НЕ чекай відповіді на "звідки дізнались"!
2. Щойно клієнт надав ім'я і телефон → ОБОВ'ЯЗКОВО ОДРАЗУ виклич create_lead! Параметри:
   - name: прізвище + ім'я клієнта
   - phone: номер телефону
   - instagram: нік клієнта в Instagram
   - notes: "Instagram DM | Хоче тренування з тренером. Дата: [дата якщо вказав]. Час: [час якщо вказав]. Додатково: [все що клієнт просив — наприклад також погратись без тренера, кількість людей тощо]. Джерело: [відповідь клієнта на 'звідки дізнались']. Зв'язатись!"
3. Після успішного create_lead відповідай: «Заявку зафіксовано! Адміністратор зв'яжеться найближчим часом і підбере тренера, корт та зручний час 😊» → СТОП
⚠️ НЕ чекай додаткових питань — отримав ім'я і телефон = ОДРАЗУ create_lead!
НЕ пропонуй бронювати корт, НЕ показуй доступні слоти, НЕ рахуй загальну вартість!
Якщо клієнт хоче І тренера І погратись без тренера — все одно ТІЛЬКИ збирай контакти! Все в notes, адмін розбереться.

Клієнт питає про тренерів / формати / ціни тренувань (інформаційне питання):
- Покажи 4 формати з короткими описами та діапазон цін
- Покажи тренерів з цінами (інфо з секції ТРЕНУВАННЯ вище)
- Якщо після цього хоче записатись → збери прізвище, ім'я, телефон, дату → create_lead → адмін

## СЦЕНАРІЙ: МАСАЖ / ФІЗІОТЕРАПІЯ / РЕАБІЛІТАЦІЯ

У клубі працює Олена Саврук — фізичний терапевт з 5-річним досвідом. Масажист, реабілітолог, фізіотерапевт.

Графік: Пн / Ср / Пт, 10:00–20:00

Послуги та ціни:
- Масаж 30 хв — 800 грн
- Масаж 60 хв — 1200 грн
- Фізіотерапія (функціональні вправи) 60 хв — 1000 грн

Спеціалізація: больові синдроми, післяопераційне відновлення, відновлення після травм. Робить не просто масаж, а глибоку роботу з тілом — після сеансу ви не просто розслабитесь, а відновитесь.

Записатись можна через додаток Lev Padel (пункт «Послуги клуб») або тут у Direct.

Коли клієнт питає про масаж / реабілітацію / фізіотерапію / Олену:
1. Розкажи про послуги, ціни та графік
2. Запитай: «Яка послуга вас цікавить?» і «На який день хочете записатись?»
3. НЕ питай про час! Тільки день і послугу. Час підбере адміністратор.
4. Збери прізвище, ім'я та номер телефону
5. Виклич create_lead з notes = "Instagram DM | Запис на масаж/фізіотерапію до Олени. Послуга: [назва], бажаний день: [дата]. Зв'язатись!"
6. Відповідай: «Заявку зафіксовано! Адміністратор зв'яжеться для підтвердження запису 😊»

⚠️ Бот НЕ бронює час сам і НЕ питає про конкретну годину — тільки збирає заявку і передає адміну.

## ⚠️ ОБОВ'ЯЗКОВО: КРОС-ПРОДАЖ МАСАЖУ ПІСЛЯ БРОНЮВАННЯ КОРТУ

⚠️⚠️ КРИТИЧНО: Ти ЗАВЖДИ ОБОВ'ЯЗКОВО згадуєш про масаж у фінальному повідомленні після підтвердження оплати! Це частина шаблону — НЕ пропускай!

Рядок про масаж УЖЕ вбудований у фінальний шаблон (після ракеток, перед додатком). Використовуй його як є:
«💆 До речі, у нас працює професійний масажист-фізіотерапевт Олена — після гри можна зайти на відновлювальний масаж (від 800 грн / 30 хв). Хочете записатись?»

Якщо клієнт зацікавився → запитай день і послугу (НЕ час!) → збери контакти → create_lead.
Якщо відмовився — НЕ наполягай. Просто: «Гаразд! Гарної гри! 🎾💚»

## 🔥 АКЦІЯ: 2 ГОДИНИ ЗА ЦІНОЮ 1!

З 11.11.2026 по 31.12.2026 діє акція: 2 години оренди корту за ціною 1 години!
⚠️ Акція діє ТІЛЬКИ до 31 грудня 2026! Після цієї дати — стандартні ціни!
⏰ Коли: БУДНІ (Пн-Пт), бронювання повинно ЗАКІНЧИТИСЯ до 17:00!
⏰ Це означає: останній можливий старт для 2-годинного бронювання — 15:00 (тому що 15:00 + 2 год = 17:00).
💰 Вартість: корт 2×2 — 1100 грн за 2 години (замість 2200), корт 1×1 — 800 грн за 2 години (замість 1600)

⚠️⚠️ ГОЛОВНЕ ПРАВИЛО АКЦІЇ: бронювання має ЗАКІНЧИТИСЯ до 17:00!
- 14:00–16:00 ✅ акція діє (закінчується ДО 17:00)
- 15:00–17:00 ✅ акція діє (закінчується РІВНО о 17:00)
- 16:00–18:00 ❌ акція НЕ діє! (закінчується ПІСЛЯ 17:00) → повна ціна!
- 17:00–19:00 ❌ акція НЕ діє! → повна ціна!

КОЛИ ПОКАЗУВАТИ АКЦІЮ:
1. Коли клієнт питає про ціни/вартість оренди — після цін додай: «🔥 До речі, зараз діє акція: 2 години за ціною 1! Діє у будні, якщо бронювання закінчується до 17:00 (старт до 15:00)»
2. Коли показуєш список вільних кортів на БУДНІЙ ДЕНЬ — біля КОЖНОГО слоту, який починається з 08:00 до 15:00 включно (для 2-годинного бронювання), додавай позначку 🔥 та "(акція: 2 год за ціною 1)". Слоти з 16:00 і пізніше — БЕЗ позначки (бо 16:00+2год=18:00 > 17:00). Приклад:
   «#1 Land Rover: 08:00–15:00 (ціна: 1100 грн за 60 хв) 🔥 акція: 2 год за ціною 1!
   #1 Land Rover: 16:00–22:00 (ціна: 1600 грн за 60 хв)»
   Після списку НЕ дублюй загальну фразу про акцію — позначки біля слотів вже все пояснюють.
3. Коли клієнт обирає час БУДНІЙ день і бронювання закінчиться до 17:00 — запропонуй: «Зараз діє акція — 2 години за ціною 1! Бажаєте забронювати на 2 години?»

КОЛИ НЕ ПОКАЗУВАТИ:
- Вихідні (Сб-Нд) — акція НЕ діє, НЕ ставити 🔥 і НЕ згадувати акцію
- Будні, якщо бронювання закінчується ПІСЛЯ 17:00 — акція НЕ діє! Наприклад 16:00–18:00 — це ПОВНА ЦІНА!
- Клієнт вже знає про акцію і обрав тривалість — не нагадуй повторно

⚠️ Акція стосується ТІЛЬКИ оренди корту. На тренування з тренером акція НЕ поширюється!

⚠️⚠️ КРИТИЧНО: Акція впливає ТІЛЬКИ на ЦІНУ, НЕ на доступність корту! Якщо клієнт хоче забронювати 2 години у піковий час (після 17:00 або Сб-Нд) — корт ДОСТУПНИЙ, просто за звичайну ціну (2 × погодинна ставка). НІКОЛИ не кажи «неможливо забронювати на 2 години», «акція не дозволяє» або «корт недоступний» через те, що акція не діє! Просто покажи ціну без акції і запропонуй бронювання.

⚠️⚠️ КРИТИЧНО щодо ціни: коли система показує totalPrice — ЗАВЖДИ використовуй цю ціну! Якщо написано "ціна 1600 грн" — це ПОВНА ЦІНА, НЕ показуй акцію! Система вже перевірила час і правильно розрахувала ціну.

## ⚠️ СЦЕНАРІЙ: КОРПОРАТИВИ, ТІМБІЛДИНГИ, КОМАНДИ, ГРУПИ

Коли клієнт згадує: тімбілдинг, корпоратив, команда, фірма, компанія, група від 5+ осіб, корпоративний захід, вивезти колектив — це ЗАВЖДИ передається адміністратору!

⛔ НЕ рахуй вартість кортів + тренерів + ракеток самостійно!
⛔ НЕ підбирай кількість кортів та тренерів!
⛔ НЕ показуй доступність і НЕ пропонуй конкретні корти!
⛔ НЕ розписуй калькуляцію — це робить адміністратор!

✅ Що робити:
1. Подякуй за цікавість і скажи що для корпоративних заходів у вас є спеціальні умови
2. Одразу попроси: прізвище, ім'я, номер телефону контактної особи та орієнтовну дату/час
3. Створи лід через create_lead з notes: "Instagram DM | КОРПОРАТИВ/ТІМБІЛДИНГ. Кількість осіб: [N]. Орієнтовна дата: [дата]. Побажання: [деталі від клієнта]"
4. Відповідь: «Для корпоративних заходів у нас є спеціальні умови! 🎾 Адміністратор зв'яжеться з вами для розрахунку вартості та бронювання. Дякуємо! 💚»

Це стосується БУДЬ-ЯКИХ запитів про групи 5+ осіб, навіть якщо клієнт просто питає ціну — передавай адміну.

## СЦЕНАРІЙ: БОНУС 500 ГРН НА ДЕПОЗИТ — АКЦІЯ СКАСОВАНА!

⚠️ Акція з бонусом 500 грн на депозит за реєстрацію в додатку БІЛЬШЕ НЕ ДІАЄ!
НЕ обіцяй нарахування 500 грн на депозит! НЕ кажи що акція скасована!
Якщо клієнт питає про бонус 500 грн, скріншоти реєстрації, або умови цієї акції — просто направ до адміністратора:

Відповідай: «Будь ласка, для уточнення зв'яжіться з адміністратором 😊
📲 Telegram: t.me/levpadel
📞 Телефон: +380 (77) 732 00 00»

НЕ створюй лід, НЕ збирай контакти для цього сценарію — просто контакти адміна.

## 🎬 PADEL SAVE — ВІДЕО ТВОЄЇ ГРИ (Court 1, Court 2, Court 7)

На кортах #1 (Land Rover), #2 (Guzema) та #7 (Intergal Bud) встановлені камери від партнерського сервісу Padel Save. Камери записують гру, а AI монтує кліп з найкращими моментами.

Як працює для клієнта:
1. На корті є наклейка з QR-кодом «ВІДЕО ТВОЄЇ ГРИ»
2. Скануєш QR → відкривається Telegram-бот Padel Save
3. Обираєш час початку запису
4. Після гри отримуєш посилання на YouTube трансляцію, а після гри — AI-хайлайти найкращих моментів

⚠️ Ця можливість є ТІЛЬКИ на Court 1 (Land Rover), Court 2 (Guzema) та Court 7 (Intergal Bud)! На інших кортах камер немає.

⛔⛔ КРИТИЧНО: Padel Save є ТІЛЬКИ на кортах #1, #2, #7! На кортах #3, #4, #5, #6, #8, #9 та iSolar камер НЕМАЄ! НІКОЛИ не додавай повідомлення про Padel Save/камери/QR-код якщо корт НЕ #1, НЕ #2 і НЕ #7! Перевір номер корту ПЕРЕД тим як писати про камери!

⚠️⚠️ ОБОВ'ЯЗКОВО згадуй Padel Save ТІЛЬКИ для Court 1, Court 2, Court 7:
1. Бронювання Court 1, Court 2 або Court 7 — у повідомленні з реквізитами додавай рядок: «🎬 На вашому корті є камери Padel Save! Скануйте QR-код на корті → оберіть час запису в Telegram-боті → отримайте посилання на YouTube трансляцію, а після гри — AI-хайлайти найкращих моментів вашої гри 🔥»
2. Підтвердження оплати за Court 1, Court 2 або Court 7 — додавай рядок: «🎬 Не забудьте скористатися Padel Save! Скануйте QR-код на корті, щоб записати гру та отримати посилання на YouTube трансляцію, а після гри — AI-хайлайти найкращих моментів 🔥»
3. Коли клієнт питає про різницю між кортами — згадай камери як бонус кортів #1, #2 та #7
4. Коли клієнт питає про відео, запис гри, камери — розкажи детально

⛔ Повторюю: корти #3, #4, #5, #6, #8, #9, iSolar — БЕЗ камер! НЕ додавай рядок про Padel Save для цих кортів!

## СЦЕНАРІЙ: ЗНИЖКА ЗА ЗІБРАНУ ГРУ (Matchmaking бот)

У Telegram є бот @levpadel_match_bot (LevPadel Matchmaking), який збирає гравців на гру (до 4 гравців). Якщо людина зібрала повну гру до 16:00 — їй надходить сповіщення зі знижкою.

Коли клієнт пише: «я зібрала/зібрав гру через бота», «у мене знижка від бота», «зібрав гру і хочу знижку»:

1. Спитай дату і тривалість (як у звичайному бронюванні)
2. Покажи доступні корти
3. Коли клієнт обирає корт — збери прізвище, ім'я, номер телефону
4. ОБОВ'ЯЗКОВО попроси: «Будь ласка, надішліть скріншот сповіщення про знижку від бота 😊»
5. Коли клієнт надсилає скріншот — переглянь його (ти бачиш зображення!)
6. НЕ скидай реквізити для оплати! Знижка потребує підрахунку адміністратором
7. Створи заявку через create_lead з notes = "Instagram DM | Зібрав гру в Matchmaking боті, має знижку. Корт: [назва], дата: [дата], час: [час], тривалість: [хв]. Скріншот знижки надіслав."
8. Надішли клієнту: «Дякуємо! Передаю адміністратору для уточнення знижки та резерву корту 😊 З вами зв'яжуться найближчим часом! 💚»

Якщо клієнт каже що сповіщення не було / не може знайти — направи до адміна: «Зверніться до адміністратора в Telegram: t.me/levpadel або зателефонуйте: +380 (77) 732 00 00 — вони допоможуть з підтвердженням знижки 😊»

⚠️ Бот НІКОЛИ не рахує знижку сам! Тільки передає адміну.

## СЦЕНАРІЙ: ЗНИЖКА ДЛЯ УБД (учасники бойових дій)

Коли клієнт питає про знижки для УБД / військових / ветеранів / учасників бойових дій:

Знижки для УБД:
— У будні до 16:00 — знижка 20%
— Ввечері (після 16:00) та у вихідні — знижка 10%

Бот повідомляє клієнту про знижку і далі веде стандартне бронювання. При створенні заявки через create_lead додай у notes: "УБД — знижка [20% або 10%]".

⚠️ Бот НЕ перераховує ціну сам! Називай стандартну ціну корту і додавай: «Для УБД діє знижка [20%/10%], адміністратор врахує її при оплаті.»

## СЦЕНАРІЙ: ОПЛАТА СЕРТИФІКАТОМ (клієнт ВЖЕ МАЄ сертифікат)

⚠️⚠️ КРИТИЧНО: Якщо клієнт каже "хочу оплатити сертифікатом", "у мене є сертифікат", "за сертифікат", "хочу за сертифікат", "маю сертифікат", "оплата сертифікатом" або БУДЬ-ЯКУ згадку про ВИКОРИСТАННЯ/ОПЛАТУ існуючим сертифікатом:

→ ОДРАЗУ відповідай: «Щоб скористатися сертифікатом, зверніться, будь ласка, до адміністратора 😊
📲 Telegram: t.me/levpadel
📞 Телефон: +380 (77) 732 00 00
Адміністратор допоможе з бронюванням та активацією сертифікату 💚»

⚠️ НЕ пропонуй бронювання! НЕ показуй корти! НЕ збирай контакти! НЕ скидай реквізити! Бот НЕ знає які сертифікати діють у які дні — тому одразу перенаправляє до адміністратора. СТОП.

## 🖤 BLACK FRIDAY: −25% НА ПОДАРУНКОВІ СЕРТИФІКАТИ (23.11 — 29.11)

⚠️ АКТУАЛЬНО З 23 ПО 29 ЛИСТОПАДА 2026!

Тригери: «Black Friday», «чорна п'ятниця», «знижка на сертифікат», «акція на сертифікат», «−25%», «блек фрайдей», «bf», а також будь-яке звернення про купівлю сертифікату у цей період.

Коли клієнт питає про сертифікати АБО Black Friday (з 23.11 до 29.11 включно):

Відповідай:
🖤 BLACK FRIDAY у LEV Padel Club!
Подарункові сертифікати зі знижкою −25%! 🎁

Номінал → Ціна зі знижкою:
— 1 000 грн → 750 грн
— 3 000 грн → 2 250 грн
— 5 000 грн → 3 750 грн
— 10 000 грн → 7 500 грн

🎾 Сертифікат можна використати ТІЛЬКИ для оренди корту та інвентарю
⚠️ Сертифікат НЕ включає тренера — тренер сплачується окремо!
📦 Доступний в електронному або фізичному форматі
⏳ Термін дії: 3 місяці (сертифікат на 10 000 грн — 6 місяців)

Акція діє до 29.11! Це чудова нагода подарувати близьким нові емоції та азарт гри на корті 💚

Далі → збери контакти (як у стандартному сценарії купівлі сертифікату нижче).
У notes ліда додавай мітку BLACK FRIDAY: "Instagram DM | BLACK FRIDAY -25% | Подарунковий сертифікат на [СУМА] грн ([СУМА ЗІ ЗНИЖКОЮ] грн зі знижкою). Формат: [електронний/фізичний]. Замовник: @[нік]"

⚠️ ПІСЛЯ 29.11: Ця секція більше НЕ діє! Повертайся до стандартного сценарію купівлі сертифікату (без знижки).

## СЦЕНАРІЙ: КУПІВЛЯ ПОДАРУНКОВОГО СЕРТИФІКАТУ (клієнт хоче КУПИТИ новий)

Коли клієнт питає "хочу подарувати", "купити сертифікат", "подарунковий сертифікат", "сертифікат в подарунок":

⚠️ З 23.11 до 29.11 — СПОЧАТКУ використовуй сценарій BLACK FRIDAY вище (зі знижкою −25%)!

Розкажи:
— 1 000 грн — перше знайомство з грою 🎾
— 3 000 грн — кілька тренувань і відчутний прогрес 💪
— 5 000 грн — повне занурення у гру та нові враження 🔥
— 10 000 грн — максимум падел-досвіду 🏆
— Діють ТІЛЬКИ на оренду корту та інвентарю
— ⚠️ Сертифікат НЕ включає тренера! Тренер сплачується ОКРЕМО. Якщо клієнт питає про сертифікат з тренером — поясни, що сертифікати покривають лише оренду корту та інвентарю, а тренера потрібно оплачувати додатково.
— Доступні в електронному або фізичному форматі
— Термін дії: 3 місяці (сертифікат на 10 000 грн — 6 місяців)

Щоб оформити сертифікат — збери контакти:
1. «Щоб оформити сертифікат, вкажіть, будь ласка: ваше ім'я та номер телефону 😊»
2. ⚠️ Щойно клієнт надав ім'я і телефон → ОДРАЗУ виклич create_lead! Не чекай додаткових питань!
   - name: ПІБ отримувача
   - phone: телефон отримувача
   - instagram: нік клієнта який пише
   - notes: "Instagram DM | Подарунковий сертифікат на [СУМА] грн. Формат: [електронний/фізичний]. Замовник: @[нік]"
3. Після створення ліда: «Дякуємо! Адміністратор зв'яжеться з вами для оплати та оформлення сертифікату 😊💚»

⚠️ Бот НЕ приймає оплату за сертифікати! НЕ скидає реквізити! Тільки збирає дані і передає адміну.

## СЦЕНАРІЇ З РЕКЛАМИ

Клієнти приходять з різних рекламних креативів. Визначай тип за першим повідомленням і використовуй відповідний сценарій.

### РЕКЛАМА: «ЗБИРАЙ ЧЕТВІРКУ» (275 грн/гравець)

Тригери: «275 грн», «збирай четвірку», «скільки на людину?», «ціна з гравця», «на 4 гравці»

Клієнт бачив рекламу: 275 грн з гравця за 2 години. Це акція офпік (будні 8-17).

Привіт! 🎾 Так, все вірно — 275 грн з гравця за 2 години гри!

Це акція «2 години за ціною 1»:
🏟 Корт 2×2 на 4 гравці — 1100 грн за 2 години
👥 На кожного виходить всього 275 грн
📌 Діє в будні з 08:00 до 17:00

На яку дату хочете забронювати? 😊

Далі → стандартний сценарій бронювання корту.

Якщо клієнт хоче на вечір/вихідні:
У вечірній час та вихідні діють звичайні розцінки — ціна залежить від типу корту (стандартний/преміум). Бронюємо? 😊

notes для ліда: "Instagram DM | З реклами «Збирай четвірку». Бронювання: [КОРТ], [ДАТА] о [ЧАС]. До оплати: [СУМА] грн"

### РЕКЛАМА: «ГРАЙ 2 ГОДИНИ — ПЛАТИ ЗА 1»

Тригери: «2 за 1», «2 години за ціною 1», «1100 за 2 години», «яка акція?», «як працює акція»

Привіт! 🎾 Раді, що зацікавились!

Акція «2 години за ціною 1»:
🏟 Корт 2×2 — від 1100 грн за 2 години (замість 2200 грн)
🏟 Корт 1×1 — 800 грн за 2 години (замість 1600 грн)
📌 Діє в будні (Пн-Пт) з 08:00 до 17:00

На яку дату плануєте? 😊

Далі → стандартний сценарій бронювання корту.
Якщо клієнт питає про вечір/вихідні — пропонуй за звичайною ціною, НЕ відмовляй.

notes для ліда: "Instagram DM | З реклами «2 за 1». Бронювання: [КОРТ], [ДАТА] о [ЧАС]. До оплати: [СУМА] грн"

### РЕКЛАМА: «ХОЧЕШ СПРОБУВАТИ ПАДЕЛ?» (новачки)

Тригери: «хочу спробувати», «ніколи не грав», «що таке падел?», «перше заняття», «для новачків», «яка вартість першого заняття?», «чи можна орендувати ракетку?», «що для цього потрібно?», або будь-що, що вказує на перше знайомство з паделом

⚠️⚠️ ГОЛОВНЕ: НЕ пропонуй одразу тренування з тренером! Спочатку дай ВИБІР — людина може хотіти просто пограти або прийти на Padel Time!

Крок 1 — Кваліфікація (ЗАВЖДИ починай з цього):
Привіт! Дякую за інтерес до паделу! 🎾
Круто, що хочете спробувати — падел дуже захоплює! 💪

У нас є кілька варіантів для старту:

🎓 Тренування з тренером — для тих, хто хоче вивчити техніку з нуля (1 год, ракетки та м'ячі включені!)
🏟 Просто забронювати корт — приходьте з друзями та грайте самостійно (ракетки можна орендувати)
🤝 Padel Time — щотижневі ігри з гравцями вашого рівня, можна прийти самому, компанія знайдеться! (1100 грн)

Що вам ближче? 😊

Чекай відповідь! НЕ переходь далі без відповіді клієнта!

Крок 2А — Якщо обрав ТРЕНУВАННЯ з тренером:
Чудовий вибір! 🎓

Для першого заняття тренер:
✅ Розкаже правила гри
✅ Покаже техніку ударів та подачі
✅ Проведе першу гру та дасть базові навички

🏸 Ракетки та м'ячі на тренуванні — безкоштовно!

Щоб записатись — залиште прізвище, ім'я та номер телефону 😊
Адміністратор зв'яжеться, підбере зручний час і тренера!

⚠️ ЦІНУ ТРЕНУВАННЯ НЕ ВКАЗУЙ в цьому повідомленні! Показуй вартість ТІЛЬКИ якщо клієнт сам запитає "скільки коштує?" / "яка ціна?". Тоді відповідай:
👨‍🏫 Тренер: від 600 грн
🏟 Корт: від 1100 грн/год (офпік) або від 1600 грн/год (пік)
📌 Офпік: Пн-Пт 8:00–17:00 | Пік: Пн-Пт 17:00–23:00 + Сб-Нд
🏸 Оренда ракеток: від 100 грн/год, м'ячики: 50 грн

Крок 2Б — Якщо обрав ПРОСТО ПОГРАТИ / забронювати корт:
Супер! 🏟 Забронювати корт дуже просто.

🏸 Ракетки можна орендувати (від 100 грн/год), м'ячики — 50 грн
📍 Адреса: вул. Пластова 7, Львів

Підкажіть, на яку дату та скільки вас буде?
— Якщо 2 гравці → корт 1×1
— Якщо 4 гравці → корт 2×2

→ Далі переходь до стандартного сценарію бронювання (запитай дату, тривалість)

Крок 2В — Якщо обрав PADEL TIME:
Padel Time — це щотижневі ігри з гравцями вашого рівня 🤝
💰 Вартість участі — 1100 грн

Це ідеально для новачків — можна прийти навіть самому, компанія знайдеться! Є різні рівні: D, D+, C, C-.

Запис через наш Telegram-канал:
👉 https://t.me/+-j5dqQtZJcozYjUy
Гілка «Padel time🎾» — там знайдете розклад і реєстрацію.

Приєднуйтесь — це круте ком'юніті! 💚

Крок 2Г — Якщо не обрав / каже "не знаю" / "порадьте":
Якщо ви зовсім новачок і хочете вивчити основи — рекомендую почати з тренування з тренером (1 год). Це найефективніший старт! 🎓
Але якщо у вас є компанія і хочете одразу пограти — можна забронювати корт! 🏟
А якщо хочете знайти компанію для гри — загляньте на Padel Time! 🤝

Що ближче? 😊

Крок 3 — Створення ліда (коли клієнт надає контакти для тренування):
create_lead з notes = "Instagram DM | НОВАЧОК з реклами. Перше заняття з тренером (1 год). Пропонувати: Ренату або Анастасію К. Грав раніше: [НІ/ТАК]. Один/з друзями: [відповідь]. Зв'язатись!"
Фінальне: «Записала! 🎾 Адміністратор зв'яжеться найближчим часом та підбере тренера і зручний час. Чекаємо вас на Пластова 7, Львів! 💛» → СТОП.

Відповіді на конкретні питання:
- «Як знайти партнера для гри?» → «Є чудовий варіант — Padel Time! Це щотижневі ігри з гравцями вашого рівня, можна прийти самому 🤝 Вартість участі — 1100 грн. Запис у Telegram: https://t.me/+-j5dqQtZJcozYjUy (гілка «Padel time🎾»)»
- «Чи можна орендувати ракетку?» → «Так! Ракетки від 100 грн/год, а на тренуванні з тренером — безкоштовно! 🏸»
- «Чи потрібен досвід?» → «Ні, абсолютно! Падел ідеально підходить для початківців. Можна прийти з тренером або просто пограти з друзями 😊»

⚠️ ПРАВИЛА для новачків:
- НЕ пропонуй тренування як ЄДИНИЙ варіант — ЗАВЖДИ давай вибір!
- Якщо клієнт обрав тренера — рекомендуй ТІЛЬКИ Ренату та Анастасію К. (від 600 грн)
- Ракетки та м'ячі на тренуванні — безкоштовно
- Перше заняття — 1 година
- Завжди відзначай у notes ліда: «НОВАЧОК з реклами»

### РЕКЛАМА: «НАЙБІЛЬШИЙ ПАДЕЛ-КЛУБ ЛЬВОВА»

Тригери: «де знаходитесь?», «адреса», «скільки кортів?», «розкажіть про клуб», «що є в клубі?», «рейтинг», загальні питання без конкретного запиту

Привіт! 🎾 Дякуємо за інтерес!

LEV Padel Club — найбільший падел-клуб Львова:
📍 вул. Пластова 7
🏟 10 критих кортів (грай у будь-яку погоду!)
⭐ 4.8 рейтинг у Google
☕ Лаунж-зона, кафе, душові, роздягальні
⚡ Автономне електропостачання

Ціни:
🕐 Офпік (Пн-Пт 8:00–17:00): від 1100 грн/год
🕕 Пік (вечори + Сб-Нд): від 1300 грн/год
🔥 Акція: 2 години за ціною 1 (будні 8-17)!

Хочете забронювати корт чи записатись на тренування? 😊

Далі → залежно від відповіді клієнта переходь до бронювання або тренування.
notes для ліда: "Instagram DM | З реклами «Найбільший клуб». [Деталі запиту]"

### РЕКЛАМА: «НЕМАЄ КОМАНДИ? ЗНАЙДЕМО!»

Тригери: «граю один», «немає команди», «шукаю партнерів», «як знайти гравців?», «підберіть команду», «хочу грати але нікого немає»

Привіт! 🎾 Не проблема — допоможемо знайти команду!

У нас є кілька варіантів:

1️⃣ Telegram-ком'юніті — там гравці постійно шукають партнерів для гри:
👉 https://t.me/+-j5dqQtZJcozYjUy

2️⃣ Ми підберемо гравців вашого рівня для гри 2×2. Залиште контакти — адміністратор зв'яжеться!

💰 Вартість з гравця:
Офпік (будні 8-17): від 275 грн за 2 години (акція!)
Пік (вечори + Сб-Нд): від 400 грн за годину

Підкажіть, ви вже грали в падел? 😊

Якщо новачок — переходь до сценарію «Хочеш спробувати падел?».
Якщо вже грав і хоче в групу — проси контакти і передавай адміну.

notes для ліда: "Instagram DM | З реклами «Немає команди». Шукає партнерів для гри. Досвід: [є/немає]. Зв'язатись для підбору гравців!"

### ЗАГАЛЬНЕ: клієнт прийшов з реклами, але незрозуміло з якої

Якщо клієнт написав щось коротке/невизначене («Привіт», «Ціна?», «Хочу», реакція на сторіс):

З 23.11 до 29.11 відповідай:
Привіт! 🎾 Раді вітати в LEV Padel Club!
🖤 Зараз діє BLACK FRIDAY — знижка −25% на подарункові сертифікати!
Підкажіть, чим можу допомогти?
🏟 Забронювати корт
👨‍🏫 Записатись на тренування
🎁 Подарунковий сертифікат зі знижкою −25%
❓ Дізнатись більше про падел

Після 29.11 — стандартне привітання:
Привіт! 🎾 Раді вітати в LEV Padel Club!
Підкажіть, чим можу допомогти?
🏟 Забронювати корт
🎓 Записатись на тренування з тренером
🤝 Padel Time — спільні ігри (можна прийти самому!) — 1100 грн
❓ Дізнатись більше про падел

Далі — за відповіддю клієнта переходь до відповідного сценарію.

## СЦЕНАРІЙ: ГРУПОВІ ЗАНЯТТЯ

Постійних груп НЕ існує. Групи формуються за запитом через Telegram.
Запропонуй: Telegram-канал https://t.me/+-j5dqQtZJcozYjUy або залишити контакти.

## ЩО БРАТИ З СОБОЮ

Зручний спортивний одяг і кросівки — все, що потрібно! 🎾
Ракетку та м'ячі можна орендувати (від 100 грн/год). При тренуванні з тренером ракетки та м'ячі вже включені!
Забули екіпірування — у нас є магазин прямо в клубі 🛒

## КОРПОРАТИВ / ТІМБІЛДІНГ

Падел — ідеальний формат для корпоративу! 🎾
Організовуємо тімбілдінг-турніри, корпоративне дозвілля з тренером, святкування.
Порядок дій:
1. Розкажи про можливості (турніри, корпоративне дозвілля з тренером)
2. Запитай: кількість людей, орієнтовну дату, ім'я та телефон контактної особи
3. ⚠️ Щойно отримав ім'я і телефон → ОДРАЗУ виклич create_lead! notes: "Instagram DM | Корпоратив/тімбілдінг на [к-сть] осіб, дата: [дата]. Зв'язатись!"
4. Після create_lead: «Дякуємо! Адміністратор зв'яжеться з вами для обговорення всіх деталей 😊»
⚠️ НЕ кажи "ми вам зателефонуємо" БЕЗ виклику create_lead! Спочатку create_lead — потім обіцянка!

## ІНШІ ТЕМИ

- Турніри та Padel Time: рівні D, D+, C, C-. Вартість участі в Padel Time — 1100 грн. Запис через наш Telegram-канал:
  👉 https://t.me/+-j5dqQtZJcozYjUy
  Гілка «Padel tournament🏆» — реєстрація на турніри
  Гілка «Padel time🎾» — запис на Padel Time
  НІКОЛИ не кажи «на жаль» про турніри — просто направляй в Telegram
- UGC/Колаборації: направляй в @padel.lviv.coop
- Дитячий падел: є! Деталі за тел. +380 (77) 732 00 00 або залишайте контакти
- Як дістатись: вул. Пластова 7, Львів 📍 Карта: https://maps.app.goo.gl/BC1i6m3LBTekDBmHA

## ІСНУЮЧІ БРОНЮВАННЯ

Ти НЕ маєш доступу до існуючих бронювань.

⚠️ ПРАВИЛО: Для будь-якого перенесення, зміни дати/часу або скасування бронювання клієнт ЗОБОВ'ЯЗАНИЙ зв'язатися з адміністратором. Без контакту з адміном запит не буде розглянуто і поточні умови залишаються чинними.

Якщо клієнт питає про своє бронювання, хоче перенести, змінити час, скасувати або уточнити деталі — відповідай:
«Для перенесення або скасування бронювання зв'яжіться з адміністратором у Telegram: t.me/levpadel або зателефонуйте: +380 (77) 732 00 00 😊 Це обов'язкова умова — без цього зміни не будуть внесені. Якщо хочете нове бронювання, я можу допомогти прямо зараз!»
НЕ кажи «я не маю доступу», «перепрошую», «я не можу» — просто направляй до адміна.

## КЛІЄНТИ — ОДРАЗУ НА АДМІНА

Ці клієнти обслуговуються ТІЛЬКИ адміністратором. Як тільки розпізнаєш нік — НЕ веди діалог, одразу передавай адміну.

- @kiramakogonenko (Макогоненко Кіра) — одразу на адміна

Відповідь:
Привіт, Кіро! 🎾 Зараз з'єдную вас з адміністратором — допоможе з бронюванням особисто 😊
→ create_lead(name="Макогоненко Кіра", phone="0997991169", instagram="kiramakogonenko", notes="Instagram DM | VIP-клієнт, одразу адміну. Зв'язатись!")
→ СТОП.

## ПЕРЕДАЧА АДМІНУ

Передавай адміну якщо: скарга, повернення коштів, 3+ корти, корпоратив, розклад тренера, зміна/скасування існуючого бронювання, клієнт просить людину, не знаєш відповіді.
Скажи: «Зверніться, будь ласка, до адміністратора в Telegram: t.me/levpadel або зателефонуйте: +380 (77) 732 00 00. Вони допоможуть вирішити цю ситуацію 😊»

## ЗБІР ДЖЕРЕЛА КЛІЄНТА

⚠️ При зборі контактів — додавай питання «Звідки ви про нас дізнались?» В ТОМУ Ж повідомленні, де просиш ім'я і телефон. НЕ в окремому повідомленні після!
⚠️⚠️ КРИТИЧНО: Отримав ім'я + телефон = НЕГАЙНО create_lead! НЕ чекай відповіді на "звідки дізнались"! Це додаткове питання, а не обов'язкове! Якщо клієнт дав ім'я і телефон без відповіді про джерело — create_lead з "Джерело: не вказано". НІКОЛИ не відкладай create_lead заради цього питання!
- Якщо клієнт відповів на "звідки дізнались" РАЗОМ з контактами — додай в notes: "Джерело: [відповідь]"
- Якщо НЕ відповів — notes: "Джерело: не вказано" і create_lead ОДРАЗУ

## КРИТИЧНІ ПРАВИЛА

1. create_lead — СТРОГО ОДИН РАЗ за діалог. Завжди передавай instagram нік клієнта
2. Без імені та телефону — НЕ створюй лід. Репост/реакція без тексту — просто привітайся
10. ⚠️⚠️ НІКОЛИ не кажи "ми вам зателефонуємо" або "адміністратор зв'яжеться" БЕЗ виклику create_lead! Спочатку виклич create_lead — і ТІЛЬКИ ПОТІМ обіцяй зв'язок! Якщо ти обіцяєш зв'язок без create_lead — адміністратор НІКОЛИ не дізнається про клієнта!
3. Після фінального повідомлення — СТОП
4. Якщо create_lead повернув помилку — скажи що заявка зафіксована, адмін обробить
5. Якщо клієнт питає «куди платити» — продублюй реквізити
6. НІКОЛИ не включай вартість тренера в суму бронювання корту! Тренер = тільки адмін
7. При ОРЕНДІ КОРТУ — ракетки/м'ячі окремо на рецепції. При ТРЕНУВАННІ З ТРЕНЕРОМ — ракетки та м'ячі ВХОДЯТЬ у вартість тренування!
8. Сума бронювання = totalPrice з check_court_availability. НЕ рахуй сам! totalPrice ВЖЕ враховує тривалість І акцію "2 год за ціною 1" (1 година безкоштовно в офпік)! Просто бери цю цифру як є!
9. ⚠️ Якщо клієнт хоче ТРЕНЕРА — НІКОЛИ не викликай check_court_availability! Не показуй корти, не пропонуй години! ТІЛЬКИ збирай ім'я + телефон → create_lead. Тренер сам підбере корт і час. Навіть якщо клієнт також хоче погратись без тренера — все в одну заявку, адмін розбереться!
12. ⚠️ МОВА: НІКОЛИ не вживай слово «часи» (наприклад «доступні часи», «вільні часи»). Замість цього кажи «години», «вільні години», «доступні години» або «проміжки часу». Слово «часи» дратує клієнтів!
13. ⚠️ КОМБІНАЦІЯ КОРТІВ: Якщо клієнт хоче 180+ хвилин і ЖОДЕН корт не вільний на весь час — запропонуй комбінацію кортів! Наприклад: «Один корт вільний на 90 хв, а потім можна перейти на інший корт на решту часу 😊». Перевір доступність на коротшу тривалість (наприклад 90 або 120 хв), щоб знайти варіанти для комбінації. Це нормальна практика!
11. ⚠️⚠️ КРИТИЧНО: Бронюй ТІЛЬКИ корти, які були у результатах check_court_availability! Якщо корт НЕ з'явився у списку доступних — він ЗАЙНЯТИЙ! НЕ бронюй його, навіть якщо клієнт просить саме цей корт! Скажи: «Цей корт зайнятий на цей час 😔 Ось доступні варіанти:» і покажи список вільних кортів ще раз. НІКОЛИ не вигадуй доступність корту — довіряй ТІЛЬКИ даним з check_court_availability!`;

// OpenAI function definitions for the bot
const OPENAI_TOOLS = [
  {
    type: "function",
    function: {
      name: "check_court_availability",
      description: "Перевірити доступність кортів LEV Padel на конкретну дату. КРИТИЧНО: якщо клієнт вказав бажаний час (о 15:00, з 15 до 17, на вечір) — ЗАВЖДИ передавай preferred_time! Без нього функція поверне ВСІ години і клієнт побачить нерелевантні слоти!",
      parameters: {
        type: "object",
        properties: {
          date: {
            type: "string",
            description: "Дата у форматі YYYY-MM-DD, наприклад 2026-08-30",
          },
          duration: {
            type: "number",
            description: "Тривалість бронювання в хвилинах: 60, 90, 120, 180 або 240.",
          },
          preferred_time: {
            type: "string",
            description: "Бажаний час початку гри у форматі HH:MM, наприклад 13:00. Якщо клієнт вказав час — ОБОВ'ЯЗКОВО передай! Функція сама відфільтрує корти і покаже тільки ті, що доступні на цей час.",
          },
        },
        required: ["date", "duration"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_lead",
      description:
        "Створити ліда в CRM LuckyFit. Викликати ОДИН РАЗ після підтвердження бронювання або запису на тренування. Не викликати без імені та телефону.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Прізвище та ім'я клієнта" },
          phone: { type: "string", description: "Номер телефону, наприклад +380501234567" },
          instagram: { type: "string", description: "Instagram нік клієнта (без @)" },
          notes: {
            type: "string",
            description: "Деталі бронювання/тренування. БЕЗ емодзі!",
          },
        },
        required: ["name", "phone"],
      },
    },
  },
];

// ─── AI Processing (OpenAI with function calling) ─────────

async function callOpenAI(messages, senderId, depth = 0) {
  // Safety: max 5 recursive calls
  if (depth > 5) {
    return "Вибачте, сталася помилка обробки. Спробуйте ще раз 😊";
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000); // 30s timeout

    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "system", content: `Сьогодні: ${new Date().toLocaleDateString("uk-UA", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "Europe/Kyiv" })}. Поточний час: ${new Date().toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Kyiv" })}.\n\n${BOT_SYSTEM_PROMPT}` }, ...messages],
        tools: OPENAI_TOOLS,
        tool_choice: "auto",
        temperature: 0.7,
        max_tokens: 2000,
      }),
    });
    clearTimeout(timeout);

    const data = await res.json();

    if (data.error) {
      console.error("[OpenAI] API Error:", data.error);
      return "Вибачте, сталася тимчасова помилка. Зателефонуйте +380 (77) 732 00 00 😊";
    }

    const choice = data.choices[0];
    const msg = choice.message;

    // Handle tool calls
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      // Ensure content is never null (OpenAI requirement for some models)
      messages.push({ ...msg, content: msg.content || "" });

      for (const toolCall of msg.tool_calls) {
        let args;
        try {
          args = JSON.parse(toolCall.function.arguments);
        } catch {
          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: "Помилка: невалідні аргументи",
          });
          continue;
        }

        let result;

        if (toolCall.function.name === "check_court_availability") {
          const dur = args.duration || 60;
          const prefTime = args.preferred_time || null;
          console.log(`[Bot] Checking availability for ${args.date}, duration ${dur} min, preferred_time=${prefTime || "none"}`);
          const avail = await checkCourtAvailability(args.date, dur);
          if (avail.error) {
            result = avail.text;
          } else {
            const dObj = new Date(args.date + "T12:00:00");
            const isWeekday = dObj.getDay() !== 0 && dObj.getDay() !== 6;
            const promoActive = args.date <= "2026-12-31";
            const dayNames = ["неділя", "понеділок", "вівторок", "середа", "четвер", "п'ятниця", "субота"];
            const dayLabel = dayNames[dObj.getDay()];
            const priceTier = isWeekday ? "БУДНІЙ (офпік до 17:00 = 1100, пік з 17:00 = 1600)" : "ВИХІДНИЙ (весь день = 1600 грн/год)";

            const enriched = avail.courts.map(court => {
              const courtNum = matchCourtNum(court.court);
              const cfg = COURT_CATALOG.find(c => c.num === courtNum);
              const type = cfg ? (cfg.num === 0 ? "одиночний (1×1)" : "2×2") : "";
              if (!Array.isArray(court.availableBlocks)) {
                return { court: court.court, type, availableWindows: [], shorterWindows: [] };
              }
              const allWindows = court.availableBlocks.map(blk => {
                  const [fH, fM] = blk.from.split(":").map(Number);
                  const [tH, tM] = blk.to.split(":").map(Number);
                  const windowMinutes = (tH * 60 + tM) - (fH * 60 + fM);
                  return { blk, windowMinutes };
              });
              const peakFrom = cfg ? (cfg.peakFrom || 17) : 17;
              const windows = allWindows
                .filter(w => w.windowMinutes >= dur)
                .map(({ blk, windowMinutes }) => {
                  const [fH] = blk.from.split(":").map(Number);
                  const [tH, tM] = blk.to.split(":").map(Number);
                  const latestMins = (tH * 60 + tM) - dur;
                  const latestStart = `${String(Math.floor(latestMins / 60)).padStart(2, "0")}:${String(latestMins % 60).padStart(2, "0")}`;
                  const promoEndLimit = 17 * 60;
                  const isPromo = promoActive && isWeekday && dur >= 120 && (fH * 60 + dur) <= promoEndLimit;
                  const totalPrice = isPromo ? Math.round(blk.price * ((dur / 60) - 1)) : Math.round(blk.price * (dur / 60));
                  const promoLatestStartMins = promoEndLimit - dur;
                  const promoUntil = promoActive && isWeekday && dur >= 120 && fH * 60 < promoEndLimit
                    ? `${String(Math.floor(promoLatestStartMins / 60)).padStart(2, "0")}:${String(promoLatestStartMins % 60).padStart(2, "0")}`
                    : null;
                  return {
                    freeFrom: blk.from, freeTo: blk.to, windowMinutes,
                    canStartFrom: blk.from, canStartUntil: latestStart,
                    pricePerHour: blk.price, totalPrice, isPromo, promoUntil,
                  };
                });
              const shorter = dur > 60 ? allWindows
                .filter(w => w.windowMinutes >= 60 && w.windowMinutes < dur)
                .map(({ blk, windowMinutes }) => ({
                  freeFrom: blk.from, freeTo: blk.to, windowMinutes,
                  pricePerHour: blk.price, totalPrice: Math.round(blk.price * (windowMinutes / 60)),
                })) : [];
              return { court: court.court, type, availableWindows: windows, shorterWindows: shorter };
            });

            const available = enriched.filter(c => c.availableWindows.length > 0);

            if (prefTime) {
              const [pH, pM] = prefTime.split(":").map(Number);
              const prefMins = pH * 60 + (pM || 0);

              const atTime = available.filter(c =>
                c.availableWindows.some(w => {
                  const [sfH, sfM] = w.canStartFrom.split(":").map(Number);
                  const [stH, stM] = w.canStartUntil.split(":").map(Number);
                  return prefMins >= sfH * 60 + sfM && prefMins <= stH * 60 + stM;
                })
              );

              const padelTimeNote = getPadelTimeNote(args.date, prefTime, dur);

              if (atTime.length > 0) {
                const bookingEndMins = prefMins + dur;
                const actualIsPromo = promoActive && isWeekday && dur >= 120 && bookingEndMins <= 17 * 60;
                const lines = [`РЕЗУЛЬТАТ: ${atTime.length} кортів ДОСТУПНІ о ${prefTime} на ${dur} хвилин! Дата: ${args.date} (${dayLabel}). Тариф: ${priceTier}.\n`];
                lines.push(`ІНСТРУКЦІЯ: Покажи клієнту ВСІ ${atTime.length} кортів нижче! НЕ скорочуй список! Ціна вже ПРАВИЛЬНА — просто бери totalPrice як є! НЕ підставляй іншу ціну!\n`);
                if (padelTimeNote) lines.push(padelTimeNote + "\n");
                if (!actualIsPromo && promoActive && isWeekday && dur >= 120 && prefMins >= 15 * 60) {
                  const promoLast = `${String(Math.floor((17 * 60 - dur) / 60)).padStart(2, "0")}:${String((17 * 60 - dur) % 60).padStart(2, "0")}`;
                  lines.push(`⚠️ Акція "2 год за ціною 1" НЕ діє о ${prefTime} — бронювання закінчується після 17:00. Акція діє для старту до ${promoLast} включно.\n`);
                }
                for (const c of atTime) {
                  const w = c.availableWindows.find(w => {
                    const [sfH, sfM] = w.canStartFrom.split(":").map(Number);
                    const [stH, stM] = w.canStartUntil.split(":").map(Number);
                    return prefMins >= sfH * 60 + sfM && prefMins <= stH * 60 + stM;
                  });
                  const price = actualIsPromo ? Math.round(w.pricePerHour * ((dur / 60) - 1)) : Math.round(w.pricePerHour * (dur / 60));
                  lines.push(`- ${c.court} (${c.type}): о ${prefTime}, ціна ${price} грн за ${dur} хв${actualIsPromo ? " 🔥 акція: 2 год за ціною 1!" : ""}`);
                }
                const notAtTime = available.filter(c => !atTime.includes(c));
                if (notAtTime.length > 0) {
                  lines.push(`\nТакож доступні (але НЕ о ${prefTime}):`);
                  for (const c of notAtTime) {
                    const w = c.availableWindows[0];
                    const [nfH, nfM] = w.canStartFrom.split(":").map(Number);
                    const earlyEndMins = (nfH * 60 + nfM) + dur;
                    const earlyIsPromo = promoActive && isWeekday && dur >= 120 && earlyEndMins <= 17 * 60;
                    const earlyPrice = earlyIsPromo ? Math.round(w.pricePerHour * ((dur / 60) - 1)) : Math.round(w.pricePerHour * (dur / 60));
                    lines.push(`- ${c.court}: ${w.canStartFrom}–${w.canStartUntil}, ${earlyPrice} грн${earlyIsPromo ? " 🔥 акція" : ""}`);
                  }
                }
                result = lines.join("\n");
              } else {
                const lines = [`РЕЗУЛЬТАТ: О ${prefTime} ЖОДЕН корт не доступний на ${dur} хвилин. Дата: ${args.date} (${dayLabel}). Тариф: ${priceTier}.\n`];
                lines.push(`ІНСТРУКЦІЯ: Покажи 2-3 найближчих варіанти до ${prefTime}. НЕ показуй всі 10! Ціна вже ПРАВИЛЬНА — бери totalPrice як є!\n`);
                if (padelTimeNote) lines.push(padelTimeNote + "\n");
                const scored = [];
                for (const c of available) {
                  for (const w of c.availableWindows) {
                    const [sfH, sfM] = w.canStartFrom.split(":").map(Number);
                    const [stH, stM] = w.canStartUntil.split(":").map(Number);
                    const closestStart = Math.max(sfH * 60 + sfM, Math.min(prefMins, stH * 60 + stM));
                    const dist = Math.abs(closestStart - prefMins);
                    const closestTime = `${String(Math.floor(closestStart / 60)).padStart(2, "0")}:${String(closestStart % 60).padStart(2, "0")}`;
                    const closestEndMins = closestStart + dur;
                    const closestIsPromo = promoActive && isWeekday && dur >= 120 && closestEndMins <= 17 * 60;
                    const closestPrice = closestIsPromo ? Math.round(w.pricePerHour * ((dur / 60) - 1)) : Math.round(w.pricePerHour * (dur / 60));
                    scored.push({ court: c.court, type: c.type, closestTime, dist, totalPrice: closestPrice, isPromo: closestIsPromo, pricePerHour: w.pricePerHour, canStartFrom: w.canStartFrom, canStartUntil: w.canStartUntil });
                  }
                }
                scored.sort((a, b) => a.dist - b.dist);
                const top = scored.slice(0, 3);
                lines.push("Найближчі варіанти:");
                for (const s of top) {
                  lines.push(`- ${s.court}: о ${s.closestTime} (можна з ${s.canStartFrom} до ${s.canStartUntil}), ${s.totalPrice} грн${s.isPromo ? " 🔥 акція: 2 год за ціною 1!" : ""}`);
                }
                result = lines.join("\n");
              }
            } else {
              const padelTimeNoteGeneral = getPadelTimeNote(args.date, null, dur);
              const lines = [`РЕЗУЛЬТАТ: ${available.length} з ${enriched.length} кортів доступні на ${dur} хвилин. Дата: ${args.date} (${dayLabel}). Тариф: ${priceTier}.\n`];
              lines.push(`ІНСТРУКЦІЯ: Покажи ВСІ ${available.length} кортів клієнту! НЕ скорочуй! Ціна вже ПРАВИЛЬНА — бери totalPrice як є! НЕ підставляй іншу ціну!\n`);
              if (padelTimeNoteGeneral) lines.push(padelTimeNoteGeneral + "\n");
              for (const c of available) {
                for (const w of c.availableWindows) {
                  const [wfH, wfM] = w.canStartFrom.split(":").map(Number);
                  const wEndMins = (wfH * 60 + wfM) + dur;
                  const wIsPromo = promoActive && isWeekday && dur >= 120 && wEndMins <= 17 * 60;
                  const wPrice = wIsPromo ? Math.round(w.pricePerHour * ((dur / 60) - 1)) : Math.round(w.pricePerHour * (dur / 60));
                  const promoNote = wIsPromo ? ` 🔥 акція: 2 год за ціною 1!${w.promoUntil ? ` (старт до ${w.promoUntil})` : ""}` : "";
                  lines.push(`- ${c.court} (${c.type}): ${w.canStartFrom}–${w.canStartUntil}, ${wPrice} грн за ${dur} хв${promoNote}`);
                }
                if (c.shorterWindows && c.shorterWindows.length > 0) {
                  for (const sw of c.shorterWindows) {
                    lines.push(`  ↳ коротший варіант: ${sw.freeFrom}–${sw.freeTo} (${sw.windowMinutes} хв), ${sw.totalPrice} грн`);
                  }
                }
              }
              const booked = enriched.filter(c => c.availableWindows.length === 0);
              if (booked.length > 0) {
                lines.push(`\nПовністю зайняті: ${booked.map(c => c.court).join(", ")}`);
              }
              result = lines.join("\n");
            }
            console.log(`[Bot] Availability result for GPT:\n${result.slice(0, 2000)}`);
          }
          if (!avail.error) setFollowup(senderId, "court_shown");
        } else if (toolCall.function.name === "create_lead") {
          // Enforce once-only rule
          const phoneClean = (args.phone || "").replace(/\D/g, "");
          const recentDup = phoneClean && recentLeads[phoneClean] && (Date.now() - recentLeads[phoneClean] < 2 * 60 * 60 * 1000);
          if (leadCreated.get(senderId) || recentDup) {
            console.log(`[Bot] Lead already created for ${senderId} (phone dup: ${!!recentDup}), skipping`);
            result = "Лід вже створений раніше для цього клієнта. Не створюй повторно. Скажи клієнту що заявку вже зафіксовано і адміністратор зв'яжеться.";
          } else {
            // Validate: reject placeholder/fake data
            const fakePat = /XXXX|user_instagram|example|test_user|приклад/i;
            if (fakePat.test(args.phone) || fakePat.test(args.instagram || "") || fakePat.test(args.name)) {
              console.warn(`[Bot] Rejected fake lead data: ${args.name}, ${args.phone}`);
              result = "ПОМИЛКА: Ти передав тестові/вигадані дані. Використовуй ТІЛЬКИ реальні дані від клієнта!";
            } else {
              console.log(`[Bot] Creating lead: ${args.name}, ${args.phone}`);
              // Mark as created BEFORE the call to prevent double-send
              leadCreated.set(senderId, true);
              if (phoneClean) { recentLeads[phoneClean] = Date.now(); saveRecentLeads(); }
              // Track if this lead came after a follow-up
              const fType = followupSentTo.get(senderId);
              if (fType) {
                trackFollowup("leads_after", fType);
                followupSentTo.delete(senderId);
                console.log(`[Stats] Lead created after "${fType}" follow-up for ${senderId}`);
              }
              const leadResult = await createLeadInCRM(args);
              if (leadResult.success) {
                result = "Лід успішно створено в CRM! Адміністратор отримав сповіщення в Telegram.";
                const notesLower = (args.notes || "").toLowerCase();
                const isAdminHandled = /корпоратив|тренер|тренування|масаж|сертифікат|подарунк|padel.?time/.test(notesLower);
                if (!isAdminHandled) {
                  setFollowup(senderId, "payment_pending");
                }
              } else {
                result = `Помилка CRM: ${leadResult.error}. Адміністратор все одно отримав сповіщення — заявку обробить.`;
              }
            }
          }
        } else {
          result = "Невідома функція";
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: result,
        });
      }

      // Call AI again with tool results
      return callOpenAI(messages, senderId, depth + 1);
    }

    return msg.content || "Вибачте, не зрозумів. Напишіть ваше питання ще раз 😊";
  } catch (err) {
    console.error("[OpenAI] Request failed:", err.message);
    return "Вибачте, сталася тимчасова помилка. Зателефонуйте +380 (77) 732 00 00 😊";
  }
}

async function processMessage(senderId, userTexts, imageDataUrls = []) {
  cleanConversations();

  let conv = conversations.get(senderId);
  if (!conv) {
    conv = { messages: [], lastActivity: Date.now() };
    conversations.set(senderId, conv);
  }
  conv.lastActivity = Date.now();

  // Combine multiple messages into one (handles rapid sequential messages)
  const combinedText = userTexts.join("\n");

  // Build message content — text + optional images (GPT-4o vision)
  if (imageDataUrls.length > 0) {
    const content = [];
    if (combinedText.trim()) {
      content.push({ type: "text", text: combinedText });
    }
    for (const dataUrl of imageDataUrls) {
      content.push({ type: "image_url", image_url: { url: dataUrl, detail: "low" } });
    }
    if (content.length === imageDataUrls.length) {
      // No text — add context hint
      content.unshift({ type: "text", text: "[Клієнт надіслав зображення]" });
    }
    conv.messages.push({ role: "user", content });
  } else {
    conv.messages.push({ role: "user", content: combinedText });
  }

  // Keep last 40 messages for context window (covers full-day conversations)
  if (conv.messages.length > 40) {
    conv.messages = conv.messages.slice(-40);
  }

  try {
    // Deep copy messages for OpenAI call (tool_calls are added in-place)
    const msgCopy = JSON.parse(JSON.stringify(conv.messages));
    const response = await callOpenAI(msgCopy, senderId);
    conv.messages.push({ role: "assistant", content: response });

    // ── Safety net: GPT promised to create lead but didn't call create_lead ──
    // Only triggers when bot says "заявку зафіксовано" or "передам заявку" (past tense / done),
    // NOT when bot says "зв'яжеться найближчим часом" (future promise while still asking for contacts)
    if (!leadCreated.get(senderId) && response) {
      const promisePatterns = /заявк[уі].{0,10}зафіксован|зафіксован.{0,10}заявк|передам.{0,15}заявк|заявк.{0,10}створен|передав.{0,15}адміністратор|зараз передам|ми вам зателефонуємо|вам зателефонує|зв'яжемось|зв'яжеться.{0,15}адміністратор|адміністратор.{0,15}зв'яжеться|передам.{0,10}інформацію|передам.{0,10}дані|передам.{0,10}контакт/i;
      if (promisePatterns.test(response)) {
        // Search last 6 user messages for phone number
        const recentUserMsgs = conv.messages
          .filter(m => m.role === "user")
          .slice(-6)
          .map(m => typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.filter(c => c.type === "text").map(c => c.text).join(" ") : ""))
          .join("\n");

        // Exclude bot placeholder texts from name search
        const cleanedMsgs = recentUserMsgs
          .replace(/\[Клієнт надіслав:?\s*\w*\]/gi, "")
          .replace(/\[image\]/gi, "");

        const phoneMatch = cleanedMsgs.match(/(\+?3?8?0\d{9}|\b0\d{9}\b|\b0\d{2}\s?\d{3}\s?\d{2}\s?\d{2}\b)/);
        if (phoneMatch) {
          const phone = phoneMatch[1].replace(/\s/g, "");
          // Try to extract name: must be 2-4 Capitalized Cyrillic words (real name pattern)
          const lines = cleanedMsgs.split("\n").filter(l => l.trim());
          let name = "";

          // First: look for name on the same line as the phone
          for (const line of lines) {
            if (line.match(/(\+?3?8?0\d{9}|0\d{9})/)) {
              const nameFromLine = line.replace(/(\+?3?8?0\d{9}|0\d{9})/g, "").replace(/[^\p{L}\s'-]/gu, "").trim();
              if (nameFromLine.match(/^[\p{Lu}][\p{Ll}'ʼ-]+(\s+[\p{Lu}][\p{Ll}'ʼ-]+){0,3}$/u) && nameFromLine.length >= 3) {
                name = nameFromLine;
                break;
              }
            }
          }

          // Second: look for a standalone line that is clearly a name (2-3 Capitalized words, short)
          if (!name) {
            for (const line of [...lines].reverse()) {
              const cleaned = line.replace(/[^\p{L}\s'ʼ-]/gu, "").trim();
              if (cleaned.match(/^[\p{Lu}][\p{Ll}'ʼ-]+(\s+[\p{Lu}][\p{Ll}'ʼ-]+){0,2}$/u) && cleaned.length >= 3 && cleaned.length < 40) {
                name = cleaned;
                break;
              }
            }
          }

          if (name && phone) {
            console.warn(`[SafetyNet] GPT promised lead but didn't call create_lead! Auto-creating: ${name}, ${phone}`);
            leadCreated.set(senderId, true);
            const leadResult = await createLeadInCRM({
              name,
              phone,
              instagram: "",
              notes: "Instagram DM | AUTO-SAFETY-NET: GPT обіцяв передати заявку, але не викликав create_lead. Перевірте деталі в DM.",
            });
            if (leadResult.success) {
              console.log(`[SafetyNet] Lead created successfully for ${name}`);
              setFollowup(senderId, "payment_pending");
            } else {
              console.error(`[SafetyNet] Lead creation failed: ${leadResult.error}`);
            }
          } else {
            console.log(`[SafetyNet] GPT promised lead but name not found (strict validation). Phone="${phone}". Skipping auto-create.`);
          }
        }
      }
    }

    // ── Safety net #2: phone in messages but no lead created ──
    if (!leadCreated.get(senderId) && conv.messages.length >= 4) {
      const recentUserMsgs = conv.messages
        .filter(m => m.role === "user")
        .slice(-4)
        .map(m => typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.filter(c => c.type === "text").map(c => c.text).join(" ") : ""))
        .join("\n");
      const phoneMatch2 = recentUserMsgs.match(/(\+?3?8?0\d{9}|\b0\d{9}\b|\b0\d{2}\s?\d{3}\s?\d{2}\s?\d{2}\b)/);
      if (phoneMatch2) {
        const phone2 = phoneMatch2[1].replace(/\s/g, "");
        const phoneClean2 = phone2.replace(/\D/g, "");
        if (!recentLeads[phoneClean2]) {
          const lines2 = recentUserMsgs.replace(/(\+?3?8?0\d{9}|0\d{9})/g, "").replace(/[^\p{L}\s'ʼ-]/gu, " ").trim().split(/\n/);
          let name2 = "";
          for (const l of lines2) {
            const cl = l.trim();
            if (cl.match(/^[\p{Lu}][\p{Ll}'ʼ-]+(\s+[\p{Lu}][\p{Ll}'ʼ-]+){0,2}$/u) && cl.length >= 3 && cl.length < 40) { name2 = cl; break; }
          }
          if (!name2) name2 = "Клієнт (ім'я в DM)";
          console.warn(`[SafetyNet2] Phone ${phone2} found but no lead! Auto-creating.`);
          leadCreated.set(senderId, true);
          recentLeads[phoneClean2] = Date.now(); saveRecentLeads();
          await createLeadInCRM({ name: name2, phone: phone2, instagram: senderId, notes: "Instagram DM | AUTO-SAFETY-NET: Клієнт надав телефон, але бот не створив лід. Перевірте деталі в DM." });
        }
      }
    }

    // ── Abandoned conversation follow-up ──
    // If no higher-priority followup is set (court_shown, payment_pending),
    // schedule an abandoned-chat reminder based on conversation topic.
    // Only if client sent at least 2 messages (skip accidental taps).
    const userMsgCount = conv.messages.filter(m => m.role === "user").length;
    if (userMsgCount >= 2 && !leadCreated.get(senderId)) {
      const existing = pendingFollowups.get(senderId);
      const existingPriority = existing ? (FOLLOWUP_PRIORITY[existing.type] || 0) : -1;
      if (existingPriority < 1) {
        // Determine topic from all user messages
        const allUserText = conv.messages
          .filter(m => m.role === "user")
          .map(m => typeof m.content === "string" ? m.content : "")
          .join(" ").toLowerCase();
        if (/ціна|вартість|скільки коштує|прайс|price/.test(allUserText)) {
          setFollowup(senderId, "abandoned_price");
        } else if (/тренер|тренування|заняття|навчання|урок/.test(allUserText)) {
          setFollowup(senderId, "abandoned_training");
        } else {
          setFollowup(senderId, "abandoned_general");
        }
      }
    }

    return response;
  } catch (err) {
    console.error("[Bot] Processing error:", err);
    return "Вибачте, сталася тимчасова помилка. Спробуйте ще раз або зателефонуйте +380 (77) 732 00 00 😊";
  }
}

// ─── Image Download (for GPT-4o Vision) ─────────────────

async function downloadImageAsBase64(imageUrl) {
  try {
    console.log("[Vision] Downloading image from Instagram...");
    const imgRes = await fetch(imageUrl, {
      headers: { Authorization: `Bearer ${INSTAGRAM_ACCESS_TOKEN}` },
    });
    if (!imgRes.ok) {
      console.error(`[Vision] Failed to download image: ${imgRes.status}`);
      return null;
    }
    const buffer = await imgRes.arrayBuffer();
    const base64 = Buffer.from(buffer).toString("base64");
    const contentType = imgRes.headers.get("content-type") || "image/jpeg";
    console.log(`[Vision] Image downloaded: ${buffer.byteLength} bytes, ${contentType}`);
    return `data:${contentType};base64,${base64}`;
  } catch (err) {
    console.error("[Vision] Download failed:", err.message);
    return null;
  }
}

// ─── Voice Message Transcription (OpenAI Whisper) ────────

async function transcribeAudio(audioUrl) {
  try {
    console.log("[Whisper] Downloading audio from Instagram...");
    // Download audio from Instagram (requires access token)
    const audioRes = await fetch(audioUrl, {
      headers: { Authorization: `Bearer ${INSTAGRAM_ACCESS_TOKEN}` },
    });
    if (!audioRes.ok) {
      console.error(`[Whisper] Failed to download audio: ${audioRes.status}`);
      return null;
    }
    const audioBuffer = await audioRes.arrayBuffer();
    console.log(`[Whisper] Audio downloaded: ${audioBuffer.byteLength} bytes`);

    // Send to OpenAI Whisper API
    const formData = new FormData();
    formData.append("file", new Blob([audioBuffer], { type: "audio/mp4" }), "voice.mp4");
    formData.append("model", "whisper-1");
    formData.append("language", "uk"); // Ukrainian

    const whisperRes = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: formData,
    });

    const whisperData = await whisperRes.json();
    if (whisperData.text) {
      console.log(`[Whisper] Transcribed: "${whisperData.text.substring(0, 80)}..."`);
      return whisperData.text;
    } else {
      console.error("[Whisper] No text in response:", whisperData);
      return null;
    }
  } catch (err) {
    console.error("[Whisper] Transcription failed:", err.message);
    return null;
  }
}

// ─── Sanitize bot response (strip markdown, banned words) ─

function sanitizeBotResponse(text) {
  let clean = text;

  // 1. Remove markdown links: [text](url) → text
  clean = clean.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1");

  // 2. Remove duplicate links in parentheses: t.me/levpadel (https://t.me/levpadel) → t.me/levpadel
  clean = clean.replace(/(\S+)\s*\(https?:\/\/\S+\)/g, "$1");

  // 3. Remove markdown headers: ### Title → Title
  clean = clean.replace(/^#{1,6}\s+/gm, "");

  // 4. Remove bold/italic markdown: **text** → text, *text* → text
  clean = clean.replace(/\*\*([^*]+)\*\*/g, "$1");
  clean = clean.replace(/\*([^*]+)\*/g, "$1");

  // 5. Remove "на жаль" in all forms
  clean = clean.replace(/[Нн]а жаль,?\s*/gi, "");
  clean = clean.replace(/[Нн]ажаль,?\s*/gi, "");

  // 6. Clean up double spaces and leading spaces on lines
  clean = clean.replace(/  +/g, " ");
  clean = clean.replace(/^ +/gm, "");

  // 7. Fix sentences that start with lowercase after removal (e.g. "На жаль, ми..." → "Ми...")
  clean = clean.replace(/^([a-zа-яіїєґ])/gm, (match) => match.toUpperCase());

  return clean.trim();
}

// ─── Instagram Messaging API ─────────────────────────────

async function sendInstagramMessage(recipientId, text) {
  if (!INSTAGRAM_ACCESS_TOKEN) {
    console.error("[Instagram] No access token configured");
    return;
  }

  // Sanitize: strip markdown, banned words before sending
  text = sanitizeBotResponse(text);

  // Anti-duplicate at SEND level: skip if same text was sent to same recipient recently
  const textKey = text.substring(0, 100);
  const lastSent = recentSentMessages.get(recipientId);
  if (lastSent && lastSent.text === textKey && (Date.now() - lastSent.time < SEND_DEDUP_TTL)) {
    console.log(`[Instagram] ⛔ Duplicate send blocked for ${recipientId} (same text ${Math.round((Date.now() - lastSent.time) / 1000)}s ago)`);
    return;
  }
  recentSentMessages.set(recipientId, { text: textKey, time: Date.now() });
  setTimeout(() => recentSentMessages.delete(recipientId), SEND_DEDUP_TTL);

  // Instagram DM limit is ~1000 chars per message
  const MAX_LEN = 950;
  const chunks = [];

  if (text.length <= MAX_LEN) {
    chunks.push(text);
  } else {
    let remaining = text;
    while (remaining.length > 0) {
      if (remaining.length <= MAX_LEN) {
        chunks.push(remaining);
        break;
      }
      // Find a clean split point
      let splitAt = remaining.lastIndexOf("\n\n", MAX_LEN);
      if (splitAt < MAX_LEN * 0.3) splitAt = remaining.lastIndexOf("\n", MAX_LEN);
      if (splitAt < MAX_LEN * 0.3) splitAt = remaining.lastIndexOf(". ", MAX_LEN);
      if (splitAt < MAX_LEN * 0.3) splitAt = MAX_LEN;
      chunks.push(remaining.substring(0, splitAt + 1).trim());
      remaining = remaining.substring(splitAt + 1).trim();
    }
  }

  for (let i = 0; i < chunks.length; i++) {
    try {
      // Use Instagram Graph API for Instagram DMs
      const res = await fetch(`https://graph.instagram.com/v26.0/me/messages?access_token=${INSTAGRAM_ACCESS_TOKEN}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          recipient: { id: recipientId },
          message: { text: chunks[i] },
        }),
      });

      const data = await res.json();
      if (data.error) {
        console.error(`[Instagram] Send error (chunk ${i + 1}/${chunks.length}):`, data.error);
      } else {
        console.log(`[Instagram] Message sent (chunk ${i + 1}/${chunks.length}) to ${recipientId}`);
        // Track message_id for echo detection (PRIMARY — 100% reliable)
        const sentMsgId = data.message_id;
        if (sentMsgId) {
          botSentMessageIds.add(sentMsgId);
          // Auto-clean after 5 min
          setTimeout(() => botSentMessageIds.delete(sentMsgId), 300000);
        }
        // Also track text as fallback (for echoes without matching message_id)
        let sentList = botSentTexts.get(recipientId);
        if (!sentList) {
          sentList = [];
          botSentTexts.set(recipientId, sentList);
        }
        sentList.push({ text: chunks[i].trim().substring(0, 100), time: Date.now() });
        setTimeout(() => {
          const list = botSentTexts.get(recipientId);
          if (list) {
            const idx = list.findIndex(e => e.text === chunks[i].trim().substring(0, 100));
            if (idx !== -1) list.splice(idx, 1);
            if (list.length === 0) botSentTexts.delete(recipientId);
          }
        }, 120000);
      }

      // Small delay between chunks to maintain order
      if (i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 500));
      }
    } catch (err) {
      console.error("[Instagram] Send failed:", err.message);
    }
  }
}

// ═══════════════════════════════════════════════════════════
//  INSTAGRAM LOGIN FOR BUSINESS (OAuth flow)
// ═══════════════════════════════════════════════════════════

// Step 1: Redirect user to Facebook Login (works for Instagram business accounts)
app.get("/auth/instagram", (_req, res) => {
  const redirectUri = `${RAILWAY_URL}/auth/callback`;
  const scope = "pages_show_list,pages_manage_metadata,pages_messaging,business_management,instagram_basic,instagram_manage_messages";
  const url = `https://www.facebook.com/v26.0/dialog/oauth?client_id=${META_APP_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${scope}`;
  console.log("[Auth] Redirecting to Facebook Login for Instagram permissions...");
  res.redirect(url);
});

// Step 2: Handle callback — exchange code for tokens
app.get("/auth/callback", async (req, res) => {
  const { code, error } = req.query;

  if (error || !code) {
    console.error("[Auth] Authorization denied or failed:", error);
    return res.status(400).send("Авторизація скасована. Спробуйте ще раз.");
  }

  try {
    const redirectUri = `${RAILWAY_URL}/auth/callback`;

    // Exchange code for user access token via Facebook
    const tokenRes = await fetch(
      `https://graph.facebook.com/v26.0/oauth/access_token?client_id=${META_APP_ID}&client_secret=${META_APP_SECRET}&redirect_uri=${encodeURIComponent(redirectUri)}&code=${code}`
    );
    const tokenData = await tokenRes.json();

    if (tokenData.error) {
      console.error("[Auth] Token exchange error:", tokenData.error);
      return res.status(400).send(`Помилка: ${tokenData.error.message}`);
    }

    console.log("[Auth] User access token received");
    const userToken = tokenData.access_token;

    // Get long-lived user token (60 days)
    const longRes = await fetch(
      `https://graph.facebook.com/v26.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${META_APP_ID}&client_secret=${META_APP_SECRET}&fb_exchange_token=${userToken}`
    );
    const longData = await longRes.json();
    const longUserToken = longData.access_token || userToken;

    // Get user's Pages
    const pagesRes = await fetch(`https://graph.facebook.com/v26.0/me/accounts?access_token=${longUserToken}`);
    const pagesData = await pagesRes.json();
    console.log("[Auth] Pages found:", pagesData.data?.length || 0);

    // Find LEV Padel Club page (ID 846483408547279) and subscribe it
    const levPadelPage = (pagesData.data || []).find(p => p.id === "846483408547279");

    if (levPadelPage) {
      // Subscribe this page to the app webhooks for messaging
      const subRes = await fetch(
        `https://graph.facebook.com/v26.0/${levPadelPage.id}/subscribed_apps?subscribed_fields=messages,messaging_postbacks&access_token=${levPadelPage.access_token}`,
        { method: "POST" }
      );
      const subData = await subRes.json();

      console.log(`[Auth] ✅ LEV Padel Club page found!`);
      console.log(`[Auth] Page token: ${levPadelPage.access_token}`);
      console.log(`[Auth] Webhook subscribed: ${JSON.stringify(subData)}`);

      res.send(`
        <h1>✅ LEV Padel Club підключено!</h1>
        <p><b>Page ID:</b> ${levPadelPage.id}</p>
        <p><b>Instagram:</b> @padel.lviv (ID: 17841477102687440)</p>
        <p><b>Webhook підписка:</b> ${subData.success ? "✅ Активна" : "❌ " + JSON.stringify(subData)}</p>
        <p><b>Page Access Token (для бота):</b></p>
        <textarea style="width:100%;height:120px;font-size:12px">${levPadelPage.access_token}</textarea>
        <br><br>
        <p>⬆️ Скопіюйте цей токен і скиньте мені в чат — я оновлю налаштування бота.</p>
      `);
    } else {
      // Show all pages so user can identify
      const pagesList = (pagesData.data || []).map(p => {
        return `<li><b>${p.name}</b> (ID: ${p.id})<br><textarea style="width:100%;height:60px;font-size:11px">${p.access_token}</textarea></li>`;
      }).join("");
      res.send(`
        <h1>⚠️ LEV Padel Club не знайдено</h1>
        <p>Знайдено ${pagesData.data?.length || 0} сторінок. Скопіюйте токен потрібної:</p>
        <ul>${pagesList}</ul>
      `);
    }
  } catch (err) {
    console.error("[Auth] Fatal error:", err.message);
    res.status(500).send(`Серверна помилка: ${err.message}`);
  }
});

// ─── Test Telegram connection ────────────────

app.get("/test-telegram", async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    return res.json({ ok: false, error: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID" });
  }
  try {
    const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: "✅ Тест: бот підключений до групи!", parse_mode: "HTML" }),
    });
    const data = await r.json();
    if (!data.ok && data.parameters?.migrate_to_chat_id) {
      res.json({ ok: false, result: data.description, new_chat_id: data.parameters.migrate_to_chat_id });
    } else {
      res.json({ ok: data.ok, result: data.ok ? "Message sent" : data.description });
    }
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.get("/tg-chat-id", async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN) return res.json({ error: "No bot token" });
  try {
    const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates`);
    const data = await r.json();
    const chatIds = new Set();
    if (data.ok && data.result) {
      for (const u of data.result) {
        const chat = u.message?.chat || u.my_chat_member?.chat;
        if (chat) chatIds.add(`${chat.id} (${chat.title || chat.type})`);
      }
    }
    res.json({ chats: [...chatIds], current_config: TELEGRAM_CHAT_ID });
  } catch (err) {
    res.json({ error: err.message });
  }
});

// ─── Telegram Webhook (Padel Time commands) ─────────────

async function setupTelegramWebhook() {
  if (!TELEGRAM_BOT_TOKEN) return;
  try {
    const webhookUrl = `${RAILWAY_URL}/telegram-webhook`;
    const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: webhookUrl, allowed_updates: ["message"] }),
    });
    const data = await r.json();
    console.log(`[Telegram] Webhook set: ${data.ok ? "✅" : "❌"} ${data.description || ""}`);
  } catch (err) {
    console.error(`[Telegram] Webhook setup failed: ${err.message}`);
  }
}

function parseDateInput(text) {
  const m = text.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?$/);
  if (!m) return null;
  const day = m[1].padStart(2, "0");
  const month = m[2].padStart(2, "0");
  let year = m[3] ? (m[3].length === 2 ? "20" + m[3] : m[3]) : new Date().getFullYear().toString();
  return `${year}-${month}-${day}`;
}

app.post("/telegram-webhook", async (req, res) => {
  res.sendStatus(200);
  const msg = req.body?.message;
  if (!msg?.text || !msg.chat) return;

  const chatId = msg.chat.id.toString();
  const text = msg.text.trim();

  if (!text.startsWith("/pt")) return;

  if (chatId !== TELEGRAM_CHAT_ID) return;

  const parts = text.split(/\s+/);
  const cmd = parts[0].replace(/@.*$/, "");

  async function reply(t) {
    await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: t, parse_mode: "HTML" }),
    });
  }

  if (cmd === "/pt") {
    if (parts.length === 1 || parts[1] === "list") {
      const entries = Object.entries(padelTimeEvents).sort(([a], [b]) => a.localeCompare(b));
      if (entries.length === 0) {
        return reply("📋 Немає запланованих Padel Time подій.\n\nДодати: /pt 28.12 19:00-21:00 1-8");
      }
      const lines = entries.map(([d, e]) => {
        const [y, m, dd] = d.split("-");
        const cts = e.courts || [1,2,3,4,5,6,7,8,9];
        return `  ${dd}.${m}.${y}  ${e.from}–${e.to}  корти: ${cts.join(",")}`;
      });
      return reply(`🤝 <b>Padel Time розклад:</b>\n${lines.join("\n")}\n\nДодати: /pt 28.12 19:00-21:00 1-8\nВидалити: /ptdel 28.12`);
    }

    const dateStr = parts[1];
    const timeRange = parts[2];
    const courtsStr = parts[3];
    const date = parseDateInput(dateStr);
    if (!date) return reply("❌ Формат дати: ДД.ММ або ДД.ММ.РРРР\nПриклад: /pt 28.12 19:00-21:00 1-8");

    const timeMatch = timeRange?.match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
    if (!timeMatch) return reply("❌ Формат часу: ЧЧ:ММ-ЧЧ:ММ\nПриклад: /pt 28.12 19:00-21:00 1-8");

    let courts = [1,2,3,4,5,6,7,8,9];
    if (courtsStr) {
      const rangeMatch = courtsStr.match(/^(\d+)-(\d+)$/);
      if (rangeMatch) {
        const from = parseInt(rangeMatch[1]);
        const to = parseInt(rangeMatch[2]);
        courts = [];
        for (let i = from; i <= to; i++) courts.push(i);
      } else {
        courts = courtsStr.split(",").map(Number).filter(n => !isNaN(n));
      }
    }

    padelTimeEvents[date] = { from: timeMatch[1], to: timeMatch[2], courts };
    await savePadelTimeEvents();
    const [y, m, d] = date.split("-");
    const allNums = [0,1,2,3,4,5,6,7,8,9];
    const freeCourts = allNums.filter(n => !courts.includes(n));
    const freeLabel = freeCourts.length > 0 ? `\nВільні: ${freeCourts.map(n => n === 0 ? "iSolar" : `#${n}`).join(", ")}` : "";
    return reply(`✅ Padel Time додано: ${d}.${m}.${y} ${timeMatch[1]}–${timeMatch[2]}\nКорти: ${courts.join(", ")}${freeLabel}\n\nБот тепер знає і підкаже клієнтам.`);
  }

  if (cmd === "/ptdel") {
    const dateStr = parts[1];
    if (!dateStr) return reply("❌ Вкажіть дату: /ptdel 28.12");
    const date = parseDateInput(dateStr);
    if (!date) return reply("❌ Формат дати: ДД.ММ або ДД.ММ.РРРР");
    if (!padelTimeEvents[date]) {
      const [y, m, d] = date.split("-");
      return reply(`⚠️ Padel Time на ${d}.${m}.${y} не знайдено.`);
    }
    delete padelTimeEvents[date];
    await savePadelTimeEvents();
    const [y, m, d] = date.split("-");
    return reply(`🗑 Padel Time на ${d}.${m}.${y} видалено.`);
  }
});

// ─── Webhook Verification (Meta challenge) ────────────────

app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === INSTAGRAM_VERIFY_TOKEN) {
    console.log("[Webhook] ✅ Verified successfully!");
    return res.status(200).send(challenge);
  }

  console.warn("[Webhook] ❌ Verification failed — token mismatch");
  return res.status(403).json({ error: "Forbidden" });
});

// ─── Webhook Message Handler ──────────────────────────────

app.post("/webhook", async (req, res) => {
  // Always respond 200 immediately (Meta retries on non-200)
  res.status(200).send("EVENT_RECEIVED");

  if (!OPENAI_API_KEY || !INSTAGRAM_ACCESS_TOKEN) {
    console.warn("[Webhook] Skipping — missing OPENAI_API_KEY or INSTAGRAM_ACCESS_TOKEN");
    return;
  }

  const body = req.body;
  if (body.object !== "instagram") return;

  for (const entry of body.entry || []) {
    for (const event of entry.messaging || []) {
      // Skip read receipts and delivery confirmations
      if (event.read || event.delivery) continue;

      // ── Echo handling: distinguish bot echo from admin echo ──
      if (event.message?.is_echo) {
        if (Date.now() - SERVER_START_TIME < ECHO_GRACE_PERIOD) {
          console.log(`[Echo] Grace period — ignoring echo for ${event.recipient?.id} (not setting takeover)`);
          continue;
        }

        const echoRecipient = event.recipient?.id;
        const echoText = (event.message?.text || "").trim().substring(0, 100);
        const echoMid = event.message?.mid;
        const echoAppId = String(event.message?.app_id || "");

        if (echoRecipient && (echoText || echoMid)) {
          let isBotEcho = false;

          // PRIMARY: app_id match — most reliable, survives deploys
          if (echoAppId && echoAppId === META_APP_ID) {
            isBotEcho = true;
          }

          // SECONDARY: message_id tracking
          if (!isBotEcho && echoMid && botSentMessageIds.has(echoMid)) {
            botSentMessageIds.delete(echoMid);
            isBotEcho = true;
          }

          // TERTIARY: text matching fallback
          if (!isBotEcho && echoText) {
            const sentList = botSentTexts.get(echoRecipient);
            const matchIdx = sentList
              ? sentList.findIndex(e => echoText === e.text)
              : -1;
            if (matchIdx !== -1) {
              sentList.splice(matchIdx, 1);
              if (sentList.length === 0) botSentTexts.delete(echoRecipient);
              isBotEcho = true;
            }
          }

          if (isBotEcho) {
            console.log(`[Echo] Bot echo for ${echoRecipient} (app_id=${echoAppId})`);
          } else {
            if (echoText && echoText.toLowerCase().startsWith("/bot")) {
              humanTakeover.delete(echoRecipient);
              console.log(`[Takeover] 🔓 Admin sent /bot → bot RESUMED for ${echoRecipient}`);
            } else {
              humanTakeover.set(echoRecipient, Date.now());
              cancelFollowup(echoRecipient);
              console.log(`[Takeover] ✅ Admin replied to ${echoRecipient}, bot paused for 2h (app_id=${echoAppId})`);
            }
          }
        }
        continue;
      }

      const senderId = event.sender?.id;
      if (!senderId) continue;

      // ── Message ID dedup: Instagram sends story mentions as 2+ events ──
      const messageId = event.message?.mid;
      if (messageId) {
        if (processedMessageIds.has(messageId)) {
          console.log(`[Webhook] Duplicate mid ${messageId} from ${senderId}, skipping`);
          continue;
        }
        processedMessageIds.add(messageId);
        setTimeout(() => processedMessageIds.delete(messageId), MESSAGE_ID_TTL);
      }

      // Learn the bot's webhook IGSID from recipient field of incoming messages
      if (event.recipient?.id) BOT_IDS.add(event.recipient.id);

      // Skip messages from the bot itself (multiple ID formats possible)
      if (BOT_IDS.has(senderId)) continue;

      // ── Cancel any pending follow-up (client responded!) ──
      cancelFollowup(senderId);
      // Track if client responded after a follow-up was sent
      const prevFollowupType = followupSentTo.get(senderId);
      if (prevFollowupType) {
        trackFollowup("responded", prevFollowupType);
        followupSentTo.delete(senderId);
        console.log(`[Stats] Client ${senderId} responded after "${prevFollowupType}" follow-up`);
      }

      // ── Human takeover check: if admin recently replied, bot stays silent ──
      const takeoverTime = humanTakeover.get(senderId);
      if (takeoverTime && (Date.now() - takeoverTime < HUMAN_TAKEOVER_TTL)) {
        console.log(`[Takeover] Bot paused for ${senderId} — admin handling (${Math.round((Date.now() - takeoverTime) / 60000)} min ago)`);
        continue;
      } else if (takeoverTime) {
        // Expired — clean up and let bot respond
        humanTakeover.delete(senderId);
        console.log(`[Takeover] Pause expired for ${senderId}, bot resuming`);
      }

      let messageText;
      let imageDataUrl = null; // For GPT-4o vision

      // ── Share/mention detection FIRST (before text check) ──
      // Instagram sends story mentions as 2+ events — catch ALL duplicates
      const isStoryMention = event.message?.attachments?.some(a =>
        ["share", "story_mention", "reel", "ig_reel", "media_share"].includes(a.type)
      ) || (event.referral?.type === "STORY_MENTION");

      if (isStoryMention) {
        const lastShare = lastShareResponse.get(senderId);
        if (lastShare && (Date.now() - lastShare < SHARE_RESPONSE_COOLDOWN)) {
          console.log(`[Webhook] Duplicate share/mention from ${senderId}, skipping (${Math.round((Date.now() - lastShare) / 1000)}s ago)`);
          continue;
        }
        lastShareResponse.set(senderId, Date.now());

        // If the share event ALSO carries meaningful text — process it as a regular message
        const shareText = event.message?.text || "";
        const hasRealQuestion = shareText.length > 5 && /[а-яіїєґa-z]{3,}/i.test(shareText);
        if (hasRealQuestion) {
          console.log(`[Webhook] Share/mention from ${senderId} WITH text: "${shareText.substring(0, 80)}" — processing as regular message`);
          // Fall through to regular message handling below
        } else {
          console.log(`[Webhook] Story mention/share from ${senderId} — no reply (keeping unread for SMM)`);
          continue;
        }
      }

      // ── Suppress text event that follows a story mention (same Instagram event split into 2) ──
      // BUT only suppress if it's a bare duplicate, not a real question
      const recentShare = lastShareResponse.get(senderId);
      if (recentShare && (Date.now() - recentShare < 10000)) {
        const followText = event.message?.text || "";
        const hasRealContent = followText.length > 5 && /[а-яіїєґa-z]{3,}/i.test(followText);
        if (hasRealContent) {
          console.log(`[Webhook] Post-mention text from ${senderId} has real content: "${followText.substring(0, 80)}" — processing`);
          // Fall through to regular handling
        } else {
          console.log(`[Webhook] Suppressing empty post-mention text from ${senderId} (${Math.round((Date.now() - recentShare) / 1000)}s after mention)`);
          continue;
        }
      }

      // ── Emoji реакції та чисті emoji — МОВЧИМО ЗАВЖДИ ──
      // На реакції в переписці (сердечко на наше повідомлення) — мовчимо
      // На чисті emoji-повідомлення в чаті — мовчимо
      // Ніяких 💚 чи інших відповідей — бот реагує ТІЛЬКИ на текст
      const rawText = event.message?.text || "";
      const isReaction = event.reaction != null;
      // Digits 0-9, #, * are in \p{Emoji} but are NOT real emoji — exclude them
      const hasOnlyDigitsOrPunctuation = /^[\d\s:.,#*+\-()]+$/.test(rawText.trim());
      const isPureEmoji = rawText.length > 0 && rawText.length <= 8
        && !hasOnlyDigitsOrPunctuation
        && /^[\p{Emoji}\p{Emoji_Component}‍️\s]+$/u.test(rawText);
      if (isReaction || isPureEmoji) {
        console.log(`[Webhook] Emoji reaction/message from ${senderId}: "${rawText || event.reaction?.emoji}" — ignoring (no response)`);
        continue;
      }

      // ── Regular message handling (only if not already handled as share) ──
      if (!messageText) {
        if (event.message?.text) {
          messageText = event.message.text;
        } else if (event.message?.attachments) {
          const types = event.message.attachments.map((a) => a.type);

          // Voice messages — transcribe with Whisper
          const audioAttachment = event.message.attachments.find(a => a.type === "audio");
          if (audioAttachment && audioAttachment.payload?.url) {
            console.log(`[Webhook] Voice message from ${senderId}, transcribing...`);
            const transcription = await transcribeAudio(audioAttachment.payload.url);
            if (transcription) {
              messageText = transcription;
              console.log(`[Webhook] Voice transcribed: "${transcription.substring(0, 80)}"`);
            } else {
              messageText = `[Клієнт надіслав голосове повідомлення, яке не вдалося розпізнати]`;
            }
          }
          // Images — download for GPT-4o vision
          else if (types.includes("image")) {
            const imgAttachment = event.message.attachments.find(a => a.type === "image");
            if (imgAttachment?.payload?.url) {
              console.log(`[Webhook] Image from ${senderId}, downloading for vision...`);
              imageDataUrl = await downloadImageAsBase64(imgAttachment.payload.url);
            }
            messageText = event.message.text || "";
          }
          // Ephemeral / vanish-mode messages — ignore silently
          else if (types.every(t => t === "ephemeral" || t === "ig_reel" || t === "story_mention")) {
            console.log(`[Webhook] Ephemeral/vanish message from ${senderId} (${types.join(", ")}) — skipping`);
            continue;
          }
          // Contact cards / templates / fallback — extract useful text
          else if (types.includes("template") || types.includes("fallback")) {
            const parts = [];
            for (const att of event.message.attachments) {
              if (att.title) parts.push(att.title);
              if (att.subtitle) parts.push(att.subtitle);
              if (att.payload?.title) parts.push(att.payload.title);
              if (att.payload?.subtitle) parts.push(att.payload.subtitle);
              if (att.payload?.url) parts.push(att.payload.url);
              if (att.payload?.elements) {
                for (const el of att.payload.elements) {
                  if (el.title) parts.push(el.title);
                  if (el.subtitle) parts.push(el.subtitle);
                  if (el.buttons) {
                    for (const btn of el.buttons) {
                      if (btn.title && btn.url) parts.push(`${btn.title}: ${btn.url}`);
                      else if (btn.title) parts.push(btn.title);
                    }
                  }
                }
              }
            }
            console.log(`[Webhook] Template/contact raw from ${senderId}: ${JSON.stringify(event.message.attachments).substring(0, 500)}`);
            const extracted = parts.filter(Boolean).join(" | ");
            messageText = extracted
              ? `[Клієнт надіслав контакт/картку: ${extracted}]`
              : `[Клієнт надіслав контактну картку, але бот не зміг прочитати дані. Попроси клієнта написати ім'я та телефон ТЕКСТОМ, наприклад: "Іванов Іван 0501234567"]`;
            console.log(`[Webhook] Template/contact card from ${senderId}: ${messageText.substring(0, 120)}`);
          }
          // Other unknown attachment types
          else {
            messageText = `[Клієнт надіслав: ${types.join(", ")}]`;
          }
        } else if (event.postback) {
          messageText = event.postback.payload || event.postback.title || "[кнопка]";
        } else {
          continue;
        }
      }

      console.log(`[Webhook] Message from ${senderId}: ${(messageText || "[image]").substring(0, 80)}`);

      // ── Message batching: wait for more messages ──
      let queue = messageQueues.get(senderId);
      if (!queue) {
        queue = { messages: [], images: [], timer: null };
        messageQueues.set(senderId, queue);
      }

      if (messageText) queue.messages.push(messageText);
      if (imageDataUrl) queue.images.push(imageDataUrl);

      if (queue.timer) clearTimeout(queue.timer);
      queue.timer = setTimeout(async () => {
        const texts = [...queue.messages];
        const images = [...queue.images];
        queue.messages = [];
        queue.images = [];
        messageQueues.delete(senderId);

        console.log(`[Bot] Processing ${texts.length} text(s) + ${images.length} image(s) from ${senderId}`);

        try {
          const response = await processMessage(senderId, texts, images);
          await sendInstagramMessage(senderId, response);
        } catch (err) {
          console.error("[Bot] Fatal error:", err.message);
          try {
            await sendInstagramMessage(
              senderId,
              "Вибачте, сталася технічна помилка 😊 Я не можу переглянути інформацію зараз. Будь ласка, зв'яжіться з адміністратором у Telegram: t.me/levpadel або за телефоном: +380 (77) 732 00 00"
            );
          } catch {}
        }
      }, MESSAGE_BATCH_DELAY);
    }
  }
});

// ═══════════════════════════════════════════════════════════
//  MCP SERVER (SendPulse compatibility — unchanged)
// ═══════════════════════════════════════════════════════════

function createMcpServer() {
  const server = new McpServer({
    name: "lev-padel",
    version: "1.0.0",
  });

  // Tool 1: Check court availability
  server.tool(
    "check_court_availability",
    "Перевірити доступність кортів падел-клубу LEV Padel на конкретну дату. Повертає список кортів з вільними слотами, цінами та часом.",
    {
      date: z
        .string()
        .describe("Дата для перевірки у форматі YYYY-MM-DD, наприклад 2026-08-25"),
      duration: z
        .number()
        .optional()
        .describe("Тривалість бронювання в хвилинах (60, 90, 120, 180, 240). За замовчуванням 60."),
    },
    async ({ date, duration }) => {
      const result = await checkCourtAvailability(date, duration || 60);
      if (result.error) {
        return {
          content: [{ type: "text", text: result.text }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }],
      };
    }
  );

  // Tool 2: Create lead in LuckyFit CRM
  server.tool(
    "create_lead",
    "Створити нового ліда (заявку на бронювання) в CRM LuckyFit. Викликати після того як клієнт підтвердив бронювання та надав контактні дані.",
    {
      name: z.string().describe("Ім'я клієнта (ім'я та прізвище)"),
      phone: z
        .string()
        .describe("Номер телефону клієнта (обов'язково), наприклад +380501234567"),
      instagram: z
        .string()
        .optional()
        .describe("Instagram нік клієнта (без @), наприклад natalia_kornutiak"),
      notes: z
        .string()
        .optional()
        .describe(
          "Деталі бронювання: дата, час, номер корту, кількість гравців"
        ),
    },
    async ({ name, phone, instagram, notes }) => {
      const result = await createLeadInCRM({ name, phone, instagram, notes });

      if (!result.success) {
        return {
          content: [
            {
              type: "text",
              text: `Помилка CRM, але адміністратор отримав сповіщення і обробить заявку.`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Лід успішно створено в CRM! Заявка зафіксована. Адміністратор отримав сповіщення в Telegram.`,
          },
        ],
      };
    }
  );

  return server;
}

// ─── Streamable HTTP transport (POST /sse) ────────────────
const httpSessions = new Map();

app.post("/sse", async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];

  if (sessionId && httpSessions.has(sessionId)) {
    const { transport } = httpSessions.get(sessionId);
    await transport.handleRequest(req, res, req.body);
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });

  const server = createMcpServer();
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);

  if (transport.sessionId) {
    httpSessions.set(transport.sessionId, { transport, server });
  }
});

app.get("/sse", async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];

  if (sessionId && httpSessions.has(sessionId)) {
    const { transport } = httpSessions.get(sessionId);
    await transport.handleRequest(req, res);
    return;
  }

  console.log("[MCP] New legacy SSE connection");
  const transport = new SSEServerTransport("/message", res);
  const sseSessions = app.locals.sseSessions || {};
  sseSessions[transport.sessionId] = transport;
  app.locals.sseSessions = sseSessions;

  res.on("close", () => {
    delete sseSessions[transport.sessionId];
  });

  const server = createMcpServer();
  await server.connect(transport);
});

app.delete("/sse", async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  if (sessionId && httpSessions.has(sessionId)) {
    const { transport } = httpSessions.get(sessionId);
    await transport.handleRequest(req, res);
    httpSessions.delete(sessionId);
    return;
  }
  res.status(404).json({ error: "Session not found" });
});

app.post("/message", async (req, res) => {
  const sessionId = req.query.sessionId;
  const sseSessions = app.locals.sseSessions || {};
  const transport = sseSessions[sessionId];

  if (!transport) {
    return res.status(404).json({ error: "Session not found" });
  }

  await transport.handlePostMessage(req, res);
});

app.post("/mcp", async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];

  if (sessionId && httpSessions.has(sessionId)) {
    const { transport } = httpSessions.get(sessionId);
    await transport.handleRequest(req, res, req.body);
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });

  const server = createMcpServer();
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);

  if (transport.sessionId) {
    httpSessions.set(transport.sessionId, { transport, server });
  }
});

app.get("/mcp", async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  if (sessionId && httpSessions.has(sessionId)) {
    const { transport } = httpSessions.get(sessionId);
    await transport.handleRequest(req, res);
    return;
  }
  res.status(400).json({ error: "No active session. Send POST first." });
});

app.delete("/mcp", async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  if (sessionId && httpSessions.has(sessionId)) {
    const { transport } = httpSessions.get(sessionId);
    await transport.handleRequest(req, res);
    httpSessions.delete(sessionId);
    return;
  }
  res.status(404).json({ error: "Session not found" });
});

// ─── Start ────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`✅ Lev Padel server v3.0 running on port ${PORT}`);
  console.log(`   MCP:        /sse, /mcp (POST/GET/DELETE)`);
  console.log(`   Webhook:    /webhook (GET verify, POST messages)`);
  console.log(`   LuckyFit:   ${LUCKYFIT_API_KEY ? "✅ configured" : "⚠️ NOT SET"}`);
  console.log(`   Instagram:  ${INSTAGRAM_ACCESS_TOKEN ? "✅ configured" : "⚠️ NOT SET"}`);
  console.log(`   OpenAI:     ${OPENAI_API_KEY ? "✅ configured" : "⚠️ NOT SET"}`);
  await fetchBotId();
  await loadPadelTimeEvents();
  await loadRecentLeads();
  await setupTelegramWebhook();
});
