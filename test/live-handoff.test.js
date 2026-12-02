import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

// Exercise the production call controller, transport, settings menu and camera hooks without opening devices or sockets.
class Element extends EventTarget {
  constructor() {
    super();
    this.children = [];
    this.dataset = {};
    this.attrs = new Map();
    this.style = { setProperty() {} };
    this.classList = { toggle() {}, remove() {} };
    this.options = [];
    this.hidden = true;
    this.textContent = "";
  }
  get childElementCount() { return this.children.length; }
  get ownerDocument() { return document; }
  getContext() { return { fillRect() {}, drawImage: video => { this.pixels = video.pixels; } }; }
  toDataURL() { return "data:image/jpeg;base64," + this.pixels; }
  getAnimations() { return []; }
  animate() {}
  cloneNode() { return Object.assign(new Element(), { readyState: 0, videoWidth: 0, videoHeight: 0 }); }
  replaceWith(fresh) { elements.set("#phone-camera", fresh); }
  set src(value) { this.setAttribute("src", value); }
  get src() { return this.getAttribute("src"); }
  focus() { this.ownerDocument.activeElement = this; }
  closest() { return this; }
  setPointerCapture() {}
  contains(element) { return element === this; }
  before() {}
  after() {}
  querySelector(s) {
    if (s === ".turn-frame") return this.children.find(child => child.className === "turn-frame");
    return element(s);
  }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
  }
  querySelectorAll() { return []; }
  getAttribute(k) { return this.attrs.get(k); }
  setAttribute(k, v) { this.attrs.set(k, v); }
  removeAttribute(k) { this.attrs.delete(k); }
  hasAttribute(k) { return this.attrs.has(k); }
  toggleAttribute(k, v) { if (v) this.attrs.set(k, ""); else this.attrs.delete(k); }
  append(...items) {
    for (const item of items) {
      this.children.push(item);
      if (item instanceof Element) item.parentElement = this;
    }
  }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  async play() { this.paused = false; }
  pause() { this.paused = true; }
}
const elements = new Map();
function element(s) {
  if (!elements.has(s)) elements.set(s, new Element());
  return elements.get(s);
}
function storage() {
  const map = new Map();
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
}
class Track extends EventTarget {
  readyState = "live";
  stop() { this.readyState = "ended"; }
  getSettings() { return {}; }
}
function stream(video = false) {
  const track = new Track();
  return { getAudioTracks: () => video ? [] : [track], getVideoTracks: () => video ? [track] : [], getTracks: () => [track] };
}

const peers = [];
class Peer extends EventTarget {
  iceGatheringState = "complete";
  connectionState = "new";
  constructor() { super(); peers.push(this); }
  addTransceiver() { return { sender: { replaceTrack: async track => { this.mic = track; } } }; }
  createDataChannel() {
    return this.channel = { readyState: "connecting", sent: [],
      send(text) { this.sent.push(JSON.parse(text)); },
      close() { this.readyState = "closed"; },
    };
  }
  async getStats() { return new Map(); }
  async createOffer() { return { sdp: "initial SDP" }; }
  async setLocalDescription() { this.localDescription = { sdp: "gathered SDP" }; }
  async setRemoteDescription({ sdp }) {
    this.connectionState = "connected";
    this.channel.readyState = "open";
    this.channel.onopen();
    if (sdp === "site answer") this.event({ type: "session.updated", session: {} });
    if (sdp !== "live answer") return;
    this.event({ type: "session.started", session: { id: "live_test", model: "gpt-live-1.1" } });
  }
  event(e) { this.channel.onmessage({ data: JSON.stringify(e) }); }
  close() { this.connectionState = "closed"; }
}

async function until(condition) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return;
    await wait(20);
  }
  assert.ok(condition(), "timed out waiting for call transition");
}

test("camera switch drains Live, queues typing, silently replays both ways and preserves mute", async t => {
  globalThis.location = new URL("http://localhost/");
  let pipRequests = 0;
  globalThis.window = Object.assign(new EventTarget(), {
    RTCPeerConnection: Peer, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    navigator: { userAgent: "Firefox/151.0" },
    documentPictureInPicture: { async requestWindow() {
      pipRequests++;
      throw new Error("Pin permission denied");
    } },
  });
  globalThis.document = Object.assign(new Element(), { defaultView: window, title: "Sidekick",
    createElement: () => new Element(), visibilityState: "hidden" });
  globalThis.matchMedia = () => new Element();
  globalThis.IntersectionObserver = class {};
  globalThis.Option = Element;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.AudioContext = class {
    state = "running";
    resume() {}
    async close() {}
    createMediaStreamSource() { return { connect() {} }; }
    createAnalyser() { return { getFloatTimeDomainData(samples) { samples.fill(0); }, disconnect() {} }; }
  };
  globalThis.RTCPeerConnection = Peer;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    onLine: true, userAgent: "Test", mediaDevices: Object.assign(new EventTarget(), {
      getUserMedia: async ({ video }) => stream(Boolean(video)), enumerateDevices: async () => [],
    }),
  } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage() });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage() });
  let toggle;
  element(".voice-settings").after = label => { toggle = label.children[0]; };
  let principal = "owner";
  let delayGrant;
  const offers = [];
  const forecasts = [];
  const lookups = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("api/auth/me")) return Response.json({ kind: principal, liveBeta: principal === "owner", voiceRelay: principal === "visitor", idleEndSeconds: principal === "visitor" ? 60 : 0 });
    if (String(url).endsWith("session")) {
      const body = JSON.parse(init.body);
      offers.push(body);
      if (body.kind === "live") {
        assert.ok(peers.at(-1).mic);
        assert.equal(body.sdp, "gathered SDP");
        return Response.json({ kind: "live", call: "live_test", sdp: "live answer" });
      }
      if (principal === "visitor") {
        await delayGrant?.promise;
        return Response.json({ sdp: "site answer", call: "site_test", paidSeconds: 180 });
      }
      return Response.json({ value: "mock" });
    }
    if (String(url).endsWith("session/end")) return Response.json({});
    if (String(url) === "api/lookup") {
      lookups.push(JSON.parse(init.body));
      return Response.json({ answer: "Open today", sources: [{ title: "Opening hours", url: "https://example.org/hours" }] });
    }
    if (String(url).startsWith("weather?")) {
      forecasts.push(new URL(url, location.href).searchParams.get("area"));
      return Response.json({ forecast: "Showers" });
    }
    if (String(url).endsWith("/realtime/calls")) return new Response("Realtime answer");
    throw Error("Unexpected request " + url);
  };
  const auth = await import("../web/auth.js");
  localStorage.setItem("sidekick.voiceShortcuts", JSON.stringify({ talk: { code: "KeyK", key: "k" }, mode: "tap" }));
  await auth.gate();
  const settings = await import("../web/settings.js");
  const transport = await import("../web/live/transport.js");
  const call = await import("../web/live/call.js");
  const camera = await import("../web/camera.js");
  const store = await import("../web/store.js");
  store.connectStore({ kind: "guest", renderMemories() {}, renderHistory() {} });
  call.connectCall({ shareWithCall() {} });
  settings.connectSettings({ changed: call.applySettings });
  window.document = document;
  document.closest = () => null;
  const stage = await import("../web/live/stage.js");
  stage.connectStage(call);
  assert.equal(settings.voiceShortcuts.mode, "tap");
  t.after(() => call.stopCall());
  assert.equal(settings.selectedOptions().model, "gpt-realtime-2.1");
  toggle.checked = true;
  toggle.dispatchEvent(new Event("change"));
  assert.equal(localStorage.getItem("sidekick.liveBeta"), "true");
  await call.startCall();
  const active = transport.currentCall;
  assert.equal(active.link, "live");
  const first = peers[0];
  const question = store.recordTurn(active.conversation, "user", "Weather?");
  call.sendTyped(active, question, new Element());
  assert.deepEqual(first.channel.sent.map(e => e.type), ["response.item.create", "response.create"]);
  assert.deepEqual(first.channel.sent[0].item.content, [{ type: "input_text", text: "Weather?" }]);
  const backend = event => first.event({ type: "response.event", event });
  backend({ type: "response.created", response: { id: "weather" } });
  backend({ type: "response.output_item.done", response_id: "weather",
    item: { type: "function_call", name: "get_weather", call_id: "forecast", arguments: '{"area":"Bedok"}' } });
  backend({ type: "response.completed", response: { id: "weather" } });
  await until(() => first.channel.sent.length === 4);
  assert.deepEqual(forecasts, ["Bedok"]);
  assert.deepEqual(JSON.parse(first.channel.sent[2].item.output), { forecast: "Showers" });
  assert.equal(first.channel.sent[3].type, "response.create");
  backend({ type: "response.created", response: { id: "continue" } });
  backend({ type: "response.completed", response: { id: "continue" } });
  backend({ type: "response.created", response: { id: "lookup" } });
  backend({ type: "response.output_item.done", response_id: "lookup",
    item: { type: "function_call", name: "lookup_current_info", call_id: "hours", arguments: '{"query":"Market hours"}' } });
  backend({ type: "response.completed", response: { id: "lookup" } });
  await until(() => first.channel.sent.length === 6);
  assert.deepEqual(lookups, [{ query: "Market hours" }]);
  assert.deepEqual(JSON.parse(first.channel.sent[4].item.output), { answer: "Open today", sources: ["Opening hours"] });
  backend({ type: "response.created", response: { id: "answer" } });
  backend({ type: "response.completed", response: { id: "answer" } });
  first.event({ type: "session.input_transcript.delta", delta: "I'm in ", start_ms: 0 });
  first.event({ type: "error", error: { message: "temporary error" } });
  assert.equal(element("#status").textContent, "temporary error");
  first.event({ type: "session.input_transcript.delta", delta: "Bedok.", start_ms: 1 });
  assert.notEqual(element("#status").textContent, "temporary error");
  active.live.sample({ mic: 0, remote: 0.1, audible: true });
  first.event({ type: "session.output_transcript.delta", delta: "Got it.", start_ms: 1 });
  assert.equal(active.conversation.turns.at(-1).sources[0].url, "https://example.org/hours");
  call.setMuted(true);
  element('input[name="camera"]:checked').value = "phone";
  camera.startCamera();
  await until(() => first.channel.sent.some(e => e.type === "session.close"));
  assert.equal(peers.length, 1);
  assert.equal(element("#status").textContent, "Switching…");
  const record = store.recordTurn(active.conversation, "user", "Read that sign.");
  call.sendTyped(active, record, new Element());
  first.event({ type: "session.closed", usage: { seconds: 2 } });
  await until(() => active.link === "live" && active.options.model === "gpt-realtime-2.1");
  assert.equal(first.connectionState, "closed");
  assert.equal(active.mic.userMuted, true);
  const rt = peers[1];
  const items = rt.channel.sent.filter(e => e.type === "conversation.item.create");
  assert.deepEqual(items.map(e => e.item.content[0].text), ["Weather?", "I'm in Bedok.", "Got it.", "Read that sign."]);
  assert.equal(rt.channel.sent.filter(e => e.type === "response.create").length, 1);
  rt.event({ type: "response.created", response: { id: "r" } });
  rt.event({ type: "response.done", response: { id: "r", status: "completed", output: [] } });
  camera.releaseCamera();
  await until(() => active.link === "live" && active.options.model === "gpt-live-1.1");
  assert.deepEqual(offers.at(-1).history.map(r => r.text), items.map(e => e.item.content[0].text));
  assert.equal(offers.at(-1).greeting, false);
  assert.deepEqual(peers.at(-1).channel.sent.map(e => e.type), ["session.input_audio.mute"]);
  const suspended = peers.at(-1);
  call.suspendCall();
  assert.equal(suspended.channel.sent.at(-1).type, "session.close");
  assert.equal(suspended.mic.readyState, "ended");
  assert.equal(suspended.channel.readyState, "closed");
  assert.equal(suspended.connectionState, "closed");
  call.resumeCall();
  await until(() => active.link === "live");
  assert.equal(active.peer, peers.at(-1));
  assert.equal(active.peer.connectionState, "connected");
  call.stopCall();
  peers.at(-1).event({ type: "session.closed" });
  await until(() => peers.at(-1).connectionState === "closed");
  await t.test("video fallback clears old source pixels, labels each question and handles backend rejection", async t => {
    t.after(() => call.stopCall());
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change"));
    const capture = stream(true);
    const [track] = capture.getTracks();
    track.label = "First window";
    track.getSettings = () => ({ displaySurface: "window" });
    navigator.mediaDevices.getDisplayMedia = async () => capture;
    element('input[name="camera"]:checked').value = "screen";
    camera.startCamera();
    await until(() => element("#screen-status").textContent.includes("First window"));
    const [handsFree, ptt] = element("#talk-options").children;
    ptt.dispatchEvent(new Event("click"));
    t.after(() => handsFree.dispatchEvent(new Event("click")));
    assert.equal(globalThis.ImageCapture, undefined);
    await call.startCall();
    const active = transport.currentCall;
    const peer = active.peer;
    const panel = element("#question-visual");
    const caption = () => panel.querySelector("span").textContent;
    const image = () => panel.querySelector("img").getAttribute("src");
    const frame = pixels => Object.assign(element("#phone-camera"), { readyState: 2, videoWidth: 40, videoHeight: 40, pixels });
    const rows = [];
    async function ask() {
      const start = peer.channel.sent.length;
      const row = new Element();
      rows.push(row);
      call.sendTyped(active, store.recordTurn(active.conversation, "user", "What word?"), row);
      await until(() => peer.channel.sent.slice(start).some(e => e.type === "response.create"));
      const events = peer.channel.sent.slice(start);
      peer.event({ type: "response.created", response: { id: "reply" } });
      peer.event({ type: "response.done", response: { id: "reply", status: "completed", output: [] } });
      return events;
    }
    frame("FIRST");
    element("#phone-camera").dispatchEvent(new Event("loadeddata"));
    assert.equal(element("#capture-source").textContent, "Sidekick is looking at: First window");
    assert.equal(element("#capture-hint").hidden, false);
    const first = await ask();
    assert.equal(first.find(e => e.item?.content[0]?.type === "input_image").item.content[0].image_url, image());
    assert.match(caption(), /snapshot sent/i);
    const repeat = await ask();
    assert.equal(caption(), "Screen unchanged");
    assert.match(rows[1].querySelector(".turn-frame").children[1].textContent, /Screen unchanged/);
    const reused = repeat.find(e => e.item?.role === "system");
    peer.event({ type: "error", error: { event_id: reused.event_id, message: "Rejected reuse" } });
    assert.equal(caption(), "No picture for this question");
    assert.equal(rows[1].querySelector(".turn-frame").children[0].textContent, caption());
    assert.match(rows[0].querySelector(".turn-frame").children[1].textContent, /sent with this question/);
    track.label = "Second window";
    track.dispatchEvent(new Event("capturehandlechange"));
    assert.match(element("#screen-status").textContent, /Second window/);
    assert.ok(panel.hidden);
    const transition = await ask();
    assert.ok(!transition.some(e => e.item?.content[0]?.type === "input_image"));
    assert.equal(caption(), "No picture for this question");
    frame("SECOND");
    await ask();
    assert.equal(image(), "data:image/jpeg;base64,SECOND");
    await t.test("a cancelled push-to-talk hold keeps the last sent snapshot", () => {
      assert.ok(call.beginTalking());
      call.endTalking(false);
      assert.equal(image(), "data:image/jpeg;base64,SECOND");
      assert.equal(panel.hidden, false);
    });
    await t.test("a source switch during capture labels the question and discards the old image", async () => {
      const events = ask();
      track.label = "Third window";
      track.dispatchEvent(new Event("capturehandlechange"));
      assert.ok(!(await events).some(e => e.item?.content[0]?.type === "input_image"));
      assert.equal(image(), undefined);
      assert.equal(caption(), "No picture for this question");
      assert.equal(panel.hidden, false);
    });
    track.dispatchEvent(new Event("ended"));
    assert.match(element("#capture-source").textContent, /can't see anything.*sharing ended/i);
    assert.ok(panel.hidden);
    assert.equal(image(), undefined);
  });
  await t.test("unplugging the camera clears the current thumbnail and keeps the transcript image", async t => {
    t.after(() => { call.stopCall(); camera.stopCapture(); });
    element('input[name="camera"]:checked').value = "phone";
    camera.startCamera();
    await until(() => camera.camera?.stream && !element("#phone-camera").hidden);
    Object.assign(element("#phone-camera"), { readyState: 2, videoWidth: 40, videoHeight: 40, pixels: "CAMERA" });
    await call.startCall();
    const active = transport.currentCall;
    const row = new Element();
    row.querySelector = selector => row.children.find(child => "." + child.className === selector);
    call.sendTyped(active, store.recordTurn(active.conversation, "user", "What do you see?"), row);
    const panel = element("#question-visual");
    const jpeg = "data:image/jpeg;base64,CAMERA";
    assert.equal(panel.querySelector("img").src, jpeg);
    const [track] = camera.camera.stream.getVideoTracks();
    track.readyState = "ended";
    track.dispatchEvent(new Event("ended"));
    assert.match(element("#capture-source").textContent, /camera disconnected/i);
    assert.ok(panel.hidden);
    assert.equal(panel.querySelector("img").src, undefined);
    assert.equal(row.querySelector(".turn-frame").children[0].children[0].src, jpeg);
  });
  await t.test("Start voice requests the orb once for an existing share in the click handler", async t => {
    t.after(() => call.stopCall());
    const share = async label => {
      const capture = stream(true);
      capture.getVideoTracks()[0].label = label;
      navigator.mediaDevices.getDisplayMedia = async () => capture;
      element('input[name="camera"]:checked').value = "screen";
      camera.startCamera();
      await until(() => element("#screen-status").textContent.includes(label));
    };
    const before = pipRequests;
    await call.startCall();
    await share("Share during call");
    assert.equal(pipRequests, before + 1);
    call.stopCall();
    await share("Share before call");
    assert.equal(pipRequests, before + 1);
    element("#call").dispatchEvent(new Event("click"));
    assert.equal(pipRequests, before + 2);
    await until(() => transport.currentCall?.link === "live");
    assert.equal(pipRequests, before + 2);
    assert.equal(element("#pin-sidekick").hidden, false);
  });
  for (const targetMode of ["Push to talk", "Hands-free"]) {
    const toHandsFree = targetMode === "Hands-free";
    await t.test(`a fresh orb tap stops playback when switching to ${targetMode}`, async t => {
      const [handsFree, ptt] = element("#talk-options").children;
      (toHandsFree ? ptt : handsFree).dispatchEvent(new Event("click"));
      t.after(() => call.stopCall());
      t.after(() => { element("#allow-interrupt").checked = false; });
      element("#allow-interrupt").checked = true;
      await call.startCall();
      const active = transport.currentCall;
      const peer = active.peer;
      const { EVENT } = transport;
      call.sendTyped(active, store.recordTurn(active.conversation, "user", "Tell me a story."), new Element());
      peer.event({ type: EVENT.responseCreated, response: { id: "speaking" } });
      peer.event({ type: EVENT.playbackStarted, response_id: "speaking" });
      peer.event({ type: EVENT.speechStarted, item_id: "overlap" });
      const orb = element("#voice-orb");
      const down = () => orb.dispatchEvent(Object.assign(new Event("pointerdown"), { button: 0, isPrimary: true, pointerId: 1 }));
      const click = () => orb.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
      const cancels = () => peer.channel.sent.filter(event => event.type === EVENT.cancelResponse);
      if (!toHandsFree) assert.equal(orb.getAttribute("aria-label"), "Stop Sidekick");
      down();
      (toHandsFree ? handsFree : ptt).dispatchEvent(new Event("click"));
      assert.equal(orb.getAttribute("aria-label"), "Stop Sidekick");
      click();
      assert.equal(cancels().length, 0);
      assert.equal(peer.mic.enabled, false);
      down();
      click();
      assert.deepEqual(cancels().map(event => event.response_id), ["speaking"]);
      assert.equal(peer.channel.sent.filter(event => event.type === EVENT.clearPlayback).length, 1);
      assert.equal(transport.speaker.muted, true);
      assert.equal(peer.mic.enabled, false);
      assert.equal(transport.currentCall, active);
    });
  }
  await t.test("Stop reply interrupts push to talk without hanging up", async t => {
    const [handsFree, ptt] = element("#talk-options").children;
    t.after(() => { call.stopCall(); handsFree.dispatchEvent(new Event("click")); });
    ptt.dispatchEvent(new Event("click"));
    await call.startCall();
    const active = transport.currentCall;
    const peer = active.peer;
    const stop = element("#stop-reply");
    call.sendTyped(active, store.recordTurn(active.conversation, "user", "Explain the agenda."), new Element());
    peer.event({ type: transport.EVENT.responseCreated, response: { id: "agenda" } });
    peer.event({ type: transport.EVENT.playbackStarted, response_id: "agenda" });
    assert.equal(stop.hidden, false);
    stop.dispatchEvent(new Event("click"));
    assert.ok(peer.channel.sent.some(e => e.type === transport.EVENT.cancelResponse && e.response_id === "agenda"));
    assert.equal(transport.currentCall, active);
    assert.equal(element("#stop-voice").hidden, false);
  });
  await t.test("pointer mode selection focuses the talk control and keyboard selection keeps focus", () => {
    const [handsFree, ptt] = element("#talk-options").children;
    ptt.focus();
    ptt.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
    assert.ok(document.activeElement === element("#call"), "pointer selection should focus the stage talk control");
    handsFree.focus();
    handsFree.dispatchEvent(Object.assign(new Event("click"), { detail: 0 }));
    assert.ok(document.activeElement === handsFree, "keyboard selection should keep focus on the mode button");
  });
  await t.test("Settings records and resets a push-to-talk key and shares its mode with the stage", () => {
    const recorder = element("#talk-key");
    recorder.dispatchEvent(new Event("click"));
    for (const type of ["keydown", "keyup"]) recorder.dispatchEvent(Object.assign(new Event(type), { code: "F8", key: "F8" }));
    assert.equal(recorder.textContent, "F8");
    element("#talk-key-reset").dispatchEvent(new Event("click"));
    assert.equal(recorder.textContent, "Space");
    const [handsFree, ptt] = element("#settings-talk-mode").children;
    ptt.dispatchEvent(new Event("click"));
    assert.equal(element("#talk-options").children[1].getAttribute("aria-pressed"), "true");
    handsFree.dispatchEvent(new Event("click"));
    recorder.dispatchEvent(new Event("click"));
    for (const type of ["keydown", "keyup"]) recorder.dispatchEvent(Object.assign(new Event(type), { code: "KeyK", key: "k" }));
  });
  // Same synced frontend, same browser storage, authenticated as a Site visitor.
  principal = "visitor";
  await auth.gate();
  await t.test("Site holds the pointer and keyboard with Tap saved, and gates rapid mode changes", async t => {
    t.after(() => { delayGrant?.resolve(); delayGrant = null; call.stopCall(); });
    settings.connectSettings({ changed: call.applySettings });
    const [handsFree, ptt] = element("#talk-options").children;
    const select = button => button.dispatchEvent(new Event("click"));
    select(ptt);
    await call.startCall();
    const site = transport.currentCall;
    const mic = site.peer.mic;
    const orb = element("#voice-orb");
    document.elementFromPoint = () => orb;
    const pointer = type => orb.dispatchEvent(Object.assign(new Event(type), { button: 0, isPrimary: true, pointerId: 1 }));
    const key = type => document.dispatchEvent(Object.assign(new Event(type), { code: "KeyK" }));
    assert.equal(mic.enabled, false);
    pointer("pointerdown");
    assert.equal(mic.enabled, true);
    pointer("pointerup");
    select(orb);
    assert.equal(mic.enabled, false);
    key("keydown");
    assert.equal(mic.enabled, true);
    key("keyup");
    assert.equal(mic.enabled, false);
    pointer("pointerdown");
    const first = site.peer;
    delayGrant = Promise.withResolvers();
    const gate = [];
    let enabled = mic.enabled;
    Object.defineProperty(mic, "enabled", { get: () => enabled, set(value) { gate.push(value); enabled = value; } });
    select(handsFree);
    assert.equal(mic.enabled, false);
    assert.match(element("#mic-status").textContent, /switch/i);
    assert.equal(first.channel.sent.at(-1).type, "input_audio_buffer.clear");
    await until(() => offers.at(-1).pushToTalk === false);
    select(ptt);
    assert.equal(call.beginTalking(), false);
    delayGrant.resolve();
    await until(() => site.link === "live" && site.peer !== first && site.mic.ptt);
    pointer("pointerup");
    assert.equal(mic.enabled, false);
    assert.equal(element("#mic-status").textContent, "Mic closed");
    assert.equal(element("#talk-label").textContent, "Hold to talk");
    assert.ok(gate.length && gate.every(enabled => !enabled), "no peer opened the mic during the switch");
    delayGrant = null;
    let now = performance.now();
    t.mock.method(performance, "now", () => now);
    const answering = site.peer;
    pointer("pointerdown");
    now += 400;
    pointer("pointerup");
    assert.ok(answering.channel.sent.some(event => event.type === "input_audio_buffer.commit"));
    answering.event({ type: "response.created", response: { id: "answering" } });
    select(handsFree);
    assert.equal(mic.enabled, false);
    assert.equal(call.beginTalking(), false);
    assert.equal(answering.connectionState, "connected");
    answering.event({ type: "response.done", response: { id: "answering", status: "completed", output: [] } });
    await until(() => site.link === "live" && site.peer !== answering);
    assert.equal(mic.enabled, true);
    assert.equal(element("#mic-status").textContent, "Mic open");
    call.stopCall();
    select(ptt);
  });
  await t.test("a switch at 59 seconds preserves the Site quiet deadline and explains hangup", async t => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await call.startCall();
    const site = transport.currentCall;
    assert.equal(site.link, "live");
    now = 59_000;
    t.mock.timers.tick(now);
    assert.equal(transport.currentCall, site);
    delayGrant = Promise.withResolvers();
    element("#talk-options").children[0].dispatchEvent(new Event("click"));
    now += 1000;
    t.mock.timers.tick(1000);
    assert.equal(transport.currentCall, null);
    assert.match(element("#status").textContent, /ended after a minute of quiet/i);
    delayGrant.resolve();
    delayGrant = null;
  });
  const siteAuth = await import("../site/public/auth.js");
  const siteSettings = await import("../site/public/settings.js");
  await siteAuth.gate();
  const inserted = [];
  element(".voice-settings").after = label => inserted.push(label);
  siteSettings.connectSettings({ changed() {} });
  assert.equal(siteSettings.voiceShortcuts.mode, "hold");
  assert.equal(siteSettings.voiceShortcuts.talk.code, "KeyK");
  assert.equal(Reflect.set(siteSettings.voiceShortcuts, "mode", "tap"), false);
  element("#talk-key-reset").dispatchEvent(new Event("click"));
  assert.equal(siteSettings.voiceShortcuts.talk.code, "Space");
  assert.equal(siteSettings.voiceShortcuts.mode, "hold");
  assert.equal(JSON.parse(localStorage.getItem("sidekick.voiceShortcuts")).mode, "tap");
  assert.deepEqual(inserted, []);
  assert.equal(siteSettings.selectedOptions().model, "gpt-realtime-2.1");
  // Exercise the same listeners that the Share screen button and iOS file input use.
  element("#message").value = "";
  document.documentElement = new Element();
  globalThis.history = { state: null };
  globalThis.addEventListener = window.addEventListener.bind(window);
  await import("../web/app.js");
  await t.test("sending a typed question brings it into view after scrolling back", async t => {
    const { addTranscript } = await import("../web/ui.js");
    const panel = element("#transcript-panel");
    const transcript = element("#transcript");
    const rowHeight = 40;
    panel.clientHeight = 120;
    let top = 0;
    Object.defineProperties(panel, {
      scrollHeight: { configurable: true, get: () => transcript.children.length * rowHeight },
      scrollTop: { configurable: true, get: () => top, set: value => { top = Math.min(value, panel.scrollHeight - panel.clientHeight); } },
    });
    for (let i = 0; i < 8; i++) addTranscript("assistant", "Earlier answer " + i);
    panel.scrollTop = 0;
    panel.dispatchEvent(new Event("scroll"));
    addTranscript("assistant", "Incoming caption");
    assert.equal(panel.scrollTop, 0);

    const reply = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", () => reply.promise);
    const input = element("#message");
    input.value = "What time does sketching start?";
    input.dispatchEvent(new Event("input"));
    element("#composer").dispatchEvent(new Event("submit", { cancelable: true }));
    const question = transcript.children.at(-1);
    assert.equal(question.dataset.role, "user");
    assert.equal(question.children[1].textContent, "What time does sketching start?");
    const rowBottom = transcript.children.length * rowHeight;
    assert.ok(rowBottom - rowHeight >= panel.scrollTop && rowBottom <= panel.scrollTop + panel.clientHeight);
    reply.resolve(Response.json({ text: "At 9:15." }));
    await wait(0);
  });
  await t.test("idle Share screen waits for the grant and pins the selected track", async t => {
    t.after(() => { call.stopCall(); camera.stopCapture(); });
    const devices = navigator.mediaDevices;
    const askMic = t.mock.method(devices, "getUserMedia");
    element('input[name="camera"]:checked').value = "screen";
    const button = element("#share-screen");
    const denied = Promise.withResolvers();
    devices.getDisplayMedia = () => denied.promise;
    button.dispatchEvent(new Event("click"));
    denied.reject(new DOMException("Cancelled", "NotAllowedError"));
    await wait(0);
    assert.equal(Boolean(transport.currentCall), false);
    assert.equal(askMic.mock.callCount(), 0);
    const grant = Promise.withResolvers();
    devices.getDisplayMedia = () => grant.promise;
    button.dispatchEvent(new Event("click"));
    assert.equal(Boolean(transport.currentCall), false);
    const capture = stream(true);
    const pins = pipRequests;
    grant.resolve(capture);
    await until(() => transport.currentCall?.link === "live");
    assert.equal(camera.camera.stream, capture);
    assert.equal(pipRequests, pins + 1);
  });
  await t.test("idle screenshot picker leaves the mic closed until a file is chosen", async t => {
    t.after(() => call.stopCall());
    const input = element("#screenshot-input");
    const askMic = t.mock.method(navigator.mediaDevices, "getUserMedia");
    input.dispatchEvent(new Event("click"));
    input.dispatchEvent(new Event("cancel"));
    assert.equal(Boolean(transport.currentCall), false);
    assert.equal(askMic.mock.callCount(), 0);
    globalThis.Image = class { async decode() {} };
    input.dispatchEvent(new Event("click"));
    input.files = [new Blob(["image"], { type: "image/png" })];
    input.dispatchEvent(new Event("change"));
    await until(() => transport.currentCall?.link === "live");
    assert.ok(await transport.currentCall.screenshot.ready);
  });
  await t.test("a refused Safari card offers a visible retry that opens it in one click", async t => {
    t.mock.method(document, "createElement", tag => {
      const node = new Element();
      if (tag === "canvas") {
        node.captureStream = () => stream(true);
        node.getContext = () => ({
          measureText: text => ({ width: text.length }), createRadialGradient: () => ({ addColorStop() {} }),
          fillRect() {}, beginPath() {}, arc() {}, fill() {}, fillText() {},
        });
      }
      if (tag === "video") {
        node.readyState = 2;
        node.webkitSetPresentationMode = mode => {
          if (refuse) throw new DOMException("Requires a user gesture", "NotAllowedError");
          node.webkitPresentationMode = mode;
          node.dispatchEvent(new Event("webkitpresentationmodechanged"));
        };
      }
      return node;
    });
    let refuse = true;
    navigator.userAgent = "Version/18.0 Safari/605.1.15";
    window.documentPictureInPicture = undefined;
    document.body = new Element();
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => "black" });
    globalThis.MutationObserver = class { observe() {} disconnect() {} };
    elements.set("#retry-float", new Element());
    elements.set("#float-status", new Element());
    const safari = await import("../web/live/stage.js?safari");
    t.after(() => { safari.closePinnedOrb(); call.stopCall(); camera.stopCapture(); });
    navigator.mediaDevices.getDisplayMedia = async () => stream(true);
    element('input[name="camera"]:checked').value = "screen";
    await camera.chooseScreen();
    await call.startCall();
    safari.render(transport.currentCall);
    const retry = element("#retry-float");
    await until(() => !retry.hidden);
    assert.equal(element("#float-status").hidden, true);
    refuse = false;
    retry.dispatchEvent(new Event("click"));
    await until(() => retry.hidden);
    assert.equal(document.body.children.at(-1).webkitPresentationMode, "picture-in-picture");
  });
});
