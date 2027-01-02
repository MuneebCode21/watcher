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
const sendCtx = sendCanvas.getContext("2d", { willReadFrequently: true });

statusEl.textContent = "Ready (tap Start)";
window.onerror = (msg, _src, line) => {
  statusEl.textContent = "JS error line " + line + ": " + msg;
};

let stream = null, videoTrack = null, wakeLock = null, checkTimer = null, rafId = null;
let lastPreviewMs = 0, prevLuma = null, settledLuma = null, stableTicks = 0;
let dirty = false, busy = false, focusLocked = false, runId = 0, preferredModel = "";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const buildUrl = (m, k) => [
  "https:", "", "generativelanguage" + ".googleapis" + ".com",
  "v1beta", "models", encodeURIComponent(m) + ":generateContent?key=" + encodeURIComponent(k)
].join("/");

function extractText(data) {
  const c = data && Array.isArray(data.candidates) ? data.candidates.at(0) : null;
  const p = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : [];
  return p.filter(x => !x.thought).map(x => x.text || "").join("").trim();
}

function getCenterBox() {
  const vw = video.videoWidth, vh = video.videoHeight;
  return {
    sx: Math.round(vw * 0.18),
    sy: Math.round(vh * 0.16),
    sw: Math.round(vw * 0.64),
    sh: Math.round(vh * 0.72)
  };
}

function grabLuma(box) {
  diffCtx.drawImage(video, box.sx, box.sy, box.sw, box.sh, 0, 0, 80, 45);
  const d = diffCtx.getImageData(0, 0, 80, 45).data;
  const out = new Uint8Array(3600);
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

async function captureCleanFrame(box) {
  const scale = Math.min(1, 1024 / box.sw);
  const w = Math.round(box.sw * scale);
  const h = Math.round(box.sh * scale);
  sendCanvas.width = w;
  sendCanvas.height = h;
  const frames = 2;
  const accum = new Float32Array(w * h);
  for (let f = 0; f < frames; f++) {
    sendCtx.drawImage(video, box.sx, box.sy, box.sw, box.sh, 0, 0, w, h);
    const d = sendCtx.getImageData(0, 0, w, h).data;
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      accum[p] += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    }
    if (f < frames - 1) await sleep(60);
  }
  const hist = new Uint32Array(256);
  const avg = new Uint8Array(w * h);
  for (let p = 0; p < avg.length; p++) {
    const v = Math.min(255, Math.max(0, Math.round(accum[p] / frames)));
    avg[p] = v;
    hist[v]++;
  }
  let lo = 0, hi = 255, acc = 0;
  const total = avg.length;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= total * 0.02) { lo = i; break; } }
  acc = 0;
  for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= total * 0.02) { hi = i; break; } }
  const span = Math.max(20, hi - lo);
  const img = sendCtx.createImageData(w, h);
  const od = img.data;
  for (let p = 0, i = 0; p < avg.length; p++, i += 4) {
    const v = Math.min(255, Math.max(0, Math.round(((avg[p] - lo) * 255) / span)));
    od[i] = od[i + 1] = od[i + 2] = v;
    od[i + 3] = 255;
  }
  sendCtx.putImageData(img, 0, 0);
  return sendCanvas.toDataURL("image/jpeg", 0.88).split(",").at(1);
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

function drawPreviewLoop(ts) {
  if (!stream) return;
  if (video.videoWidth && !busy && ts - lastPreviewMs >= 250) {
    lastPreviewMs = ts;
    const b = getCenterBox();
    previewCtx.drawImage(video, b.sx, b.sy, b.sw, b.sh, 0, 0, preview.width, preview.height);
  }
  rafId = requestAnimationFrame(drawPreviewLoop);
}

async function requestWithFallback(key, base64, myRun) {
  const raw = el("models").value.split(",").map(m => m.trim()).filter(Boolean);
  const list = preferredModel && raw.includes(preferredModel)
    ? [preferredModel].concat(raw.filter(m => m !== preferredModel))
    : raw;
  const prompt = "Ignore any left question selector, top header or end-section bar, right navigation buttons, timers, and room background. Read only the active multiple-choice question and all options in the center. For Chemistry, verify every subscript, charge, state symbol, coefficient, mole ratio, and limiting reagent before computing. For Reasoning and Logic, list every rule and negation ('NOT', 'EXCEPT', 'LEAST', 'MUST BE FALSE') internally and test options A, B, C, and D one by one to eliminate contradictions. Output plain text with: (1) the option letter and exact option text, and (2) 1-2 short lines showing the exact calculation or rule elimination.";

  for (let round = 0; round < 4; round++) {
    for (const model of list) {
      if (myRun !== runId) return null;
      statusEl.textContent = "Solving with " + model + "...";
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 25000);
      try {
        const payload = {
          contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: "image/jpeg", data: base64 } }] }],
          generationConfig: { thinkingConfig: { thinkingLevel: "high" }, maxOutputTokens: 260 }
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
          if (text) { preferredModel = model; return { text, model }; }
        }
        if (res.status === 400 && payload.generationConfig) {
          payload.generationConfig = { maxOutputTokens: 260 };
          const r2 = await fetch(buildUrl(model, key), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });
          const d2 = await r2.json();
          const t2 = extractText(d2);
          if (r2.ok && t2) { preferredModel = model; return { text: t2, model }; }
        }
        if (res.status >= 400 && res.status <= 403) {
          return { error: data && data.error ? data.error.message : "HTTP " + res.status };
        }
      } catch (_) {
        clearTimeout(tid);
      }
    }
    const wait = Math.min(12000, 1000 * Math.pow(2, round)) + Math.floor(Math.random() * 600);
    statusEl.textContent = "High demand spike, retrying in " + (wait / 1000).toFixed(1) + "s (" + (round + 1) + "/4)...";
    await sleep(wait);
  }
  return { error: "All models busy right now; will retry on next screen change." };
}

async function askGemini() {
  const key = el("apiKey").value.trim();
  if (!key || busy || !video.videoWidth) return;
  busy = true;
  const myRun = runId;
  try {
    statusEl.textContent = "Capturing clean frame...";
    const base64 = await captureCleanFrame(getCenterBox());
    if (myRun !== runId) return;
    const result = await requestWithFallback(key, base64, myRun);
    if (!result || myRun !== runId) return;
    answerEl.textContent = result.text || result.error;
    statusEl.textContent = result.model ? "Ready via " + result.model : "Waiting for next change...";
  } finally {
    busy = false;
  }
}

function checkScreen() {
  if (!video.videoWidth || busy) return;
  const curr = grabLuma(getCenterBox());
  if (!prevLuma) {
    prevLuma = curr;
    settledLuma = curr.slice();
    askGemini();
    return;
  }
  const stepPct = changedPixelRatio(curr, prevLuma);
  prevLuma = curr;
  if (stepPct > 6) {
    dirty = true;
    stableTicks = 0;
    statusEl.textContent = "Screen changing (" + stepPct.toFixed(1) + "%)...";
  } else if (dirty) {
    stableTicks++;
    if (stableTicks >= 1 && changedPixelRatio(curr, settledLuma) > 7) {
      settledLuma = curr.slice();
      dirty = false;
      askGemini();
    }
  }
}

toggleBtn.onclick = async () => {
  if (stream) {
    runId++;
    clearInterval(checkTimer);
    cancelAnimationFrame(rafId);
    stream.getTracks().forEach(t => t.stop());
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    stream = null; videoTrack = null; prevLuma = settledLuma = null;
    dirty = false; focusLocked = false;
    lockFocusBtn.textContent = "Lock Focus";
    toggleBtn.textContent = "Start";
    toggleBtn.classList.remove("stop");
    statusEl.textContent = "Stopped";
    return;
  }
  statusEl.textContent = "Opening camera...";
  try {
stream = await navigator.mediaDevices.getUserMedia({
video: { facingMode: "environment" },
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
rafId = requestAnimationFrame(drawPreviewLoop);
checkTimer = setInterval(checkScreen, 1200);
} catch (err) {
statusEl.textContent = "Camera error: " + err.name + " - " + err.message;
}
};
