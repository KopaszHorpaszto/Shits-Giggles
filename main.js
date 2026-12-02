const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  net,
  protocol,
} = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createHash, randomUUID } = require("node:crypto");
const {
  createSgArchive,
  extractSgArchive,
  resolveGameFile,
  validateGameFolder,
} = require("./archive");

let compressorWindow;
let mainWindow;
let activeGameToken;
const gameSessions = new Map();
const gameOrigins = new Map();
const GAME_MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wav": "audio/wav",
  ".webp": "image/webp",
};

protocol.registerSchemesAsPrivileged([
  {
    scheme: "sgame",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

function createWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1080,
    minHeight: 720,
    frame: false,
    icon: path.join(__dirname, "icon.ico"),
    backgroundColor: "#171717",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;

  window.loadFile(path.join(__dirname, "index.html"));

  window.on("maximize", () => window.webContents.send("window:maximized", true));
  window.on("unmaximize", () => window.webContents.send("window:maximized", false));
  window.on("enter-full-screen", () => window.webContents.send("window:fullscreen", true));
  window.on("leave-full-screen", () => window.webContents.send("window:fullscreen", false));
  window.webContents.on("before-input-event", (event, input) => {
    if (input.type === "keyDown" && input.key === "F11") {
      event.preventDefault();
      window.setFullScreen(!window.isFullScreen());
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
  });
}

function openCompressor(parent) {
  if (compressorWindow && !compressorWindow.isDestroyed()) {
    compressorWindow.focus();
    return;
  }

  compressorWindow = new BrowserWindow({
    width: 580,
    height: 390,
    minWidth: 480,
    minHeight: 340,
    resizable: false,
    parent,
    modal: true,
    frame: false,
    icon: path.join(__dirname, "icon.ico"),
    backgroundColor: "#171717",
    title: "Compressing",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  compressorWindow.on("closed", () => {
    compressorWindow = null;
  });
  compressorWindow.loadFile(path.join(__dirname, "compress.html"));
}

function getWindow(event) {
  return BrowserWindow.fromWebContents(event.sender);
}

function getMainWindow(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error("This action is only available from the main client window.");
  }
  return mainWindow;
}

function registerGameProtocol() {
  protocol.handle("sgame", async (request) => {
    const url = new URL(request.url);

    let relativePath;
    try {
      relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    } catch {
      return new Response("Invalid game path.", { status: 400 });
    }

    if (!relativePath || relativePath.includes("\\")) {
      return new Response("Invalid game path.", { status: 400 });
    }

    const pathParts = relativePath.split("/");
    const tokenSession = gameSessions.get(pathParts[0]);
    const session =
      tokenSession && tokenSession.originKey === url.hostname
        ? tokenSession
        : gameOrigins.get(url.hostname);
    if (!session) return new Response("Game session not found.", { status: 404 });
    if (tokenSession === session) pathParts.shift();
    relativePath = pathParts.join("/");
    if (!relativePath) return new Response("Invalid game path.", { status: 400 });

    try {
      const filePath = await resolveGameFile(session.root, relativePath);
      const response = await net.fetch(pathToFileURL(filePath).href);
      const headers = new Headers(response.headers);
      const extension = path.extname(filePath).toLowerCase();
      const status = response.status >= 200 ? response.status : 200;
      const mimeType = GAME_MIME_TYPES[extension];
      if (mimeType) headers.set("content-type", mimeType);

      if (extension !== ".html") {
        return new Response(response.body, {
          status,
          statusText: response.statusText,
          headers,
        });
      }

      const html = await response.text();
      const bridge = [
        "<style>*{user-select:none!important;-webkit-user-select:none!important;cursor:default}</style>",
        '<script>window.close=()=>window.parent.postMessage({type:"sg:exit"},"*");</script>',
      ].join("");
      const headEnd = html.search(/<\/head\s*>/i);
      const bridgedHtml =
        headEnd === -1
          ? `${bridge}${html}`
          : `${html.slice(0, headEnd)}${bridge}${html.slice(headEnd)}`;
      headers.delete("content-length");
      headers.delete("content-encoding");
      headers.delete("etag");
      return new Response(bridgedHtml, {
        status,
        statusText: response.statusText,
        headers,
      });
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ERR_FILE_NOT_FOUND") {
        return new Response("Game file not found.", { status: 404 });
      }
      if (error.code === "ERR_UNSAFE_GAME_PATH") {
        return new Response("Invalid game path.", { status: 403 });
      }
      throw error;
    }
  });
}

function readLaunchArguments(properties) {
  const args = properties.arguments === undefined ? [] : properties.arguments;
  if (
    !Array.isArray(args) ||
    args.length > 32 ||
    args.some((argument) => typeof argument !== "string" || argument.length > 256)
  ) {
    throw new Error("Properties.json arguments must be an array of short strings.");
  }
  return args;
}

async function openGameArchive(window, filePath) {
  if (typeof filePath !== "string" || path.extname(filePath).toLowerCase() !== ".sg") {
    throw new Error("Choose a .sg game bundle.");
  }

  const fileStat = await fs.stat(filePath);
  if (!fileStat.isFile()) throw new Error("The selected .sg path is not a file.");

  const extractionRoot = await fs.mkdtemp(path.join(app.getPath("temp"), "sg-game-"));
  try {
    await extractSgArchive(filePath, extractionRoot);
    const game = await validateGameFolder(extractionRoot);
    const launchArguments = readLaunchArguments(game.properties);
    const entryPoint = game.properties.launch.entryPoint
      .split(/[\\/]/)
      .map(encodeURIComponent)
      .join("/");
    const token = randomUUID();
    const originKey = createHash("sha256")
      .update(game.properties.gameId)
      .digest("hex");
    const url = new URL(`${token}/${entryPoint}`, `sgame://${originKey}/`);
    launchArguments.forEach((argument) => url.searchParams.append("sg-arg", argument));
    const fullscreen = launchArguments.some((argument) =>
      ["-fullscreen", "--fullscreen"].includes(argument.toLowerCase()),
    );

    window.setFullScreen(fullscreen);
    const session = {
      root: extractionRoot,
      properties: game.properties,
      fullscreen,
      originKey,
    };
    gameSessions.set(token, session);
    gameOrigins.set(originKey, session);

    return {
      status: "opened",
      token,
      title: game.properties.displayName,
      url: url.href,
    };
  } catch (error) {
    try {
      await fs.rm(extractionRoot, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new Error(
        `${error.message} The extracted temporary files could not be removed: ${cleanupError.message}`,
      );
    }
    throw error;
  }
}

async function removeGameSession(token) {
  const session = gameSessions.get(token);
  if (!session) return;
  gameSessions.delete(token);
  if (gameOrigins.get(session.originKey) === session) {
    gameOrigins.delete(session.originKey);
  }
  await fs.rm(session.root, { recursive: true, force: true });
}

ipcMain.on("compressor:open", (event) => openCompressor(getWindow(event)));
ipcMain.on("window:minimize", (event) => getWindow(event)?.minimize());
ipcMain.on("window:toggle-maximize", (event) => {
  const window = getWindow(event);
  if (!window) return;

  if (window.isMaximized()) {
    window.unmaximize();
  } else {
    window.maximize();
  }
});
ipcMain.on("window:exit-fullscreen", (event) => {
  const window = getMainWindow(event);
  window.setFullScreen(false);
});
ipcMain.on("window:toggle-fullscreen", (event) => {
  const window = getMainWindow(event);
  window.setFullScreen(!window.isFullScreen());
});
ipcMain.on("window:close", (event) => getWindow(event)?.close());

ipcMain.handle("compressor:run", async (event) => {
  const window = getWindow(event);
  if (!window || window.isDestroyed()) {
    throw new Error("The compression window is no longer available.");
  }

  const folderSelection = await dialog.showOpenDialog(window, {
    title: "Choose a game folder",
    buttonLabel: "Use this folder",
    properties: ["openDirectory"],
  });
  if (folderSelection.canceled) return { status: "cancelled" };

  const game = await validateGameFolder(folderSelection.filePaths[0]);
  const saveSelection = await dialog.showSaveDialog(window, {
    title: "Save compressed game",
    buttonLabel: "Save .sg file",
    defaultPath: path.join(app.getPath("downloads"), `${game.properties.gameId}.sg`),
    filters: [{ name: "S&G game bundle", extensions: ["sg"] }],
  });
  if (saveSelection.canceled || !saveSelection.filePath) {
    return { status: "cancelled" };
  }

  const outputPath = saveSelection.filePath.toLowerCase().endsWith(".sg")
    ? saveSelection.filePath
    : `${saveSelection.filePath}.sg`;

  await createSgArchive(game.files, outputPath, (progress) => {
    if (!window.isDestroyed()) {
      window.webContents.send("compressor:progress", progress);
    }
  });

  return { status: "complete", fileName: path.basename(outputPath) };
});

ipcMain.handle("game:pick-file", async (event) => {
  const window = getMainWindow(event);
  const selection = await dialog.showOpenDialog(window, {
    title: "Open a game bundle",
    buttonLabel: "Open .sg file",
    defaultPath: app.getPath("downloads"),
    properties: ["openFile"],
    filters: [{ name: "S&G game bundle", extensions: ["sg"] }],
  });
  if (selection.canceled) return { status: "cancelled" };
  return openGameArchive(window, selection.filePaths[0]);
});

ipcMain.handle("game:open-dropped-file", (event, filePath) => {
  const window = getMainWindow(event);
  return openGameArchive(window, filePath);
});

ipcMain.on("game:activated", (event, token) => {
  getMainWindow(event);
  if (typeof token !== "string" || !gameSessions.has(token)) return;

  const previousToken = activeGameToken;
  activeGameToken = token;
  if (previousToken && previousToken !== token) {
    removeGameSession(previousToken).catch((error) => {
      console.error("Could not remove the previous game session:", error);
    });
  }
});

ipcMain.handle("game:close", async (event) => {
  const window = getMainWindow(event);
  window.setFullScreen(false);
  const tokens = [...gameSessions.keys()];
  activeGameToken = undefined;
  await Promise.all(tokens.map((token) => removeGameSession(token)));
  return { status: "closed" };
});

app.whenReady().then(() => {
  registerGameProtocol();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

let quittingForCleanup = false;
app.on("before-quit", (event) => {
  if (quittingForCleanup) return;
  event.preventDefault();
  quittingForCleanup = true;
  Promise.all(
    [...gameSessions.keys()].map((token) =>
      removeGameSession(token).catch((error) => {
        console.error("Could not remove extracted game files:", error);
      }),
    ),
  ).then(() => app.quit());
});