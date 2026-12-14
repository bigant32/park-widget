/*
 * uf-park-widget-cp - park and cherry-pick merge for the WxCC Agent Desktop. No conference bridge, no middleware.
 *
 * Based on Cisco's wxsd-sales/wxcc-voice-cherry-picker sample: parked patients wait in a manually assignable
 * queue; to join one with the on-call, the Park Hold flow sends the patient to the operator's own Webex Calling
 * extension and the two calls are merged on the operator's line.
 *
 * Park caller (patient's call):
 *   writes ParkKey / ParkAgentId / ParkRole=patient on the call and blind-transfers it to the Park Hold entry point.
 * Parked list + Retrieve (tasks-api="on"):
 *   GET /v1/tasks lists queued calls in park-queue-id for every operator; Retrieve = POST /v1/tasks/{id}/assign
 *   (only with no call on the desktop: Assign needs a free voice slot).
 * Conference patient / Send on-call (on the on-call's call, ParkRole=oncall):
 *   writes ParkJoin = the patient's ParkKey and ParkJoinTo = this operator's extension on the on-call's call.
 *   The Park Hold flow finds that with the Search API and blind-transfers the patient to ParkJoinTo.
 *   auto-merge="on" (Webex Calling lines): the widget watches the operator's calls with the Webex Calling call
 *   control API (GET /telephony/calls), answers the patient's call (POST /telephony/calls/answer), then
 *     Conference patient -> POST /telephony/conference {callIds:[on-call leg, patient leg]}
 *     Send on-call       -> POST /telephony/calls/transfer {callId1, callId2} (connects them, drops the operator)
 *   auto-merge="off" (or CUCM phones): the widget tells the operator to answer and press Conference / Transfer.
 *
 * Layout attributes
 *   operators         JSON: [{"agentId":"<WxCC agent ID>","name":"OPER01","directLine":"+13525550100","extension":"10031"}]
 *   park-target       Park Hold entry point ID;  park-target-type  entryPoint | entrypointDialNumber | dialNumber
 *   tasks-api         "on" (default) for the shared list and Retrieve; "off" = this PC's own parks only
 *   wxcc-api-base     e.g. https://api.wxcc-us1.cisco.com
 *   park-queue-id     Q_PARK_HOLD's queue ID
 *   auto-merge        "on" to merge with the Webex Calling API, "off" to merge on the phone (default off)
 *   calling-api-base  Webex Calling API base (default https://webexapis.com/v1)
 *   join-timeout-sec  how long to wait for the patient to ring in (default 45)
 *   park-timeout-sec  must match the Park Hold flow's recall timer (default 900); display only
 *   darkmode          $STORE.app.darkMode
 * Layout properties: task ($STORE.agentContact.taskSelected), agentId, agentName, accessToken ($STORE.auth.accessToken)
 * Global variables (String, agent viewable + editable, reportable): ParkKey, ParkAgentId, ParkRole, ParkJoin, ParkJoinTo
 */
import { Desktop } from "@wxcc-desktop/sdk";

const SDK = (typeof window !== "undefined" && window.__UF_PARK_SDK_MOCK__) || Desktop;
let sdkReady = false;
function initSdk() {
  if (sdkReady) return;
  try { SDK.config.init({ widgetName: "uf-park-widget-cp", widgetProvider: "UF Health" }); sdkReady = true; }
  catch (e) { console.warn("[uf-park] SDK init failed", e); }
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mmss = (s) => { s = Math.max(0, s | 0); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
const last10 = (n) => String(n || "").replace(/\D/g, "").slice(-10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RECALL_GRACE_MS = 3 * 60 * 1000;    // drop a timed-out park from this PC's list this long after the recall
const LIVE = ["connecting", "alerting", "connected", "held", "remoteHeld"];

const CSS = `
:host{display:block;font-family:Inter,"CiscoSansTT Regular",system-ui,sans-serif;font-size:13px;--fg:#1B1F24;--muted:#4A525E;--bg:#fff;--soft:#F4F6F8;--line:#C3C9D1;--accent:#0A60C2;color:var(--fg)}
:host([darkmode="true"]){--fg:#ECEFF3;--muted:#AEB6C1;--bg:#1E2226;--soft:#2A2F35;--line:#4A525E;--accent:#4C9DF0}
*{box-sizing:border-box}.w{background:var(--bg);padding:14px;display:flex;flex-direction:column;gap:12px;min-height:100%}
h2{margin:0;font-size:16px}h3{margin:6px 0 0;font-size:12px;letter-spacing:.06em;color:var(--muted)}
.box{border:1px solid var(--line);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:8px}
.hi{border:2px solid var(--accent)}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.muted{color:var(--muted);font-size:12px}
input{height:32px;border:1px solid var(--line);border-radius:6px;padding:0 8px;font:inherit;background:var(--bg);color:var(--fg);flex:1 1 200px}
button{min-height:36px;padding:0 14px;border-radius:18px;border:1px solid var(--line);background:var(--bg);color:var(--fg);font:inherit;font-weight:600;cursor:pointer}
button:disabled{opacity:.5;cursor:default}button.pri{background:var(--accent);border-color:var(--accent);color:#fff}
button.park{background:#F5A623;border-color:#D98A00;color:#3A2400}
.msg{padding:8px 10px;border-radius:8px;font-weight:600}.ok{background:#E7F4EA;color:#14532D}.err{background:#FDE7E4;color:#8E1B10}
.warn{background:#FFF6E5;color:#6B3A00;border:1px solid #F0C36D;border-radius:8px;padding:8px 10px;font-size:12px}
.card{border:1px solid var(--line);border-radius:8px;padding:10px;display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap}
.card.recall{background:#FFF6E5;color:#3A2400;border-color:#F0C36D}.name{font-weight:700;font-size:14px}
ol{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:4px}li.done{color:#1E7B34}li.cur{font-weight:700}
.bar{height:6px;border-radius:3px;background:var(--soft);overflow:hidden}.bar>i{display:block;height:100%;background:var(--accent)}`;

class UfParkWidgetCp extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._task = null; this._agentId = ""; this.agentName = ""; this.accessToken = "";
    this.remote = null; this.remoteErr = ""; this.lastPoll = 0; this.polling = false;
    this.flash = null; this.busy = false; this.note = ""; this.join = null;
  }
  static get observedAttributes() { return ["operators", "park-target", "park-target-type", "tasks-api", "wxcc-api-base", "park-queue-id", "auto-merge", "calling-api-base", "join-timeout-sec", "park-timeout-sec", "darkmode"]; }
  attributeChangedCallback() { this.render(); }
  connectedCallback() { initSdk(); this.timer = setInterval(() => this.tick(), 1000); this.render(); }
  disconnectedCallback() { clearInterval(this.timer); }

  get agentId() { return this._agentId; }
  set agentId(v) { this._agentId = v || ""; this.render(); }
  get task() { return this._task; }
  set task(t) {
    const prev = this.iid();
    this._task = t || null;
    if (this.iid() !== prev) {
      this.flash = null;
      // A join belongs to the on-call's call; once that call is gone there is nothing left to merge or show.
      if (this.join && this.join.iid !== this.iid()) { this.join.cancelled = true; this.join = null; }
      this.onTaskChanged(); this.render();
    }
  }

  /* ---------- config ---------- */
  operators() { try { return JSON.parse(this.getAttribute("operators") || "[]"); } catch (e) { return []; } }
  me() { return this.operators().find((o) => o.agentId === this._agentId) || null; }
  num(attr, dflt) { return parseInt(this.getAttribute(attr) || String(dflt), 10) || dflt; }
  joinTimeoutMs() { return 1000 * this.num("join-timeout-sec", 45); }
  timeoutMs() { return 1000 * this.num("park-timeout-sec", 900); }
  tasksApi() { return (this.getAttribute("tasks-api") || "on").toLowerCase() !== "off" && !!this.getAttribute("wxcc-api-base") && !!this.getAttribute("park-queue-id"); }
  autoMerge() { return (this.getAttribute("auto-merge") || "").toLowerCase() === "on"; }
  apiBase() { return (this.getAttribute("wxcc-api-base") || "").replace(/\/$/, ""); }
  callingBase() { return (this.getAttribute("calling-api-base") || "https://webexapis.com/v1").replace(/\/$/, ""); }
  async token() {
    try { const t = SDK.actions && SDK.actions.getToken ? await SDK.actions.getToken() : ""; if (t) return t; } catch (e) { /* fall back */ }
    return this.accessToken;
  }
  async callingToken() {
    // The sample reads the desktop's Webex Calling token (a desktop internal, not public SDK); fall back to the desktop token.
    try {
      const svc = SDK.agentContact && SDK.agentContact.SERVICE && SDK.agentContact.SERVICE.webexCalling;
      if (svc && typeof svc.getAccessTokenFunc === "function") { const t = await svc.getAccessTokenFunc(); if (t) return t; }
    } catch (e) { /* fall back */ }
    return this.token();
  }

  /* ---------- this PC's notes about its own parks ---------- */
  storeKey() { return "uf-park-cp:" + (this._agentId || "unknown"); }
  load() { try { return JSON.parse(localStorage.getItem(this.storeKey()) || "") || { parks: [] }; } catch (e) { return { parks: [] }; } }
  save(s) { try { localStorage.setItem(this.storeKey(), JSON.stringify(s)); } catch (e) { /* storage blocked */ } }

  /* ---------- task helpers ---------- */
  iid(t = this._task) { return (t && (t.interactionId || (t.interaction && t.interaction.interactionId))) || ""; }
  cadVal(name) {
    const t = this._task; if (!t) return "";
    const cad = t.callAssociatedData || (t.interaction && t.interaction.callAssociatedData) || {};
    const v = cad[name]; return (v && (v.value !== undefined ? v.value : v)) || "";
  }
  ani() { const t = this._task || {}; const d = t.callAssociatedDetails || (t.interaction && t.interaction.callAssociatedDetails) || {}; return t.ani || d.ani || ""; }
  isOncall() { return String(this.cadVal("ParkRole") || "").toLowerCase() === "oncall"; }
  onTaskChanged() {
    // A recalled or retrieved patient comes back as the same interaction: take it off this PC's list.
    const id = this.iid(); if (!id) return;
    const s = this.load();
    const p = s.parks.find((x) => x.key === id || x.key === this.cadVal("ParkKey"));
    if (p) { s.parks = s.parks.filter((x) => x !== p); this.save(s); this.flash = { text: "Parked patient is back with you (" + (p.note || p.ani || "parked caller") + ")." }; }
  }

  /* ---------- shared parked list (Tasks API) ---------- */
  async pollTasks() {
    if (!this.tasksApi() || this.polling) return;
    this.polling = true;
    try {
      const from = Date.now() - this.timeoutMs() - 10 * 60 * 1000;
      const url = this.apiBase() + "/v1/tasks?channelTypes=telephony&pageSize=1000&from=" + from;
      const r = await fetch(url, { headers: { Authorization: "Bearer " + (await this.token()) } });
      if (!r.ok) throw new Error("Tasks API HTTP " + r.status);
      const j = await r.json();
      const q = this.getAttribute("park-queue-id");
      this.remote = (j.data || []).filter((t) => t.attributes && t.attributes.queue && t.attributes.queue.id === q && ["queued", "created"].includes(t.attributes.status))
        .map((t) => ({ id: t.id, ani: t.attributes.origin || "", created: Number(t.attributes.createdTime) || 0 }));
      this.remoteErr = "";
    } catch (e) { this.remoteErr = e.message || String(e); this.remote = null; }
    this.polling = false;
  }
  parkedList() {
    const s = this.load();
    if (this.tasksApi() && this.remote) {
      return this.remote.map((t) => {
        const mine = s.parks.find((p) => p.key === t.id);
        return { key: t.id, ani: (mine && mine.ani) || t.ani, note: mine ? mine.note : "", parkedAt: (mine && mine.parkedAt) || t.created || Date.now(), mine: !!mine, shared: true };
      });
    }
    return s.parks.map((p) => Object.assign({ mine: true, shared: false }, p));
  }
  tick() {
    if (this.tasksApi() && Date.now() - this.lastPoll > 5000) { this.lastPoll = Date.now(); this.pollTasks().then(() => this.render()); }
    const s = this.load(); const now = Date.now(); const before = s.parks.length;
    s.parks = s.parks.filter((p) => now - p.parkedAt <= this.timeoutMs() + RECALL_GRACE_MS);
    if (s.parks.length !== before) this.save(s);
    const typing = this.shadowRoot.activeElement && this.shadowRoot.activeElement.id === "note";
    if (!typing) this.render();
  }
  say(text, err) { this.flash = { text, err: !!err }; this.render(); }

  /* ---------- park ---------- */
  async park() {
    const id = this.iid(); if (!id || this.busy) return;
    const target = this.getAttribute("park-target"); const type = this.getAttribute("park-target-type") || "entryPoint";
    if (!target) return this.say("park-target is not set in the layout.", true);
    if (!this.me()) return this.say("This operator (agent ID " + this._agentId + ") is not in the layout's operators list.", true);
    this.busy = true; this.render();
    try {
      await SDK.dialer.updateCadVariables({ interactionId: id, data: { attributes: { ParkKey: id, ParkAgentId: this._agentId, ParkRole: "patient" } } });
    } catch (e) {
      this.busy = false; return this.say("Could not tag the call for parking: " + (e.message || e) + ". Check that the Park variables are agent-editable.", true);
    }
    try {
      await SDK.agentContact.blindTransferV2({ interactionId: id, data: { to: target, destinationType: type } });
    } catch (e) {
      this.busy = false; return this.say("Tagged for parking, but the transfer failed: " + (e.message || e) + ". Transfer the caller by hand to the Park Hold entry point.", true);
    }
    const s = this.load();
    s.parks.push({ key: id, ani: this.ani(), note: this.note || "", parkedAt: Date.now() });
    this.save(s); this.note = ""; this.busy = false; this.lastPoll = 0;
    this.say("Parked. Ask the on-call to call " + ((this.me() || {}).directLine || "your direct line") + ".");
  }

  /* ---------- retrieve (cherry-pick) ---------- */
  async retrieve(key) {
    if (this.busy) return;
    if (this.iid()) return this.say("Finish or park your current call first: Retrieve needs a free voice slot.", true);
    this.busy = true; this.render();
    try {
      const r = await fetch(this.apiBase() + "/v1/tasks/" + encodeURIComponent(key) + "/assign", { method: "POST", headers: { Authorization: "Bearer " + (await this.token()), "Content-Type": "application/json" } });
      if (!r.ok) { const t = await r.text(); throw new Error("HTTP " + r.status + (t ? ": " + t.slice(0, 200) : "")); }
      this.say("Webex accepted the Retrieve (HTTP " + r.status + "). Answer the patient's call when it's offered.");
    } catch (e) { this.say("Retrieve failed: " + (e.message || e) + ". Check the park queue's manual assignment setting and your multimedia profile.", true); }
    this.busy = false; this.lastPoll = 0; this.render();
  }

  /* ---------- Webex Calling call control ---------- */
  async calling(method, path, body) {
    const r = await fetch(this.callingBase() + path, {
      method, headers: Object.assign({ Authorization: "Bearer " + (await this.callingToken()) }, body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) { let t = ""; try { t = await r.text(); } catch (e) { /* none */ } throw new Error("Webex Calling " + method + " " + path + " HTTP " + r.status + (t ? ": " + t.slice(0, 160) : "")); }
    if (r.status === 204) return {};
    try { return await r.json(); } catch (e) { return {}; }
  }
  async myCalls() { const j = await this.calling("GET", "/telephony/calls"); return (j.items || []).filter((c) => LIVE.includes(c.state)); }

  /* ---------- conference patient / send on-call ---------- */
  async startJoin(key, stay) {
    const id = this.iid(); if (!id || this.busy || this.join) return;
    const me = this.me();
    if (!me || !me.extension) return this.say("Your entry in the layout's operators list has no extension, so the flow can't send the patient to you.", true);
    const p = this.parkedList().find((x) => x.key === key) || { key, ani: "", note: "" };
    const j = this.join = { key, iid: id, stay, auto: this.autoMerge(), start: Date.now(), ms: this.joinTimeoutMs(), phase: "requesting", patient: p.note || p.ani || "the patient", patientAni: p.ani, base: [], oncallLeg: "", patientLeg: "", answered: false, err: "" };
    this.busy = true; this.flash = null; this.render();

    if (j.auto) {
      try {
        const calls = await this.myCalls();
        j.base = calls.map((c) => c.id);
        const leg = calls.filter((c) => ["connected", "held", "remoteHeld"].includes(c.state));
        if (leg.length === 1) j.oncallLeg = leg[0].id;
        else j.err = leg.length ? "You have more than one call on your line" : "Webex Calling doesn't show your call with the on-call";
      } catch (e) { j.err = e.message || String(e); }
      if (j.err) { j.auto = false; j.note = "Automatic merge is off for this join (" + j.err + ")."; }
    }
    try {
      await SDK.dialer.updateCadVariables({ interactionId: id, data: { attributes: { ParkJoin: key, ParkJoinTo: String(me.extension) } } });
    } catch (e) {
      this.join = null; this.busy = false;
      return this.say("Could not send the join request: " + (e.message || e) + ". Check that ParkJoin and ParkJoinTo are agent-editable.", true);
    }
    j.phase = j.auto ? "waiting" : "manual";
    j.start = Date.now(); this.busy = false; this.render();
    if (j.auto) this.watch(j); else this.manualTimer(j);
  }

  async watch(j) {
    while (this.join === j && !j.cancelled) {
      if (Date.now() - j.start > j.ms) return this.giveUp(j, "The patient didn't ring in within " + Math.round(j.ms / 1000) + " s. They're still parked; check FL_PARK_HOLD in the flow analyzer.");
      let calls;
      try { calls = await this.myCalls(); } catch (e) { return this.toManual(j, e.message || String(e)); }
      if (j.oncallLeg && !calls.some((c) => c.id === j.oncallLeg)) return this.giveUp(j, "The on-call's call ended before the patient arrived.");
      const fresh = calls.filter((c) => !j.base.includes(c.id) && c.personality !== "originator");
      // Prefer the patient's own number; the call coming back from the flow may show another number, so take the first new call otherwise.
      const pt = (j.patientAni && fresh.find((c) => c.remoteParty && last10(c.remoteParty.number) === last10(j.patientAni))) || fresh[0];
      if (pt) {
        j.patientLeg = pt.id;
        if (pt.state === "alerting" && !j.answered) {
          j.phase = "answering"; this.render();
          try { await this.calling("POST", "/telephony/calls/answer", { callId: pt.id }); j.answered = true; }
          catch (e) { j.answered = true; j.note = "Couldn't answer automatically (" + (e.message || e) + "). Answer the incoming call on your phone."; }
        } else if (pt.state === "connected" || pt.state === "held") {
          return this.finish(j);
        }
      }
      this.render();
      await sleep(1000);
    }
  }

  async finish(j) {
    j.phase = j.stay ? "merging" : "connecting"; this.render();
    try {
      if (j.stay) await this.calling("POST", "/telephony/conference", { callIds: [j.oncallLeg, j.patientLeg] });
      else await this.calling("POST", "/telephony/calls/transfer", { callId1: j.oncallLeg, callId2: j.patientLeg });
    } catch (e) {
      return this.toManual(j, e.message || String(e));
    }
    j.phase = j.stay ? "merged" : "left";
    this.dropFromList(j.key);
    this.say(j.stay ? "Three-way call: you, the on-call and " + j.patient + "." : "The on-call and " + j.patient + " are connected. You're off the call.");
  }

  async leave() {
    const j = this.join; if (!j || j.phase !== "merged" || this.busy) return;
    this.busy = true; this.render();
    try {
      // For a three-way call, Webex Calling's Transfer API keeps the other two connected (Release Conference would end it for everyone).
      await this.calling("POST", "/telephony/calls/transfer", { callId1: j.oncallLeg, callId2: j.patientLeg });
      j.phase = "left"; this.say("The on-call and " + j.patient + " are connected. You're off the call.");
    } catch (e) { this.say("Couldn't leave automatically: " + (e.message || e) + ". Hang up your phone instead.", true); }
    this.busy = false; this.render();
  }

  toManual(j, why) {
    if (this.join !== j) return;
    j.phase = "manual"; j.auto = false; j.note = "Automatic merge stopped (" + why + ").";
    this.render(); this.manualTimer(j);
  }
  async manualTimer(j) {
    while (this.join === j && j.phase === "manual" && !j.cancelled) {
      if (Date.now() - j.start > j.ms) { j.expired = true; this.render(); return; }
      this.render(); await sleep(1000);
    }
  }
  async clearJoin(j) {
    try { await SDK.dialer.updateCadVariables({ interactionId: j.iid, data: { attributes: { ParkJoin: "", ParkJoinTo: "" } } }); } catch (e) { /* the call may be gone */ }
  }
  async giveUp(j, why) {
    if (this.join !== j) return;
    await this.clearJoin(j);
    this.join = null; this.say(why, true);
  }
  async cancelJoin() {
    const j = this.join; if (!j) return;
    j.cancelled = true; this.join = null;
    await this.clearJoin(j);
    this.say("Join cancelled. If the patient already rang in, they're on your line; otherwise they're still parked.");
  }
  doneManual() { const j = this.join; if (!j) return; this.join = null; this.dropFromList(j.key); this.flash = null; this.render(); }
  dropFromList(key) { const s = this.load(); s.parks = s.parks.filter((x) => x.key !== key); this.save(s); this.lastPoll = 0; }
  removePark(key) { this.dropFromList(key); this.render(); }

  /* ---------- view ---------- */
  joinBox() {
    const j = this.join; if (!j) return "";
    const left = Math.max(0, Math.ceil((j.ms - (Date.now() - j.start)) / 1000));
    const pct = Math.min(100, Math.round(100 * (Date.now() - j.start) / j.ms));
    const verb = j.stay ? "Conference" : "Send on-call to";
    let h = '<div class="box hi"><b>' + esc(verb) + " " + esc(j.patient) + "</b>";
    if (j.note) h += '<div class="muted">' + esc(j.note) + "</div>";
    if (j.phase === "merged" || j.phase === "left") {
      if (j.phase === "merged") {
        h += '<div class="row"><button class="pri" data-leave' + (this.busy ? " disabled" : "") + ">Connect them and leave</button></div>";
        h += '<div class="muted">Or hang up your phone. With &ldquo;Continue conference calls when the host leaves&rdquo; on, they stay connected.</div>';
      }
      h += '<div class="warn">If the desktop still shows this call after you leave, don\'t press End: that would drop the on-call. It clears when they hang up.</div>';
      return h + "</div>";
    }
    if (j.phase === "manual") {
      h += j.patientLeg
        ? '<ol><li class="done">' + esc(j.patient) + " rang in \u2713</li><li>Answer it if it's still ringing. Your call with the on-call goes on hold.</li>"
        : "<ol><li>Wait for " + esc(j.patient) + " to ring your phone (" + (j.expired ? "time's up" : left + " s left") + ").</li><li>Answer it. Your call with the on-call goes on hold.</li>";
      h += "<li>" + (j.stay ? "Press <b>Conference</b> or <b>Merge</b> on the phone to join all three." : "Press <b>Transfer</b> on the phone to connect them and drop off.") + "</li></ol>";
      h += '<div class="row"><button data-done>Done</button><button data-cancel>Cancel join</button></div>';
      if (j.expired) h += '<div class="muted">If the patient never rang, cancel the join: they\'re still parked. Check FL_PARK_HOLD in the flow analyzer.</div>';
      return h + "</div>";
    }
    const steps = [["requesting", "Join request sent to the Park Hold flow"], ["waiting", "Waiting for the patient to ring your line"], ["answering", "Answering the patient's call"], [j.stay ? "merging" : "connecting", j.stay ? "Merging the three-way call" : "Connecting them"]];
    const at = steps.findIndex((s) => s[0] === j.phase);
    h += "<ol>" + steps.map((s, i) => '<li class="' + (i < at ? "done" : i === at ? "cur" : "") + '">' + esc(s[1]) + (i < at ? " ✓" : "") + "</li>").join("") + "</ol>";
    h += '<div class="bar"><i style="width:' + pct + '%"></i></div><div class="row"><span class="muted">' + left + ' s left</span><button data-cancel>Cancel join</button></div>';
    return h + "</div>";
  }
  parkCard(p, onOncall) {
    const age = Math.floor((Date.now() - p.parkedAt) / 1000);
    const own = !p.shared || p.mine;
    const recalled = own && Date.now() - p.parkedAt > this.timeoutMs();
    const status = recalled ? "Recalled to you by the flow" : (own ? "Parked · auto-recall at " + mmss(this.timeoutMs() / 1000) : "Parked (time shown is since the call started)");
    const lock = this.busy || !!this.join || recalled;
    const who = p.shared ? (p.mine ? " · parked by you" : " · parked by another operator") : "";
    let h = '<div class="card' + (recalled ? " recall" : "") + '"><div><div class="name">' + esc(p.note || p.ani || "Parked caller") + "</div>";
    h += '<span class="muted">' + esc(p.ani) + " · " + mmss(age) + " · " + esc(status) + esc(who) + '</span></div><div class="row">';
    if (onOncall) {
      h += '<button class="pri" data-conf="' + esc(p.key) + '"' + (lock ? " disabled" : "") + ">Conference patient</button>";
      h += '<button data-send="' + esc(p.key) + '"' + (lock ? " disabled" : "") + ">Send on-call</button>";
    } else if (p.shared) {
      h += '<button data-retrieve="' + esc(p.key) + '"' + (this.busy || this.iid() ? " disabled" : "") + ">Retrieve</button>";
    } else {
      h += '<button data-remove="' + esc(p.key) + '" title="Removes it from this list only; the call is not affected">Remove</button>';
    }
    return h + "</div></div>";
  }
  render() {
    if (!this.isConnected) return;
    const id = this.iid(); const onOncall = !!id && this.isOncall(); const me = this.me();
    const parks = this.parkedList();
    let h = "<style>" + CSS + '</style><div class="w"><h2>Park &amp; conference</h2>';
    if (this.flash) h += '<div class="msg ' + (this.flash.err ? "err" : "ok") + '" role="status">' + esc(this.flash.text) + "</div>";
    if (this._agentId && !me) h += '<div class="msg err">Agent ID ' + esc(this._agentId) + " isn't in the layout's operators list, so parking is off.</div>";
    h += this.joinBox();
    if (onOncall) {
      h += '<div class="box"><div><b>On-call on the line</b> ' + esc(this.ani()) + '</div><div class="muted">Pick the patient this call is for. Conference patient keeps you on a three-way call; Send on-call connects them and drops you. Merge: ' + (this.autoMerge() ? "automatic (Webex Calling)" : "on your phone") + ".</div></div>";
    } else if (id) {
      h += '<div class="box"><div><b>Caller</b> ' + esc(this.ani()) + "</div>";
      h += '<div class="row"><input id="note" placeholder="Patient name / reason (shown in the parked list)" value="' + esc(this.note) + '"><button class="park" data-park' + (this.busy || !me ? " disabled" : "") + ">Park caller</button></div>";
      h += '<div class="muted">Page the on-call with your direct line: <b>' + esc((me && me.directLine) || "not set") + "</b></div></div>";
    } else {
      h += '<div class="muted">No call selected.</div>';
    }
    const shared = this.tasksApi() && this.remote;
    h += "<h3>" + (shared ? "PARKED CALLS (ALL OPERATORS)" : "MY PARKED CALLS (THIS PC)") + "</h3>";
    if (this.tasksApi() && this.remoteErr) h += '<div class="msg err">Shared list unavailable (' + esc(this.remoteErr) + "); showing this PC's list.</div>";
    h += parks.length ? parks.map((p) => this.parkCard(p, onOncall)).join("") : '<div class="muted">Nothing parked.</div>';
    h += "</div>";
    this.shadowRoot.innerHTML = h;

    const r = this.shadowRoot;
    const b = (sel, fn) => r.querySelectorAll(sel).forEach((el) => el.addEventListener("click", () => fn(el)));
    const n = r.querySelector("#note"); if (n) n.addEventListener("input", () => { this.note = n.value; });
    b("[data-park]", () => this.park());
    b("[data-conf]", (el) => this.startJoin(el.dataset.conf, true));
    b("[data-send]", (el) => this.startJoin(el.dataset.send, false));
    b("[data-leave]", () => this.leave());
    b("[data-cancel]", () => this.cancelJoin());
    b("[data-done]", () => this.doneManual());
    b("[data-remove]", (el) => this.removePark(el.dataset.remove));
    b("[data-retrieve]", (el) => this.retrieve(el.dataset.retrieve));
  }
}

if (!customElements.get("uf-park-widget-cp")) customElements.define("uf-park-widget-cp", UfParkWidgetCp);
