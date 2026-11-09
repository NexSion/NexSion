// Popup: save the current tab to NexSion, or open NexSion.
// The status line now tells the truth — it only says "Saved ✓" when the
// background worker confirmed the save (it used to print it unconditionally,
// even when the tab couldn't be saved or the worker threw).
const saveBtn = document.getElementById("saveBtn");
const statusEl = document.getElementById("status");

saveBtn.addEventListener("click", () => {
  saveBtn.disabled = true;
  statusEl.textContent = "Saving…";
  chrome.runtime.sendMessage({
    type: "quick-save"
  }, response => {
    saveBtn.disabled = false;
    if (chrome.runtime.lastError || !response) {
      statusEl.textContent = "Couldn't reach NexSion — try again.";
      return;
    }
    if (!response.ok) {
      statusEl.textContent = response.error || "Couldn't save this page.";
      return;
    }
    statusEl.textContent = response.duplicate ? "Already saved ✓" : "Saved ✓";
    setTimeout(() => window.close(), 700);
  });
});

document.getElementById("openAppBtn").addEventListener("click", () => {
  chrome.tabs.create({
    url: "chrome://newtab"
  });
  window.close();
});
