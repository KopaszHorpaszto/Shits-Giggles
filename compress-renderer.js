const uploadButton = document.querySelector("#upload-folder");
const status = document.querySelector("#compress-status");

document.querySelector("#compress-close").addEventListener("click", () => {
  window.desktop.close();
});

window.desktop.onCompressionProgress(({ completed, total, fileName }) => {
  status.textContent = `Compressing ${completed} of ${total}: ${fileName}`;
});

uploadButton.addEventListener("click", async () => {
  uploadButton.disabled = true;
  status.textContent = "Choose a game folder...";

  try {
    const result = await window.desktop.compressFolder();
    if (result.status === "complete") {
      status.textContent = `Saved ${result.fileName}.`;
    } else {
      status.textContent = "Compression cancelled.";
    }
  } catch (error) {
    status.textContent = `Could not create the .sg file: ${error.message}`;
  } finally {
    uploadButton.disabled = false;
  }
});
