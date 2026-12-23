// The toolbar icon opens the harness in its own window (or focuses it), so the
// test pages can take the main browser window while results stay visible.
let harnessWindowId = null;

chrome.action.onClicked.addListener(async () => {
  if (harnessWindowId !== null) {
    try {
      await chrome.windows.update(harnessWindowId, { focused: true });
      return;
    } catch (e) {
      harnessWindowId = null;
    }
  }
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL('harness.html'),
    type: 'popup',
    width: 1040,
    height: 860,
  });
  harnessWindowId = win.id;
});

chrome.windows.onRemoved.addListener((id) => {
  if (id === harnessWindowId) harnessWindowId = null;
});
