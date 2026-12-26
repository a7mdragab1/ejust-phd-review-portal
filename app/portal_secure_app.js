/**
 * Main controller for the Zero-Knowledge Encrypted GitHub Pages Supervisor Portal.
 * Unlocks vault/catalog.enc + optional vault/sync.enc via PBKDF2-SHA256 + AES-256-GCM,
 * renders 3 waves / 24 papers, internal IDM-proof pdf.js canvas viewer, and encrypted GitHub sync.
 */
import { EncryptedCloudSyncService } from "./cloud_sync_service.js";
import { EncryptedPdfCanvasViewer } from "./pdf_canvas_viewer.js";
import { decryptJson, deriveMasterKey } from "./vault_crypto.js";

const SESSION_PASS_KEY = "ejust_pinn_vault_session_pass_v1";

const els = {
  lockScreen: document.getElementById("lockScreen"),
  unlockForm: document.getElementById("unlockForm"),
  passphraseInput: document.getElementById("passphraseInput"),
  rememberSessionChk: document.getElementById("rememberSessionChk"),
  btnUnlock: document.getElementById("btnUnlock"),
  lockError: document.getElementById("lockError"),
  portalRoot: document.getElementById("portalRoot"),
  portalBrandTitle: document.getElementById("portalBrandTitle"),
  portalBrandSub: document.getElementById("portalBrandSub"),
  appShell: document.getElementById("appShell"),
  reviewerSelect: document.getElementById("reviewerSelect"),
  progressStatsText: document.getElementById("progressStatsText"),
  progressFillBar: document.getElementById("progressFillBar"),
  progressSubText: document.getElementById("progressSubText"),
  syncBadge: document.getElementById("syncBadge"),
  btnLockPortal: document.getElementById("btnLockPortal"),
  btnSyncNow: document.getElementById("btnSyncNow"),
  searchInput: document.getElementById("searchInput"),
  statusFilterRow: document.getElementById("statusFilterRow"),
  waveSidebarList: document.getElementById("waveSidebarList"),
  dossierPane: document.getElementById("dossierPane"),
  pdfDocTabs: document.getElementById("pdfDocTabs"),
  pdfViewport: document.getElementById("pdfViewport"),
  pdfPageInfo: document.getElementById("pdfPageInfo"),
  pdfZoomInfo: document.getElementById("pdfZoomInfo"),
  btnPdfPrev: document.getElementById("btnPdfPrev"),
  btnPdfNext: document.getElementById("btnPdfNext"),
  btnPdfZoomOut: document.getElementById("btnPdfZoomOut"),
  btnPdfZoomFit: document.getElementById("btnPdfZoomFit"),
  btnPdfZoomIn: document.getElementById("btnPdfZoomIn"),
  btnFullPdfToggle: document.getElementById("btnFullPdfToggle"),
  btnDownloadPdf: document.getElementById("btnDownloadPdf"),
  btnPrevPaper: document.getElementById("btnPrevPaper"),
  btnNextPaper: document.getElementById("btnNextPaper"),
  navPositionLabel: document.getElementById("navPositionLabel"),
  btnTimelinePdf: document.getElementById("btnTimelinePdf"),
  btnStrategyPdf: document.getElementById("btnStrategyPdf"),
  btnExportMd: document.getElementById("btnExportMd"),
  btnExportJson: document.getElementById("btnExportJson"),
  btnImportJson: document.getElementById("btnImportJson"),
  importFileInput: document.getElementById("importFileInput"),
  docModal: document.getElementById("docModal"),
  docModalTitle: document.getElementById("docModalTitle"),
  docModalBody: document.getElementById("docModalBody"),
  btnCloseDocModal: document.getElementById("btnCloseDocModal"),
  syncModal: document.getElementById("syncModal"),
  syncRepoLabel: document.getElementById("syncRepoLabel"),
  syncTokenInput: document.getElementById("syncTokenInput"),
  btnCloseSyncModal: document.getElementById("btnCloseSyncModal"),
  btnSaveSyncToken: document.getElementById("btnSaveSyncToken"),
  btnClearSyncToken: document.getElementById("btnClearSyncToken"),
  toastBox: document.getElementById("toastBox"),
};

let meta = null;
let catalog = null;
let reviewerMap = {};
let paperMap = {};
let state = null;
let syncService = null;
let pdfViewer = null;
let currentVaultPdf = "";
let toastTimer = null;
let eventsBound = false;

function esc(str) {
  return String(str ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function showToast(msg) {
  els.toastBox.textContent = msg;
  els.toastBox.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toastBox.classList.remove("show"), 2300);
}

function setSyncBadge(mode, label) {
  els.syncBadge.textContent = label;
  els.syncBadge.className = "sync-pill" + (mode === "offline" ? " offline" : mode === "saving" ? " saving" : "");
}

function activePaper() { return paperMap[state.session.activePaperNum] || catalog.papers[0]; }
function paperState(num) { return state.papers[String(num)]; }
function persist() { syncService.save(state); }

function applyLayout(mode) {
  state.session.layoutMode = mode;
  els.appShell.dataset.layout = mode;
  document.querySelectorAll(".seg-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.layout === mode));
  els.btnFullPdfToggle.textContent = mode === "pdf" ? "Split View" : "Expand";
}

function updateGlobalProgress() {
  let verified = 0; let changes = 0; let pending = 0; let comments = 0;
  for (const p of catalog.papers) {
    const ps = paperState(p.num);
    if (ps.status === "verified") verified += 1;
    else if (ps.status === "changes_requested") changes += 1;
    else pending += 1;
    comments += ps.comments.length;
  }
  const pct = Math.round((verified / catalog.papers.length) * 100);
  els.progressStatsText.textContent = `${verified} / ${catalog.papers.length} Verified (${pct}%)`;
  els.progressFillBar.style.width = `${pct}%`;
  els.progressSubText.textContent = `${changes} Changes · ${pending} Pending · ${comments} Comments`;
}

function matchesFilter(p) {
  const ps = paperState(p.num);
  const f = state.session.statusFilter || "all";
  if (f === "verified" && ps.status !== "verified") return false;
  if (f === "pending" && ps.status !== "pending") return false;
  if (f === "changes_requested" && ps.status !== "changes_requested") return false;
  if (f === "commented" && ps.comments.length === 0) return false;
  const q = (state.session.searchQuery || "").trim().toLowerCase();
  if (!q) return true;
  return `${p.numStr} ${p.shortName} ${p.title} ${p.journal.name} ${p.journal.quartile} ${p.modality}`.toLowerCase().includes(q);
}

function renderSidebar() {
  const activeNum = activePaper().num;
  els.navPositionLabel.textContent = `#${String(activeNum).padStart(2, "0")} / ${catalog.papers.length}`;
  els.waveSidebarList.innerHTML = catalog.waves.map((wave) => {
    const wavePapers = wave.paperNums.map((n) => paperMap[n]);
    const verifiedCount = wavePapers.filter((p) => paperState(p.num).status === "verified").length;
    const visible = wavePapers.filter(matchesFilter);
    const isCollapsed = Boolean(state.session.collapsedWaves[wave.id]);
    return `
      <div class="wave-group${isCollapsed ? " collapsed" : ""}" data-wave-id="${wave.id}">
        <button type="button" class="wave-header" data-toggle-wave="${wave.id}">
          <div>
            <div class="wave-header-title">${esc(wave.shortTitle)}</div>
            <div class="wave-header-sub">${esc(wave.subtitle)}</div>
          </div>
          <span class="wave-count-pill${verifiedCount === wavePapers.length ? " all-done" : ""}">${verifiedCount}/${wavePapers.length}</span>
        </button>
        <ul class="wave-items">
          ${visible.length === 0 ? `<li style="padding:8px;font-size:11.5px;color:#64748b;">No papers match filter.</li>` : visible.map((p) => {
            const ps = paperState(p.num);
            const openCmts = ps.comments.filter((c) => !c.resolved).length;
            const dotGlyph = ps.status === "verified" ? "&#10003;" : ps.status === "changes_requested" ? "!" : "&bull;";
            const so = ps.supervisorSignoffs;
            return `<li>
              <button type="button" class="paper-item${p.num === activeNum ? " active" : ""}" data-select-paper="${p.num}">
                <span class="status-dot ${ps.status}">${dotGlyph}</span>
                <div class="item-body">
                  <div class="item-top"><span class="item-num">${esc(p.numStr)}</span><span class="item-name">${esc(p.shortName)}</span></div>
                  <div class="item-journal">${esc(p.journal.name)}</div>
                  <div class="item-badges">
                    <span class="mini-tag ${p.journal.quartile.toLowerCase()}">${esc(p.journal.quartile)}</span>
                    ${p.journal.isFreeOa ? `<span class="mini-tag oa">Free OA</span>` : ""}
                    ${openCmts > 0 ? `<span class="mini-tag cmt">${openCmts} open</span>` : ""}
                    <span class="signoff-dots">
                      <span class="s-dot${so.WG ? " on" : ""}">WG</span>
                      <span class="s-dot${so.AG ? " on" : ""}">AG</span>
                      <span class="s-dot${so.TO ? " on" : ""}">TO</span>
                    </span>
                  </div>
                </div>
              </button>
            </li>`;
          }).join("")}
        </ul>
      </div>`;
  }).join("");
}

function loadVaultPdf(vaultPath, filename) {
  currentVaultPdf = vaultPath;
  document.querySelectorAll(".pdf-tab").forEach((t) => t.classList.toggle("active", t.dataset.pdfPath === vaultPath));
  pdfViewer.loadEncrypted(vaultPath, filename);
}

function renderPdfToolbar(p, forceMain) {
  const docs = [
    { label: `Main (${p.pages} pp)`, path: p.vault.manuscriptEnc, name: p.vault.manuscriptName },
    ...p.vault.supplementary.map((s) => ({
      label: s.label.replace("Supplementary PDF", "Supp PDF").replace("Graphical Abstract", "Graphical"),
      path: s.encPath,
      name: s.name,
    })),
    { label: "Timeline", path: catalog.vaultTimelineEnc, name: "SUBMISSION_TIMELINE_BEST_ORDER_24_PAPERS.pdf" },
  ];
  els.pdfDocTabs.innerHTML = docs.map((d) =>
    `<button type="button" class="pdf-tab" data-pdf-path="${esc(d.path)}" data-pdf-name="${esc(d.name)}">${esc(d.label)}</button>`
  ).join("");
  if (forceMain || !docs.some((d) => d.path === currentVaultPdf)) {
    loadVaultPdf(p.vault.manuscriptEnc, p.vault.manuscriptName);
  } else {
    document.querySelectorAll(".pdf-tab").forEach((t) => t.classList.toggle("active", t.dataset.pdfPath === currentVaultPdf));
  }
}

function renderDossier() {
  const p = activePaper();
  const ps = paperState(p.num);
  const j = p.journal;
  const so = ps.supervisorSignoffs;
  const rev = reviewerMap[state.session.activeReviewer] || catalog.reviewers[0];
  const cleanTitle = p.title.toLowerCase().startsWith(p.shortName.toLowerCase()) ? p.title : `${p.shortName} — ${p.title}`;
  const verifiedNote = ps.status === "verified" && ps.verifiedAt
    ? `Verified by ${ps.verifiedBy || "Supervisor"} on ${ps.verifiedAt.replace("T", " ").replace("Z", " UTC")}`
    : ps.status === "changes_requested" ? "Flagged for revisions — see supervisor comments below." : "Awaiting supervisor verification sign-off.";

  els.dossierPane.innerHTML = `
    <div class="verify-banner ${ps.status}">
      <div class="paper-kicker">
        <span class="mini-tag" style="background:#0f172a;color:#fff;border-color:#0f172a;">${esc(p.numStr)}</span>
        <span class="mini-tag">${esc(p.waveId)} · Day-1 Concurrent</span>
        <span class="mini-tag ${j.quartile.toLowerCase()}">SCIE ${esc(j.quartile)} · JIF ${esc(j.jif)}</span>
        ${j.isFreeOa ? `<span class="mini-tag oa">$0 Free Gold OA</span>` : `<span class="mini-tag">$0 Subscription</span>`}
        <span class="mini-tag">${p.pages} pp</span>
      </div>
      <h2 class="paper-title">${esc(cleanTitle)}</h2>
      <div class="status-actions">
        <button type="button" class="status-btn${ps.status === "pending" ? " active-pending" : ""}" data-set-status="pending">Pending</button>
        <button type="button" class="status-btn${ps.status === "verified" ? " active-verified" : ""}" data-set-status="verified">&#10003; Verified</button>
        <button type="button" class="status-btn${ps.status === "changes_requested" ? " active-changes" : ""}" data-set-status="changes_requested">! Changes</button>
      </div>
      <div class="signoff-bar">
        ${catalog.reviewers.filter((r) => r.code in so).map((r) =>
          `<label class="check-chip${so[r.code] ? " checked" : ""}"><input type="checkbox" data-signoff="${esc(r.code)}" ${so[r.code] ? "checked" : ""} /> [${esc(r.code)}] ${esc(r.name)}</label>`
        ).join("")}
        <label class="check-chip${ps.journalApproved ? " checked" : ""}"><input type="checkbox" id="chkJournalApproved" ${ps.journalApproved ? "checked" : ""} /> Intended Journal Approved</label>
      </div>
      <div class="verify-meta">${esc(verifiedNote)}</div>
    </div>

    <article class="card">
      <div class="card-head"><span>Intended Target Journal (Trial #1) &amp; Fallback Ladder</span><span>Ease ${j.easeScore}/100 · Fit ${j.fitScore}/100</span></div>
      <div class="card-body">
        <div class="kv-grid">
          <div class="kv-item"><div class="kv-label">Target Journal</div><div class="kv-val">${esc(j.name)}</div></div>
          <div class="kv-item"><div class="kv-label">Publisher &amp; ISSN / e-ISSN</div><div class="kv-val">${esc(j.publisher)} · ${esc(j.issn)} / ${esc(j.eissn)}</div></div>
          <div class="kv-item"><div class="kv-label">Clarivate CS JCR Categories (UC #166)</div><div class="kv-val">${esc(j.csCategories.join("; "))}</div></div>
          <div class="kv-item"><div class="kv-label">Turnaround &amp; Cost Model</div><div class="kv-val">1st Dec ${j.firstDecDays}d · Fast-25% ${j.fastQ25Mo}m · Median ${j.medianMo}m · ${esc(j.costLabel)}</div></div>
        </div>
        <div class="prose-block"><strong>Editorial Scope Proof:</strong> ${esc(j.scopeProof)}</div>
        <div class="prose-block"><strong>Plan B:</strong> ${esc(j.planB.name)} (${esc(j.planB.issn)}, ${esc(j.planB.quartile)}, ${j.planB.medianMo}m) &nbsp;|&nbsp; <strong>Plan C:</strong> ${esc(j.planC.name)} (${esc(j.planC.issn)}, ${esc(j.planC.quartile)}, ${j.planC.medianMo}m)</div>
        <div class="journal-decision-row">
          <select id="journalChoiceSelect" class="field-select">
            <option value="trial1"${ps.journalChoice === "trial1" ? " selected" : ""}>Use Trial #1 (${esc(j.name)})</option>
            <option value="planB"${ps.journalChoice === "planB" ? " selected" : ""}>Switch to Plan B (${esc(j.planB.name)})</option>
            <option value="planC"${ps.journalChoice === "planC" ? " selected" : ""}>Switch to Plan C (${esc(j.planC.name)})</option>
            <option value="custom"${ps.journalChoice === "custom" ? " selected" : ""}>Suggest Alternative Journal</option>
          </select>
          <input type="text" id="customJournalInput" class="field-input" placeholder="Optional journal note or alternative venue..." value="${esc(ps.customJournalNote)}" />
        </div>
      </div>
    </article>

    <article class="card">
      <div class="card-head"><span>What This Paper Provides — Contributions &amp; Physics</span><span>${esc(p.physicsMode.split(" (")[0])}</span></div>
      <div class="card-body">
        <div class="kv-grid">
          <div class="kv-item"><div class="kv-label">Input Modality</div><div class="kv-val">${esc(p.modality)}</div></div>
          <div class="kv-item"><div class="kv-label">Physical Nuisance Solved</div><div class="kv-val">${esc(p.nuisance)}</div></div>
        </div>
        <div class="prose-block"><strong>Core Mechanism:</strong> ${esc(p.coreMechanism)}</div>
        <div class="prose-block"><strong>How Physics Is Used:</strong> ${esc(p.physicsUsed)}</div>
        <ul class="highlight-list">${p.highlights.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>
        <details class="details-box">
          <summary>Full Abstract &amp; Keywords</summary>
          <p class="prose-block">${esc(p.abstract)}</p>
          <p class="prose-block"><strong>Keywords:</strong> ${esc(p.keywords)}</p>
        </details>
      </div>
    </article>

    <article class="card">
      <div class="card-head"><span>Key Empirical Results &amp; Camera-Ready Verification</span><span>SNI ${p.metrics.sni} (${p.metrics.contrib}/4)</span></div>
      <div class="card-body">
        <div class="prose-block"><strong>Headline Results &amp; Boundaries:</strong> ${esc(p.resultsFull)}</div>
        <div class="prose-block"><strong>Benchmarks &amp; Scope:</strong> ${esc(p.benchmarks)}</div>
        <div class="metric-strip">
          <span class="metric-pill">Camera ${p.metrics.camera}/100</span>
          <span class="metric-pill">Story ${p.metrics.story}/100</span>
          <span class="metric-pill">Plagiarism ${p.metrics.plag}%</span>
          <span class="metric-pill">8-Signal AI ${p.metrics.ai}%</span>
          <span class="metric-pill">3-Sup Cites ${esc(p.metrics.sup)}</span>
          <span class="metric-pill">0 Type-3 Fonts</span>
        </div>
        <div class="resource-links">
          <button type="button" class="res-link" data-open-doc="cover">View Cover Letter</button>
          <button type="button" class="res-link" data-open-doc="guide">View Submission Guide</button>
        </div>
      </div>
    </article>

    <article class="card">
      <div class="card-head"><span>Supervisor Comments &amp; Revision Notes (${ps.comments.length})</span><span>Commenting as [${esc(rev.code)}] ${esc(rev.name)}</span></div>
      <div class="card-body">
        <form class="comment-form" id="commentForm">
          <div class="comment-form-row">
            <select id="cmtCategory" class="field-select">
              <option value="General">General Feedback</option>
              <option value="Manuscript / Physics">Manuscript / Physics</option>
              <option value="Results / Tables">Results / Tables</option>
              <option value="Target Journal">Target Journal</option>
              <option value="Required Fix">Required Fix Before Submit</option>
            </select>
            <input type="text" id="cmtLocation" class="field-input" placeholder="Page / Section ref (e.g. p. 4, Table 2)" />
          </div>
          <textarea id="cmtText" class="field-textarea" placeholder="Add supervisor comment or revision note (Ctrl+Enter to save)..."></textarea>
          <button type="submit" class="btn-primary">Add Comment</button>
        </form>
        <div class="comment-list">
          ${ps.comments.length === 0 ? `<div class="empty-comments">No comments yet for ${esc(p.numStr)} ${esc(p.shortName)}.</div>` : ps.comments.map((c) => {
            const rInfo = reviewerMap[c.authorCode] || { color: "#334155" };
            return `<div class="comment-card${c.resolved ? " resolved" : ""}" style="border-left-color:${esc(rInfo.color)};">
              <div class="comment-head">
                <span class="rev-badge" style="background:${esc(rInfo.color)};">${esc(c.authorCode)}</span>
                <strong>${esc(c.authorName)}</strong>
                <span class="mini-tag">${esc(c.category)}</span>
                ${c.locationRef ? `<span class="mini-tag">${esc(c.locationRef)}</span>` : ""}
                ${c.resolved ? `<span class="mini-tag q1">Resolved</span>` : ""}
                <span style="margin-left:auto;color:#64748b;font-size:10.5px;">${esc(c.createdAt.replace("T", " ").replace("Z", " UTC"))}</span>
              </div>
              <div class="comment-text">${esc(c.text)}</div>
              <div class="comment-actions">
                <button type="button" class="cmt-act-btn" data-resolve-cmt="${esc(c.id)}">${c.resolved ? "Reopen" : "Mark Resolved"}</button>
                <button type="button" class="cmt-act-btn" data-edit-cmt="${esc(c.id)}">Edit</button>
                <button type="button" class="cmt-act-btn danger" data-delete-cmt="${esc(c.id)}">Delete</button>
              </div>
            </div>`;
          }).join("")}
        </div>
      </div>
    </article>`;
}

function renderAll(forceMain) {
  updateGlobalProgress();
  renderSidebar();
  renderDossier();
  renderPdfToolbar(activePaper(), forceMain);
}

function selectPaper(num) {
  state.session.activePaperNum = num;
  persist();
  renderAll(true);
  els.dossierPane.scrollTop = 0;
}

function bindEvents() {
  if (eventsBound) return;
  eventsBound = true;

  els.reviewerSelect.addEventListener("change", () => {
    state.session.activeReviewer = els.reviewerSelect.value;
    persist();
    renderDossier();
    showToast(`Active reviewer: ${reviewerMap[state.session.activeReviewer].name}`);
  });

  document.querySelectorAll(".seg-btn").forEach((btn) => btn.addEventListener("click", () => {
    applyLayout(btn.dataset.layout);
    persist();
  }));

  els.btnFullPdfToggle.addEventListener("click", () => {
    applyLayout(state.session.layoutMode === "pdf" ? "split" : "pdf");
    persist();
  });
  els.btnDownloadPdf.addEventListener("click", () => pdfViewer.downloadCurrent());

  els.btnTimelinePdf.addEventListener("click", () => {
    if (state.session.layoutMode === "dossier") applyLayout("split");
    loadVaultPdf(catalog.vaultTimelineEnc, "SUBMISSION_TIMELINE_BEST_ORDER_24_PAPERS.pdf");
    showToast("Decrypted Submission Timeline PDF");
  });
  els.btnStrategyPdf.addEventListener("click", () => {
    if (state.session.layoutMode === "dossier") applyLayout("split");
    loadVaultPdf(catalog.vaultStrategyEnc, "AUTHOR_FASTEST_ACCEPTANCE_STRATEGY_AND_PORTFOLIO_COMPARISON_24.pdf");
    showToast("Decrypted Full Strategy PDF");
  });
  els.btnSyncNow.addEventListener("click", async () => {
    if (!syncService.hasCloudConfig()) {
      els.syncRepoLabel.textContent = meta.stateRepo || "";
      els.syncModal.hidden = false;
      return;
    }
    const updated = await syncService.refreshFromCloud();
    showToast(updated ? "Merged latest supervisor updates" : "Already up to date");
  });
  els.syncBadge.addEventListener("click", () => {
    els.syncRepoLabel.textContent = meta.stateRepo || "";
    els.syncModal.hidden = false;
  });
  els.btnCloseSyncModal.addEventListener("click", () => { els.syncModal.hidden = true; });
  els.btnSaveSyncToken.addEventListener("click", async () => {
    await syncService.setBrowserToken(els.syncTokenInput.value);
    els.syncTokenInput.value = "";
    els.syncModal.hidden = true;
    state = await syncService.init();
    renderAll(false);
    showToast("Shared encrypted GitHub sync connected");
  });
  els.btnClearSyncToken.addEventListener("click", async () => {
    await syncService.setBrowserToken("");
    els.syncModal.hidden = true;
    showToast("Switched to local browser storage");
  });

  els.btnLockPortal.addEventListener("click", () => {
    sessionStorage.removeItem(SESSION_PASS_KEY);
    window.location.reload();
  });

  els.btnCloseDocModal.addEventListener("click", () => { els.docModal.hidden = true; });
  els.docModal.addEventListener("click", (ev) => { if (ev.target === els.docModal) els.docModal.hidden = true; });

  els.searchInput.addEventListener("input", () => {
    state.session.searchQuery = els.searchInput.value;
    persist();
    renderSidebar();
  });
  els.statusFilterRow.addEventListener("click", (ev) => {
    const btn = ev.target.closest(".filter-pill");
    if (!btn) return;
    state.session.statusFilter = btn.dataset.filter;
    els.statusFilterRow.querySelectorAll(".filter-pill").forEach((b) => b.classList.toggle("active", b === btn));
    persist();
    renderSidebar();
  });
  els.waveSidebarList.addEventListener("click", (ev) => {
    const wBtn = ev.target.closest("[data-toggle-wave]");
    if (wBtn) {
      state.session.collapsedWaves[wBtn.dataset.toggleWave] = !state.session.collapsedWaves[wBtn.dataset.toggleWave];
      persist();
      renderSidebar();
      return;
    }
    const pBtn = ev.target.closest("[data-select-paper]");
    if (pBtn) selectPaper(Number(pBtn.dataset.selectPaper));
  });
  els.btnPrevPaper.addEventListener("click", () => selectPaper(activePaper().num > 1 ? activePaper().num - 1 : catalog.papers.length));
  els.btnNextPaper.addEventListener("click", () => selectPaper(activePaper().num < catalog.papers.length ? activePaper().num + 1 : 1));
  els.pdfDocTabs.addEventListener("click", (ev) => {
    const tab = ev.target.closest(".pdf-tab");
    if (tab) loadVaultPdf(tab.dataset.pdfPath, tab.dataset.pdfName);
  });

  els.dossierPane.addEventListener("click", (ev) => {
    const p = activePaper();
    const ps = paperState(p.num);
    const rev = reviewerMap[state.session.activeReviewer] || catalog.reviewers[0];

    const docBtn = ev.target.closest("[data-open-doc]");
    if (docBtn) {
      const kind = docBtn.dataset.openDoc;
      els.docModalTitle.textContent = kind === "cover" ? `${p.numStr} ${p.shortName} — Cover Letter` : `${p.numStr} ${p.shortName} — Journal & Submission Guide`;
      els.docModalBody.textContent = kind === "cover" ? (p.docs?.coverLetter || "Not available") : (p.docs?.guideMd || "Not available");
      els.docModal.hidden = false;
      return;
    }

    const stBtn = ev.target.closest("[data-set-status]");
    if (stBtn) {
      const nextStatus = stBtn.dataset.setStatus;
      ps.status = nextStatus;
      ps.statusUpdatedAt = new Date().toISOString();
      if (nextStatus === "verified") {
        ps.verifiedAt = ps.statusUpdatedAt;
        ps.verifiedBy = `[${rev.code}] ${rev.name}`;
        if (rev.code in ps.supervisorSignoffs) ps.supervisorSignoffs[rev.code] = true;
        ps.journalApproved = true;
      } else if (nextStatus === "pending") {
        ps.verifiedAt = null;
        ps.verifiedBy = null;
      }
      persist();
      renderAll(false);
      showToast(`${p.numStr} ${p.shortName} -> ${nextStatus.replace("_", " ")}`);
      return;
    }

    const resBtn = ev.target.closest("[data-resolve-cmt]");
    if (resBtn) {
      const c = ps.comments.find((x) => x.id === resBtn.dataset.resolveCmt);
      if (c) { c.resolved = !c.resolved; c.updatedAt = new Date().toISOString(); persist(); renderAll(false); }
      return;
    }
    const editBtn = ev.target.closest("[data-edit-cmt]");
    if (editBtn) {
      const c = ps.comments.find((x) => x.id === editBtn.dataset.editCmt);
      if (c) {
        const updated = window.prompt("Edit comment:", c.text);
        if (updated !== null && updated.trim()) { c.text = updated.trim(); c.updatedAt = new Date().toISOString(); persist(); renderAll(false); }
      }
      return;
    }
    const delBtn = ev.target.closest("[data-delete-cmt]");
    if (delBtn) {
      ps.comments = ps.comments.filter((x) => x.id !== delBtn.dataset.deleteCmt);
      persist();
      renderAll(false);
      showToast("Comment deleted");
    }
  });

  els.dossierPane.addEventListener("change", (ev) => {
    const p = activePaper();
    const ps = paperState(p.num);
    const t = ev.target;
    if (t.dataset && t.dataset.signoff) { ps.supervisorSignoffs[t.dataset.signoff] = t.checked; ps.statusUpdatedAt = new Date().toISOString(); persist(); renderAll(false); }
    else if (t.id === "chkJournalApproved") { ps.journalApproved = t.checked; ps.statusUpdatedAt = new Date().toISOString(); persist(); renderAll(false); }
    else if (t.id === "journalChoiceSelect") { ps.journalChoice = t.value; ps.statusUpdatedAt = new Date().toISOString(); persist(); showToast("Updated journal choice"); }
    else if (t.id === "customJournalInput") { ps.customJournalNote = t.value.trim(); ps.statusUpdatedAt = new Date().toISOString(); persist(); showToast("Saved journal note"); }
  });

  els.dossierPane.addEventListener("submit", (ev) => {
    if (ev.target.id !== "commentForm") return;
    ev.preventDefault();
    const text = document.getElementById("cmtText").value.trim();
    if (!text) return;
    const p = activePaper();
    const ps = paperState(p.num);
    const rev = reviewerMap[state.session.activeReviewer] || catalog.reviewers[0];
    const now = new Date().toISOString();
    ps.comments.unshift({
      id: `c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      authorCode: rev.code,
      authorName: rev.name,
      category: document.getElementById("cmtCategory").value,
      locationRef: document.getElementById("cmtLocation").value.trim(),
      text,
      createdAt: now,
      updatedAt: now,
      resolved: false,
    });
    persist();
    renderAll(false);
    showToast("Comment saved & synced");
  });

  els.dossierPane.addEventListener("keydown", (ev) => {
    if (ev.target.id === "cmtText" && ev.ctrlKey && ev.key === "Enter") document.getElementById("commentForm").requestSubmit();
  });

  els.btnExportMd.addEventListener("click", () => { syncService.exportMarkdown(state); showToast("Exported SUPERVISOR_VERIFICATION_REPORT.md"); });
  els.btnExportJson.addEventListener("click", () => { syncService.exportJson(state); showToast("Exported supervisor_review_state.json"); });
  els.btnImportJson.addEventListener("click", () => els.importFileInput.click());
  els.importFileInput.addEventListener("change", async () => {
    const file = els.importFileInput.files[0];
    if (!file) return;
    try {
      state = syncService.normalize(JSON.parse(await file.text()));
      syncService.save(state);
      syncUiControlsFromState();
      renderAll(true);
      showToast("Imported & synced supervisor state");
    } catch (_e) { showToast("Invalid JSON file"); }
    els.importFileInput.value = "";
  });
}

function syncUiControlsFromState() {
  els.reviewerSelect.value = state.session.activeReviewer || "WG";
  els.searchInput.value = state.session.searchQuery || "";
  applyLayout(state.session.layoutMode || "split");
  els.statusFilterRow.querySelectorAll(".filter-pill").forEach((b) => b.classList.toggle("active", b.dataset.filter === (state.session.statusFilter || "all")));
}

async function unlockWithPassphrase(passphrase, remember) {
  els.btnUnlock.disabled = true;
  els.btnUnlock.textContent = "Deriving AES-256 Key & Decrypting...";
  els.lockError.hidden = true;
  try {
    if (!meta) {
      const mResp = await fetch("vault/meta.json", { cache: "no-store" });
      if (!mResp.ok) throw new Error("Missing vault metadata");
      meta = await mResp.json();
    }
    const masterKey = await deriveMasterKey(passphrase, meta.saltB64, meta.iterations);
    const catResp = await fetch("vault/catalog.enc", { cache: "no-store" });
    if (!catResp.ok) throw new Error("Missing encrypted catalog");
    catalog = await decryptJson(masterKey, await catResp.arrayBuffer());

    let sealedSyncConfig = null;
    if (meta.hasSealedSync) {
      try {
        const sResp = await fetch("vault/sync.enc", { cache: "no-store" });
        if (sResp.ok) sealedSyncConfig = await decryptJson(masterKey, await sResp.arrayBuffer());
      } catch (_e) { /* optional */ }
    }

    if (remember) sessionStorage.setItem(SESSION_PASS_KEY, passphrase);
    else sessionStorage.removeItem(SESSION_PASS_KEY);

    reviewerMap = Object.fromEntries(catalog.reviewers.map((r) => [r.code, r]));
    paperMap = Object.fromEntries(catalog.papers.map((p) => [p.num, p]));
    document.title = catalog.portalTitle || "Academic Review Portal";
    els.portalBrandTitle.textContent = catalog.portalTitle || "Academic Review Portal";
    els.portalBrandSub.textContent = catalog.portalSubtitle || "Encrypted Review Vault";

    els.reviewerSelect.innerHTML = catalog.reviewers
      .map((r) => `<option value="${esc(r.code)}">[${esc(r.code)}] ${esc(r.name)}</option>`)
      .join("");

    pdfViewer = new EncryptedPdfCanvasViewer({
      viewport: els.pdfViewport,
      pageInfoEl: els.pdfPageInfo,
      zoomInfoEl: els.pdfZoomInfo,
      btnPrev: els.btnPdfPrev,
      btnNext: els.btnPdfNext,
      btnZoomOut: els.btnPdfZoomOut,
      btnZoomIn: els.btnPdfZoomIn,
      btnZoomFit: els.btnPdfZoomFit,
      masterKey,
    });

    syncService = new EncryptedCloudSyncService({
      catalog,
      masterKey,
      meta,
      sealedSyncConfig,
      onSyncBadge: setSyncBadge,
      onRemoteMerge: (merged) => {
        state = merged;
        renderAll(false);
        showToast("Synced latest remote supervisor updates");
      },
    });

    state = await syncService.init();
    bindEvents();
    els.lockScreen.hidden = true;
    els.portalRoot.hidden = false;
    syncUiControlsFromState();
    renderAll(true);
  } catch (_err) {
    sessionStorage.removeItem(SESSION_PASS_KEY);
    els.lockError.textContent = "Invalid passphrase or corrupted vault. Please try again.";
    els.lockError.hidden = false;
    els.passphraseInput.focus();
    els.passphraseInput.select();
  } finally {
    els.btnUnlock.disabled = false;
    els.btnUnlock.textContent = "Decrypt & Open Portal";
  }
}

els.unlockForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const pass = els.passphraseInput.value;
  if (!pass) return;
  unlockWithPassphrase(pass, els.rememberSessionChk.checked);
});

// Auto-resume within the same open tab if unlocked earlier
const cachedPass = sessionStorage.getItem(SESSION_PASS_KEY);
if (cachedPass) {
  els.passphraseInput.value = cachedPass;
  unlockWithPassphrase(cachedPass, true);
}
