const { Plugin, PluginSettingTab, Setting, Notice, requestUrl, TFile, TFolder } = require("obsidian");
const DEFAULTS = { token: "", owner: "", repo: "", branch: "main", subfolder: "", delaySec: 20, autoPush: true, ignore: ".obsidian\n.trash" };

function b64(buf) { const b = new Uint8Array(buf); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); }
async function blobSha(buf) { // git blob hash, so unchanged files are never re-pushed
  const head = new TextEncoder().encode(`blob ${buf.byteLength}\0`), all = new Uint8Array(head.length + buf.byteLength);
  all.set(head, 0); all.set(new Uint8Array(buf), head.length);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-1", all))].map(x => x.toString(16).padStart(2, "0")).join("");
}
const enc = p => p.split("/").map(encodeURIComponent).join("/");

module.exports = class GithubNotesSync extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.pending = new Map(); this.busy = false; this.timer = null;
    this.status = this.addStatusBarItem(); this.setStatus("ready");
    this.addSettingTab(new SyncTab(this.app, this));
    this.addCommand({ id: "push-all", name: "Push entire vault to GitHub", callback: () => this.pushAll() });
    this.addCommand({ id: "push-now", name: "Push pending changes now", callback: () => this.flush() });
    this.app.workspace.onLayoutReady(() => {
      const v = this.app.vault;
      this.registerEvent(v.on("create", f => this.queue(f.path, "put")));
      this.registerEvent(v.on("modify", f => this.queue(f.path, "put")));
      this.registerEvent(v.on("delete", f => this.queue(f.path, f instanceof TFolder ? "deldir" : "delete")));
      this.registerEvent(v.on("rename", (f, old) => {
        if (f instanceof TFolder) { this.queue(old, "deldir"); v.getFiles().filter(x => x.path.startsWith(f.path + "/")).forEach(x => this.queue(x.path, "put")); }
        else { this.queue(old, "delete"); this.queue(f.path, "put"); }
      }));
    });
  }
  onunload() { clearTimeout(this.timer); }
  setStatus(t) { this.status.setText("GitHub: " + t); }
  ready() { const s = this.settings; return s.token && s.owner && s.repo; }
  ignored(p) { return this.settings.ignore.split("\n").map(x => x.trim()).filter(Boolean).some(x => p === x || p.startsWith(x + "/")); }
  rp(p) { const s = this.settings.subfolder.replace(/^\/|\/$/g, ""); return s ? s + "/" + p : p; }
  queue(path, op) {
    if (this.ignored(path)) return;
    this.pending.set(path, op); this.setStatus(`${this.pending.size} pending`);
    if (this.settings.autoPush) { clearTimeout(this.timer); this.timer = setTimeout(() => this.flush(), this.settings.delaySec * 1000); }
  }
  api(method, url, body) {
    const s = this.settings;
    return requestUrl({ url: `https://api.github.com/repos/${s.owner}/${s.repo}${url}`, method, throw: false, contentType: "application/json",
      headers: { Authorization: "Bearer " + s.token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      body: body ? JSON.stringify(body) : undefined });
  }
  async remoteTree() {
    const r = await this.api("GET", `/git/trees/${encodeURIComponent(this.settings.branch)}?recursive=1`);
    if (r.status === 404 || r.status === 409) return new Map(); // empty repo or new branch
    if (r.status !== 200) throw new Error(`${r.status} ${r.json?.message || ""}`);
    return new Map(r.json.tree.filter(e => e.type === "blob").map(e => [e.path, e.sha]));
  }
  async put(path, remote) {
    const f = this.app.vault.getAbstractFileByPath(path); if (!(f instanceof TFile)) return 0;
    const buf = await this.app.vault.readBinary(f), key = this.rp(path), sha = await blobSha(buf);
    if (remote.get(key) === sha) return 0;
    const r = await this.api("PUT", `/contents/${enc(key)}`, { message: `Update ${path}`, content: b64(buf), branch: this.settings.branch, sha: remote.get(key) });
    if (r.status !== 200 && r.status !== 201) throw new Error(`${path}: ${r.status} ${r.json?.message || ""}`);
    remote.set(key, r.json.content.sha); return 1;
  }
  async remove(key, remote) {
    if (!remote.has(key)) return 0;
    const r = await this.api("DELETE", `/contents/${enc(key)}`, { message: `Delete ${key}`, sha: remote.get(key), branch: this.settings.branch });
    if (r.status !== 200) throw new Error(`${key}: ${r.status} ${r.json?.message || ""}`);
    remote.delete(key); return 1;
  }
  async flush() {
    if (this.busy || !this.pending.size) return;
    if (!this.ready()) return new Notice("GitHub Notes Sync: add token, owner and repo in settings.");
    this.busy = true; const batch = new Map(this.pending); this.pending.clear(); this.setStatus("syncing…");
    try {
      const remote = await this.remoteTree(); let n = 0;
      for (const [path, op] of batch) {
        if (op === "put") n += await this.put(path, remote);
        else if (op === "delete") n += await this.remove(this.rp(path), remote);
        else for (const k of [...remote.keys()]) if (k.startsWith(this.rp(path) + "/")) n += await this.remove(k, remote);
      }
      this.setStatus(n ? `pushed ${n} file${n > 1 ? "s" : ""}` : "up to date");
    } catch (e) {
      console.error(e); for (const [p, o] of batch) if (!this.pending.has(p)) this.pending.set(p, o);
      this.setStatus("error"); new Notice("GitHub sync failed: " + e.message);
    } finally { this.busy = false; }
  }
  async pushAll() { this.app.vault.getFiles().forEach(f => this.queue(f.path, "put")); clearTimeout(this.timer); await this.flush(); }
};

class SyncTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const c = this.containerEl, s = this.plugin.settings; c.empty();
    const save = () => this.plugin.saveData(s);
    const text = (name, desc, key, ph, pw) => new Setting(c).setName(name).setDesc(desc).addText(t => {
      t.setPlaceholder(ph || "").setValue(String(s[key])).onChange(async v => { s[key] = key === "delaySec" ? Math.max(5, +v || 20) : v.trim(); await save(); });
      if (pw) t.inputEl.type = "password";
    });
    text("GitHub token", "Fine-grained token with Contents: read & write on the notes repo only.", "token", "github_pat_…", true);
    text("Owner", "Your GitHub username or organization.", "owner", "octocat");
    text("Repository", "Create it first; private is fine.", "repo", "my-notes");
    text("Branch", "", "branch", "main");
    text("Subfolder", "Optional. Push the vault into this folder of the repo.", "subfolder", "");
    text("Delay (seconds)", "Wait this long after your last edit before pushing.", "delaySec", "20");
    new Setting(c).setName("Auto-push").setDesc("Push changes automatically after the delay.").addToggle(t => t.setValue(s.autoPush).onChange(async v => { s.autoPush = v; await save(); }));
    new Setting(c).setName("Ignore").setDesc("One path per line. These are never pushed.").addTextArea(t => t.setValue(s.ignore).onChange(async v => { s.ignore = v; await save(); }));
  }
}
