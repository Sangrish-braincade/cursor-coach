// ---- DOM refs ----
const companion = document.getElementById("companion");
const label = document.getElementById("label");
const subtitle = document.getElementById("subtitle");
const vignette = document.getElementById("vignette");
const hint = document.getElementById("hint");

// ---- State ----
let mediaRecorder = null;
let audioChunks = [];
let stream = null;
let active = false;
let guideMode = false;
let hintTimer = null;
let trailEmitter = null;
let currentAudio = null;
let lastTrailX = 0, lastTrailY = 0;

// ---- Activation ----
function setActive(on) {
  active = on;
  companion.classList.toggle("active", on);
  vignette.classList.toggle("active", on);
  if (!on) {
    companion.classList.remove("recording", "thinking", "guiding");
    hideLabel();
    hideSubtitle();
  }
}

// ---- Companion positioning ----
function setCompanionPos(x, y) {
  companion.style.left = x - 4 + "px";
  companion.style.top  = y - 4 + "px";
}

async function pollCursor() {
  if (active && !guideMode) {
    try {
      const pos = await coach.getCursorPos();
      setCompanionPos(pos.x + 18, pos.y + 18);
    } catch {}
  }
  requestAnimationFrame(pollCursor);
}

// ---- Trail ----
function startTrail() {
  stopTrail();
  trailEmitter = setInterval(() => {
    if (!guideMode) return;
    const rect = companion.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    if (Math.abs(cx - lastTrailX) < 2 && Math.abs(cy - lastTrailY) < 2) return;
    lastTrailX = cx;
    lastTrailY = cy;
    const d = document.createElement("div");
    d.className = "trail";
    d.style.left = (cx - 3) + "px";
    d.style.top = (cy - 3) + "px";
    document.body.appendChild(d);
    setTimeout(() => d.remove(), 950);
  }, 50);
}
function stopTrail() {
  if (trailEmitter) { clearInterval(trailEmitter); trailEmitter = null; }
}

// ---- Label chip ----
function showLabel(text, x, y) {
  label.textContent = text;
  label.classList.add("visible");
  positionLabel(x, y);
}
function hideLabel() { label.classList.remove("visible"); }
function positionLabel(targetX, targetY) {
  label.style.left = "0px"; label.style.top = "0px";
  const r = label.getBoundingClientRect();
  let x = targetX + 28;
  let y = targetY + 6;
  if (x + r.width  > window.innerWidth  - 16) x = targetX - r.width - 18;
  if (y + r.height > window.innerHeight - 80) y = targetY - r.height - 14;
  if (x < 12) x = 12;
  if (y < 12) y = 12;
  label.style.left = x + "px";
  label.style.top  = y + "px";
}

// ---- Subtitle (karaoke-style: spoken | current word | upcoming) ----
function showSubtitle(text) {
  subtitle.textContent = text;
  subtitle.classList.add("visible");
}
function renderSubtitle(text, currentWord) {
  // currentWord = { text, charIndex, charLen } for the word being spoken right now
  if (!currentWord) {
    subtitle.innerHTML = `<span class="upcoming">${escapeHtml(text)}</span>`;
    return;
  }
  const { charIndex, charLen } = currentWord;
  const before = text.slice(0, charIndex);
  const middle = text.slice(charIndex, charIndex + charLen);
  const after  = text.slice(charIndex + charLen);
  subtitle.innerHTML =
    `<span class="spoken">${escapeHtml(before)}</span>` +
    `<span class="current">${escapeHtml(middle)}</span>` +
    `<span class="upcoming">${escapeHtml(after)}</span>`;
}
function hideSubtitle() {
  subtitle.classList.remove("visible");
  setTimeout(() => { subtitle.textContent = ""; }, 300);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---- Hint pill ----
function setHint(text, level = "", autoHideMs = 2400) {
  if (hintTimer) clearTimeout(hintTimer);
  hint.innerHTML = text;
  hint.className = "visible " + level;
  if (autoHideMs > 0) {
    hintTimer = setTimeout(() => { hint.className = level; }, autoHideMs);
  }
}

// ---- Cursor positioning at a point ----
let walkTimer = null;
function moveCompanionToPoint(pt) {
  const tx = pt.x * window.innerWidth;
  const ty = pt.y * window.innerHeight;
  // Trigger walking animation for the duration of the slow transition (~1.5s)
  companion.classList.add("walking");
  if (walkTimer) clearTimeout(walkTimer);
  walkTimer = setTimeout(() => companion.classList.remove("walking"), 1550);
  setCompanionPos(tx, ty);
  showLabel(pt.label, tx, ty);
}

// ---- Lip-sync — open mouth on each word ----
let mouthTimer = null;
let lastSpokenWordIdx = -1;
function flashMouthOpen(durationMs) {
  companion.classList.add("speaking-word");
  if (mouthTimer) clearTimeout(mouthTimer);
  // Close on next "gap" — 60% of the word's audio duration is a good chomp
  mouthTimer = setTimeout(() => companion.classList.remove("speaking-word"), Math.max(70, durationMs));
}

// ---- Guide mode: play TTS audio + drive cursor on time-based events ----
function startGuideMode(g) {
  const { cleanText, points = [], words = [], audioBase64 } = g || {};
  if (!cleanText || !audioBase64) return;

  cancelAudio();
  setActive(true);
  guideMode = true;
  companion.classList.remove("idle");
  companion.classList.add("guiding");
  startTrail();

  showSubtitle(cleanText);
  renderSubtitle(cleanText, null);

  // jump to first point if it sits at index 0
  if (points.length && points[0].charIndex === 0) {
    moveCompanionToPoint(points[0]);
  }

  const audio = new Audio("data:audio/mpeg;base64," + audioBase64);
  audio.preload = "auto";
  currentAudio = audio;

  let nextPointIdx = points.length && points[0].charIndex === 0 ? 1 : 0;

  lastSpokenWordIdx = -1;
  audio.addEventListener("timeupdate", () => {
    const tMs = audio.currentTime * 1000;
    let curIdx = -1;
    for (let i = words.length - 1; i >= 0; i--) {
      if (words[i].time_ms <= tMs) { curIdx = i; break; }
    }
    const curWord = curIdx >= 0 ? words[curIdx] : null;
    renderSubtitle(cleanText, curWord);

    // Lip-sync: when we cross into a new word, flash the mouth open
    if (curIdx !== -1 && curIdx !== lastSpokenWordIdx) {
      lastSpokenWordIdx = curIdx;
      // Estimate word duration: gap to next word, or default 180ms for the last
      const nextW = words[curIdx + 1];
      const dur = nextW ? Math.max(60, nextW.time_ms - curWord.time_ms) : 180;
      flashMouthOpen(Math.min(220, dur * 0.65));
    }

    const spokenCharEnd = curWord ? curWord.charIndex + curWord.charLen : 0;
    while (nextPointIdx < points.length && points[nextPointIdx].charIndex <= spokenCharEnd) {
      moveCompanionToPoint(points[nextPointIdx]);
      nextPointIdx++;
    }
  });
  audio.addEventListener("ended", () => {
    renderSubtitle(cleanText, null); // clear highlight
    subtitle.innerHTML = `<span class="spoken">${escapeHtml(cleanText)}</span>`;
    setTimeout(endGuideMode, 1300);
  });
  audio.addEventListener("error", () => endGuideMode());

  audio.play().catch((e) => {
    console.error("audio play failed:", e);
    endGuideMode();
  });
}

function cancelAudio() {
  if (currentAudio) {
    try { currentAudio.pause(); } catch {}
    currentAudio = null;
  }
}

function endGuideMode() {
  guideMode = false;
  companion.classList.remove("guiding", "thinking", "recording");
  companion.classList.add("idle");
  hideLabel();
  hideSubtitle();
  stopTrail();
  cancelAudio();
  setActive(false);
}

// ---- Recording ----
async function startRecording() {
  endGuideMode();
  setActive(true);

  if (!stream) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setHint("mic permission denied", "error");
      setActive(false);
      return;
    }
  }
  audioChunks = [];
  mediaRecorder = new MediaRecorder(stream, { mimeType: "audio/webm" });
  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) audioChunks.push(e.data);
  };
  mediaRecorder.onstop = async () => {
    const blob = new Blob(audioChunks, { type: "audio/webm" });
    const buf = await blob.arrayBuffer();
    // Decode the WebM in the renderer (AudioContext supports it natively).
    // Send raw mono Float32 samples + sample rate to main — no native decoding deps.
    try {
      const ctx = new AudioContext();
      const audioBuf = await ctx.decodeAudioData(buf);
      // Mix down to mono
      let mono;
      if (audioBuf.numberOfChannels === 1) {
        mono = audioBuf.getChannelData(0);
      } else {
        const ch0 = audioBuf.getChannelData(0);
        const ch1 = audioBuf.getChannelData(1);
        mono = new Float32Array(ch0.length);
        for (let i = 0; i < ch0.length; i++) mono[i] = (ch0[i] + ch1[i]) * 0.5;
      }
      ctx.close();
      await coach.sendAudio(mono, audioBuf.sampleRate);
    } catch (e) {
      console.error("decodeAudioData failed:", e);
      setHint("audio decode failed: " + e.message, "error");
    }
  };
  mediaRecorder.start();
  companion.classList.add("recording");
  setHint("listening… release <kbd>Right Alt</kbd> when done", "loading", 0);
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
  companion.classList.remove("recording");
}

// ---- IPC wiring ----
coach.onToggleRecording(({ isRecording }) => {
  if (isRecording) startRecording();
  else stopRecording();
});

function setProcessing(on) {
  setActive(true);
  if (on) {
    companion.classList.add("processing");
    companion.classList.remove("recording", "guiding");
  } else {
    companion.classList.remove("processing");
  }
}

coach.onStatus((s) => {
  if (s.ready) setHint("ready · hold <kbd>Right Alt</kbd> to talk · <kbd>F9</kbd> demo", "", 3500);

  if (s.transcribing === true) { setProcessing(true); setHint("transcribing…", "loading", 0); }
  if (s.transcribing === false) { setProcessing(false); }

  if (s.thinking === true)  { setProcessing(true); setHint("looking at your screen…", "loading", 0); }
  if (s.thinking === false) { setProcessing(false); }

  if (s.synthesizing === true)  { setProcessing(true); setHint("getting my voice ready…", "loading", 0); }
  if (s.synthesizing === false) { setProcessing(false); setHint("", "", 1); }

  if (s.reset) {
    setHint("conversation reset", "", 1500);
    endGuideMode();
  }
  if (s.error) {
    setHint("error: " + s.error, "error", 4000);
    companion.classList.remove("processing", "recording");
    endGuideMode();
  }
});

coach.onGuidance((g) => {
  startGuideMode(g);
  setHint("");
});

pollCursor();
