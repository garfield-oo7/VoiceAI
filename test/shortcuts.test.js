import assert from "node:assert/strict";
import test from "node:test";
import { bindVoiceKeys, DEFAULT_SHORTCUTS, loadShortcuts, saveShortcuts } from "../web/live/shortcuts.js";

function keyboard(overrides = {}, ptt = true) {
  const settings = { ...DEFAULT_SHORTCUTS, ...overrides };
  const win = new EventTarget();
  win.document = new EventTarget();
  const call = { link: "live", mic: { ptt, held: false, userMuted: false } };
  const turns = [];
  let heldAt = 0;
  const detach = bindVoiceKeys(win, {
    getCall: () => call,
    preferences: () => settings,
    beginTalking() {
      if (call.mic.held) return false;
      call.mic.heldAt = ++heldAt;
      call.mic.held = true;
      return true;
    },
    endTalking(send) {
      assert.ok(call.mic.held);
      call.mic.held = false;
      turns.push(send ? "sent" : "discarded");
    },
    setMuted(muted) { call.mic.userMuted = muted; },
  });
  function key(type, code, props) {
    const event = Object.assign(new Event(type, { cancelable: true }), { code }, props);
    return !win.document.dispatchEvent(event);
  }
  return {
    call, turns, win, detach,
    down: (code, props) => key("keydown", code, props),
    up: (code) => key("keyup", code),
  };
}

const option = { code: "AltRight", key: "Alt" };
const f13 = { code: "F13", key: "F13" };

test("device settings round-trip both bindings and the gesture, with per-field defaults", () => {
  const data = new Map();
  const storage = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) };
  assert.deepEqual(loadShortcuts(storage), DEFAULT_SHORTCUTS);
  const settings = { talk: option, mute: f13, mode: "tap" };
  saveShortcuts(settings, storage);
  assert.deepEqual(loadShortcuts(storage), settings);
  const read = raw => loadShortcuts({ getItem: () => raw });
  assert.deepEqual(read("{"), DEFAULT_SHORTCUTS);
  assert.deepEqual(read(JSON.stringify({ ...settings, mute: { code: "Escape", key: "Escape" } })),
    { ...settings, mute: DEFAULT_SHORTCUTS.mute });
  const blocked = { getItem() { throw Error(); }, setItem() { throw Error(); } };
  assert.deepEqual(loadShortcuts(blocked), DEFAULT_SHORTCUTS);
  assert.doesNotThrow(() => saveShortcuts(settings, blocked));
});

test("Space holds until release, including when focus moves onto a control", () => {
  const k = keyboard();
  assert.ok(k.down("Space"));
  assert.ok(k.call.mic.held);
  k.down("Space", { repeat: true });
  k.win.document.closest = () => ({});
  assert.ok(k.up("Space"));
  assert.deepEqual(k.turns, ["sent"]);
  assert.equal(k.down("Space"), false);
  assert.equal(k.call.mic.held, false);
});

test("a remapped key matches the physical code and leaves Space, typing and chords alone", () => {
  const k = keyboard({ talk: f13 });
  assert.equal(k.down("Space"), false);
  k.up("Space");
  assert.equal(k.down("F13", { ctrlKey: true }), false);
  k.up("F13");
  k.win.document.closest = () => ({});
  assert.equal(k.down("F13"), false);
  k.up("F13");
  k.win.document.closest = () => null;
  assert.ok(k.down("F13", { key: "Unidentified" }));
  assert.ok(k.call.mic.held);
  k.win.dispatchEvent(new Event("blur"));
  k.up("F13");
  assert.deepEqual(k.turns, ["discarded"]);
});

test("a lone modifier holds after a grace period and never sends a chord", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const k = keyboard({ talk: option });
  k.down("AltLeft", { altKey: true });
  t.mock.timers.tick(300);
  assert.equal(k.call.mic.held, false);
  k.up("AltLeft");
  for (const elapsed of [20, 300]) {
    k.down("AltRight", { altKey: true });
    t.mock.timers.tick(elapsed);
    assert.equal(k.call.mic.held, elapsed === 300);
    assert.equal(k.down("KeyE", { altKey: true }), false);
    t.mock.timers.tick(300);
    assert.equal(k.call.mic.held, false);
    k.up("KeyE");
    k.up("AltRight");
  }
  k.down("AltRight", { altKey: true });
  t.mock.timers.tick(300);
  assert.ok(k.call.mic.held);
  k.up("AltRight");
  assert.deepEqual(k.turns, ["discarded", "sent"]);
});

test("tap mode starts once per press, sends on the next tap and discards on blur", () => {
  const k = keyboard({ mode: "tap" });
  k.down("Space");
  k.down("Space", { repeat: true });
  k.up("Space");
  assert.ok(k.call.mic.held);
  k.down("Space");
  k.up("Space");
  assert.deepEqual(k.turns, ["sent"]);
  k.down("Space");
  k.up("Space");
  k.win.dispatchEvent(new Event("blur"));
  assert.deepEqual(k.turns, ["sent", "discarded"]);
});

test("a tap or mute modifier acts on solo release only", () => {
  for (const ptt of [true, false]) {
    const k = keyboard({ talk: option, mute: option, mode: "tap" }, ptt);
    const active = () => ptt ? k.call.mic.held : k.call.mic.userMuted;
    k.down("AltRight", { altKey: true });
    assert.equal(active(), false);
    k.down("KeyE", { altKey: true });
    k.up("AltRight");
    k.up("KeyE");
    assert.equal(active(), false);
    k.down("AltRight", { altKey: true });
    k.up("AltRight");
    assert.ok(active());
  }
});

test("M toggles hands-free mute only once per press and detached windows release their listeners", () => {
  const k = keyboard({}, false);
  k.down("KeyM");
  k.down("KeyM", { repeat: true });
  k.up("KeyM");
  assert.ok(k.call.mic.userMuted);
  k.detach();
  assert.equal(k.down("KeyM"), false);
  assert.ok(k.call.mic.userMuted);
});

test("a Command chord with a missing letter keyup leaves the next shortcut available", () => {
  const k = keyboard();
  k.down("MetaLeft", { metaKey: true });
  k.down("KeyC", { metaKey: true });
  k.up("MetaLeft");
  assert.ok(k.down("Space"));
  assert.ok(k.call.mic.held);
});

test("a modifier pressed before a round trip through Hands-free never opens the mic", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const k = keyboard({ talk: option });
  k.call.mic.gesture = 0;
  k.down("AltRight", { altKey: true });
  k.call.mic.gesture += 2;
  t.mock.timers.tick(250);
  assert.equal(k.call.mic.held, false);
  k.up("AltRight");
  assert.deepEqual(k.turns, []);
  k.down("AltRight", { altKey: true });
  t.mock.timers.tick(250);
  assert.ok(k.call.mic.held);
  k.up("AltRight");
  assert.deepEqual(k.turns, ["sent"]);
});
