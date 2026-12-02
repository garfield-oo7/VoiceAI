/** Draw up to two measured lines, including unbroken words and captions without spaces. */
export function fitLines(ctx, text, width, count) {
  const chars = Array.from(text.trim().replace(/\s+/g, " "));
  const lines = [];
  let start = 0;
  while (start < chars.length && lines.length < count) {
    let end = start, space = start;
    while (end < chars.length && ctx.measureText(chars.slice(start, end + 1).join("")).width <= width) {
      if (chars[end] === " ") space = end;
      end++;
    }
    if (end < chars.length && lines.length + 1 === count) {
      while (end > start && ctx.measureText(chars.slice(start, end).join("").trimEnd() + "…").width > width) end--;
      lines.push(chars.slice(start, end).join("").trimEnd() + "…");
      break;
    }
    if (end < chars.length && space > start) end = space;
    end = Math.max(start + 1, end);
    lines.push(chars.slice(start, end).join("").trim());
    start = end;
    while (chars[start] === " ") start++;
  }
  return lines;
}

export function createVideoPip(read, changed) {
  const canvas = document.createElement("canvas");
  const probe = document.createElement("video");
  if (!canvas.captureStream || !(document.pictureInPictureEnabled && probe.requestPictureInPicture || probe.webkitSetPresentationMode)) return null;
  canvas.width = 480;
  canvas.height = 270;
  const ctx = canvas.getContext("2d");
  let player, observer, image, visual, flash, flashTimer;

  function draw() {
    if (!player) return;
    const { state, stateLabel, mic, source, snapshot } = read();
    if (snapshot?.image && image?.src !== snapshot.image) {
      image = new Image();
      image.onload = draw;
      image.src = snapshot.image;
    } else if (!snapshot?.image && snapshot?.kind !== "pending") image = null;
    if (snapshot !== visual) {
      visual = snapshot;
      clearTimeout(flashTimer);
      flash = ["sent", "screenshot"].includes(snapshot?.kind);
      // The one-shot ends a send flash even if no further captions arrive.
      if (flash) flashTimer = setTimeout(() => { flash = false; draw(); }, 450);
    }
    const colors = getComputedStyle(document.documentElement);
    const color = name => colors.getPropertyValue("--" + name).trim();
    const line = (text, x, y, width, size, fill, weight = 500) => {
      ctx.fillStyle = color(fill);
      ctx.font = weight + " " + size + "px system-ui";
      ctx.fillText(fitLines(ctx, text, width, 1)[0] || "", x, y);
    };
    ctx.fillStyle = color("bg");
    ctx.fillRect(0, 0, 480, 270);
    const orb = ctx.createRadialGradient(29, 29, 1, 32, 34, 15);
    orb.addColorStop(0, color(state === "muted" ? "muted" : "mint"));
    orb.addColorStop(1, color("green"));
    ctx.fillStyle = orb;
    ctx.beginPath();
    ctx.arc(32, 34, 15, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = color("ink");
    const bars = state === "speaking" || state === "hearing" ? [6, 14, 9] : [3, 5, 3];
    bars.forEach((height, i) => ctx.fillRect(26 + i * 5, 34 - height / 2, 2, height));
    line("Sidekick · " + stateLabel, 55, 42, 404, 26, "ink", 650);
    line(mic, 20, 76, 440, 19, "muted");
    const thumb = image?.complete && image.naturalWidth;
    const width = thumb ? 287 : 440;
    ctx.font = "600 21px system-ui";
    ctx.fillStyle = color("ink");
    fitLines(ctx, source, width, 2).forEach((text, i) => ctx.fillText(text, 20, 116 + 25 * i));
    if (thumb) {
      const scale = Math.min(132 / image.naturalWidth, 75 / image.naturalHeight);
      const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
      ctx.drawImage(image, 328 + (132 - w) / 2, 90 + (75 - h) / 2, w, h);
      ctx.strokeStyle = color(flash ? "mint" : "line");
      ctx.lineWidth = flash ? 5 : 1;
      ctx.strokeRect(328, 90, 132, 75);
    }
    line(thumb ? "Last sent" : snapshot?.kind === "pending" ? "Preparing snapshot…" : "No image sent",
      thumb ? 328 : 20, 180, thumb ? 132 : 420, 15, "muted", 600);
    const row = document.querySelector("#transcript > li:last-child");
    const caption = row?.querySelector("p")?.textContent.trim();
    if (caption) {
      line(row.querySelector(".speaker-label").textContent, 20, 201, 440, 16, "mint", 650);
      ctx.font = "500 22px system-ui";
      ctx.fillStyle = color("ink");
      fitLines(ctx, caption, 440, 2).forEach((text, i) => ctx.fillText(text, 20, 229 + 26 * i));
    }
  }
  function active() {
    return Boolean(player && (document.pictureInPictureElement === player || player.webkitPresentationMode === "picture-in-picture"));
  }
  function close() {
    if (!player) return;
    const old = player;
    player = null;
    observer.disconnect();
    clearTimeout(flashTimer);
    if (document.pictureInPictureElement === old) void document.exitPictureInPicture().catch(() => {});
    else if (old.webkitPresentationMode === "picture-in-picture") old.webkitSetPresentationMode("inline");
    old.srcObject?.getTracks().forEach(track => track.stop());
    old.srcObject = null;
    old.remove();
    image = visual = null;
    flash = false;
    changed();
  }
  function prepare() {
    if (player) return;
    const video = document.createElement("video");
    video.muted = video.playsInline = true;
    video.className = "floating-status-video";
    video.setAttribute("aria-hidden", "true");
    video.addEventListener("pause", () => { if (video === player && active()) void video.play().catch(() => {}); });
    function dismissed() {
      if (player !== video) return;
      close();
      // Share screen needs a playing replacement before the next user gesture.
      try { prepare(); } catch (error) { console.warn("Could not prepare floating status.", error); }
    }
    video.addEventListener("leavepictureinpicture", dismissed);
    video.addEventListener("webkitpresentationmodechanged", () => {
      if (player === video && !active()) dismissed();
      else changed();
    });
    video.addEventListener("enterpictureinpicture", changed);
    player = video;
    observer = new MutationObserver(draw);
    observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    observer.observe(document.querySelector("#transcript"), { subtree: true, childList: true, characterData: true });
    document.body.append(video);
    try { video.srcObject = canvas.captureStream(10); } catch (error) { close(); throw error; }
    draw();
    void video.play().catch(() => {});
    // The first paint can precede the capture track's first frame in Safari.
    requestAnimationFrame(() => { if (video === player) draw(); });
  }
  async function open() {
    prepare();
    const video = player;
    if (video.readyState < 1) await video.play();
    if (player !== video || active()) return;
    if (document.pictureInPictureEnabled && video.requestPictureInPicture) await video.requestPictureInPicture();
    else video.webkitSetPresentationMode("picture-in-picture");
    if (video !== player && document.pictureInPictureElement === video) await document.exitPictureInPicture();
  }
  return { prepare, open, close, draw, active, get ready() { return player?.readyState >= 2; } };
}
