// The Node backend handles Kilo inference server-side.
const API_URL = "/api/chat";
const STORAGE_KEY = "orbit-chat-history-v1";
const DEFAULT_KILO_MODEL = "kilo-auto/free";
const MAX_CONTEXT_MESSAGES = 19;
const modeNames = { general: "General · text", coding: "Coding · any language", "ftc-java": "FTC Java", cad: "3D CAD" };
const welcomeView = document.getElementById("welcomeView");
const messagesView = document.getElementById("messages");
const messageInput = document.getElementById("messageInput");
const modeSelect = document.getElementById("modelSelect");
const aiModelSelect = document.getElementById("aiModelSelect");
const sendButton = document.getElementById("sendButton");
const recentList = document.getElementById("recentList");
const sidebar = document.getElementById("sidebar");
const photoInput = document.getElementById("photoInput");
const photoButton = document.getElementById("photoButton");
const imageAttachment = document.getElementById("imageAttachment");
const imagePreview = document.getElementById("imagePreview");
const imageName = document.getElementById("imageName");
let selectedImage = null;
let chats = loadChats();
let currentChatId = null;
let toastTimer;

function loadChats() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(saved)) return [];
    const legacyFallback = /(?:The )?Supabase chat backend is unavailable|Choose Coding, FTC Java, or 3D CAD for the available local templates/i;
    return saved
      .filter(chat => chat && Array.isArray(chat.messages))
      .map(chat => ({
        ...chat,
        mode: chat.mode || chat.model || "general",
        aiModel: chat.aiModel || DEFAULT_KILO_MODEL,
        messages: chat.messages.filter(message =>
          !(message?.role === "assistant" && typeof message.text === "string" && legacyFallback.test(message.text))
        )
      }))
      .filter(chat => chat.messages.length > 0);
  } catch {
    return [];
  }
}

function saveChats() {
  try {
    const savedChats = chats.map(chat => ({
      ...chat,
      messages: chat.messages.map(({ role, text }) => ({ role, text }))
    }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(savedChats));
  } catch { showToast("Could not save chats in this browser."); }
}

function clearSelectedImage() {
  selectedImage = null;
  photoInput.value = "";
  imagePreview.removeAttribute("src");
  imageName.textContent = "";
  imageAttachment.hidden = true;
}

function resizePhoto(file) {
  return createImageBitmap(file).then(bitmap => {
    const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas.toDataURL("image/jpeg", 0.82);
  });
}

function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 2800);
}

function activeChat() { return chats.find(chat => chat.id === currentChatId); }

function addModelOption(id, name, disabled = false) {
  const existing = Array.from(aiModelSelect.options).find(option => option.value === id);
  if (existing) {
    existing.textContent = name;
    existing.disabled = disabled;
    return;
  }
  const option = new Option(name, id);
  option.disabled = disabled;
  aiModelSelect.add(option);
}

async function loadKiloModels() {
  const chat = activeChat();
  const selectedModel = chat?.aiModel || aiModelSelect.value || DEFAULT_KILO_MODEL;
  try {
    const response = await fetch("/api/models", { cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Model list returned HTTP ${response.status}.`);
    if (!Array.isArray(data.models)) throw new Error("Kilo returned an invalid model list.");
    data.models.forEach(model => {
      if (typeof model?.id === "string" && typeof model.name === "string") {
        addModelOption(model.id, model.name);
      }
    });
    const defaultModel = typeof data.defaultModel === "string"
      ? data.defaultModel
      : DEFAULT_KILO_MODEL;
    if (!Array.from(aiModelSelect.options).some(option => option.value === defaultModel)) {
      addModelOption(defaultModel, `${defaultModel} (server default)`);
    }
    const nextSelection = !chat && selectedModel === DEFAULT_KILO_MODEL
      ? defaultModel
      : selectedModel;
    if (!Array.from(aiModelSelect.options).some(option => option.value === nextSelection)) {
      addModelOption(nextSelection, `${nextSelection} (not currently available)`, true);
    }
    aiModelSelect.value = nextSelection;
  } catch (error) {
    console.error("Could not load Kilo's free model list:", error);
    showToast("Could not load Kilo's free model list. Kilo Auto Free remains available.");
  }
}

function startNewChat() {
  currentChatId = null;
  messagesView.replaceChildren();
  welcomeView.hidden = false;
  modeSelect.disabled = false;
  renderRecents();
  messageInput.focus();
  sidebar.classList.remove("open");
}

function renderRecents() {
  recentList.replaceChildren();
  chats.slice(0, 12).forEach(chat => {
    const button = document.createElement("button");
    button.className = `recent-item${chat.id === currentChatId ? " selected" : ""}`;
    button.type = "button";
    button.textContent = chat.title || "New conversation";
    button.title = button.textContent;
    button.addEventListener("click", () => openChat(chat.id));
    recentList.append(button);
  });
}

function appendInlineMarkdown(parent, text) {
  const tokenPattern = /(`[^`\n]+`|\[([^\]]+)\]\(([^)\s]+)\)|https?:\/\/[^\s<]+|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|(?<!\*)\*([^*\n]+)\*(?!\*)|(?<!_)_([^_\n]+)_(?!_))/g;
  let cursor = 0;
  for (const match of text.matchAll(tokenPattern)) {
    if (match.index > cursor) {
      parent.append(document.createTextNode(text.slice(cursor, match.index)));
    }

    const token = match[0];
    let node;
    if (token.startsWith("`")) {
      node = document.createElement("code");
      node.textContent = token.slice(1, -1);
    } else if (token.startsWith("[") || /^https?:\/\//i.test(token)) {
      let url;
      try {
        url = new URL(match[3] || token, window.location.origin);
      } catch {
        parent.append(document.createTextNode(token));
        cursor = match.index + token.length;
        continue;
      }
      if (!["http:", "https:"].includes(url.protocol)) {
        parent.append(document.createTextNode(token));
        cursor = match.index + token.length;
        continue;
      }
      node = document.createElement("a");
      node.href = url.href;
      node.textContent = match[2] || token;
      node.target = "_blank";
      node.rel = "noopener noreferrer";
    } else if (token.startsWith("**") || token.startsWith("__")) {
      node = document.createElement("strong");
      node.textContent = token.slice(2, -2);
    } else if (token.startsWith("~~")) {
      node = document.createElement("del");
      node.textContent = token.slice(2, -2);
    } else {
      node = document.createElement("em");
      node.textContent = token.slice(1, -1);
    }
    parent.append(node);
    cursor = match.index + token.length;
  }
  if (cursor < text.length) {
    parent.append(document.createTextNode(text.slice(cursor)));
  }
}

function renderMarkdown(target, markdown) {
  target.replaceChildren();
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index++;
      continue;
    }

    const fence = line.match(/^\s*```([\w+-]*)\s*$/);
    if (fence) {
      const codeLines = [];
      index++;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        codeLines.push(lines[index++]);
      }
      if (index < lines.length) index++;
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      if (/^[\w+-]+$/.test(fence[1])) code.className = `language-${fence[1]}`;
      code.textContent = codeLines.join("\n");
      pre.append(code);
      target.append(pre);
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const element = document.createElement(`h${heading[1].length}`);
      appendInlineMarkdown(element, heading[2]);
      target.append(element);
      index++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quote = document.createElement("blockquote");
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        const paragraph = document.createElement("p");
        appendInlineMarkdown(paragraph, lines[index++].replace(/^\s*>\s?/, ""));
        quote.append(paragraph);
      }
      target.append(quote);
      continue;
    }

    const listMatch = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (listMatch) {
      const ordered = /^\s*\d/.test(line);
      const list = document.createElement(ordered ? "ol" : "ul");
      const itemPattern = ordered ? /^\s*\d+[.)]\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/;
      while (index < lines.length) {
        const itemMatch = lines[index].match(itemPattern);
        if (!itemMatch) break;
        const item = document.createElement("li");
        appendInlineMarkdown(item, itemMatch[1]);
        list.append(item);
        index++;
      }
      target.append(list);
      continue;
    }

    const paragraph = document.createElement("p");
    const paragraphLines = [];
    while (
      index < lines.length &&
      lines[index].trim() &&
      !/^\s*```/.test(lines[index]) &&
      !/^#{1,6}\s/.test(lines[index]) &&
      !/^\s*>/.test(lines[index]) &&
      !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[index])
    ) {
      paragraphLines.push(lines[index++]);
    }
    paragraphLines.forEach((paragraphLine, lineIndex) => {
      if (lineIndex) paragraph.append(document.createElement("br"));
      appendInlineMarkdown(paragraph, paragraphLine);
    });
    target.append(paragraph);
  }
}

function renderMessageBubble(bubble, role, text, model, imageUrl) {
  bubble.replaceChildren();
  const cadCode = role === "assistant" && model === "cad"
    ? text.match(/```(?:openscad|scad)\s*([\s\S]*?)```/i)?.[1]?.trim()
    : null;
  if (cadCode) {
    const heading = document.createElement("strong");
    heading.className = "cad-result-title";
    heading.textContent = "Your CAD model";
    const preview = document.createElement("pre");
    preview.className = "cad-code";
    const code = document.createElement("code");
    code.textContent = cadCode;
    preview.append(code);
    const download = document.createElement("button");
    download.className = "cad-download";
    download.type = "button";
    download.textContent = "Download .scad";
    download.addEventListener("click", () => {
      const url = URL.createObjectURL(new Blob([`${cadCode}\n`], { type: "application/x-openscad" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "model.scad";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    bubble.append(heading, preview, download);
    return;
  }

  if (imageUrl && role === "user") {
    const image = document.createElement("img");
    image.src = imageUrl;
    image.alt = "Attached reference photo";
    image.style.cssText = "display:block;max-width:220px;max-height:180px;margin:0 0 8px;border-radius:7px;object-fit:cover";
    bubble.append(image);
  }
  if (role === "assistant") renderMarkdown(bubble, text);
  else bubble.append(document.createTextNode(text));
}

function addMessage(role, text, model, imageUrl) {
  const row = document.createElement("article");
  row.className = `message ${role}`;
  if (role === "assistant") {
    const avatar = document.createElement("span");
    avatar.className = "assistant-avatar";
    avatar.textContent = "✦";
    avatar.setAttribute("aria-hidden", "true");
    row.append(avatar);
  }
  const content = document.createElement("div");
  if (role === "assistant") {
    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = modeNames[model] || "General";
    content.append(meta);
  }
  const bubble = document.createElement("div");
  bubble.className = "message-bubble";
  renderMessageBubble(bubble, role, text, model, imageUrl);
  content.append(bubble);
  row.append(content);
  messagesView.append(row);
  row.scrollIntoView({ behavior: "smooth", block: "nearest" });
  return bubble;
}

function openChat(id) {
  const chat = chats.find(item => item.id === id);
  if (!chat) return;
  currentChatId = chat.id;
  modeSelect.value = chat.mode || "general";
  const aiModel = chat.aiModel || DEFAULT_KILO_MODEL;
  if (!Array.from(aiModelSelect.options).some(option => option.value === aiModel)) {
    addModelOption(aiModel, `${aiModel} (not currently available)`, true);
  }
  aiModelSelect.value = aiModel;
  messagesView.replaceChildren();
  welcomeView.hidden = true;
  modeSelect.disabled = false;
  chat.messages.forEach(message => addMessage(message.role, message.text, chat.mode, message.image));
  renderRecents();
  sidebar.classList.remove("open");
}

/* Legacy offline reply generator intentionally removed: backend failures must be shown as errors. */
function makeDemoReply(text, mode) {
  const lower = text.toLowerCase();
  if (mode === "ftc-java") {
    return `FTC Java starter — adapt the hardware names and control logic to your robot and FTC SDK version:\n\n\`\`\`java\n@TeleOp(name = "Example")\npublic class ExampleTeleOp extends LinearOpMode {\n    @Override\n    public void runOpMode() {\n        // Map and initialize your hardware here.\n        waitForStart();\n        while (opModeIsActive()) {\n            // Read gamepads, control motors, and report telemetry.\n        }\n    }\n}\n\`\`\`\n\nThis is a template, not a tested robot program. This offline helper cannot inspect your hardware or validate SDK-specific code.`;
  }
  if (mode === "cad") {
    return `OpenSCAD is a free, text-based way to create simple parametric models. This editable example makes a centered box:\n\n\`\`\`scad\nwidth = 30;\ndepth = 20;\nheight = 10;\n\ncube([width, depth, height], center = true);\n\`\`\`\n\nDescribe the shape and dimensions you want for a tailored script template. This offline helper cannot render, validate, or export a model.`;
  }
  if (mode === "coding") {
    const languages = [
      { name: "Python", aliases: /\bpython\b/i, fence: "python", starter: 'print("Hello, world!")', factorial: "def factorial(n):\n    if n < 0:\n        raise ValueError(\"n must be non-negative\")\n    result = 1\n    for value in range(2, n + 1):\n        result *= value\n    return result\n\nprint(factorial(5))", sort: "numbers = [5, 2, 9, 1, 5]\nprint(sorted(numbers))", calculator: "def calculate(a, operator, b):\n    if operator == \"+\": return a + b\n    if operator == \"-\": return a - b\n    if operator == \"*\": return a * b\n    if operator == \"/\" and b != 0: return a / b\n    raise ValueError(\"Unsupported operation or division by zero\")\n\nprint(calculate(12, \"*\", 3))" },
      { name: "JavaScript", aliases: /\bjavascript\b|\bjs\b/i, fence: "javascript", starter: 'console.log("Hello, world!");', factorial: "function factorial(n) {\n  if (!Number.isInteger(n) || n < 0) throw new RangeError(\"n must be a non-negative integer\");\n  let result = 1;\n  for (let value = 2; value <= n; value++) result *= value;\n  return result;\n}\n\nconsole.log(factorial(5));", sort: "const numbers = [5, 2, 9, 1, 5];\nconsole.log([...numbers].sort((a, b) => a - b));", calculator: `function calculate(a, operator, b) {\n  if (operator === "+") return a + b;\n  if (operator === "-") return a - b;\n  if (operator === "*") return a * b;\n  if (operator === "/" && b !== 0) return a / b;\n  throw new Error("Unsupported operation or division by zero");\n}\n\nconsole.log(calculate(12, "*", 3));` },
      { name: "TypeScript", aliases: /\btypescript\b|\bts\b/i, fence: "typescript", starter: 'console.log("Hello, world!");', factorial: "function factorial(n: number): number {\n  if (!Number.isInteger(n) || n < 0) throw new RangeError(\"n must be a non-negative integer\");\n  let result = 1;\n  for (let value = 2; value <= n; value++) result *= value;\n  return result;\n}\n\nconsole.log(factorial(5));", sort: "const numbers: number[] = [5, 2, 9, 1, 5];\nconsole.log([...numbers].sort((a, b) => a - b));" },
      { name: "Java", aliases: /\bjava\b/i, fence: "java", starter: 'class Main { public static void main(String[] args) { System.out.println("Hello, world!"); } }', factorial: "public class Main {\n    static long factorial(int n) {\n        if (n < 0) throw new IllegalArgumentException(\"n must be non-negative\");\n        long result = 1;\n        for (int value = 2; value <= n; value++) result *= value;\n        return result;\n    }\n\n    public static void main(String[] args) {\n        System.out.println(factorial(5));\n    }\n}", sort: "import java.util.Arrays;\n\nclass Main {\n    public static void main(String[] args) {\n        int[] numbers = {5, 2, 9, 1, 5};\n        Arrays.sort(numbers);\n        System.out.println(Arrays.toString(numbers));\n    }\n}" },
      { name: "C++", aliases: /\bc\+\+|\bcpp\b/i, fence: "cpp", starter: '#include <iostream>\nint main() { std::cout << "Hello, world!\\n"; }', factorial: "#include <iostream>\n#include <stdexcept>\n\nlong long factorial(int n) {\n    if (n < 0) throw std::invalid_argument(\"n must be non-negative\");\n    long long result = 1;\n    for (int value = 2; value <= n; ++value) result *= value;\n    return result;\n}\n\nint main() { std::cout << factorial(5) << '\\n'; }", sort: "#include <algorithm>\n#include <iostream>\n#include <vector>\n\nint main() {\n    std::vector<int> numbers{5, 2, 9, 1, 5};\n    std::sort(numbers.begin(), numbers.end());\n    for (int number : numbers) std::cout << number << ' ';\n}" },
      { name: "C#", aliases: /\bc#|\bcsharp\b/i, fence: "csharp", starter: 'using System;\nclass Program { static void Main() { Console.WriteLine("Hello, world!"); } }' },
      { name: "C", aliases: /\bc\b/i, fence: "c", starter: '#include <stdio.h>\nint main(void) { puts("Hello, world!"); return 0; }' },
      { name: "Go", aliases: /\bgo\b|\bgolang\b/i, fence: "go", starter: 'package main\nimport "fmt"\nfunc main() { fmt.Println("Hello, world!") }' },
      { name: "Rust", aliases: /\brust\b/i, fence: "rust", starter: 'fn main() { println!("Hello, world!"); }' },
      { name: "Ruby", aliases: /\bruby\b/i, fence: "ruby", starter: 'puts "Hello, world!"' },
      { name: "PHP", aliases: /\bphp\b/i, fence: "php", starter: '<?php echo "Hello, world!\\n";' },
      { name: "Swift", aliases: /\bswift\b/i, fence: "swift", starter: 'print("Hello, world!")' },
      { name: "Kotlin", aliases: /\bkotlin\b/i, fence: "kotlin", starter: 'fun main() { println("Hello, world!") }' },
      { name: "HTML", aliases: /\bhtml\b/i, fence: "html", starter: '<!doctype html>\n<html lang="en">\n  <body>Hello, world!</body>\n</html>' },
      { name: "CSS", aliases: /\bcss\b/i, fence: "css", starter: 'body { font-family: sans-serif; }' },
      { name: "SQL", aliases: /\bsql\b/i, fence: "sql", starter: "SELECT 'Hello, world!' AS message;" },
      { name: "Bash", aliases: /\bbash\b|\bshell script\b/i, fence: "bash", starter: 'echo "Hello, world!"' },
      { name: "Lua", aliases: /\blua\b/i, fence: "lua", starter: 'print("Hello, world!")' },
      { name: "R", aliases: /\br language\b|\br script\b/i, fence: "r", starter: 'cat("Hello, world!\\n")' },
      { name: "Dart", aliases: /\bdart\b/i, fence: "dart", starter: 'void main() { print("Hello, world!"); }' },
      { name: "Scala", aliases: /\bscala\b/i, fence: "scala", starter: 'object Main extends App { println("Hello, world!") }' },
      { name: "Perl", aliases: /\bperl\b/i, fence: "perl", starter: 'print "Hello, world!\\n";' },
      { name: "PowerShell", aliases: /\bpowershell\b/i, fence: "powershell", starter: 'Write-Output "Hello, world!"' }
    ];

    const language = languages.find(item => item.aliases.test(lower));
    if (/\b(todo|to-do|task list|web app|website)\b/.test(lower) && (!language || language.name === "HTML" || language.name === "JavaScript")) {
      return `Complete self-contained to-do web app template:\n\n\`\`\`html\n<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1">\n  <title>Simple To-do List</title>\n  <style>\n    body { max-width: 560px; margin: 3rem auto; padding: 0 1rem; font: 16px system-ui, sans-serif; }\n    form { display: flex; gap: .5rem; }\n    input { flex: 1; padding: .7rem; }\n    button { padding: .65rem .9rem; cursor: pointer; }\n    li { display: flex; align-items: center; gap: .7rem; margin: .7rem 0; }\n    li span { flex: 1; }\n    li.done span { text-decoration: line-through; opacity: .6; }\n  </style>\n</head>\n<body>\n  <h1>To-do list</h1>\n  <form id="task-form"><input id="task-input" aria-label="New task" placeholder="Add a task" required><button>Add</button></form>\n  <ul id="tasks"></ul>\n  <script>\n    const form = document.querySelector('#task-form');\n    const input = document.querySelector('#task-input');\n    const list = document.querySelector('#tasks');\n    form.addEventListener('submit', event => {\n      event.preventDefault();\n      const item = document.createElement('li');\n      const label = document.createElement('span');\n      label.textContent = input.value.trim();\n      const done = document.createElement('input');\n      done.type = 'checkbox';\n      done.setAttribute('aria-label', 'Mark task complete');\n      done.addEventListener('change', () => item.classList.toggle('done', done.checked));\n      const remove = document.createElement('button');\n      remove.type = 'button';\n      remove.textContent = 'Delete';\n      remove.addEventListener('click', () => item.remove());\n      item.append(done, label, remove);\n      list.append(item);\n      form.reset();\n      input.focus();\n    });\n  <\/script>\n</body>\n</html>\n\`\`\`\n\nTasks stay in the page and are cleared on refresh. This is a built-in template; the offline helper cannot build or test arbitrary projects.`;
    }

    if (/\b(calculator|calculate)\b/.test(lower) && language?.calculator) {
      return `${language.name} calculator function:\n\n\`\`\`${language.fence}\n${language.calculator}\n\`\`\``;
    }
    if (language) {
      let task = "starter";
      if (/\bfactorial\b/.test(lower) && language.factorial) task = "factorial";
      else if (/\b(sort|sorting)\b|order (these|this|an? array)/.test(lower) && language.sort) task = "sort";
      const code = language[task];
      const label = { starter: "starter example", factorial: "factorial example", sort: "sorting example" }[task];
      return `${language.name} ${label}:\n\n\`\`\`${language.fence}\n${code}\n\`\`\`\n\nThese are local templates, not AI-generated code. Ask for a supported example by naming its language and task.`;
    }
    return `I can provide built-in templates, but this offline app has no language model, API connection, or code executor, so it cannot reliably write an arbitrary complete project.\n\nStarter examples cover Python, JavaScript, TypeScript, Java, C++, C#, C, Go, Rust, Ruby, PHP, Swift, Kotlin, HTML, CSS, SQL, Bash, Lua, R, Dart, Scala, Perl, and PowerShell. Some languages also have factorial, sorting, or calculator examples. Try “Python factorial” or “make an HTML to-do app.”`;
  }
  return `No local reply is available for this request. Connect the chat backend to get an AI response.`;
}

async function requestReply(chat, onDelta) {
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    chat.mode === "cad" ? 180_000 : 50_000
  );
  try {
    const response = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: chat.mode,
        modelId: chat.aiModel,
        messages: chat.messages
          .slice(-MAX_CONTEXT_MESSAGES)
          .map(({ role, text, image }) => ({ role, content: text, ...(image ? { image } : {}) }))
      }),
      signal: controller.signal,
      cache: "no-store"
    });

    if (!response.ok) {
      let data;
      try {
        data = await response.json();
      } catch {
        throw new Error(`Backend returned HTTP ${response.status}.`);
      }
      throw new Error(data.error || `Backend returned HTTP ${response.status}.`);
    }

    if (!response.body) {
      throw new Error("The backend did not provide a response stream.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let reply = "";
    let completed = false;
    const handleEvent = eventText => {
      let event = "message";
      const dataLines = [];
      for (const line of eventText.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      if (!dataLines.length) return;
      let payload;
      try {
        payload = JSON.parse(dataLines.join("\n"));
      } catch {
        throw new Error("The backend returned a malformed stream event.");
      }
      if (event === "error") {
        throw new Error(payload.error || "The AI response stream failed.");
      }
      if (event === "delta" && typeof payload.delta === "string") {
        reply += payload.delta;
        onDelta?.(reply);
      } else if (event === "done") {
        completed = true;
        if (typeof payload.reply === "string") reply = payload.reply;
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          handleEvent(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleEvent(buffer);
    } catch (error) {
      await reader.cancel();
      throw error;
    } finally {
      reader.releaseLock();
    }
    if (!completed || !reply.trim()) {
      throw new Error("The backend response stream ended before completion.");
    }
    return reply.trim();
  } catch (error) {
    if (error.name === "AbortError") throw new Error("The backend took too long to respond. Check that the chat function is deployed and try again.");
    if (error instanceof TypeError && /fetch/i.test(error.message)) {
      throw new Error("Could not reach the chat backend. Make sure this page is served by the Node backend and try again.");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function sendMessage(text = messageInput.value) {
  const image = selectedImage;
  const photoPrompt = modeSelect.value === "cad"
    ? "Create an editable Onshape model of the main visible shape in this photo as a closed profile extruded into a solid. Estimate reasonable dimensions and include visible outline details."
    : "Please analyze this photo and help me with it.";
  const cleanText = text.trim() || (image ? photoPrompt : "");
  if ((!cleanText && !image) || sendButton.disabled) return;
  if (!currentChatId) {
    currentChatId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    chats.unshift({ id: currentChatId, title: cleanText.slice(0, 42), mode: modeSelect.value, aiModel: aiModelSelect.value, messages: [] });
  }
  const chat = activeChat();
  chat.mode = modeSelect.value;
  chat.aiModel = aiModelSelect.value;
  chat.messages.push({ role: "user", text: cleanText, ...(image ? { image } : {}) });
  welcomeView.hidden = true;
  addMessage("user", cleanText, chat.mode, image);
  clearSelectedImage();
  messageInput.value = "";
  messageInput.style.height = "auto";
  sendButton.disabled = true;
  renderRecents();
  try {
    let assistantBubble = null;
    const reply = await requestReply(chat, partialReply => {
      if (currentChatId === chat.id) {
        if (!assistantBubble) assistantBubble = addMessage("assistant", "", chat.mode);
        renderMessageBubble(assistantBubble, "assistant", partialReply, chat.mode);
        assistantBubble.parentElement?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });
    chat.messages.push({ role: "assistant", text: reply });
    if (currentChatId === chat.id) {
      if (assistantBubble) renderMessageBubble(assistantBubble, "assistant", reply, chat.mode);
      else addMessage("assistant", reply, chat.mode);
    }
  } catch (error) {
    const message = `Chat backend error: ${error.message || "Could not reach the chat service."}`;
    if (currentChatId === chat.id) addMessage("assistant", message, chat.mode);
    showToast(message);
    console.error("Chat backend request failed:", error);
  } finally {
    sendButton.disabled = false;
    saveChats();
    renderRecents();
    if (currentChatId === chat.id) messageInput.focus();
  }
}

const onshapeButton = document.getElementById("onshapeButton");

async function checkOnshapeConnection() {
  const response = await fetch("/api/onshape/status", { cache: "no-store" });
  if (response.status === 401) return false;
  if (!response.ok) {
    throw new Error(`Could not check Onshape connection (HTTP ${response.status}).`);
  }
  const data = await response.json();
  if (typeof data.connected !== "boolean") {
    throw new Error("Onshape returned an invalid connection status.");
  }
  onshapeButton.textContent = data.connected ? "New Onshape doc" : "Connect Onshape";
  onshapeButton.title = data.connected
    ? "Create a blank document. In CAD chat, supported profiles become editable Onshape models."
    : "Connect your Onshape account to create documents.";
  return data.connected;
}

function reportOnshapeConnectionError(error) {
  console.error("Could not check Onshape connection:", error);
  showToast(error.message || "Could not check the Onshape connection.");
}

onshapeButton.addEventListener("click", async () => {
  onshapeButton.disabled = true;
  const documentTab = window.open("about:blank", "_blank");
  try {
    const connected = await checkOnshapeConnection();
    if (!connected) {
      if (documentTab) documentTab.close();
      window.location.assign("/auth/onshape");
      return;
    }
    const response = await fetch("/api/onshape/documents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: activeChat()?.title || "Orbit CAD document" }),
      cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not create an Onshape document.");
    if (documentTab) documentTab.location = data.url;
    else showToast("Onshape document created. Allow pop-ups to open it in a new tab.");
    showToast("Created a blank Onshape document.");
  } catch (error) {
    if (documentTab) documentTab.close();
    showToast(error.message || "Could not connect to Onshape.");
  } finally {
    onshapeButton.disabled = false;
    checkOnshapeConnection().catch(reportOnshapeConnectionError);
  }
});

checkOnshapeConnection().catch(reportOnshapeConnectionError);
document.getElementById("newChatButton").addEventListener("click", startNewChat);
document.getElementById("sendButton").addEventListener("click", () => sendMessage());
photoButton.addEventListener("click", () => photoInput.click());
photoInput.addEventListener("change", async () => {
  const file = photoInput.files?.[0];
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    clearSelectedImage();
    showToast("Choose an image file for your CAD reference.");
    return;
  }
  photoButton.disabled = true;
  try {
    selectedImage = await resizePhoto(file);
    imagePreview.src = selectedImage;
    imageName.textContent = file.name || "Reference photo";
    imageAttachment.hidden = false;
  } catch {
    clearSelectedImage();
    showToast("Could not read that image. Try another photo.");
  } finally {
    photoButton.disabled = false;
  }
});
document.getElementById("removeImageButton").addEventListener("click", clearSelectedImage);
messageInput.addEventListener("input", () => {
  messageInput.style.height = "auto";
  messageInput.style.height = `${Math.min(messageInput.scrollHeight, 150)}px`;
});
messageInput.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});
document.querySelectorAll(".suggestion-card").forEach(button => button.addEventListener("click", () => sendMessage(button.dataset.prompt)));
document.getElementById("clearHistoryButton").addEventListener("click", () => {
  chats = [];
  saveChats();
  startNewChat();
  showToast("Recent chats cleared.");
});
document.getElementById("mobileMenu").addEventListener("click", () => sidebar.classList.toggle("open"));
document.getElementById("exploreButton").addEventListener("click", () => showToast("Choose General, Coding, or 3D CAD mode in the composer. Real AI responses need a connected backend."));
const themeToggle = document.getElementById("themeToggle");
function updateThemeToggle() {
  const isLight = document.body.classList.contains("light-theme");
  themeToggle.setAttribute("aria-pressed", String(isLight));
  themeToggle.setAttribute("aria-label", `Switch to ${isLight ? "dark" : "light"} theme`);
}
themeToggle.addEventListener("click", () => {
  document.body.classList.toggle("light-theme");
  updateThemeToggle();
});
updateThemeToggle();
document.getElementById("signOutButton").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch("/api/logout", { method: "POST", cache: "no-store" });
    if (!response.ok) throw new Error(`Sign-out failed (HTTP ${response.status}).`);
    window.location.assign("/login.html");
  } catch {
    button.disabled = false;
    showToast("Could not sign out. Check your connection and try again.");
  }
});
document.addEventListener("keydown", event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    startNewChat();
  }
  if (event.key === "Escape") sidebar.classList.remove("open");
});
renderRecents();
if (chats.length) openChat(chats[0].id);
loadKiloModels();
