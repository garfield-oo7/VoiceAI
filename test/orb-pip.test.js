import assert from "node:assert/strict";
import test from "node:test";
import { canPinSidekick, createOrbPip } from "../web/live/orb-pip.js";

const chromium = "Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 Chrome/145.0 Safari/537.36";

test("Pin requires Document PiP on a supported desktop", () => {
  function supported(userAgent, options = {}, api = { requestWindow() {} }) {
    return canPinSidekick({ navigator: { userAgent, ...options }, documentPictureInPicture: api });
  }
  for (const ua of [chromium, chromium + " Edg/145", "Mozilla/5.0 Firefox/151.0"]) assert.ok(supported(ua));
  for (const ua of ["Version/26 Safari/605.1", "Firefox/150.0", chromium + " OPR/102", chromium + " Mobile"]) {
    assert.equal(supported(ua), false);
  }
  for (const brand of ["Google Chrome", "Microsoft Edge", "Opera"]) {
    assert.equal(supported(chromium, { userAgentData: { brands: [{ brand }] } }), brand !== "Opera");
  }
  assert.equal(supported(chromium, { maxTouchPoints: 5 }), false);
  assert.equal(supported(chromium, { userAgentData: { mobile: true } }), false);
  assert.equal(supported(chromium, {}, null), false);
});

function pipWindow() {
  return Object.assign(new EventTarget(), {
    closed: false,
    close() { this.closed = true; this.dispatchEvent(new Event("pagehide")); },
    focus() { this.focused = true; },
  });
}

test("repeated pins share one window; dismissing it releases bindings and permits repinning", async () => {
  const windows = [];
  const pip = createOrbPip({ requestWindow() {
    windows.push(pipWindow());
    return windows.at(-1);
  } }, (win, signal) => ({ win, signal }));
  await Promise.all([pip.open(), pip.open()]);
  const first = pip.view;
  await pip.open();
  assert.ok(first.win.focused);
  assert.equal(windows.length, 1);
  first.win.close();
  assert.ok(first.signal.aborted);
  assert.equal(pip.view, undefined);
  await pip.open();
  assert.notEqual(first.win, pip.view.win);
  const second = pip.view;
  pip.close();
  assert.ok(second.win.closed);
  assert.ok(second.signal.aborted);
});

test("a late grant after hangup closes only the obsolete window", async () => {
  const grants = [];
  const pip = createOrbPip({ requestWindow: () => new Promise(resolve => grants.push(resolve)) }, win => win);
  const first = pip.open();
  pip.close();
  const second = pip.open();
  const live = pipWindow();
  grants[1](live);
  await second;
  const stale = pipWindow();
  grants[0](stale);
  await first;
  assert.ok(stale.closed);
  assert.equal(pip.view, live);
  assert.equal(live.closed, false);
});

test("request refusal leaves Pin available to retry", async () => {
  const win = pipWindow();
  let refused = true;
  const pip = createOrbPip({ async requestWindow() {
    if (refused) throw new Error("Permission denied");
    return win;
  } }, w => w);
  await assert.rejects(pip.open(), /Permission denied/);
  refused = false;
  await pip.open();
  assert.equal(pip.view, win);
});

test("automatic pin validates the share before request and mount and leaves focus alone", async () => {
  const grants = [];
  const pip = createOrbPip({ requestWindow: () => new Promise(resolve => grants.push(resolve)) }, win => win);
  let shared = false;
  const auto = () => pip.open({ currentShare: () => shared });
  await Promise.race([auto(), Promise.resolve()]);
  assert.equal(grants.length, 0);
  shared = true;
  const opening = auto();
  shared = false;
  const stale = pipWindow();
  grants[0](stale);
  await opening;
  assert.ok(stale.closed);
  assert.equal(pip.view, undefined);
  shared = true;
  const fresh = pipWindow();
  const next = auto();
  grants[1](fresh);
  await next;
  await auto();
  assert.equal(fresh.focused, undefined);
  assert.equal(pip.view, fresh);
});

test("floating captions fit two measured lines with a long final word", async () => {
  const { fitLines } = await import("../web/live/video-pip.js");
  const font = { measureText: text => ({ width: Array.from(text).length * 8 }) };
  assert.deepEqual(fitLines(font, "Which window is visible?", 56, 2), ["Which", "window…"]);
  assert.deepEqual(fitLines(font, "ABCDEFGHIJKLMNO", 56, 2), ["ABCDEFG", "HIJKLM…"]);
});
