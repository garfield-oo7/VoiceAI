import assert from "node:assert/strict";
import test from "node:test";
import { fitScreenJpeg, imageBudget, ScreenItem } from "../web/live/screen.js";
import { parseLibraryUpload } from "../site/lib/library.mjs";

const jpeg = "data:image/jpeg;base64,/9j//9k=";

test("screen frames fit the negotiated channel and leave room for their event", () => {
  assert.equal(imageBudget(), 65_024);
  assert.equal(imageBudget(32_768), 32_256);
  assert.equal(imageBudget(1_000_000), 130_560);
  const sizes = [];
  const budget = imageBudget(32_768);
  const result = fitScreenJpeg(2160, 3840, budget, (w, h) => {
    sizes.push([w, h]);
    return jpeg + "A".repeat(Math.ceil(w * h / 8));
  });
  assert.deepEqual(sizes[0], [1080, 1920]);
  assert.ok(sizes.length > 1);
  assert.ok(result.length <= budget);
  const [w, h] = sizes.at(-1);
  assert.ok(Math.abs(w - h * 9 / 16) <= 1);
  assert.ok(h > 500);
});

test("small images keep native dimensions and an impossible budget never sends a frame", () => {
  assert.equal(fitScreenJpeg(80, 45, 100, (w, h) => {
    assert.deepEqual([w, h], [80, 45]);
    return jpeg;
  }), jpeg);
  assert.equal(fitScreenJpeg(1, 1, 2, () => jpeg), null);
  assert.equal(fitScreenJpeg(0, 10, 100, () => assert.fail()), null);
});

test("only changed screens create an image, and superseding or stopping deletes the correct item", () => {
  const events = [];
  const slot = new ScreenItem(event => events.push(event));
  assert.ok(slot.show(jpeg));
  const first = events[0].item;
  assert.deepEqual(first.content, [{ type: "input_image", image_url: jpeg, detail: "high" }]);
  assert.ok(slot.show(jpeg));
  assert.equal(events[1].item.role, "system");
  const [note] = events[1].item.content;
  assert.equal(note.type, "input_text");
  assert.match(note.text, /screen is unchanged/i);
  assert.ok(slot.show("next"));
  const next = events[2].item;
  assert.notEqual(next.id, first.id);
  assert.deepEqual(events[3], { type: "conversation.item.delete", item_id: first.id });
  slot.forget(first.id);
  slot.clear();
  slot.clear();
  assert.deepEqual(events.slice(4), [{ type: "conversation.item.delete", item_id: next.id }]);
});

test("an unsent replacement preserves the last item and a rejected create can be retried", () => {
  const events = [];
  let open = true;
  const slot = new ScreenItem(event => open && events.push(event));
  slot.show(jpeg);
  open = false;
  assert.equal(slot.show("next"), false);
  assert.equal(slot.show(jpeg), false);
  open = true;
  slot.show(jpeg);
  assert.equal(events.length, 2);
  slot.forget(events[0].event_id);
  slot.show(jpeg);
  assert.equal(events.length, 3);
  assert.notEqual(events[0].item.id, events[2].item.id);
});

test("Library accepts screen JPEGs, rejects other formats and unknown sources", () => {
  const body = { kind: "look", source: "screen", image: jpeg };
  assert.equal(parseLibraryUpload(body).record.source, "screen");
  assert.equal(parseLibraryUpload({ ...body, image: "data:image/png;base64,AAAA" }).status, 400);
  assert.equal(parseLibraryUpload({ ...body, source: "other" }).status, 400);
});

test("Stop invalidates queued frames and cannot delete a later screenshot", () => {
  const events = [];
  const slot = new ScreenItem(event => events.push(event));
  const display = new AbortController();
  slot.show(jpeg, display.signal);
  display.abort();
  assert.deepEqual(events[1], { type: "conversation.item.delete", item_id: events[0].item.id });
  assert.equal(slot.show("late frame", display.signal), false);
  const anotherDisplay = new AbortController();
  slot.show(jpeg, anotherDisplay.signal);
  slot.show("screenshot");
  anotherDisplay.abort();
  assert.equal(slot.current.image, "screenshot");
  assert.equal(events.length, 5);
});

test("a reused frame identifies both the image and the reuse message that can be rejected", () => {
  const events = [];
  const slot = new ScreenItem(event => events.push(event));
  const first = slot.show(jpeg);
  const next = slot.show(jpeg);
  assert.deepEqual(first, { kind: "sent", itemId: events[0].item.id, eventId: events[0].event_id });
  assert.deepEqual(next, { kind: "reused", itemId: first.itemId, eventId: events[1].event_id });
  assert.ok(next.eventId);
  assert.notEqual(next.eventId, first.eventId);
});
