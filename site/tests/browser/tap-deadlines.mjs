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
    await page.addInitScript(mode => {
      localStorage.setItem("sidekick.talkMode", "pushToTalk");
      localStorage.setItem("sidekick.voiceShortcuts", JSON.stringify({ mode: "tap" }));
      window.commits = 0;
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const source = audio.createOscillator();
        const gain = audio.createGain();
        gain.gain.value = mode === "quiet-speech" ? 0.003 : 0;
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
              if (e.type === "response.create") {
                window.replyMetadata = e.response.metadata;
                window.replyRequests = (window.replyRequests || 0) + 1;
              }
              if (e.type === "response.create" && !window.commits && mode !== "greeting-stall") {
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
          window.receive = event => this.channel.onmessage({ data: JSON.stringify(event) });
          return this.channel;
        }
        createOffer() { return { type: "offer", sdp: "v=0" }; }
        setLocalDescription() {}
        setRemoteDescription() {
          this.channel.readyState = "open";
          this.channel.onopen();
          this.channel.onmessage({ data: JSON.stringify({ type: "session.created", session: { tools: [{ name: "get_weather" }] } }) });
        }
        async getStats() {
          return new Map([["remote", { type: "inbound-rtp", kind: "audio", audioLevel: window.remoteVolume || 0 }]]);
        }
        close() {}
      };
    }, mode);
    await page.clock.install();
    await page.goto(origin);
    await page.click("#call");
    const advance = async ms => {
      for (let left = ms; left > 0; left -= 1000) {
        await page.clock.fastForward(Math.min(left, 1000));
        await page.waitForTimeout(3);
      }
    };
    if (mode === "greeting-stall") {
      await page.waitForFunction(() => window.replyMetadata);
      await page.evaluate(() => window.responseStarted(window.replyMetadata));
      await advance(46_000);
      assert.deepEqual(ended, ["tap-test"]);
      return;
    }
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
    if (mode === "delayed-frame" || mode === "stuck-frame") {
      await page.evaluate(() => {
        window.replyMetadata = null;
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = async function () {
          await new Promise(resolve => { window.finishCapture = resolve; });
          return decode.call(this);
        };
      });
      await page.locator("#screenshot-input").setInputFiles({
        name: "screen.svg", mimeType: "image/svg+xml",
        buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>'),
      });
      await advance(80_000);
      assert.equal((await snapshot()).commits, 1);
      assert.equal(await page.evaluate(() => window.replyMetadata), null);
      assert.deepEqual(ended, []);
      if (mode === "stuck-frame") {
        await advance(26_000);
        assert.deepEqual(ended, ["tap-test"]);
        return;
      }
      await page.evaluate(() => window.finishCapture());
      await page.waitForFunction(() => window.replyMetadata);
      await advance(12_000);
      assert.deepEqual(ended, []);
      await advance(4000);
      assert.deepEqual(ended, ["tap-test"]);
      return;
    }
    if (mode === "quiet-speech") {
      await advance(58_000);
      await page.evaluate(() => { window.volume.value = 0.015; });
      await page.waitForTimeout(150);
      await advance(2000);
      assert.deepEqual(await snapshot(), { state: "hearing", mic: true, commits: 0 });
      await page.evaluate(() => { window.volume.value = 0.003; });
      await page.waitForTimeout(150);
      await page.clock.runFor(1200);
      assert.deepEqual(await snapshot(), { state: "thinking", mic: false, commits: 1 });
      return;
    }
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
      if (mode === "confirmed-late" || mode === "confirmed-unanswered") {
        await page.evaluate(() => {
          window.receive({ type: "input_audio_buffer.committed", item_id: "question" });
          window.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "question", transcript: "What did you hear?" });
        });
        await advance(7000);
        assert.deepEqual(ended, []);
        if (mode === "confirmed-late") {
          await page.evaluate(() => window.responseStarted(window.replyMetadata));
          await advance(30_000);
          assert.deepEqual(ended, []);
        } else {
          await advance(29_000);
          assert.deepEqual(ended, ["tap-test"]);
        }
        return;
      }
      if (mode === "long-audio" || mode === "tool-progress") {
        await page.evaluate(() => window.responseStarted(window.replyMetadata));
        if (mode === "long-audio") {
          await page.evaluate(() => {
            window.remoteVolume = 0.1;
            window.receive({ type: "output_audio_buffer.started", response_id: "answer" });
          });
          await advance(60_000);
          assert.deepEqual(ended, []);
          // The tool's answer can continue in the preamble's buffer with no second playback-start event.
          await page.evaluate(() => window.receive({ type: "response.done", response: {
            id: "answer", status: "completed", output: [{ type: "function_call", name: "get_weather",
              call_id: "weather", arguments: "{}", status: "completed" }],
          } }));
          await page.waitForFunction(() => window.replyRequests === 3);
          await page.evaluate(() => window.receive({ type: "response.created", response: { id: "forecast", metadata: window.replyMetadata } }));
          await advance(60_000);
          assert.deepEqual(ended, []);
          await page.evaluate(() => { window.remoteVolume = 0; });
        } else {
          for (let i = 0; i < 3; i++) {
            await advance(35_000);
            await page.evaluate(() => window.receive({
              type: "response.function_call_arguments.delta", response_id: "answer", call_id: "lookup", delta: "part",
            }));
            assert.deepEqual(ended, []);
          }
        }
        await advance(47_000);
        assert.deepEqual(ended, ["tap-test"]);
        return;
      }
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
  for (const mode of process.argv.slice(2).length ? process.argv.slice(2) : ["pause", "hard-cap", "no-reply", "reply-started", "quiet-speech", "delayed-frame", "stuck-frame", "confirmed-late", "confirmed-unanswered", "greeting-stall", "long-audio", "tool-progress"]) {
    try { await probe(mode); console.log("PASS", mode); }
    catch (error) { console.error(mode, error); process.exitCode = 1; }
  }
} finally {
  await browser.close();
}
