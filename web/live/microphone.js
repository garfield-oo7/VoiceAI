// The status and outgoing audio use the same gate, including while a replacement peer connects.
export function micStatus(call) {
  const { mic } = call;
  if (mic.switching) return "switching";
  if (mic.userMuted) return "muted";
  const track = call.micStream?.getAudioTracks()[0];
  if (call.link !== "live" || call.handoffMuted || mic.echoGuard || track?.readyState !== "live" || track.muted) return "paused";
  if (mic.ptt && !mic.held) return "hold-to-talk";
  return call.live?.hearing || (call.heard && !call.heard.stopped) ? "hearing" : "open";
}

export function applyMic(call) {
  const state = micStatus(call);
  for (const track of call.micStream?.getAudioTracks() ?? []) track.enabled = state === "open" || state === "hearing";
}
