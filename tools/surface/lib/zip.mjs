/**
 * Pure-JS zip reader (yauzl — no native deps) for one entry: the watcher only
 * needs Resources/app.asar out of the 363 MB mac-arm64 release zip, so the
 * whole archive is never extracted.
 */
import { createWriteStream } from 'node:fs';
import yauzl from 'yauzl';

/**
 * Extract the first entry whose name ends with nameSuffix (and is not a
 * macOS metadata entry) to outPath. Resolves with the entry's full name.
 */
export function unzipEntry(zipPath, nameSuffix, outPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
      if (err) return reject(err);
      let settled = false;
      const done = (fn) => {
        if (settled) return;
        settled = true;
        zipfile.close();
        fn();
      };
      zipfile.on('error', (e) => done(() => reject(e)));
      zipfile.on('end', () => done(() => reject(new Error(`zip: no entry ending with ${nameSuffix}`))));
      zipfile.on('entry', (entry) => {
        if (settled) return;
        if (entry.fileName.includes('__MACOSX') || !entry.fileName.endsWith(nameSuffix)) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (err2, rs) => {
          if (err2) return done(() => reject(err2));
          const ws = createWriteStream(outPath);
          ws.on('error', (e) => done(() => reject(e)));
          rs.on('error', (e) => done(() => reject(e)));
          ws.on('finish', () => done(() => resolve(entry.fileName)));
          rs.pipe(ws);
        });
      });
      zipfile.readEntry();
    });
  });
}
