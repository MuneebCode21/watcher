const el = id => document.getElementById(id);
const video = el("video");
const statusEl = el("status");
const answerEl = el("answer");
const toggleBtn = el("toggle");
const lockFocusBtn = el("lockFocus");
const hwZoomInput = el("hwZoom");
const hwZoomVal = el("hwZoomVal");
const diffCtx = el("diffCanvas").getContext("2d", { willReadFrequently: true });
const sendCanvas = el("sendCanvas");
const sendCtx = sendCanvas.getContext("2d");

let stream = null, videoTrack = null, wakeLock = null, checkTimer = null, retryTimer = null;
let prevLuma = null, settledLuma = null, stableTicks = 0;
let dirty = false, busy = false, focusLocked = false, runId = 0, preferredModel = "";
let lastCallMs = 0;

window.onerror = (msg, _src, line) => {
  statusEl.textContent = "JS error line " + line + ": " + msg;
};

const buildUrl = (m, k) => [
  "https:",
  "",
  "generativelanguage" + ".googleapis" + ".com",
  "v1beta",
  "models",
  encodeURIComponent(m) + ":generateContent?key=" + encodeURIComponent(k)
].join("/");

function extractText(data) {
  const c = data && Array.isArray(data.candidates) ? data.candidates.at(0) : null;
  const p = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : [];
  return p.filter(x => !x.thought).map(x => x.text || "").join("").trim();
}

function getPortraitCrop() {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const targetRatio = 3 / 4;
  let sw = vw;
  let sh = vh;
  if (vw / vh > targetRatio) {
    sw = Math.round(vh * targetRatio);
  } else {
    sh = Math.round(vw / targetRatio);
  }
  return {
    sx: Math.round((vw - sw) / 2),
    sy: Math.round((vh - sh) / 2),
    sw,
    sh
  };
}

function grabLuma(box) {
  diffCtx.drawImage(video, box.sx, box.sy, box.sw, box.sh, 0, 0, 64, 64);
  const d = diffCtx.getImageData(0, 0, 64, 64).data;
  const out = new Uint8Array(4096);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    out[p] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
  }
  return out;
}

function changedPixelRatio(a, b) {
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > 18) n++;
  }
  return (n / a.length) * 100;
}

function captureFrame(box) {
  const scale = Math.min(1, 960 / Math.max(box.sw, box.sh));
  const w = Math.round(box.sw * scale);
  const h = Math.round(box.sh * scale);
  sendCanvas.width = w;
  sendCanvas.height = h;
  sendCtx.drawImage(video, box.sx, box.sy, box.sw, box.sh, 0, 0, w, h);
  return sendCanvas.toDataURL("image/jpeg", 0.82).split(",").at(1);
}

function applyHardwareZoom(z) {
  if (!videoTrack || !videoTrack.getCapabilities) return;
  const caps = videoTrack.getCapabilities();
  if (caps.zoom) {
    const val = Math.min(caps.zoom.max, Math.max(caps.zoom.min, z));
    videoTrack.applyConstraints({ advanced: [{ zoom: val }] }).catch(() => {});
  }
}

hwZoomInput.oninput = () => {
  const z = parseFloat(hwZoomInput.value);
  hwZoomVal.textContent = z.toFixed(1) + "x";
  applyHardwareZoom(z);
  prevLuma = settledLuma = null;
  dirty = false;
};

lockFocusBtn.onclick = async () => {
  if (!videoTrack || !videoTrack.getCapabilities) return;
  const caps = videoTrack.getCapabilities();
  if (!caps.focusMode) { statusEl.textContent = "Focus lock not exposed by browser"; return; }
  focusLocked = !focusLocked;
  const target = focusLocked && caps.focusMode.includes("manual") ? "manual" : "continuous";
  await videoTrack.applyConstraints({ advanced: [{ focusMode: target }] }).catch(() => {});
  lockFocusBtn.textContent = focusLocked ? "Unlock Focus" : "Lock Focus";
  statusEl.textContent = focusLocked ? "Focus locked" : "Continuous focus active";
};

function scheduleRetry(myRun, delayMs) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (myRun !== runId || !stream || busy) return;
    askGemini(null);
  }, delayMs);
}

async function askTwoModels(key, base64, myRun) {
  const raw = el("models").value.split(",").map(m => m.trim()).filter(Boolean).slice(0, 2);
  const list = preferredModel && raw.includes(preferredModel)
    ? [preferredModel].concat(raw.filter(m => m !== preferredModel))
    : raw;
  const prompt =
    "Ignore sidebars, headers, navigation buttons, timers, and background. " +
    "Read only the active multiple-choice question and options. " +
    "For Chemistry, verify subscripts, charges, coefficients, and limiting reagent carefully. " +
    "For Reasoning/Logic, check every rule and negation ('NOT', 'EXCEPT', 'MUST BE FALSE') against options A, B, C, and D before choosing. " +
    "Reply in plain text using exactly two lines:\n" +
    "Answer: <option letter and exact option text>\n" +
    "Why: <1-2 short sentences showing the calculation or rule check>";

  for (const model of list) {
    if (myRun !== runId) return null;
    statusEl.textContent = "Solving with " + model + "...";
    const isLite = model.includes("lite");
    const timeoutMs = isLite ? 10000 : 19000;
    const thinkLevel = isLite ? "low" : "medium";
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const payload = {
        contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: "image/jpeg", data: base64 } }] }],
        generationConfig: {
          thinkingConfig: { thinkingLevel: thinkLevel },
          maxOutputTokens: 750
        }
      };
      const res = await fetch(buildUrl(model, key), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
      clearTimeout(tid);
      const data = await res.json();
      if (res.ok) {
        const text = extractText(data);
        if (text) { preferredModel = model; return { ok: true, text, model }; }
      }
      if (res.status === 400 && payload.generationConfig) {
        payload.generationConfig = { maxOutputTokens: 750 };
        const r2 = await fetch(buildUrl(model, key), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        const d2 = await r2.json();
        const t2 = extractText(d2);
        if (r2.ok && t2) { preferredModel = model; return { ok: true, text: t2, model }; }
      }
      if (res.status === 400 || res.status === 401 || res.status === 402 || res.status === 403) {
        return { ok: false, fatal: true, error: data && data.error ? data.error.message : "HTTP " + res.status };
      }
    } catch (_) {
      clearTimeout(tid);
    }
  }
  return { ok: false, fatal: false, error: "Temporary spike or timeout; retrying automatically in 3.5s..." };
}

async function askGemini(candidateLuma) {
  const key = el("apiKey").value.trim();
  if (!key || busy || !video.videoWidth) return;

  const sinceLast = Date.now() - lastCallMs;
  if (lastCallMs > 0 && sinceLast < 3000) {
    scheduleRetry(runId, 3000 - sinceLast);
    return;
  }

  clearTimeout(retryTimer);
  busy = true;
  lastCallMs = Date.now();
  const myRun = runId;
  try {
    const box = getPortraitCrop();
    const lumaSnap = candidateLuma || grabLuma(box);
    const base64 = captureFrame(box);
    const result = await askTwoModels(key, base64, myRun);
    if (!result || myRun !== runId) return;
    if (result.ok) {
      settledLuma = lumaSnap.slice();
      dirty = false;
      answerEl.textContent = result.text;
      statusEl.textContent = "Ready via " + result.model + " (" + box.sw + "x" + box.sh + ")";
    } else {
      statusEl.textContent = result.error;
      if (!result.fatal) {
        dirty = true;
        scheduleRetry(myRun, 3500);
      }
    }
  } finally {
    busy = false;
  }
}

function checkScreen() {
  if (!video.videoWidth || busy) return;
  const curr = grabLuma(getPortraitCrop());
  if (!prevLuma) {
    prevLuma = curr;
    askGemini(curr);
    return;
  }
  const stepPct = changedPixelRatio(curr, prevLuma);
  prevLuma = curr;
  if (stepPct > 6) {
    dirty = true;
    stableTicks = 0;
    clearTimeout(retryTimer);
    statusEl.textContent = "Screen changing (" + stepPct.toFixed(1) + "%)...";
  } else if (dirty) {
    stableTicks++;
    const diffFromSettled = settledLuma ? changedPixelRatio(curr, settledLuma) : 100;
    if (stableTicks >= 1 && diffFromSettled > 7) {
      askGemini(curr);
    }
  }
}

toggleBtn.onclick = async () => {
  if (stream) {
    runId++;
    clearInterval(checkTimer);
    clearTimeout(retryTimer);
    stream.getTracks().forEach(t => t.stop());
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    stream = null; videoTrack = null; prevLuma = settledLuma = null;
    dirty = false; focusLocked = false; busy = false; lastCallMs = 0;
    lockFocusBtn.textContent = "Lock Focus";
    toggleBtn.textContent = "Start";
    toggleBtn.classList.remove("stop");
    statusEl.textContent = "Stopped";
    return;
  }
  if (!el("apiKey").value.trim()) {
    statusEl.textContent = "Paste your Gemini API key first";
    return;
  }
  statusEl.textContent = "Opening camera...";
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        aspectRatio: { ideal: 0.75 },
        resizeMode: "none"
      },
      audio: false
    });
    video.srcObject = stream;
    video.play().catch(() => {});
    videoTrack = stream.getVideoTracks().at(0) || null;
    if (navigator.wakeLock) {
      navigator.wakeLock.request("screen").then(w => { wakeLock = w; }).catch(() => {});
    }
    applyHardwareZoom(parseFloat(hwZoomInput.value));
    toggleBtn.textContent = "Stop";
    toggleBtn.classList.add("stop");
    statusEl.textContent = "Watching silently...";
    checkTimer = setInterval(checkScreen, 800);
  } catch (err) {
    statusEl.textContent = "Camera error: " + err.name + " - " + err.message;
  }
};
