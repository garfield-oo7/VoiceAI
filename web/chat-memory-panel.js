import { activeConversation, chatMemory, earlierMemoryTurns, includeEarlierChats, sessions } from "./store.js";
import { setSidebar } from "./ui.js";

export function setupMemoryPanel() {
  document.querySelector("#sign-out").insertAdjacentHTML("beforebegin",
    `<button class="sign-out" id="open-chat-memory" type="button" aria-haspopup="dialog">Manage memory</button>`);
  document.body.insertAdjacentHTML("beforeend", `<dialog class="forget-device chat-memory" id="chat-memory" aria-labelledby="chat-memory-title">
    <div class="memory-header">
      <h2 id="chat-memory-title">Memory across chats</h2>
      <form method="dialog"><button class="icon" aria-label="Close memory">×</button></form>
    </div>
    <label><input type="checkbox" id="chat-memory-enabled"> Remember across chats on this device</label>
    <p>Sidekick uses saved facts and earlier messages when you start another chat. Turning memory off pauses saving and recall.</p>
    <button id="include-earlier-chats" type="button" hidden>Include chats from before memory was available</button>
    <ul aria-label="Remembered facts"></ul>
    <p role="status"></p>
    <form id="exclude-memory-chat">
      <label>Exclude a source chat <select required aria-label="Source chat"></select></label>
      <button>Exclude</button>
    </form>
    <p>Editing or forgetting a fact excludes all chat excerpts up to that moment, including repeated mentions. Other saved facts stay available. You can still read your transcripts in History.</p>
    <button id="clear-chat-memory" type="button">Forget everything</button>
  </dialog>`);
  const open = document.querySelector("#open-chat-memory");
  const panel = document.querySelector("#chat-memory");
  const list = panel.querySelector("ul");
  const toggle = panel.querySelector("input[type=checkbox]");
  const include = panel.querySelector("#include-earlier-chats");
  const status = panel.querySelector("[role=status]");
  const exclude = panel.querySelector("#exclude-memory-chat");
  const sourceChat = exclude.querySelector("select");
  exclude.addEventListener("submit", event => {
    event.preventDefault();
    if (sourceChat.value && confirm("Exclude this chat and its saved facts from memory? Its transcript will stay in History.")) {
      void change("exclude", sourceChat.value);
    }
  });
  open.addEventListener("click", () => {
    render();
    panel.showModal();
  });
  async function change(action, id, value) {
    try {
      await chatMemory.change(action, id, value);
      render();
    } catch {
      status.textContent = "Your browser could not save this change. Try again.";
    }
  }
  toggle.addEventListener("change", () => void change("toggle", null, toggle.checked));
  include.addEventListener("click", () => {
    includeEarlierChats();
    render();
  });
  panel.querySelector("#clear-chat-memory").addEventListener("click", () => {
    if (confirm("Forget every saved fact and exclude all earlier chat excerpts? Your transcripts will stay in History.")) void change("clear");
  });

  function render() {
    toggle.checked = chatMemory.enabled;
    include.hidden = !earlierMemoryTurns().length;
    const chats = chatMemory.sourceChats();
    exclude.hidden = !chats.length;
    sourceChat.replaceChildren(new Option("Choose a chat", ""), ...chats.map(chat =>
      new Option(chat.title || new Date(chat.startedAt).toLocaleDateString(), chat.id)));
    const facts = chatMemory.facts();
    status.textContent = facts.length ? "" : "No saved facts yet.";
    list.replaceChildren(...facts.map(fact => {
      const row = document.createElement("li");
      const form = document.createElement("form");
      const input = document.createElement("input");
      input.setAttribute("aria-label", "Remembered fact");
      input.required = true;
      input.maxLength = 160;
      input.value = fact.text;
      const save = document.createElement("button");
      save.textContent = "Save edit";
      form.addEventListener("submit", event => {
        event.preventDefault();
        if (input.value.trim() && input.value.trim() !== fact.text) void change("edit", fact.id, input.value);
      });
      const forget = document.createElement("button");
      forget.type = "button";
      forget.textContent = "Forget";
      forget.addEventListener("click", () => void change("forget", fact.id));
      const source = document.createElement("a");
      source.href = fact.chatId === activeConversation?.id ? "#chat" : "#chat/" + encodeURIComponent(fact.chatId);
      const chat = sessions.find(session => session.id === fact.chatId);
      source.textContent = (chat?.title || "Source chat") + " · " + new Date(fact.at).toLocaleDateString();
      source.addEventListener("click", () => { panel.close(); setSidebar(false); });
      form.append(input, save, forget);
      row.append(form, source);
      return row;
    }));
  }
  // Keep a draft edit intact when another chat finishes extracting an unrelated fact.
  return () => { if (panel.open && document.activeElement?.tagName !== "INPUT") render(); };
}
