'use strict';
/* Fix blur: the maths shared by the desktop app (onnxruntime in the background process, see ../cutout.js)
   and the Android app (onnxruntime-web in the page, see ai-web.js). Each side passes in `run`, which runs
   one of the three models and resolves to its outputs as {name: {data, dims}}.

   - Sharpen photo: Restormer (defocus deblurring, MIT licence) over the whole photo in overlapping 512 px tiles.
   - Fix faces: YuNet (MIT) finds every face and its eyes, nose and mouth corners, including small faces at the
     back of a group, by also looking at the photo in zoomed-in pieces. Each face is turned upright into a
     512 px square, CodeFormer (S-Lab licence, non-commercial) redraws it sharp, and it is blended back in
     with a soft oval edge, as strongly as the Strength slider says.
   Pictures go in and out as RGB bytes, w*h*3. */
(function(root){
  const MODELS = {
    yunet:      {file: 'face_detection_yunet_2023mar.onnx', url: 'https://huggingface.co/opencv/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx', mb: 0.2},
    restormer:  {file: 'restormer-defocus-w16.onnx', url: 'https://huggingface.co/levxme/deblur-models/resolve/main/restormer-defocus-w16.onnx', mb: 55},
    codeformer: {file: 'codeformer-w16.onnx', url: 'https://huggingface.co/levxme/deblur-models/resolve/main/codeformer-w16.onnx', mb: 189},
  };
  // where the eyes, nose tip and mouth corners sit in the 512 px face square CodeFormer was trained on
  const FACE_PTS = [[192.98138, 239.94708], [318.90277, 240.1936], [256.63416, 314.01935], [201.26117, 371.41043], [313.08905, 371.15118]];
  const cancelled = () => Object.assign(new Error('cancelled'), {cancelled: true});

  /* ---------- small image helpers on RGB bytes ---------- */
  // sample with bilinear interpolation, edges clamped; result 0..255 floats into out[o..o+2]
  function sample(rgb, w, h, x, y, out, o){
    if (x < 0) x = 0; else if (x > w - 1) x = w - 1;
    if (y < 0) y = 0; else if (y > h - 1) y = h - 1;
    const x0 = x | 0, y0 = y | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), fx = x - x0, fy = y - y0;
    const a = (y0*w + x0)*3, b = (y0*w + x1)*3, c = (y1*w + x0)*3, d = (y1*w + x1)*3;
    for (let k = 0; k < 3; k++){
      const top = rgb[a+k] + (rgb[b+k] - rgb[a+k])*fx, bot = rgb[c+k] + (rgb[d+k] - rgb[c+k])*fx;
      out[o+k] = top + (bot - top)*fy;
    }
  }
  // the similarity transform (scale, turn, move) that best maps points src onto dst
  function similarity(src, dst){
    const n = src.length; let sx = 0, sy = 0, dx = 0, dy = 0;
    for (let i = 0; i < n; i++){ sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]; }
    sx /= n; sy /= n; dx /= n; dy /= n;
    let a = 0, b = 0, den = 0;
    for (let i = 0; i < n; i++){
      const px = src[i][0] - sx, py = src[i][1] - sy, qx = dst[i][0] - dx, qy = dst[i][1] - dy;
      a += px*qx + py*qy; b += px*qy - py*qx; den += px*px + py*py;
    }
    a /= den; b /= den;
    // x' = a*x - b*y + tx ; y' = b*x + a*y + ty
    return {a, b, tx: dx - (a*sx - b*sy), ty: dy - (b*sx + a*sy)};
  }
  const invert = M => { const s = M.a*M.a + M.b*M.b, a = M.a/s, b = -M.b/s; return {a, b, tx: -(a*M.tx - b*M.ty), ty: -(b*M.tx + a*M.ty)}; };
  const apply = (M, x, y) => [M.a*x - M.b*y + M.tx, M.b*x + M.a*y + M.ty];

  /* ---------- finding faces (YuNet) ---------- */
  const DET = 640;
  // look at a square piece of the photo (x0, y0, size) scaled to 640 px; faces come back in photo coordinates
  async function detectIn(run, rgb, w, h, x0, y0, size){
    const s = DET/size, inp = new Float32Array(3*DET*DET), px = new Float32Array(3), plane = DET*DET;
    for (let y = 0; y < DET; y++) for (let x = 0; x < DET; x++){
      const sx = x0 + (x + 0.5)/s - 0.5, sy = y0 + (y + 0.5)/s - 0.5, i = y*DET + x;
      if (sx < -0.5 || sy < -0.5 || sx > w - 0.5 || sy > h - 0.5) continue;    // outside the photo: left black
      sample(rgb, w, h, sx, sy, px, 0);
      inp[i] = px[2]; inp[plane + i] = px[1]; inp[2*plane + i] = px[0];        // YuNet wants BGR, 0..255
    }
    const out = await run('yunet', inp, [1, 3, DET, DET]), faces = [];
    for (const st of [8, 16, 32]){
      const cols = DET/st, cls = out['cls_' + st].data, obj = out['obj_' + st].data, box = out['bbox_' + st].data, kps = out['kps_' + st].data;
      for (let i = 0; i < cls.length; i++){
        const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
        if (score < 0.6) continue;
        const r = Math.floor(i/cols), c = i % cols;
        const cx = (c + box[i*4])*st, cy = (r + box[i*4+1])*st, bw = Math.exp(box[i*4+2])*st, bh = Math.exp(box[i*4+3])*st;
        const pts = [];
        for (let k = 0; k < 5; k++) pts.push([x0 + (kps[i*10 + 2*k] + c)*st/s, y0 + (kps[i*10 + 2*k + 1] + r)*st/s]);
        faces.push({score, x: x0 + (cx - bw/2)/s, y: y0 + (cy - bh/2)/s, w: bw/s, h: bh/s, pts});
      }
    }
    return faces;
  }
  const iou = (a, b) => {
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    const inter = ix*iy; return inter / (a.w*a.h + b.w*b.h - inter);
  };
  async function findFaces(run, rgb, w, h, stop){
    // the whole photo, then overlapping halves and thirds so small faces at the back are big enough to find
    const all = [], long = Math.max(w, h);
    const views = [[0, 0, long]];
    for (const parts of [2, 3]){
      const size = Math.ceil(long/parts*1.35);
      if (size < 200) continue;
      const stepX = Math.max(1, (w - size)/Math.max(1, Math.ceil((w - size)/(size*0.7)))), stepY = Math.max(1, (h - size)/Math.max(1, Math.ceil((h - size)/(size*0.7))));
      for (let y = 0; y <= Math.max(0, h - size) + 0.5; y += stepY) for (let x = 0; x <= Math.max(0, w - size) + 0.5; x += stepX){
        views.push([Math.round(x), Math.round(y), size]);
        if (w <= size) break;
      }
    }
    for (const [x, y, size] of views){
      if (stop()) throw cancelled();
      all.push(...await detectIn(run, rgb, w, h, x, y, size));
    }
    // keep the best of overlapping finds
    all.sort((a, b) => b.score - a.score);
    const keep = [];
    for (const f of all) if (!keep.some(k => iou(k, f) > 0.3)) keep.push(f);
    // a face needs to be at least ~16 px eye to eye to be worth redrawing
    // and has to look like one: sure enough, eyes a sensible distance apart, nose below the eyes and above the mouth
    return keep.filter(f => {
      const [le, re, no, lm, rm] = f.pts, eye = Math.hypot(le[0] - re[0], le[1] - re[1]);
      if (f.score < 0.72 || eye < 12 || eye < f.w*0.22 || eye > f.w*0.75) return false;
      const ex = (re[0] - le[0])/eye, ey = (re[1] - le[1])/eye, down = p => (p[0] - le[0])*-ey + (p[1] - le[1])*ex;   // distance below the eye line
      const mouth = (down(lm) + down(rm))/2;
      return down(no) > eye*0.15 && mouth > down(no) && mouth < eye*1.6;
    });
  }

  /* ---------- redrawing faces (CodeFormer) ---------- */
  async function fixFaces(run, rgb, w, h, {strength = 0.8, onProgress = () => {}, stop = () => false} = {}){
    onProgress({phase: 'working', step: 'faces-find', progress: 0, w, h});
    const faces = await findFaces(run, rgb, w, h, stop);
    const out = new Uint8Array(rgb), F = 512, px = new Float32Array(3);
    const boxes = faces.map(f => [Math.round(f.x), Math.round(f.y), Math.round(f.w), Math.round(f.h)]);   // so the app can show which face it's on
    for (let n = 0; n < faces.length; n++){
      if (stop()) throw cancelled();
      onProgress({phase: 'working', step: 'faces', done: n, total: faces.length, progress: n/faces.length, boxes, current: n, w, h});
      const M = similarity(faces[n].pts, FACE_PTS), Mi = invert(M);
      // the face, upright, in a 512 square, as -1..1
      const inp = new Float32Array(3*F*F), plane = F*F;
      for (let y = 0; y < F; y++) for (let x = 0; x < F; x++){
        const [sx, sy] = apply(Mi, x, y); sample(rgb, w, h, sx, sy, px, 0);
        const i = y*F + x; inp[i] = px[0]/127.5 - 1; inp[plane + i] = px[1]/127.5 - 1; inp[2*plane + i] = px[2]/127.5 - 1;
      }
      const res = await run('codeformer', inp, [1, 3, F, F]), o = res[Object.keys(res)[0]].data;
      // back into the photo, only inside the face's box, with a soft oval edge
      const corners = [[0, 0], [F, 0], [0, F], [F, F]].map(([x, y]) => apply(Mi, x, y));
      const bx0 = Math.max(0, Math.floor(Math.min(...corners.map(c => c[0])))), bx1 = Math.min(w - 1, Math.ceil(Math.max(...corners.map(c => c[0]))));
      const by0 = Math.max(0, Math.floor(Math.min(...corners.map(c => c[1])))), by1 = Math.min(h - 1, Math.ceil(Math.max(...corners.map(c => c[1]))));
      for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++){
        const [fx, fy] = apply(M, x, y);
        if (fx < 0 || fy < 0 || fx > F - 1 || fy > F - 1) continue;
        const ex = (fx - 256)/196, ey = (fy - 282)/236, r = Math.sqrt(ex*ex + ey*ey);
        if (r >= 1) continue;
        const soft = r < 0.72 ? 1 : 1 - (r - 0.72)/0.28, m = soft*soft*(3 - 2*soft)*strength;
        const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(F - 1, x0 + 1), y1 = Math.min(F - 1, y0 + 1), ax = fx - x0, ay = fy - y0, q = (y*w + x)*3;
        for (let k = 0; k < 3; k++){
          const P = o.subarray ? o : o, base = k*plane;
          const t = P[base + y0*F + x0] + (P[base + y0*F + x1] - P[base + y0*F + x0])*ax, b = P[base + y1*F + x0] + (P[base + y1*F + x1] - P[base + y1*F + x0])*ax;
          const v = Math.max(0, Math.min(255, ((t + (b - t)*ay) + 1)*127.5));
          out[q+k] = Math.round(out[q+k] + (v - out[q+k])*m);
        }
      }
    }
    onProgress({phase: 'working', step: 'faces', done: faces.length, total: faces.length, progress: 1, boxes, current: -1, w, h});
    return {rgb: out, faces: faces.length};
  }

  /* ---------- sharpening the whole photo (Restormer) ---------- */
  const TILE = 512, OVERLAP = 64;
  function tilePlan(w, h){
    const pos = (len) => { if (len <= TILE) return [0]; const out = [], step = TILE - OVERLAP; for (let p = 0; p < len - TILE; p += step) out.push(p); out.push(len - TILE); return out; };
    const xs = pos(w), ys = pos(h), list = [];
    for (const y of ys) for (const x of xs) list.push([x, y]);
    return list;
  }
  async function sharpen(run, rgb, w, h, {onProgress = () => {}, stop = () => false} = {}){
    const tiles = tilePlan(w, h), acc = new Float32Array(w*h*3), wsum = new Float32Array(w*h), plane = TILE*TILE;
    const ramp = i => Math.min(1, (Math.min(i, TILE - 1 - i) + 1)/OVERLAP);
    for (let t = 0; t < tiles.length; t++){
      if (stop()) throw cancelled();
      const [x0, y0] = tiles[t], inp = new Float32Array(3*plane);
      onProgress({phase: 'working', step: 'sharpen', done: t, total: tiles.length, progress: t/tiles.length, tile: [x0, y0, Math.min(TILE, w - x0), Math.min(TILE, h - y0)], w, h});
      // a photo smaller than a tile is padded by repeating its edge
      for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++){
        const sx = Math.min(w - 1, x0 + x), sy = Math.min(h - 1, y0 + y), q = (sy*w + sx)*3, i = y*TILE + x;
        inp[i] = rgb[q]/255; inp[plane + i] = rgb[q+1]/255; inp[2*plane + i] = rgb[q+2]/255;
      }
      const res = await run('restormer', inp, [1, 3, TILE, TILE]), o = res[Object.keys(res)[0]].data;
      for (let y = 0; y < TILE && y0 + y < h; y++) for (let x = 0; x < TILE && x0 + x < w; x++){
        const wt = (w > TILE ? ramp(x) : 1)*(h > TILE ? ramp(y) : 1), p = (y0 + y)*w + x0 + x, i = y*TILE + x;
        acc[p*3] += o[i]*wt; acc[p*3+1] += o[plane + i]*wt; acc[p*3+2] += o[2*plane + i]*wt; wsum[p] += wt;
      }
    }
    const out = new Uint8Array(w*h*3);
    for (let p = 0; p < w*h; p++){ const s = wsum[p] || 1; for (let k = 0; k < 3; k++) out[p*3+k] = Math.max(0, Math.min(255, Math.round(acc[p*3+k]/s*255))); }
    onProgress({phase: 'working', step: 'sharpen', done: tiles.length, total: tiles.length, progress: 1});
    return out;
  }

  /** The whole job. opts: {sharpen: bool, faces: bool, strength: 0..1, onProgress, stop}. Resolves to {rgb, faces}. */
  async function unblur(run, rgb, w, h, opts = {}){
    let img = rgb, faces = 0;
    if (opts.sharpen) img = await sharpen(run, img, w, h, opts);
    if (opts.faces){ const r = await fixFaces(run, img, w, h, opts); img = r.rgb; faces = r.faces; }
    return {rgb: img, faces};
  }
  const tilesFor = (w, h) => tilePlan(w, h).length;

  const api = {MODELS, unblur, sharpen, fixFaces, findFaces, tilesFor};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TintoUnblur = api;
})(typeof self !== 'undefined' ? self : this);
