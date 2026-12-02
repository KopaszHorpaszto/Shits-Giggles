const fileMenuButton = document.querySelector("#file-menu-button");
const fileMenu = document.querySelector("#file-menu");
const viewMenuButton = document.querySelector("#view-menu-button");
const viewMenu = document.querySelector("#view-menu");
const toast = document.querySelector("#toast");
const fileMenuWrap = fileMenuButton.closest(".menu-wrap");
const viewMenuWrap = viewMenuButton.closest(".menu-wrap");
const workspace = document.querySelector("#workspace");
const welcomeCard = document.querySelector(".welcome-card");
const gameFrame = document.querySelector("#game-frame");
const openGameButton = document.querySelector("#open-game-button");
const fullscreenExitButton = document.querySelector("#fullscreen-exit");
const closeGameMenuItem = document.querySelector('[data-action="close-game"]');
const reloadGameMenuItem = document.querySelector("#reload-game-menu-item");
let toastTimer;
let activeGameToken;
let activeGameUrl;
let dragDepth = 0;

function setMenuOpen(button, menu, open) {
  menu.hidden = !open;
  button.setAttribute("aria-expanded", String(open));
  button.classList.toggle("is-active", open);
}

function closeMenus() {
  setMenuOpen(fileMenuButton, fileMenu, false);
  setMenuOpen(viewMenuButton, viewMenu, false);
}

function showToast(message) {
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 2800);
}

function showGame(game) {
  if (game.status !== "opened") return;
  activeGameToken = game.token;
  activeGameUrl = game.url;
  gameFrame.hidden = false;
  welcomeCard.hidden = true;
  closeGameMenuItem.hidden = false;
  reloadGameMenuItem.disabled = false;
  document.title = `${game.title} — S&G`;
  gameFrame.src = game.url;
}

async function openGameFromPicker() {
  openGameButton.disabled = true;
  try {
    showGame(await window.desktop.openGamePicker());
  } catch (error) {
    showToast(`Could not open the game: ${error.message}`);
  } finally {
    openGameButton.disabled = false;
  }
}

async function closeGame() {
  activeGameToken = undefined;
  activeGameUrl = undefined;
  gameFrame.hidden = true;
  gameFrame.src = "about:blank";
  welcomeCard.hidden = false;
  closeGameMenuItem.hidden = true;
  reloadGameMenuItem.disabled = true;
  document.title = "S&G";

  try {
    await window.desktop.closeGame();
  } catch (error) {
    showToast(`Could not close the game cleanly: ${error.message}`);
  }
}

fileMenuButton.addEventListener("click", () => {
  const shouldOpen = fileMenu.hidden;
  closeMenus();
  if (shouldOpen) setMenuOpen(fileMenuButton, fileMenu, true);
});

viewMenuButton.addEventListener("click", () => {
  const shouldOpen = viewMenu.hidden;
  closeMenus();
  if (shouldOpen) setMenuOpen(viewMenuButton, viewMenu, true);
});

fileMenuWrap.addEventListener("mouseenter", () => {
  if (!fileMenu.hidden) fileMenuButton.classList.add("is-active");
});

fileMenuWrap.addEventListener("mouseleave", () => {
  if (fileMenu.hidden) fileMenuButton.classList.remove("is-active");
});

viewMenuWrap.addEventListener("mouseenter", () => {
  if (!viewMenu.hidden) viewMenuButton.classList.add("is-active");
});

viewMenuWrap.addEventListener("mouseleave", () => {
  if (viewMenu.hidden) viewMenuButton.classList.remove("is-active");
});

document.addEventListener("pointerdown", (event) => {
  if (!fileMenuWrap.contains(event.target) && !viewMenuWrap.contains(event.target)) {
    closeMenus();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (fileMenu.hidden && viewMenu.hidden) return;
    const activeButton = viewMenu.hidden ? fileMenuButton : viewMenuButton;
    closeMenus();
    activeButton.focus();
  }
});

fileMenu.addEventListener("click", (event) => {
  const item = event.target.closest("[data-action]");
  if (!item) return;

  closeMenus();
  if (item.dataset.action === "exit") {
    window.desktop.close();
  } else if (item.dataset.action === "compress") {
    window.desktop.openCompressor();
  } else if (item.dataset.action === "open") {
    openGameFromPicker();
  } else if (item.dataset.action === "reload" && activeGameUrl) {
    gameFrame.src = activeGameUrl;
  } else if (item.dataset.action === "close-game") {
    closeGame();
  } else {
    showToast("Settings will be available in a future update.");
  }
});

viewMenu.addEventListener("click", (event) => {
  const item = event.target.closest("[data-action]");
  if (!item) return;

  closeMenus();
  if (item.dataset.action === "fullscreen") {
    window.desktop.toggleFullscreen();
  }
});

document.querySelector("#minimize-button").addEventListener("click", () => {
  window.desktop.minimize();
});

const maximizeButton = document.querySelector("#maximize-button");
maximizeButton.addEventListener("click", () => {
  window.desktop.toggleMaximize();
});

window.desktop.onMaximized((maximized) => {
  document.body.classList.toggle("is-maximized", maximized);
  maximizeButton.setAttribute("aria-label", maximized ? "Restore" : "Maximize");
});

document.querySelector("#close-button").addEventListener("click", () => {
  window.desktop.close();
});

fullscreenExitButton.addEventListener("click", () => {
  window.desktop.exitFullscreen();
});

openGameButton.addEventListener("click", openGameFromPicker);

gameFrame.addEventListener("load", () => {
  if (!activeGameToken) return;
  gameFrame.focus();
  window.desktop.gameLoaded(activeGameToken);
});

window.addEventListener("message", (event) => {
  if (
    event.source === gameFrame.contentWindow &&
    event.data?.type === "sg:exit"
  ) {
    window.desktop.close();
  }
});

function isFileDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes("Files");
}

document.addEventListener("dragenter", (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  dragDepth += 1;
  workspace.classList.add("is-file-dragging");
});

document.addEventListener("dragover", (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
});

document.addEventListener("dragleave", (event) => {
  if (!isFileDrag(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) workspace.classList.remove("is-file-dragging");
});

document.addEventListener("drop", async (event) => {
  if (!isFileDrag(event)) return;
  event.preventDefault();
  dragDepth = 0;
  workspace.classList.remove("is-file-dragging");

  const gameFile = Array.from(event.dataTransfer.files).find((file) =>
    file.name.toLowerCase().endsWith(".sg"),
  );
  if (!gameFile) {
    showToast("Drop a .sg game bundle to open it.");
    return;
  }

  try {
    showGame(await window.desktop.openDroppedGame(gameFile));
  } catch (error) {
    showToast(`Could not open the game: ${error.message}`);
  }
});

window.desktop.onFullscreen((fullscreen) => {
  document.body.classList.toggle("is-fullscreen", fullscreen);
  fullscreenExitButton.hidden = !fullscreen;
});