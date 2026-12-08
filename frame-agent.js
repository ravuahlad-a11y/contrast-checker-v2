// frame-agent.js (v4.0.11)
// Loaded as a content script in every frame (all_frames: true), including cross-origin
// iframes. The popup asks each frame to scan itself by message, and the frame replies
// with its results. The scanner itself is loaded from scanner.js in the same frame.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'contrastScanFrame') return false;
  if (typeof window.__contrastScan !== 'function') {
    sendResponse({ error: 'scanner not loaded in this frame' });
    return false;
  }
  Promise.resolve(window.__contrastScan())
    .then(result => sendResponse({ result }))
    .catch(err => sendResponse({ error: String((err && err.message) || err) }));
  return true; // keep the message channel open for the async reply
});
