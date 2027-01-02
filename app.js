const el = id => document.getElementById(id);
const video = el("video");
const preview = el("cropPreview");
const previewCtx = preview.getContext("2d");
const statusEl = el("status");
const answerEl = el("answer");
const toggleBtn = el("toggle");
const lockFocusBtn = el("lockFocus");
const hwZoomInput = el("hwZoom");
const hwZoomVal = el("hwZoomVal");
const diffCtx = el("diffCanvas").getContext("2d", { willReadFrequently: true });
const sendCanvas = el("sendCanvas");
const sendCtx = sendCanvas.getContext("2d");

let stream = null;
let videoTrack = null;
let wakeLock = null;
let timer = null;
let retryTimer = null;
let prevLuma = null;
let settledLuma = null;
let stableTicks = 0;
let dirty = false;
let busy = false;
let focusLocked = false;
let runId = 0;

window.onerror = (msg, _src, line) => {
  statusEl.textContent = "JS error line " + line + ": " + msg;
};

function buildUrl(model, key) {
  const host = "generativelanguage" + ".googleapis" + ".com";
  return "https://" + host + "/v1beta/models/" + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(key);
}

function extractText(data) {
  const candidates = data && Array.isArray(data.candidates) ? data.candidates : [];
  const first = candidates.length > 0 ? candidates.at(0) : null;
  const parts = first && first.content && Array.isArray(first.content.parts) ? first.content.parts : [];
  return parts
    .filter(p => !p.thought)
    .map(p => p.text || "")
    .join("")
    .trim();
}

function getCenterBox() {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  return {
    sx: Math.round(vw * 0.18),
    sy: Math.round(vh * 0.16),
    sw: Math.round(vw * 0.64),
    sh: Math.round(vh * 0.72)
  };
}

function grabLuma(box) {
  diffCtx.drawImage(video, box.sx, box.sy, box.sw, box.sh, 0, 0, 80, 45);
  const data = diffCtx.getImageData(0, 0, 80, 45).data;
  const out = new Uint8Array(3600);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    out[p] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return out;
}

function changedPixelRatio(a, b) {
  let changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > 18) changed++;
  }
  return (changed / a.length) * 100;
}

function applyHardwareZoom(z) {
  if (!videoTrack || !videoTrack.getCapabilities) return;
  const caps = videoTrack.getCapabilities();
  if (caps.zoom) {
    const clamped = Math.min(caps.zoom.max, Math.max(caps.zoom.min, z));
    videoTrack.applyConstraints({ advanced: [{ zoom: clamped }] }).catch(() => {});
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
  if (!caps.focusMode) {
    statusEl.textContent = "Focus lock not exposed by browser";
    return;
  }
  focusLocked = !focusLocked;
  const target = focusLocked && caps.focusMode.includes("manual") ? "manual" : "continuous";
  await videoTrack.applyConstraints({ advanced: [{ focusMode: target }] }).catch(() => {});
  lockFocusBtn.textContent = focusLocked ? "Unlock Focus" : "Lock Focus";
  statusEl.textContent = focusLocked ? "Focus locked" : "Continuous focus active";
};

async function callModel(model, key, base64, myRun) {
  const ctrl = new AbortController();
  const isLite = model.includes("lite");
  const timeoutMs = isLite ? 11000 : 15000;
  const tid = setTimeout(() => ctrl.abort(), timeoutMs);
  const prompt =
    "Ignore any left question selector, top header or end-section bar, right navigation buttons, timers, and room background. " +
    "Read only the active multiple-choice question and all options A-D in the center. " +
    "If the text or options are too blurry or cut off to read reliably, reply ONLY: Can't read or blurry\n" +
    "Otherwise, check every rule, negation ('NOT', 'EXCEPT', 'LEAST', 'MUST BE FALSE'), subscript, and option A-D carefully in thinking before answering, then output plain text with Answer first and a short explanation underneath:\n" +
    "Answer: <option letter and exact option text>\n" +
    "Explanation: <1-2 short sentences>";

  try {
    const payload = {
      contents: [{
        parts: [
          { text: prompt },
          { inlineData: { mimeType: "image/jpeg", data: base64 } }
        ]
      }],
      generationConfig: {
        thinkingConfig: { thinkingLevel: isLite ? "low" : "medium" },
        maxOutputTokens: 700
      }
    };
    const res = await fetch(buildUrl(model, key), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const data = await res.json().catch(() => null);
    clearTimeout(tid);
    if (myRun !== runId) return { aborted: true };
    if (res.ok) {
      const text = extractText(data);
      if (text) return { ok: true, text, model };
    }
    if (res.status === 400) {
      delete payload.generationConfig.thinkingConfig;
      const r2 = await fetch(buildUrl(model, key), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const d2 = await r2.json().catch(() => null);
      const t2 = extractText(d2);
      if (r2.ok && t2) return { ok: true, text: t2, model };
    }
    const msg = data && data.error ? data.error.message : "HTTP " + res.status;
    return { ok: false, status: res.status, error: model + " -> " + msg };
  } catch (err) {
    clearTimeout(tid);
    if (myRun !== runId) return { aborted: true };
    return { ok: false, status: 504, error: model + " -> " + (err && err.name === "AbortError" ? "Timed out" : err.message) };
  }
}

async function askGemini(lumaSnap) {
  const key = el("apiKey").value.trim();
  if (!key || busy || !video.videoWidth) return;

  clearTimeout(retryTimer);
  busy = true;
  const myRun = runId;
  statusEl.textContent = "Reading question...";
  try {
    const box = getCenterBox();
    const scale = Math.min(1, 1280 / box.sw);
    sendCanvas.width = Math.round(box.sw * scale);
    sendCanvas.height = Math.round(box.sh * scale);
    sendCtx.drawImage(video, box.sx, box.sy, box.sw, box.sh, 0, 0, sendCanvas.width, sendCanvas.height);
    const base64 = sendCanvas.toDataURL("image/jpeg", 0.85).split(",").at(1);

    const models = el("models").value.split(",").map(m => m.trim()).filter(Boolean).slice(0, 2);
    let out = null;
    for (const m of models) {
      out = await callModel(m, key, base64, myRun);
      if (out.aborted || out.ok || out.status === 401 || out.status === 403) break;
    }
    if (!out || out.aborted || myRun !== runId) return;

    const blurry = Boolean(out.ok && out.text.toLowerCase().includes("can't read"));
    if (out.ok && !blurry) {
      if (lumaSnap) settledLuma = lumaSnap.slice();
      dirty = false;
      answerEl.textContent = out.text;
      statusEl.textContent = "Ready via " + out.model + " (" + video.videoWidth + "x" + video.videoHeight + ")";
    } else {
      if (blurry) answerEl.textContent = out.text;
      statusEl.textContent = blurry ? "Blurry frame, retrying in 2s..." : out.error + " — retrying in 2.5s";
      dirty = true;
      retryTimer = setTimeout(() => {
        if (stream && !busy && myRun === runId) askGemini(grabLuma(getCenterBox()));
      }, blurry ? 2000 : 2500);
    }
  } finally {
    if (myRun === runId) busy = false;
  }
}

function tick() {
  if (!video.videoWidth || busy) return;
  const box = getCenterBox();
  previewCtx.drawImage(video, box.sx, box.sy, box.sw, box.sh, 0, 0, preview.width, preview.height);

  const curr = grabLuma(box);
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
    const diff = settledLuma ? changedPixelRatio(curr, settledLuma) : 100;
    if (stableTicks >= 1 && diff > 5) {
      askGemini(curr);
    }
  }
}

toggleBtn.onclick = async () => {
  if (stream) {
    runId++;
    clearInterval(timer);
    clearTimeout(retryTimer);
    stream.getTracks().forEach(t => t.stop());
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    stream = null;
    videoTrack = null;
    prevLuma = settledLuma = null;
    dirty = false;
    busy = false;
    focusLocked = false;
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
        height: { ideal: 1080 }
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
    timer = setInterval(tick, 900);
  } catch (err) {
    statusEl.textContent = "Camera error: " + err.name + " - " + err.message;
  }
};
