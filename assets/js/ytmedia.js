// Reading videos and pictures in the browser, for the Production Studio.
//
// Claude studies frames, not whole recordings, so they are taken here from the
// owner's own file. That works the same whether the video is then uploaded or
// stays on the PC.

const CELLS = 9, COLS = 3, W = 512, H = 288, MAX_SHEETS = 6, STILLS = 8;
const wait = (el, ok, ms = 15000) => new Promise((yes, no) => {
  const t = setTimeout(() => end(no, new Error("the browser couldn't read this video. An H.264 MP4 works best")), ms);
  const good = () => end(yes), bad = () => end(no, new Error("the browser can't play this kind of video. An H.264 MP4 works best"));
  function end(f, x) { clearTimeout(t); el.removeEventListener(ok, good); el.removeEventListener("error", bad); f(x); }
  el.addEventListener(ok, good); el.addEventListener("error", bad);
});
const jpeg = (canvas, q) => new Promise((yes, no) => canvas.toBlob((b) => (b ? yes(b) : no(new Error("a frame couldn't be saved"))), "image/jpeg", q));
const stamp = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
function sized(w, h) { const c = document.createElement("canvas"); c.width = w; c.height = h; return [c, c.getContext("2d")]; }

/** Sheets of labelled frames across the whole clip, and a few larger stills. */
export async function readClip(file, onProgress = () => {}) {
  const v = document.createElement("video"), url = URL.createObjectURL(file), out = [];
  v.muted = true; v.preload = "auto"; v.playsInline = true;
  try {
    const ready = wait(v, "loadeddata", 30000);
    v.src = url;
    await ready;
    if (!v.videoWidth || !Number.isFinite(v.duration)) throw new Error("the browser couldn't read this video");
    const count = Math.min(CELLS * MAX_SHEETS, Math.max(CELLS, Math.round(v.duration / 4))), every = Math.max(1, Math.floor(count / STILLS));
    const [sheet, g] = sized(W * COLS, H * Math.ceil(CELLS / COLS)), [still, s] = sized(1280, 720);
    let from = 0, stills = 0;
    for (let i = 0; i < count; i++) {
      const at = Math.min(v.duration - 0.05, ((i + 0.5) / count) * v.duration), cell = i % CELLS;
      const seeked = wait(v, "seeked");
      v.currentTime = at;
      await seeked;
      if (!cell) { g.fillStyle = "#000"; g.fillRect(0, 0, sheet.width, sheet.height); from = at; }
      const x = (cell % COLS) * W, y = Math.floor(cell / COLS) * H;
      g.drawImage(v, x, y, W, H);
      g.fillStyle = "rgba(0,0,0,.75)"; g.fillRect(x, y, 74, 26);
      g.fillStyle = "#fff"; g.font = "bold 18px sans-serif"; g.fillText(stamp(at), x + 8, y + 19);
      if (i % every === Math.floor(every / 2) && stills < STILLS) { s.drawImage(v, 0, 0, 1280, 720); stills++; out.push({ kind: "still", name: `${file.name} @ ${at.toFixed(1)}s`, blob: await jpeg(still, 0.82) }); }
      if (cell === CELLS - 1 || i === count - 1) out.push({ kind: "frames", name: `${file.name} ${stamp(from)} to ${stamp(at)}`, blob: await jpeg(sheet, 0.8) });
      onProgress(5 + (i / count) * 60);
    }
    return out;
  } finally { v.removeAttribute("src"); v.load(); URL.revokeObjectURL(url); }
}

async function picture(file) {
  try { return await createImageBitmap(file); } catch { throw new Error("That image couldn't be read."); }
}
/** 1280×720, small enough for the website and in a format YouTube takes too. */
export async function fitThumb(file) {
  const img = await picture(file), [c, g] = sized(1280, 720), k = Math.max(1280 / img.width, 720 / img.height);
  g.imageSmoothingQuality = "high";
  g.drawImage(img, (1280 - img.width * k) / 2, (720 - img.height * k) / 2, img.width * k, img.height * k);
  for (const q of [0.92, 0.88, 0.82, 0.75, 0.66, 0.55, 0.45]) { const b = await jpeg(c, q); if (b.size < 300000) return b; }
  throw new Error("That image couldn't be made small enough.");
}
/** Menu screenshots keep their size as far as they can: their text has to stay readable. */
export async function fitShot(file) {
  const img = await picture(file), k = Math.min(1, 1920 / Math.max(img.width, img.height)), [c, g] = sized(Math.round(img.width * k), Math.round(img.height * k));
  g.imageSmoothingQuality = "high"; g.fillStyle = "#0b0f19"; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  for (const q of [0.94, 0.88, 0.8, 0.7]) { const b = await jpeg(c, q); if (b.size < 1000000) return b; }
  throw new Error("That image couldn't be made small enough.");
}
