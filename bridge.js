// Isolated-world relay: extension shortcuts / toolbar clicks → main-world engine.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && typeof msg.ghostframe === 'string') {
    window.postMessage({ __ghostframeCmd: msg.ghostframe }, location.origin);
  }
});
