export const API = {
  chat: "api/chat",
  books: "api/books",
  interview: "api/chat/interview",
  lookup: "api/lookup",
  session: "session",
  sessionConfig: "session/config",
  heartbeat: "session/heartbeat",
  observeCall: "session/observe",
  endCall: "session/end",
  weather: "weather",
  frame: "frame.jpg",
  frameStatus: "frame/status",
  calls: "https://api.openai.com/v1/realtime/calls",
  channel: "oai-events",
};
export const CHAT_TURNS = 20;
export const JPEG_PREFIX = "data:image/jpeg;base64,";
export const LIBRARY_JPEG_LENGTH = JPEG_PREFIX.length + Math.floor(1_000_000 / 3) * 4;
export const BRAND = document.title.split(" · ")[0];
export const demo = new URLSearchParams(location.search).get("demo") === "1";

export function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}
