import mermaid from "mermaid";
import { Canvg } from "canvg";

const STYLE_ID = "cgpt-mermaid-renderer-style";
const RENDER_CLASS = "cgpt-mermaid-render";
const ERROR_CLASS = "cgpt-mermaid-error";
const TOOLBAR_CLASS = "cgpt-mermaid-toolbar";
const TOGGLE_BUTTON_CLASS = "cgpt-mermaid-toggle";
const CONTROL_BUTTON_CLASS = "cgpt-mermaid-control";
const CONTENT_CLASS = "cgpt-mermaid-content";
const VIEWPORT_CLASS = "cgpt-mermaid-viewport";
const STAGE_CLASS = "cgpt-mermaid-stage";
const PROCESS_DEBOUNCE_MS = 550;
const RENDER_IDLE_TIMEOUT_MS = 700;
const MAX_RENDERS_PER_IDLE = 1;
const RENDER_IN_VIEWPORT_MARGIN_PX = 12;
const RENDER_OBSERVER_MARGIN_PX = 180;
const IMMEDIATE_RENDER_VIEWPORT_MARGIN_PX = 0;
const IMMEDIATE_RENDER_COOLDOWN_MS = 900;
const MERMAID_FONT_FAMILY =
  '"Segoe UI", "Inter", "Helvetica Neue", Arial, "Noto Sans", sans-serif';
const VISIBILITY_STORAGE_PREFIX = "cgpt_mermaid_visibility_v1";
const VISIBILITY_STORAGE_VERSION = 1;
const VISIBILITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const VISIBILITY_MAX_ITEMS = 1000;
const VIEWER_MIN_SCALE = 0.2;
const VIEWER_MAX_SCALE = 6;
const VIEWER_ZOOM_STEP = 1.18;
const SUPPRESSED_MERMAID_ERROR = "__cgpt_mermaid_suppressed_error__";
const PNG_MAX_CANVAS_PIXELS = 16_000_000;
const PNG_MAX_CANVAS_DIMENSION = 8192;
const PNG_SCALE_CANDIDATES = [2, 1.5, 1, 0.75, 0.5];

const ASSISTANT_MESSAGE_SELECTORS = [
  '[data-message-author-role="assistant"]',
  '[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]',
  "article[data-testid^='conversation-turn-'] .markdown"
];

const MERMAID_FIRST_LINE_KEYWORDS = [
  "graph",
  "flowchart",
  "sequencediagram",
  "classdiagram",
  "statediagram",
  "statediagram-v2",
  "erdiagram",
  "journey",
  "gantt",
  "pie",
  "mindmap",
  "timeline",
  "quadrantchart",
  "requirementdiagram",
  "gitgraph",
  "c4context",
  "c4container",
  "c4component",
  "c4dynamic",
  "c4deployment",
  "xychart-beta",
  "sankey-beta"
];

const messageHashes = new Map();
const pendingMessageTimers = new Map();
const pendingRenderTasks = new Map();
let scanFrameId = null;
let renderCounter = 0;
let activeMermaidTheme = null;
let themeMql = null;
let visibilityState = createEmptyVisibilityState();
let visibilityStorageEnabled = true;
let renderVisibilityObserver = null;
let renderDrainScheduled = false;
let renderInFlight = false;
let nextImmediateRenderAt = 0;

boot();

function boot() {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize, { once: true });
    return;
  }
  initialize();
}

function initialize() {
  window.__cgptMermaidRendererLoaded = true;
  document.documentElement?.setAttribute("data-cgpt-mermaid-renderer", "loaded");
  injectStyles();
  initializeVisibilityState();
  applyMermaidTheme(true);
  initializeRenderScheduler();
  startObserver();
  startThemeWatcher();
  scheduleMessageScan();
}

function initializeRenderScheduler() {
  if (typeof IntersectionObserver === "function") {
    renderVisibilityObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!(entry.target instanceof HTMLElement)) {
            return;
          }

          if (!entry.isIntersecting && entry.intersectionRatio <= 0) {
            return;
          }

          renderVisibilityObserver?.unobserve(entry.target);
          if (pendingRenderTasks.has(entry.target)) {
            scheduleRenderDrain();
          }
        });
      },
      {
        root: null,
        rootMargin: `${RENDER_OBSERVER_MARGIN_PX}px 0px ${RENDER_OBSERVER_MARGIN_PX}px 0px`,
        threshold: 0.01
      }
    );
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      scheduleRenderDrain();
    }
  });
}

function startObserver() {
  const target = document.body || document.documentElement;
  if (!target) {
    return;
  }

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "childList" || mutation.type === "characterData") {
        if (isInternalRendererMutation(mutation.target)) {
          continue;
        }
        scheduleMessageScan();
        return;
      }
    }
  });

  observer.observe(target, {
    childList: true,
    subtree: true,
    characterData: true
  });
}

function isInternalRendererMutation(target) {
  if (!target || !(target instanceof Node)) {
    return false;
  }

  const element =
    target instanceof Element ? target : target.parentElement;
  if (!element) {
    return false;
  }

  return Boolean(element.closest(`.${RENDER_CLASS}`));
}

function startThemeWatcher() {
  const root = document.documentElement;
  if (root) {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === "attributes") {
          handleThemeChange();
          return;
        }
      }
    });

    observer.observe(root, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"]
    });
  }

  if (typeof window.matchMedia === "function") {
    themeMql = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => handleThemeChange();
    if (typeof themeMql.addEventListener === "function") {
      themeMql.addEventListener("change", listener);
    } else if (typeof themeMql.addListener === "function") {
      themeMql.addListener(listener);
    }
  }
}

function handleThemeChange() {
  if (!applyMermaidTheme()) {
    return;
  }

  invalidateRenderedDiagrams();
  messageHashes.clear();
  scheduleMessageScan();
}

function applyMermaidTheme(force = false) {
  const nextTheme = isDarkMode() ? "dark" : "default";
  if (!force && nextTheme === activeMermaidTheme) {
    return false;
  }

  activeMermaidTheme = nextTheme;
  mermaid.initialize(getMermaidConfig(nextTheme));
  document.documentElement?.setAttribute("data-cgpt-mermaid-theme", nextTheme);
  return true;
}

function getMermaidConfig(theme, overrides = {}) {
  const flowchartConfig = {
    htmlLabels: false,
    ...(overrides.flowchart || {})
  };

  return {
    startOnLoad: false,
    securityLevel: "loose",
    suppressErrorRendering: true,
    theme,
    flowchart: flowchartConfig,
    themeVariables: {
      fontFamily: MERMAID_FONT_FAMILY
    },
    ...overrides
  };
}

function isDarkMode() {
  const root = document.documentElement;
  const body = document.body;
  const rootTheme = (root?.getAttribute("data-theme") || "").toLowerCase();
  const bodyTheme = (body?.getAttribute("data-theme") || "").toLowerCase();
  if (rootTheme.includes("dark") || bodyTheme.includes("dark")) {
    return true;
  }

  if (root?.classList.contains("dark") || body?.classList.contains("dark")) {
    return true;
  }

  if (root) {
    const colorScheme = (window.getComputedStyle(root).colorScheme || "").toLowerCase();
    if (colorScheme.includes("dark")) {
      return true;
    }
  }

  if (themeMql) {
    return themeMql.matches;
  }

  return typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : false;
}

function createEmptyVisibilityState() {
  return {
    version: VISIBILITY_STORAGE_VERSION,
    updatedAt: Date.now(),
    items: {}
  };
}

function initializeVisibilityState() {
  visibilityState = loadVisibilityState();
}

function getNormalizedUrl() {
  return `${window.location.origin}${window.location.pathname}`;
}

function getStorageBucketKey() {
  return `${VISIBILITY_STORAGE_PREFIX}::${getNormalizedUrl()}`;
}

function loadVisibilityState() {
  if (!visibilityStorageEnabled) {
    return createEmptyVisibilityState();
  }

  let raw;
  try {
    raw = window.localStorage.getItem(getStorageBucketKey());
  } catch {
    visibilityStorageEnabled = false;
    return createEmptyVisibilityState();
  }

  if (!raw) {
    return createEmptyVisibilityState();
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return createEmptyVisibilityState();
  }

  try {
    if (!parsed || typeof parsed !== "object") {
      return createEmptyVisibilityState();
    }

    const next = createEmptyVisibilityState();
    if (
      parsed.version === VISIBILITY_STORAGE_VERSION &&
      parsed.items &&
      typeof parsed.items === "object"
    ) {
      for (const [key, value] of Object.entries(parsed.items)) {
        if (value === "hidden" || value === "shown") {
          next.items[key] = value;
        }
      }
    }

    if (typeof parsed.updatedAt === "number") {
      next.updatedAt = parsed.updatedAt;
    }

    const wasPruned = pruneVisibilityState(next);
    if (wasPruned) {
      persistVisibilitySnapshot(next);
    }
    return next;
  } catch {
    return createEmptyVisibilityState();
  }
}

function saveVisibilityState() {
  if (!visibilityStorageEnabled) {
    return;
  }

  visibilityState.updatedAt = Date.now();
  persistVisibilitySnapshot(visibilityState);
}

function persistVisibilitySnapshot(state) {
  if (!visibilityStorageEnabled) {
    return;
  }

  try {
    window.localStorage.setItem(getStorageBucketKey(), JSON.stringify(state));
  } catch {
    visibilityStorageEnabled = false;
  }
}

function pruneVisibilityState(state) {
  let changed = false;
  const now = Date.now();
  if (now - state.updatedAt > VISIBILITY_TTL_MS) {
    state.items = {};
    state.updatedAt = now;
    changed = true;
  }

  const entries = Object.entries(state.items);
  if (entries.length <= VISIBILITY_MAX_ITEMS) {
    return changed;
  }

  const trimmed = entries.slice(entries.length - VISIBILITY_MAX_ITEMS);
  state.items = Object.fromEntries(trimmed);
  state.updatedAt = now;
  changed = true;
  return changed;
}

function getDiagramState(diagramKey) {
  if (!diagramKey) {
    return null;
  }

  const state = visibilityState.items[diagramKey];
  return state === "hidden" || state === "shown" ? state : null;
}

function setDiagramState(diagramKey, state) {
  if (!diagramKey || (state !== "hidden" && state !== "shown")) {
    return;
  }

  delete visibilityState.items[diagramKey];
  visibilityState.items[diagramKey] = state;
  pruneVisibilityState(visibilityState);
  saveVisibilityState();
}

function setDiagramIdentity(container, messageKey, blockIndex, sourceHash) {
  const renderMode = container.dataset.renderMode || "code";
  const normalizedUrl = getNormalizedUrl();
  const diagramKey = [
    normalizedUrl,
    messageKey,
    renderMode,
    String(blockIndex),
    sourceHash
  ].join("::");
  const diagramStableKey = [normalizedUrl, renderMode, sourceHash].join("::");

  container.dataset.messageKey = messageKey;
  container.dataset.blockIndex = String(blockIndex);
  container.dataset.sourceHash = sourceHash;
  container.dataset.diagramKey = diagramKey;
  container.dataset.diagramStableKey = diagramStableKey;
}

function invalidateRenderedDiagrams() {
  document.querySelectorAll("[data-cgpt-mermaid-source-hash]").forEach((node) => {
    if (node instanceof HTMLElement) {
      delete node.dataset.cgptMermaidSourceHash;
    }
  });

  document.querySelectorAll(`.${RENDER_CLASS}`).forEach((node) => {
    if (!(node instanceof HTMLElement)) {
      return;
    }

    delete node.dataset.lastRenderedSourceHash;
    node.dataset.renderState = "stale";
  });
}

function scheduleMessageScan() {
  if (scanFrameId !== null) {
    return;
  }

  scanFrameId = requestAnimationFrame(() => {
    scanFrameId = null;
    scanAssistantMessages();
  });
}

function scanAssistantMessages() {
  const messages = getAssistantMessages();
  if (messages.length === 0) {
    messages.push(...getFallbackMessageContainers());
  }

  const seenKeys = new Set();

  messages.forEach((message, index) => {
    const key = getMessageKey(message, index);
    seenKeys.add(key);
    scheduleMessageProcessing(key, message);
  });

  for (const key of messageHashes.keys()) {
    if (!seenKeys.has(key)) {
      messageHashes.delete(key);
    }
  }

  for (const [key, timerId] of pendingMessageTimers.entries()) {
    if (!seenKeys.has(key)) {
      clearTimeout(timerId);
      pendingMessageTimers.delete(key);
    }
  }
}

function getAssistantMessages() {
  const unique = new Set();

  for (const selector of ASSISTANT_MESSAGE_SELECTORS) {
    const nodes = document.querySelectorAll(selector);
    nodes.forEach((node) => {
      if (!node || unique.has(node)) {
        return;
      }

      const owner = node.closest("[data-message-author-role]");
      if (owner && owner.getAttribute("data-message-author-role") !== "assistant") {
        return;
      }

      unique.add(node);
    });
  }

  return Array.from(unique);
}

function getFallbackMessageContainers() {
  const candidates = [];
  const sharePage = window.location.pathname.startsWith("/share/");

  if (sharePage) {
    const shareRoots = document.querySelectorAll("main article, main [class*='markdown']");
    shareRoots.forEach((node) => {
      if (node instanceof HTMLElement) {
        candidates.push(node);
      }
    });
  }

  const main = document.querySelector("main");
  if (main instanceof HTMLElement) {
    candidates.push(main);
  }

  if (document.body instanceof HTMLElement) {
    candidates.push(document.body);
  }

  const deduped = [];
  const seen = new Set();

  candidates.forEach((node) => {
    if (!node || seen.has(node)) {
      return;
    }

    const hasCodeBlocks = node.querySelector("pre > code") !== null;
    const hasMermaidFenceText = (node.innerText || "").includes("```mermaid");
    if (!hasCodeBlocks && !hasMermaidFenceText) {
      return;
    }

    seen.add(node);
    deduped.push(node);
  });

  return deduped;
}

function getMessageKey(messageElement, index) {
  const candidates = [
    "data-message-id",
    "data-id",
    "id",
    "data-testid",
    "data-turn-id"
  ];

  for (const candidate of candidates) {
    const value = messageElement.getAttribute(candidate);
    if (value) {
      return `attr:${candidate}:${value}`;
    }
  }

  const parentArticle = messageElement.closest("article");
  if (parentArticle) {
    for (const candidate of candidates) {
      const value = parentArticle.getAttribute(candidate);
      if (value) {
        return `article:${candidate}:${value}`;
      }
    }
  }

  return `index:${index}`;
}

function scheduleMessageProcessing(messageKey, messageElement) {
  const existingTimer = pendingMessageTimers.get(messageKey);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  const timerId = window.setTimeout(() => {
    pendingMessageTimers.delete(messageKey);
    processMessage(messageKey, messageElement);
  }, PROCESS_DEBOUNCE_MS);

  pendingMessageTimers.set(messageKey, timerId);
}

function processMessage(messageKey, messageElement) {
  if (!messageElement.isConnected) {
    return;
  }

  if (!mayContainMermaidSource(messageElement)) {
    messageHashes.set(messageKey, "");
    clearMessageRenderContainers(messageElement);
    return;
  }

  const normalizedText = getComparableMessageText(messageElement);
  const messageHash = hashString(normalizedText);
  if (messageHashes.get(messageKey) === messageHash) {
    return;
  }

  messageHashes.set(messageKey, messageHash);
  renderMermaidBlocks(messageElement, messageKey);
}

function mayContainMermaidSource(messageElement) {
  const hasCode = messageElement.querySelector(
    "pre > code, code[data-language], code[lang='mermaid'], code[class*='language-mermaid'], [class*='language-mermaid'] code"
  );
  if (hasCode) {
    return true;
  }

  const text = messageElement.textContent || "";
  return text.includes("```mermaid");
}

function clearMessageRenderContainers(messageElement) {
  messageElement.querySelectorAll(`.${RENDER_CLASS}`).forEach((node) => {
    if (node instanceof HTMLElement) {
      discardRenderContainer(node);
    }
  });

  messageElement
    .querySelectorAll("[data-cgpt-mermaid-source-hash]")
    .forEach((node) => {
      if (node instanceof HTMLElement) {
        delete node.dataset.cgptMermaidSourceHash;
      }
    });
}

function renderMermaidBlocks(messageElement, messageKey) {
  const codeBlocks = getPotentialCodeBlocks(messageElement);
  const renderedSourceHashes = new Set();

  codeBlocks.forEach((codeBlock, blockIndex) => {
    const anchor = getRenderAnchor(codeBlock);
    if (!anchor) {
      return;
    }

    const source = normalizeText(codeBlock.textContent || "");
    if (!source || !isMermaidCodeBlock(codeBlock, source)) {
      clearRenderedBlock(anchor);
      return;
    }

    const sourceHash = hashString(source);
    renderedSourceHashes.add(sourceHash);
    const container = getOrCreateRenderContainer(anchor, messageKey, blockIndex);
    setDiagramIdentity(container, messageKey, blockIndex, sourceHash);
    if (
      anchor.dataset.cgptMermaidSourceHash === sourceHash &&
      container.dataset.renderState === "ok"
    ) {
      return;
    }

    anchor.dataset.cgptMermaidSourceHash = sourceHash;
    queueRender(container, source, messageKey, blockIndex);
  });

  removeOrphanRenderContainers(messageElement);
  renderFallbackMermaidBlocks(messageElement, messageKey, renderedSourceHashes);
}

function isMermaidCodeBlock(codeBlock, source) {
  const classText = `${codeBlock.className || ""} ${
    codeBlock.parentElement?.className || ""
  }`.toLowerCase();
  const dataLanguage =
    (
      codeBlock.getAttribute("data-language") ||
      codeBlock.parentElement?.getAttribute("data-language") ||
      codeBlock.getAttribute("lang") ||
      ""
    ).toLowerCase();

  if (
    dataLanguage === "mermaid" ||
    /(^|\s)(language|lang)-mermaid(\s|$)/.test(classText) ||
    /(^|\s)mermaid(\s|$)/.test(classText)
  ) {
    return true;
  }

  return looksLikeMermaidSource(source);
}

function looksLikeMermaidSource(source) {
  const lines = source.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) {
      continue;
    }

    const firstToken = line.toLowerCase();
    return MERMAID_FIRST_LINE_KEYWORDS.some((keyword) =>
      firstToken.startsWith(keyword)
    );
  }

  return false;
}

function getPotentialCodeBlocks(messageElement) {
  const selectors = [
    "pre > code",
    "code[class*='language-']",
    "code[data-language]",
    "[data-language='mermaid'] code",
    "code[lang='mermaid']",
    "[class*='language-mermaid'] code"
  ];
  const unique = new Set();

  messageElement.querySelectorAll(selectors.join(", ")).forEach((node) => {
    if (!(node instanceof HTMLElement)) {
      return;
    }

    if (node.tagName !== "CODE") {
      return;
    }

    const text = normalizeText(node.textContent || "");
    if (!text) {
      return;
    }

    unique.add(node);
  });

  return Array.from(unique);
}

function getRenderAnchor(codeBlock) {
  const pre = codeBlock.closest("pre");
  if (pre) {
    return pre;
  }

  const blockLikeParent = codeBlock.closest("div, section, article, li");
  return blockLikeParent || codeBlock;
}

function getOrCreateRenderContainer(anchor, messageKey, blockIndex) {
  const sibling = anchor.nextElementSibling;
  if (
    sibling &&
    sibling.classList.contains(RENDER_CLASS) &&
    sibling.dataset.renderMode === "code"
  ) {
    sibling.dataset.ownerKey = messageKey;
    sibling.dataset.blockIndex = String(blockIndex);
    return sibling;
  }

  const container = document.createElement("div");
  container.className = RENDER_CLASS;
  container.dataset.renderMode = "code";
  container.dataset.ownerKey = messageKey;
  container.dataset.blockIndex = String(blockIndex);
  anchor.insertAdjacentElement("afterend", container);
  return container;
}

function clearRenderedBlock(anchor) {
  delete anchor.dataset.cgptMermaidSourceHash;

  const sibling = anchor.nextElementSibling;
  if (
    sibling &&
    sibling.classList.contains(RENDER_CLASS) &&
    sibling.dataset.renderMode === "code"
  ) {
    discardRenderContainer(sibling);
  }
}

function removeOrphanRenderContainers(messageElement) {
  const containers = messageElement.querySelectorAll(
    `.${RENDER_CLASS}[data-render-mode="code"]`
  );
  containers.forEach((container) => {
    const previous = container.previousElementSibling;
    if (!previous) {
      discardRenderContainer(container);
      return;
    }

    if (!previous.dataset.cgptMermaidSourceHash) {
      discardRenderContainer(container);
    }
  });
}

function renderFallbackMermaidBlocks(
  messageElement,
  messageKey,
  renderedSourceHashes
) {
  const rawText = normalizeText(messageElement.innerText || "");
  const fencedSources = extractMermaidFencedSources(rawText).filter((source) => {
    const sourceHash = hashString(source);
    return !renderedSourceHashes.has(sourceHash);
  });

  const existingFallbackContainers = Array.from(
    messageElement.querySelectorAll(
      `.${RENDER_CLASS}[data-render-mode="fallback"]`
    )
  );

  fencedSources.forEach((source, index) => {
    const sourceHash = hashString(source);
    const container =
      existingFallbackContainers[index] ||
      createFallbackContainer(messageElement, messageKey, index);

    container.dataset.ownerKey = messageKey;
    container.dataset.blockIndex = String(index);
    container.dataset.fallbackSourceHash = sourceHash;
    setDiagramIdentity(container, messageKey, index, sourceHash);

    if (
      container.dataset.lastRenderedSourceHash === sourceHash &&
      container.dataset.renderState === "ok"
    ) {
      return;
    }

    container.dataset.lastRenderedSourceHash = sourceHash;
    queueRender(container, source, messageKey, index);
  });

  for (let index = fencedSources.length; index < existingFallbackContainers.length; index += 1) {
    discardRenderContainer(existingFallbackContainers[index]);
  }
}

function createFallbackContainer(messageElement, messageKey, blockIndex) {
  const container = document.createElement("div");
  container.className = RENDER_CLASS;
  container.dataset.renderMode = "fallback";
  container.dataset.ownerKey = messageKey;
  container.dataset.blockIndex = String(blockIndex);
  messageElement.appendChild(container);
  return container;
}

function extractMermaidFencedSources(rawText) {
  const matches = [];
  const regex = /```mermaid[ \t]*\r?\n([\s\S]*?)```/gi;
  let match;

  while ((match = regex.exec(rawText)) !== null) {
    const source = normalizeText(match[1] || "");
    if (!source || !looksLikeMermaidSource(source)) {
      continue;
    }
    matches.push(source);
  }

  return matches;
}

async function renderIntoContainer(container, source, messageKey, blockIndex) {
  const token = `${Date.now()}-${++renderCounter}`;
  const { toggleButton, content } = ensureRenderUi(container);

  container.dataset.renderToken = token;
  container.dataset.renderState = "rendering";
  container.__mermaidSource = source;
  setToolbarDisabledState(container, true);
  content.textContent = "Rendering Mermaid diagram...";

  try {
    const renderId = `cgpt-mermaid-${hashString(messageKey)}-${blockIndex}-${++renderCounter}`;
    const { svg, bindFunctions } = await mermaid.render(renderId, source);
    if (isMermaidErrorSvg(svg)) {
      throw new Error(SUPPRESSED_MERMAID_ERROR);
    }

    if (!container.isConnected || container.dataset.renderToken !== token) {
      return;
    }

    content.innerHTML = svg;
    setupDiagramViewer(container, content);
    container.dataset.renderState = "ok";
    setToolbarDisabledState(container, false);
    applyDiagramVisibility(container);
    syncContentHeight(content);
    requestAnimationFrame(() => syncContentHeight(content));
    if (typeof bindFunctions === "function") {
      const state = getViewerState(container);
      bindFunctions(state?.svg || content);
    }
  } catch (error) {
    if (isSuppressedMermaidError(error)) {
      if (container.isConnected) {
        discardRenderContainer(container);
      }
      return;
    }

    if (!container.isConnected || container.dataset.renderToken !== token) {
      return;
    }

    container.__viewerState = null;
    container.dataset.renderState = "error";
    content.innerHTML = `<pre class="${ERROR_CLASS}">${escapeHtml(
      getErrorMessage(error)
    )}</pre>`;
    setToolbarDisabledState(container, false);
    applyDiagramVisibility(container);
  }
  toggleButton.disabled = false;
}

function queueRender(container, source, messageKey, blockIndex) {
  if (!(container instanceof HTMLElement) || !container.isConnected) {
    return;
  }

  const task = {
    container,
    source,
    messageKey,
    blockIndex
  };

  pendingRenderTasks.set(container, task);

  if (shouldRunImmediateRender(container)) {
    pendingRenderTasks.delete(container);
    renderVisibilityObserver?.unobserve(container);
    runImmediateRender(task);
    return;
  }

  if (shouldDeferRender(container)) {
    renderVisibilityObserver?.observe(container);
    return;
  }

  renderVisibilityObserver?.unobserve(container);
  scheduleRenderDrain();
}

function shouldDeferRender(container) {
  if (document.visibilityState === "hidden") {
    return true;
  }
  return !isElementInViewport(container, RENDER_IN_VIEWPORT_MARGIN_PX);
}

function isElementInViewport(element, marginPx = 0) {
  const rect = element.getBoundingClientRect();
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  return rect.bottom >= -marginPx && rect.top <= viewportHeight + marginPx;
}

function shouldRunImmediateRender(container) {
  if (renderInFlight) {
    return false;
  }

  if (document.visibilityState === "hidden") {
    return false;
  }

  if (Date.now() < nextImmediateRenderAt) {
    return false;
  }

  return isElementInViewport(container, IMMEDIATE_RENDER_VIEWPORT_MARGIN_PX);
}

function runImmediateRender(task) {
  renderInFlight = true;
  nextImmediateRenderAt = Date.now() + IMMEDIATE_RENDER_COOLDOWN_MS;

  void (async () => {
    await renderIntoContainer(
      task.container,
      task.source,
      task.messageKey,
      task.blockIndex
    );
  })().finally(() => {
    renderInFlight = false;
    if (hasReadyRenderTask()) {
      scheduleRenderDrain();
    }
  });
}

function scheduleRenderDrain() {
  if (renderDrainScheduled || renderInFlight) {
    return;
  }

  renderDrainScheduled = true;
  const run = () => {
    renderDrainScheduled = false;
    void drainRenderQueue();
  };

  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: RENDER_IDLE_TIMEOUT_MS });
  } else {
    window.setTimeout(run, 0);
  }
}

async function drainRenderQueue() {
  if (renderInFlight) {
    return;
  }

  renderInFlight = true;
  try {
    let renderedCount = 0;
    while (renderedCount < MAX_RENDERS_PER_IDLE) {
      const task = takeNextReadyRenderTask();
      if (!task) {
        break;
      }
      await renderIntoContainer(
        task.container,
        task.source,
        task.messageKey,
        task.blockIndex
      );
      renderedCount += 1;
    }
  } finally {
    renderInFlight = false;
  }

  if (hasReadyRenderTask()) {
    scheduleRenderDrain();
  }
}

function takeNextReadyRenderTask() {
  for (const [container, task] of pendingRenderTasks.entries()) {
    if (!container.isConnected) {
      pendingRenderTasks.delete(container);
      renderVisibilityObserver?.unobserve(container);
      continue;
    }

    if (shouldDeferRender(container)) {
      renderVisibilityObserver?.observe(container);
      continue;
    }

    pendingRenderTasks.delete(container);
    renderVisibilityObserver?.unobserve(container);
    return task;
  }

  return null;
}

function hasReadyRenderTask() {
  for (const container of pendingRenderTasks.keys()) {
    if (!container.isConnected) {
      pendingRenderTasks.delete(container);
      renderVisibilityObserver?.unobserve(container);
      continue;
    }
    if (!shouldDeferRender(container)) {
      return true;
    }
  }
  return false;
}

function discardRenderContainer(container) {
  pendingRenderTasks.delete(container);
  renderVisibilityObserver?.unobserve(container);
  container.remove();
}

function isMermaidErrorSvg(svgMarkup) {
  if (typeof svgMarkup !== "string" || svgMarkup.length === 0) {
    return false;
  }

  const temp = document.createElement("div");
  temp.innerHTML = svgMarkup;
  const svg = temp.querySelector("svg");
  if (!(svg instanceof SVGElement)) {
    return false;
  }

  const rootRole = (svg.getAttribute("aria-roledescription") || "").toLowerCase();
  if (rootRole.includes("error")) {
    return true;
  }

  if (svg.querySelector('[aria-roledescription*="error" i]')) {
    return true;
  }

  if (svg.querySelector(".error-icon, g.error-icon")) {
    return true;
  }

  return false;
}

function isSuppressedMermaidError(error) {
  if (error instanceof Error) {
    return error.message === SUPPRESSED_MERMAID_ERROR;
  }
  return String(error) === SUPPRESSED_MERMAID_ERROR;
}

function ensureRenderUi(container) {
  let toolbar = container.querySelector(`.${TOOLBAR_CLASS}`);
  let content = container.querySelector(`.${CONTENT_CLASS}`);

  if (!toolbar || !content) {
    const existingNodes = Array.from(container.childNodes);
    container.textContent = "";

    toolbar = document.createElement("div");
    toolbar.className = TOOLBAR_CLASS;

    content = document.createElement("div");
    content.className = CONTENT_CLASS;

    container.appendChild(toolbar);
    container.appendChild(content);

    existingNodes.forEach((node) => {
      if (node === toolbar || node === content) {
        return;
      }
      content.appendChild(node);
    });
  }

  toolbar.textContent = "";
  const zoomOutButton = createToolbarButton(CONTROL_BUTTON_CLASS, "-", "zoom-out");
  const zoomInButton = createToolbarButton(CONTROL_BUTTON_CLASS, "+", "zoom-in");
  const fitButton = createToolbarButton(CONTROL_BUTTON_CLASS, "Fit", "fit");
  const resetButton = createToolbarButton(CONTROL_BUTTON_CLASS, "Reset", "reset");
  const svgButton = createToolbarButton(CONTROL_BUTTON_CLASS, "SVG", "download-svg");
  const pngButton = createToolbarButton(CONTROL_BUTTON_CLASS, "PNG", "download-png");
  const toggleButton = createToolbarButton(
    TOGGLE_BUTTON_CLASS,
    "Hide diagram",
    "toggle-visibility"
  );

  toolbar.append(
    zoomOutButton,
    zoomInButton,
    fitButton,
    resetButton,
    svgButton,
    pngButton,
    toggleButton
  );

  zoomOutButton.onclick = () => zoomDiagram(container, false);
  zoomInButton.onclick = () => zoomDiagram(container, true);
  fitButton.onclick = () => fitDiagramToViewport(container);
  resetButton.onclick = () => resetDiagramView(container);
  svgButton.onclick = async () => {
    svgButton.disabled = true;
    try {
      await downloadDiagramSvg(container);
    } finally {
      if (container.dataset.renderState === "ok") {
        svgButton.disabled = false;
      }
    }
  };
  pngButton.onclick = async () => {
    pngButton.disabled = true;
    try {
      await downloadDiagramPng(container);
    } finally {
      if (container.dataset.renderState === "ok") {
        pngButton.disabled = false;
      }
    }
  };
  toggleButton.onclick = () => toggleDiagramVisibility(container);

  hydrateDiagramVisibilityFromState(container);
  syncContentHeight(content);
  applyDiagramVisibility(container);

  return {
    toolbar,
    toggleButton,
    zoomOutButton,
    zoomInButton,
    fitButton,
    resetButton,
    svgButton,
    pngButton,
    content
  };
}

function createToolbarButton(className, label, action) {
  const button = document.createElement("button");
  button.className = className;
  button.type = "button";
  button.dataset.action = action;
  button.textContent = label;
  return button;
}

function setToolbarDisabledState(container, disabled) {
  const toolbar = container.querySelector(`.${TOOLBAR_CLASS}`);
  if (!toolbar) {
    return;
  }

  toolbar.querySelectorAll("button").forEach((button) => {
    button.disabled = disabled;
  });
}

function toggleDiagramVisibility(container) {
  const hidden = container.dataset.diagramHidden === "true";
  container.dataset.diagramHidden = hidden ? "false" : "true";
  persistContainerVisibilityState(container);
  applyDiagramVisibility(container);
}

function hydrateDiagramVisibilityFromState(container) {
  const diagramKey = container.dataset.diagramKey || "";
  const diagramStableKey = container.dataset.diagramStableKey || "";
  const hydrateKey = `${diagramKey}|${diagramStableKey}`;
  const sameDiagramKey = container.dataset.hydratedDiagramKey === hydrateKey;
  const persistedState =
    getDiagramState(diagramKey) || getDiagramState(diagramStableKey);

  container.dataset.hydratedDiagramKey = hydrateKey;

  if (persistedState === "hidden") {
    container.dataset.diagramHidden = "true";
    return;
  }

  if (persistedState === "shown") {
    container.dataset.diagramHidden = "false";
    return;
  }

  if (!sameDiagramKey || typeof container.dataset.diagramHidden === "undefined") {
    container.dataset.diagramHidden = "false";
  }
}

function persistContainerVisibilityState(container) {
  const state = container.dataset.diagramHidden === "true" ? "hidden" : "shown";
  const diagramKey = container.dataset.diagramKey || "";
  const diagramStableKey = container.dataset.diagramStableKey || "";

  if (diagramKey) {
    setDiagramState(diagramKey, state);
  }

  if (diagramStableKey) {
    setDiagramState(diagramStableKey, state);
  }
}

function applyDiagramVisibility(container) {
  const button = container.querySelector(
    `.${TOGGLE_BUTTON_CLASS}[data-action="toggle-visibility"]`
  );
  const content = container.querySelector(`.${CONTENT_CLASS}`);
  const hidden = container.dataset.diagramHidden === "true";

  if (content) {
    syncContentHeight(content);
    content.classList.toggle("is-hidden", hidden);
  }

  if (button) {
    button.textContent = hidden ? "Show diagram" : "Hide diagram";
  }
}

function syncContentHeight(content) {
  if (!content) {
    return;
  }

  const height = Math.max(content.scrollHeight, 1);
  content.style.setProperty("--cgpt-mermaid-content-max-height", `${height}px`);
}

function getViewerState(container) {
  const state = container.__viewerState;
  return state && typeof state === "object" ? state : null;
}

function setupDiagramViewer(container, content) {
  const svg = content.querySelector("svg");
  if (!(svg instanceof SVGElement)) {
    container.__viewerState = null;
    return;
  }

  if (!svg.getAttribute("xmlns")) {
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  normalizeSvgViewBox(svg);

  const dimensions = getSvgDimensions(svg);
  const viewport = document.createElement("div");
  viewport.className = VIEWPORT_CLASS;
  const stage = document.createElement("div");
  stage.className = STAGE_CLASS;

  svg.replaceWith(viewport);
  stage.appendChild(svg);
  viewport.appendChild(stage);

  const state = {
    container,
    content,
    viewport,
    stage,
    svg,
    baseWidth: dimensions.width,
    baseHeight: dimensions.height,
    scale: 1,
    minScale: VIEWER_MIN_SCALE,
    maxScale: VIEWER_MAX_SCALE,
    isPanning: false,
    panPointerId: null,
    panStartX: 0,
    panStartY: 0,
    panStartScrollLeft: 0,
    panStartScrollTop: 0
  };

  container.__viewerState = state;
  updateViewerLayout(state);
  attachViewerInteractions(state);
  queueInitialFit(container);
}

function queueInitialFit(container) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (!container.isConnected) {
        return;
      }
      fitDiagramToViewport(container);
    });
  });
}

function normalizeSvgViewBox(svg) {
  const viewBox = svg.viewBox?.baseVal;
  let box;
  try {
    box = svg.getBBox();
  } catch {
    return;
  }

  if (!box || box.width <= 0 || box.height <= 0) {
    return;
  }

  if (viewBox && viewBox.width > 0 && viewBox.height > 0) {
    const widthSlack = viewBox.width - box.width;
    const heightSlack = viewBox.height - box.height;
    const hasLargeSlack =
      widthSlack > Math.max(24, viewBox.width * 0.12) ||
      heightSlack > Math.max(24, viewBox.height * 0.12);
    if (!hasLargeSlack) {
      return;
    }
  }

  const padding = 16;
  const x = roundNumber(box.x - padding);
  const y = roundNumber(box.y - padding);
  const width = roundNumber(box.width + padding * 2);
  const height = roundNumber(box.height + padding * 2);
  if (width <= 0 || height <= 0) {
    return;
  }

  svg.setAttribute("viewBox", `${x} ${y} ${width} ${height}`);
}

function roundNumber(value) {
  return Math.round(value * 1000) / 1000;
}

function getSvgDimensions(svg) {
  const viewBox = svg.viewBox?.baseVal;
  if (viewBox && viewBox.width > 0 && viewBox.height > 0) {
    return { width: viewBox.width, height: viewBox.height };
  }

  const attrWidth = parseFloat(svg.getAttribute("width") || "");
  const attrHeight = parseFloat(svg.getAttribute("height") || "");
  if (Number.isFinite(attrWidth) && attrWidth > 0 && Number.isFinite(attrHeight) && attrHeight > 0) {
    return { width: attrWidth, height: attrHeight };
  }

  try {
    const box = svg.getBBox();
    if (box.width > 0 && box.height > 0) {
      return { width: box.width, height: box.height };
    }
  } catch {
    // noop
  }

  const rect = svg.getBoundingClientRect();
  return {
    width: Math.max(rect.width, 640),
    height: Math.max(rect.height, 360)
  };
}

function attachViewerInteractions(state) {
  const { viewport, container } = state;

  viewport.addEventListener(
    "wheel",
    (event) => {
      if (!(event instanceof WheelEvent)) {
        return;
      }

      event.preventDefault();
      const factor = event.deltaY < 0 ? VIEWER_ZOOM_STEP : 1 / VIEWER_ZOOM_STEP;
      applyViewerScale(
        container,
        state.scale * factor,
        event.offsetX,
        event.offsetY
      );
    },
    { passive: false }
  );

  viewport.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) {
      return;
    }

    state.isPanning = true;
    state.panPointerId = event.pointerId;
    state.panStartX = event.clientX;
    state.panStartY = event.clientY;
    state.panStartScrollLeft = viewport.scrollLeft;
    state.panStartScrollTop = viewport.scrollTop;
    viewport.classList.add("is-panning");
    viewport.setPointerCapture(event.pointerId);
  });

  viewport.addEventListener("pointermove", (event) => {
    if (!state.isPanning || state.panPointerId !== event.pointerId) {
      return;
    }

    const dx = event.clientX - state.panStartX;
    const dy = event.clientY - state.panStartY;
    viewport.scrollLeft = state.panStartScrollLeft - dx;
    viewport.scrollTop = state.panStartScrollTop - dy;
  });

  const finishPan = (event) => {
    if (state.panPointerId !== event.pointerId) {
      return;
    }

    state.isPanning = false;
    viewport.classList.remove("is-panning");
    try {
      viewport.releasePointerCapture(event.pointerId);
    } catch {
      // noop
    }
  };

  viewport.addEventListener("pointerup", finishPan);
  viewport.addEventListener("pointercancel", finishPan);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function updateViewerLayout(state) {
  const width = Math.max(1, state.baseWidth * state.scale);
  const height = Math.max(1, state.baseHeight * state.scale);

  state.stage.style.width = `${width}px`;
  state.stage.style.height = `${height}px`;
  state.svg.style.width = "100%";
  state.svg.style.height = "100%";
}

function applyViewerScale(container, requestedScale, anchorX, anchorY) {
  const state = getViewerState(container);
  if (!state) {
    return;
  }

  const nextScale = clamp(requestedScale, state.minScale, state.maxScale);
  const { viewport } = state;
  const previousScale = state.scale;
  const focusX =
    Number.isFinite(anchorX) ? anchorX : Math.max(viewport.clientWidth / 2, 0);
  const focusY =
    Number.isFinite(anchorY) ? anchorY : Math.max(viewport.clientHeight / 2, 0);
  const worldX = (viewport.scrollLeft + focusX) / previousScale;
  const worldY = (viewport.scrollTop + focusY) / previousScale;

  state.scale = nextScale;
  updateViewerLayout(state);

  viewport.scrollLeft = worldX * nextScale - focusX;
  viewport.scrollTop = worldY * nextScale - focusY;
  syncContentHeight(state.content);
}

function zoomDiagram(container, zoomIn) {
  const state = getViewerState(container);
  if (!state) {
    return;
  }

  const factor = zoomIn ? VIEWER_ZOOM_STEP : 1 / VIEWER_ZOOM_STEP;
  applyViewerScale(container, state.scale * factor);
}

function fitDiagramToViewport(container) {
  const state = getViewerState(container);
  if (!state) {
    return;
  }

  const viewport = state.viewport;
  const width = Math.max(viewport.clientWidth - 16, 1);
  const heightSource =
    viewport.clientHeight > 2
      ? viewport.clientHeight
      : Math.max(Math.min(window.innerHeight * 0.6, 720), 240);
  const height = Math.max(heightSource - 16, 1);
  const fitScale = clamp(
    Math.min(width / state.baseWidth, height / state.baseHeight),
    state.minScale,
    state.maxScale
  );

  state.scale = fitScale;
  updateViewerLayout(state);
  centerViewer(state);
  syncContentHeight(state.content);
}

function centerViewer(state) {
  const { viewport, stage } = state;
  viewport.scrollLeft = Math.max((stage.scrollWidth - viewport.clientWidth) / 2, 0);
  viewport.scrollTop = Math.max((stage.scrollHeight - viewport.clientHeight) / 2, 0);
}

function resetDiagramView(container) {
  const state = getViewerState(container);
  if (!state) {
    return;
  }

  state.scale = 1;
  updateViewerLayout(state);
  state.viewport.scrollLeft = 0;
  state.viewport.scrollTop = 0;
  syncContentHeight(state.content);
}

function getDiagramSvg(container) {
  const state = getViewerState(container);
  if (state?.svg instanceof SVGElement) {
    return state.svg;
  }
  return container.querySelector("svg");
}

function getDiagramFilename(container, extension) {
  const sourceHash = (container.dataset.sourceHash || "diagram").slice(0, 8);
  return `mermaid-${sourceHash}.${extension}`;
}

function serializeSvg(svg, dimensions = null, options = {}) {
  const { stripLabelRects = false } = options;
  const clone = svg.cloneNode(true);
  if (clone instanceof SVGElement) {
    if (stripLabelRects) {
      stripLabelBackgroundRects(clone);
    }
    if (!clone.getAttribute("xmlns")) {
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    if (!clone.getAttribute("xmlns:xlink")) {
      clone.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
    }
    if (
      dimensions &&
      Number.isFinite(dimensions.width) &&
      Number.isFinite(dimensions.height) &&
      dimensions.width > 0 &&
      dimensions.height > 0
    ) {
      clone.setAttribute("width", String(dimensions.width));
      clone.setAttribute("height", String(dimensions.height));
      if (!clone.getAttribute("viewBox")) {
        clone.setAttribute(
          "viewBox",
          `0 0 ${dimensions.width} ${dimensions.height}`
        );
      }
      clone.style.width = `${dimensions.width}px`;
      clone.style.height = `${dimensions.height}px`;
      clone.style.maxWidth = "none";
    }
  }
  return new XMLSerializer().serializeToString(clone);
}

function stripLabelBackgroundRects(svg) {
  if (!(svg instanceof SVGElement)) {
    return;
  }

  svg
    .querySelectorAll(
      ".edgeLabel rect, .relationshipLabelBox, .relationshipLabel rect, g.relationshipLabel > rect"
    )
    .forEach((node) => node.remove());
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function downloadDiagramSvg(container) {
  const currentSvg = getDiagramSvg(container);
  if (currentSvg instanceof SVGElement) {
    const baseSize = getDiagramBaseSize(container, currentSvg);
    const directSvgMarkup = serializeSvg(currentSvg, baseSize, {
      stripLabelRects: true
    });
    const blob = new Blob([directSvgMarkup], {
      type: "image/svg+xml;charset=utf-8"
    });
    triggerBlobDownload(blob, getDiagramFilename(container, "svg"));
    return;
  }

  const fallbackSvg = await getExportFallbackSvgMarkup(container, null);
  if (!fallbackSvg) {
    console.warn("[CGPT Mermaid] SVG export failed: no SVG element available");
    return;
  }

  const blob = new Blob([fallbackSvg], {
    type: "image/svg+xml;charset=utf-8"
  });
  triggerBlobDownload(blob, getDiagramFilename(container, "svg"));
}

async function downloadDiagramPng(container) {
  const exportData = await getExportSvgPayload(container);
  let svgMarkup = exportData?.svgMarkup || "";
  let baseSize = exportData?.baseSize || null;
  const diagramType = getMermaidDiagramType(container.__mermaidSource);
  const flattenedTextColor = getPngFlattenedTextColor(container);

  if (!svgMarkup) {
    const currentSvg = getDiagramSvg(container);
    if (!(currentSvg instanceof SVGElement)) {
      console.warn("[CGPT Mermaid] PNG export failed: no SVG payload");
      return;
    }
    baseSize = getDiagramBaseSize(container, currentSvg);
    svgMarkup = serializeSvg(currentSvg, baseSize, {
      stripLabelRects: true
    });
  }

  const directSvg = svgMarkup;
  const allowCanvgFallback = shouldUseCanvgFallback(container.__mermaidSource);
  const preferFlattenedFirst = diagramType === "erdiagram";

  try {
    const pngBlob = await convertSvgMarkupToPngBlob(
      directSvg,
      baseSize,
      allowCanvgFallback,
      preferFlattenedFirst,
      flattenedTextColor
    );
    if (pngBlob) {
      triggerBlobDownload(pngBlob, getDiagramFilename(container, "png"));
      return;
    }
  } catch (error) {
    console.warn("[CGPT Mermaid] Direct PNG export failed, retrying:", error);
  }

  const fallbackSvg = await getExportFallbackSvgMarkup(container, baseSize);
  if (!fallbackSvg) {
    return;
  }

  const pngBlob = await convertSvgMarkupToPngBlob(
    fallbackSvg,
    baseSize,
    allowCanvgFallback,
    preferFlattenedFirst,
    flattenedTextColor
  );
  if (pngBlob) {
    triggerBlobDownload(pngBlob, getDiagramFilename(container, "png"));
  }
}

function shouldUseCanvgFallback(source) {
  const diagramType = getMermaidDiagramType(source);
  if (!diagramType) {
    return true;
  }

  // canvg introduces rendering artifacts on these diagram types.
  if (
    diagramType === "sequencediagram" ||
    diagramType === "journey" ||
    diagramType === "erdiagram"
  ) {
    return false;
  }

  return true;
}

function getPngFlattenedTextColor(container) {
  if (container instanceof HTMLElement) {
    const computed = window.getComputedStyle(container);
    const themeFg = (computed.getPropertyValue("--cgpt-mermaid-fg") || "").trim();
    if (themeFg) {
      return themeFg;
    }
    const fallbackColor = (computed.color || "").trim();
    if (fallbackColor) {
      return fallbackColor;
    }
  }

  return isDarkMode() ? "#f8fafc" : "#0f172a";
}

function getMermaidDiagramType(source) {
  if (typeof source !== "string") {
    return "";
  }

  const lines = source.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) {
      continue;
    }
    const lowered = line.toLowerCase();
    const firstToken = lowered.split(/\s+/)[0] || "";
    return firstToken;
  }

  return "";
}

async function getExportSvgPayload(container) {
  const currentSvg = getDiagramSvg(container);
  const baseSize = getDiagramBaseSize(container, currentSvg);

  if (currentSvg instanceof SVGElement) {
    const serialized = serializeSvg(currentSvg, baseSize, {
      stripLabelRects: true
    });
    if (isProbablySvgMarkup(serialized)) {
      return { svgMarkup: serialized, baseSize };
    }
  }

  const fallbackSvg = await getExportFallbackSvgMarkup(container, baseSize);
  if (!fallbackSvg || !isProbablySvgMarkup(fallbackSvg)) {
    return null;
  }

  return {
    svgMarkup: fallbackSvg,
    baseSize
  };
}

function getDiagramBaseSize(container, svg) {
  const state = getViewerState(container);
  if (
    state &&
    Number.isFinite(state.baseWidth) &&
    state.baseWidth > 0 &&
    Number.isFinite(state.baseHeight) &&
    state.baseHeight > 0
  ) {
    return { width: state.baseWidth, height: state.baseHeight };
  }

  if (svg instanceof SVGElement) {
    return getSvgDimensions(svg);
  }

  return { width: 1024, height: 768 };
}

function isProbablySvgMarkup(svgMarkup) {
  if (typeof svgMarkup !== "string" || svgMarkup.length === 0) {
    return false;
  }

  if (!svgMarkup.includes("<svg")) {
    return false;
  }

  const temp = document.createElement("div");
  temp.innerHTML = svgMarkup;
  const svg = temp.querySelector("svg");
  if (!(svg instanceof SVGElement)) {
    return false;
  }

  return true;
}

async function getExportFallbackSvgMarkup(container, baseSize) {
  const source = typeof container.__mermaidSource === "string"
    ? container.__mermaidSource
    : "";
  if (!source) {
    return null;
  }

  const theme = activeMermaidTheme || (isDarkMode() ? "dark" : "default");
  mermaid.initialize(
    getMermaidConfig(theme, {
      securityLevel: "strict",
      flowchart: { htmlLabels: false }
    })
  );

  let result;
  try {
    const renderId = `cgpt-mermaid-export-${hashString(source)}-${++renderCounter}`;
    result = await mermaid.render(renderId, source);
  } catch (error) {
    console.warn("[CGPT Mermaid] Export fallback render failed:", error);
    return null;
  } finally {
    mermaid.initialize(getMermaidConfig(theme));
  }

  if (!result || typeof result.svg !== "string") {
    return null;
  }

  const temp = document.createElement("div");
  temp.innerHTML = result.svg;
  const renderedSvg = temp.querySelector("svg");
  if (!(renderedSvg instanceof SVGElement)) {
    return null;
  }

  return serializeSvg(renderedSvg, baseSize, {
    stripLabelRects: true
  });
}

async function convertSvgMarkupToPngBlob(
  svgMarkup,
  size,
  allowCanvgFallback = true,
  preferFlattenedFirst = false,
  flattenedTextColor = ""
) {
  const maxScaleByPixels = Math.sqrt(
    PNG_MAX_CANVAS_PIXELS / Math.max(size.width * size.height, 1)
  );
  const maxScaleByWidth = PNG_MAX_CANVAS_DIMENSION / Math.max(size.width, 1);
  const maxScaleByHeight = PNG_MAX_CANVAS_DIMENSION / Math.max(size.height, 1);
  const safeMaxScale = Math.max(
    Math.min(maxScaleByPixels, maxScaleByWidth, maxScaleByHeight, 2),
    0.25
  );
  const sanitizedSvgMarkup = sanitizeSvgForRasterization(svgMarkup, {
    flattenForeignObjects: false
  });
  const flattenedSvgMarkup = sanitizeSvgForRasterization(svgMarkup, {
    flattenForeignObjects: true,
    flattenedTextColor
  });
  const svgCandidates = [];
  const pushUniqueCandidate = (candidate) => {
    if (typeof candidate !== "string" || candidate.length === 0) {
      return;
    }
    if (!svgCandidates.includes(candidate)) {
      svgCandidates.push(candidate);
    }
  };
  if (preferFlattenedFirst) {
    pushUniqueCandidate(flattenedSvgMarkup);
    pushUniqueCandidate(sanitizedSvgMarkup);
    pushUniqueCandidate(svgMarkup);
  } else {
    pushUniqueCandidate(svgMarkup);
    pushUniqueCandidate(sanitizedSvgMarkup);
    pushUniqueCandidate(flattenedSvgMarkup);
  }

  for (let markupIndex = 0; markupIndex < svgCandidates.length; markupIndex += 1) {
    const currentMarkup = svgCandidates[markupIndex];
    const blob = new Blob([currentMarkup], {
      type: "image/svg+xml;charset=utf-8"
    });
    const triedScales = new Set();

    for (const candidate of PNG_SCALE_CANDIDATES) {
      const exportScale = Math.min(candidate, safeMaxScale);
      if (exportScale <= 0 || triedScales.has(exportScale)) {
        continue;
      }
      triedScales.add(exportScale);

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(size.width * exportScale));
      canvas.height = Math.max(1, Math.round(size.height * exportScale));
      const context = canvas.getContext("2d");
      if (!context) {
        continue;
      }
      const canvgMarkup = allowCanvgFallback
        ? getCanvgCompatibleMarkup(currentMarkup, flattenedTextColor)
        : "";

      try {
        context.setTransform(exportScale, 0, 0, exportScale, 0, 0);
        context.clearRect(0, 0, size.width, size.height);
        let drawSucceeded = await drawSvgToCanvas(
          context,
          blob,
          currentMarkup,
          size.width,
          size.height
        );
        if (!drawSucceeded && allowCanvgFallback) {
          drawSucceeded = await drawSvgWithCanvg(
            context,
            canvgMarkup,
            size.width,
            size.height
          );
        }
        if (!drawSucceeded) {
          continue;
        }

        const pngBlob = await new Promise((resolve, reject) => {
          canvas.toBlob((resultBlob) => {
            if (!resultBlob) {
              reject(new Error("Failed to encode PNG"));
              return;
            }
            resolve(resultBlob);
          }, "image/png");
        });
        if (pngBlob) {
          return pngBlob;
        }
      } catch (error) {
        const isSecurityError =
          error instanceof DOMException && error.name === "SecurityError";
        if (isSecurityError && allowCanvgFallback) {
          const canvgRecoveryBlob = await tryCanvgBlobAtScale(
            canvgMarkup,
            size,
            exportScale
          );
          if (canvgRecoveryBlob) {
            return canvgRecoveryBlob;
          }
        }

        console.warn(
          `[CGPT Mermaid] PNG conversion error at scale ${exportScale}${
            markupIndex > 0 ? " (sanitized svg)" : ""
          }:`,
          error
        );

        if (isSecurityError && markupIndex === 0 && svgCandidates.length > 1) {
          break;
        }
      }
    }
  }

  return null;
}

function getCanvgCompatibleMarkup(svgMarkup, flattenedTextColor = "") {
  return sanitizeSvgForRasterization(svgMarkup, {
    flattenForeignObjects: true,
    flattenedTextColor
  });
}

async function drawSvgWithCanvg(context, svgMarkup, width, height) {
  try {
    const renderer = Canvg.fromString(context, svgMarkup, {
      ignoreAnimation: true,
      ignoreMouse: true,
      ignoreDimensions: true,
      ignoreClear: true
    });
    await renderer.render({
      ignoreAnimation: true,
      ignoreMouse: true,
      ignoreDimensions: true,
      ignoreClear: true,
      offsetX: 0,
      offsetY: 0,
      scaleWidth: width,
      scaleHeight: height
    });
    return true;
  } catch (error) {
    console.warn("[CGPT Mermaid] canvg render failed:", error);
    return false;
  }
}

async function tryCanvgBlobAtScale(svgMarkup, size, exportScale) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(size.width * exportScale));
  canvas.height = Math.max(1, Math.round(size.height * exportScale));
  const context = canvas.getContext("2d");
  if (!context) {
    return null;
  }

  context.setTransform(exportScale, 0, 0, exportScale, 0, 0);
  context.clearRect(0, 0, size.width, size.height);
  const canvgOk = await drawSvgWithCanvg(context, svgMarkup, size.width, size.height);
  if (!canvgOk) {
    return null;
  }

  try {
    return await canvasToPngBlob(canvas);
  } catch (error) {
    console.warn("[CGPT Mermaid] canvg recovery blob failed:", error);
    return null;
  }
}

async function canvasToPngBlob(canvas) {
  return await new Promise((resolve, reject) => {
    canvas.toBlob((resultBlob) => {
      if (!resultBlob) {
        reject(new Error("Failed to encode PNG"));
        return;
      }
      resolve(resultBlob);
    }, "image/png");
  });
}

function sanitizeSvgForRasterization(svgMarkup, options = {}) {
  if (typeof svgMarkup !== "string" || svgMarkup.length === 0) {
    return svgMarkup;
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(svgMarkup, "image/svg+xml");
  if (!doc || doc.querySelector("parsererror")) {
    return svgMarkup;
  }

  const svg = doc.documentElement;
  if (!(svg instanceof SVGElement)) {
    return svgMarkup;
  }

  if (options.flattenForeignObjects) {
    flattenForeignObjectsToSvgText(doc, options.flattenedTextColor);
  }

  doc
    .querySelectorAll(
      "script, iframe, object, embed, audio, video, canvas, image"
    )
    .forEach((node) => node.remove());

  doc.querySelectorAll("style").forEach((styleNode) => {
    const text = styleNode.textContent || "";
    const withoutImports = text.replace(/@import[^;]+;/gi, "");
    styleNode.textContent = replaceUnsafeCssUrls(withoutImports);
  });

  doc.querySelectorAll("*").forEach((element) => {
    if (!(element instanceof Element)) {
      return;
    }

    Array.from(element.attributes).forEach((attribute) => {
      if (/^on/i.test(attribute.name)) {
        element.removeAttribute(attribute.name);
      }
    });

    for (const attributeName of ["href", "xlink:href", "src"]) {
      const value = element.getAttribute(attributeName);
      if (!value) {
        continue;
      }

      if (
        element.tagName.toLowerCase() === "a" ||
        isUnsafeRasterUrl(value)
      ) {
        element.removeAttribute(attributeName);
      }
    }

    const styleValue = element.getAttribute("style");
    if (styleValue) {
      element.setAttribute("style", replaceUnsafeCssUrls(styleValue));
    }
  });

  return new XMLSerializer().serializeToString(svg);
}

function flattenForeignObjectsToSvgText(doc, textColor = "") {
  const svgNs = "http://www.w3.org/2000/svg";
  const resolvedTextColor =
    typeof textColor === "string" && textColor.trim()
      ? textColor.trim()
      : isDarkMode()
        ? "#f8fafc"
        : "#0f172a";

  doc.querySelectorAll("foreignObject").forEach((node) => {
    if (!(node instanceof Element)) {
      return;
    }

    const text = (node.textContent || "").replace(/\s+/g, " ").trim();
    if (!text) {
      node.remove();
      return;
    }

    const x = parseFloat(node.getAttribute("x") || "0");
    const y = parseFloat(node.getAttribute("y") || "0");
    const width = parseFloat(node.getAttribute("width") || "0");
    const height = parseFloat(node.getAttribute("height") || "0");
    const safeWidth = Number.isFinite(width) && width > 0 ? width : 120;
    const safeHeight = Number.isFinite(height) && height > 0 ? height : 24;
    const fontSize = clamp(Math.round(safeHeight * 0.56), 10, 16);

    const textEl = doc.createElementNS(svgNs, "text");
    textEl.setAttribute("x", String(x + safeWidth / 2));
    textEl.setAttribute("y", String(y + safeHeight / 2));
    textEl.setAttribute("text-anchor", "middle");
    textEl.setAttribute("dominant-baseline", "middle");
    textEl.setAttribute("font-size", String(fontSize));
    textEl.setAttribute("fill", resolvedTextColor);
    textEl.setAttribute("font-family", MERMAID_FONT_FAMILY);
    textEl.textContent = text;

    node.replaceWith(textEl);
  });
}

function replaceUnsafeCssUrls(value) {
  return value.replace(/url\(([^)]+)\)/gi, (match, rawUrl) => {
    const cleaned = String(rawUrl || "")
      .trim()
      .replace(/^['"]|['"]$/g, "");
    return isUnsafeRasterUrl(cleaned) ? "none" : match;
  });
}

function isUnsafeRasterUrl(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  if (!normalized) {
    return false;
  }

  if (normalized.startsWith("#") || normalized.startsWith("data:")) {
    return false;
  }

  if (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("http:") ||
    normalized.startsWith("https:") ||
    normalized.startsWith("//") ||
    normalized.startsWith("file:")
  ) {
    return true;
  }

  return false;
}

async function drawSvgToCanvas(context, blob, svgMarkup, width, height) {
  if (typeof window.createImageBitmap === "function") {
    try {
      const imageBitmap = await window.createImageBitmap(blob);
      try {
        context.drawImage(imageBitmap, 0, 0, width, height);
        return true;
      } finally {
        imageBitmap.close();
      }
    } catch (error) {
      console.warn("[CGPT Mermaid] createImageBitmap decode failed:", error);
    }
  }

  const blobUrl = URL.createObjectURL(blob);
  try {
    const image = await loadImage(blobUrl);
    context.drawImage(image, 0, 0, width, height);
    return true;
  } catch (error) {
    console.warn("[CGPT Mermaid] Blob URL image decode failed:", error);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }

  try {
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
      svgMarkup
    )}`;
    const image = await loadImage(dataUrl);
    context.drawImage(image, 0, 0, width, height);
    return true;
  } catch (error) {
    console.warn("[CGPT Mermaid] Data URL image decode failed:", error);
  }

  try {
    const base64 = window.btoa(unescape(encodeURIComponent(svgMarkup)));
    const base64Url = `data:image/svg+xml;base64,${base64}`;
    const image = await loadImage(base64Url);
    context.drawImage(image, 0, 0, width, height);
    return true;
  } catch (error) {
    console.warn("[CGPT Mermaid] Base64 SVG decode failed:", error);
  }

  return false;
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.crossOrigin = "anonymous";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Failed to load diagram image"));
    image.src = url;
  });
}

function normalizeText(value) {
  return value.replace(/\r\n/g, "\n").trim();
}

function getComparableMessageText(messageElement) {
  const clone = messageElement.cloneNode(true);
  clone.querySelectorAll(`.${RENDER_CLASS}`).forEach((node) => node.remove());

  const codeTexts = Array.from(clone.querySelectorAll("pre > code")).map((codeBlock) =>
    normalizeText(codeBlock.textContent || "")
  );
  const fenceSources = extractMermaidFencedSources(normalizeText(clone.innerText || ""));
  const candidates = [...codeTexts, ...fenceSources].filter(Boolean);

  if (candidates.length > 0) {
    return candidates.join("\n\n#block\n\n");
  }

  return normalizeText(clone.textContent || "");
}

function hashString(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function getErrorMessage(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function escapeHtml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function injectStyles() {
  if (document.getElementById(STYLE_ID)) {
    return;
  }

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    :root {
      --cgpt-mermaid-border: rgba(128, 128, 128, 0.35);
      --cgpt-mermaid-bg: rgba(128, 128, 128, 0.08);
      --cgpt-mermaid-fg: inherit;
      --cgpt-mermaid-error: #b42318;
      --cgpt-mermaid-btn-bg: rgba(0, 0, 0, 0.05);
      --cgpt-mermaid-btn-bg-hover: rgba(0, 0, 0, 0.1);
      --cgpt-mermaid-btn-fg: rgba(0, 0, 0, 0.82);
      --cgpt-mermaid-btn-border: rgba(0, 0, 0, 0.2);
      --cgpt-mermaid-edge-label-bg: rgba(15, 23, 42, 0.14);
      --cgpt-mermaid-edge-label-fg: rgba(15, 23, 42, 0.82);
    }

    html.dark,
    body.dark,
    html[data-theme="dark"],
    body[data-theme="dark"],
    html[data-cgpt-mermaid-theme="dark"] {
      --cgpt-mermaid-border: rgba(255, 255, 255, 0.2);
      --cgpt-mermaid-bg: rgba(255, 255, 255, 0.06);
      --cgpt-mermaid-fg: rgba(255, 255, 255, 0.92);
      --cgpt-mermaid-error: #fdb4a8;
      --cgpt-mermaid-btn-bg: rgba(255, 255, 255, 0.1);
      --cgpt-mermaid-btn-bg-hover: rgba(255, 255, 255, 0.2);
      --cgpt-mermaid-btn-fg: rgba(255, 255, 255, 0.92);
      --cgpt-mermaid-btn-border: rgba(255, 255, 255, 0.25);
      --cgpt-mermaid-edge-label-bg: rgba(15, 23, 42, 0.5);
      --cgpt-mermaid-edge-label-fg: rgba(241, 245, 249, 0.98);
    }

    .${RENDER_CLASS} {
      margin-top: 12px;
      margin-bottom: 8px;
      padding: 12px;
      border: 1px solid var(--cgpt-mermaid-border);
      border-radius: 12px;
      background: var(--cgpt-mermaid-bg);
      color: var(--cgpt-mermaid-fg);
      overflow: hidden;
    }

    .${TOOLBAR_CLASS} {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      justify-content: flex-end;
      margin-bottom: 8px;
    }

    .${TOGGLE_BUTTON_CLASS},
    .${CONTROL_BUTTON_CLASS} {
      border: 1px solid var(--cgpt-mermaid-btn-border);
      background: var(--cgpt-mermaid-btn-bg);
      color: var(--cgpt-mermaid-btn-fg);
      border-radius: 8px;
      font: 500 12px/1 ${MERMAID_FONT_FAMILY};
      padding: 6px 10px;
      cursor: pointer;
    }

    .${TOGGLE_BUTTON_CLASS}:hover,
    .${CONTROL_BUTTON_CLASS}:hover {
      background: var(--cgpt-mermaid-btn-bg-hover);
    }

    .${TOGGLE_BUTTON_CLASS}:disabled,
    .${CONTROL_BUTTON_CLASS}:disabled {
      opacity: 0.6;
      cursor: default;
    }

    .${CONTENT_CLASS}[hidden] {
      display: none;
    }

    .${CONTENT_CLASS} {
      --cgpt-mermaid-content-max-height: 1px;
      max-height: var(--cgpt-mermaid-content-max-height);
      opacity: 1;
      transform: translateY(0);
      overflow: hidden;
      transition: max-height 240ms ease, opacity 200ms ease, transform 200ms ease;
      will-change: max-height, opacity, transform;
    }

    .${CONTENT_CLASS}.is-hidden {
      max-height: 0 !important;
      opacity: 0;
      transform: translateY(-4px);
      pointer-events: none;
    }

    .${VIEWPORT_CLASS} {
      overflow: auto;
      max-height: min(70vh, 720px);
      border: 1px solid var(--cgpt-mermaid-border);
      border-radius: 10px;
      background: rgba(0, 0, 0, 0.02);
      cursor: grab;
      touch-action: none;
    }

    .${VIEWPORT_CLASS}.is-panning {
      cursor: grabbing;
    }

    .${STAGE_CLASS} {
      display: block;
      width: max-content;
      height: max-content;
      margin-left: auto;
      margin-right: auto;
    }

    .${RENDER_CLASS} svg {
      display: block;
      max-width: 100%;
      height: auto;
      margin: 0 auto;
    }

    .${VIEWPORT_CLASS} svg {
      max-width: none !important;
      height: 100% !important;
      margin: 0 !important;
    }

    .${RENDER_CLASS} svg .edgeLabel rect {
      display: none !important;
      fill: transparent !important;
      stroke: none !important;
    }

    .${RENDER_CLASS} svg .edgeLabel text,
    .${RENDER_CLASS} svg .edgeLabel tspan {
      fill: var(--cgpt-mermaid-edge-label-fg) !important;
    }

    .${RENDER_CLASS} svg.erDiagram .relationshipLabelBox,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] .relationshipLabelBox,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] .relationshipLabelBox {
      display: none !important;
      fill: transparent !important;
      opacity: 0 !important;
    }

    .${RENDER_CLASS} svg.erDiagram .relationshipLabel rect,
    .${RENDER_CLASS} svg.erDiagram g.relationshipLabel > rect,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] .relationshipLabel rect,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] g.relationshipLabel > rect,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] .relationshipLabel rect,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] g.relationshipLabel > rect {
      display: none !important;
      fill: transparent !important;
      stroke: none !important;
    }

    .${RENDER_CLASS} svg.erDiagram .relationshipLabel text,
    .${RENDER_CLASS} svg.erDiagram .relationshipLabel tspan,
    .${RENDER_CLASS} svg.erDiagram g.relationshipLabel > text,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] .relationshipLabel text,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] .relationshipLabel tspan,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] g.relationshipLabel > text,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] .relationshipLabel text,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] .relationshipLabel tspan,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] g.relationshipLabel > text {
      fill: var(--cgpt-mermaid-edge-label-fg) !important;
    }

    .${RENDER_CLASS} svg.erDiagram .relationshipLabel .label,
    .${RENDER_CLASS} svg.erDiagram g.relationshipLabel .label,
    .${RENDER_CLASS} svg.erDiagram text.label,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] .relationshipLabel .label,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] g.relationshipLabel .label,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] text.label,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] .relationshipLabel .label,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] g.relationshipLabel .label,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] text.label {
      fill: var(--cgpt-mermaid-edge-label-fg) !important;
      color: var(--cgpt-mermaid-edge-label-fg) !important;
    }

    .${RENDER_CLASS} svg.erDiagram .relationshipLabel foreignObject,
    .${RENDER_CLASS} svg.erDiagram .relationshipLabel foreignObject *,
    .${RENDER_CLASS} svg.erDiagram g.relationshipLabel foreignObject,
    .${RENDER_CLASS} svg.erDiagram g.relationshipLabel foreignObject *,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] .relationshipLabel foreignObject,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] .relationshipLabel foreignObject *,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] g.relationshipLabel foreignObject,
    .${RENDER_CLASS} svg[aria-roledescription="er" i] g.relationshipLabel foreignObject *,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] .relationshipLabel foreignObject,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] .relationshipLabel foreignObject *,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] g.relationshipLabel foreignObject,
    .${RENDER_CLASS} svg[aria-roledescription="erdiagram" i] g.relationshipLabel foreignObject * {
      color: var(--cgpt-mermaid-edge-label-fg) !important;
      text-shadow: none !important;
    }

    .${RENDER_CLASS} svg .edgeLabel foreignObject,
    .${RENDER_CLASS} svg .edgeLabel foreignObject *,
    .${RENDER_CLASS} svg foreignObject.edgeLabel,
    .${RENDER_CLASS} svg foreignObject.edgeLabel * {
      color: var(--cgpt-mermaid-edge-label-fg) !important;
      text-shadow: none !important;
    }

    .${RENDER_CLASS} svg text,
    .${RENDER_CLASS} svg tspan,
    .${RENDER_CLASS} svg foreignObject {
      font-family: ${MERMAID_FONT_FAMILY} !important;
    }

    .${ERROR_CLASS} {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      color: var(--cgpt-mermaid-error);
      font-size: 12px;
      line-height: 1.5;
    }
  `;

  document.head.appendChild(style);
}
