// Isolated-world bridge for the user preference. MAIN-world page code cannot use
// chrome.storage directly, so this script forwards only changes to that world.
(() => {
    const KEY = 'k12PrivacyGuardEnabled';
    const postMode = enabled => {
        window.postMessage({ type: 'k12-display-mode', guarded: enabled !== false }, location.origin);
    };

    chrome.storage.local.get({ [KEY]: true }).then(settings => {
        if (settings[KEY] === false) {
            postMode(false);
        }
    }).catch(() => {});

    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local' && changes[KEY]) {
            postMode(changes[KEY].newValue !== false);
        }
    });
})();
