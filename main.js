const { app, BrowserWindow, globalShortcut, ipcMain, screen, desktopCapturer } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");
const { uIOhook, UiohookKey } = require("uiohook-napi");

let overlayWin = null;
let settingsWin = null;
let whisperProc = null;
let whisperReady = false;
let pendingTranscribe = null;
let isRecording = false;

// ---- Config (license key + proxy URL persisted to userData) ----
const DEFAULT_PROXY_URL = "https://cursor-coach-proxy.sangrish03.workers.dev";

function configPath() {
  return path.join(app.getPath("userData"), "config.json");
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), "utf8"));
  } catch {
    return { license_key: "", proxy_url: DEFAULT_PROXY_URL };
  }
}

function writeConfig(cfg) {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
}

// Stable per-machine fingerprint for the device-binding check on the proxy.
function getDeviceFingerprint() {
  const id =
    Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && !i.internal && i.mac && i.mac !== "00:00:00:00:00:00")
      .map((i) => i.mac)
      .sort()[0] || os.hostname();
  return crypto.createHash("sha256").update(id + ":" + os.platform()).digest("hex").slice(0, 32);
}

// Multi-turn conversation memory. Reset via Ctrl+Shift+R.
const conversationHistory = []; // [{ role: "user"|"model", text: "..." }]
const MAX_HISTORY_TURNS = 12;   // keep last 6 exchanges (user+model)

function resetConversation() {
  conversationHistory.length = 0;
  console.log("[conversation] reset");
}


function createOverlay() {
  // Use full display bounds (NOT workArea) so the renderer's coordinate space
  // matches the captured screenshot 1:1 — workArea excludes the taskbar, which
  // would skew every Y coordinate by ~40px.
  const { bounds } = screen.getPrimaryDisplay();
  overlayWin = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    focusable: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  overlayWin.setAlwaysOnTop(true, "screen-saver");
  overlayWin.setIgnoreMouseEvents(true, { forward: true });
  overlayWin.loadFile("overlay.html");
  // Allow clicks to pass through except where there's a hit-target (toggled via IPC)
}

function startWhisper() {
  const py = process.platform === "win32" ? "python" : "python3";
  whisperProc = spawn(py, [path.join(__dirname, "whisper_sidecar.py")], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buf = "";
  whisperProc.stdout.on("data", (data) => {
    buf += data.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.log) {
          console.log("[whisper]", msg.log);
          if (msg.log === "ready") {
            whisperReady = true;
            sendToOverlay("status", { ready: true });
          }
        } else if (msg.error) {
          console.error("[whisper error]", msg.error);
          if (pendingTranscribe) {
            pendingTranscribe.reject(new Error(msg.error));
            pendingTranscribe = null;
          }
        } else if (msg.text !== undefined) {
          if (pendingTranscribe) {
            pendingTranscribe.resolve(msg);
            pendingTranscribe = null;
          }
        }
      } catch (e) {
        console.warn("[whisper parse]", line);
      }
    }
  });

  whisperProc.stderr.on("data", (d) => {
    process.stderr.write(`[whisper stderr] ${d}`);
  });

  whisperProc.on("exit", (code) => {
    console.log("[whisper] exited", code);
    whisperReady = false;
  });
}

function transcribe(audioPath) {
  return new Promise((resolve, reject) => {
    if (!whisperReady) return reject(new Error("whisper not ready"));
    pendingTranscribe = { resolve, reject };
    whisperProc.stdin.write(JSON.stringify({ audio_path: audioPath }) + "\n");
  });
}

async function captureScreen() {
  const display = screen.getPrimaryDisplay();
  // Capture at native resolution for best spatial accuracy. Gemini accepts
  // up to 3072x3072. Cap conservatively at 2560 wide to keep payload size sane.
  const w = display.size.width;
  const h = display.size.height;
  const scale = Math.min(1, 2560 / w);
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: {
      width: Math.round(w * scale),
      height: Math.round(h * scale),
    },
  });
  const primary = sources[0];
  if (!primary) throw new Error("no screen source");
  return primary.thumbnail.toPNG();
}

// Defensive: scrub JSON key leakage from narration so they never get spoken aloud.
function sanitizeNarration(text) {
  let s = String(text || "");
  // Strip leading "narration": "  /  narration —  patterns
  s = s.replace(/^[\s\{,"']*narration\s*"?\s*[:=]\s*"?/i, "");
  // Cut off any "boxes" tail (the schema's array field — model sometimes spills it)
  s = s.replace(/"?\s*[,\}\]]?\s*"?boxes"?\s*[:=].*$/is, "");
  // Stray box_2d fragments on their own line
  s = s.replace(/\bbox_?2d\b[\s:,]*\[?[\d.\s,]*\]?/gi, "");
  // Stray "label" / "box_2d" tokens left dangling
  s = s.replace(/\b(label|box_2d|box2d)\b\s*[:=]?\s*"?[^"\n]*"?/gi, "");
  // Trailing brace/bracket/quote leftovers
  s = s.replace(/[\}\]"]+\s*$/g, "");
  // Collapse double spaces from removed fragments
  s = s.replace(/\s{2,}/g, " ").trim();
  return s;
}

// Strip [POINT:x,y:label] markers, returning clean text + parsed points (with charIndex in clean text)
function parseInline(raw) {
  const re = /\[POINT:\s*([\d.]+)\s*,\s*([\d.]+)\s*:\s*([^\]]+?)\s*\]/g;
  const points = [];
  let cleanText = "";
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    cleanText += raw.slice(last, m.index);
    points.push({
      x: parseFloat(m[1]),
      y: parseFloat(m[2]),
      label: m[3].trim(),
      charIndex: cleanText.length,
    });
    last = m.index + m[0].length;
    if (raw[last] === " ") last += 1;
  }
  cleanText += raw.slice(last);
  return { cleanText: cleanText.trim(), points };
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Edge TTS: real Microsoft neural voices (NOT local SAPI). Returns mp3 + word boundaries.
// Note: the Edge anonymous endpoint rejects mstts:express-as styles, so we skip that
// and rely on a naturally warm voice + conversational prompt + prosody for the teacher feel.
const TTS_VOICE = "en-US-AvaNeural";   // newest, most natural-sounding voice
const TTS_RATE  = "-3%";                // slightly slower — feels more deliberate
const TTS_PITCH = "+0Hz";

async function synthesizeNarration(text) {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(
    TTS_VOICE,
    OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3,
    { wordBoundaryEnabled: true, sentenceBoundaryEnabled: false }
  );

  // SSML format MUST match the library's working template (https mstts URL)
  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ` +
    `xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="en-US">` +
    `<voice name="${TTS_VOICE}">` +
    `<prosody pitch="${TTS_PITCH}" rate="${TTS_RATE}" volume="100">` +
    `${escapeXml(text)}` +
    `</prosody></voice></speak>`;

  const { audioStream, metadataStream } = tts.rawToStream(ssml);

  const audioChunks = [];
  const rawWords = [];

  audioStream.on("data", (c) => audioChunks.push(c));
  if (metadataStream) {
    metadataStream.on("data", (c) => {
      try {
        const meta = JSON.parse(c.toString());
        for (const m of (meta.Metadata || [])) {
          if (m.Type !== "WordBoundary") continue;
          const d = m.Data || {};
          const t = d.text || {};
          rawWords.push({
            text: t.Text || "",
            time_ms: Math.round((d.Offset || 0) / 10000),
          });
        }
      } catch {}
    });
  }

  await new Promise((resolve) => {
    audioStream.once("end", resolve);
    setTimeout(resolve, 15000);
  });
  try { tts.close(); } catch {}

  // Edge TTS metadata gives word text + audio time, but not the char index in
  // our source text. Recover it by sequential string search.
  const words = [];
  let pos = 0;
  for (const w of rawWords) {
    if (!w.text) continue;
    const idx = text.indexOf(w.text, pos);
    if (idx === -1) continue;
    words.push({
      text: w.text,
      charIndex: idx,
      charLen: w.text.length,
      time_ms: w.time_ms,
    });
    pos = idx + w.text.length;
  }

  return { audioBuffer: Buffer.concat(audioChunks), words };
}

async function askGuide(transcript, screenshotPng) {
  const cfg = readConfig();
  if (!cfg.license_key) {
    throw new Error("No license key — open Settings (Ctrl+Shift+L) and paste it.");
  }
  const proxyUrl = (cfg.proxy_url || DEFAULT_PROXY_URL).replace(/\/+$/, "");
  const userText = (transcript || "").trim() || "(I'm ready, what's next?)";

  // Send prior history (text-only) — current screenshot included separately
  const historyForProxy = conversationHistory.slice();

  let res;
  try {
    res = await fetch(`${proxyUrl}/api/guide`, {
      method: "POST",
      headers: {
        "User-Agent": "CursorCoach/0.1",
        authorization: `Bearer ${cfg.license_key}`,
        "x-device-fingerprint": getDeviceFingerprint(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        transcript: userText,
        screenshot_base64: screenshotPng.toString("base64"),
        history: historyForProxy,
      }),
    });
  } catch (e) {
    throw new Error(`Couldn't reach the coach (network): ${e.message}`);
  }

  if (!res.ok) {
    const body = await res.text();
    let detail = body;
    try { detail = (JSON.parse(body).error || body); } catch {}
    if (res.status === 401) throw new Error(`License rejected: ${detail}`);
    if (res.status === 402) throw new Error(`License expired or cancelled (${detail}).`);
    if (res.status === 403) throw new Error(`Device locked — too many key swaps. Contact support.`);
    if (res.status === 429) throw new Error(`Daily limit hit (${detail}). Try again tomorrow.`);
    if (res.status === 503) throw new Error(`Service temporarily paused.`);
    throw new Error(`Coach error ${res.status}: ${detail}`);
  }

  const data = await res.json();
  let obj;
  try {
    obj = JSON.parse(data.narration_json || "{}");
  } catch (e) {
    throw new Error("Coach returned malformed response.");
  }

  let narration = String(obj.narration || "");
  const boxes = Array.isArray(obj.boxes) ? obj.boxes : [];

  // Substitute [POINT:label] placeholders with [POINT:x,y:label] using box centers (0-1000 → 0-1)
  narration = narration.replace(/\[POINT:\s*([^,\]]+?)\s*\]/g, (_m, label) => {
    const target = label.toLowerCase().trim();
    const box = boxes.find((b) => (b.label || "").toLowerCase().trim() === target);
    if (box && Array.isArray(box.box_2d) && box.box_2d.length === 4) {
      const [ymin, xmin, ymax, xmax] = box.box_2d;
      const x = ((xmin + xmax) / 2) / 1000;
      const y = ((ymin + ymax) / 2) / 1000;
      return `[POINT:${x.toFixed(3)},${y.toFixed(3)}:${label.trim()}]`;
    }
    return "";
  });
  narration = sanitizeNarration(narration);

  // Update local conversation memory (store raw model JSON so the context is consistent
  // when the proxy passes it back next turn).
  conversationHistory.push({ role: "user", text: userText });
  conversationHistory.push({ role: "model", text: data.narration_json || narration });
  while (conversationHistory.length > MAX_HISTORY_TURNS) conversationHistory.shift();

  console.log("[askGuide] boxes:", boxes.length, "tokens:", data.tokens_in + "/" + data.tokens_out);
  return { narration };
}

function sendToOverlay(channel, payload) {
  if (overlayWin && !overlayWin.isDestroyed()) {
    overlayWin.webContents.send(channel, payload);
  }
}

function toggleRecording() {
  isRecording = !isRecording;
  sendToOverlay("toggle-recording", { isRecording });
}

// IPC handlers
ipcMain.handle("audio-blob", async (_evt, arrayBuffer) => {
  const tmpPath = path.join(os.tmpdir(), `cursor-coach-${Date.now()}.webm`);
  fs.writeFileSync(tmpPath, Buffer.from(arrayBuffer));
  try {
    sendToOverlay("status", { transcribing: true });
    const { text } = await transcribe(tmpPath);
    console.log("[transcript]", JSON.stringify(text));
    sendToOverlay("status", { transcribing: false, transcript: text });

    sendToOverlay("status", { thinking: true });
    const screenshot = await captureScreen();
    console.log("[screenshot] bytes =", screenshot.length);
    const { narration } = await askGuide(text, screenshot);
    console.log("[narration raw]", JSON.stringify(narration));

    sendToOverlay("status", { thinking: false, synthesizing: true });
    const { cleanText, points } = parseInline(narration);
    console.log("[parsed] cleanText.length =", cleanText.length, "points =", points.length);
    const { audioBuffer, words } = await synthesizeNarration(cleanText);
    console.log("[tts] audio bytes =", audioBuffer.length, "words =", words.length);
    sendToOverlay("status", { synthesizing: false });

    sendToOverlay("guidance", {
      transcript: text,
      cleanText,
      points,
      words,
      audioBase64: audioBuffer.toString("base64"),
    });
  } catch (e) {
    console.error(e);
    sendToOverlay("status", { error: String(e.message || e) });
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
});

ipcMain.on("set-mouse-passthrough", (_evt, passthrough) => {
  if (overlayWin && !overlayWin.isDestroyed()) {
    overlayWin.setIgnoreMouseEvents(passthrough, { forward: true });
  }
});

ipcMain.handle("get-cursor-pos", () => {
  return screen.getCursorScreenPoint();
});

app.whenReady().then(() => {
  createOverlay();
  startWhisper();

  // ---- HOLD-TO-TALK via uiohook (system-wide raw key events) ----
  // uiohook-napi v1.5 constants: Alt (left)=56, AltRight=3640, CtrlRight=3613.
  // Right Alt only — left Alt is heavily used (Alt+Tab, menus).
  let pttHeld = false;
  const PTT_KEYS = new Set([UiohookKey.AltRight]);
  console.log("[hotkey] PTT keycodes accepted:", [...PTT_KEYS].join(", "));

  uIOhook.on("keydown", (e) => {
    if (PTT_KEYS.has(e.keycode) && !pttHeld) {
      pttHeld = true;
      isRecording = true;
      sendToOverlay("toggle-recording", { isRecording: true });
    }
  });
  uIOhook.on("keyup", (e) => {
    if (PTT_KEYS.has(e.keycode) && pttHeld) {
      pttHeld = false;
      isRecording = false;
      sendToOverlay("toggle-recording", { isRecording: false });
    }
  });
  try {
    uIOhook.start();
    console.log("[hotkey] uiohook started — hold Right Alt to talk");
  } catch (e) {
    console.error("[hotkey] uiohook failed, falling back to F2 toggle:", e.message);
    globalShortcut.register("F2", () => toggleRecording());
  }

  // F9 = synthetic guidance — exercise the full TTS + cursor pipeline
  globalShortcut.register("F9", async () => {
    const demo =
      "Alright — quick demo. I'm gonna start over here at the [POINT:0.18,0.22:top left], " +
      "then glide across to the [POINT:0.82,0.22:top right], " +
      "drop down to the [POINT:0.50,0.55:middle], " +
      "and finally land near the [POINT:0.78,0.85:bottom right]. Easy, right?";
    try {
      sendToOverlay("status", { synthesizing: true });
      const { cleanText, points } = parseInline(demo);
      const { audioBuffer, words } = await synthesizeNarration(cleanText);
      sendToOverlay("status", { synthesizing: false });
      sendToOverlay("guidance", {
        transcript: "(demo)",
        cleanText,
        points,
        words,
        audioBase64: audioBuffer.toString("base64"),
      });
    } catch (e) {
      console.error("[demo]", e);
      sendToOverlay("status", { error: String(e.message || e) });
    }
  });

  // Reset conversation
  globalShortcut.register("Control+Shift+R", () => {
    resetConversation();
    sendToOverlay("status", { reset: true });
  });

  // Open Settings (license key entry)
  globalShortcut.register("Control+Shift+L", () => openSettings());

  // Quit
  globalShortcut.register("Control+Shift+Q", () => app.quit());

  // First-launch: auto-open settings if no license key yet
  if (!readConfig().license_key) openSettings();
});

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 520,
    height: 480,
    title: "CursorCoach — Settings",
    resizable: false,
    minimizable: false,
    maximizable: false,
    backgroundColor: "#0a0810",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  settingsWin.loadFile("settings.html");
  settingsWin.on("closed", () => { settingsWin = null; });
}

ipcMain.handle("settings:get", () => {
  const cfg = readConfig();
  return {
    license_key: cfg.license_key || "",
    proxy_url: cfg.proxy_url || DEFAULT_PROXY_URL,
  };
});

ipcMain.handle("settings:save", async (_evt, payload) => {
  const next = {
    license_key: String(payload.license_key || "").trim(),
    proxy_url: String(payload.proxy_url || DEFAULT_PROXY_URL).trim().replace(/\/+$/, ""),
  };
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(next.license_key)) {
    return { ok: false, error: "license key looks malformed (expect a UUID)" };
  }
  // Validate against the proxy
  try {
    const r = await fetch(`${next.proxy_url}/api/usage`, {
      headers: {
        "User-Agent": "CursorCoach/0.1",
        authorization: `Bearer ${next.license_key}`,
      },
    });
    if (!r.ok) {
      const body = await r.text();
      return { ok: false, error: `proxy ${r.status}: ${body.slice(0, 120)}` };
    }
    const info = await r.json();
    writeConfig(next);
    return { ok: true, info };
  } catch (e) {
    return { ok: false, error: `couldn't reach proxy: ${e.message}` };
  }
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  try { uIOhook.stop(); } catch {}
  if (whisperProc) whisperProc.kill();
});
