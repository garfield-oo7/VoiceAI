import { LiveDelegation } from "./delegation.js";

export const LIVE_MODEL = "gpt-live-1.1";

export function effectiveOptions(options, ownerBeta, visual) {
  if (!ownerBeta) return options;
  return { ...options, liveBeta: true, model: visual || options.pushToTalk ? "gpt-realtime-2.1" : LIVE_MODEL };
}

const QUIET_MS = 850;
const REPLY_WAIT_MS = 5000;
const GROUP_GAP_MS = 1000;

/** A single Live peer owns these events, media observations, and backend jobs until session.closed. */
export class LiveSession {
  constructor(hooks) {
    this.hooks = hooks;
    this.phase = "starting";
    this.groups = { user: [], assistant: [] };
    this.seen = new Set();
    this.micAt = this.remoteAt = -Infinity;
    this.playedAt = -Infinity;
    this.changedAt = performance.now();
    this.jobs = new LiveDelegation(hooks);
    this.closed = new Promise(resolve => { this.resolveClosed = resolve; });
  }

  receive(e, now = performance.now()) {
    if (this.phase === "closed" || (e.event_id && this.seen.has(e.event_id))) return;
    if (e.event_id) this.seen.add(e.event_id);
    if (e.type === "session.started" && this.phase === "starting") {
      this.phase = "active";
      this.session = e.session;
      this.changedAt = now;
    } else if (e.type === "session.closed") {
      this.phase = "closed";
      this.jobs.dispose();
      this.resolveClosed(e);
    } else if (e.type === "session.input_transcript.delta" || e.type === "session.output_transcript.delta") {
      const role = e.type.includes(".input_") ? "user" : "assistant";
      if (typeof e.delta !== "string" || !e.delta || (role === "assistant" && this.silenced)) return;
      this.caption(role, e, now);
      this.changedAt = now;
      if (role === "user") this.waiting = true;
    } else if (this.phase === "active") {
      this.jobs.handle(e);
      if (e.type === "session.input_audio.muted" || e.type === "session.input_audio.unmuted") {
        if (e.client_event_id === this.muteId) this.muteId = null;
      }
      if (e.type === "error") {
        if (e.error?.client_event_id === this.muteId) this.muteId = null;
        this.hooks.error(e.error?.message || "Live rejected a command.");
      }
    }
  }

  caption(role, e, now) {
    const at = Number.isFinite(e.start_ms) ? e.start_ms : now;
    const end = Number.isFinite(e.end_ms) ? e.end_ms : at;
    const groups = this.groups[role];
    let group = groups.findLast(g => at <= g.end + GROUP_GAP_MS && end >= g.start - GROUP_GAP_MS);
    if (!group) {
      group = { id: crypto.randomUUID(), role, start: at, end, parts: [] };
      groups.push(group);
    }
    group.start = Math.min(at, group.start);
    group.end = Math.max(end, group.end);
    group.parts.push({ at, text: e.delta });
    group.parts.sort((a, b) => a.at - b.at);
    group.text = group.parts.map(p => p.text).join("");
    group.received = now;
    if (role === "user" || now - this.playedAt < QUIET_MS) this.publish(group);
  }

  publish(group) {
    if (group.text === group.published) return;
    group.published = group.text;
    this.hooks.caption(group);
  }

  sample({ mic, remote, audible }, now = performance.now()) {
    if (this.phase !== "active") return false;
    const before = [this.hearing, this.speaking, this.silenced, this.waiting];
    this.measured = Number.isFinite(mic) && Number.isFinite(remote);
    if (mic > 0.018) this.micAt = now;
    if (remote > 0.009) this.remoteAt = now;
    this.hearing = now - this.micAt < 300;
    if (this.silenced && now - Math.max(this.remoteAt, this.stopAt) >= QUIET_MS) this.silenced = false;
    this.speaking = audible && !this.silenced && now - this.remoteAt < 450;
    if (this.speaking) {
      this.playedAt = now;
      this.waiting = false;
      for (const g of this.groups.assistant) if (!g.cut && now - g.received < REPLY_WAIT_MS) this.publish(g);
    }
    return before.some((value, i) => value !== [this.hearing, this.speaking, this.silenced, this.waiting][i]);
  }

  boundary(now = performance.now()) {
    return this.phase === "active" && !this.jobs.busy && (this.measured || this.explicitPause) &&
      now - Math.max(this.remoteAt, this.micAt, this.changedAt) >= (this.waiting ? REPLY_WAIT_MS : QUIET_MS);
  }

  mute(muted) {
    if (this.phase !== "active") return;
    this.explicitPause = muted;
    this.muteId = crypto.randomUUID();
    this.hooks.send({ type: "session.input_audio." + (muted ? "mute" : "unmute"), event_id: this.muteId });
  }

  interrupt(now = performance.now()) {
    if (this.phase !== "active") return;
    this.jobs.cancel();
    this.stopAt = now;
    this.waiting = false;
    this.silenced = true;
    this.speaking = false;
    this.explicitPause = true;
    for (const g of this.groups.assistant) g.cut = true;
    this.hooks.send({ type: "session.instructions.append", delegation_id: null,
      content: "Stop your current reply now and listen for the next request." });
  }

  close(timeout = 2000) {
    if (this.closing) return this.closing;
    if (this.phase !== "active") return Promise.resolve(null);
    this.phase = "closing";
    let timer;
    this.closing = Promise.race([this.closed, new Promise(resolve => { timer = setTimeout(resolve, timeout, null); })])
      .finally(() => clearTimeout(timer));
    this.hooks.send({ type: "session.close", event_id: crypto.randomUUID() });
    return this.closing;
  }
}
