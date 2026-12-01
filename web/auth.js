// Who this device is signed in as, the sign-in gate, and the one fetch every server call goes through. Pages call
// gate() (the main page) or requireSignIn() (Create and the book viewer) before anything that reaches the server.
//
// The owner signs in with the passcode (an HttpOnly cookie). A guest pastes their own OpenAI key: it stays in this
// page's memory, never in storage a browser could restore, and goes in X-OpenAI-Key only on the routes that spend it.
// The guest's cookie names a session the server wipes once the tab leaves; a page loaded while it is still alive asks
// for the key again.
//
// On the ChatGPT Site, a visitor signs in with ChatGPT instead: the Site's /api/auth/me gives the sign-in and sign-out
// links and the controls it leaves out, or says Sidekick is closed.
const ME = new URL("api/auth/me", import.meta.url);
const OWNER = new URL("api/auth/owner", import.meta.url);
const GUEST = new URL("api/auth/guest", import.meta.url);
const HEARTBEAT = new URL("api/auth/heartbeat", import.meta.url);
const LEAVE = new URL("api/auth/leave", import.meta.url);
const SIGN_OUT = new URL("api/auth/signout", import.meta.url);
const HOME = new URL("./", import.meta.url);
/** Where tabs kept the key before it moved to memory; removed on load from any tab that still has it. */
const OLD_KEY_STORE = "sidekick.guestKey";
const HEARTBEAT_MS = 15_000;
/** The routes that spend the caller's OpenAI key: the only ones a guest's key is sent to. */
const SPENDS = /^\/(session|api\/chat|api\/lookup|api\/books\/[^/]+\/(look|make)|api\/create\/(story|script))$/;
const MESSAGES = {
  session_gone: "Your guest session ended, and what it made was deleted. Sign in again to start a new one.",
  key_rejected: "OpenAI didn't accept your key. Sign in again with a working key.",
  signed_out: "You've been signed out. Sign in again to carry on.",
  key_needed: "Your guest session is still open. Enter your OpenAI key to carry on.",
  signin_required: "Sign in with ChatGPT to carry on.",
};

/** "owner", "guest", "visitor" (signed in with ChatGPT on the Site), "open" (a host with no sign-in), or null. */
export let signedInAs = null;
/** The rest of /api/auth/me's answer: on the Site, { signIn } or { signOut, hide: [names] }, or { closed: notice }. */
export let access = {};
let memoryKey = "";
let reopening = null;
try {
  sessionStorage.removeItem(OLD_KEY_STORE);
} catch {}

const readKey = () => memoryKey;

function keepKey(key) {
  memoryKey = key;
}

/**
 * "owner", "guest", "visitor", or null when this device is not signed in. Any answer that is not this server's JSON
 * means there is no sign-in here: "open".
 */
async function whoAmI() {
  const response = await fetch(ME, { cache: "no-store" });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== "object" || !("kind" in body)) return "open";
  access = body;
  return ["owner", "guest", "visitor"].includes(body.kind) ? body.kind : null;
}

function ownerSessionEnded() {
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel("sidekick.owner-session");
  channel.postMessage("ended");
  channel.close();
}

/** Start (or, after a wipe, start again) a guest session on `key`. Resolves the server's error, or null. */
async function openGuest(key) {
  const response = await fetch(GUEST, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (response.ok) {
    ownerSessionEnded();
    return null;
  }
  const body = await response.json().catch(() => ({}));
  return { code: body.code, error: body.error || "Couldn't start a guest session. Try again." };
}

/** A same-origin path to return to after signing in, from ?next=, or null. */
function nextPath() {
  const next = new URLSearchParams(location.search).get("next");
  if (!next?.startsWith("/") || next.startsWith("//")) return null;
  const url = new URL(next, location.origin);
  return url.origin === location.origin ? url.pathname + url.search + url.hash : null;
}

/** Back to the sign-in screen, saying why, and then back here. */
function toGate(code) {
  if (code === "key_rejected") keepKey("");
  const here = location.pathname + location.search + location.hash;
  const query = new URLSearchParams({ signin: code });
  if (here !== HOME.pathname) query.set("next", here);
  location.replace(`${HOME.pathname}?${query}`);
}

/** Keeps a guest session alive while a page of it is open. */
function startHeartbeat() {
  if (signedInAs !== "guest") return;
  setInterval(() => void api(HEARTBEAT, { method: "POST" }).catch(() => {}), HEARTBEAT_MS);
}

/**
 * fetch for this site's server. A guest's key goes along on the routes that spend it. A guest whose session was wiped
 * (a long sleep, a server restart) gets a new one from the key this page holds and the request is sent once more;
 * any other 401 goes back to the sign-in screen.
 */
export async function api(input, init = {}) {
  const url = new URL(input, location.href);
  if (url.origin !== location.origin || signedInAs === "open") return fetch(input, init);
  const send = () => {
    const headers = new Headers(init.headers);
    const key = readKey();
    if (signedInAs === "guest" && key && SPENDS.test(url.pathname)) headers.set("X-OpenAI-Key", key);
    return fetch(input, { ...init, headers });
  };
  let response = await send();
  if (response.status !== 401) return response;
  let { code } = await response.clone().json().catch(() => ({}));
  if (code === "session_gone" && signedInAs === "guest" && readKey()) {
    reopening ??= openGuest(readKey()).finally(() => { reopening = null; });
    const failed = await reopening;
    if (!failed) {
      response = await send();
      if (response.status !== 401) return response;
      ({ code } = await response.clone().json().catch(() => ({})));
    } else if (failed.code === "key_rejected") {
      code = "key_rejected";
    }
  }
  if (MESSAGES[code]) toGate(code);
  return response;
}

/** The page is going away (closed, reloaded, or off to another page): a guest's session is wiped unless it is back soon. */
export function leaving() {
  if (signedInAs === "guest") navigator.sendBeacon(LEAVE);
}

/** Sign this device out; a guest's session and everything it made are deleted now. */
export async function signOut() {
  try { sessionStorage.clear(); } catch {}
  // Signing out of ChatGPT is a top-level navigation to the Site's own route.
  if (access.signOut) return location.assign(access.signOut);
  await fetch(SIGN_OUT, { method: "POST" }).catch(() => {});
  if (signedInAs === "owner") ownerSessionEnded();
  keepKey("");
  location.replace(HOME.pathname);
}

/**
 * Show the sign-in screen until the owner or a guest signs in; resolves once the page may boot. A guest session that
 * is still open but whose key this page does not hold (a reload) asks for the key; the server carries the session on
 * when it is the same key.
 */
export async function gate() {
  const shell = document.querySelector(".shell");
  const screen = document.querySelector("#gate");
  let reason = new URLSearchParams(location.search).get("signin");
  signedInAs = await whoAmI().catch(() => null);
  if (signedInAs === "guest" && !readKey()) {
    signedInAs = null;
    reason ??= "key_needed";
  }
  if (signedInAs && !access.closed) {
    startHeartbeat();
    shell.hidden = false;
    return signedInAs;
  }
  const error = document.querySelector("#gate-error");
  error.textContent = MESSAGES[reason] ?? "";
  screen.hidden = false;
  // The Site: a closed notice, or the Sign in with ChatGPT link, in place of the passcode and key forms.
  if (access.closed || access.signIn) {
    for (const form of screen.querySelectorAll("form")) form.hidden = true;
    if (access.closed) {
      error.textContent = "";
      document.querySelector("#gate-closed").textContent = access.closed;
      document.querySelector("#gate-closed").hidden = false;
    } else {
      const chatgpt = document.querySelector("#gate-chatgpt");
      chatgpt.querySelector("a").href = access.signIn;
      chatgpt.hidden = false;
    }
    return new Promise(() => {});
  }
  document.querySelector(reason === "key_needed" ? "#gate-key" : "#gate-passcode").focus();
  signedInAs = await new Promise((resolve) => {
    signInForm(document.querySelector("#gate-owner"), async () => {
      const response = await fetch(OWNER, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: document.querySelector("#gate-passcode").value }),
      });
      if (response.ok) {
        access = await response.json();
        return resolve("owner");
      }
      return (await response.json().catch(() => ({}))).error || "Couldn't sign in. Try again.";
    });
    signInForm(document.querySelector("#gate-guest"), async () => {
      if (!isSecureContext) return "Open Sidekick over https to use your own key.";
      const key = document.querySelector("#gate-key").value.trim();
      const failed = await openGuest(key);
      if (failed) return failed.error;
      keepKey(key);
      resolve("guest");
    });
  });
  document.querySelector("#gate-passcode").value = "";
  document.querySelector("#gate-key").value = "";
  const next = nextPath();
  if (next) return new Promise(() => location.replace(next));
  if (location.search.includes("signin=")) history.replaceState(history.state, "", location.pathname + location.hash);
  startHeartbeat();
  screen.hidden = true;
  shell.hidden = false;
  return signedInAs;
}

/** Wire one sign-in form: `submit()` resolves an error message to show, or nothing once signed in. */
function signInForm(form, submit) {
  const error = document.querySelector("#gate-error");
  const button = form.querySelector("button");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    button.disabled = true;
    error.textContent = "";
    try {
      const message = await submit();
      if (!message) return;
      error.textContent = message;
    } catch {
      error.textContent = "Can't reach Sidekick. Check your internet connection, then try again.";
    }
    button.disabled = false;
    form.querySelector("input").select();
  });
}

/**
 * For pages other than the main one: send a device that is not signed in to the sign-in screen, then back here. With
 * `needsKey` (Create spends the key), a guest is asked for their key on this page, since the key never leaves a page.
 */
export async function requireSignIn({ needsKey = false } = {}) {
  signedInAs = await whoAmI().catch(() => null);
  if (signedInAs === "guest" && needsKey && !readKey()) signedInAs = await askForKey();
  if (signedInAs) {
    startHeartbeat();
    addEventListener("pagehide", leaving);
    return signedInAs;
  }
  const here = location.pathname + location.search + location.hash;
  location.replace(`${HOME.pathname}?next=${encodeURIComponent(here)}`);
  await new Promise(() => {});
}

/**
 * A guest on a page that spends their key, which this page does not hold yet: a key form over the page until the
 * server accepts the key (and carries the session on when it is the same key). Resolves "guest".
 */
function askForKey() {
  const screen = document.createElement("main");
  screen.className = "gate";
  screen.innerHTML = `
    <div class="gate-card">
      <p class="gate-error" role="alert"></p>
      <form>
        <label for="key-again">Enter your OpenAI key to carry on</label>
        <input id="key-again" type="password" autocomplete="off" spellcheck="false" placeholder="sk-…" required>
        <button type="submit">Continue</button>
        <p class="gate-note">Your key stays in this page. Sidekick asks for it again on each page that uses it.</p>
      </form>
    </div>`;
  const hidden = [...document.body.children].filter((child) => !child.hidden);
  for (const child of hidden) child.hidden = true;
  document.body.prepend(screen);
  const form = screen.querySelector("form");
  const error = screen.querySelector(".gate-error");
  const button = form.querySelector("button");
  form.querySelector("input").focus();
  return new Promise((resolve) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      button.disabled = true;
      error.textContent = "";
      const key = form.querySelector("input").value.trim();
      const failed = await openGuest(key).catch(() => ({ error: "Can't reach Sidekick. Check your internet connection, then try again." }));
      button.disabled = false;
      if (failed) {
        error.textContent = failed.error;
        return;
      }
      keepKey(key);
      screen.remove();
      for (const child of hidden) child.hidden = false;
      resolve("guest");
    });
  });
}
