'use strict';

// Background removal for custom stickers: MODNet portrait matting (the same model Snippy uses),
// running locally through transformers.js. The model (about 25 MB) downloads the first time it's
// used and is cached in the app data folder after that. Free of Electron, so the build can test it.

const SEG_MODEL = 'Xenova/modnet';
// Sky finding: SegFormer trained on ADE20K (150 kinds of things, "sky" among them), about 15 MB.
const SKY_MODEL = 'Xenova/segformer-b0-finetuned-ade-512-512';
// AI upscale (Swin2SR): a small, quick model for 2x (8 MB) and a "real-world" one for 4x, made for photos
// with noise and JPEG blockiness (21 MB, 8-bit).
const UPSCALE_MODELS = {
  2: { id: 'Xenova/swin2SR-lightweight-x2-64', dtype: 'fp32' },
  4: { id: 'Xenova/swin2SR-realworld-sr-x4-64-bsrgan-psnr', dtype: 'q8' },
};
const { upscaleTiles } = require('./renderer/upscale-tiles.js');
// Fix blur: Restormer (whole photo), YuNet (finds faces) and CodeFormer (redraws faces), run with onnxruntime directly.
const UNBLUR = require('./renderer/unblur-core.js');
const fs = require('fs'), path = require('path'), os = require('os');

function createCutout({ cacheDir } = {}) {
  const ready = {}, loading = {};

  function load(id, onProgress, { cls = 'AutoModel', dtype = 'fp32' } = {}) {
    if (ready[id]) return Promise.resolve(ready[id]);
    if (!loading[id]) {
      loading[id] = (async () => {
        onProgress({ phase: 'loading' });
        const T = await import('@huggingface/transformers');
        if (cacheDir) T.env.cacheDir = cacheDir;
        T.env.allowLocalModels = false;
        // One combined download percentage across the model's files.
        const files = {};
        const progress_callback = (p) => {
          if (p.status !== 'progress' || !p.total) return;
          files[p.file] = [p.loaded, p.total];
          const all = Object.values(files);
          onProgress({ phase: 'download', progress: all.reduce((s, f) => s + f[0], 0) / all.reduce((s, f) => s + f[1], 0) });
        };
        const model = await T[cls].from_pretrained(id, { dtype, progress_callback });
        const processor = await T.AutoProcessor.from_pretrained(id);
        ready[id] = { T, model, processor };
        return ready[id];
      })().finally(() => { delete loading[id]; });
    }
    return loading[id];
  }

  /** RGB bytes (w*h*3) in, the photo f times larger (2 or 4) out, as RGB bytes. */
  let stopUpscale = false;
  async function upscale(rgb, w, h, f, onProgress = () => {}) {
    const m = UPSCALE_MODELS[f]; if (!m) throw new Error('Upscale works at 2x or 4x.');
    const { T, model, processor } = await load(m.id, onProgress, { cls: 'AutoModelForImageToImage', dtype: m.dtype });
    stopUpscale = false;
    onProgress({ phase: 'working', progress: 0 });
    return upscaleTiles(T, model, processor, rgb, w, h, f, onProgress, () => stopUpscale);
  }
  function cancelUpscale() { stopUpscale = true; }

  /** RGB bytes (w*h*3) in, a 0-255 mask of where the sky is (w*h) out; all zeros if there's no sky. */
  async function skyMaskFor(rgb, w, h, onProgress = () => {}) {
    const { T, model, processor } = await load(SKY_MODEL, onProgress);
    onProgress({ phase: 'working' });
    const image = new T.RawImage(new Uint8ClampedArray(rgb.buffer, rgb.byteOffset, rgb.length), w, h, 3);
    const inputs = await processor(image);
    const { logits } = await model(inputs);
    const [, C, lh, lw] = logits.dims, d = logits.data, n = lh * lw;
    const labels = model.config.id2label || {};
    const sky = Number(Object.keys(labels).find(k => String(labels[k]).toLowerCase() === 'sky') ?? 2);
    // the chance each spot is sky (a softmax over the 150 kinds), as 0-255
    const prob = new Uint8ClampedArray(n);
    for (let i = 0; i < n; i++) {
      let max = -Infinity;
      for (let c = 0; c < C; c++) { const v = d[c * n + i]; if (v > max) max = v; }
      let sum = 0;
      for (let c = 0; c < C; c++) sum += Math.exp(d[c * n + i] - max);
      prob[i] = 255 * Math.exp(d[sky * n + i] - max) / sum;
    }
    const big = await new T.RawImage(prob, lw, lh, 1).resize(w, h);
    return new Uint8Array(big.data);
  }

  /** RGB bytes (w*h*3) in, a 0-255 mask of the subject (w*h) out. */
  async function maskFor(rgb, w, h, onProgress = () => {}) {
    const { T, model, processor } = await load(SEG_MODEL, onProgress);
    onProgress({ phase: 'working' });
    const image = new T.RawImage(new Uint8ClampedArray(rgb.buffer, rgb.byteOffset, rgb.length), w, h, 3);
    const { pixel_values } = await processor(image);
    const { output } = await model({ input: pixel_values });
    const mask = await T.RawImage.fromTensor(output[0].mul(255).to('uint8')).resize(w, h);
    return new Uint8Array(mask.data);
  }

  /* ---------- Fix blur ---------- */
  const modelDir = path.join(cacheDir || os.tmpdir(), 'tinto-unblur');
  const sessions = {};
  let stopUnblur = false;
  // download a model the first time (to a .part file, renamed when complete), reporting bytes as they arrive
  async function fetchModel(key, onBytes){
    const m = UNBLUR.MODELS[key], file = path.join(modelDir, m.file);
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return file;
    fs.mkdirSync(modelDir, { recursive: true });
    const res = await fetch(m.url);
    if (!res.ok || !res.body) throw new Error(`Couldn’t download ${m.file} (${res.status}).`);
    const total = Number(res.headers.get('content-length')) || m.mb * 1e6, part = file + '.part', out = fs.createWriteStream(part);
    let got = 0;
    try {
      for await (const chunk of res.body){
        if (stopUnblur) throw Object.assign(new Error('cancelled'), { cancelled: true });
        got += chunk.length; onBytes(key, got, total);
        if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
      }
      await new Promise((r, j) => out.end(e => e ? j(e) : r()));
      fs.renameSync(part, file);
    } catch (e){ out.destroy(); try { fs.unlinkSync(part); } catch {} throw e; }
    return file;
  }
  async function session(key){
    if (!sessions[key]){
      const ort = require('onnxruntime-node');
      // Restormer works on big tiles; without the memory pool it gives its memory back between tiles
      const opts = key === 'restormer' ? { enableCpuMemArena: false, enableMemPattern: false } : {};
      sessions[key] = await ort.InferenceSession.create(path.join(modelDir, UNBLUR.MODELS[key].file), opts);
    }
    return sessions[key];
  }
  async function unblur(rgb, w, h, opts, onProgress = () => {}){
    stopUnblur = false;
    const need = ['yunet', 'codeformer', 'restormer'].filter(k => k === 'restormer' ? opts.sharpen : opts.faces);
    // one download percentage across the models that aren't here yet
    const bytes = {}, sizes = {};
    for (const k of need) sizes[k] = UNBLUR.MODELS[k].mb * 1e6;
    onProgress({ phase: 'loading' });
    for (const k of need){
      await fetchModel(k, (key, got, total) => {
        bytes[key] = got; sizes[key] = total;
        const t = Object.values(sizes).reduce((a, b) => a + b, 0), g = Object.values(bytes).reduce((a, b) => a + b, 0);
        onProgress({ phase: 'download', progress: g / t });
      });
    }
    const ort = require('onnxruntime-node');
    const run = async (key, data, dims) => {
      const s = await session(key), out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', data, dims) }), r = {};
      for (const k in out) r[k] = { data: out[k].data, dims: out[k].dims };
      return r;
    };
    try {
      const r = await UNBLUR.unblur(run, rgb, w, h, { sharpen: !!opts.sharpen, faces: !!opts.faces, strength: opts.strength ?? 0.8, onProgress, stop: () => stopUnblur });
      return { rgb: r.rgb, faces: r.faces };
    } finally {
      // Restormer holds a lot of memory; let it go until next time
      if (sessions.restormer){ try { await sessions.restormer.release(); } catch {} delete sessions.restormer; }
    }
  }
  function cancelUnblur() { stopUnblur = true; }

  return { maskFor, skyMaskFor, upscale, cancelUpscale, unblur, cancelUnblur };
}

module.exports = { createCutout, SEG_MODEL, SKY_MODEL, UPSCALE_MODELS };
