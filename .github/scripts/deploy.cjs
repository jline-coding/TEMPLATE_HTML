const fs = require('fs');
const path = require('path');
const os = require('os');
const ftp = require('basic-ftp');
const { execSync } = require('child_process');
const crypt = require('apache-crypt');
const crypto = require('crypto');
const https = require('https');
const http = require('http');

// Unique temp directory per deploy run to prevent race conditions
const DEPLOY_ID = crypto.randomBytes(4).toString('hex');
const TMP_DIR = path.join(os.tmpdir(), `deploy_${DEPLOY_ID}`);
fs.mkdirSync(TMP_DIR, { recursive: true });

const PROTECTED_FILES = ['.repo_lock', '.htaccess', '.htpasswd', '.deploy_sha', '.deploy_manifest.json'];
const HTACCESS_BEGIN_MARKER = '# BEGIN AUTO BASIC AUTH';
const HTACCESS_END_MARKER = '# END AUTO BASIC AUTH';

/** Mailform Pro deploy policy shared with deploy-rsync.sh (loaded when the deploy starts). */
function mailformproTools() {
    return require(path.join(__dirname, 'mailformpro.cjs'));
}

/** Server-side runtime data (Mailform Pro logs/uploads, iplogs counters) that a deploy never overwrites or deletes. */
function isRuntimeData(relPath) {
    const rel = String(relPath).replace(/\\/g, '/');
    return /(^|\/)mailformpro\/data(\/|$)/.test(rel) || /(^|\/)iplogs\/[^/]*\.dat\.cgi$/.test(rel);
}

/** True when the remote file exists (FTP SIZE succeeds). */
async function remoteFileExists(client, ftpRoot, remotePath) {
    await client.cd(ftpRoot);
    const exists = await client.size(remotePath).then(() => true, () => false);
    await client.cd(ftpRoot);
    return exists;
}

/** Uploads runtime data files that do not exist on the server yet (new log files, empty counters). */
async function seedRuntimeData(client, ftpRoot, localDir, remoteDir) {
    let seeded = 0;
    for (const relPath of walkDir(localDir)) {
        if (!isRuntimeData(relPath)) continue;
        const remotePath = `${remoteDir}/${relPath}`;
        if (await remoteFileExists(client, ftpRoot, remotePath)) continue;
        await client.ensureDir(path.posix.dirname(remotePath));
        await client.cd(ftpRoot);
        await client.uploadFrom(path.join(localDir, relPath), remotePath);
        seeded++;
        console.log(`   >> ${relPath} (new data file)`);
    }
    return seeded;
}

/**
 * Applies the Mailform Pro permission plan with SITE CHMOD (the FTP user owns the files).
 * Returns the paths that could not be changed.
 */
async function applyMailformproPermissions(client, ftpRoot, localDir, remoteDir, mode) {
    const plan = mailformproTools().permissionPlan(localDir, mode);
    const failed = [];
    for (const { rel, mode: octal } of plan) {
        try {
            await client.cd(ftpRoot);
            await client.send(`SITE CHMOD ${octal} ${remoteDir}/${rel}`);
        } catch (err) {
            failed.push({ rel, octal, reason: err.message });
        }
    }
    await client.cd(ftpRoot);
    return { total: plan.length, failed };
}

/** Applies and reports Mailform Pro permissions; a failure marks the deploy as failed. */
async function reportMailformproPermissions(client, ftpRoot, localDir, remoteDir, mode) {
    console.log(`Mailform Pro permissions (mode: ${mode})...`);
    const result = await applyMailformproPermissions(client, ftpRoot, localDir, remoteDir, mode);
    if (result.total === 0) {
        console.log('   [INFO] Mailform Pro is not used in this site.');
    } else if (result.failed.length === 0) {
        console.log(`   [OK] Mailform Pro permissions applied (${result.total} paths).`);
    } else {
        for (const item of result.failed.slice(0, 10)) console.error(`   [ERROR] ${item.rel}: SITE CHMOD ${item.octal} failed (${item.reason})`);
        console.error(`   [ERROR] ${result.failed.length} of ${result.total} Mailform Pro path(s) could not be changed. Set them in the server file manager, or set mailformpro_permissions in deploy-config.json.`);
        process.exitCode = 1;
    }
}

/**
 * Hash password using apr1 (MD5-APR1) algorithm for .htpasswd.
 * Tries openssl first (strong), falls back to apache-crypt (DES) for compatibility.
 */
function hashPassword(password) {
    try {
        return execSync(`openssl passwd -apr1 "${password.replace(/"/g, '\\"')}"`, { encoding: 'utf8' }).trim();
    } catch {
        console.warn('[WARN] openssl not available, falling back to DES hash (weaker)');
        return crypt(password);
    }
}

function normalizeLf(text) {
    return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function hasAutoBasicAuthMarker(text) {
    return /^# BEGIN AUTO BASIC AUTH\s*$/m.test(normalizeLf(text));
}

function stripAutoBasicAuth(text) {
    const lines = normalizeLf(text).split('\n');
    const kept = [];
    let skip = false;
    for (const line of lines) {
        if (/^# BEGIN AUTO BASIC AUTH\s*$/.test(line)) {
            skip = true;
            continue;
        }
        if (/^# END AUTO BASIC AUTH\s*$/.test(line)) {
            skip = false;
            continue;
        }
        if (!skip) kept.push(line);
    }
    while (kept.length && /^\s*$/.test(kept[0])) kept.shift();
    while (kept.length && /^\s*$/.test(kept[kept.length - 1])) kept.pop();
    return kept.join('\n');
}

function buildBasicAuthBlock(authUserFilePath) {
    return [
        HTACCESS_BEGIN_MARKER,
        '<Files ~ "^\\.">',
        'Deny from all',
        '</Files>',
        'AuthType Basic',
        'AuthName "Restricted Area"',
        `AuthUserFile ${authUserFilePath}`,
        'Require valid-user',
        HTACCESS_END_MARKER,
    ].join('\n');
}

function composeHtaccess(basicAuthBlock, customContent) {
    const auth = (basicAuthBlock || '').trim();
    const body = stripAutoBasicAuth(customContent);
    if (auth && body) return `${auth}\n\n${body}\n`;
    if (auth) return `${auth}\n`;
    if (body) return `${body}\n`;
    return '';
}

/**
 * Validate and resolve the optional "htaccess" setting before any network connection.
 * Supports: "merge" (default), "basic_auth_only", "preserve", or a safe relative file path inside cwd.
 */
function resolveHtaccessConfig(rawValue, sourceFolder, cwd = process.cwd()) {
    const value = (rawValue === undefined || rawValue === null || String(rawValue).trim() === '')
        ? 'merge'
        : String(rawValue).trim();

    if (value === 'merge') {
        return { mode: 'merge', sourceFile: path.resolve(cwd, sourceFolder, '.htaccess') };
    }
    if (value === 'basic_auth_only') {
        return { mode: 'basic_auth_only', sourceFile: null };
    }
    if (value === 'preserve') {
        return { mode: 'preserve', sourceFile: null };
    }

    const forbiddenPattern = /^(\.git(\/|$)|\.env($|\.)|node_modules(\/|$)|\.htpasswd$)/;
    if (
        !/^[a-zA-Z0-9_./-]+$/.test(value) ||
        value.startsWith('/') ||
        /(^|\/)\.\.(\/|$)/.test(value) ||
        forbiddenPattern.test(value)
    ) {
        throw new Error(
            `[SECURITY P0] htaccess "${value}" is invalid or contains path traversal! ` +
            'Allowed: "merge", "basic_auth_only", "preserve", or a safe relative file path inside the repo.'
        );
    }

    const resolvedCwd = path.resolve(cwd);
    const resolvedTarget = path.resolve(resolvedCwd, value);
    const relTarget = path.relative(resolvedCwd, resolvedTarget);
    if (!relTarget || relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
        throw new Error(`[SECURITY P0] htaccess "${value}" points outside the project folder!`);
    }

    if (!fs.existsSync(resolvedTarget)) {
        throw new Error(`Custom htaccess file not found: "${value}"!`);
    }

    if (typeof fs.statSync === 'function' && !fs.statSync(resolvedTarget).isFile()) {
        throw new Error(`htaccess path "${value}" is not a valid file!`);
    }

    if (typeof fs.realpathSync === 'function') {
        const realCwd = fs.realpathSync(resolvedCwd);
        const realTarget = fs.realpathSync(resolvedTarget);
        const realRel = path.relative(realCwd, realTarget);
        if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
            throw new Error(`[SECURITY P0] htaccess symlink "${value}" points outside the project folder!`);
        }
    }

    return { mode: 'file', sourceFile: resolvedTarget };
}

/**
 * Synchronize .htpasswd & .htaccess on FTP server according to resolved htaccess mode.
 */
async function syncHtaccessFtp(client, ftpRoot, targetDir, config, serverInfo, htaccessResolved) {
    console.log(`Syncing .htpasswd & .htaccess (mode: ${htaccessResolved.mode})...`);
    await client.cd(ftpRoot);

    let basicAuthBlock = '';
    if (config.basic_auth) {
        const hashedPass = hashPassword(config.basic_auth.password);
        const htpasswdLocal = path.join(TMP_DIR, '.htpasswd');
        fs.writeFileSync(htpasswdLocal, `${config.basic_auth.username}:${hashedPass}\n`);
        await client.uploadFrom(htpasswdLocal, `${targetDir}/.htpasswd`);
        basicAuthBlock = buildBasicAuthBlock(`${serverInfo.root_path}/${config.project_dir}/.htpasswd`);
    } else {
        try { await client.remove(`${targetDir}/.htpasswd`); } catch (e) {}
    }

    if (htaccessResolved.mode === 'preserve') {
        const remoteLocal = path.join(TMP_DIR, '.htaccess.remote');
        let remoteRaw = null;
        try {
            await client.cd(ftpRoot);
            await client.downloadTo(remoteLocal, `${targetDir}/.htaccess`);
            remoteRaw = fs.readFileSync(remoteLocal, 'utf8');
        } catch {
            remoteRaw = null;
        }
        await client.cd(ftpRoot);

        const hasMarker = remoteRaw !== null && hasAutoBasicAuthMarker(remoteRaw);
        const preservedBody = remoteRaw !== null ? stripAutoBasicAuth(remoteRaw) : '';

        if (basicAuthBlock) {
            const finalContent = composeHtaccess(basicAuthBlock, preservedBody);
            const htaccessLocal = path.join(TMP_DIR, '.htaccess');
            fs.writeFileSync(htaccessLocal, finalContent);
            await client.uploadFrom(htaccessLocal, `${targetDir}/.htaccess`);
            console.log('[OK] .htaccess Basic Auth block updated; server rules kept (mode: preserve).');
        } else if (hasMarker) {
            if (preservedBody) {
                const htaccessLocal = path.join(TMP_DIR, '.htaccess');
                fs.writeFileSync(htaccessLocal, `${preservedBody}\n`);
                await client.uploadFrom(htaccessLocal, `${targetDir}/.htaccess`);
                console.log('[OK] Removed the auto Basic Auth block; server rules kept (mode: preserve).');
            } else {
                try { await client.remove(`${targetDir}/.htaccess`); } catch (e) {}
                console.log('[OK] Removed .htaccess (it only held the auto Basic Auth block).');
            }
        } else {
            console.log('[INFO] htaccess=preserve -> keeping the existing .htaccess on the server.');
        }
        return;
    }

    let customRaw = '';
    if (htaccessResolved.sourceFile && fs.existsSync(htaccessResolved.sourceFile)) {
        customRaw = fs.readFileSync(htaccessResolved.sourceFile, 'utf8');
    }

    const finalContent = composeHtaccess(basicAuthBlock, customRaw);
    if (finalContent) {
        const htaccessLocal = path.join(TMP_DIR, '.htaccess');
        fs.writeFileSync(htaccessLocal, finalContent);
        await client.uploadFrom(htaccessLocal, `${targetDir}/.htaccess`);
        console.log(`[OK] .htaccess synced (mode: ${htaccessResolved.mode}).`);
    } else {
        try { await client.remove(`${targetDir}/.htaccess`); } catch (e) {}
        console.log('[INFO] Removed .htaccess (no basic_auth and no source .htaccess rules).');
    }
}

// ─────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────

/**
 * Walk a local directory recursively, returning all file paths (relative to dir).
 */
function walkDir(dir, baseDir = dir) {
    const results = [];
    if (!fs.existsSync(dir)) return results;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...walkDir(fullPath, baseDir));
        } else {
            results.push(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
        }
    }
    return results;
}

/**
 * Try downloading a file from multiple remote paths (fallback chain).
 * Returns true if any path succeeds, false otherwise.
 */
async function tryDownloadFrom(client, localPath, remotePaths, ftpRoot, targetDir) {
    for (const remotePath of remotePaths) {
        try {
            // If path starts with ftpRoot context, navigate there first
            if (remotePath.startsWith(ftpRoot) || remotePath.includes('/')) {
                await client.cd(ftpRoot);
            }
            await client.downloadTo(localPath, remotePath);
            await client.cd(targetDir);
            return true;
        } catch {
            // Try next path
        }
    }
    // Ensure we're back at targetDir even if all failed
    try { await client.cd(targetDir); } catch {}
    return false;
}

/**
 * Validate deploy-config.json structure.
 * Returns an array of error messages (empty = valid).
 */
function validateConfig(config) {
    const errors = [];

    if (!config.server || typeof config.server !== 'string') {
        errors.push('Missing field "server" (string)');
    }
    if (!config.project_dir || typeof config.project_dir !== 'string') {
        errors.push('Missing field "project_dir" (string)');
    }
    if (!config.source_folder || typeof config.source_folder !== 'string') {
        errors.push('Missing field "source_folder" (string)');
    }
    if (config.basic_auth) {
        if (!config.basic_auth.username || !config.basic_auth.password) {
            errors.push('Field "basic_auth", when set, must contain "username" and "password"');
        }
    }
    if (config.htaccess !== undefined && typeof config.htaccess !== 'string') {
        errors.push('Field "htaccess", when set, must be a string');
    }
    if (config.mailformpro_permissions != null && config.mailformpro_permissions !== 'standard' && config.mailformpro_permissions !== 'suexec') {
        errors.push('Field "mailformpro_permissions" must be "standard" or "suexec"');
    }

    return errors;
}

/**
 * Generate manifest (file list with MD5 hashes) from a local directory.
 * Used to compare actual files between deploys.
 */
function generateManifest(dir) {
    const manifest = {};
    const files = walkDir(dir);
    for (const relPath of files) {
        const fullPath = path.join(dir, relPath);
        const hash = crypto.createHash('md5').update(fs.readFileSync(fullPath)).digest('hex');
        manifest[relPath] = hash;
    }
    return manifest;
}

/**
 * Compare 2 manifests, return lists of added / modified / deleted files.
 */
function diffManifest(oldManifest, newManifest) {
    const added = [];
    const modified = [];
    const deleted = [];

    for (const file of Object.keys(newManifest)) {
        if (!(file in oldManifest)) {
            added.push(file);
        } else if (oldManifest[file] !== newManifest[file]) {
            modified.push(file);
        }
    }

    for (const file of Object.keys(oldManifest)) {
        if (!(file in newManifest)) {
            deleted.push(file);
        }
    }

    return { added, modified, deleted };
}

// ─────────────────────────────────────────────
// FTP Upload (recursive directory)
// ─────────────────────────────────────────────

/**
 * Upload all files from a local directory to FTP (recursive).
 */
async function uploadDirectory(client, localDir, remoteDir, ftpRoot, skip = null) {
    const files = walkDir(localDir);
    let uploadCount = 0;

    for (const relPath of files) {
        if (PROTECTED_FILES.includes(relPath) || relPath.startsWith('.deploy/')) continue;
        if (skip && skip(relPath)) continue;
        const localFilePath = path.join(localDir, relPath);
        const remoteFilePath = `${remoteDir}/${relPath}`;

        const remoteFileDir = path.posix.dirname(remoteFilePath);
        await client.cd(ftpRoot);
        await client.ensureDir(remoteFileDir);
        await client.cd(ftpRoot);

        await client.uploadFrom(localFilePath, remoteFilePath);
        uploadCount++;
        console.log(`   >> ${relPath}`);
    }

    console.log(`   Total: ${uploadCount} files uploaded.`);
}

// ─────────────────────────────────────────────
// ZIP Upload + PHP Extraction (Fast bulk deploy)
// ─────────────────────────────────────────────

/**
 * Create ZIP from local dir, upload to FTP, extract via PHP on server.
 * ~10-50x faster than uploading individual files.
 * Auto-fallback to uploadDirectory if failed.
 */
async function uploadViaZip(client, localDir, remoteDir, ftpRoot, config, serverInfo, keepRuntimeData = false) {
    const zipPath = path.join(TMP_DIR, '_deploy_bundle.zip');
    const token = crypto.randomBytes(16).toString('hex');
    const filenameToken = crypto.randomBytes(16).toString('hex');
    const phpFilename = `_extract_${filenameToken}.php`;
    const phpRemotePath = `${remoteDir}/${phpFilename}`;

    try {
        // 1. Create ZIP (exclude root protected files only so subdirectory .htaccess files are preserved)
        console.log('Compressing source into ZIP...');
        try { fs.unlinkSync(zipPath); } catch { /* ignore */ }
        execSync(
            `cd "${localDir}" && zip -r "${zipPath}" . -x '.htaccess' '.htpasswd' '.repo_lock' '.deploy_sha' '.deploy_manifest.json' '.deploy/*' '.DS_Store' '*/.DS_Store'` +
                (keepRuntimeData ? ` '*mailformpro/data/*' '*iplogs/*.dat.cgi'` : ''),
            { stdio: 'pipe' }
        );
        const zipSize = fs.statSync(zipPath).size;
        console.log(`   ZIP size: ${(zipSize / 1024 / 1024).toFixed(2)} MB`);

        // 2. Upload ZIP
        console.log('Uploading ZIP to server...');
        await client.uploadFrom(zipPath, `${remoteDir}/_deploy_bundle.zip`);
        console.log('   [OK] ZIP upload complete.');

        // 3. Create and upload PHP extractor (self-destructs after use, expires 5min)
        const phpContent = `<?php
// Auto-generated deploy extractor - self-destructs after use
header('Content-Type: application/json');

// Auto-expire after 5 minutes
if (time() - filemtime(__FILE__) > 300) {
    @unlink(__DIR__ . '/_deploy_bundle.zip');
    @unlink(__FILE__);
    http_response_code(410);
    echo json_encode(['ok' => false, 'error' => 'Expired']);
    exit;
}

if (!isset($_SERVER['HTTP_X_DEPLOY_TOKEN']) || $_SERVER['HTTP_X_DEPLOY_TOKEN'] !== '${token}') {
    http_response_code(403);
    echo json_encode(['ok' => false, 'error' => 'Invalid token']);
    exit;
}

$zip = new ZipArchive;
$zipFile = __DIR__ . '/_deploy_bundle.zip';

if (!file_exists($zipFile)) {
    echo json_encode(['ok' => false, 'error' => 'ZIP not found']);
    exit;
}

if ($zip->open($zipFile) === TRUE) {
    $zip->extractTo(__DIR__);
    $count = $zip->numFiles;
    $zip->close();

    unlink($zipFile);
    unlink(__FILE__);
    echo json_encode(['ok' => true, 'files' => $count]);
} else {
    echo json_encode(['ok' => false, 'error' => 'Extract failed']);
}
?>`;
        fs.writeFileSync(path.join(TMP_DIR, '_extractor.php'), phpContent);
        await client.uploadFrom(path.join(TMP_DIR, '_extractor.php'), phpRemotePath);
        console.log('   [OK] PHP extractor uploaded.');

        // 4. Call PHP via HTTP to extract
        const domain = serverInfo.host.replace(/^ftp\./i, '');
        const webPath = serverInfo.root_path.replace(/^.*?\/public_html\/?/, '/');
        const siteUrl = `https://${domain}${webPath}`;
        const extractUrl = `${siteUrl}/${config.project_dir}/${phpFilename}`;
        console.log(`Calling PHP extractor (Header-Auth): ${domain}${webPath}/${config.project_dir}/_extract_***.php`);

        const result = await httpGet(extractUrl, {
            'X-Deploy-Token': token
        }, config.basic_auth);
        const parsed = JSON.parse(result);

        if (parsed.ok) {
            console.log(`   [OK] Extracted successfully: ${parsed.files} files.`);
        } else {
            throw new Error(`PHP extraction error: ${parsed.error}`);
        }

    } catch (err) {
        console.warn(`[WARN] ZIP deploy failed: ${err.message}`);
        console.log('Fallback: uploading files one by one...');

        // Cleanup ZIP + PHP on server
        try { await client.remove(`${remoteDir}/_deploy_bundle.zip`); } catch { /* ignore */ }
        try { await client.remove(phpRemotePath); } catch { /* ignore */ }

        // Fallback
        await uploadDirectory(client, localDir, remoteDir, ftpRoot, keepRuntimeData ? isRuntimeData : null);
    } finally {
        // Cleanup local
        try { fs.unlinkSync(zipPath); } catch { /* ignore */ }
        try { fs.unlinkSync(path.join(TMP_DIR, '_extractor.php')); } catch { /* ignore */ }
    }
}

/**
 * HTTP GET request with custom headers, Basic Auth + follow redirects.
 */
function httpGet(url, customHeaders = {}, basicAuth = null, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        if (maxRedirects <= 0) {
            return reject(new Error('Too many redirects'));
        }

        const urlObj = new URL(url);
        const mod = urlObj.protocol === 'https:' ? https : http;
        
        if (urlObj.protocol !== 'https:') {
            console.warn('⚠️  [SECURITY WARNING] Calling the extractor over HTTP (not HTTPS). Data may be intercepted!');
        }

        const options = {
            hostname: urlObj.hostname,
            port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
            path: urlObj.pathname + urlObj.search,
            method: 'GET',
            headers: { ...customHeaders },
            rejectUnauthorized: false, // WARNING: SSL verification disabled for compatibility
        };

        if (basicAuth) {
            const creds = Buffer.from(`${basicAuth.username}:${basicAuth.password}`).toString('base64');
            options.headers['Authorization'] = `Basic ${creds}`;
        }

        const req = mod.request(options, (res) => {
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
                const redirectUrl = new URL(res.headers.location, url).toString();
                console.log(`   -> Redirect: ${redirectUrl}`);
                return httpGet(redirectUrl, customHeaders, basicAuth, maxRedirects - 1).then(resolve, reject);
            }

            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(data);
                } else {
                    reject(new Error(`HTTP ${res.statusCode}: ${data.substring(0, 200)}`));
                }
            });
        });

        req.on('error', reject);
        req.setTimeout(60000, () => {
            req.destroy();
            reject(new Error('HTTP request timeout (60s)'));
        });
        req.end();
    });
}

// ─────────────────────────────────────────────
// FTP Connection with Retry
// ─────────────────────────────────────────────

/**
 * Connect to FTP with retry logic (max 3 attempts).
 */
async function connectWithRetry(client, serverInfo, maxRetries = 3) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            console.log(`Connecting to FTP (attempt ${attempt}/${maxRetries})...`);
            await client.access({
                host: serverInfo.host,
                user: serverInfo.user,
                password: serverInfo.pass,
                secure: true,
                secureOptions: { rejectUnauthorized: false }, // WARNING: SSL verification disabled for compatibility
            });
            console.log(`[OK] FTP connected: ${serverInfo.host}`);
            return;
        } catch (err) {
            console.error(`[WARN] Attempt ${attempt} failed: ${err.message}`);
            if (attempt === maxRetries) {
                throw new Error(`Could not connect to FTP after ${maxRetries} attempts: ${err.message}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 3000));
        }
    }
}

// ─────────────────────────────────────────────
// Main Deploy Logic
// ─────────────────────────────────────────────

async function runDeploy() {
    console.log('');
    console.log('================================================');
    console.log('   SAFE DEPLOY SYSTEM - STARTING');
    console.log('================================================');
    console.log('');

    // --- Read & validate config ---
    if (!fs.existsSync('deploy-config.json')) {
        console.error('[ERROR] deploy-config.json not found!');
        process.exit(1);
    }

    const rawConfig = JSON.parse(fs.readFileSync('deploy-config.json', 'utf8'));

    // --- Detect deploy environment ---
    const deployEnv = process.env.DEPLOY_ENV || 'production';
    const branch = process.env.DEPLOY_BRANCH || '';
    console.log(`Branch: ${branch || '(unknown)'} -> Environment: ${deployEnv.toUpperCase()}`);

    const envConfig = rawConfig[deployEnv];
    if (!envConfig) {
        console.error(`[ERROR] Config "${deployEnv}" not found in deploy-config.json!`);
        console.error(`   Add a "${deployEnv}" block with: server, project_dir, basic_auth.`);
        process.exit(1);
    }

    // Merge shared + environment config
    const config = {
        source_folder: (rawConfig.source_folder && rawConfig.source_folder.trim() !== "") ? rawConfig.source_folder : "public",
        build_command: rawConfig.build_command,
        server: envConfig.server,
        project_dir: envConfig.project_dir || rawConfig.project_dir,
        basic_auth: envConfig.basic_auth,
        htaccess: envConfig.htaccess !== undefined ? envConfig.htaccess : (rawConfig.htaccess !== undefined ? rawConfig.htaccess : 'merge'),
        mailformpro_permissions: envConfig.mailformpro_permissions || rawConfig.mailformpro_permissions || 'standard',
    };
    // DEPLOY_DRY_RUN=true lists what would change on the server without writing anything.
    const dryRun = process.env.DEPLOY_DRY_RUN === 'true';
    if (dryRun) console.log('DRY RUN: nothing is written to the server.');

    // Helper to mask project directory to prevent leaking server structure
    const maskedDir = config.project_dir.length > 5 
        ? config.project_dir.substring(0, 3) + '***' + config.project_dir.slice(-2)
        : '***';

    console.log(`   Server: ${config.server}`);
    console.log(`   Directory: ${maskedDir}`);
    console.log(`   Htaccess: ${config.htaccess || 'merge'}`);
    console.log('');

    // VALIDATION
    const configErrors = validateConfig(config);
    if (configErrors.length > 0) {
        console.error('[ERROR] Invalid deploy-config.json:');
        configErrors.forEach((e) => console.error(`   - ${e}`));
        process.exit(1);
    }

    // SECURITY LAYER 1: PATH TRAVERSAL PROTECTION
    const isValidDir = /^[a-zA-Z0-9_.-]+$/.test(config.project_dir)
        && config.project_dir !== '.' && config.project_dir !== '..';
    if (!isValidDir) {
        console.error(`[ERROR] CRITICAL: project_dir "${config.project_dir}" is INVALID!`);
        console.error(`   Only alphanumeric, dot (.), dash (-), underscore (_) allowed.`);
        console.error(`   Server protection: auto-terminated.`);
        process.exit(1);
    }

    if (!fs.existsSync(config.source_folder)) {
        console.error(`[ERROR] Source folder "${config.source_folder}" does not exist!`);
        console.error(`   Make sure the source is built, or check the source_folder name.`);
        process.exit(1);
    }

    // Validate source_folder: must be a safe directory name strictly inside repo root, no path traversal or forbidden roots
    const forbiddenSourceDirs = new Set(['', '.', '..', 'src', 'scripts', '.git', 'node_modules', 'workbench']);
    const normSource = path.normalize(config.source_folder).trim();
    const resolvedSource = path.resolve(normSource);
    const resolvedCwd = path.resolve(process.cwd());
    const relSource = path.relative(resolvedCwd, resolvedSource);

    if (
        forbiddenSourceDirs.has(normSource.toLowerCase()) ||
        !/^[a-zA-Z0-9_-]+$/.test(normSource) ||
        !relSource ||
        relSource.startsWith('..') ||
        path.isAbsolute(relSource) ||
        resolvedSource === resolvedCwd
    ) {
        console.error(`[ERROR] [SECURITY P0] source_folder "${config.source_folder}" is unsafe or contains path traversal!`);
        process.exit(1);
    }

    // Validate & resolve htaccess configuration BEFORE connecting to FTP
    let htaccessResolved;
    try {
        htaccessResolved = resolveHtaccessConfig(config.htaccess, config.source_folder, process.cwd());
    } catch (err) {
        console.error(`[ERROR] ${err.message}`);
        process.exit(1);
    }

    // Read server config from the parsed environment variables
    const serverInfo = {
        host: process.env.SSH_HOST || '',
        user: process.env.SSH_USER || '',
        pass: process.env.SSH_PASS || '',
        root_path: process.env.ROOT_PATH || '',
        ftp_dir: process.env.FTP_DIR || '',
        ftp_git: process.env.FTP_GIT || null,
        ssh_port: process.env.SSH_PORT || '22'
    };
    const targetDir = `${serverInfo.ftp_dir}/${config.project_dir}`;
    
    let remoteMetaDir;
    if (serverInfo.ftp_git) {
        remoteMetaDir = `${serverInfo.ftp_git}/.deploy/${config.project_dir}`;
    } else {
        remoteMetaDir = `${targetDir}/.deploy`;
    }

    console.log(`Config:`);
    console.log(`   Server: ${serverInfo.host}`);
    console.log(`   FTP Dir: ${targetDir}`);
    console.log(`   Meta Dir: ${remoteMetaDir}`);
    console.log(`   Source: ${config.source_folder}/`);
    console.log('');

    // --- FTP Connect ---
    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
        await connectWithRetry(client, serverInfo);

        const ftpRoot = await client.pwd();

        // CGI scripts with CRLF line endings fail on the server (500).
        const converted = mailformproTools().normalizeLineEndings(config.source_folder);
        if (converted.length) console.log(`[OK] Converted ${converted.length} CGI/Perl file(s) to LF line endings.`);

        // SECURITY LAYER 2: REPO LOCK (prevent accidental overwrite)
        // Lock ID = repo + environment (e.g. "user/repo:production")
        // Prevents staging from overwriting production even with same repo
        const lockId = `${process.env.GITHUB_REPO}:${deployEnv}`;
        let isFirstDeploy = false;
        let dirExists = true;

        try {
            await client.cd(targetDir);
        } catch (e) {
            // Directory does not exist -> safe for first deploy
            dirExists = false;
        }

        if (dirExists) {
            // Directory exists -> MUST have matching .repo_lock
            try {
                const lockFileLocal = path.join(TMP_DIR, '.repo_lock');
                try {
                    await client.cd(ftpRoot);
                    await client.downloadTo(lockFileLocal, `${remoteMetaDir}/.repo_lock`);
                    await client.cd(targetDir);
                } catch (e1) {
                    try {
                        await client.cd(targetDir); // Return to targetDir after e1 fails
                        await client.downloadTo(lockFileLocal, '.deploy/.repo_lock');
                    } catch (e2) {
                        await client.downloadTo(lockFileLocal, '.repo_lock'); // Fallback
                    }
                }
                const lockOwner = fs.readFileSync(lockFileLocal, 'utf8').trim();

                // Backward compatibility: accept an old lockOwner without :env when the repo matches
                if (lockOwner !== lockId && lockOwner !== process.env.GITHUB_REPO) {
                    throw new Error(
                        `[SECURITY] Directory [${config.project_dir}] belongs to [${lockOwner}]. ` +
                        `Current: [${lockId}]. DEPLOY CANCELLED!`
                    );
                }
                console.log(`[OK] Repo lock matched [${lockOwner}] - safe to proceed.`);
            } catch (err) {
                if (err.message.includes('[SECURITY]')) throw err;

                // Directory exists but NO .repo_lock -> BLOCK
                console.error('========================================');
                console.error('   [ERROR] DIRECTORY ALREADY EXISTS');
                console.error('========================================');
                console.error(`Directory [${config.project_dir}] already exists on server but has no .repo_lock file.`);
                console.error('This means it was created manually or by another system.');
                console.error('');
                console.error('Options:');
                console.error('  1. Delete the directory on server manually, then re-deploy.');
                console.error('  2. Add .repo_lock file manually with content: ' + lockId);
                console.error('');
                console.error('DEPLOY CANCELLED to prevent data loss.');
                process.exit(1);
            }
        } else {
            isFirstDeploy = true;
            console.log('[INFO] Directory does not exist - first deploy.');
        }

        // ════════════════════════════════════════
        // MODE 1: FIRST DEPLOY
        // ════════════════════════════════════════
        if (isFirstDeploy) {
            console.log('');
            console.log('--- FIRST DEPLOY: Setup structure & security ---');
            if (dryRun) {
                const files = walkDir(config.source_folder);
                files.slice(0, 50).forEach((f) => console.log(`   + ${f}`));
                console.log(`[INFO] ${files.length} file(s) would be uploaded.`);
                console.log('[OK] DRY RUN finished - nothing was written to the server.');
                return;
            }

            await client.cd(ftpRoot);
            await client.ensureDir(targetDir);
            await client.cd(ftpRoot);
            await client.ensureDir(remoteMetaDir);
            await client.cd(ftpRoot);

            // 1. Create repo lock
            console.log('Creating .repo_lock...');
            fs.writeFileSync(path.join(TMP_DIR, '.repo_lock'), lockId);
            await client.uploadFrom(path.join(TMP_DIR, '.repo_lock'), `${remoteMetaDir}/.repo_lock`);

            // 2. Upload all source FIRST (so custom .htaccess redirects/rules cannot interfere with PHP extractor)
            console.log(`Uploading all files from ${config.source_folder}/...`);
            await uploadViaZip(client, config.source_folder, targetDir, ftpRoot, config, serverInfo);

            // 3. Sync .htpasswd & .htaccess according to configured mode
            await syncHtaccessFtp(client, ftpRoot, targetDir, config, serverInfo, htaccessResolved);

            // 4. Save manifest (file list + hashes)
            console.log('Saving manifest...');
            const manifest = generateManifest(config.source_folder);
            fs.writeFileSync(path.join(TMP_DIR, '.deploy_manifest.json'), JSON.stringify(manifest));
            await client.uploadFrom(path.join(TMP_DIR, '.deploy_manifest.json'), `${remoteMetaDir}/.deploy_manifest.json`);
            console.log(`   Manifest: ${Object.keys(manifest).length} files.`);

            // 6. Save deploy SHA
            const currentSha = execSync('git rev-parse HEAD').toString().trim();
            fs.writeFileSync(path.join(TMP_DIR, '.deploy_sha'), currentSha);
            await client.uploadFrom(path.join(TMP_DIR, '.deploy_sha'), `${remoteMetaDir}/.deploy_sha`);
            console.log(`SHA saved: ${currentSha.substring(0, 8)}`);

            await reportMailformproPermissions(client, ftpRoot, config.source_folder, targetDir, config.mailformpro_permissions);

            console.log('');
            console.log('[OK] First deploy completed!');
        }

        // ════════════════════════════════════════
        // MODE 2: SMART UPDATE (MANIFEST COMPARISON)
        // Only upload actually changed files, works with build step
        // ════════════════════════════════════════
        else {
            console.log('');
            console.log('--- UPDATE: Comparing manifest files ---');

            if (!dryRun) {
                await client.cd(ftpRoot);
                await client.ensureDir(remoteMetaDir);
                await client.cd(ftpRoot);
            }

            // Check SHA - quick skip if no changes (still re-syncs .htaccess)
            let lastDeployedSha = '';
            const shaLocalPath = path.join(TMP_DIR, '.deploy_sha');
            const shaFound = await tryDownloadFrom(client, shaLocalPath, [
                `${remoteMetaDir}/.deploy_sha`,
                '.deploy/.deploy_sha',
                '.deploy_sha'
            ], ftpRoot, targetDir);

            if (shaFound) {
                const rawSha = fs.readFileSync(shaLocalPath, 'utf8').trim();
                if (/^[0-9a-f]{40}$/i.test(rawSha)) {
                    lastDeployedSha = rawSha;
                    console.log(`Previous SHA: ${lastDeployedSha.substring(0, 8)}`);
                }
            } else {
                console.log('[INFO] .deploy_sha not found.');
            }

            const currentSha = execSync('git rev-parse HEAD').toString().trim();
            console.log(`Current SHA:  ${currentSha.substring(0, 8)}`);

            if (lastDeployedSha === currentSha) {
                if (dryRun) {
                    console.log('[INFO] SHA matched - nothing to update.');
                    return;
                }
                await syncHtaccessFtp(client, ftpRoot, targetDir, config, serverInfo, htaccessResolved);
                console.log('[INFO] SHA matched - nothing to update.');
                return;
            }

            // --- Generate current manifest from built source ---
            console.log('Scanning current files...');
            const currentManifest = generateManifest(config.source_folder);
            const totalFiles = Object.keys(currentManifest).length;
            console.log(`   Total: ${totalFiles} files.`);

            // --- Download old manifest from server ---
            let oldManifest = null;
            const manifestLocalPath = path.join(TMP_DIR, '.deploy_manifest.json');
            const manifestFound = await tryDownloadFrom(client, manifestLocalPath, [
                `${remoteMetaDir}/.deploy_manifest.json`,
                '.deploy/.deploy_manifest.json',
                '.deploy_manifest.json'
            ], ftpRoot, targetDir);

            if (manifestFound) {
                try {
                    oldManifest = JSON.parse(fs.readFileSync(manifestLocalPath, 'utf8'));
                    console.log('Old manifest downloaded from server.');
                } catch {
                    console.log('[WARN] Old manifest corrupted - will upload all.');
                }
            } else {
                console.log('[INFO] Old manifest not found - will upload all.');
            }

            // SECURITY LAYER 3: PROTECTED FILES (shared top-level PROTECTED_FILES)
            if (dryRun) {
                if (!oldManifest) {
                    console.log(`[INFO] No manifest on the server: all ${totalFiles} file(s) would be uploaded (server data files are kept).`);
                } else {
                    const preview = diffManifest(oldManifest, currentManifest);
                    preview.added.forEach((f) => console.log(`   + ${f}`));
                    preview.modified.forEach((f) => console.log(`   ~ ${f}${isRuntimeData(f) ? ' (kept: server data)' : ''}`));
                    preview.deleted.forEach((f) => console.log(`   - ${f}${isRuntimeData(f) ? ' (kept: server data)' : ''}`));
                    console.log(`[INFO] ${preview.added.length} new, ${preview.modified.length} modified, ${preview.deleted.length} deleted.`);
                }
                console.log('[OK] DRY RUN finished - nothing was written to the server.');
                return;
            }

            if (!oldManifest) {
                // --- No old manifest -> Full ZIP upload (server data files are kept) ---
                console.log('Switching to full source upload (ZIP)...');
                await uploadViaZip(client, config.source_folder, targetDir, ftpRoot, config, serverInfo, true);
                await seedRuntimeData(client, ftpRoot, config.source_folder, targetDir);
            } else {
                // --- Compare manifests -> Only upload changed files ---
                const diff = diffManifest(oldManifest, currentManifest);
                const changedCount = diff.added.length + diff.modified.length + diff.deleted.length;

                if (changedCount === 0) {
                    console.log('[INFO] No file changes detected (manifest matched).');
                } else {
                    console.log(`Found: ${diff.added.length} new, ${diff.modified.length} modified, ${diff.deleted.length} deleted.`);
                    console.log('');

                    // Upload new + modified files
                    for (const relPath of [...diff.added, ...diff.modified]) {
                        if (PROTECTED_FILES.includes(relPath) || relPath.startsWith('.deploy/')) continue;
                        const localFilePath = path.join(config.source_folder, relPath);
                        const ftpFilePath = `${targetDir}/${relPath}`;
                        if (isRuntimeData(relPath) && await remoteFileExists(client, ftpRoot, ftpFilePath)) {
                            console.log(`   == ${relPath} (kept: server data)`);
                            continue;
                        }
                        const remoteFileDir = path.posix.dirname(ftpFilePath);
                        await client.cd(ftpRoot);
                        await client.ensureDir(remoteFileDir);
                        await client.cd(ftpRoot);
                        await client.uploadFrom(localFilePath, ftpFilePath);
                        console.log(`   >> ${relPath}`);
                    }

                    // Delete removed files
                    const dirsToCheck = new Set();
                    for (const relPath of diff.deleted) {
                        if (PROTECTED_FILES.includes(relPath) || relPath.startsWith('.deploy/')) continue;
                        if (isRuntimeData(relPath)) continue;
                        const ftpFilePath = `${targetDir}/${relPath}`;
                        try {
                            await client.remove(ftpFilePath);
                            console.log(`   XX ${relPath}`);
                            
                            // Collect parent dir for potential cleanup
                            let dir = path.posix.dirname(relPath);
                            while (dir && dir !== '.') {
                                dirsToCheck.add(dir);
                                dir = path.posix.dirname(dir);
                            }
                        } catch (e) { /* file might not exist */ }
                    }

                    // Cleanup empty directories (bottom-up)
                    if (dirsToCheck.size > 0) {
                        const sortedDirs = Array.from(dirsToCheck).sort((a, b) => b.split('/').length - a.split('/').length);
                        for (const dir of sortedDirs) {
                            try {
                                await client.removeDir(`${targetDir}/${dir}`);
                                console.log(`   XX [Dir] ${dir}`);
                            } catch (e) {
                                // Ignore: dir is not empty or doesn't exist
                            }
                        }
                    }

                    console.log('');
                    console.log(`Result: ${diff.added.length + diff.modified.length} uploaded, ${diff.deleted.length} deleted.`);
                }
            }

            // Re-sync .htpasswd & .htaccess AFTER source upload so custom rules cannot block extractor
            await syncHtaccessFtp(client, ftpRoot, targetDir, config, serverInfo, htaccessResolved);

            // Cleanup old orphaned files from root if transitioning to .deploy
            try { await client.remove(`${targetDir}/.repo_lock`); } catch(e) {}
            try { await client.remove(`${targetDir}/.deploy_sha`); } catch(e) {}
            try { await client.remove(`${targetDir}/.deploy_manifest.json`); } catch(e) {}
            if (remoteMetaDir !== `${targetDir}/.deploy`) {
                try { await client.removeDir(`${targetDir}/.deploy`); } catch(e) {} // Clean up old .deploy folder
            }

            // --- Save new manifest + SHA ---
            fs.writeFileSync(path.join(TMP_DIR, '.deploy_manifest.json'), JSON.stringify(currentManifest));
            await client.uploadFrom(path.join(TMP_DIR, '.deploy_manifest.json'), `${remoteMetaDir}/.deploy_manifest.json`);

            fs.writeFileSync(path.join(TMP_DIR, '.deploy_sha'), currentSha);
            await client.uploadFrom(path.join(TMP_DIR, '.deploy_sha'), `${remoteMetaDir}/.deploy_sha`);
            console.log(`SHA + manifest updated: ${currentSha.substring(0, 8)}`);
            await reportMailformproPermissions(client, ftpRoot, config.source_folder, targetDir, config.mailformpro_permissions);
            console.log('[OK] Update completed!');
        }
    } catch (error) {
        console.error('');
        console.error('========================================');
        console.error('   [ERROR] SYSTEM ERROR');
        console.error('========================================');
        console.error(error.message);
        process.exit(1);
    } finally {
        client.close();
        try {
            if (typeof fs.rmSync === 'function') fs.rmSync(TMP_DIR, { recursive: true, force: true });
        } catch {}
        console.log('');
        console.log('FTP connection closed.');
    }
}

runDeploy();
