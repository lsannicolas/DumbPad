// Turns the HTML a pad's Markdown makes into page nodes that cannot run anything. Pads hold pasted text, and Markdown
// lets HTML through as it is. The text is parsed in a document of its own, where nothing runs or loads, and only
// what is listed here is built again, node by node, for the page.

const TAGS = new Set(`p br hr h1 h2 h3 h4 h5 h6 strong em b i u s del ins sub sup small mark kbd samp var abbr cite q dfn code pre
    blockquote ul ol li dl dt dd table caption thead tbody tfoot tr th td a img input details summary div span figure figcaption
    center`.split(/\s+/));
// Gone with everything in them. Any other tag that is not listed gives way to its contents.
const DROPPED = new Set(`script style iframe frame frameset object embed applet noscript noembed noframes template textarea select
    title xmp plaintext math svg head base link meta`.split(/\s+/));
const EVERYWHERE = ['title', 'align', 'dir', 'lang'];
const ATTRIBUTES = {
    a: ['href'], img: ['src', 'alt', 'width', 'height'], ol: ['start', 'type', 'reversed'], li: ['value'], details: ['open'],
    th: ['colspan', 'rowspan', 'width'], td: ['colspan', 'rowspan', 'width'], input: ['checked'],
};
const SVG = 'http://www.w3.org/2000/svg';
const SVG_ATTRIBUTES = { svg: ['viewBox', 'width', 'height', 'aria-hidden'], path: ['d', 'fill-rule'] };
// The classes Markdown's own parts are styled by, so a pad cannot dress its text up as the app's controls.
const CLASSES = /^(hljs(-.+)?|language-.+|markdown-alert(-.+)?|octicon(-.+)?|.+_)$/;

function safeUrl(value, tag, base) {
    let url;
    try { url = new URL(value, base); } catch { return false; }
    if (url.protocol === 'data:') return tag === 'img' && /^data:image\/(png|gif|jpeg|webp|avif)[;,]/i.test(url.href);
    return ['http:', 'https:'].includes(url.protocol) || (tag === 'a' && ['mailto:', 'tel:'].includes(url.protocol));
}

// Copies the children of `from`, cleaned, into `to`.
export function copyClean(from, to, doc, base) {
    for (const node of from.childNodes) {
        if (node.nodeType === 3) { to.append(doc.createTextNode(node.nodeValue)); continue; }
        if (node.nodeType !== 1) continue;
        const tag = node.localName;
        // The one drawing Markdown makes is a callout's icon.
        const drawing = node.namespaceURI === SVG && Object.hasOwn(SVG_ATTRIBUTES, tag);
        if (!drawing && (DROPPED.has(tag) || node.namespaceURI === SVG)) continue;
        if (!drawing && !TAGS.has(tag)) { copyClean(node, to, doc, base); continue; }
        if (tag === 'input' && node.getAttribute('type')?.toLowerCase() !== 'checkbox') continue;

        const copy = drawing ? doc.createElementNS(SVG, tag) : doc.createElement(tag);
        for (const name of drawing ? SVG_ATTRIBUTES[tag] : [...EVERYWHERE, ...(ATTRIBUTES[tag] || [])]) {
            const value = node.getAttribute(name);
            if (value === null || ((name === 'href' || name === 'src') && !safeUrl(value, tag, base))) continue;
            // A heading's anchor gets a name of its own, so it cannot be taken for a part of the app.
            copy.setAttribute(name, name === 'href' && value.startsWith('#') ? `#pad-${value.slice(1)}` : value);
        }
        if (/^h[1-6]$/.test(tag) && node.getAttribute('id')) copy.setAttribute('id', `pad-${node.getAttribute('id')}`);
        const classes = (node.getAttribute('class') || '').split(/\s+/).filter((c) => CLASSES.test(c));
        if (classes.length) copy.setAttribute('class', classes.join(' '));
        if (tag === 'input') { copy.setAttribute('type', 'checkbox'); copy.setAttribute('disabled', ''); }
        copyClean(node, copy, doc, base);
        to.append(copy);
    }
}

// The cleaned nodes, ready for the page.
export function cleanHtml(html) {
    const clean = document.createDocumentFragment();
    copyClean(new DOMParser().parseFromString(html, 'text/html').body, clean, document, document.baseURI);
    return clean;
}

// The same as text, for the print window, which is written as one page.
export function cleanHtmlText(html) {
    const box = document.createElement('div');
    box.append(cleanHtml(html));
    return box.innerHTML;
}
