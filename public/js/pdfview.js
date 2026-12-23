// Renders every page of a PDF into a container. Pages scale to the container
// width (so they fit on a phone) and field overlays are positioned in
// percentages, so they line up at any size without re-rendering.
import * as pdfjsLib from '/vendor/pdfjs/build/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/build/pdf.worker.min.mjs';

const MAX_PAGE_WIDTH = 900;
const MAX_CANVAS_PIXELS = 16000000; // iOS draws nothing above 16.7 million

let current = null; // the document on screen, so showing another frees this one

export async function renderPdf(container, url) {
  if (current) { current.observer.disconnect(); current.pdf.loadingTask.destroy(); current = null; }
  container.innerHTML = '<div class="empty">Loading document…</div>';
  const pdf = await pdfjsLib.getDocument({
    url,
    // One request for the whole file. Range requests would use up the
    // signing page's rate limit on a large PDF.
    disableRange: true,
    cMapUrl: '/vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
    wasmUrl: '/vendor/pdfjs/wasm/',
    iccUrl: '/vendor/pdfjs/iccs/'
  }).promise;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pages = new Map(); // element -> what's needed to draw it
  const frag = document.createDocumentFragment();

  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    // Render at up to MAX_PAGE_WIDTH CSS px (times DPR for sharpness); CSS
    // then shrinks the canvas to whatever width the screen allows.
    // Very tall pages are held to what every browser can draw.
    const scale = Math.min((MAX_PAGE_WIDTH / base.width) * dpr, Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)));
    const viewport = page.getViewport({ scale });

    const wrap = document.createElement('div');
    wrap.className = 'pdf-page-wrap';
    wrap.dataset.page = String(n - 1);
    wrap.style.maxWidth = `${MAX_PAGE_WIDTH}px`;
    wrap.style.aspectRatio = `${base.width} / ${base.height}`;
    wrap.setAttribute('aria-label', `Page ${n} of ${pdf.numPages}`);
    frag.appendChild(wrap);
    pages.set(wrap, { page, viewport, canvas: null, task: null });
  }

  // Only pages near the screen keep a canvas. Phones run out of canvas
  // memory on long documents and show blank pages otherwise.
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) draw(target, pages.get(target));
      else release(pages.get(target));
    }
  }, { rootMargin: '1500px 0px' });

  container.innerHTML = '';
  container.appendChild(frag);
  for (const el of pages.keys()) observer.observe(el);
  current = { pdf, observer };
  return [...pages.keys()];
}

async function draw(el, p) {
  if (p.canvas) return;
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(p.viewport.width);
  canvas.height = Math.floor(p.viewport.height);
  p.canvas = canvas;
  el.prepend(canvas);
  p.task = p.page.render({ canvas, viewport: p.viewport });
  try {
    await p.task.promise;
  } catch (e) {
    if (e.name !== 'RenderingCancelledException') console.error('PDF render failed', e);
  }
}

function release(p) {
  if (!p.canvas) return;
  p.task.cancel();
  p.canvas.width = p.canvas.height = 0; // frees the memory straight away
  p.canvas.remove();
  p.canvas = p.task = null;
}

// Position an absolutely-placed overlay using fractional (0..1) coordinates.
export function placeBox(el, f) {
  el.style.left = `${f.x * 100}%`;
  el.style.top = `${f.y * 100}%`;
  el.style.width = `${f.width * 100}%`;
  el.style.height = `${f.height * 100}%`;
}
