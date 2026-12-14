// Isolated-world relay: extension shortcuts / toolbar clicks → main-world engine.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && typeof msg.lastTrick === 'string') {
    window.postMessage({ __lastTrickCmd: msg.lastTrick }, location.origin);
  }
});
