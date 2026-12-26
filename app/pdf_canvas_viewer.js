/**
 * Client-side IDM-Proof Encrypted PDF Canvas Viewer (pdf.js legacy ESM).
 * Fetches opaque `.enc` blobs -> decrypts in RAM via WebCrypto AES-256-GCM ->
 * passes Uint8Array directly to pdfjsLib.getDocument({ data }) -> renders crisp HiDPI <canvas> pages.
 * Zero `.pdf` network requests, zero <iframe> tags -> 100% immune to IDM interception.
 */
import * as pdfjsLib from "../lib/pdf.min.mjs";
import { decryptBytes } from "./vault_crypto.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../lib/pdf.worker.min.mjs", import.meta.url).href;

export class EncryptedPdfCanvasViewer {
  constructor(opts) {
    this.viewport = opts.viewport;
    this.pageInfoEl = opts.pageInfoEl;
    this.zoomInfoEl = opts.zoomInfoEl;
    this.btnPrev = opts.btnPrev;
    this.btnNext = opts.btnNext;
    this.btnZoomOut = opts.btnZoomOut;
    this.btnZoomIn = opts.btnZoomIn;
    this.btnZoomFit = opts.btnZoomFit;
    this.masterKey = opts.masterKey;

    this.pdfDoc = null;
    this.currentBytes = null;
    this.currentFilename = "document.pdf";
    this.pageSizes = [];
    this.zoomMode = "fit";
    this.zoomValue = 1.0;
    this.currentPage = 1;
    this.loadToken = 0;
    this.observer = null;
    this.scrollRaf = 0;
    this.decryptedCache = new Map();

    this._bindControls();
  }

  _bindControls() {
    this.btnPrev?.addEventListener("click", () => this.scrollToPage(Math.max(1, this.currentPage - 1)));
    this.btnNext?.addEventListener("click", () => {
      const maxP = this.pdfDoc ? this.pdfDoc.numPages : 1;
      this.scrollToPage(Math.min(maxP, this.currentPage + 1));
    });
    this.btnZoomOut?.addEventListener("click", () => this.stepZoom(-0.15));
    this.btnZoomIn?.addEventListener("click", () => this.stepZoom(0.15));
    this.btnZoomFit?.addEventListener("click", () => {
      this.zoomMode = "fit";
      this.zoomValue = 1.0;
      this._relayoutAndRenderVisible();
    });
    this.viewport.addEventListener("scroll", () => {
      if (this.scrollRaf) return;
      this.scrollRaf = requestAnimationFrame(() => {
        this.scrollRaf = 0;
        this._syncVisiblePage();
      });
    }, { passive: true });
  }

  stepZoom(delta) {
    if (this.zoomMode === "fit") {
      this.zoomMode = "manual";
      this.zoomValue = Math.max(0.6, Math.min(2.0, +(1.0 + delta).toFixed(2)));
    } else {
      this.zoomValue = Math.max(0.6, Math.min(2.0, +(this.zoomValue + delta).toFixed(2)));
    }
    this._relayoutAndRenderVisible();
  }

  _targetWidth() {
    const avail = Math.max(280, this.viewport.clientWidth - 28);
    return this.zoomMode === "fit" ? avail : Math.round(avail * this.zoomValue);
  }

  _updateToolbar() {
    const total = this.pdfDoc ? this.pdfDoc.numPages : 0;
    if (this.pageInfoEl) this.pageInfoEl.textContent = total > 0 ? `Page ${this.currentPage} / ${total}` : "Loading...";
    if (this.zoomInfoEl) this.zoomInfoEl.textContent = this.zoomMode === "fit" ? "Fit" : `${Math.round(this.zoomValue * 100)}%`;
    if (this.btnPrev) this.btnPrev.disabled = this.currentPage <= 1;
    if (this.btnNext) this.btnNext.disabled = total <= 1 || this.currentPage >= total;
  }

  async _renderPageCanvas(slot, pageNum, token) {
    if (!this.pdfDoc || token !== this.loadToken) return;
    if (slot.dataset.rendering === "1") return;
    const sz = this.pageSizes[pageNum - 1] || { w: 595, h: 842 };
    const cssW = this._targetWidth();
    const scale = cssW / sz.w;
    if (slot.dataset.renderedScale && Math.abs(Number(slot.dataset.renderedScale) - scale) < 0.05) {
      return;
    }
    slot.dataset.rendering = "1";
    try {
      const page = await this.pdfDoc.getPage(pageNum);
      if (token !== this.loadToken) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const vp = page.getViewport({ scale });
      const canvas = slot.querySelector("canvas");
      const ctx = canvas.getContext("2d", { alpha: false });
      canvas.width = Math.max(1, Math.floor(vp.width * dpr));
      canvas.height = Math.max(1, Math.floor(vp.height * dpr));
      canvas.style.width = `${Math.floor(vp.width)}px`;
      canvas.style.height = `${Math.floor(vp.height)}px`;
      slot.style.width = `${Math.floor(vp.width)}px`;
      slot.style.height = `${Math.floor(vp.height)}px`;

      await page.render({
        canvasContext: ctx,
        viewport: vp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      }).promise;
      if (token !== this.loadToken) return;
      slot.dataset.renderedScale = String(scale);
      slot.classList.add("loaded");
    } catch (_err) {
      const ph = slot.querySelector(".pdf-page-ph");
      if (ph) ph.textContent = `Could not render page ${pageNum}`;
    } finally {
      slot.dataset.rendering = "0";
    }
  }

  _relayoutAndRenderVisible() {
    if (!this.pdfDoc) return;
    const token = this.loadToken;
    const cssW = this._targetWidth();
    const slots = this.viewport.querySelectorAll(".pdf-page-slot");
    slots.forEach((slot, idx) => {
      const sz = this.pageSizes[idx] || { w: 595, h: 842 };
      const cssH = Math.floor(cssW * (sz.h / sz.w));
      slot.style.width = `${cssW}px`;
      slot.style.height = `${cssH}px`;
      slot.dataset.renderedScale = "";
    });
    this._updateToolbar();
    this._renderPageCanvas(slots[this.currentPage - 1], this.currentPage, token);
    if (this.currentPage < slots.length) {
      this._renderPageCanvas(slots[this.currentPage], this.currentPage + 1, token);
    }
  }

  _syncVisiblePage() {
    if (!this.pdfDoc) return;
    const slots = this.viewport.querySelectorAll(".pdf-page-slot");
    const vpTop = this.viewport.getBoundingClientRect().top + 48;
    let best = 1;
    let bestDist = Infinity;
    slots.forEach((slot, idx) => {
      const r = slot.getBoundingClientRect();
      const dist = Math.abs(r.top - vpTop);
      if (r.bottom > vpTop - 20 && dist < bestDist) {
        bestDist = dist;
        best = idx + 1;
      }
    });
    if (best !== this.currentPage) {
      this.currentPage = best;
      this._updateToolbar();
    }
  }

  scrollToPage(pageNum) {
    const slot = this.viewport.querySelector(`.pdf-page-slot[data-page="${pageNum}"]`);
    if (slot) {
      slot.scrollIntoView({ behavior: "smooth", block: "start" });
      this.currentPage = pageNum;
      this._updateToolbar();
    }
  }

  downloadCurrent() {
    if (!this.currentBytes) return;
    const blob = new Blob([this.currentBytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = this.currentFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async loadEncrypted(vaultPath, filename) {
    const token = ++this.loadToken;
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.pdfDoc) {
      try { await this.pdfDoc.destroy(); } catch (_e) { /* noop */ }
      this.pdfDoc = null;
    }
    this.currentFilename = filename || "manuscript.pdf";
    this.currentBytes = null;
    this.currentPage = 1;
    this.viewport.scrollTop = 0;
    this.viewport.innerHTML = `<div class="pdf-status-card">Decrypting and rendering PDF internally...</div>`;
    this._updateToolbar();

    try {
      let plainBytes = this.decryptedCache.get(vaultPath);
      if (!plainBytes) {
        const resp = await fetch(vaultPath, { cache: "force-cache" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const encBuf = await resp.arrayBuffer();
        plainBytes = await decryptBytes(this.masterKey, encBuf);
        if (this.decryptedCache.size > 12) {
          const oldestKey = this.decryptedCache.keys().next().value;
          this.decryptedCache.delete(oldestKey);
        }
        this.decryptedCache.set(vaultPath, plainBytes);
      }
      if (token !== this.loadToken) return;
      this.currentBytes = plainBytes;
      // Pass a fresh slice to pdf.js because pdf.js transfers/detaches the underlying ArrayBuffer
      const loadingTask = pdfjsLib.getDocument({ data: plainBytes.slice() });
      const doc = await loadingTask.promise;
      if (token !== this.loadToken) {
        try { await doc.destroy(); } catch (_e) { /* noop */ }
        return;
      }
      this.pdfDoc = doc;
      const firstPage = await doc.getPage(1);
      const baseVp = firstPage.getViewport({ scale: 1 });
      this.pageSizes = Array.from({ length: doc.numPages }, () => ({ w: baseVp.width, h: baseVp.height }));
      this._buildSlots(token);
    } catch (err) {
      if (token !== this.loadToken) return;
      this.viewport.innerHTML = `<div class="pdf-status-card pdf-status-warn">Could not decrypt/render document (${err.message}).</div>`;
    }
  }

  _buildSlots(token) {
    const cssW = this._targetWidth();
    const stack = document.createElement("div");
    stack.className = "pdf-page-stack";
    for (let i = 0; i < this.pdfDoc.numPages; i += 1) {
      const pageNum = i + 1;
      const sz = this.pageSizes[i];
      const cssH = Math.floor(cssW * (sz.h / sz.w));
      const slot = document.createElement("div");
      slot.className = "pdf-page-slot";
      slot.dataset.page = String(pageNum);
      slot.style.width = `${cssW}px`;
      slot.style.height = `${cssH}px`;

      const badge = document.createElement("span");
      badge.className = "pdf-page-badge";
      badge.textContent = `${pageNum} / ${this.pdfDoc.numPages}`;
      const ph = document.createElement("div");
      ph.className = "pdf-page-ph";
      ph.textContent = `Rendering page ${pageNum}...`;
      const canvas = document.createElement("canvas");

      slot.appendChild(badge);
      slot.appendChild(ph);
      slot.appendChild(canvas);
      stack.appendChild(slot);
    }

    this.viewport.innerHTML = "";
    this.viewport.appendChild(stack);
    this._updateToolbar();

    this.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const pNum = Number(entry.target.dataset.page);
        this._renderPageCanvas(entry.target, pNum, token);
      }
    }, { root: this.viewport, rootMargin: "600px 0px" });

    const slots = this.viewport.querySelectorAll(".pdf-page-slot");
    slots.forEach((slot, idx) => {
      this.observer.observe(slot);
      if (idx < 2) this._renderPageCanvas(slot, idx + 1, token);
    });
  }
}
