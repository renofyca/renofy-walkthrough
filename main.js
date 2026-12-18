(function () {
  "use strict";
  window.__walkBooted = true;

  /* Fallback-video ladder: the first format the browser can actually
     play wins — AV1 (smallest file) → HEVC (Apple / modern Chrome) →
     H.264 1080, the universal floor that plays on every device.
     Probed with canPlayType before anything downloads, so a visitor
     only ever fetches the one file their browser picked. (An H.264
     3840 encode also exists, but at ~120 MB it exceeds the 100 MB
     per-file limit of the Pages host, so the ladder goes straight
     from HEVC to the 1080 floor.) */
  var VIDEO_AV1 = "assets/walkthrough-av1-3840.mp4?v=2";
  var VIDEO_HEVC = "assets/walkthrough-hevc-3840.mp4?v=2";
  var VIDEO_H264_1080 = "assets/walkthrough-h264-1080.mp4?v=2";
  function pickVideoURL() {
    var probe = document.createElement("video");
    if (!probe.canPlayType) return VIDEO_H264_1080;
    try {
      if (probe.canPlayType('video/mp4; codecs="av01.0.08M.08"')) return VIDEO_AV1;
      if (probe.canPlayType('video/mp4; codecs="hvc1.1.6.L150.B0"')) return VIDEO_HEVC;
    } catch (e) { /* fall through to the floor */ }
    return VIDEO_H264_1080;
  }
  var VIDEO_URL = pickVideoURL();
  var video = document.getElementById("walkVideo");
  var canvas = document.getElementById("walkCanvas");
  var ctx = canvas.getContext("2d", { desynchronized: true });
  var walk = document.getElementById("walk");
  var stage = walk.querySelector(".walk-stage");
  var steps = Array.prototype.slice.call(document.querySelectorAll(".step"));
  var counter = document.getElementById("walkCounter");
  var progressFill = document.getElementById("progressFill");
  var loader = document.getElementById("loader");
  var loaderFill = document.getElementById("loaderFill");
  var loaderPct = document.getElementById("loaderPct");
  var loaderSub = loader.querySelector(".loader-sub");

  var STEP_COUNT = steps.length;

  /* Frame-scrub path (primary): the walkthrough video pre-extracted to
     image frames (12 fps, 1920x1080, same footage — a video ladder in
     several codecs stays on the page as the fallback). Scrubbing then
     costs one drawImage of a decoded image per position: no decoder
     seeks at all. */
  var FRAME_FPS = 12, FRAME_COUNT = 840, FRAME_W = 1920, FRAME_H = 1080;
  var FRAME_VER = "5";     // bump when the frame files are re-extracted
  var FRAME_DIR = "assets/frames/";
  var usePortraitSet = false;
  /* Frame format: the set now exists as AVIF (about half the bytes of
     the WebP set at the same quality). A one-pixel AVIF probe image
     decides at runtime; browsers without AVIF (Safari < 16.4 etc.)
     transparently keep loading the WebP set. */
  var FRAME_EXT = "webp";
  var AVIF_PROBE = "data:image/avif;base64,AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAbAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAABAAAAAQAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAjbWRhdAoKAAAAAq//jV8wCDINEADMAhBAggIAAAgBbg==";
  var EARLY_FRAMES = 36;   // give-up threshold if frames cannot load
  /* Anchor-first loading: one anchor frame per second of tour (every
     ANCHOR_STEP-th frame) is fetched before everything else, so the
     WHOLE tour becomes scrubbable almost immediately; the remaining
     frames then fill in around the viewer's position. */
  var ANCHOR_STEP = 12;
  var ANCHORS = [];
  function buildAnchors() {
    ANCHORS = [];
    for (var ai = 0; ai < FRAME_COUNT; ai += ANCHOR_STEP) ANCHORS.push(ai);
  }
  buildAnchors();
  var frames = new Array(FRAME_COUNT);
  var frameState = new Uint8Array(FRAME_COUNT); // 0 pending, 1 ok, 2 failed
  var frameRequested = new Uint8Array(FRAME_COUNT);
  var anchorsAttempted = 0, anchorsOK = 0;
  var framesAttempted = 0, framesOK = 0;
  var framesActive = false, framesGaveUp = false, drawnFrame = -1;
  var drawnKey = ""; // composite paint key incl. blend step (drawFrame)
  var scrollDir = 1;        // last observed scrub direction (+1 forward)
  var currentFrameIdx = 0;  // lookahead origin for the fill-in order
  /* Tier 2 (quality): a second frame set at 3840x2160 (AVIF only),
     loaded when the display can actually show the extra detail and
     the connection is not save-data / slow. While a tier-2 frame is
     in flight its tier-1 twin is what paints, so the tour is never
     blank — the frame sharpens in place when the 3840 version lands.

     Smoothness rework (Dec 18, owner: "still not smooth, getting
     stuck" on a 4K desktop): the old tier 2 downloaded and decoded
     ALL 840 3840 frames (~246 MB) and painted temporal blends on a
     3840x2160 canvas. 840 decoded 3840 bitmaps are ~28 GB — no
     browser keeps them resident, so it purged decoded data and
     drawImage re-decoded AVIF synchronously mid-scroll: the sticking.
     The blend also cost two 8.3 MP draws per sub-step. Now: the
     canvas backing caps at 2560x1440 (still well above tier 1, so
     the 4K screen keeps the sharpness gain; blend cost drops ~56%),
     tier-2 frames are decoded once into 2560-wide ImageBitmaps, and
     only a window around the viewer is held — far bitmaps are closed
     and re-fetched (from HTTP cache) if the viewer returns, with the
     tier-1 twin painting meanwhile. Phones and smaller screens keep
     exactly the tier-1 behaviour. */
  var hiMode = false;
  var hiStarted = false;
  var hiFrames = new Array(FRAME_COUNT);
  var hiState = new Uint8Array(FRAME_COUNT); // 0 pending, 1 ok, 2 failed
  var hiRequested = new Uint8Array(FRAME_COUNT);

  var duration = FRAME_COUNT / FRAME_FPS; // 70 s; video metadata agrees
  var shownTime = 0;
  var lastSeek = -1;   // last time value handed to the decoder
  var needsDraw = true; // canvas only needs repainting when the frame changes
  var rafId = null;
  var inView = false;
  var displayStep = -1;
  var loaderDone = false;
  var videoReady = false;
  var posterImg = null;
  var posterReady = false;

  /* ---------------- Loader ---------------- */
  function setLoader(p) {
    var pct = Math.round(Math.max(0, Math.min(1, p)) * 100);
    loaderFill.style.width = pct + "%";
    loaderPct.textContent = pct + "%";
  }
  function hideLoader() {
    if (loaderDone) return;
    loaderDone = true;
    setLoader(1);
    setTimeout(function () {
      loader.classList.add("done");
      setTimeout(function () { if (loader.parentNode) loader.remove(); }, 800);
    }, 150);
  }

  /* ---------------- Canvas ----------------
     The backing store is pinned to the frames' native 1920x1080 (1:1
     with the source frames). Scaling it by devicePixelRatio instead
     (up to 5120x2880 on a desktop) made every presented frame cost a
     ~14.7 MP paint — the paint cost behind the old desktop judder.
     CSS already stretches the canvas to fill the stage; drawCover
     picks the source region using the STAGE's aspect ratio, so that
     CSS stretch is uniform (no distortion) and the framing/cropping
     matches a full-resolution cover draw exactly. */
  var VIEW_W = 1920, VIEW_H = 1080;
  var stageAspect = 16 / 9;
  function sizeCanvas() {
    // Aspect comes from the CANVAS element's own box, not the stage:
    // in portrait the canvas is a centred 16:9 box (see styles.css), so
    // the cover math draws the full frame; on landscape/desktop the
    // canvas fills the stage and this is identical to the stage aspect.
    var cr = canvas.getBoundingClientRect();
    var r = stage.getBoundingClientRect();
    if (cr.width > 0 && cr.height > 0) stageAspect = cr.width / cr.height;
    else if (r.width > 0 && r.height > 0) stageAspect = r.width / r.height;
    if (canvas.width !== VIEW_W || canvas.height !== VIEW_H) {
      canvas.width = VIEW_W;
      canvas.height = VIEW_H;
    }
    drawnFrame = -1; drawnKey = ""; // aspect may have changed: force a repaint
    drawCurrent();
  }
  window.addEventListener("resize", sizeCanvas);

  function drawCover(img, iw, ih) {
    var cw = canvas.width, ch = canvas.height;
    if (!iw || !ih || !cw || !ch) return;
    // Cover-fit against a virtual viewport with the stage's aspect
    // (stageAspect wide, 1 tall): the centred visible source region
    // fills the whole native-res buffer.
    var s = Math.max(stageAspect / iw, 1 / ih);
    var sw = stageAspect / s, sh = 1 / s;
    ctx.drawImage(img, (iw - sw) / 2, (ih - sh) / 2, sw, sh, 0, 0, cw, ch);
  }
  function frameIndexFor(t) {
    var fi = Math.round(t * FRAME_FPS);
    return Math.max(0, Math.min(FRAME_COUNT - 1, fi));
  }
  // Resolve the paintable frame nearest an index, preferring the side
  // the viewer is moving toward. Anchors span the whole tour from the
  // start, so a near frame exists at any position long before fill-in
  // completes. In tier-2 mode the exact 3840 frame wins when present,
  // its 1080 twin otherwise. Returns {idx, hi} or null.
  function pickLoaded(fi) {
    if (!hiMode) {
      if (frameState[fi] === 1) return { idx: fi, hi: false };
      for (var d0 = 1; d0 < FRAME_COUNT; d0++) {
        var fwd0 = fi + d0 * scrollDir, back0 = fi - d0 * scrollDir;
        if (fwd0 >= 0 && fwd0 < FRAME_COUNT && frameState[fwd0] === 1) return { idx: fwd0, hi: false };
        if (back0 >= 0 && back0 < FRAME_COUNT && frameState[back0] === 1) return { idx: back0, hi: false };
        if (fi + d0 >= FRAME_COUNT && fi - d0 < 0) break;
      }
      return null;
    }
    if (hiState[fi] === 1) return { idx: fi, hi: true };
    if (frameState[fi] === 1) return { idx: fi, hi: false };
    for (var d = 1; d < FRAME_COUNT; d++) {
      var cands = [fi + d * scrollDir, fi - d * scrollDir];
      for (var ci = 0; ci < 2; ci++) {
        var x = cands[ci];
        if (x < 0 || x >= FRAME_COUNT) continue;
        if (hiState[x] === 1) return { idx: x, hi: true };
        if (frameState[x] === 1) return { idx: x, hi: false };
      }
      if (fi + d >= FRAME_COUNT && fi - d < 0) break;
    }
    return null;
  }
  function paintPick(p) {
    if (p.hi) {
      var hf = hiFrames[p.idx];
      drawCover(hf, hf.naturalWidth || hf.width || 3840, hf.naturalHeight || hf.height || 2160);
    } else drawCover(frames[p.idx], FRAME_W, FRAME_H);
  }
  var lastPaintPos = -1;
  function drawFrame() {
    // Temporal blend. The stored frames are 12 per second, so painting
    // only the single nearest one makes scrolling visibly step from
    // frame to frame — the "frame by frame" judder. Instead, the eased
    // position's fractional part crossfades the two bracketing frames:
    // the base frame paints fully, the next frame paints over it at
    // fractional alpha (12 sub-steps). In-between positions become
    // continuous blends and the stepping disappears. Blending applies
    // only between the two EXACT bracketing frames (a substitute would
    // smear), and only at low paint-to-paint speeds (during a fast
    // sweep, motion masks the steps and the second draw is skipped).
    var pos = shownTime * FRAME_FPS;
    var i0 = Math.floor(pos);
    if (i0 < 0) i0 = 0;
    if (i0 > FRAME_COUNT - 1) i0 = FRAME_COUNT - 1;
    var frac = pos - i0;
    var p0 = pickLoaded(i0);
    if (!p0) return;
    // Never leap to a far-away frame mid-scroll: if the nearest loaded
    // frame is more than ~2 s of tour away and something is already on
    // screen, hold the current picture until fill-in closes the gap.
    if (drawnFrame >= 0 && Math.abs(p0.idx - i0) > 24) return;
    var p1 = null, aStep = 0;
    var slowEnough = lastPaintPos < 0 || Math.abs(pos - lastPaintPos) <= 1.5;
    if (slowEnough && frac > 0.02 && i0 + 1 < FRAME_COUNT && p0.idx === i0) {
      var exact1 = null;
      if (hiMode) {
        if (hiState[i0 + 1] === 1) exact1 = { idx: i0 + 1, hi: true };
        else if (frameState[i0 + 1] === 1) exact1 = { idx: i0 + 1, hi: false };
      } else if (frameState[i0 + 1] === 1) exact1 = { idx: i0 + 1, hi: false };
      if (exact1) { p1 = exact1; aStep = Math.round(frac * 12); }
    }
    var key = (p0.idx * 2 + (p0.hi ? 1 : 0)) + "|" + (p1 ? (p1.idx * 2 + (p1.hi ? 1 : 0)) : -1) + "|" + aStep;
    if (key === drawnKey) return;
    drawnKey = key;
    drawnFrame = p0.idx * 2 + (p0.hi ? 1 : 0);
    lastPaintPos = pos;
    paintPick(p0);
    if (p1 && aStep > 0) {
      ctx.save();
      ctx.globalAlpha = aStep / 12;
      paintPick(p1);
      ctx.restore();
    }
  }
  function drawCurrent() {
    if (framesActive) { drawFrame(); return; }
    if (videoReady && video.readyState >= 2 && video.videoWidth) {
      drawCover(video, video.videoWidth, video.videoHeight);
    } else if (posterReady) {
      drawCover(posterImg, posterImg.naturalWidth, posterImg.naturalHeight);
    }
  }

  // Poster paints the stage while the video downloads.
  posterImg = new Image();
  posterImg.onload = function () { posterReady = true; drawCurrent(); };
  posterImg.src = "assets/poster.jpg";
  sizeCanvas();

  /* ---------------- Video loading ----------------
     Fetch the file with a streaming reader so the loader shows true
     byte-level progress on every browser (iOS webviews don't report
     <video> buffered progress reliably). Then hand the completed blob
     to the video element: full-range scrubbing with zero network lag. */
  function attachVideo(src, isBlob) {
    video.src = src;
    video.load();
    if (isBlob) {
      // Watchdog: if the blob source never becomes playable (some
      // webviews are picky), fall back to streaming the file directly.
      setTimeout(function () {
        if (!videoReady) attachVideo(VIDEO_URL, false);
      }, 6000);
    }
  }
  function fallbackDirect() {
    if (loaderSub) loaderSub.textContent = "Loading the walkthrough";
    attachVideo(VIDEO_URL, false);
    video.addEventListener("canplay", hideLoader);
    setTimeout(hideLoader, 9000);
  }
  function fetchWithProgress() {
    if (!window.fetch || !window.ReadableStream || !window.Response) {
      fallbackDirect();
      return;
    }
    fetch(VIDEO_URL).then(function (res) {
      if (!res.ok || !res.body || !res.headers.get("content-length")) {
        fallbackDirect();
        return null;
      }
      var total = parseInt(res.headers.get("content-length"), 10);
      var received = 0;
      var chunks = [];
      var reader = res.body.getReader();
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            var blob = new Blob(chunks, { type: "video/mp4" });
            attachVideo(URL.createObjectURL(blob), true);
            return;
          }
          chunks.push(r.value);
          received += r.value.length;
          setLoader(received / total);
          return pump();
        });
      }
      return pump();
    }).catch(function () { fallbackDirect(); });
  }

  function onMeta() {
    if (video.duration && isFinite(video.duration)) {
      duration = video.duration;
    }
  }
  if (video.readyState >= 1) onMeta();
  video.addEventListener("loadedmetadata", onMeta);
  video.addEventListener("loadeddata", function () {
    videoReady = true;
    drawCurrent();
  });
  video.addEventListener("canplay", function () {
    videoReady = true;
    drawCurrent();
    hideLoader();
  });
  video.addEventListener("seeked", function () {
    if (videoReady) { needsDraw = true; drawCurrent(); }
  });

  /* ---------------- Frame loading ----------------
     Anchor-first: the pool first fetches the anchor frames (one per
     second, spanning the whole tour), and the frame path goes live as
     soon as the anchors are essentially in. Fill-in then proceeds
     relative to the viewer: frames ahead of the current position in
     the current scroll direction are fetched first, so the loader
     races ahead of the scrub instead of trailing it. Every settled
     frame counts toward the loader, so the percentage stays honest.
     If frames essentially cannot load at all, fall back to the
     original video path wholesale. */
  function frameURL(i) { return FRAME_DIR + "f" + ("0000" + i).slice(-4) + "." + FRAME_EXT + "?v=" + FRAME_VER; }
  function startVideoFallback() {
    if (framesGaveUp) return;
    framesGaveUp = true;
    framesActive = false;
    setLoader(0);
    fetchWithProgress();
  }
  function frameSettled(i, ok) {
    frameState[i] = ok ? 1 : 2;
    framesAttempted++;
    if (ok) framesOK++;
    if (i % ANCHOR_STEP === 0) { anchorsAttempted++; if (ok) anchorsOK++; }
    if (!framesGaveUp) {
      setLoader(framesAttempted / FRAME_COUNT);
      if (!framesActive && anchorsAttempted >= ANCHORS.length && anchorsOK >= ANCHORS.length * 0.8) framesActive = true;
      if (!framesActive && framesOK >= EARLY_FRAMES) framesActive = true;
      // The tour is usable the moment the anchors are in — release the
      // loader then, NOT when all 840 frames have arrived. (The old
      // behaviour kept the overlay up for the full ~79 MB download or
      // the 20 s failsafe, which is what "loading is slow" on a phone
      // actually was.) Fill-in continues behind the tour.
      if (framesActive) hideLoader();
      if (framesAttempted >= 60 && framesOK === 0) { startVideoFallback(); return; }
      if (framesAttempted >= FRAME_COUNT) {
        if (framesOK >= EARLY_FRAMES) {
          framesActive = true; hideLoader();
          // Tier 2 starts only once tier 1 is fully in, so the two
          // sets never compete for the same bandwidth.
          if (hiMode && !hiStarted) { hiStarted = true; loadHiFrames(); }
        }
        else { startVideoFallback(); return; }
      }
    }
    // Repaint only when the settled frame could change what is on
    // screen; repainting on every one of 840 settles steals paint
    // time from the scroll itself.
    if (framesActive && Math.abs(i - currentFrameIdx) <= 30) drawCurrent();
  }
  function loadFrames() {
    var anchorPtr = 0, POOL = usePortraitSet ? 8 : 10;
    function nextIndex() {
      while (anchorPtr < ANCHORS.length) {
        var a = ANCHORS[anchorPtr++];
        if (!frameRequested[a]) { frameRequested[a] = 1; return a; }
      }
      // Fill-in: the pending frame nearest ahead of the viewer in the
      // current scroll direction wins; frames behind the viewer are
      // taken nearest-first only once nothing is ahead.
      var best = -1, bestScore = Infinity;
      for (var i = 0; i < FRAME_COUNT; i++) {
        if (frameRequested[i]) continue;
        var ahead = (i - currentFrameIdx) * scrollDir;
        var score = ahead >= 0 ? ahead : 100000 - ahead;
        if (score < bestScore) { bestScore = score; best = i; }
      }
      if (best >= 0) frameRequested[best] = 1;
      return best;
    }
    function worker() {
      var i = nextIndex();
      if (i < 0) return;
      var img = new Image();
      try { img.decoding = "async"; } catch (e) { /* older browsers */ }
      img.onload = function () {
        frames[i] = img;
        // Settle only once the bitmap is fully decoded. A frame that
        // has merely finished downloading still hitches the first time
        // it is painted — worst with large AVIF stills on phone CPUs —
        // and that hitch is exactly the stutter seen while scrolling.
        // Decode-warm frames paint instantly.
        if (img.decode) {
          img.decode().then(function () { frameSettled(i, true); worker(); },
                            function () { frameSettled(i, true); worker(); });
        } else { frameSettled(i, true); worker(); }
      };
      img.onerror = function () { frameSettled(i, false); worker(); };
      img.src = frameURL(i);
    }
    for (var k = 0; k < POOL; k++) worker();
  }

  /* Tier-2 loader: windowed around the viewer (see the tier-2 note
     above). Only frames within HI_LOAD_RADIUS of the current position
     are fetched, nearest-ahead first; bitmaps beyond HI_KEEP_RADIUS
     are closed and forgotten, so resident tier-2 memory stays bounded
     (~281 frames x 2560x1440) instead of growing to all 840. It never
     drives the loader percentage and never blocks the tour — tier 1
     alone decides when the walk goes live; tier 2 only sharpens. */
  var HI_LOAD_RADIUS = 100, HI_KEEP_RADIUS = 140, HI_POOL = 3;
  var hiWorkers = 0, lastHiKickIdx = -999;
  function hiFrameURL(i) { return "assets/frames-3840/f" + ("0000" + i).slice(-4) + ".avif?v=" + FRAME_VER; }
  function hiNextIndex() {
    var lo = Math.max(0, currentFrameIdx - HI_LOAD_RADIUS);
    var hi = Math.min(FRAME_COUNT - 1, currentFrameIdx + HI_LOAD_RADIUS);
    var best = -1, bestScore = Infinity;
    for (var i = lo; i <= hi; i++) {
      if (hiRequested[i]) continue;
      var ahead = (i - currentFrameIdx) * scrollDir;
      var score = ahead >= 0 ? ahead : 100000 - ahead;
      if (score < bestScore) { bestScore = score; best = i; }
    }
    if (best >= 0) hiRequested[best] = 1;
    return best;
  }
  function hiWorker() {
    var i = hiNextIndex();
    if (i < 0) { hiWorkers--; return false; }
    var img = new Image();
    try { img.decoding = "async"; } catch (e) { /* older browsers */ }
    img.onload = function () {
      var done = function (bmp) {
        // If the browser ignored the resize options, don't retain a
        // full 3840 bitmap — fall back to the Image, whose decoded
        // data the browser can purge under memory pressure.
        if (bmp && bmp.width > 2560) { try { bmp.close(); } catch (e) { /* noop */ } bmp = null; }
        hiFrames[i] = bmp || img;
        hiState[i] = 1;
        if (framesActive && Math.abs(i - currentFrameIdx) <= 30) drawCurrent(); // sharpen in place
        hiWorker();
      };
      // Decode once, resized to the canvas cap, off the paint path.
      // The Image (and its encoded bytes) is then droppable, and the
      // bitmap paints with no possible re-decode.
      if (window.createImageBitmap) {
        try {
          createImageBitmap(img, { resizeWidth: 2560, resizeHeight: 1440, resizeQuality: "high" })
            .then(done, function () { done(null); });
          return;
        } catch (e) { /* fall through to plain decode */ }
      }
      if (img.decode) img.decode().then(function () { done(null); }, function () { done(null); });
      else done(null);
    };
    img.onerror = function () { hiState[i] = 2; hiWorker(); };
    img.src = hiFrameURL(i);
    return true;
  }
  function hiKick() {
    // hiWorker returns false when the window has nothing left to
    // fetch; without that signal this loop would spin forever
    // spawning workers that immediately stand down.
    while (hiWorkers < HI_POOL) { hiWorkers++; if (!hiWorker()) break; }
  }
  function evictHiFrames() {
    for (var i = 0; i < FRAME_COUNT; i++) {
      if (hiState[i] === 1 && Math.abs(i - currentFrameIdx) > HI_KEEP_RADIUS) {
        var f = hiFrames[i];
        if (f && f.close) { try { f.close(); } catch (e) { /* already closed */ } }
        hiFrames[i] = null;
        hiState[i] = 0;
        hiRequested[i] = 0; // re-fetchable from cache if the viewer returns
      }
    }
  }
  function loadHiFrames() { hiKick(); }
  /* Tier-2 gate: AVIF frames only, and only where the extra pixels
     are visible — the stage's device-pixel width (CSS width x
     devicePixelRatio) must reach 2000 — and the connection is not
     save-data or 2G-class. (A retina phone's stage is ~1200 device
     px wide, so phones stay on the fast tier where 3840 frames
     would buy nothing.) */
  /* Portrait phones get a dedicated frame set: the tall centre crop of
     the footage, pre-rendered from the large sharpened master at phone
     size (1080x2160) — full-screen with no live upscale of a thin slice
     (the old cover-crop) and no letterbox band (the interim fix). The
     set exists as AVIF only; without AVIF the landscape set is used. */
  function isPortraitPhone() {
    try {
      var r = stage.getBoundingClientRect();
      var w = r.width > 0 ? r.width : window.innerWidth;
      var h = r.height > 0 ? r.height : window.innerHeight;
      return h > w && w <= 900;
    } catch (e) { return false; }
  }
  function computeHiMode() {
    if (FRAME_EXT !== "avif") return false;
    if (usePortraitSet) return false;
    try {
      var conn = navigator.connection;
      if (conn && (conn.saveData || conn.effectiveType === "slow-2g" || conn.effectiveType === "2g")) return false;
      var r = stage.getBoundingClientRect();
      var w = (r.width > 0 ? r.width : window.innerWidth) * (window.devicePixelRatio || 1);
      return w >= 2000;
    } catch (e) { return false; }
  }

  /* Rotating a phone across the portrait/landscape boundary changes
     which frame set fits; the sets are chosen once at boot, so a
     crossing reloads the page onto the right set. */
  var orientTimer = null;
  window.addEventListener("orientationchange", function () {
    clearTimeout(orientTimer);
    orientTimer = setTimeout(function () {
      var want = FRAME_EXT === "avif" && isPortraitPhone();
      if (want !== usePortraitSet) location.reload();
    }, 350);
  });

  /* Probe AVIF support (async, short timeout), then start the exact
     same anchor-first loader as before — WebP visitors see no change
     in behaviour, AVIF visitors just download ~half the bytes. */
  (function startWhenProbed() {
    var finished = false;
    function begin() {
      if (finished) return;
      finished = true;
      usePortraitSet = FRAME_EXT === "avif" && isPortraitPhone();
      if (usePortraitSet) {
        FRAME_DIR = "assets/frames-portrait/";
        FRAME_W = 1080; FRAME_H = 2160;
        VIEW_W = 1080; VIEW_H = 2160;
        // Denser safety net on phones: an anchor every half second
        // instead of every second, so wherever fill-in has not reached
        // yet, the nearest paintable frame is at most ~6 frames away —
        // the bigger step was visible as glitching while scrolling.
        ANCHOR_STEP = 6; buildAnchors();
      }
      hiMode = computeHiMode();
      // Cap the backing store at 2560x1440 even on a 4K stage: two
      // blended 3840x2160 draws per sub-step was the paint cost
      // behind the sticking, and 2560 still resolves far more than
      // the tier-1 frames on a 4K screen.
      if (hiMode) { VIEW_W = 2560; VIEW_H = 1440; sizeCanvas(); }
      if (usePortraitSet) sizeCanvas();
      loadFrames();
      // Safety net only: if tier 1 somehow stalls, tier 2 still starts.
      setTimeout(function () { if (hiMode && !hiStarted) { hiStarted = true; loadHiFrames(); } }, 45000);
      setTimeout(hideLoader, 20000); // absolute failsafe: never trap the visitor
    }
    try {
      var probe = new Image();
      probe.onload = function () { if (probe.naturalWidth > 0) FRAME_EXT = "avif"; begin(); };
      probe.onerror = function () { begin(); };
      setTimeout(begin, 1500);
      probe.src = AVIF_PROBE;
    } catch (e) { begin(); }
  })();

  /* ---------------- Scroll -> time ---------------- */
  /* Scroll geometry is cached and refreshed on resize: reading
     getBoundingClientRect()/offsetHeight every rAF tick, right after
     the previous tick's style writes, forced a layout pass per frame. */
  var walkTop = 0, walkTotal = 1;
  function measureWalk() {
    walkTop = walk.getBoundingClientRect().top + (window.scrollY || window.pageYOffset || 0);
    walkTotal = Math.max(1, walk.offsetHeight - window.innerHeight);
  }
  measureWalk();
  window.addEventListener("resize", measureWalk);
  window.addEventListener("load", measureWalk);
  function scrollProgress() {
    var p = ((window.scrollY || window.pageYOffset || 0) - walkTop) / walkTotal;
    return Math.max(0, Math.min(1, p));
  }
  /* Steps are driven per-frame from the SAME eased display progress
     that drives the imagery — no classes, no CSS transitions. The old
     design toggled an .active class from the raw scroll position and
     let a fixed 0.45 s CSS transition own the opacity: every class flip
     restarted the fade from its current value with a fresh full
     duration, so near a step boundary (wheel/trackpad jitter flips the
     class back and forth) the outgoing step's fade never completed and
     stayed readable as a ghost under the new step (owner screenshot:
     "ARRIVE" showing through "GATHER" at step 02/07), and the text ran
     on a different clock from the eased video besides. Now each step's
     opacity is a pure function of the eased position: fully opaque
     across the middle of its segment, crossfading with its neighbour
     (opacities sum to 1) only inside a defined window around the
     boundary, exactly 0 — and visibility:hidden — everywhere else. */
  var STEP_FADE = 0.30; // crossfade window, as a fraction of one segment
  function updateSteps() {
    var dp = duration > 0 ? shownTime / duration : 0;
    var sf = Math.max(0.5, Math.min(STEP_COUNT - 0.5, dp * STEP_COUNT));
    var best = 0, bestO = -1;
    for (var i = 0; i < steps.length; i++) {
      var d = sf - (i + 0.5);
      var o = (0.5 + STEP_FADE / 2 - Math.abs(d)) / STEP_FADE;
      o = Math.max(0, Math.min(1, o));
      var oKey = o.toFixed(3);
      if (steps[i]._oKey !== oKey) { // write styles only on change
        steps[i]._oKey = oKey;
        var st = steps[i].style;
        st.opacity = oKey;
        st.transform = "translateY(" + ((1 - o) * 14).toFixed(1) + "px)";
        st.visibility = o <= 0 ? "hidden" : "visible";
      }
      if (o > bestO) { bestO = o; best = i; }
    }
    if (best !== displayStep) {
      displayStep = best;
      counter.textContent = ("0" + (best + 1)) + " / 0" + STEP_COUNT;
    }
  }
  var lastTickMs = 0;
  function tick(now) {
    if (!inView) { rafId = null; lastTickMs = 0; return; }
    var p = scrollProgress();
    var pKey = (p * 100).toFixed(2);
    if (pKey !== tick._pKey) { tick._pKey = pKey; progressFill.style.width = pKey + "%"; }
    if (duration > 0) {
      /* Frame-rate-independent ease. The old code applied 0.16 per rAF
         tick, so on 120 Hz+ monitors the approach ran ~2x faster than
         on a 60 Hz screen. Time-based instead: over dt ms the remaining
         gap scales by (1 - 0.16) ^ (dt / 16.667), which is exactly the
         old behaviour at 60 Hz at any refresh rate. dt is clamped so a
         tab-away or hitch can't teleport the playhead. */
      var dt = lastTickMs && now ? now - lastTickMs : 16.667;
      lastTickMs = now || 0;
      dt = Math.min(Math.max(dt, 0), 100);
      var ease = 1 - Math.pow(1 - 0.16, dt / 16.667);
      var targetTime = p * duration;
      var diff = targetTime - shownTime;
      if (Math.abs(diff) > 0.0005) {
        shownTime += diff * ease; // eased approach = buttery scrub, both directions
        if (Math.abs(targetTime - shownTime) <= 0.0005) shownTime = targetTime;
      }
      updateSteps();
      var fiNow = frameIndexFor(shownTime);
      if (fiNow !== currentFrameIdx) {
        scrollDir = fiNow > currentFrameIdx ? 1 : -1;
        currentFrameIdx = fiNow;
        // Keep the tier-2 window centred on the viewer: fetch ahead
        // as they move, release bitmaps left far behind.
        if (hiStarted && Math.abs(fiNow - lastHiKickIdx) >= 20) {
          lastHiKickIdx = fiNow;
          evictHiFrames();
          hiKick();
        }
      }
      if (framesActive) {
        // Frame path: paint the eased position with a temporal blend
        // of its two bracketing frames. No seeking, no decoder.
        drawFrame();
      } else if (videoReady) {
      /* Fallback-only seek pacing. The encode is 24 fps (one frame =
         ~41.7 ms), so seeking in steps finer than a frame is wasted
         decoder work; and a seek issued while another is still in
         flight just stacks up — video.currentTime lags behind until
         the seek lands, so an unguarded loop seeks again and again,
         the browser coalesces the pile, and frames arrive in bursts.
         Rule: one seek at a time, and only once the eased position has
         moved at least one frame from the last seek — plus one final
         exact seek when the ease settles. */
      if (!video.seeking) {
        var FRAME = 1 / 24;
        var from = lastSeek >= 0 ? lastSeek : video.currentTime;
        var delta = shownTime - from;
        var settled = Math.abs(targetTime - shownTime) <= 0.0005;
        if (Math.abs(delta) >= FRAME || (settled && Math.abs(delta) > 0.002)) {
          try {
            video.currentTime = shownTime;
            lastSeek = shownTime;
            needsDraw = true;
          } catch (e) { /* seek mid-flight */ }
        }
      }
      }
    }
    if (needsDraw) { drawCurrent(); needsDraw = false; }
    rafId = requestAnimationFrame(tick);
  }
  var io = new IntersectionObserver(function (entries) {
    inView = entries[0].isIntersecting;
    if (inView && rafId === null) rafId = requestAnimationFrame(tick);
  }, { rootMargin: "60% 0px 60% 0px" });
  io.observe(stage);
})();
