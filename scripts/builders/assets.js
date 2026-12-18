import { resolve, relative, dirname, extname } from 'path';
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'fs';
import sharp from 'sharp';

import {
  isRenew, USE_WEBP, USE_SCSS, PAGES_DIR, DIST, JS_DIR, VENDOR_DIR, IMAGES_DIR, VIDEOS_DIR,
  JS_OUT_DIRS, VENDOR_OUT_DIRS, IMAGES_OUT_DIRS, VIDEOS_OUT_DIRS, ASSETS_OUT_PREFIXES, PAGE_OUT_PREFIXES
} from '../tools/config.js';
import { norm, ensureDir, isNewer, walkSync, removeStaleFiles } from '../tools/utils.js';

export function isHandledBySpecificBuilder(filepath) {
  if (isRenew) return false;

  const ext = extname(filepath).toLowerCase();
  const abs = resolve(filepath);
  
  if (ext === '.js' && norm(abs).startsWith(norm(resolve(JS_DIR)))) return true;
  
  const copyImgExts = ['.gif', '.svg', '.ico', '.webp'];
  const convertExts = ['.jpg', '.jpeg', '.png'];
  if ((copyImgExts.includes(ext) || convertExts.includes(ext)) && norm(abs).startsWith(norm(resolve(IMAGES_DIR)))) return true;
  
  const vidExts = ['.mp4', '.webm', '.ogg'];
  if (vidExts.includes(ext) && norm(abs).startsWith(norm(resolve(VIDEOS_DIR)))) return true;
  
  const vendorExts = ['.png', '.jpg', '.scss', '.css', '.js', '.svg', '.woff', '.woff2', '.ttf', '.eot'];
  if (vendorExts.includes(ext) && norm(abs).startsWith(norm(resolve(VENDOR_DIR)))) return true;

  return false;
}

export async function buildGeneralCopy(changedFile) {
  if (!existsSync(PAGES_DIR)) return;

  const skipExts = ['.scss', '.ejs', '.map'];
  const convertExts = ['.jpg', '.jpeg', '.png'];

  function shouldCopy(f) {
    if (skipExts.includes(extname(f).toLowerCase())) return false;
    if (isHandledBySpecificBuilder(f)) return false;
    return true;
  }

  if (changedFile) {
    if (!shouldCopy(changedFile)) return;

    const ext = extname(changedFile).toLowerCase();
    const isImageToConvert = isRenew && USE_WEBP && convertExts.includes(ext);

    let baseRel = relative(PAGES_DIR, changedFile);
    let afterAssets = baseRel;
    let isAsset = false;
    if (baseRel.startsWith('assets\\') || baseRel.startsWith('assets/')) {
      afterAssets = baseRel.substring(7);
      isAsset = true;
    }
    
    if (isAsset) {
      for (const prefix of ASSETS_OUT_PREFIXES) {
        const rel = prefix ? `${prefix}/${afterAssets}` : afterAssets;
        const dest = resolve(DIST, rel);
        if (isImageToConvert) {
          const webpDest = dest.replace(/\.(jpg|jpeg|png)$/i, '.webp');
          try {
            ensureDir(dirname(webpDest));
            const buffer = readFileSync(changedFile);
            const processed = await sharp(buffer).webp({ quality: 90 }).toBuffer();
            writeFileSync(webpDest, processed);
            console.log(`[renew-webp] converted: ${norm(relative(DIST, webpDest))}`);
          } catch (e) {
            console.error(`[renew-webp] Error converting ${changedFile}: ${e.message}`);
          }
        } else {
          ensureDir(dirname(dest));
          writeFileSync(dest, readFileSync(changedFile));
          console.log(`[copy] ${norm(rel)}`);
        }
      }
    } else {
      for (const prefix of PAGE_OUT_PREFIXES) {
        const dest = resolve(DIST, prefix, baseRel);
        if (isImageToConvert) {
          const webpDest = dest.replace(/\.(jpg|jpeg|png)$/i, '.webp');
          try {
            ensureDir(dirname(webpDest));
            const buffer = readFileSync(changedFile);
            const processed = await sharp(buffer).webp({ quality: 90 }).toBuffer();
            writeFileSync(webpDest, processed);
            console.log(`[renew-webp] converted: ${norm(relative(DIST, webpDest))}`);
          } catch (e) {
            console.error(`[renew-webp] Error converting ${changedFile}: ${e.message}`);
          }
        } else {
          ensureDir(dirname(dest));
          writeFileSync(dest, readFileSync(changedFile));
          console.log(`[copy] ${norm(relative(DIST, dest))}`);
        }
      }
    }
    return;
  }

  const allFiles = walkSync(PAGES_DIR, shouldCopy);

  // Plain-CSS mode: a CSS file compiled earlier from SCSS can be newer than the hand-written
  // one, so CSS is compared by content instead of by date.
  function needsCopy(src, dest) {
    if (isNewer(src, dest)) return true;
    if (USE_SCSS || extname(src).toLowerCase() !== '.css' || !existsSync(dest)) return false;
    return !readFileSync(src).equals(readFileSync(dest));
  }

  for (const file of allFiles) {
    const ext = extname(file).toLowerCase();
    const isImageToConvert = isRenew && USE_WEBP && convertExts.includes(ext);

    let baseRel = relative(PAGES_DIR, file);
    let afterAssets = baseRel;
    let isAsset = false;
    if (baseRel.startsWith('assets\\') || baseRel.startsWith('assets/')) {
      afterAssets = baseRel.substring(7);
      isAsset = true;
    }
    
    if (isAsset) {
      for (const prefix of ASSETS_OUT_PREFIXES) {
        const rel = prefix ? `${prefix}/${afterAssets}` : afterAssets;
        const dest = resolve(DIST, rel);
        if (isImageToConvert) {
          const webpDest = dest.replace(/\.(jpg|jpeg|png)$/i, '.webp');
          if (isNewer(file, webpDest)) {
            ensureDir(dirname(webpDest));
            try {
              const buffer = readFileSync(file);
              const processed = await sharp(buffer).webp({ quality: 90 }).toBuffer();
              writeFileSync(webpDest, processed);
              console.log(`[renew-webp] converted: ${norm(relative(DIST, webpDest))}`);
            } catch (e) {
              console.error(`[renew-webp] Error converting ${file}: ${e.message}`);
            }
          }
        } else {
          if (needsCopy(file, dest)) {
            ensureDir(dirname(dest));
            writeFileSync(dest, readFileSync(file));
            console.log(`[copy] ${norm(rel)}`);
          }
        }
      }
    } else {
      for (const prefix of PAGE_OUT_PREFIXES) {
        const dest = resolve(DIST, prefix, baseRel);
        if (isImageToConvert) {
          const webpDest = dest.replace(/\.(jpg|jpeg|png)$/i, '.webp');
          if (isNewer(file, webpDest)) {
            ensureDir(dirname(webpDest));
            try {
              const buffer = readFileSync(file);
              const processed = await sharp(buffer).webp({ quality: 90 }).toBuffer();
              writeFileSync(webpDest, processed);
              console.log(`[renew-webp] converted: ${norm(relative(DIST, webpDest))}`);
            } catch (e) {
              console.error(`[renew-webp] Error converting ${file}: ${e.message}`);
            }
          }
        } else {
          if (needsCopy(file, dest)) {
            ensureDir(dirname(dest));
            writeFileSync(dest, readFileSync(file));
            console.log(`[copy] ${norm(relative(DIST, dest))}`);
          }
        }
      }
    }
  }
}

export function buildJs(changedFile) {
  if (changedFile) {
    const rel = relative(JS_DIR, changedFile);
    const src = readFileSync(changedFile);
    for (const destDir of JS_OUT_DIRS) {
      const dest = resolve(destDir, rel);
      ensureDir(dirname(dest));
      writeFileSync(dest, src);
      console.log(`[js] ${norm(relative(DIST, dest))}`);
    }
    return;
  }

  const files = walkSync(JS_DIR, (f) => extname(f) === '.js');
  for (const file of files) {
    const rel = relative(JS_DIR, file);
    const src = readFileSync(file);
    for (const destDir of JS_OUT_DIRS) {
      const dest = resolve(destDir, rel);
      if (isNewer(file, dest)) {
        ensureDir(dirname(dest));
        writeFileSync(dest, src);
        console.log(`[js] ${norm(relative(DIST, dest))}`);
      }
    }
  }
  for (const destDir of JS_OUT_DIRS) removeStaleFiles(JS_DIR, destDir);
}

export function buildVendor(changedFile) {
  const vendorExts = ['.png', '.jpg', '.scss', '.css', '.js', '.svg', '.woff', '.woff2', '.ttf', '.eot'];

  if (changedFile) {
    const rel = relative(VENDOR_DIR, changedFile);
    const src = readFileSync(changedFile);
    for (const destDir of VENDOR_OUT_DIRS) {
      const dest = resolve(destDir, rel);
      ensureDir(dirname(dest));
      writeFileSync(dest, src);
      console.log(`[vendor] ${norm(relative(DIST, dest))}`);
    }
    return;
  }

  const files = walkSync(VENDOR_DIR, (f) => {
    const ext = extname(f).toLowerCase();
    return vendorExts.includes(ext);
  });

  for (const file of files) {
    const rel = relative(VENDOR_DIR, file);
    const src = readFileSync(file);
    for (const destDir of VENDOR_OUT_DIRS) {
      const dest = resolve(destDir, rel);
      if (isNewer(file, dest)) {
        ensureDir(dirname(dest));
        writeFileSync(dest, src);
        console.log(`[vendor] ${norm(relative(DIST, dest))}`);
      }
    }
  }
  for (const destDir of VENDOR_OUT_DIRS) removeStaleFiles(VENDOR_DIR, destDir);
}

export async function buildImages(changedFile) {
  for (const destDir of IMAGES_OUT_DIRS) ensureDir(destDir);

  // "USE_WEBP": "false" → JPG/PNG are copied as they are, like GIF/SVG.
  const rasterExts = ['.jpg', '.jpeg', '.png'];
  const copyExts = ['.gif', '.svg', '.ico', '.webp', ...(USE_WEBP ? [] : rasterExts)];
  const convertExts = USE_WEBP ? rasterExts : [];

  if (changedFile) {
    const ext = extname(changedFile).toLowerCase();
    const rel = relative(IMAGES_DIR, changedFile);

    if (copyExts.includes(ext)) {
      for (const destDir of IMAGES_OUT_DIRS) {
        const dest = resolve(destDir, rel);
        ensureDir(dirname(dest));
        copyFileSync(changedFile, dest);
        console.log(`[images] copy: ${norm(relative(DIST, dest))}`);
      }
    } else if (convertExts.includes(ext)) {
      const webpRel = rel.replace(/\.(jpg|jpeg|png)$/i, '.webp');
      const isPreserved = rel.toLowerCase().includes('ogp.') || rel.toLowerCase().includes('apple-touch-icon.');
      const buffer = readFileSync(changedFile);
      const processed = await sharp(buffer).webp({ quality: 90 }).toBuffer();
      for (const destDir of IMAGES_OUT_DIRS) {
        const dest = resolve(destDir, webpRel);
        ensureDir(dirname(dest));
        writeFileSync(dest, processed);
        console.log(`[images] webp: ${norm(relative(DIST, dest))}`);
        if (isPreserved) {
          copyFileSync(changedFile, resolve(destDir, rel));
          console.log(`[images] copy (original): ${norm(relative(DIST, resolve(destDir, rel)))}`);
        }
      }
    }
    return;
  }

  const allFiles = walkSync(IMAGES_DIR);

  for (const file of allFiles) {
    const ext = extname(file).toLowerCase();
    const rel = relative(IMAGES_DIR, file);

    if (copyExts.includes(ext)) {
      for (const destDir of IMAGES_OUT_DIRS) {
        const dest = resolve(destDir, rel);
        if (isNewer(file, dest)) {
          ensureDir(dirname(dest));
          copyFileSync(file, dest);
          console.log(`[images] copy: ${norm(relative(DIST, dest))}`);
        }
      }
    } else if (convertExts.includes(ext)) {
      const webpRel = rel.replace(/\.(jpg|jpeg|png)$/i, '.webp');
      const isPreserved = rel.toLowerCase().includes('ogp.') || rel.toLowerCase().includes('apple-touch-icon.');
      let processed = null;
      for (const destDir of IMAGES_OUT_DIRS) {
        const dest = resolve(destDir, webpRel);
        if (isNewer(file, dest)) {
          ensureDir(dirname(dest));
          if (!processed) {
            const buffer = readFileSync(file);
            processed = await sharp(buffer).webp({ quality: 90 }).toBuffer();
          }
          writeFileSync(dest, processed);
          console.log(`[images] webp: ${norm(relative(DIST, dest))}`);
        }
        if (isPreserved) {
          const originalDest = resolve(destDir, rel);
          if (isNewer(file, originalDest)) {
            ensureDir(dirname(originalDest));
            copyFileSync(file, originalDest);
            console.log(`[images] copy (original): ${norm(relative(DIST, originalDest))}`);
          }
        }
      }
    }
  }

  for (const destDir of IMAGES_OUT_DIRS) {
    removeStaleFiles(IMAGES_DIR, destDir, USE_WEBP
      ? { transformExt: { from: rasterExts, to: '.webp' } }
      : {});
  }
}

export function buildVideos(changedFile) {
  const videoExts = ['.mp4', '.webm', '.ogg'];

  if (!existsSync(VIDEOS_DIR)) return;

  if (changedFile) {
    const rel = relative(VIDEOS_DIR, changedFile);
    for (const destDir of VIDEOS_OUT_DIRS) {
      const dest = resolve(destDir, rel);
      ensureDir(dirname(dest));
      copyFileSync(changedFile, dest);
      console.log(`[videos] ${norm(relative(DIST, dest))}`);
    }
    return;
  }

  const files = walkSync(VIDEOS_DIR, (f) => {
    const ext = extname(f).toLowerCase();
    return videoExts.includes(ext);
  });

  for (const file of files) {
    const rel = relative(VIDEOS_DIR, file);
    for (const destDir of VIDEOS_OUT_DIRS) {
      const dest = resolve(destDir, rel);
      if (isNewer(file, dest)) {
        ensureDir(dirname(dest));
        copyFileSync(file, dest);
        console.log(`[videos] ${norm(relative(DIST, dest))}`);
      }
    }
  }
  for (const destDir of VIDEOS_OUT_DIRS) removeStaleFiles(VIDEOS_DIR, destDir);
}
