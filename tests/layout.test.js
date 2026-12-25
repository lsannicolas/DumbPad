const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '../public/Assets/kit.css'), 'utf8');

test('the Ask bar keeps clear of the home strip, the camera side and the folded island', () => {
    assert.match(css, /\.ask \{[^}]*left: var\(--l\); right: var\(--r\); bottom: max\(var\(--sp-4\), env\(safe-area-inset-bottom/);
    assert.match(css, /\.ask \{ --island: clamp\(/);
});

test('the note name gives way before a header button leaves the bar, and gets room on the narrowest screens', () => {
    assert.match(css, /#notepad-selector \{ width: 16rem; min-width: 0; \}/);
    assert.match(css, /@media \(max-width: 500px\) \{\s*\.header-right, \.notepad-controls-wrapper \{ display: contents; \}/);
});
