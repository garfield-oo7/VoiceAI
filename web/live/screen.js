// Reserve room for the Realtime event around the ASCII image data URL.
export function imageBudget(maxMessageSize) {
  return Math.min(maxMessageSize || 65_536, 131_072) - 512;
}

// Keep text at its native size where possible. Re-encode from the original pixels at each size.
export function fitScreenJpeg(width, height, budget, encode) {
  if (!(width > 0 && height > 0 && budget > 0)) return null;
  const longest = Math.max(width, height);
  let edge = Math.min(longest, 1920);
  while (edge >= 1) {
    const w = Math.max(1, Math.round(width * edge / longest));
    const h = Math.max(1, Math.round(height * edge / longest));
    const jpeg = encode(w, h);
    if (!jpeg.startsWith("data:image/jpeg;base64,")) return null;
    if (jpeg.length <= budget) return jpeg;
    edge = Math.floor(edge * Math.min(0.85, Math.sqrt(budget / jpeg.length)));
  }
  return null;
}

/** One screen image in one Realtime connection. An identical JPEG can reuse its conversation item. */
export class ScreenItem {
  constructor(send) {
    this.send = send;
    this.current = null;
    this.stop = () => this.clear();
  }

  show(image, signal) {
    if (signal?.aborted) return false;
    const id = "screen_" + crypto.randomUUID().replaceAll("-", "").slice(0, 24);
    if (this.current?.image === image && this.current.signal === signal) {
      const sent = this.send({
        event_id: id,
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{
          type: "input_text",
          text: "For this user turn, the screen is unchanged. Use the most recent screen image as the current view for this turn.",
        }] },
      });
      return sent ? { kind: "reused", itemId: this.current.id, eventId: id } : false;
    }
    const sent = this.send({
      type: "conversation.item.create",
      event_id: id,
      item: { id, type: "message", role: "user", content: [{ type: "input_image", image_url: image, detail: "high" }] },
    });
    if (!sent) return false;
    this.clear();
    this.current = { id, image, signal };
    signal?.addEventListener("abort", this.stop, { once: true });
    return { kind: "sent", itemId: id, eventId: id };
  }

  clear() {
    if (this.current) this.send({ type: "conversation.item.delete", item_id: this.current.id });
    this.forget(this.current?.id);
  }

  forget(id) {
    if (!this.current || this.current.id !== id) return;
    this.current.signal?.removeEventListener("abort", this.stop);
    this.current = null;
  }
}
