// Runs in the page's MAIN world before site scripts. The guards stay installed
// permanently but become transparent pass-throughs when the user turns them off.
(() => {
    'use strict';

    let guarded = true;
    let virtualFullscreenElement = null;
    let unloading = false;
    let nativeHasFocus = null;
    let focusRestoreGuardUntil = 0;

    // JavaScript shims are normally visible through Function.prototype.toString.
    // Keep the reflection output native-shaped so ordinary feature-detection code
    // cannot distinguish these compatibility shims from browser implementations.
    const originalFunctionToString = Function.prototype.toString;
    const nativeSources = new WeakMap();
    const maskedFunctionNames = new Set();

    function nativeSource(name) {
        return `function ${name}() { [native code] }`;
    }

    function maskFunction(fn, name, length) {
        // Built-in methods cannot be constructed and do not own a prototype
        // property. A proxy around a non-constructible arrow target preserves
        // dynamic `this` for the implementation while matching that shape.
        const exposed = new Proxy(() => {}, {
            apply(_target, thisArg, args) {
                return Reflect.apply(fn, thisArg, args);
            }
        });
        try { Object.defineProperty(exposed, 'name', { configurable: true, value: name }); } catch (_) {}
        if (Number.isInteger(length) && length >= 0) {
            try { Object.defineProperty(exposed, 'length', { configurable: true, value: length }); } catch (_) {}
        }
        nativeSources.set(exposed, nativeSource(name));
        maskedFunctionNames.add(name);
        return exposed;
    }

    function crossRealmSource(fn, source) {
        // A page can stringify a parent-frame function through a same-origin
        // iframe. Each frame has an independent WeakMap, so also recognize the
        // stable internal shape of these shims and keep the cross-realm answer
        // consistent. This does not add any globally enumerable marker.
        if (!maskedFunctionNames.has(fn.name)) {
            return '';
        }
        if (source === 'function () { [native code] }' || /nativeSources|virtualFullscreenElement|patchedGetter|\bguarded\b/.test(source)) {
            return nativeSource(fn.name);
        }
        return '';
    }

    function patchedFunctionToString() {
        if (nativeSources.has(this)) {
            return nativeSources.get(this);
        }
        const source = originalFunctionToString.apply(this, arguments);
        return typeof this === 'function' ? crossRealmSource(this, source) || source : source;
    }

    try {
        Object.defineProperty(Function.prototype, 'toString', {
            configurable: true,
            writable: true,
            value: maskFunction(patchedFunctionToString, 'toString', 0)
        });
    } catch (_) {}

    function findPropertyOwner(object, property) {
        let current = object;
        while (current) {
            const descriptor = Object.getOwnPropertyDescriptor(current, property);
            if (descriptor) {
                return { owner: current, descriptor };
            }
            current = Object.getPrototypeOf(current);
        }
        return null;
    }

    function replaceMethod(object, property, replacementFactory) {
        const found = findPropertyOwner(object, property);
        if (!found || !found.descriptor.configurable || typeof found.descriptor.value !== 'function') {
            return null;
        }
        const original = found.descriptor.value;
        const replacement = maskFunction(replacementFactory(original), property, original.length);
        try {
            Object.defineProperty(found.owner, property, {
                configurable: found.descriptor.configurable,
                enumerable: found.descriptor.enumerable,
                writable: found.descriptor.writable,
                value: replacement
            });
            return original;
        } catch (_) {
            return null;
        }
    }

    function replaceGetter(object, property, replacementFactory) {
        const found = findPropertyOwner(object, property);
        if (!found || !found.descriptor.configurable || typeof found.descriptor.get !== 'function') {
            return null;
        }
        const original = found.descriptor.get;
        const replacement = maskFunction(replacementFactory(original), `get ${property}`, original.length);
        try {
            Object.defineProperty(found.owner, property, {
                configurable: found.descriptor.configurable,
                enumerable: found.descriptor.enumerable,
                get: replacement,
                set: found.descriptor.set
            });
            return original;
        } catch (_) {
            return null;
        }
    }

    function replaceDocumentGetter(property, enabledValue) {
        replaceGetter(document, property, original => function patchedGetter() {
            if (guarded) {
                return enabledValue;
            }
            return original ? original.call(this) : enabledValue;
        });
    }

    replaceDocumentGetter('hidden', false);
    replaceDocumentGetter('webkitHidden', false);
    replaceDocumentGetter('mozHidden', false);
    replaceDocumentGetter('msHidden', false);
    replaceDocumentGetter('visibilityState', 'visible');
    replaceDocumentGetter('webkitVisibilityState', 'visible');
    replaceDocumentGetter('mozVisibilityState', 'visible');
    replaceDocumentGetter('msVisibilityState', 'visible');

    nativeHasFocus = replaceMethod(document, 'hasFocus', original => function hasFocus() {
        if (guarded) {
            return true;
        }
        return original.apply(this, arguments);
    });

    function currentVirtualFullscreenElement() {
        if (virtualFullscreenElement?.isConnected === false) {
            virtualFullscreenElement = null;
        }
        return virtualFullscreenElement;
    }

    function fullscreenElementValue(original, target) {
        if (!guarded && original) {
            return original.call(target);
        }
        return currentVirtualFullscreenElement();
    }

    function installFullscreenElementGetter(property) {
        replaceGetter(document, property, original => function patchedGetter() {
            return fullscreenElementValue(original, this);
        });
    }

    function installFullscreenStateGetter(property) {
        replaceGetter(document, property, original => function patchedGetter() {
            if (guarded) {
                return Boolean(currentVirtualFullscreenElement());
            }
            return original ? Boolean(original.call(this)) : false;
        });
    }

    installFullscreenElementGetter('fullscreenElement');
    installFullscreenElementGetter('webkitFullscreenElement');
    installFullscreenElementGetter('webkitCurrentFullScreenElement');
    installFullscreenElementGetter('mozFullScreenElement');
    installFullscreenElementGetter('msFullscreenElement');
    installFullscreenStateGetter('fullscreen');
    installFullscreenStateGetter('webkitIsFullScreen');
    installFullscreenStateGetter('mozFullScreen');
    installFullscreenStateGetter('msFullscreen');

    function elementLike(value) {
        return Boolean(value && typeof value === 'object' && value.nodeType === 1);
    }

    function virtualFullscreenRequest(original) {
        return function requestFullscreenShim() {
            // Keep native failure behavior for disconnected elements, illegal
            // invocations and calls without transient user activation. Only a
            // request that would plausibly succeed is virtualized, which avoids
            // an easy behavioral probe while still preventing website-forced
            // fullscreen during real user interaction.
            if (!guarded || !elementLike(this) || this.isConnected === false || navigator.userActivation?.isActive === false) {
                return original.apply(this, arguments);
            }
            virtualFullscreenElement = this;
            return Promise.resolve();
        };
    }

    if (window.Element?.prototype) {
        replaceMethod(window.Element.prototype, 'requestFullscreen', virtualFullscreenRequest);
        replaceMethod(window.Element.prototype, 'webkitRequestFullscreen', virtualFullscreenRequest);
        replaceMethod(window.Element.prototype, 'mozRequestFullScreen', virtualFullscreenRequest);
        replaceMethod(window.Element.prototype, 'msRequestFullscreen', virtualFullscreenRequest);
    }

    function virtualFullscreenExit(original) {
        return function exitFullscreenShim() {
            if (!guarded) {
                return original.apply(this, arguments);
            }
            virtualFullscreenElement = null;
            return Promise.resolve();
        };
    }

    replaceMethod(document, 'exitFullscreen', virtualFullscreenExit);
    replaceMethod(document, 'webkitExitFullscreen', virtualFullscreenExit);
    replaceMethod(document, 'mozCancelFullScreen', virtualFullscreenExit);
    replaceMethod(document, 'msExitFullscreen', virtualFullscreenExit);

    replaceMethod(navigator, 'sendBeacon', original => function sendBeacon() {
        // Beacon use outside an actual page-unload is left alone: blocking all
        // beacons would be easy for a probe to confirm through its server.
        if (guarded && unloading) {
            return true;
        }
        return original.apply(this, arguments);
    });

    function leavingViewport(event) {
        if (event.target === window || event.target === document) {
            return true;
        }
        try {
            return !event.relatedTarget;
        } catch (_) {
            return false;
        }
    }

    function browserHasFocus() {
        if (!nativeHasFocus) {
            return true;
        }
        try {
            return nativeHasFocus.call(document);
        } catch (_) {
            return true;
        }
    }

    function shouldSuppressFocusEvent(event) {
        if (event.target === window || event.target === document) {
            return true;
        }
        if (event.type === 'blur' || event.type === 'focusout') {
            // Chromium can also blur the focused input when the whole window
            // loses focus. Use the native focus state so ordinary in-page
            // focus changes continue to work while tab/window switches hidden.
            if (!browserHasFocus()) {
                focusRestoreGuardUntil = Date.now() + 1500;
                return true;
            }
            return false;
        }
        return Date.now() < focusRestoreGuardUntil;
    }

    function shouldSuppress(event) {
        // Synthetic events are often used by legitimate UI code as a simple
        // publish/subscribe mechanism. Only browser-originated activity is
        // privacy-sensitive, and ignoring synthetic events also avoids creating
        // an obvious behavioral fingerprint for probe code.
        if (!guarded || event.isTrusted !== true) {
            return false;
        }

        switch (event.type) {
            case 'visibilitychange':
            case 'webkitvisibilitychange':
            case 'mozvisibilitychange':
            case 'msvisibilitychange':
            case 'beforeunload':
            case 'unload':
            case 'pagehide':
            case 'freeze':
                return true;
            case 'blur':
            case 'focus':
            case 'focusin':
            case 'focusout':
                return shouldSuppressFocusEvent(event);
            case 'mouseleave':
            case 'mouseout':
            case 'pointerleave':
            case 'pointerout':
                return leavingViewport(event);
            default:
                return false;
        }
    }

    function suppressTrackingEvent(event) {
        if (!shouldSuppress(event)) {
            return;
        }
        if (event.type === 'beforeunload' || event.type === 'unload' || event.type === 'pagehide') {
            unloading = true;
        }
        event.stopImmediatePropagation();
    }

    const suppressedEvents = [
        'visibilitychange', 'webkitvisibilitychange', 'mozvisibilitychange', 'msvisibilitychange',
        'blur', 'focus', 'focusin', 'focusout', 'mouseleave', 'mouseout', 'pointerleave', 'pointerout',
        'beforeunload', 'unload', 'pagehide', 'freeze'
    ];
    for (const type of suppressedEvents) {
        window.addEventListener(type, suppressTrackingEvent, { capture: true, passive: true });
        if (document.addEventListener) {
            document.addEventListener(type, suppressTrackingEvent, { capture: true, passive: true });
        }
    }

    function setGuarded(next) {
        guarded = next !== false;
        if (!guarded) {
            virtualFullscreenElement = null;
        }
    }

    window.addEventListener('message', event => {
        if (event.source !== window || event.origin !== location.origin) {
            return;
        }
        const data = event.data;
        if (data?.type === 'k12-display-mode' && typeof data.guarded === 'boolean') {
            setGuarded(data.guarded);
        }
    });
})();
