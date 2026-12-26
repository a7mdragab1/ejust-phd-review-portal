/**
 * Encrypted Shared Cloud Persistence (Private GitHub Repo Contents API) +
 * Immediate localStorage Mirror + Automatic 409 Conflict Merge.
 */
import { b64ToBytes, bytesToB64, decryptJson, encryptJson } from "./vault_crypto.js";

const LOCAL_STATE_KEY = "ejust_pinn_ghpages_state_v1";
const LOCAL_TOKEN_ENC_KEY = "ejust_pinn_ghpages_sync_tok_enc_v1";

export class EncryptedCloudSyncService {
  constructor(opts) {
    this.catalog = opts.catalog;
    this.masterKey = opts.masterKey;
    this.meta = opts.meta;
    this.onSyncBadge = opts.onSyncBadge;
    this.onRemoteMerge = opts.onRemoteMerge;

    this.syncConfig = opts.sealedSyncConfig || null; // { owner, repo, branch, path, token }
    this.remoteSha = null;
    this.saveTimer = null;
    this.pendingState = null;
    this.isSaving = false;
    this.pollHandle = null;
  }

  defaultState() {
    const papers = {};
    for (const p of this.catalog.papers) {
      papers[String(p.num)] = {
        status: "pending",
        statusUpdatedAt: null,
        verifiedAt: null,
        verifiedBy: null,
        supervisorSignoffs: { WG: false, AG: false, TO: false },
        journalApproved: false,
        journalChoice: "trial1",
        customJournalNote: "",
        comments: [],
      };
    }
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      session: {
        activePaperNum: 1,
        activeReviewer: "WG",
        layoutMode: "split",
        statusFilter: "all",
        searchQuery: "",
        collapsedWaves: {},
      },
      papers,
    };
  }

  normalize(raw) {
    const base = this.defaultState();
    if (!raw || typeof raw !== "object") return base;
    base.updatedAt = raw.updatedAt || base.updatedAt;
    if (raw.session && typeof raw.session === "object") {
      base.session = { ...base.session, ...raw.session };
    }
    if (raw.papers && typeof raw.papers === "object") {
      for (const k of Object.keys(base.papers)) {
        const src = raw.papers[k];
        if (!src || typeof src !== "object") continue;
        base.papers[k] = {
          ...base.papers[k],
          ...src,
          supervisorSignoffs: { ...base.papers[k].supervisorSignoffs, ...(src.supervisorSignoffs || {}) },
          comments: Array.isArray(src.comments) ? src.comments : [],
        };
      }
    }
    return base;
  }

  mergeStates(localRaw, remoteRaw) {
    const loc = this.normalize(localRaw);
    const rem = this.normalize(remoteRaw);
    const merged = this.normalize(loc);
    // Keep local UI session preferences (current paper/filter/reviewer)
    merged.session = { ...loc.session };
    merged.updatedAt = new Date().toISOString();

    for (const k of Object.keys(merged.papers)) {
      const lp = loc.papers[k];
      const rp = rem.papers[k];
      const lTs = Date.parse(lp.statusUpdatedAt || lp.verifiedAt || "1970-01-01T00:00:00Z") || 0;
      const rTs = Date.parse(rp.statusUpdatedAt || rp.verifiedAt || "1970-01-01T00:00:00Z") || 0;
      const win = rTs > lTs ? rp : lp;
      const lose = rTs > lTs ? lp : rp;

      // Union supervisor sign-offs (preserving approvals from different supervisors)
      const signoffs = {
        WG: Boolean(lp.supervisorSignoffs.WG || rp.supervisorSignoffs.WG),
        AG: Boolean(lp.supervisorSignoffs.AG || rp.supervisorSignoffs.AG),
        TO: Boolean(lp.supervisorSignoffs.TO || rp.supervisorSignoffs.TO),
      };

      // Union comments by ID, preferring latest updatedAt
      const cmtMap = new Map();
      for (const c of [...rp.comments, ...lp.comments]) {
        if (!c || !c.id) continue;
        const prev = cmtMap.get(c.id);
        if (!prev || (Date.parse(c.updatedAt || c.createdAt || "") || 0) >= (Date.parse(prev.updatedAt || prev.createdAt || "") || 0)) {
          cmtMap.set(c.id, c);
        }
      }
      const comments = Array.from(cmtMap.values()).sort(
        (a, b) => (Date.parse(b.createdAt || "") || 0) - (Date.parse(a.createdAt || "") || 0),
      );

      merged.papers[k] = {
        ...win,
        supervisorSignoffs: signoffs,
        journalApproved: Boolean(win.journalApproved || lose.journalApproved),
        customJournalNote: win.customJournalNote || lose.customJournalNote || "",
        comments,
      };
    }
    return merged;
  }

  hasCloudConfig() {
    return Boolean(this.syncConfig && this.syncConfig.owner && this.syncConfig.repo && this.syncConfig.token);
  }

  async loadBrowserTokenFallback() {
    if (this.hasCloudConfig()) return;
    try {
      const b64 = localStorage.getItem(LOCAL_TOKEN_ENC_KEY);
      if (!b64) return;
      const parsed = await decryptJson(this.masterKey, b64ToBytes(b64));
      if (parsed && parsed.token && this.meta.stateRepo) {
        const [owner, repo] = this.meta.stateRepo.split("/");
        this.syncConfig = { owner, repo, branch: "main", path: "review_state.enc", token: parsed.token };
      }
    } catch (_err) {
      /* ignore invalid local token */
    }
  }

  async setBrowserToken(token) {
    const clean = (token || "").trim();
    if (!clean) {
      localStorage.removeItem(LOCAL_TOKEN_ENC_KEY);
      this.syncConfig = null;
      this.remoteSha = null;
      this.onSyncBadge("offline", "Local Mode · Connect Sync");
      return;
    }
    const enc = await encryptJson(this.masterKey, { token: clean });
    localStorage.setItem(LOCAL_TOKEN_ENC_KEY, bytesToB64(enc));
    const [owner, repo] = (this.meta.stateRepo || "").split("/");
    this.syncConfig = { owner, repo, branch: "main", path: "review_state.enc", token: clean };
    this.remoteSha = null;
  }

  _apiUrl() {
    const c = this.syncConfig;
    return `https://api.github.com/repos/${c.owner}/${c.repo}/contents/${c.path}`;
  }

  _headers() {
    return {
      Authorization: `Bearer ${this.syncConfig.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  async fetchRemoteState() {
    if (!this.hasCloudConfig()) return null;
    const resp = await fetch(`${this._apiUrl()}?ref=${encodeURIComponent(this.syncConfig.branch || "main")}&_=${Date.now()}`, {
      headers: this._headers(),
      cache: "no-store",
    });
    if (resp.status === 404) {
      this.remoteSha = null;
      return { exists: false, state: null };
    }
    if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
    const data = await resp.json();
    this.remoteSha = data.sha;
    const rawEnc = b64ToBytes(data.content || "");
    const decoded = await decryptJson(this.masterKey, rawEnc);
    return { exists: true, state: this.normalize(decoded) };
  }

  async pushRemoteState(state, attempt = 0) {
    if (!this.hasCloudConfig()) return state;
    const encBytes = await encryptJson(this.masterKey, state);
    const body = {
      message: `sync: supervisor review state (${new Date().toISOString()})`,
      content: bytesToB64(encBytes),
      branch: this.syncConfig.branch || "main",
    };
    if (this.remoteSha) body.sha = this.remoteSha;

    const resp = await fetch(this._apiUrl(), {
      method: "PUT",
      headers: { ...this._headers(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (resp.status === 409 && attempt < 2) {
      // Optimistic concurrency conflict: pull remote, merge both supervisors' edits, retry!
      const rem = await this.fetchRemoteState();
      const merged = rem && rem.state ? this.mergeStates(state, rem.state) : state;
      localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(merged));
      return this.pushRemoteState(merged, attempt + 1);
    }
    if (!resp.ok) throw new Error(`GitHub Sync PUT ${resp.status}`);
    const out = await resp.json();
    if (out.content && out.content.sha) this.remoteSha = out.content.sha;
    return state;
  }

  readLocal() {
    try {
      const s = localStorage.getItem(LOCAL_STATE_KEY);
      return s ? this.normalize(JSON.parse(s)) : null;
    } catch (_e) {
      return null;
    }
  }

  async init() {
    await this.loadBrowserTokenFallback();
    const localState = this.readLocal();
    if (!this.hasCloudConfig()) {
      const st = localState || this.defaultState();
      localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(st));
      this.onSyncBadge("offline", "Browser Saved · Connect Sync");
      return st;
    }

    try {
      this.onSyncBadge("saving", "Connecting GitHub Sync...");
      const rem = await this.fetchRemoteState();
      let finalState;
      if (rem && rem.exists && rem.state) {
        finalState = localState ? this.mergeStates(localState, rem.state) : rem.state;
      } else {
        finalState = localState || this.defaultState();
        await this.pushRemoteState(finalState);
      }
      localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(finalState));
      this.onSyncBadge("cloud", "Cloud Sync: LIVE");
      this._startPolling();
      return finalState;
    } catch (_err) {
      const st = localState || this.defaultState();
      localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(st));
      this.onSyncBadge("offline", "Sync Error · Local Backup");
      return st;
    }
  }

  _startPolling() {
    if (this.pollHandle) clearInterval(this.pollHandle);
    this.pollHandle = setInterval(() => this.refreshFromCloud(), 25000);
  }

  async refreshFromCloud() {
    if (!this.hasCloudConfig() || this.isSaving) return false;
    try {
      const prevSha = this.remoteSha;
      const rem = await this.fetchRemoteState();
      if (rem && rem.exists && rem.state && this.remoteSha !== prevSha) {
        const local = this.readLocal() || this.defaultState();
        const merged = this.mergeStates(local, rem.state);
        localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(merged));
        this.onRemoteMerge?.(merged);
        this.onSyncBadge("cloud", "Cloud Sync: Updated");
        return true;
      }
      this.onSyncBadge("cloud", "Cloud Sync: LIVE");
      return false;
    } catch (_err) {
      this.onSyncBadge("offline", "Sync Offline · Local");
      return false;
    }
  }

  save(state) {
    state.updatedAt = new Date().toISOString();
    localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(state));
    if (!this.hasCloudConfig()) {
      this.onSyncBadge("offline", "Browser Saved · Connect Sync");
      return;
    }
    this.pendingState = state;
    this.onSyncBadge("saving", "Encrypting & Syncing...");
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._flush(), 500);
  }

  async _flush() {
    if (this.isSaving || !this.pendingState) return;
    this.isSaving = true;
    const toSend = this.pendingState;
    this.pendingState = null;
    try {
      const saved = await this.pushRemoteState(toSend);
      if (saved !== toSend) this.onRemoteMerge?.(saved);
      this.onSyncBadge("cloud", "Cloud Sync: Saved");
    } catch (_err) {
      this.onSyncBadge("offline", "Sync Retry Needed · Local");
    } finally {
      this.isSaving = false;
      if (this.pendingState) this._flush();
    }
  }

  buildMarkdownReport(state) {
    let verified = 0; let changes = 0; let pending = 0; let totalC = 0; let openC = 0;
    for (const p of this.catalog.papers) {
      const ps = state.papers[String(p.num)];
      if (ps.status === "verified") verified += 1;
      else if (ps.status === "changes_requested") changes += 1;
      else pending += 1;
      for (const c of ps.comments) { totalC += 1; if (!c.resolved) openC += 1; }
    }
    const lines = [
      "# Supervisor Verification & Review Report — 24-Paper PhD Portfolio",
      "",
      `- **Exported (UTC):** \`${new Date().toISOString()}\``,
      `- **Progress:** **\`${verified}/24\` Verified** · \`${changes}\` Changes Requested · \`${pending}\` Pending · \`${totalC}\` Comments (\`${openC}\` Open)`,
      "",
      "| `#` | Paper | Target Journal (`Q`) | Status | WG | AG | TO | Journal OK | Choice / Note | Comments |",
      "| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- | :---: |",
    ];
    for (const p of this.catalog.papers) {
      const ps = state.papers[String(p.num)];
      const so = ps.supervisorSignoffs;
      const stLbl = ps.status === "verified" ? "VERIFIED" : ps.status === "changes_requested" ? "CHANGES" : "Pending";
      const openN = ps.comments.filter((c) => !c.resolved).length;
      const jCol = `\`${ps.journalChoice}\`` + (ps.customJournalNote ? ` (${ps.customJournalNote})` : "");
      lines.push(`| \`${p.numStr}\` | **${p.shortName}** | ${p.journal.name} (\`${p.journal.quartile}\`) | **${stLbl}** | ${so.WG ? "YES" : "—"} | ${so.AG ? "YES" : "—"} | ${so.TO ? "YES" : "—"} | ${ps.journalApproved ? "YES" : "—"} | ${jCol} | \`${openN}/${ps.comments.length}\` |`);
    }
    lines.push("", "## Detailed Supervisor Comments", "");
    let any = false;
    for (const p of this.catalog.papers) {
      const ps = state.papers[String(p.num)];
      if (!ps.comments.length) continue;
      any = true;
      lines.push(`### \`${p.numStr}\` — ${p.shortName} (*${p.journal.name}*)`);
      for (const c of ps.comments) {
        const flag = c.resolved ? "[RESOLVED]" : "[OPEN]";
        const loc = c.locationRef ? ` · \`${c.locationRef}\`` : "";
        lines.push(`- ${flag} **[${c.authorCode}] ${c.authorName}** (\`${c.category}\`${loc}, \`${c.createdAt}\`): ${c.text}`);
      }
      lines.push("");
    }
    if (!any) lines.push("_No supervisor comments recorded yet._", "");
    return lines.join("\n");
  }

  downloadFile(filename, text, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  exportMarkdown(state) {
    this.downloadFile("SUPERVISOR_VERIFICATION_REPORT.md", this.buildMarkdownReport(state), "text/markdown;charset=utf-8");
  }

  exportJson(state) {
    this.downloadFile("supervisor_review_state.json", JSON.stringify(state, null, 2) + "\n", "application/json;charset=utf-8");
  }
}
