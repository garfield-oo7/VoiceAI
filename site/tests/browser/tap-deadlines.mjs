// Run with Playwright Chromium installed: node site/tests/browser/tap-deadlines.mjs
// PLAYWRIGHT_MODULE and CHROMIUM_PATH can point to an existing Playwright and browser installation.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--autoplay-policy=no-user-gesture-required"] });
const assets = fileURLToPath(new URL("../../public/", import.meta.url));
const origin = "https://sidekick.test";

async function probe(mode) {
  const page = await browser.newPage();
  const ended = [];
  let renewals = 0;
  try {
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      switch (url.pathname) {
        case "/api/auth/me": return route.fulfill({ json: { kind: "visitor", voiceRelay: true, idleEndSeconds: 60 } });
        case "/session": return route.fulfill({ json: { sdp: "v=0", call: "tap-test", paidSeconds: 60 } });
        case "/session/heartbeat":
          renewals++;
          return route.fulfill({ json: { paidSeconds: 60 } });
        case "/session/end":
          ended.push(route.request().postDataJSON().call);
          return route.fulfill({ status: 204 });
        case "/memories": return route.fulfill({ json: [] });
        default: return route.fulfill({ path: resolve(assets, "." + (url.pathname === "/" ? "/index.html" : url.pathname)) });
      }
    });
    await page.addInitScript(() => {
      localStorage.setItem("sidekick.talkMode", "pushToTalk");
      localStorage.setItem("sidekick.voiceShortcuts", JSON.stringify({ mode: "tap" }));
      window.commits = 0;
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const source = audio.createOscillator();
        const gain = audio.createGain();
        gain.gain.value = 0;
        window.volume = gain.gain;
        const dest = audio.createMediaStreamDestination();
        source.connect(gain).connect(dest);
        source.start();
        await audio.resume();
        return dest.stream;
      };
      window.RTCPeerConnection = class {
        addTransceiver() { return { sender: { replaceTrack(track) { window.track = track; } } }; }
        createDataChannel() {
          this.channel = {
            readyState: "connecting",
            send(data) {
              const e = JSON.parse(data);
              if (e.type === "input_audio_buffer.commit") window.commits++;
              if (e.type === "response.create") window.replyMetadata = e.response.metadata;
              if (e.type === "response.create" && !window.commits) {
                const response = { id: "greeting", metadata: e.response.metadata, status: "completed" };
                queueMicrotask(() => {
                  for (const type of ["response.created", "response.done"]) this.onmessage({ data: JSON.stringify({ type, response }) });
                });
              }
            },
            close() { this.readyState = "closed"; },
          };
          window.responseStarted = metadata => this.channel.onmessage({ data: JSON.stringify({
            type: "response.created", response: { id: "answer", metadata },
          }) });
          return this.channel;
        }
        createOffer() { return { type: "offer", sdp: "v=0" }; }
        setLocalDescription() {}
        setRemoteDescription() {
          this.channel.readyState = "open";
          this.channel.onopen();
          this.channel.onmessage({ data: JSON.stringify({ type: "session.created", session: { tools: [{ name: "get_weather" }] } }) });
        }
        close() {}
      };
    });
    await page.clock.install();
    await page.goto(origin);
    await page.click("#call");
    await page.waitForSelector('[data-voice-state="listening"]');
    await page.click("#call");
    const speaking = mode === "pause" || mode === "hard-cap";
    if (speaking) await page.evaluate(() => { window.volume.value = 0.2; });
    const snapshot = () => page.evaluate(() => ({
      state: document.querySelector("#camera-screen").dataset.voiceState,
      mic: window.track.enabled, commits: window.commits,
    }));
    // Let physical Web Audio samples reach the track before advancing the browser timers.
    await page.waitForTimeout(150);
    const advance = async ms => {
      for (let left = ms; left > 0; left -= 1000) {
        await page.clock.fastForward(Math.min(left, 1000));
        await page.waitForTimeout(3);
      }
    };
    await advance(60_000);
    console.log(mode, "at recording limit", await snapshot());
    if (speaking) {
      assert.deepEqual(await snapshot(), { state: "hearing", mic: true, commits: 0 });
      if (mode === "pause") {
        await page.evaluate(() => { window.volume.value = 0; });
        await page.waitForTimeout(150);
        await page.clock.runFor(1200);
      } else {
        await advance(28_000);
        assert.equal((await snapshot()).commits, 0);
        await advance(2000);
      }
      console.log(mode, "after pause or cap", await snapshot());
      assert.deepEqual(await snapshot(), { state: "thinking", mic: false, commits: 1 });
    } else {
      assert.equal((await snapshot()).commits, 1);
      await advance(10_000);
      if (mode === "reply-started") {
        await page.evaluate(() => window.responseStarted(window.replyMetadata));
        await advance(10_000);
        assert.deepEqual(ended, []);
        assert.equal((await snapshot()).state, "thinking");
        return;
      }
      await page.evaluate(() => window.responseStarted({ turn: "unrelated" }));
      await advance(6000);
      const stateAtDeadline = await snapshot();
      const heartbeatsAtDeadline = renewals;
      await advance(120_000);
      console.log(mode, "after reply deadline", stateAtDeadline, { ended, furtherRenewals: renewals - heartbeatsAtDeadline });
      assert.deepEqual(ended, ["tap-test"]);
      assert.equal(renewals, heartbeatsAtDeadline);
      assert.equal(stateAtDeadline.state, "idle");
      assert.match(await page.locator("#status").innerText(), /reply|respond/i);
    }
  } finally {
    await page.close();
  }
}

try {
  for (const mode of process.argv.slice(2).length ? process.argv.slice(2) : ["pause", "hard-cap", "no-reply", "reply-started"]) {
    try { await probe(mode); }
    catch (error) { console.error(mode, error); process.exitCode = 1; }
  }
} finally {
  await browser.close();
}
