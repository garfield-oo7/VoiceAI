import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const page = await browser.newPage({ bypassCSP: true });
const state = () => page.locator("#camera-screen").getAttribute("data-voice-state");
const micEnabled = () => page.evaluate(() => window.__mic.getAudioTracks().map(track => track.enabled));
const inject = event => page.evaluate(e => window.__ch.onmessage({ data: JSON.stringify(e) }), event);
const wait = () => new Promise(resolve => setTimeout(resolve, 60));
const observedAt = [];
const statuses = [];
const attached = [];
let overlap = false;
let extended = false;
let endCount = 0;
let reports = 0;

try {
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "https://sidekick.test") return route.abort();
    const file = fileURLToPath(new URL("../../web" + (url.pathname === "/" ? "/index.html" : url.pathname), import.meta.url));
    return statSync(file, { throwIfNoEntry: false })?.isFile()
      ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });
  await page.addInitScript(() => {
    localStorage.setItem("sidekick.talkMode", "pushToTalk");
    window.__sent = [];
    navigator.mediaDevices.getUserMedia = async () => {
      window.__mic = new AudioContext().createMediaStreamDestination().stream;
      return window.__mic;
    };
    window.RTCPeerConnection = class {
      connectionState = "new";
      createDataChannel() {
        return window.__ch = {
          readyState: "connecting",
          send(data) { window.__sent.push(JSON.parse(data)); },
          close() { this.readyState = "closed"; },
        };
      }
      addTransceiver() { return { sender: { replaceTrack: async () => {} } }; }
      async createOffer() { return { type: "offer", sdp: "v=0" }; }
      async setLocalDescription() {}
      async setRemoteDescription() {
        this.connectionState = "connected";
        setTimeout(() => { window.__ch.readyState = "open"; window.__ch.onopen(); }, 10);
      }
      async getStats() { return new Map(); }
      close() { this.connectionState = "closed"; }
    };
  });
  await page.route("**/session/config", route => route.fulfill({ json: { session: { type: "realtime" } } }));
  await page.route("**/api/auth/me", route => route.fulfill({ json: {
    kind: "visitor", voiceRelay: true, callObserver: true, idleEndSeconds: 60,
  } }));
  await page.route("**/session", route => {
    assert.equal(route.request().postDataJSON().callVersion, 2);
    return route.fulfill({ json: { sdp: "v=0", call: "fixture-call", paidSeconds: 60 } });
  });
  await page.route("**/session/observe", route => {
    observedAt.push(route.request().postDataJSON().call);
    attached.push(route);
    if (attached.length === 2) {
      overlap = true;
      return attached.shift().fulfill({ status: 204 });
    }
  });
  await page.route("**/session/heartbeat", route => {
    const seconds = extended ? 60 : reports === 0 ? 19 : Math.max(1, 19 - reports);
    reports++;
    statuses.push(seconds);
    return route.fulfill({ json: { paidSeconds: seconds, standby: !extended } });
  });
  await page.route("**/session/end", route => {
    assert.equal(route.request().postDataJSON().call, "fixture-call");
    endCount++;
    return route.fulfill({ status: 204, body: "" });
  });
  await page.goto("https://sidekick.test/");
  await page.waitForFunction(() => !document.querySelector("#call").disabled);
  await page.clock.install();
  await page.click("#call");
  await page.waitForFunction(() => window.__ch?.readyState === "open");
  await inject({ type: "session.updated", session: { type: "realtime", model: "gpt-realtime-2.1",
    audio: { output: { voice: "marin" } } } });
  await page.waitForFunction(() => window.__sent.some(event => event.type === "response.create"));
  const metadata = await page.evaluate(() => window.__sent.find(event => event.type === "response.create").response.metadata);
  const response = { id: "greeting", status: "completed", metadata, output: [] };
  await inject({ type: "response.created", response });
  await inject({ type: "output_audio_buffer.started", response_id: response.id });
  await inject({ type: "response.output_audio_transcript.delta", response_id: response.id, item_id: "greeting-item", delta: "Hello" });
  await inject({ type: "response.done", response });
  await inject({ type: "output_audio_buffer.stopped", response_id: response.id });
  assert.equal(await state(), "listening");
  for (let i = 0; i < 4; i++) {
    await page.clock.fastForward(10_000);
    await wait();
  }
  assert.deepEqual(statuses, [19]);
  while (statuses.at(-1) > 1) {
    await page.clock.fastForward(1000);
    await wait();
    assert.ok(reports <= 19);
  }
  assert.equal(await state(), "listening");
  await page.keyboard.down(" ");
  assert.deepEqual(await micEnabled(), [true]);
  await inject({ type: "conversation.item.input_audio_transcription.delta", item_id: "voice", delta: "I'm speaking now." });
  extended = true; // The Worker can record qualifying activity after its most recent heartbeat response.
  const reportsBeforeExpiry = reports;
  await page.clock.fastForward(1000);
  await wait();
  assert.notEqual(await state(), "idle");
  assert.deepEqual(await micEnabled(), [true]);
  assert.equal(endCount, 0);
  assert.equal(reports, reportsBeforeExpiry + 1);
  assert.ok(overlap, "replacement started while the first observer request was still open");
  assert.ok(observedAt.every(id => id === "fixture-call"));
  console.log("PTT remained live after the one-second grant, one confirmation heartbeat, zero end requests.");
  await page.route("**/session/heartbeat", route => route.fulfill({ status: 503, json: {} }));
  await page.clock.fastForward(60_000);
  await wait();
  assert.equal(endCount, 0);
  assert.deepEqual(await micEnabled(), [true]);
  await page.route("**/session/heartbeat", route => route.fulfill({
    status: 409, json: { code: "call_ended", final: true },
  }));
  await page.clock.fastForward(60_000);
  await wait();
  assert.equal(endCount, 1);
  console.log("The Worker returned a final verdict and the page ended the call.");
} finally {
  await Promise.allSettled(attached.map(route => route.fulfill({ status: 503 })));
  await browser.close();
}
