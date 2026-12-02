import test from "node:test";
import assert from "node:assert/strict";
import { createVideoPip } from "../web/live/video-pip.js";

function statusCard(t) {
  let player;
  const ctx = {
    measureText: text => ({ width: text.length }),
    createRadialGradient: () => ({ addColorStop() {} }),
    fillRect() {}, fillText() {}, beginPath() {}, arc() {}, fill() {},
  };
  const canvas = {
    getContext: () => ctx,
    captureStream() {
      const track = { readyState: "live", stop() { this.readyState = "ended"; } };
      return { getTracks: () => [track] };
    },
  };
  class Video extends EventTarget {
    readyState = 0;
    async play() { this.readyState = 2; }
    setAttribute() {}
    remove() {}
    async requestPictureInPicture() {
      document.pictureInPictureElement = this;
      this.dispatchEvent(new Event("enterpictureinpicture"));
    }
  }
  globalThis.document = {
    createElement: tag => tag === "video" ? new Video() : canvas,
    pictureInPictureEnabled: true,
    querySelector: () => null,
    body: { append(video) { player = video; } },
    async exitPictureInPicture() { this.pictureInPictureElement = null; },
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "black" });
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = () => {};
  const status = { state: "listening", stateLabel: "Ready", mic: "Mic open", source: "Window" };
  const pip = createVideoPip(() => status, () => {});
  t.after(() => pip.close());
  pip.prepare();
  return { pip, get player() { return player; } };
}

test("dismissing Safari PiP releases its track and prepares the card for the next share", async t => {
  const card = statusCard(t);
  await card.pip.open();
  const first = document.pictureInPictureElement;
  const [track] = first.srcObject.getTracks();
  await document.exitPictureInPicture();
  first.dispatchEvent(new Event("leavepictureinpicture"));
  assert.equal(track.readyState, "ended");
  assert.equal(first.srcObject, null);
  assert.equal(card.pip.active(), false);
  assert.equal(card.pip.ready, true);
  await card.pip.open();
  assert.notEqual(card.player, first);
  assert.equal(document.pictureInPictureElement, card.player);
});
