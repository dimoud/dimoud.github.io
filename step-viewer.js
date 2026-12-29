/* ═══════════════════════════════════════════════════════════════
   step-viewer.js — STEP file viewer via occt-import-js + Three.js
═══════════════════════════════════════════════════════════════ */

(function () {
  'use strict';

  const STEP_FILE  = 'step/shaft_3.STEP';
  const OCCT_JS    = 'https://cdn.jsdelivr.net/npm/occt-import-js@0.0.23/dist/occt-import-js.js';
  const OCCT_WASM  = 'https://cdn.jsdelivr.net/npm/occt-import-js@0.0.23/dist/occt-import-js.wasm';

  let occt        = null;   /* engine, kept alive for re-use */
  let svScene, svCamera, svRenderer, svControls;
  let svModel        = null;
  let svWireframe    = false;
  let svStarted      = false;
  let svLastFilename = null;

  /* ── Boot: trigger on first scroll into view ─────────────── */
  function boot () {
    const section = document.getElementById('cad-viewer');
    if (!section) return;

    const obs = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && !svStarted) {
        svStarted = true;
        obs.disconnect();
        initViewer();
      }
    }, { threshold: 0.05 });
    obs.observe(section);
  }

  /* ── Three.js scene setup ─────────────────────────────────── */
  function initThree () {
    const canvas = document.getElementById('stepCanvas');
    if (!canvas) return;
    const wrap = canvas.parentElement;
    const W = wrap.clientWidth  || 700;
    const H = wrap.clientHeight || 520;

    svRenderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    svRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    svRenderer.setSize(W, H);
    svRenderer.setClearColor(0x000000, 0);   /* transparent */

    svCamera = new THREE.PerspectiveCamera(45, W / H, 0.01, 1e6);
    svCamera.position.set(800, 600, 800);

    svScene = new THREE.Scene();

    /* 3-point studio lighting — shows form without blowing out */
    svScene.add(new THREE.AmbientLight(0xffffff, 0.45));

    const lights = [
      { color: 0xffffff, intensity: 2.2, pos: [ 4,  6,  5] },   /* key   — top-front-right */
      { color: 0xddeeff, intensity: 0.9, pos: [-5,  2, -3] },   /* fill  — opposite side   */
      { color: 0xffeedd, intensity: 0.7, pos: [ 1, -4, -5] },   /* rim   — back-bottom     */
    ];
    lights.forEach(({ color, intensity, pos }) => {
      const l = new THREE.DirectionalLight(color, intensity);
      l.position.set(...pos);
      svScene.add(l);
    });

    if (typeof THREE.OrbitControls !== 'undefined') {
      svControls = new THREE.OrbitControls(svCamera, svRenderer.domElement);
      svControls.enableDamping      = true;
      svControls.dampingFactor      = 0.07;
      svControls.screenSpacePanning = true;
    }

    new ResizeObserver(() => {
      const w = wrap.clientWidth, h = wrap.clientHeight;
      if (w > 0 && h > 0) {
        svCamera.aspect = w / h;
        svCamera.updateProjectionMatrix();
        svRenderer.setSize(w, h);
      }
    }).observe(wrap);

    (function loop () {
      requestAnimationFrame(loop);
      if (svControls) svControls.update();
      svRenderer.render(svScene, svCamera);
    })();

    setupFileHandlers();
  }

  /* ── Main init ────────────────────────────────────────────── */
  async function initViewer () {
    initThree();
    setStatus(tr('Φόρτωση προβολής 3D… (περίπου 7 MB, μόνο την πρώτη φορά)', 'Loading the 3D viewer… (about 7 MB, first time only)'));

    try {
      await loadScript(OCCT_JS);
      if (typeof occtimportjs === 'undefined') {
        throw new Error('occt-import-js did not register a global');
      }

      setStatus(tr('Προετοιμασία…', 'Getting ready…'));
      occt = await occtimportjs({
        locateFile: (path) => path.endsWith('.wasm') ? OCCT_WASM : path
      });

      setStatus(tr('Λήψη αρχείου…', 'Downloading file…'));
      const res = await fetch(STEP_FILE);
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${STEP_FILE}`);
      const buf = new Uint8Array(await res.arrayBuffer());

      await loadStepFromBuffer(buf, 'shaft_3.STEP');

    } catch (err) {
      setStatus(tr('Σφάλμα: ', 'Error: ') + err.message);
      console.error('[step-viewer]', err);
    }
  }

  /* ── Load a STEP buffer (used for both default file and user files) ── */
  async function loadStepFromBuffer (buf, filename) {
    if (!occt) { setStatus(tr('Η προβολή δεν είναι έτοιμη ακόμη, περιμένετε λίγο.', 'The viewer is not ready yet, please wait.')); return; }

    setStatus(tr('Σχεδίαση γεωμετρίας…', 'Building geometry…'));

    /* Remove previous model */
    if (svModel) { svScene.remove(svModel); svModel = null; }

    const result = occt.ReadStepFile(buf, null);

    if (!result.success) throw new Error('ReadStepFile failed');
    if (!result.meshes || result.meshes.length === 0) {
      setStatus(tr('Το αρχείο STEP δεν περιέχει γεωμετρία προς προβολή.', 'No renderable geometry found in the STEP file.'));
      return;
    }

    /* Palette: dark blue → grays → dark red, ordered by part size */
    const PALETTE      = [0x1a2a7a, 0x444444, 0x666666, 0x888888, 0xaaaaaa, 0x7a1c1c];
    /* Middle-dark grey for single-part files */
    const singleColor  = 0x6e6e6e;
    const N            = result.meshes.length;

    /* Bucket parts by vertex count (log-scale) so similar-sized parts share a color */
    const logCounts = result.meshes.map(mesh => {
      const pos = mesh.position_array ||
        (mesh.attributes && mesh.attributes.position && mesh.attributes.position.array);
      return Math.log((pos ? pos.length / 3 : 0) + 2);
    });
    const minLog   = Math.min.apply(null, logCounts);
    const maxLog   = Math.max.apply(null, logCounts);
    const logRange = maxLog - minLog || 1;

    svModel = new THREE.Group();

    result.meshes.forEach((mesh, idx) => {
      const t        = (logCounts[idx] - minLog) / logRange;
      const hexColor = (N === 1)
        ? singleColor
        : PALETTE[Math.min(PALETTE.length - 1, Math.floor(t * PALETTE.length))];

      const positions = mesh.position_array ||
        (mesh.attributes && mesh.attributes.position && mesh.attributes.position.array);
      const normals   = mesh.normal_array   ||
        (mesh.attributes && mesh.attributes.normal   && mesh.attributes.normal.array);
      const indices   = mesh.index_array    ||
        (mesh.index && mesh.index.array);

      if (!positions || positions.length === 0) return;

      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
      if (normals && normals.length > 0) {
        geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(normals), 3));
      }
      if (indices && indices.length > 0) {
        geo.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1));
      }
      if (!normals || normals.length === 0) geo.computeVertexNormals();

      svModel.add(new THREE.Mesh(geo, new THREE.MeshPhongMaterial({
        color: hexColor, specular: 0x000000, shininess: 0, side: THREE.DoubleSide,
      })));
    });

    svScene.add(svModel);
    fitCamera(filename);
    hideLoading();

    /* Update filename label and remember for reset */
    if (filename) { svLastFilename = filename; updateFileLabel(filename); }
  }

  /* ── Drag-and-drop + file input ───────────────────────────── */
  function setupFileHandlers () {
    const wrap  = document.getElementById('stepCanvas')?.parentElement;
    const input = document.getElementById('stepFileInput');

    if (wrap) {
      wrap.addEventListener('dragover', e => {
        e.preventDefault();
        wrap.classList.add('drop-hover');
      });
      wrap.addEventListener('dragleave', e => {
        if (!wrap.contains(e.relatedTarget)) wrap.classList.remove('drop-hover');
      });
      wrap.addEventListener('drop', e => {
        e.preventDefault();
        wrap.classList.remove('drop-hover');
        const file = e.dataTransfer.files[0];
        if (file) readAndLoad(file);
      });
    }

    if (input) {
      input.addEventListener('change', () => {
        if (input.files[0]) readAndLoad(input.files[0]);
        input.value = '';   /* allow re-selecting the same file */
      });
    }
  }

  function readAndLoad (file) {
    const reader = new FileReader();
    reader.onload = e => {
      showLoading();
      loadStepFromBuffer(new Uint8Array(e.target.result), file.name)
        .catch(err => { setStatus(tr('Σφάλμα: ', 'Error: ') + err.message); console.error('[step-viewer]', err); });
    };
    reader.readAsArrayBuffer(file);
  }

  function updateFileLabel (name) {
    const el = document.querySelector('.cad-file-label span:last-child');
    if (el) el.textContent = name;
  }

  /* ── Script loader ────────────────────────────────────────── */
  function loadScript (src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) { resolve(); return; }
      const s = document.createElement('script');
      s.src = src; s.onload = resolve;
      s.onerror = () => reject(new Error('Failed to load ' + src));
      document.head.appendChild(s);
    });
  }

  /* ── Per-file camera presets ─────────────────────────────────
     dir: κατεύθυνση κάμερας· η απόσταση υπολογίζεται */
  const FILE_CAMERA = {
    'shaft_3.STEP': { dir: [ 0.7,  1.0,  0.7] },
    'shaft_2.STEP': { dir: [ 1.4,  0.15, 0.1] },
    'sheet3.STEP':  { dir: [ 0.7,  1.0,  0.7] },
    'ancor.STEP':   { dir: [-0.7,  1.0, -0.7] },
  };

  /* ── Camera auto-fit ──────────────────────────────────────── */
  function fitCamera (filename) {
    if (!svModel) return;

    const box    = new THREE.Box3().setFromObject(svModel);
    const center = box.getCenter(new THREE.Vector3());
    const size   = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1000;

    svCamera.near = maxDim * 0.001;
    svCamera.far  = maxDim * 200;
    svCamera.updateProjectionMatrix();

    const preset      = (filename && FILE_CAMERA[filename]) || { dir: [0.7, 1.0, 0.7] };
    placeCamera(box, center, preset.dir);
  }

  /* Απόσταση ώστε όλο το κομμάτι να χωρά στο πλαίσιο, σε κάθε αναλογία οθόνης */
  function placeCamera (box, center, dir) {
    const d  = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize();
    const r  = new THREE.Vector3().crossVectors(svCamera.up, d).normalize();
    const u  = new THREE.Vector3().crossVectors(d, r);
    const tv = Math.tan(svCamera.fov * Math.PI / 360), th = tv * svCamera.aspect;
    let dist = 0;
    for (let i = 0; i < 8; i++) {
      const p = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(center);
      dist = Math.max(dist, p.dot(d) + Math.max(Math.abs(p.dot(r)) / th, Math.abs(p.dot(u)) / tv));
    }
    svCamera.position.copy(center).addScaledVector(d, dist * 1.08);
    svCamera.lookAt(center);

    if (svControls) { svControls.target.copy(center); svControls.update(); }
  }

  /* ── UI helpers ───────────────────────────────────────────── */
  function tr (el, en) { return document.documentElement.lang === 'en' ? en : el; }
  function setStatus (msg) {
    const el = document.getElementById('cad-loading-text');
    if (el) el.textContent = msg;
  }

  function showLoading () {
    const el = document.getElementById('cad-loading');
    if (!el) return;
    el.style.display = '';
    el.style.opacity = '1';
  }

  function hideLoading () {
    const el = document.getElementById('cad-loading');
    if (!el) return;
    el.style.transition = 'opacity .5s';
    el.style.opacity    = '0';
    setTimeout(() => { el.style.display = 'none'; }, 550);
  }

  /* ── Public controls ──────────────────────────────────────── */
  window.stepToggleWireframe = function () {
    svWireframe = !svWireframe;
    if (svModel) {
      svModel.traverse(obj => {
        if (obj.isMesh) obj.material.wireframe = svWireframe;
      });
    }
    const btn = document.getElementById('cadBtnWire');
    if (btn) btn.classList.toggle('active', svWireframe);
  };

  window.stepResetCamera = function () { fitCamera(svLastFilename); };

  window.stepSetView = function (view) {
    if (!svModel) return;
    const box    = new THREE.Box3().setFromObject(svModel);
    const center = box.getCenter(new THREE.Vector3());
    const size   = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1000;

    svCamera.near = maxDim * 0.001;
    svCamera.far  = maxDim * 200;
    svCamera.updateProjectionMatrix();

    const dirs = { front: [0, 0, 1], top: [0, 1, 0.001], right: [1, 0, 0], iso: [1, 1, 1] };
    placeCamera(box, center, dirs[view] || dirs.iso);
  };

  window.stepLoadFile = async function (url, filename, listItem) {
    if (!occt) { return; }
    /* Highlight active item */
    document.querySelectorAll('.cad-filelist-item').forEach(el => el.classList.remove('active'));
    if (listItem) listItem.classList.add('active');
    showLoading();
    setStatus(tr('Λήψη ', 'Downloading ') + filename + '…');
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = new Uint8Array(await res.arrayBuffer());
      await loadStepFromBuffer(buf, filename);
    } catch (err) {
      setStatus(tr('Σφάλμα: ', 'Error: ') + err.message);
      console.error('[step-viewer]', err);
    }
  };

  window.stepOpenFile = function () {
    document.getElementById('stepFileInput')?.click();
  };

  /* ── Start ────────────────────────────────────────────────── */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

})();
