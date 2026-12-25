// The websites whose pages may use this server: the origin of BASE_URL and those in ALLOWED_ORIGINS (comma-separated, or
// '*' for every site). Browsers name the page's website in the Origin header of a save and of the live connection.
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS;
const NODE_ENV = process.env.NODE_ENV || 'production';
let allowedOrigins = [];

function setupOrigins(baseUrl) {
    if (NODE_ENV === 'development' || ALLOWED_ORIGINS?.trim() === '*') allowedOrigins = '*';
    else {
        const wanted = [baseUrl, ...(ALLOWED_ORIGINS || '').split(',')].map((origin) => origin.trim()).filter(Boolean);
        allowedOrigins = [...new Set(wanted.map(normalizeOrigin).filter(Boolean))];
        wanted.filter((origin) => !normalizeOrigin(origin)).forEach(
            (origin) => console.error(`Ignoring an address that is not a website in BASE_URL or ALLOWED_ORIGINS: ${origin}`));
        if (!ALLOWED_ORIGINS?.trim()) console.warn(`ALLOWED_ORIGINS is not set: only pages from ${allowedOrigins[0] || 'nowhere'} (BASE_URL) can save or follow live typing.`);
    }
    console.log("ALLOWED ORIGINS:", allowedOrigins);
    return allowedOrigins;
}

// 'https://host:port' of an address, or null when it is none ("null", which a sandboxed page sends, is none either)
function normalizeOrigin(address) {
    try {
        const { protocol, origin } = new URL(address);
        return ['http:', 'https:'].includes(protocol) ? origin : null;
    } catch {
        return null;
    }
}

// No origin at all is a script or a health check, not a page of another website: browsers always send one here.
function validateOrigin(origin) {
    return allowedOrigins === '*' || origin === undefined || allowedOrigins.includes(normalizeOrigin(origin));
}

// Reading is not checked here: a link on another website may lead to the page, the health check opens it by its address, and
// CORS already keeps the answers from other websites.
function originValidationMiddleware(req, res, next) {
    if (['GET', 'HEAD'].includes(req.method) || validateOrigin(req.headers.origin)) return next();
    console.warn('Blocked request from origin:', { origin: req.headers.origin });
    res.status(403).json({ error: 'Forbidden' });
}

function getCorsOptions(baseUrl) {
  const allowedOrigins = setupOrigins(baseUrl);
  const corsOptions = {
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  };

  return corsOptions;
}

module.exports = { getCorsOptions, originValidationMiddleware, validateOrigin };
