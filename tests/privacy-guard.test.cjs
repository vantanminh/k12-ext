const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class TestEventTarget {
    constructor() {
        this.listeners = new Map();
    }

    addEventListener(type, listener, options = {}) {
        const capture = options === true || options.capture === true;
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push({ listener, capture });
    }

    dispatchEvent(event) {
        event.target ||= this;
        const listeners = [...(this.listeners.get(event.type) || [])];
        for (const useCapture of [true, false]) {
            for (const entry of listeners) {
                if (event.immediatePropagationStopped) return true;
                if (entry.capture === useCapture) entry.listener.call(this, event);
            }
        }
        return true;
    }
}

class TestEvent {
    constructor(type, init = {}) {
        Object.assign(this, init);
        this.type = type;
        this.target = null;
        this.relatedTarget = null;
        this.immediatePropagationStopped = false;
        this.isTrusted = init.isTrusted !== false;
    }

    stopImmediatePropagation() {
        this.immediatePropagationStopped = true;
    }
}

function createHarness() {
    class DocumentMock extends TestEventTarget {}
    Object.defineProperty(DocumentMock.prototype, 'hidden', { configurable: true, get() { return true; } });
    Object.defineProperty(DocumentMock.prototype, 'visibilityState', { configurable: true, get() { return 'hidden'; } });
    Object.defineProperty(DocumentMock.prototype, 'fullscreenElement', { configurable: true, get() { return null; } });
    Object.defineProperty(DocumentMock.prototype, 'fullscreen', { configurable: true, get() { return false; } });
    DocumentMock.prototype.hasFocus = function hasFocus() { return false; };
    DocumentMock.prototype.exitFullscreen = function exitFullscreen() { return Promise.resolve(); };

    class ElementMock {}
    ElementMock.prototype.nodeType = 1;
    ElementMock.prototype.isConnected = true;
    ElementMock.prototype.requestFullscreen = function requestFullscreen() {
        this.nativeFullscreenRequested = true;
        return Promise.resolve();
    };

    class NavigatorMock {}
    NavigatorMock.prototype.sendBeacon = function sendBeacon() {
        this.beaconCount = (this.beaconCount || 0) + 1;
        return true;
    };

    const document = new DocumentMock();
    const navigator = new NavigatorMock();
    navigator.userActivation = { isActive: true };
    const window = new TestEventTarget();
    window.window = window;
    window.Element = ElementMock;
    const location = { origin: 'https://hcm.k12online.vn' };
    const posted = [];
    window.postMessage = () => {};
    window.document = document;
    window.location = location;
    window.navigator = navigator;

    const scope = {
        window,
        document,
        navigator,
        location
    };
    vm.createContext(scope);
    vm.runInContext(fs.readFileSync('chrome-extension/privacy-guard.js', 'utf8'), scope);

    function control(guarded) {
        window.dispatchEvent(new TestEvent('message', {
            source: window,
            origin: location.origin,
            data: { type: 'k12-display-mode', guarded }
        }));
    }

    return { window, document, navigator, ElementMock, control, scope };
}

test('visibility and focus APIs remain visible/focused while guarded', () => {
    const h = createHarness();
    assert.equal(h.document.hidden, false);
    assert.equal(h.document.visibilityState, 'visible');
    assert.equal(h.document.hasFocus(), true);
    h.control(false);
    assert.equal(h.document.hidden, true);
    assert.equal(h.document.visibilityState, 'hidden');
    assert.equal(h.document.hasFocus(), false);
});

test('tab, focus, viewport-leave and unload events are suppressed only while guarded', () => {
    const h = createHarness();
    const seen = [];
    h.document.addEventListener('visibilitychange', () => seen.push('visibility'));
    h.window.addEventListener('blur', () => seen.push('blur'));
    h.window.addEventListener('beforeunload', () => seen.push('beforeunload'));
    h.window.addEventListener('mouseout', () => seen.push('mouseout'));
    h.window.addEventListener('focus', () => seen.push('focus'));

    h.document.dispatchEvent(new TestEvent('visibilitychange'));
    h.window.dispatchEvent(new TestEvent('blur', { target: h.window }));
    h.window.dispatchEvent(new TestEvent('beforeunload'));
    h.window.dispatchEvent(new TestEvent('mouseout', { target: h.document.body || h.document, relatedTarget: null }));
    const inputLike = { nodeType: 1 };
    h.window.dispatchEvent(new TestEvent('blur', { target: inputLike, relatedTarget: null }));
    h.window.dispatchEvent(new TestEvent('focus', { target: inputLike, relatedTarget: null }));
    assert.deepEqual(seen, []);

    h.control(false);
    h.document.dispatchEvent(new TestEvent('visibilitychange'));
    h.window.dispatchEvent(new TestEvent('blur', { target: h.window }));
    h.window.dispatchEvent(new TestEvent('beforeunload'));
    h.window.dispatchEvent(new TestEvent('mouseout', { target: h.document.body || h.document, relatedTarget: null }));
    h.window.dispatchEvent(new TestEvent('blur', { target: inputLike, relatedTarget: null }));
    h.window.dispatchEvent(new TestEvent('focus', { target: inputLike, relatedTarget: null }));
    assert.deepEqual(seen, ['visibility', 'blur', 'beforeunload', 'mouseout', 'blur', 'focus']);
});

test('fullscreen requests are virtualized without invoking the native API', async () => {
    const h = createHarness();
    const element = new h.ElementMock();
    await element.requestFullscreen();
    assert.equal(element.nativeFullscreenRequested, undefined);
    assert.equal(h.document.fullscreenElement, element);
    assert.equal(h.document.fullscreen, true);
    element.isConnected = false;
    assert.equal(h.document.fullscreenElement, null);
    element.isConnected = true;
    await element.requestFullscreen();
    await h.document.exitFullscreen();
    assert.equal(h.document.fullscreenElement, null);
    assert.equal(h.document.fullscreen, false);

    delete element.nativeFullscreenRequested;
    h.navigator.userActivation.isActive = false;
    await element.requestFullscreen();
    assert.equal(element.nativeFullscreenRequested, true);

    delete element.nativeFullscreenRequested;
    h.navigator.userActivation.isActive = true;
    h.control(false);
    await element.requestFullscreen();
    assert.equal(element.nativeFullscreenRequested, true);
});

test('sendBeacon only pretends success during a real page-unload', () => {
    const h = createHarness();
    assert.equal(h.navigator.sendBeacon('/api/track', 'x'), true);
    assert.equal(h.navigator.beaconCount, 1);

    h.window.dispatchEvent(new TestEvent('beforeunload'));
    assert.equal(h.navigator.sendBeacon('/api/track', 'x'), true);
    assert.equal(h.navigator.beaconCount, 1);

    h.control(false);
    assert.equal(h.navigator.sendBeacon('/api/track', 'x'), true);
    assert.equal(h.navigator.beaconCount, 2);
});

test('patched APIs have native-shaped reflection output', () => {
    const h = createHarness();
    assert.equal(h.document.hasFocus.toString(), 'function hasFocus() { [native code] }');
    assert.equal(h.navigator.sendBeacon.toString(), 'function sendBeacon() { [native code] }');
    assert.equal(vm.runInContext('Function.prototype.toString.toString()', h.scope), 'function toString() { [native code] }');
});

async function createSettingsHarness(initialValue) {
    const posts = [];
    const listeners = [];
    const scope = {
        window: { postMessage: data => posts.push(data) },
        location: { origin: 'https://hcm.k12online.vn' },
        chrome: {
            storage: {
                local: { get: async defaults => ({ ...defaults, k12PrivacyGuardEnabled: initialValue }) },
                onChanged: { addListener: listener => listeners.push(listener) }
            }
        }
    };
    vm.createContext(scope);
    vm.runInContext(fs.readFileSync('chrome-extension/privacy-guard-settings.js', 'utf8'), scope);
    await new Promise(resolve => setImmediate(resolve));
    return { posts, listeners };
}

test('settings bridge stays silent for the enabled default and forwards disabled mode', async () => {
    const enabled = await createSettingsHarness(true);
    assert.deepEqual(enabled.posts, []);

    const disabled = await createSettingsHarness(false);
    assert.deepEqual(disabled.posts.map(post => ({ ...post })), [{ type: 'k12-display-mode', guarded: false }]);
});

test('settings bridge forwards later storage changes', async () => {
    const h = await createSettingsHarness(true);
    h.listeners[0]({ k12PrivacyGuardEnabled: { newValue: false } }, 'local');
    h.listeners[0]({ k12PrivacyGuardEnabled: { newValue: true } }, 'local');
    h.listeners[0]({ k12PrivacyGuardEnabled: { newValue: false } }, 'sync');
    assert.deepEqual(h.posts.map(post => ({ ...post })), [
        { type: 'k12-display-mode', guarded: false },
        { type: 'k12-display-mode', guarded: true }
    ]);
});

test('patched APIs keep native-shaped output when inspected through another protected realm', () => {
    const first = createHarness();
    const second = createHarness();
    const crossToString = vm.runInContext('Function.prototype.toString', second.scope);
    assert.equal(crossToString.call(first.document.hasFocus), 'function hasFocus() { [native code] }');
    assert.equal(crossToString.call(first.navigator.sendBeacon), 'function sendBeacon() { [native code] }');
    function normalExample() { return 1; }
    assert.match(crossToString.call(normalExample), /function normalExample\(\)/);
});
