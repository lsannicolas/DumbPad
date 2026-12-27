require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const WebSocket = require('ws');
const Fuse = require('fuse.js');
const { generatePWAManifest } = require("./scripts/pwa-manifest-generator")
const { originValidationMiddleware, getCorsOptions, validateOrigin } = require('./scripts/cors');
const { getHighlightLanguages } = require('./constants');
const { 
    sanitizeFilename, 
    fileKey,
    getNotepadFilePath, 
    migrateAllNotepadsToNameBasedFiles, 
    migrateDefaultNotepad 
} = require('./scripts/notepad-migration');
const { TRUST_PROXY, TRUSTED_PROXY_IPS } = require('./config');
const { getClientIp } = require('./utils/ipExtractor');
const ipaddr = require('ipaddr.js');
const ai = require('./scripts/ai');
const { createWebSocketServer } = require('./scripts/ws-keepalive');
const HIGHLIGHT_LANGUAGES = process.env.HIGHLIGHT_LANGUAGES
    ? process.env.HIGHLIGHT_LANGUAGES.split(',').map(lang => lang.trim())
    : getHighlightLanguages();

const app = express();
const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development'
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, "public");
const ASSETS_DIR = path.join(PUBLIC_DIR, "Assets");
const NOTEPADS_FILE = path.join(DATA_DIR, 'notepads.json');
const SITE_TITLE = process.env.SITE_TITLE || 'DumbPad';
const PIN = process.env.DUMBPAD_PIN;
const COOKIE_NAME = 'dumbpad_auth';
const COOKIE_MAX_AGE = process.env.COOKIE_MAX_AGE || 24; // default 24 in hours
const cookieMaxAge = COOKIE_MAX_AGE * 60 * 60 * 1000; // in hours
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const PAGE_HISTORY_COOKIE = 'dumbpad_page_history';
const PAGE_HISTORY_COOKIE_AGE = process.env.PAGE_HISTORY_COOKIE_AGE || 365; // defaults to 1 Year in days
const pageHistoryCookieAge = PAGE_HISTORY_COOKIE_AGE * 24 * 60 * 60 * 1000;

let notepads_cache = {
    notepads: [],
    index: null,
};
const packageJson = require('./package.json');
// The service worker serves the app from its cache until VERSION changes, so VERSION carries a fingerprint of the
// files it serves: every deploy that changes them reaches phones on their next visit.
function publicFingerprint(dir = PUBLIC_DIR) {
    const hash = crypto.createHash('sha256');
    const walk = (d) => require('fs').readdirSync(d, { withFileTypes: true })
        .sort((x, y) => x.name.localeCompare(y.name))
        .forEach((e) => {
            const f = path.join(d, e.name);
            if (e.isDirectory()) walk(f);
            else if (!e.name.endsWith('manifest.json')) hash.update(e.name).update(require('fs').readFileSync(f));
        });
    walk(dir);
    return hash.digest('hex').slice(0, 10);
}
const VERSION = `${packageJson.version || '1.0.0'}+${publicFingerprint()}`;

const server = app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
    console.log(`Base URL: ${BASE_URL}`);
    console.log(`Environment: ${NODE_ENV}`);
    console.log(`Version: ${VERSION}`);
});

// Configure proxy trust for secure IP extraction and cookie handling
// Only enable trust proxy when TRUSTED_PROXY_IPS is properly configured
if (TRUST_PROXY) {
    if (!TRUSTED_PROXY_IPS || TRUSTED_PROXY_IPS.trim() === '') {
        // Critical security issue: TRUST_PROXY enabled without specifying trusted proxy IPs
        app.set('trust proxy', false);
        console.error('CRITICAL WARNING: TRUST_PROXY=true but TRUSTED_PROXY_IPS is not set or empty.');
        console.error('Trust proxy is disabled for security. Set TRUSTED_PROXY_IPS to enable proxy trust.');
        console.error('Example: TRUSTED_PROXY_IPS="127.0.0.1 # localhost, ::1 # IPv6 localhost, 10.0.0.0/8 # internal"');
    } else {
        // Parse and validate TRUSTED_PROXY_IPS (comma-separated list with optional inline comments)
        // Supports shell-style inline comments: "172.17.0.1 # Docker gateway, 10.0.0.0/8 # Internal"
        const trustedProxies = TRUSTED_PROXY_IPS
            .split(',')
            .map(entry => {
                // Strip inline comments (anything after '#')
                const withoutComment = entry.split('#')[0];
                return withoutComment.trim();
            })
            .filter(ip => ip.length > 0)
            .filter(ip => {
                // Validate IP/CIDR using ipaddr.js for proper format checking
                // This prevents malformed IPs like 999.999.999.999 or :::::::: from being accepted
                // Also accepts 'loopback', 'linklocal', 'uniquelocal' keywords supported by Express
                const keywordPattern = /^(loopback|linklocal|uniquelocal)$/i;
                
                // Check if it's a valid Express keyword
                if (keywordPattern.test(ip)) {
                    return true;
                }
                
                try {
                    // Check if it contains CIDR notation
                    if (ip.includes('/')) {
                        const [addr, prefix] = ip.split('/');
                        const prefixNum = parseInt(prefix, 10);
                        
                        // Validate the address part
                        const parsed = ipaddr.process(addr);
                        
                        // Validate prefix length based on IP version
                        if (parsed.kind() === 'ipv4') {
                            if (isNaN(prefixNum) || prefixNum < 0 || prefixNum > 32) {
                                throw new Error('Invalid IPv4 prefix length');
                            }
                        } else if (parsed.kind() === 'ipv6') {
                            if (isNaN(prefixNum) || prefixNum < 0 || prefixNum > 128) {
                                throw new Error('Invalid IPv6 prefix length');
                            }
                        }
                        
                        return true;
                    } else {
                        // Validate as individual IP address
                        ipaddr.process(ip);
                        return true;
                    }
                } catch (e) {
                    console.warn(`Ignoring invalid proxy IP/CIDR entry: "${ip}" - ${e.message}`);
                    return false;
                }
            });
        
        if (trustedProxies.length === 0) {
            app.set('trust proxy', false);
            console.error('CRITICAL WARNING: TRUSTED_PROXY_IPS provided but contains no valid entries after parsing.');
            console.error('Trust proxy is disabled for security.');
        } else {
            // Configure Express to trust only specified proxy IPs
            app.set('trust proxy', trustedProxies);
            console.log('Proxy trust enabled for the following IPs/CIDRs:');
            trustedProxies.forEach(ip => console.log(`  - ${ip}`));
        }
    }
} else {
    app.set('trust proxy', false);
    console.log('Proxy trust disabled (secure default)');
}

// CORS setup
const corsOptions = getCorsOptions(BASE_URL);

// Middleware setup
// Only /api: the answers to other websites vary by origin, and a file that does is not found again among those the page keeps.
app.use('/api', cors(corsOptions));
app.use(originValidationMiddleware);
// A pad may be a few megabytes; everything else keeps the 100 KB default (the first parser to read a body wins).
app.use(['/api/notes', '/api/notepads'], express.json({ limit: '5mb' }));
app.use(express.json());
app.use(cookieParser());

// Only the app's own scripts may run. Pads hold pasted text, and public/managers/clean-html.js cleans it before it is
// shown; should something slip past that, the browser still refuses to run it.
const inlineScripts = ['index.html', 'login.html'].flatMap((page) =>
    [...require('fs').readFileSync(path.join(PUBLIC_DIR, page), 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)]
        .map(([, code]) => `'sha256-${crypto.createHash('sha256').update(code.replace(/\r\n/g, '\n')).digest('base64')}'`));
const CONTENT_POLICY = `script-src 'self' ${inlineScripts.join(' ')}; object-src 'none'; base-uri 'none'`;
app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', CONTENT_POLICY);
    next();
});

// Serve static files
app.use('/js/marked', express.static(
    path.join(__dirname, 'node_modules/marked/lib')
));
app.use('/js/marked-extended-tables', express.static(
    path.join(__dirname, 'node_modules/marked-extended-tables/src')
));
app.use('/js/marked-alert', express.static(
    path.join(__dirname, 'node_modules/marked-alert/dist')
));
app.use('/js/marked-highlight', express.static(
    path.join(__dirname, 'node_modules/marked-highlight/src')
));
app.use('/js/@highlightjs/highlight.min.js', express.static(
    path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/es/highlight.min.js')
));
// Dynamically serve highlight.js languages
HIGHLIGHT_LANGUAGES.forEach(lang => {
    if (lang) {
        app.use(`/js/@highlightjs/languages/${lang}.min.js`, express.static(
            path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/es/languages', `${lang}.min.js`)
        ));
    }
});
app.use('/css/@highlightjs/github-dark.min.css', express.static(
    path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css')
));
app.use('/css/@highlightjs/github.min.css', express.static(
    path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/styles/github.min.css')
));

// Future enhancement: Support for all highlight.js themes
// Currently only serving light/dark GitHub themes for consistency
// To enable all themes, uncomment the following line and update theme selection logic:
// app.use('/css/@highlightjs', express.static(
//     path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/styles')
// ));


generatePWAManifest(SITE_TITLE);

// Dynamic service worker with correct version (must be before static middleware)
app.get('/service-worker.js', async (req, res) => {
    // Set proper MIME type and cache headers to prevent caching
    res.setHeader('Content-Type', 'application/javascript');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    
    try {
        let swContent = await fs.readFile(path.join(PUBLIC_DIR, 'service-worker.js'), 'utf8');
        
        // Replace the version initialization with the actual version from package.json
        swContent = swContent.replace(
            /let APP_VERSION = ".*?";/,
            `let APP_VERSION = "${VERSION}";`
        );
        
        res.send(swContent);
    } catch (error) {
        console.error('Error reading service-worker.js:', error);
        res.status(500).send('Error loading service worker');
    }
});

app.use(express.static(path.join(__dirname, 'public'), {
    index: false
}));

// Set up WebSocket server on one dedicated path (/ws)
const readCookies = cookieParser();
const wss = createWebSocketServer({ server, validateOrigin, isAllowed: (req) => {
    readCookies(req, null, () => {});
    return hasPin(req.cookies);
} });

// Store all active connections with their user IDs
const clients = new Map();

// Store operations history for each notepad
const operationsHistory = new Map();

// The type last passed on of each page's operation. A page from before this one sends an operation again when the answer
// is slow; undo and redo reuse its id, but turn an insert into a delete and back.
const passedOn = new Map();

// Tell every open page something
function tellPages(message) {
    const text = JSON.stringify(message);
    for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) client.send(text);
    }
}

// WebSocket connection handling
wss.on('connection', (ws) => {
    console.log('New WebSocket connection established');
    let userId = null;

    // Handle incoming messages
    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            
            // Store userId when first received
            if (data.userId && !userId) {
                userId = data.userId;
                clients.set(userId, ws);
                console.log('User connected:', userId);
                
                if (clients.size > 1) {
                    console.log('Notifying other clients about new user:', userId);
                    clients.forEach((client, clientId) => {
                        if (client.readyState === WebSocket.OPEN) { 
                            client.send(JSON.stringify({
                                type: 'user_connected',
                                userId: userId,
                                notepadId: data.notepadId,
                                count: clients.size
                            }));
                        }
                    })
                }
            }

            // Handle different message types
            if (data.type === 'operation' && data.notepadId) {
                console.log('Operation received from user:', userId);
                const { id, type } = data.operation, key = `${data.userId}:${id}`;
                if (passedOn.get(key) === type) {
                    ws.send(JSON.stringify({ type: 'ack', operationId: id }));
                    return;
                }
                passedOn.delete(key);
                passedOn.set(key, type);
                if (passedOn.size > 5000) passedOn.delete(passedOn.keys().next().value);

                // Store operation in history
                if (!operationsHistory.has(data.notepadId)) {
                    operationsHistory.set(data.notepadId, []);
                }
                
                // Add server version to operation
                const history = operationsHistory.get(data.notepadId);
                const serverVersion = history.length;
                const operation = {
                    ...data.operation,
                    serverVersion
                };
                history.push(operation);

                // Keep only last 1000 operations
                if (history.length > 1000) {
                    history.splice(0, history.length - 1000);
                }

                // Send acknowledgment to the sender
                ws.send(JSON.stringify({
                    type: 'ack',
                    operationId: data.operation.id,
                    serverVersion
                }));

                // Broadcast to other clients
                clients.forEach((client, clientId) => {
                    if (client !== ws && client.readyState === WebSocket.OPEN) {
                        console.log('Broadcasting operation to user:', clientId);
                        client.send(JSON.stringify({
                            type: 'operation',
                            operation,
                            notepadId: data.notepadId,
                            userId: data.userId
                        }));
                    }
                });
            }
            else if (data.type === 'cursor' && data.notepadId) {
                console.log('Cursor update from user:', userId, 'position:', data.position);
                // Broadcast cursor updates
                clients.forEach((client, clientId) => {
                    if (client !== ws && client.readyState === WebSocket.OPEN) {
                        console.log('Broadcasting cursor update to user:', clientId);
                        client.send(JSON.stringify({
                            type: 'cursor',
                            userId: data.userId,
                            color: data.color,
                            position: data.position,
                            notepadId: data.notepadId
                        }));
                    }
                });
            }
            else if (data.type === 'notepad_rename') {
                console.log('Notepad rename from user:', userId, 'notepad:', data.notepadId);
                // Broadcast rename to all clients
                clients.forEach((client, clientId) => {
                    if (client !== ws && client.readyState === WebSocket.OPEN) {
                        console.log('Broadcasting notepad rename to user:', clientId);
                        client.send(JSON.stringify({
                            type: 'notepad_rename',
                            notepadId: data.notepadId,
                            newName: data.newName
                        }));
                    }
                });
            }
            else if (data.type === 'sync_request') {
                console.log('Sync request from user:', userId);
                // Send operation history for catch-up
                const history = operationsHistory.get(data.notepadId) || [];
                ws.send(JSON.stringify({
                    type: 'sync_response',
                    operations: history,
                    notepadId: data.notepadId
                }));
            }
            else {
                // Broadcast other types of messages
                console.log('Broadcasting other message type:', data.type);
                clients.forEach((client, clientId) => {
                    if (client !== ws && client.readyState === WebSocket.OPEN) {
                        client.send(JSON.stringify(data));
                    }
                });
            }
        } catch (error) {
            console.error('WebSocket message error:', error.name); // The message of a JSON error quotes the pad
        }
    });

    // Handle client disconnection
    ws.on('close', () => {
        if (userId) {
            console.log('User disconnected:', userId);
            clients.delete(userId);
            // Notify other clients about disconnection
            clients.forEach((client) => {
                if (client.readyState === WebSocket.OPEN) {
                    client.send(JSON.stringify({
                        type: 'user_disconnected',
                        userId: userId,
                        count: clients.size
                    }));
                }
            });
        }
    });
});

// Brute force protection
const loginAttempts = new Map();
const MAX_ATTEMPTS = process.env.MAX_ATTEMPTS || 5; // default to 5
const LOCKOUT_TIME = process.env.LOCKOUT_TIME || 15; // default 15 minutes
const lockOutTime = LOCKOUT_TIME * 60 * 1000; // in milliseconds

// Reset attempts for an IP
function resetAttempts(ip) {
    loginAttempts.delete(ip);
}

// Check if an IP is locked out
function isLockedOut(ip) {
    const attempts = loginAttempts.get(ip);
    if (!attempts) return false;
    
    if (attempts.count >= MAX_ATTEMPTS) {
        const timeElapsed = Date.now() - attempts.lastAttempt;
        if (timeElapsed < lockOutTime) {
            return true;
        }
        resetAttempts(ip);
    }
    return false;
}

// Record an attempt for an IP
function recordAttempt(ip) {
    const attempts = loginAttempts.get(ip) || { count: 0, lastAttempt: 0 };
    attempts.count += 1;
    attempts.lastAttempt = Date.now();
    loginAttempts.set(ip, attempts);
}

// Cleanup old lockouts periodically
setInterval(() => {
    const now = Date.now();
    for (const [ip, attempts] of loginAttempts.entries()) {
        if (now - attempts.lastAttempt >= lockOutTime) {
            loginAttempts.delete(ip);
        }
    }
}, 60000); // Clean up every minute

// Validate PIN format
function isValidPin(pin) {
    return typeof pin === 'string' && /^\d{4,10}$/.test(pin);
}

// Constant-time string comparison to prevent timing attacks
function secureCompare(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') {
        return false;
    }
    
    // Use Node's built-in constant-time comparison
    try {
        return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
    } catch (err) {
        return false;
    }
}

// The page with the site's own title in it from the start: put in later, it would push the header's buttons aside
const INDEX_PAGE = require('fs').readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
    .replace(/(<title[^>]*>|<div id="header-title"[^>]*>)[^<]*/g, (_, tag) => tag + SITE_TITLE.replace(/&/g, '&amp;').replace(/</g, '&lt;'));

// Main app route with PIN check
app.get('/', (req, res) => {
    const pin = process.env.DUMBPAD_PIN;
    
    // Skip PIN if not configured
    if (!pin || !isValidPin(pin)) {
        return res.type('html').send(INDEX_PAGE);
    }

    // Check PIN cookie
    const authCookie = req.cookies[COOKIE_NAME];
    if (!authCookie || !secureCompare(authCookie, pin)) {
        // Preserve the original URL with query parameters
        const originalUrl = req.originalUrl;
        const redirectParam = encodeURIComponent(originalUrl);
        return res.redirect(`/login?redirect=${redirectParam}`);
    }

    res.type('html').send(INDEX_PAGE);
});

// Serve the pwa/asset manifest
app.get("/asset-manifest.json", (req, res) => {
    // generated in pwa-manifest-generator and fetched from service-worker.js
    res.sendFile(path.join(ASSETS_DIR, "asset-manifest.json"));
});
app.get("/manifest.json", (req, res) => {
    res.sendFile(path.join(ASSETS_DIR, "manifest.json"));
});

// Helper function to validate redirect URLs for security
function isValidRedirectUrl(url) {
    if (!url || typeof url !== 'string') {
        return false;
    }
    
    // Must start with "/" (relative path)
    if (!url.startsWith('/')) {
        return false;
    }
    
    // Must not start with "//" (protocol-relative URL that could redirect externally)
    if (url.startsWith('//')) {
        return false;
    }
    
    // Must not contain backslashes (could be used for bypasses)
    if (url.includes('\\')) {
        return false;
    }
    
    // Must not contain encoded characters that could be used for bypasses
    if (url.includes('%2f') || url.includes('%2F') || url.includes('%5c') || url.includes('%5C')) {
        return false;
    }
    
    return true;
}

// Login page route
app.get('/login', (req, res) => {
    // If no PIN is required or user is already authenticated, redirect to main app
    const pin = process.env.DUMBPAD_PIN;
    if (!pin || !isValidPin(pin) || (req.cookies[COOKIE_NAME] && secureCompare(req.cookies[COOKIE_NAME], pin))) {
        // If user is already authenticated, redirect to the original URL if provided
        const redirectParam = req.query.redirect;
        if (redirectParam) {
            const decodedRedirect = decodeURIComponent(redirectParam);
            if (isValidRedirectUrl(decodedRedirect)) {
                return res.redirect(decodedRedirect);
            } else {
                console.warn('Invalid redirect parameter blocked:', redirectParam);
                return res.redirect('/');
            }
        }
        return res.redirect('/');
    }
    
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// Pin verification endpoint
app.post('/api/verify-pin', (req, res) => {
    const { pin } = req.body;
    
    // If no PIN is set in env, always return success
    if (!PIN) {
        return res.json({ success: true });
    }

    const ip = getClientIp(req);
    
    // Security: Validate that we have a valid client IP for rate-limiting
    // Reject requests with null IPs to prevent shared rate-limit counter exploitation
    if (!ip) {
        console.error('Unable to determine client IP address for rate-limiting');
        return res.status(500).json({ error: 'Unable to determine client IP address' });
    }
    
    // Check if IP is locked out
    if (isLockedOut(ip)) {
        const attempts = loginAttempts.get(ip);
        const timeLeft = Math.ceil((lockOutTime - (Date.now() - attempts.lastAttempt)) / 1000 / 60);
        return res.status(429).json({ 
            error: `Too many attempts. Please try again in ${timeLeft} minute(s).`
        });
    }

    // Validate PIN format
    if (!isValidPin(pin)) {
        recordAttempt(ip);
        return res.status(400).json({ success: false, error: 'Invalid PIN format' });
    }

    // Verify the PIN using constant-time comparison
    if (pin && secureCompare(pin, PIN)) {
        // Reset attempts on successful login
        resetAttempts(ip);

        // Set secure HTTP-only cookie
        res.cookie(COOKIE_NAME, pin, {
            httpOnly: true,
            secure: req.secure || (BASE_URL.startsWith("https") && NODE_ENV === 'production'),
            sameSite: 'strict',
            maxAge: cookieMaxAge
        });
        res.json({ success: true });
    } else {
        // Record failed attempt
        recordAttempt(ip);
        
        const attempts = loginAttempts.get(ip);
        const attemptsLeft = MAX_ATTEMPTS - attempts.count;
        
        res.status(401).json({ 
            success: false, 
            error: 'Invalid PIN',
            attemptsLeft: Math.max(0, attemptsLeft)
        });
    }
});

// Check if PIN is required
app.get('/api/pin-required', (req, res) => {
    const ip = getClientIp(req);
    
    // Security: Validate that we have a valid client IP for rate-limiting
    // If IP is null, fail-secure by treating the client as locked out
    if (!ip) {
        console.error('SECURITY: Unable to determine client IP address for /api/pin-required endpoint - treating as locked');
    }
    
    res.json({ 
        required: !!PIN && isValidPin(PIN),
        length: PIN ? PIN.length : 0,
        locked: ip ? isLockedOut(ip) : true
    });
});

// Get site configuration
app.get('/api/config', (req, res) => {
    res.json({
        siteTitle: SITE_TITLE,
        baseUrl: process.env.BASE_URL,
        version: VERSION,
        highlightLanguages: HIGHLIGHT_LANGUAGES,
        ai: Boolean(AI_CONFIG),
    });
});

// Whether these cookies may see the pads: always when no PIN is set
function hasPin(cookies) {
    return !PIN || !isValidPin(PIN) || secureCompare(cookies[COOKIE_NAME], PIN);
}

// Pin protection middleware
const requirePin = (req, res, next) => {
    if (!hasPin(req.cookies)) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
};

// Apply pin protection to all /api routes except pin verification
app.use('/api', (req, res, next) => {
    if (req.path === '/verify-pin' || req.path === '/pin-required' || req.path === '/config') {
        return next();
    }
    requirePin(req, res, next);
});

// Everything that reads or changes the pads' files waits its turn here, so no one meets another's half-done work.
let lastTurn = Promise.resolve();
function oneAtATime(work) {
    const turn = lastTurn.then(work);
    lastTurn = turn.catch(() => {});
    return turn;
}

// Replaces a file whole or not at all: a crash or a full disk leaves the old one. Only call it inside oneAtATime.
async function writeWhole(filePath, content) {
    const unfinished = path.join(DATA_DIR, '.unfinished.tmp');
    await fs.writeFile(unfinished, content, { encoding: 'utf8', flush: true });
    await fs.rename(unfinished, filePath);
}

// The list as it is on disk. One that is damaged is an error, never an empty list: it holds the only copy of the names.
async function readPadList() {
    const data = JSON.parse(await fs.readFile(NOTEPADS_FILE, 'utf8'));
    if (!Array.isArray(data?.notepads)) throw new Error('notepads.json holds no list of notepads');
    return data;
}
const writePadList = (data) => writeWhole(NOTEPADS_FILE, JSON.stringify(data, null, 2));

// A rename moves the pad's file and then writes the list, and the server may stop in between. So it is noted first, here,
// and whatever reads the folder next ends it: a listed pad whose file is gone while the new one is there gets the new name.
const RENAMING_FILE = path.join(DATA_DIR, '.renaming.json');
const noteRename = (id, from, name) => writeWhole(RENAMING_FILE, JSON.stringify({ id, from, name }));
// The rename is written, or undone. A note that stays all the same does no harm: there is nothing left to end.
const forgetRename = () => fs.rm(RENAMING_FILE, { force: true }).catch((err) => console.error('Could not remove the note about a rename:', err));
async function endRename() {
    const note = await fs.readFile(RENAMING_FILE, 'utf8').catch((err) => {
        if (err.code === 'ENOENT') return null;
        throw err;
    });
    if (note === null) return;
    let renaming = null;
    try { renaming = JSON.parse(note); } catch { /* said below */ }
    if (!['id', 'from', 'name'].every((part) => typeof renaming?.[part] === 'string')) {
        console.error('The note about the last rename is damaged and is removed');
        return forgetRename();
    }
    const { id, from, name } = renaming, files = await fs.readdir(DATA_DIR), data = await readPadList();
    const notepad = data.notepads.find(n => n.id === id), file = `${sanitizeFilename(name)}.txt`;
    if (notepad && notepad.name !== name && !files.includes(from) && files.includes(file)) {
        notepad.name = name;
        await writePadList(data);
        console.log(`Finished a rename that was cut short: ${from} -> ${file}`);
    }
    await forgetRename();
}

// A pad's text. A listed pad whose file is not there yet is empty; any other failure is an error, not an empty pad.
const readPad = (filePath) => fs.readFile(filePath, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return '';
    throw err;
});
const padVersion = (content) => crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);

// Ensure data directory exists
async function ensureDataDir() {
    try {
        // Create data directory if it doesn't exist
        await fs.mkdir(DATA_DIR, { recursive: true });
        
        // Create notepads.json only when there is none
        try {
            await readPadList();
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
            console.log('Creating new notepads.json');
            await writePadList({ notepads: [{ id: 'default', name: 'Default Notepad' }] });
        }
        await endRename();

        // Ensure default notepad file exists
        await migrateDefaultNotepad(DATA_DIR);
    } catch (err) {
        console.error('Error initializing data directory:', err);
        throw err;
    }
}

function loadNotepadsList() {
    return oneAtATime(getNotepadsFromDir);
}

async function getNotepadsFromDir() {
    await ensureDataDir();
    const notepadsData = await readPadList();
    const notepads = notepadsData.notepads;

    const dataFiles = await fs.readdir(DATA_DIR);
    const txtFiles = dataFiles
        .filter(file => file.endsWith('.txt'))
        .map(file => path.parse(file).name); // Extract filename without extension

    // A pad whose file is there, but in other capitals: the disk does not tell them apart, so that file is no other pad's.
    const otherCapitals = new Set();
    for (const name of notepads.map(notepad => sanitizeFilename(notepad.name)).filter(name => !txtFiles.includes(name))) {
        if (await fs.access(path.join(DATA_DIR, `${name}.txt`)).then(() => true, () => false)) otherCapitals.add(fileKey(name));
    }

    // Find new files that don't match existing notepad IDs or sanitized names
    const newNotepads = txtFiles.filter(txtFile => {
        // Check if this file matches any existing notepad by ID
        const matchesId = notepads.some(notepad => notepad.id === txtFile);
        
        // Check if this file matches any existing notepad by sanitized name
        const matchesSanitizedName = notepads.some(notepad => {
            const sanitizedName = sanitizeFilename(notepad.name);
            return sanitizedName === txtFile;
        });
        
        return !matchesId && !matchesSanitizedName && !otherCapitals.has(fileKey(txtFile));
    }).reduce((added, txtFile) => {
        // Generate a unique name that doesn't conflict with existing notepads, another file or default
        const otherFiles = dataFiles.filter(file => fileKey(path.parse(file).name) !== fileKey(txtFile));
        return [...added, { id: txtFile, name: generateUniqueName(txtFile, [...notepads, ...added], otherFiles) }];
    }, []);

    if (newNotepads.length > 0) {
        notepadsData.notepads = [...notepads, ...newNotepads];
        await writePadList(notepadsData);
        console.log(`Added new notepads: ${newNotepads.map(n => n.id).join(', ')}`);
    }

    return notepadsData.notepads;
}

/* Notepad Search Functionality */
// Reads the pads into the search index, one run at a time so that an older one never ends last. Every change asks for a
// run before it is answered, and a search waits for the runs asked for before it.
let indexed = Promise.resolve(), nextRun = null;
function indexNotepads() {
    return nextRun ??= indexed = indexed.then(() => {
        nextRun = null;
        return readIntoIndex();
    }).catch((err) => console.error('Could not index the notepads:', err));
}

async function readIntoIndex() {
    console.log("Indexing notepads...");
    try {
        notepads_cache.notepads = await loadNotepadsList();
    } catch (err) {
        console.error('Could not read the list of notepads:', err);
        return;
    }

    let items = await Promise.all(notepads_cache.notepads.map(async (notepad) => {
        let content = "";
        // console.log("id: ", notepad.id, "name:", notepad.name);
        let filePath = await getNotepadFilePath(notepad, DATA_DIR);
        try {
            await fs.access(filePath); // Ensure file exists
            content = await fs.readFile(filePath, 'utf8');
        } catch (error) {
            console.warn(`Could not read file: ${filePath}`);
        }

        return { id: notepad.id, name: notepad.name, content };
    }));
    
    notepads_cache.index = new Fuse(items, { 
        keys: ["name", "content"], 
        threshold: 0.38,        // lower thresholds mean stricter matching
        minMatchCharLength: 3,  // Ensures partial words can be matched
        ignoreLocation: true,    // Allows searching across larger texts
        includeScore: true,      // Useful for debugging relevance 
        includeMatches: true
    });

    // console.log(notepads_cache); // uncomment to debug
    console.log("Indexing complete. Notepads indexed:", notepads_cache.notepads.length);
}

// Helper function to generate unique notepad name
function generateUniqueName(desiredName, existingNotepads, files = []) {
    let uniqueName = desiredName;
    let counter = 1;
    
    // Check if name already exists, would share another pad's file ("a/b" and "a:b", on some disks also "A" and "a") or
    // take over one of `files`, or would conflict with default.txt
    const taken = new Set(['default', ...existingNotepads.map(notepad => fileKey(notepad.name)),
        ...files.filter(file => file.endsWith('.txt')).map(file => fileKey(path.parse(file).name))]);
    while (taken.has(fileKey(uniqueName))) {
        uniqueName = `${desiredName}-${counter}`;
        counter++;
    }
    
    return uniqueName;
}

// Search function using cache
function searchNotepads(query) {
    if (!notepads_cache.index) return [];

    const results = notepads_cache.index.search(query).map(({ item }) => {
        const isFilenameMatch = item.name.toLowerCase().includes(query.toLowerCase());
        let truncatedContent = item.content;
        
        if (!isFilenameMatch) {
            const lowerContent = item.content.toLowerCase();
            const matchIndex = lowerContent.indexOf(query.toLowerCase());

            if (matchIndex !== -1) {
                let start = matchIndex;
                let end = matchIndex + query.length;

                // Move start back up to 3 spaces before
                let spaceCount = 0;
                while (start > 0 && spaceCount < 3) {
                    if (lowerContent[start] === ' ') spaceCount++;
                    start--;
                }
                start = Math.max(0, start); // Ensure start doesn't go negative

                // Move end forward until at least 25 characters are reached
                while (end < lowerContent.length && (end - start) < 25) {
                    end++;
                }

                // Extract snippet
                truncatedContent = item.content.substring(start, end).trim();
                // Add ellipsis to beginning if we truncated from somewhere
                if (start > 0) truncatedContent = `...${truncatedContent}`;
                // Add ellipsis to end if there is more content after the snippet
                if (end < item.content.length) truncatedContent = `${truncatedContent}...`;
            } else {
                truncatedContent = item.content.substring(0, 20).trim() + "..."; // Fallback if no match is found
            }
        }

        let truncatedName = item.name.substring(0, 20).trim();
        if(item.name.length >= 20) {
            truncatedName += "...";
        }

        return {
            id: item.id,
            name: isFilenameMatch ? truncatedName : truncatedContent,
            match: isFilenameMatch ? "notepad" : `content in ${truncatedName}`
        };
    });

    return results;
}

// Watch for changes in notepads.json or .txt files
fs.watch(DATA_DIR, (eventType, filename) => {
    if (filename.endsWith(".txt")) indexNotepads();
});
fs.watch(NOTEPADS_FILE, () => indexNotepads());

// Migrate existing ID-based files to name-based files
(async () => {
    console.log('Checking for notepad files to migrate...');
    await oneAtATime(async () => migrateAllNotepadsToNameBasedFiles(await getNotepadsFromDir(), DATA_DIR));
    
    // Initial indexing after migration is complete
    indexNotepads();
})().catch((err) => console.error('Could not read the list of notepads:', err));

/* API Endpoints */
// Get list of notepads
app.get('/api/notepads', async (req, res) => {
    try {
        const notepadsList = await loadNotepadsList();
        // Return the existing cookie value along with notes
        const note_history = req.cookies.dumbpad_page_history || 'default';
        res.json({'notepads_list': notepadsList, 'note_history': note_history});
    } catch (err) {
        console.error('Error reading notepads list:', err);
        res.status(500).json({ error: 'Error reading notepads list' });
    }
});

// Makes a pad under a name, and a file name, that nothing has yet. Only call it inside oneAtATime.
async function addPad(name, content, id) {
    await getNotepadsFromDir(); // Lists files that were dropped in by hand
    const data = await readPadList();
    if (!id) for (id = Date.now(); data.notepads.some(n => n.id === String(id)); id++);
    const uniqueName = generateUniqueName(name || `Notepad ${data.notepads.length + 1}`, data.notepads, await fs.readdir(DATA_DIR));
    const newNotepad = { id: String(id), name: uniqueName };

    // The text first, under its sanitized name: a list entry must never point at words that did not land.
    await writeWhole(path.join(DATA_DIR, `${sanitizeFilename(uniqueName)}.txt`), content);
    data.notepads.push(newNotepad);
    await writePadList(data);
    return { ...newNotepad, content, version: padVersion(content) };
}

// Create new notepad. The page may name it, fill it and choose its id: a request sent again after its answer was lost
// then gets the pad the first one made, not a second pad.
app.post('/api/notepads', async (req, res) => {
    try {
        const { id: wantedId, name, content = '' } = req.body || {};
        if (typeof content !== 'string' || (name !== undefined && typeof name !== 'string')) {
            return res.status(400).json({ error: 'A notepad needs text' });
        }
        const made = await oneAtATime(async () => {
            await ensureDataDir();
            const id = /^\d{13,20}$/.test(wantedId) ? String(wantedId) : null;
            const already = id && (await readPadList()).notepads.find(n => n.id === id);
            if (!already) return addPad(name?.trim(), content, id);
            const current = await readPad(await getNotepadFilePath(already, DATA_DIR));
            return { ...already, content: current, version: padVersion(current) };
        });

        // Set new notes as the current page in cookies.
        res.cookie(PAGE_HISTORY_COOKIE, made.id, {
            httpOnly: true,
            secure: req.secure || (BASE_URL.startsWith("https") && NODE_ENV === 'production'),
            sameSite: 'strict',
            maxAge: pageHistoryCookieAge
        });
        indexNotepads(); // update searching index
        res.json(made);
    } catch (err) {
        console.error('Error creating new notepad:', err);
        res.status(500).json({ error: 'Error creating new notepad' });
    }
});

// Rename notepad   
app.put('/api/notepads/:id', (req, res) => oneAtATime(async () => {
    try {
        const { id } = req.params;
        const name = typeof req.body?.name === 'string' && req.body.name.trim();
        if (!name) return res.status(400).json({ error: 'A notepad needs a name' });
        await ensureDataDir(); // Ends an earlier rename before this one takes the place of its note
        const { data, notepad } = await findNotepadById(id);
        if (!notepad) {
            return res.status(404).json({ error: 'Notepad not found' });
        }
        
        // Generate unique name (excluding current notepad from check)
        const otherNotepads = data.notepads.filter(n => n.id !== id);
        const currentFilePath = await getNotepadFilePath(notepad, DATA_DIR);
        const otherFiles = (await fs.readdir(DATA_DIR)).filter(file => file !== path.basename(currentFilePath));
        const uniqueName = generateUniqueName(name, otherNotepads, otherFiles);

        // Prepare new file path
        const sanitizedNewName = sanitizeFilename(uniqueName);
        const newFilePath = path.join(DATA_DIR, `${sanitizedNewName}.txt`);
        
        // Skip file renaming for default notepad - it should always remain default.txt
        const shouldRenameFile = id !== 'default' && notepad.name !== uniqueName && currentFilePath !== newFilePath;
        
        // Rename the file if needed (but skip for default notepad)
        if (shouldRenameFile) {
            try {
                await noteRename(id, path.basename(currentFilePath), uniqueName);
                await fs.rename(currentFilePath, newFilePath);
                console.log(`Renamed notepad file: ${currentFilePath} -> ${newFilePath}`);
            } catch (err) {
                console.warn(`Failed to rename file from ${currentFilePath} to ${newFilePath}:`, err);
                // File rename failed - do not update the notepad name to maintain consistency
                await forgetRename();
                return res.status(500).json({ error: 'Failed to rename notepad file. Please try a different name.' });
            }
        }
        
        notepad.name = uniqueName;
        try {
            await writePadList(data);
        } catch (err) {
            // The list still has the old name, so the file must have it too
            if (shouldRenameFile) {
                await fs.rename(newFilePath, currentFilePath);
                await forgetRename();
            }
            throw err;
        }
        if (shouldRenameFile) await forgetRename();
        indexNotepads(); // update searching index
        res.json({ ...notepad, nameChanged: uniqueName !== name });
    } catch (err) {
        res.status(500).json({ error: 'Error renaming notepad' });
    }
}));

// Where a pad's text is: { notepad, notePath }. notepad is undefined for an id that is not in the list.
async function locatePad(id) {
    const { notepad } = await findNotepadById(id);
    // Fallback to ID-based path for backwards compatibility (sanitize id for security)
    const notePath = notepad
        ? await getNotepadFilePath(notepad, DATA_DIR)
        : path.join(DATA_DIR, `${sanitizeFilename(id)}.txt`);
    return { notepad, notePath };
}

// Get notes for a specific notepad
app.get('/api/notes/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { notepad, content } = await oneAtATime(async () => {
            const { notepad, notePath } = await locatePad(id);
            return { notepad, content: await readPad(notePath) };
        });
        if (!req.get('X-Pad-Versions')) sawVersion(req, id, padVersion(content));
        // content stays in the answer for pages from before this one had a status to look at.
        if (!notepad) return res.status(404).json({ error: 'This notepad was deleted', content });
        
        // Set loaded notes as the current page in cookies.
        res.cookie(PAGE_HISTORY_COOKIE, id, {
            httpOnly: true,
            secure: req.secure || (BASE_URL.startsWith("https") && NODE_ENV === 'production'),
            sameSite: 'strict',
            maxAge: pageHistoryCookieAge
        });

        res.json({ content, version: padVersion(content) });
    } catch (err) {
        console.error('Error reading notes:', err);
        res.status(500).json({ error: 'Error reading notes' });
    }
});

// A page or script from before versions sends no base with a save. What each last read or wrote of a pad stands in for
// it, so its own saves follow on each other. Forgotten with a restart.
const sawLast = new Map();
const reader = (req, id) => JSON.stringify([getClientIp(req), req.get('User-Agent'), id]);
function sawVersion(req, id, version) {
    const key = reader(req, id);
    sawLast.delete(key);
    sawLast.set(key, version);
    if (sawLast.size > 2000) sawLast.delete(sawLast.keys().next().value);
}

// Whether a text is another one with something added in one place, so that nothing of it is gone.
function contains(text, old) {
    let start = 0, end = 0;
    while (start < old.length && text[start] === old[start]) start++;
    while (end < old.length - start && text[text.length - 1 - end] === old[old.length - 1 - end]) end++;
    return start + end === old.length && text.length >= old.length;
}

// Save notes for a specific notepad. `base` is the version the words were typed on: when the pad has moved on since,
// nothing is written and the page gets the newer text to join with its own. Without a base the words are written, and
// newer text they would replace goes to a pad of its own first.
app.post('/api/notes/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { content, base } = req.body || {};
        if (typeof content !== 'string') return res.status(400).json({ error: 'No text to save' });

        const [status, answer, copied] = await oneAtATime(async () => {
            await ensureDataDir();
            const { notepad, notePath } = await locatePad(id);
            if (!notepad) return [410, { error: 'This notepad was deleted' }];
            const version = padVersion(content), current = await readPad(notePath), currentVersion = padVersion(current);
            let copied = false;
            if (currentVersion !== version) {
                if (base === undefined) {
                    copied = current.trim() !== '' && sawLast.get(reader(req, id)) !== currentVersion && !contains(content, current);
                    if (copied) await addPad(`${notepad.name.slice(0, 80)} (copy)`, current);
                } else if (currentVersion !== base) {
                    return [409, { error: 'This notepad was changed elsewhere', content: current, version: currentVersion }];
                }
                await writeWhole(notePath, content);
                // Other devices see the commit even when the writer loses its socket or HTTP response.
                tellPages({ type: 'update', notepadId: id });
            }
            if (base === undefined) sawVersion(req, id, version);
            return [200, { success: true, version }, copied];
        });
        if (copied) tellPages({ type: 'notepad_change' });
        if (status === 200) indexNotepads(); // update searching index
        res.status(status).json(answer);
    } catch (err) {
        console.error('Error saving notes:', err);
        res.status(500).json({ error: 'Error saving notes' });
    }
});

// Delete notepad
app.delete('/api/notepads/:id', (req, res) => oneAtATime(async () => {
    try {
        const { id } = req.params;
        console.log(`Attempting to delete notepad with id: ${id}`);
        
        // Don't allow deletion of default notepad
        if (id === 'default') {
            console.log('Attempted to delete default notepad');
            return res.status(400).json({ error: 'Cannot delete default notepad' });
        }

        await ensureDataDir(); // Ends a rename that was cut short, or its file would stay and come back as a pad
        const { data, notepad } = await findNotepadById(id);
        console.log('Current notepads:', data.notepads);
        
        if (!notepad) {
            console.log(`Notepad with id ${id} not found`);
            return res.status(404).json({ error: 'Notepad not found' });
        }

        // Get the notepad before removing it
        const notepadToDelete = notepad;
        
        // Remove from notepads list
        const notepadIndex = data.notepads.findIndex(n => n.id === id);
        const removedNotepad = data.notepads.splice(notepadIndex, 1)[0];
        console.log(`Removed notepad:`, removedNotepad);
        
        // Save updated notepads list
        await writePadList(data);
        console.log('Updated notepads list saved');

        // Delete the notepad file using the helper to find correct path
        const notePath = await getNotepadFilePath(notepadToDelete, DATA_DIR);
        try {
            await fs.access(notePath);
            await fs.unlink(notePath);
            console.log(`Deleted notepad file: ${notePath}`);
        } catch (err) {
            console.error(`Error accessing or deleting notepad file: ${notePath}`, err);
            
            // Try to delete ID-based file as fallback (sanitize id for security)
            const sanitizedId = sanitizeFilename(id);
            const fallbackPath = path.join(DATA_DIR, `${sanitizedId}.txt`);
            try {
                await fs.access(fallbackPath);
                await fs.unlink(fallbackPath);
                console.log(`Deleted fallback notepad file: ${fallbackPath}`);
            } catch (fallbackErr) {
                console.error(`Error accessing or deleting fallback file: ${fallbackPath}`, fallbackErr);
            }
        }

        indexNotepads(); // update searching index
        res.json({ success: true, message: 'Notepad deleted successfully' });
    } catch (err) {
        console.error('Error in delete notepad endpoint:', err);
        res.status(500).json({ error: 'Error deleting notepad' });
    }
}));

// Health check endpoint
app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
}); 

/* Ask: an AI that writes into the open note (scripts/ai.js). It answers { mode: add|replace, text }; the page applies it. */
const AI_CONFIG = ai.aiConfig();
let aiInFlight = 0;
app.post('/api/ai', async (req, res) => {
    if (!AI_CONFIG) return res.status(503).json({ error: 'Ask is not set up on this server' });
    let messages;
    try {
        messages = ai.buildMessages(req.body);
    } catch (err) {
        return res.status(err.status || 400).json({ error: err.message });
    }
    if (aiInFlight >= 2) return res.status(429).json({ error: 'Still answering the last question' });
    aiInFlight++;
    try {
        res.json(await ai.askModel(AI_CONFIG, messages));
    } catch (err) {
        console.error('Ask failed:', err.message);
        if (err.name === 'TimeoutError') return res.status(504).json({ error: 'The model took too long' });
        if (err.status === 422) return res.status(422).json({ error: err.message });
        res.status(502).json({ error: 'The model could not answer' });
    } finally {
        aiInFlight--;
    }
});

/* Search API Endpoints */
// Search
app.get('/api/search', async (req, res) => {
    const query = req.query.query || '';
    await (notepads_cache.index ? indexed : indexNotepads());
    const results = searchNotepads(query);
    
    // set up for pagination
    const page = parseInt(req.query.page) || 1;
    const pageSize = results.length; // defaults to all results for now
    const paginatedResults = results.slice((page - 1) * pageSize, page * pageSize);
    res.json({
        results: paginatedResults,
        totalPages: Math.ceil(results.length / pageSize),
        currentPage: page
    });
});

// Helper function to find a notepad by ID
async function findNotepadById(id) {
    try {
        const data = await readPadList();
        const notepad = data.notepads.find(n => n.id === id);
        return { data, notepad };
    } catch (err) {
        throw new Error(`Error reading notepads file: ${err.message}`);
    }
}
