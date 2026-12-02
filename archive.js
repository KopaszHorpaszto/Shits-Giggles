const fs = require("node:fs");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { createDeflateRaw } = require("node:zlib");
const { once } = require("node:events");
const yauzl = require("yauzl");

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const MAX_EXTRACTED_FILE_SIZE = 512 * 1024 * 1024;
const MAX_EXTRACTED_TOTAL_SIZE = 2 * 1024 * 1024 * 1024;
const UTF8_DESCRIPTOR_FLAGS = 0x0808;
const CRC_TABLE = new Uint32Array(256);

for (let index = 0; index < CRC_TABLE.length; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

async function collectFiles(directory, relativeDirectory = "") {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));

  const files = [];
  for (const entry of entries) {
    const absolutePath = path.join(directory, entry.name);
    const relativePath = relativeDirectory
      ? path.posix.join(relativeDirectory, entry.name)
      : entry.name;

    if (entry.isDirectory()) {
      files.push(...(await collectFiles(absolutePath, relativePath)));
    } else if (entry.isFile()) {
      files.push({ absolutePath, relativePath });
    } else {
      throw new Error(`Unsupported file type in game folder: ${relativePath}`);
    }
  }

  return files;
}

async function validateGameFolder(directory) {
  const propertiesPath = path.join(directory, "Properties.json");
  let properties;

  try {
    properties = JSON.parse(await fs.promises.readFile(propertiesPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("The selected folder must contain a root-level Properties.json.");
    }
    if (error instanceof SyntaxError) {
      throw new Error(`Properties.json is not valid JSON: ${error.message}`);
    }
    throw error;
  }

  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    throw new Error("Properties.json must contain a JSON object.");
  }
  if (
    typeof properties.gameId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(properties.gameId)
  ) {
    throw new Error("Properties.json must contain a valid gameId.");
  }
  if (typeof properties.displayName !== "string" || !properties.displayName.trim()) {
    throw new Error("Properties.json must contain a displayName.");
  }
  if (typeof properties.version !== "string" || !properties.version.trim()) {
    throw new Error("Properties.json must contain a version.");
  }
  if (!properties.launch || properties.launch.type !== "browser") {
    throw new Error('Properties.json launch.type must be "browser".');
  }

  const entryPoint = properties.launch.entryPoint;
  if (
    typeof entryPoint !== "string" ||
    !entryPoint.trim() ||
    path.posix.isAbsolute(entryPoint) ||
    path.win32.isAbsolute(entryPoint)
  ) {
    throw new Error("Properties.json launch.entryPoint must be a relative file path.");
  }

  const entryPointParts = entryPoint.split(/[\\/]/);
  if (entryPointParts.some((part) => part === "..")) {
    throw new Error("Properties.json launch.entryPoint cannot leave the game folder.");
  }
  const normalizedEntryPoint = entryPointParts
    .filter((part) => part && part !== ".")
    .join("/");
  if (!normalizedEntryPoint) {
    throw new Error("Properties.json launch.entryPoint must name a file.");
  }

  const files = await collectFiles(directory);
  if (!files.some((file) => file.relativePath === "Properties.json")) {
    throw new Error("Properties.json must be a regular file at the folder root.");
  }
  if (!files.some((file) => file.relativePath === normalizedEntryPoint)) {
    throw new Error(
      `The launch entry point "${normalizedEntryPoint}" does not exist in the game folder.`,
    );
  }
  if (files.length > UINT16_MAX) {
    throw new Error("This folder contains too many files for the .sg archive format.");
  }

  return { properties, files };
}

async function resolveGameFile(directory, relativePath) {
  const root = path.resolve(directory);
  if (
    typeof relativePath !== "string" ||
    !relativePath ||
    path.posix.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    relativePath.includes("\\") ||
    relativePath.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    const error = new Error(`The requested game path is unsafe: ${relativePath}`);
    error.code = "ERR_UNSAFE_GAME_PATH";
    throw error;
  }

  const candidates = [
    path.resolve(root, ...relativePath.split("/")),
  ];
  const spritePath = relativePath.match(/^assets\/textures\/sprites\/(.+)$/i);
  if (spritePath) {
    candidates.push(path.resolve(root, "sprites", ...spritePath[1].split("/")));
  }

  for (const candidate of candidates) {
    const relative = path.relative(root, candidate);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      const error = new Error(`The requested game path is outside the game folder: ${relativePath}`);
      error.code = "ERR_UNSAFE_GAME_PATH";
      throw error;
    }

    try {
      const fileStat = await fs.promises.stat(candidate);
      if (fileStat.isFile()) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
  }

  const error = new Error(`Game file not found: ${relativePath}`);
  error.code = "ENOENT";
  throw error;
}

function createCrcTransform() {
  let crc = 0xffffffff;
  let size = 0;
  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      for (const byte of chunk) {
        crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
      }
      size += chunk.length;
      callback(null, chunk);
    },
  });

  return {
    transform,
    get checksum() {
      return (crc ^ 0xffffffff) >>> 0;
    },
    get size() {
      return size;
    },
  };
}

function getDosTimestamp(date) {
  const time =
    (date.getHours() << 11) |
    (date.getMinutes() << 5) |
    Math.floor(date.getSeconds() / 2);
  const day = Math.max(1, date.getDate());
  const dosDate =
    ((Math.max(1980, date.getFullYear()) - 1980) << 9) |
    ((date.getMonth() + 1) << 5) |
    day;

  return { time, date: dosDate & UINT16_MAX };
}

function createLocalHeader(name, timestamp) {
  const header = Buffer.alloc(30 + name.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(UTF8_DESCRIPTOR_FLAGS, 6);
  header.writeUInt16LE(8, 8);
  header.writeUInt16LE(timestamp.time, 10);
  header.writeUInt16LE(timestamp.date, 12);
  header.writeUInt16LE(0, 14);
  header.writeUInt32LE(0, 18);
  header.writeUInt32LE(0, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28);
  name.copy(header, 30);
  return header;
}

function createDataDescriptor(checksum, compressedSize, uncompressedSize) {
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(checksum, 4);
  descriptor.writeUInt32LE(compressedSize, 8);
  descriptor.writeUInt32LE(uncompressedSize, 12);
  return descriptor;
}

function createCentralHeader(file, timestamp) {
  const header = Buffer.alloc(46 + file.name.length);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(UTF8_DESCRIPTOR_FLAGS, 8);
  header.writeUInt16LE(8, 10);
  header.writeUInt16LE(timestamp.time, 12);
  header.writeUInt16LE(timestamp.date, 14);
  header.writeUInt32LE(file.checksum, 16);
  header.writeUInt32LE(file.compressedSize, 20);
  header.writeUInt32LE(file.uncompressedSize, 24);
  header.writeUInt16LE(file.name.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(file.offset, 42);
  file.name.copy(header, 46);
  return header;
}

async function writeChunk(output, chunk) {
  if (!output.write(chunk)) await once(output, "drain");
}

async function createSgArchive(files, destination, onProgress = () => {}) {
  if (files.length > UINT16_MAX) {
    throw new Error("This folder contains too many files for the .sg archive format.");
  }

  const output = fs.createWriteStream(destination);
  const finished = new Promise((resolve, reject) => {
    output.once("finish", resolve);
    output.once("error", reject);
  });
  const centralDirectory = [];
  let offset = 0;

  try {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const name = Buffer.from(file.relativePath.replace(/\\/g, "/"), "utf8");
      if (name.length > UINT16_MAX) {
        throw new Error(`A file path is too long to store: ${file.relativePath}`);
      }

      const timestamp = getDosTimestamp(new Date());
      const localHeader = createLocalHeader(name, timestamp);
      const centralEntry = { name, offset, timestamp };
      await writeChunk(output, localHeader);
      offset += localHeader.length;

      const crc = createCrcTransform();
      const compressor = createDeflateRaw({ level: 6 });
      const compression = pipeline(
        fs.createReadStream(file.absolutePath),
        crc.transform,
        compressor,
      );
      let compressedSize = 0;

      try {
        for await (const chunk of compressor) {
          compressedSize += chunk.length;
          if (compressedSize > UINT32_MAX || offset + compressedSize > UINT32_MAX) {
            throw new Error("The selected folder exceeds the .sg archive size limit (4 GB).");
          }
          await writeChunk(output, chunk);
        }
        await compression;
      } catch (error) {
        await compression.catch(() => {});
        throw error;
      }

      const uncompressedSize = crc.size;
      if (uncompressedSize > UINT32_MAX) {
        throw new Error("A file exceeds the .sg archive size limit (4 GB).");
      }

      const descriptor = createDataDescriptor(
        crc.checksum,
        compressedSize,
        uncompressedSize,
      );
      await writeChunk(output, descriptor);
      offset += compressedSize + descriptor.length;

      Object.assign(centralEntry, {
        checksum: crc.checksum,
        compressedSize,
        uncompressedSize,
      });
      centralDirectory.push(centralEntry);
      onProgress({ completed: index + 1, total: files.length, fileName: file.relativePath });
    }

    const directoryOffset = offset;
    let directorySize = 0;
    for (const entry of centralDirectory) {
      const header = createCentralHeader(entry, entry.timestamp);
      await writeChunk(output, header);
      directorySize += header.length;
      offset += header.length;
    }

    if (directorySize > UINT32_MAX || directoryOffset > UINT32_MAX) {
      throw new Error("The selected folder exceeds the .sg archive size limit (4 GB).");
    }

    const endRecord = Buffer.alloc(22);
    endRecord.writeUInt32LE(0x06054b50, 0);
    endRecord.writeUInt16LE(0, 4);
    endRecord.writeUInt16LE(0, 6);
    endRecord.writeUInt16LE(centralDirectory.length, 8);
    endRecord.writeUInt16LE(centralDirectory.length, 10);
    endRecord.writeUInt32LE(directorySize, 12);
    endRecord.writeUInt32LE(directoryOffset, 16);
    endRecord.writeUInt16LE(0, 20);
    await writeChunk(output, endRecord);
    output.end();
    await finished;
  } catch (error) {
    output.destroy();
    await finished.catch(() => {});
    try {
      await fs.promises.unlink(destination);
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") {
        throw new Error(
          `${error.message} The incomplete archive could not be removed: ${cleanupError.message}`,
        );
      }
    }
    throw error;
  }
}

function openZipEntry(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(error);
      } else {
        resolve(stream);
      }
    });
  });
}

function getSafeEntryPath(root, entry, isDirectory) {
  const name = isDirectory ? entry.fileName.slice(0, -1) : entry.fileName;
  const parts = name.split("/");
  const reservedName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

  if (
    !name ||
    name.includes("\\") ||
    path.posix.isAbsolute(name) ||
    path.win32.isAbsolute(name) ||
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        part.includes(":") ||
        part.includes("\0") ||
        /[. ]$/.test(part) ||
        reservedName.test(part),
    )
  ) {
    throw new Error(`The .sg archive contains an unsafe path: ${entry.fileName}`);
  }

  const destination = path.resolve(root, ...parts);
  const relative = path.relative(root, destination);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`The .sg archive contains an unsafe path: ${entry.fileName}`);
  }
  return { destination, isDirectory };
}

async function extractSgArchive(archivePath, destinationDirectory) {
  const root = path.resolve(destinationDirectory);
  await fs.promises.mkdir(root, { recursive: true });
  const rootStat = await fs.promises.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("The .sg extraction target must be a regular directory.");
  }
  if ((await fs.promises.readdir(root)).length > 0) {
    throw new Error("The .sg extraction target must be empty.");
  }

  const zipfile = await new Promise((resolve, reject) => {
    yauzl.open(
      archivePath,
      {
        lazyEntries: true,
        autoClose: true,
        decodeStrings: true,
        validateEntrySizes: true,
      },
      (error, openedZip) => {
        if (error) reject(error);
        else resolve(openedZip);
      },
    );
  });

  return new Promise((resolve, reject) => {
    const seenPaths = new Set();
    let entryCount = 0;
    let fileCount = 0;
    let extractedBytes = 0;
    let settled = false;

    function fail(error) {
      if (settled) return;
      settled = true;
      zipfile.close();
      reject(error);
    }

    async function extractEntry(entry) {
      entryCount += 1;
      if (entryCount > UINT16_MAX) {
        throw new Error("The .sg archive contains too many entries.");
      }
      if (entry.generalPurposeBitFlag & 1) {
        throw new Error("Encrypted .sg archives are not supported.");
      }
      if (![0, 8].includes(entry.compressionMethod)) {
        throw new Error(`Unsupported compression method in .sg entry: ${entry.fileName}`);
      }

      const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
      const fileType = unixMode & 0xf000;
      const dosAttributes = entry.externalFileAttributes & 0xff;
      if (fileType === 0xa000) {
        throw new Error(`Symbolic links are not allowed in .sg archives: ${entry.fileName}`);
      }
      if (fileType && fileType !== 0x8000 && fileType !== 0x4000) {
        throw new Error(`Unsupported file type in .sg archive: ${entry.fileName}`);
      }

      const isDirectory =
        entry.fileName.endsWith("/") || fileType === 0x4000 || Boolean(dosAttributes & 0x10);
      const { destination } = getSafeEntryPath(root, entry, isDirectory);
      const normalizedName = path.relative(root, destination).toLowerCase();
      if (seenPaths.has(normalizedName)) {
        throw new Error(`The .sg archive contains a duplicate path: ${entry.fileName}`);
      }
      seenPaths.add(normalizedName);

      if (isDirectory || fileType === 0x4000) {
        if (entry.uncompressedSize !== 0) {
          throw new Error(`Invalid directory entry in .sg archive: ${entry.fileName}`);
        }
        await fs.promises.mkdir(destination, { recursive: true });
        return;
      }

      fileCount += 1;
      if (fileCount > UINT16_MAX) {
        throw new Error("The .sg archive contains too many files.");
      }
      if (entry.uncompressedSize > MAX_EXTRACTED_FILE_SIZE) {
        throw new Error(`A file in the .sg archive exceeds the 512 MB limit: ${entry.fileName}`);
      }
      if (extractedBytes + entry.uncompressedSize > MAX_EXTRACTED_TOTAL_SIZE) {
        throw new Error("The .sg archive exceeds the 2 GB extracted-size limit.");
      }

      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      let fileSize = 0;
      let checksum = 0xffffffff;
      const sizeLimiter = new Transform({
        transform(chunk, _encoding, callback) {
          fileSize += chunk.length;
          extractedBytes += chunk.length;
          for (const byte of chunk) {
            checksum = CRC_TABLE[(checksum ^ byte) & 0xff] ^ (checksum >>> 8);
          }
          if (
            fileSize > MAX_EXTRACTED_FILE_SIZE ||
            extractedBytes > MAX_EXTRACTED_TOTAL_SIZE
          ) {
            callback(new Error("The .sg archive exceeds the extraction size limit."));
          } else {
            callback(null, chunk);
          }
        },
      });

      await pipeline(
        await openZipEntry(zipfile, entry),
        sizeLimiter,
        fs.createWriteStream(destination, { flags: "wx", mode: 0o600 }),
      );
      if (fileSize !== entry.uncompressedSize) {
        throw new Error(`The .sg archive entry has an invalid size: ${entry.fileName}`);
      }
      if (((checksum ^ 0xffffffff) >>> 0) !== entry.crc32) {
        throw new Error(`The .sg archive entry failed its integrity check: ${entry.fileName}`);
      }
    }

    zipfile.on("error", fail);
    zipfile.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ entryCount, fileCount, extractedBytes });
    });
    zipfile.on("entry", (entry) => {
      extractEntry(entry)
        .then(() => {
          if (!settled) zipfile.readEntry();
        })
        .catch(fail);
    });
    zipfile.readEntry();
  });
}

module.exports = {
  createSgArchive,
  extractSgArchive,
  resolveGameFile,
  validateGameFolder,
};
