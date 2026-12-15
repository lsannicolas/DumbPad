const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
// Conservative email syntax check: no whitespace, control chars, commas, or angle brackets.
const EMAIL_RE = /^[^\s@,<>"'\\\x00-\x1f]+@[^\s@,<>"'\\\x00-\x1f]+\.[^\s@,<>"'\\\x00-\x1f]+$/;

function normalizeEmail(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed.length > 320) return null;
    if (!EMAIL_RE.test(trimmed)) return null;
    return trimmed;
}

function hashUserEmail(email) {
    const normalized = normalizeEmail(email);
    if (!normalized) {
        throw new Error('Invalid email address');
    }
    return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function extractVerifiedUser(req, headerName) {
    if (!headerName || typeof headerName !== 'string') return null;
    const key = headerName.trim().toLowerCase();
    if (!key) return null;
    const raw = req && req.headers ? req.headers[key] : undefined;
    if (Array.isArray(raw)) return null;
    const email = normalizeEmail(raw);
    if (!email) return null;
    return { email, userKey: hashUserEmail(email) };
}

function resolveUserDataDir(baseDataDir, userKey) {
    if (!userKey) return baseDataDir;
    if (typeof userKey !== 'string' || !SHA256_HEX_RE.test(userKey)) {
        throw new Error('Invalid user key');
    }
    return path.join(baseDataDir, 'users', userKey);
}

async function listLegacyRootFiles(baseDataDir) {
    let entries;
    try {
        entries = await fs.readdir(baseDataDir, { withFileTypes: true });
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
    return entries
        .filter((e) => e.isFile() && (e.name === 'notepads.json' || e.name.endsWith('.txt')))
        .map((e) => e.name)
        .sort();
}

async function dirHasUserData(dir) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
        if (err.code === 'ENOENT') return false;
        throw err;
    }
    return entries.some((e) => e.isFile() && (e.name === 'notepads.json' || e.name.endsWith('.txt')));
}

async function chooseBackupDir(baseDataDir) {
    const primary = path.join(baseDataDir, 'legacy-backup-pre-multiuser');
    try {
        await fs.access(primary);
        return path.join(baseDataDir, `legacy-backup-pre-multiuser-${Date.now()}`);
    } catch {
        return primary;
    }
}

/**
 * Idempotently migrate legacy root-level DumbPad files (notepads.json and *.txt)
 * into users/<sha256(ownerEmail)>/ with a verified backup first and without ever
 * clobbering existing data in the target user directory.
 */
async function migrateLegacyOwnerData({ baseDataDir, ownerEmail, migrateAllNotepadsToNameBasedFiles }) {
    if (!ownerEmail || !String(ownerEmail).trim()) {
        return { migrated: false, reason: 'no_owner_email' };
    }
    const normalized = normalizeEmail(String(ownerEmail));
    if (!normalized) {
        throw new Error('MIGRATE_OWNER_EMAIL is not a valid email address');
    }

    await fs.mkdir(baseDataDir, { recursive: true });
    const legacyFiles = await listLegacyRootFiles(baseDataDir);
    if (legacyFiles.length === 0) {
        return { migrated: false, reason: 'no_legacy_files' };
    }

    const ownerKey = hashUserEmail(normalized);
    const targetDir = resolveUserDataDir(baseDataDir, ownerKey);

    if (await dirHasUserData(targetDir)) {
        console.warn(
            `Legacy root notes found, but target user directory ${targetDir} already has data; skipping migration to avoid clobbering.`
        );
        return { migrated: false, reason: 'target_already_has_data', ownerKey, targetDir };
    }

    const backupDir = await chooseBackupDir(baseDataDir);
    await fs.mkdir(backupDir, { recursive: true });
    for (const name of legacyFiles) {
        const src = path.join(baseDataDir, name);
        const dst = path.join(backupDir, name);
        await fs.copyFile(src, dst);
        const [srcStat, dstStat] = await Promise.all([fs.stat(src), fs.stat(dst)]);
        if (srcStat.size !== dstStat.size) {
            throw new Error(`Backup verification failed for ${name}: size mismatch`);
        }
    }

    await fs.mkdir(targetDir, { recursive: true });
    for (const name of legacyFiles) {
        await fs.rename(path.join(baseDataDir, name), path.join(targetDir, name));
    }

    await fs.writeFile(
        path.join(baseDataDir, '.migrated-owner'),
        JSON.stringify(
            {
                ownerKey,
                migratedAt: new Date().toISOString(),
                fileCount: legacyFiles.length,
                backupDir: path.basename(backupDir),
            },
            null,
            2
        ) + '\n',
        'utf8'
    );

    if (typeof migrateAllNotepadsToNameBasedFiles === 'function') {
        try {
            const raw = await fs.readFile(path.join(targetDir, 'notepads.json'), 'utf8');
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed.notepads)) {
                await migrateAllNotepadsToNameBasedFiles(parsed.notepads, targetDir);
            }
        } catch (err) {
            if (err.code !== 'ENOENT') {
                console.warn('Post-migration filename normalization skipped:', err.message);
            }
        }
    }

    console.log(
        `Migrated ${legacyFiles.length} legacy Scratch files to users/${ownerKey.slice(0, 12)}... (backup: ${path.basename(backupDir)})`
    );
    return { migrated: true, ownerKey, targetDir, backupDir, files: legacyFiles };
}

module.exports = {
    SHA256_HEX_RE,
    normalizeEmail,
    hashUserEmail,
    extractVerifiedUser,
    resolveUserDataDir,
    migrateLegacyOwnerData,
};
