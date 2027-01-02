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

let stream = null, videoTrack = null, wakeLock = null, checkTimer = null;
let prevLuma = null, settledLuma = null, stableTicks = 0;
let dirty = false, busy = false, focusLocked = false, runId = 0, preferredModel = "";

window.onerror = (msg, _src, line) => {
  statusEl.textContent = "JS error line " + line + ": " + msg;
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const buildUrl = (m, k) =>
  "https://googleapis.com" +
  encodeURIComponent(m) +
  ":generateContent?key=" +
  encodeURIComponent(k);

function extractText(data) {
  const c = data && Array.isArray(data.candidates) ? data.candidates.at(0) : null;
  const p = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : [];
  return p.filter(x => !x.thought).map(x => x.text || "").join("").trim();
}

// Crops an upright 3:4 portrait slice from the center of whatever resolution the sensor gives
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
  const scale = Math.min(1, 1080 / box.sh);
  const w = Math.round(box.sw * scale);
  const h = Math.round(box.sh * scale);
  sendCanvas.width = w;
  sendCanvas.height = h;
  sendCtx.drawImage(video, box.sx, box.sy, box.sw, box.sh, 0, 0, w, h);
  return sendCanvas.toDataURL("image/jpeg", 0.90).split(",").at(1);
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

async function askTwoModels(key, base64, myRun) {
  const raw = el("models").value.split(",").map(m => m.trim()).filter(Boolean).slice(0, 2);
  const list = preferredModel && raw.includes(preferredModel)
    ? [preferredModel].concat(raw.filter(m => m !== preferredModel))
    : raw;
  const prompt = "Ignore any left question selector, top header or end-section bar, right navigation buttons, timers, and room background. Read only the active multiple-choice question and options in the center. For Chemistry, check subscripts, charges, coefficients, and limiting reagent carefully. For Reasoning/Logic, check every rule and negation ('NOT', 'EXCEPT', 'MUST BE FALSE') against options A, B, C, and D before choosing. Reply in plain text with: (1) the option letter and exact option text, and (2) 1-2 short lines showing the calculation or rule check.";

  for (let round = 0; round < 2; round++) {
    for (const model of list) {
      if (myRun !== runId) return null;
      statusEl.textContent = "Solving with " + model + "...";
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 22000);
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
    if (round === 0) {
      statusEl.textContent = "Busy, retrying once in 1.5s...";
      await sleep(1500);
    }
  }
  return { error: "Both models busy; will retry on next change." };
}

async function askGemini() {
  const key = el("apiKey").value.trim();
  if (!key || busy || !video.videoWidth) return;
  busy = true;
  const myRun = runId;
  try {
    const box = getPortraitCrop();
    const base64 = captureFrame(box);
    const result = await askTwoModels(key, base64, myRun);
    if (!result || myRun !== runId) return;
    answerEl.textContent = result.text || result.error;
    statusEl.textContent = result.model
      ? "Ready via " + result.model + " (" + box.sw + "x" + box.sh + ")"
      : "Waiting for next change...";
  } finally {
    busy = false;
  }
}

function checkScreen() {
  if (!video.videoWidth || busy) return;
  const curr = grabLuma(getPortraitCrop());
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
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1280 },
        height: { ideal: 720 }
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
    checkTimer = setInterval(checkScreen, 1500);
  } catch (err) {
    statusEl.textContent = "Camera error: " + err.name + " - " + err.message;
  }
};
