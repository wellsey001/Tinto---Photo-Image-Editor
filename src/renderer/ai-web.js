'use strict';
/* AI tools that run inside the page itself, for the Android app (the desktop app runs them in its
   background process instead, see ../cutout.js). Same models, same answers: MODNet finds the person,
   SegFormer finds the sky. transformers.js ships with the app in vendor/transformers/; the models
   download from Hugging Face the first time each one is used, then stay in the phone's cache. */
(function(){
  const native = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  if (!native && !window.TINTO_WEB_AI) return;
  const LIB = new URL('vendor/transformers/transformers.min.js', document.baseURI).href;
  const SEG_MODEL = 'Xenova/modnet', SKY_MODEL = 'Xenova/segformer-b0-finetuned-ade-512-512';
  const UPSCALE = {2: {id:'Xenova/swin2SR-lightweight-x2-64', dtype:'fp32'}, 4: {id:'Xenova/swin2SR-realworld-sr-x4-64-bsrgan-psnr', dtype:'q8'}};
  const listeners = {person: new Set(), sky: new Set(), upscale: new Set(), unblur: new Set()};
  let stopUpscale = false;
  const ready = {}, loading = {};
  let T = null, busy = false;

  async function lib(){
    if (T) return T;
    T = await import(LIB);
    T.env.allowLocalModels = false;
    T.env.useBrowserCache = true;
    // the WebView can't share memory between threads, so onnxruntime runs on one; its files ship with the app
    T.env.backends.onnx.wasm.numThreads = 1;
    T.env.backends.onnx.wasm.wasmPaths = new URL('vendor/transformers/', document.baseURI).href;
    return T;
  }
  function load(id, emit, cls = 'AutoModel', dtype = 'fp32'){
    if (ready[id]) return Promise.resolve(ready[id]);
    if (!loading[id]) loading[id] = (async () => {
      emit({phase:'loading'});
      const T = await lib(), files = {};
      const progress_callback = p => {
        if (p.status !== 'progress' || !p.total) return;
        files[p.file] = [p.loaded, p.total];
        const all = Object.values(files);
        emit({phase:'download', progress: all.reduce((s, f) => s + f[0], 0) / all.reduce((s, f) => s + f[1], 0)});
      };
      const model = await T[cls].from_pretrained(id, {dtype, device:'wasm', progress_callback});
      const processor = await T.AutoProcessor.from_pretrained(id);
      return (ready[id] = {T, model, processor});
    })().finally(() => { delete loading[id]; });
    return loading[id];
  }
  const emitter = kind => p => listeners[kind].forEach(cb => { try { cb(p); } catch {} });
  const image = (T, rgb, w, h) => new T.RawImage(new Uint8ClampedArray(rgb.buffer, rgb.byteOffset, rgb.length), w, h, 3);
  async function exclusive(fn){
    if (busy) throw new Error('Tinto is busy with another picture.');
    busy = true; try { return await fn(); } finally { busy = false; }
  }

  async function removeBackground(rgb, w, h){
    return exclusive(async () => {
      const emit = emitter('person'), {T, model, processor} = await load(SEG_MODEL, emit);
      emit({phase:'working'});
      const {pixel_values} = await processor(image(T, rgb, w, h));
      const {output} = await model({input: pixel_values});
      const mask = await T.RawImage.fromTensor(output[0].mul(255).to('uint8')).resize(w, h);
      return new Uint8Array(mask.data);
    });
  }
  async function skyMask(rgb, w, h){
    return exclusive(async () => {
      const emit = emitter('sky'), {T, model, processor} = await load(SKY_MODEL, emit);
      emit({phase:'working'});
      const {logits} = await model(await processor(image(T, rgb, w, h)));
      const [, C, lh, lw] = logits.dims, d = logits.data, n = lh*lw;
      const labels = model.config.id2label || {};
      const sky = Number(Object.keys(labels).find(k => String(labels[k]).toLowerCase() === 'sky') ?? 2);
      const prob = new Uint8ClampedArray(n);
      for (let i=0; i<n; i++){
        let max = -Infinity; for (let c=0; c<C; c++){ const v = d[c*n + i]; if (v > max) max = v; }
        let sum = 0; for (let c=0; c<C; c++) sum += Math.exp(d[c*n + i] - max);
        prob[i] = 255 * Math.exp(d[sky*n + i] - max) / sum;
      }
      const big = await new T.RawImage(prob, lw, lh, 1).resize(w, h);
      return new Uint8Array(big.data);
    });
  }
  async function upscale(rgb, w, h, f){
    const m = UPSCALE[f]; if (!m) throw new Error('Upscale works at 2x or 4x.');
    return exclusive(async () => {
      const emit = emitter('upscale'), {T, model, processor} = await load(m.id, emit, 'AutoModelForImageToImage', m.dtype);
      stopUpscale = false; emit({phase:'working', progress:0});
      return window.TintoUpscaleTiles(T, model, processor, rgb, w, h, f, emit, () => stopUpscale);
    });
  }
  /* Fix blur (faces): YuNet finds faces, CodeFormer redraws them (see unblur-core.js). These aren't transformers.js
     models, so they run on onnxruntime-web directly (vendor/ort/). The whole-photo sharpen needs several GB of memory,
     too much for a phone, so the Android app offers the faces part only. Models are kept in the WebView's cache. */
  let ortLib = null, stopUnblur = false;
  const sessions = {};
  function loadOrt(){
    if (ortLib) return ortLib;
    ortLib = new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = new URL('vendor/ort/ort.wasm.min.js', document.baseURI).href;
      s.onload = () => { const ort = window.ort; ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = true; /* the AI runs in a worker, so the screen stays responsive */ ort.env.wasm.wasmPaths = new URL('vendor/ort/', document.baseURI).href; res(ort); };
      s.onerror = () => { ortLib = null; rej(new Error('The AI engine is missing from this build.')); };
      document.head.appendChild(s);
    });
    return ortLib;
  }
  async function modelBytes(key, onBytes){
    const m = window.TintoUnblur.MODELS[key], cache = await caches.open('tinto-unblur');
    const hit = await cache.match(m.url);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
    const res = await fetch(m.url);
    if (!res.ok || !res.body) throw new Error(`Couldn’t download ${m.file} (${res.status}).`);
    const total = Number(res.headers.get('content-length')) || m.mb*1e6, reader = res.body.getReader(), parts = [];
    let got = 0;
    for (;;){
      if (stopUnblur){ try { reader.cancel(); } catch {} throw Object.assign(new Error('cancelled'), {cancelled: true}); }
      const {done, value} = await reader.read(); if (done) break;
      parts.push(value); got += value.length; onBytes(key, got, total);
    }
    const all = new Uint8Array(got); let o = 0; for (const p of parts){ all.set(p, o); o += p.length; }
    try { await cache.put(m.url, new Response(all, {headers: {'content-type': 'application/octet-stream'}})); } catch {}
    return all;
  }
  async function unblur(rgb, w, h, opts){
    return exclusive(async () => {
      const emit = emitter('unblur'); stopUnblur = false;
      if (!opts.faces) throw new Error('On the phone, Fix blur works on faces.');
      emit({phase:'loading'});
      const ort = await loadOrt(), need = ['yunet', 'codeformer'], bytes = {}, sizes = {};
      for (const k of need) sizes[k] = window.TintoUnblur.MODELS[k].mb*1e6;
      for (const k of need) if (!sessions[k]){
        const buf = await modelBytes(k, (key, got, total) => {
          bytes[key] = got; sizes[key] = total;
          emit({phase:'download', progress: Object.values(bytes).reduce((a, b) => a + b, 0) / Object.values(sizes).reduce((a, b) => a + b, 0)});
        });
        emit({phase:'loading'});
        sessions[k] = await ort.InferenceSession.create(buf, {executionProviders: ['wasm']});
      }
      const run = async (key, data, dims) => {
        const s = sessions[key], out = await s.run({[s.inputNames[0]]: new ort.Tensor('float32', data, dims)}), r = {};
        for (const k in out) r[k] = {data: out[k].data, dims: out[k].dims};
        return r;
      };
      try {
        const r = await window.TintoUnblur.unblur(run, rgb, w, h, {sharpen: false, faces: true, strength: opts.strength ?? 0.8, onProgress: emit, stop: () => stopUnblur});
        return {rgb: r.rgb, faces: r.faces};
      } finally {
        // the face models take several hundred MB; on a phone that memory is needed for editing (zooming in especially),
        // so let them go. Next time they load again from the phone's cache in a few seconds.
        for (const k of Object.keys(sessions)){ try { await sessions[k].release(); } catch {} delete sessions[k]; }
      }
    });
  }

  const on = kind => cb => { listeners[kind].add(cb); return () => listeners[kind].delete(cb); };
  window.WEB_AI = {removeBackground, onRemoveBgProgress: on('person'), skyMask, onSkyProgress: on('sky'), upscale, cancelUpscale: () => { stopUpscale = true; }, onUpscaleProgress: on('upscale'),
    unblur, cancelUnblur: () => { stopUnblur = true; }, onUnblurProgress: on('unblur'), unblurSharpen: false};
})();
