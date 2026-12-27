let APP_VERSION = "1.0.0"; // Default version, will be updated by server

const getCacheName = (version) => `DUMBPAD_CACHE_${version}`;

const getConfig = async () => {
  try {
    const response = await fetch("/api/config");
    const data = await response.json();
    return data;
  } catch (error) {
    console.error("Failed to fetch config:", error);
    return null; // Fallback to default version
  }
}

const getAppVersion = async () => {
  try {
    const data = await getConfig();
    if (!data || !data.version) {
      console.warn("No version found in config, using default version:", APP_VERSION);
      return APP_VERSION; // Fallback to default version
    }
    APP_VERSION = data.version; // Update global version variable
    console.log("App version fetched from config:", APP_VERSION);
    return data.version;
  } catch (error) {
    console.error("Failed to fetch app version:", error);
    return "1.0.0"; // Fallback version
  }
};

const getCurrentCacheVersion = async () => {
  const cacheNames = await caches.keys();
  const dumbpadCaches = cacheNames.filter(name => name.startsWith('DUMBPAD_CACHE_') || name.startsWith('DUMBPAD_PWA_CACHE'));
  
  if (dumbpadCaches.length === 0) {
    return null; // No cache exists
  }
  
  // Extract version from cache name (e.g., "DUMBPAD_CACHE_1.0.1" -> "1.0.1")
  const latestCache = dumbpadCaches[dumbpadCaches.length - 1];
  return latestCache.replace('DUMBPAD_CACHE_', '');
};

// Adds the files this version still lacks, and answers how many. Not only to an empty cache: the worker of the version
// before may have filled this one from its own, older list.
const completeCache = async (version) => {
  const cacheName = getCacheName(version);
  const cache = await caches.open(cacheName);
  const kept = new Set((await cache.keys()).map(({ url }) => url));
  
  try {
    const response = await fetch("/asset-manifest.json");
    const assets = await response.json();
    const assetsToCache = [
      ...assets,
      // Dynamically added packages
      "/js/marked/marked.esm.js",
      "/js/marked-extended-tables/index.js",
      "/js/marked-alert/index.js",
      "/js/marked-highlight/index.js",
      "/js/@highlightjs/highlight.min.js",
      "/css/@highlightjs/github.min.css",
      "/css/@highlightjs/github-dark.min.css",
    ];

    // If needed, cache highlight.js languages dynamically
    const configData = await getConfig();
    const highlightLanguages = configData?.highlightLanguages;
    if (highlightLanguages) {
      highlightLanguages.forEach(lang => {
        if (lang.trim()) {
          assetsToCache.push(`/js/@highlightjs/languages/${lang.trim()}.min.js`);
        }
      });
    }
    
    const missing = assetsToCache.filter((file) => !kept.has(new URL(file, self.location).href));
    console.log("Assets to cache:", { missing });
    await cache.addAll(missing);
    console.log("Cache installation complete for version:", version);
    return missing.length;
  } catch (error) {
    console.error("Failed to install cache:", error);
    throw error;
  }
};

const cleanupOldCaches = async (currentVersion) => {
  const currentCacheName = getCacheName(currentVersion);
  console.log("Cleaning up old caches, keeping current cache:", currentCacheName);

  const cacheNames = await caches.keys();
  const deletePromises = cacheNames
    .filter(name => (name.startsWith('DUMBPAD_CACHE_') || name.startsWith('DUMBPAD_PWA_CACHE')) && name !== currentCacheName)
    .map(name => {
      console.log("Deleting old cache:", name);
      return caches.delete(name);
    });

  return Promise.all(deletePromises);
};

const checkAndUpdateCache = async () => {
  console.log("Checking cache version...");
  
  const appVersion = await getAppVersion();
  const cacheVersion = await getCurrentCacheVersion();
  
  console.log("App version:", appVersion);
  console.log("Cache version:", cacheVersion);
  
  // A check that was cut short can leave a new cache that lacks files, or the old one beside the new one. The fetch
  // handler finds the oldest first, so what is left of an old version always goes, once the new one is whole.
  let added;
  try {
    added = await completeCache(appVersion);
  } catch {
    return { updated: false, firstInstall: false }; // No connection: the next check tries again
  }
  const removed = await cleanupOldCaches(appVersion);
  
  return { updated: added > 0 || removed.length > 0, firstInstall: !cacheVersion };
};

self.addEventListener("install", (event) => {
  console.log("Service worker installing...");
  // Force the waiting service worker to become the active service worker
  self.skipWaiting();
  // The files at once: the browser may keep this worker waiting while the old one is busy, and that one may have left some out.
  // Without a connection it goes on, and the check when it starts tries again.
  event.waitUntil(completeCache(APP_VERSION).catch(() => {}));
});

self.addEventListener("activate", (event) => {
  console.log("Service worker activating...");
  
  event.waitUntil(
    checkAndUpdateCache().then(({ updated, firstInstall }) => {
      // Take control of all clients immediately
      return self.clients.claim().then(() => {
        if (updated && !firstInstall) {
          // Cache was updated and it's not the first install - reload page
          console.log("Cache updated - notifying clients to reload");
          self.clients.matchAll().then(clients => {
            clients.forEach(client => {
              client.postMessage({ 
                type: 'CACHE_UPDATED', 
                reload: true,
                version: APP_VERSION
              });
            });
          });
        } else if (updated && firstInstall) {
          // First install - just notify, don't reload
          console.log("Cache installed for first time");
          self.clients.matchAll().then(clients => {
            clients.forEach(client => {
              client.postMessage({ 
                type: 'CACHE_INSTALLED', 
                reload: false,
                version: APP_VERSION
              });
            });
          });
        }
      });
    })
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.mode === 'navigate' && url.origin === self.location.origin && url.pathname === '/') {
    // A pad link has a query string. Keep it in the address bar and load just the app shell when offline.
    event.respondWith(fetch(request).catch(async () => (await caches.match('/index.html', { ignoreVary: true })) || Response.error()));
    return;
  }
  event.respondWith(
    // ignoreVary: a file kept from an answer that varied by origin is still that file, for a script's import too
    caches.match(event.request, { ignoreVary: true }).then((cachedResponse) => {
      return cachedResponse || fetch(event.request);
    })
  );
});

// Handle version check requests from the main thread
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === 'CHECK_VERSION') {
    checkAndUpdateCache().then(({ updated, firstInstall }) => {
      event.ports[0].postMessage({
        updated,
        firstInstall,
        version: APP_VERSION
      });
    });
  }
});
