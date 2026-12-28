const API_URL = "/api/chat";

const STORAGE_KEY = "orbit-chat-history-v1";

const modeNames = {
  general: "General",
  coding: "Coding",
  "ftc-java": "FTC Java",
  cad: "3D CAD"
};

const welcomeView = document.getElementById("welcomeView");
const messagesView = document.getElementById("messages");
const messageInput = document.getElementById("messageInput");
const modelSelect = document.getElementById("modelSelect");
const sendButton = document.getElementById("sendButton");
const recentList = document.getElementById("recentList");
const sidebar = document.getElementById("sidebar");

let chats = loadChats();
let currentChatId = null;

function loadChats() {
  try {
    const saved = JSON.parse(
      localStorage.getItem(STORAGE_KEY) || "[]"
    );

    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function saveChats() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(chats));
  } catch {
    showToast("Could not save chat history.");
  }
}

function showToast(message) {
  const toast = document.getElementById("toast");

  toast.textContent = message;
  toast.classList.add("visible");

  setTimeout(() => {
    toast.classList.remove("visible");
  }, 3000);
}

function activeChat() {
  return chats.find(chat => chat.id === currentChatId);
}

function startNewChat() {
  if (sendButton.disabled) return;

  currentChatId = null;

  messagesView.replaceChildren();
  welcomeView.hidden = false;

  renderRecents();

  messageInput.focus();
  sidebar.classList.remove("open");
}

function renderRecents() {
  recentList.replaceChildren();

  chats.slice(0, 12).forEach(chat => {
    const button = document.createElement("button");

    button.className = "recent-item";
    button.textContent = chat.title || "New conversation";

    if (chat.id === currentChatId) {
      button.classList.add("selected");
    }

    button.addEventListener("click", () => {
      openChat(chat.id);
    });

    recentList.append(button);
  });
}

function addMessage(role, text, mode) {
  const row = document.createElement("article");
  row.className = `message ${role}`;

  if (role === "assistant") {
    const avatar = document.createElement("span");
    avatar.className = "assistant-avatar";
    avatar.textContent = "✦";
    row.append(avatar);
  }

  const content = document.createElement("div");

  if (role === "assistant") {
    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = modeNames[mode] || "General";
    content.append(meta);
  }

  const bubble = document.createElement("div");
  bubble.className = "message-bubble";

  const cadCode =
    role === "assistant" && mode === "cad"
      ? text.match(/```(?:openscad|scad)\s*([\s\S]*?)```/i)?.[1]?.trim()
      : null;

  if (cadCode) {
    const heading = document.createElement("strong");
    heading.textContent = "Your CAD model";

    const preview = document.createElement("pre");
    preview.className = "cad-code";
    preview.textContent = cadCode;

    const download = document.createElement("button");
    download.className = "cad-download";
    download.textContent = "Download .scad";

    download.addEventListener("click", () => {
      const blob = new Blob([cadCode], {
        type: "application/x-openscad"
      });

      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");

      link.href = url;
      link.download = "model.scad";
      link.click();

      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    bubble.append(heading, preview, download);
  } else {
    bubble.textContent = text;
  }

  content.append(bubble);
  row.append(content);
  messagesView.append(row);

  row.scrollIntoView({
    behavior: "smooth",
    block: "nearest"
  });
}

function openChat(id) {
  if (sendButton.disabled) return;

  const chat = chats.find(item => item.id === id);

  if (!chat) return;

  currentChatId = chat.id;
  modelSelect.value = chat.model || "general";

  messagesView.replaceChildren();
  welcomeView.hidden = true;

  chat.messages.forEach(message => {
    addMessage(message.role, message.text, chat.model);
  });

  renderRecents();
  sidebar.classList.remove("open");
}

async function requestReply(chat) {
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, 50000);

  try {
    const response = await fetch(API_URL, {
      method: "POST",

      headers: {
        "Content-Type": "application/json"
      },

      body: JSON.stringify({
        model: chat.model,

        messages: chat.messages.slice(-20).map(message => ({
          role: message.role,
          content: message.text
        }))
      }),

      signal: controller.signal
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(
        data.error || "AI backend request failed."
      );
    }

    if (typeof data.reply !== "string" || !data.reply.trim()) {
      throw new Error("The AI returned no response.");
    }

    return data.reply;

  } finally {
    clearTimeout(timeout);
  }
}

async function sendMessage(text = messageInput.value) {
  const cleanText = String(text).trim();

  if (!cleanText || sendButton.disabled) return;

  if (!currentChatId) {
    currentChatId = crypto.randomUUID();

    chats.unshift({
      id: currentChatId,
      title: cleanText.slice(0, 42),
      model: modelSelect.value,
      messages: []
    });
  }

  const chat = activeChat();

  chat.model = modelSelect.value;

  chat.messages.push({
    role: "user",
    text: cleanText
  });

  welcomeView.hidden = true;

  addMessage("user", cleanText, chat.model);

  messageInput.value = "";
  sendButton.disabled = true;
  modelSelect.disabled = true;

  renderRecents();

  try {
    const reply = await requestReply(chat);

    chat.messages.push({
      role: "assistant",
      text: reply
    });

    addMessage("assistant", reply, chat.model);

  } catch (error) {
    const message = `Chat backend error: ${error.message}`;

    addMessage("assistant", message, chat.model);
    showToast(message);

    console.error(error);

  } finally {
    sendButton.disabled = false;
    modelSelect.disabled = false;

    saveChats();
    renderRecents();

    messageInput.focus();
  }
}

document.getElementById("newChatButton")
  .addEventListener("click", startNewChat);

sendButton.addEventListener("click", () => {
  sendMessage();
});

messageInput.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});

document.querySelectorAll(".suggestion-card")
  .forEach(button => {
    button.addEventListener("click", () => {
      sendMessage(button.dataset.prompt);
    });
  });

document.getElementById("clearHistoryButton")
  .addEventListener("click", () => {
    if (sendButton.disabled) return;

    chats = [];
    saveChats();
    startNewChat();
    showToast("Recent chats cleared.");
  });

document.getElementById("mobileMenu")
  .addEventListener("click", () => {
    sidebar.classList.toggle("open");
  });

document.getElementById("themeButton")
  .addEventListener("click", () => {
    document.body.classList.toggle("light-theme");
  });

document.getElementById("exploreButton")
  .addEventListener("click", () => {
    showToast("Choose General, Coding, FTC Java, or CAD mode.");
  });

document.addEventListener("keydown", event => {
  if (
    (event.ctrlKey || event.metaKey) &&
    event.key.toLowerCase() === "k"
  ) {
    event.preventDefault();
    startNewChat();
  }

  if (event.key === "Escape") {
    sidebar.classList.remove("open");
  }
});

renderRecents();

if (chats.length) {
  openChat(chats[0].id);
}
