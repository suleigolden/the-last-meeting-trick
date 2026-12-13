// Service worker: forwards browser-wide shortcuts and toolbar clicks to the Meet tab.
async function send(tabId, command) {
  if (!tabId) return;
  try { await chrome.tabs.sendMessage(tabId, { ghostframe: command }); } catch (_) { /* not a Meet tab */ }
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  let id = tab && tab.id;
  if (!id) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    id = active && active.id;
  }
  send(id, command);
});

chrome.action.onClicked.addListener((tab) => send(tab.id, 'open-panel'));
