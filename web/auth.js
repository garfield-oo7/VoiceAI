// Who this device is signed in as, and the sign-in gate. Pages call gate() (the main page) or requireSignIn() (Create
// and the book viewer) before anything that reaches the server.
const ME = new URL("api/auth/me", import.meta.url);
const OWNER = new URL("api/auth/owner", import.meta.url);
const HOME = new URL("./", import.meta.url);

/** "owner", or null when this device is not signed in. A host with no sign-in (the Site build) answers 404: "open". */
async function whoAmI() {
  const response = await fetch(ME, { cache: "no-store" });
  if (response.status === 404) return "open";
  if (!response.ok) throw new Error(`Sign-in check returned ${response.status}`);
  return (await response.json()).kind ?? null;
}

/** A same-origin path to return to after signing in, from ?next=, or null. */
function nextPath() {
  const next = new URLSearchParams(location.search).get("next");
  if (!next?.startsWith("/") || next.startsWith("//")) return null;
  const url = new URL(next, location.origin);
  return url.origin === location.origin ? url.pathname + url.search + url.hash : null;
}

/** Show the sign-in screen until the owner signs in; resolves once the page may boot. */
export async function gate() {
  const shell = document.querySelector(".shell");
  const screen = document.querySelector("#gate");
  if (await whoAmI().catch(() => null)) {
    shell.hidden = false;
    return;
  }
  const form = document.querySelector("#gate-owner");
  const passcode = document.querySelector("#gate-passcode");
  const error = document.querySelector("#gate-error");
  const submit = form.querySelector("button");
  screen.hidden = false;
  passcode.focus();
  await new Promise((resolve) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      submit.disabled = true;
      error.textContent = "";
      try {
        const response = await fetch(OWNER, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ passcode: passcode.value }),
        });
        const body = await response.json().catch(() => ({}));
        if (response.ok) return resolve();
        error.textContent = body.error || "Couldn't sign in. Try again.";
      } catch {
        error.textContent = "Can't reach Sidekick. Check your internet connection, then try again.";
      }
      submit.disabled = false;
      passcode.select();
    });
  });
  passcode.value = "";
  const next = nextPath();
  if (next) return new Promise(() => location.replace(next));
  screen.hidden = true;
  shell.hidden = false;
}

/** For pages other than the main one: send a device that is not signed in to the sign-in screen, then back here. */
export async function requireSignIn() {
  if (await whoAmI().catch(() => null)) return;
  const here = location.pathname + location.search + location.hash;
  location.replace(`${HOME.pathname}?next=${encodeURIComponent(here)}`);
  await new Promise(() => {});
}
