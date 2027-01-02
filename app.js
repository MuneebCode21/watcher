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
let activeController = null;
let prevLuma = null, settledLuma = null, stableTicks = 0;
let dirty = false, busy = false, focusLocked = false, runId = 0;
let lastCallMs = 0;

window.onerror = (msg, _src, line) => {
  statusEl.textContent = "JS error line " + line + ": " + msg;
};

const buildStreamUrl = (m, k) => [
  "https:",
  "",
  "generativelanguage" + ".googleapis" + ".com",
  "v1beta",
  "models",
  encodeURIComponent(m) + ":streamGenerateContent?alt=sse&key=" + encodeURIComponent(k)
].join("/");

function extractChunkText(data) {
  const c = data && Array.isArray(data.candidates) ? data.candidates.at(0) : null;
  const p = c && c.content && Array.isArray(c.content.parts) ? c.content.parts : [];
  return p.filter(x => !x.thought).map(x => x.text || "").join("");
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
    if (Math.abs(a[i] - b[i]) > 20) n++;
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

function cancelActiveRequest() {
  runId++;
  clearTimeout(retryTimer);
  if (activeController) {
    activeController.abort();
    activeController = null;
  }
  busy = false;
}

hwZoomInput.oninput = () => {
  const z = parseFloat(hwZoomInput.value);
  hwZoomVal.textContent = z.toFixed(1) + "x";
  applyHardwareZoom(z);
  cancelActiveRequest();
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

async function streamOneRequest(model, key, payload, timeoutMs, myRun) {
  const ctrl = new AbortController();
  activeController = ctrl;
  const tid = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(buildStreamUrl(model, key), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    if (myRun !== runId) {
      clearTimeout(tid);
      return { aborted: true };
    }
    if (!res.ok) {
      const errJson = await res.json().catch(() => null);
      clearTimeout(tid);
      return {
        ok: false,
        status: res.status,
        error: errJson && errJson.error ? errJson.error.message : "HTTP " + res.status
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (myRun !== runId) {
        reader.cancel().catch(() => {});
        clearTimeout(tid);
        return { aborted: true };
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const jsonStr = trimmed.slice(5).trim();
        if (!jsonStr || jsonStr === "[DONE]") continue;
        try {
          const chunk = JSON.parse(jsonStr);
          const piece = extractChunkText(chunk);
          if (piece) {
            fullText += piece;
            answerEl.textContent = fullText.trimStart();
          }
        } catch (_) {}
      }
    }
    if (buffer.trim().startsWith("data:")) {
      const jsonStr = buffer.trim().slice(5).trim();
      if (jsonStr && jsonStr !== "[DONE]") {
        try {
          const piece = extractChunkText(JSON.parse(jsonStr));
          if (piece) fullText += piece;
        } catch (_) {}
      }
    }
    clearTimeout(tid);
    const clean = fullText.trim();
    return clean ? { ok: true, text: clean } : { ok: false, status: 500, error: "Empty response" };
  } catch (_) {
    clearTimeout(tid);
    if (myRun !== runId) return { aborted: true };
    return { ok: false, status: 504, error: "Timeout or network drop" };
  } finally {
    if (activeController === ctrl) activeController = null;
  }
}

async function askTwoModels(key, base64, myRun) {
  const list = el("models").value.split(",").map(m => m.trim()).filter(Boolean).slice(0, 2);
  const prompt =
    "Ignore sidebars, headers, navigation buttons, timers, and background. " +
    "Read only the active multiple-choice question and all options A-D. " +
    "If any key word, number, symbol, or option is blurry, glared, or cut off, output ONLY:\n" +
    "Can't read or blurry\n" +
    "Otherwise, silently check in order: (1) exact goal and any negation ('NOT', 'EXCEPT', 'LEAST', 'FALSE'), " +
    "(2) test A, B, C, and D against every rule or number, (3) confirm the winning option satisfies all rules. " +
    "Then output plain text with Answer first and Explanation below:\n" +
    "Answer: <option letter and exact option text>\n" +
    "Explanation: <1-2 crisp sentences>";

  for (const model of list) {
    if (myRun !== runId) return null;
    statusEl.textContent = "Solving with " + model + "...";
    const isLite = model.includes("lite");
    const timeoutMs = isLite ? 8000 : 12000;
    const payload = {
      contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: "image/jpeg", data: base64 } }] }],
      generationConfig: {
        thinkingConfig: { thinkingLevel: "medium" },
        maxOutputTokens: 750
      }
    };

    let attempt = await streamOneRequest(model, key, payload, timeoutMs, myRun);
    if (attempt.aborted) return null;
    if (attempt.ok) return { ok: true, text: attempt.text, model };

    if (attempt.status === 400) {
      payload.generationConfig = { maxOutputTokens: 750 };
      attempt = await streamOneRequest(model, key, payload, timeoutMs, myRun);
      if (attempt.aborted) return null;
      if (attempt.ok) return { ok: true, text: attempt.text, model };
    }

    if (attempt.status === 400 || attempt.status === 401 || attempt.status === 402 || attempt.status === 403) {
      return { ok: false, fatal: true, error: attempt.error };
    }
  }
  return { ok: false, fatal: false, error: "Temporary spike or timeout; retrying in 2s..." };
}

async function askGemini(candidateLuma) {
  const key = el("apiKey").value.trim();
  if (!key || !video.videoWidth) return;

  const sinceLast = Date.now() - lastCallMs;
  if (lastCallMs > 0 && sinceLast < 800) {
    scheduleRetry(runId, 800 - sinceLast);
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
      dirty = !result.fatal;
      if (!result.fatal) scheduleRetry(myRun, 2000);
    }
  } finally {
    if (myRun === runId) busy = false;
  }
}

function checkScreen() {
  if (!video.videoWidth) return;
  const curr = grabLuma(getPortraitCrop());
  if (!prevLuma) {
    prevLuma = curr;
    askGemini(curr);
    return;
  }
  const stepPct = changedPixelRatio(curr, prevLuma);
  prevLuma = curr;
  if (stepPct > (busy ? 12 : 5)) {
    if (busy) cancelActiveRequest();
    dirty = true;
    stableTicks = 0;


    clearTimeout(retryTimer);
statusEl.textContent = "Screen changing (" + stepPct.toFixed(1) + "%)...";
} else if (dirty && !busy) {
stableTicks++;
const diffFromSettled = settledLuma ? changedPixelRatio(curr, settledLuma) : 100;
if (stableTicks >= 1 && diffFromSettled > 4) {
askGemini(curr);
}
}
}
toggleBtn.onclick = async () => {
if (stream) {
cancelActiveRequest();
clearInterval(checkTimer);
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
checkTimer = setInterval(checkScreen, 700);
} catch (err) {
statusEl.textContent = "Camera error: " + err.name + " - " + err.message;
}
};
