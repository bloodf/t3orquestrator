import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

// Names only: statting individual PID entries races normal process exit.
// A partial or failed census is never usable by protect.sh.
export function census({ io = fs, now = () => performance.now(), emit } = {}) {
  const end = now() + 5000;
  const before = io.lstatSync('/proc');
  if (!before.isDirectory() || io.statfsSync('/proc').type !== 0x9fa0) {
    throw new Error('process census requires procfs');
  }
  let entries = 0;
  for (let attempt = 0; ; attempt++) {
    const directory = io.opendirSync('/proc', { bufferSize: 32 });
    try {
      for (;;) {
        if (now() >= end || ++entries > 100000) throw new Error('process census limit');
        const entry = directory.readSync();
        if (entry === null) break;
        if (/^[1-9][0-9]{0,9}$/.test(entry.name)) emit(`/proc/${entry.name}\n`);
      }
      const after = io.lstatSync('/proc');
      if (after.dev !== before.dev || after.ino !== before.ino || !after.isDirectory()
          || io.statfsSync('/proc').type !== 0x9fa0) throw new Error('process census root changed');
      return;
    } catch (error) {
      // Node may lstat unknown dirents. Restart the entire scan: that error can lose a buffered batch.
      // Earlier PID names only overprotect; success still requires a complete fresh pass.
      if (attempt >= 2 || error.code !== 'ENOENT' || !['stat', 'lstat'].includes(error.syscall)
          || !/^\/proc\/[1-9][0-9]{0,9}$/.test(error.path ?? '')) throw error;
    } finally {
      directory.closeSync();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    census({ emit(line) {
      const data = Buffer.from(line);
      if (fs.writeSync(1, data) !== data.length) throw new Error('process census output failed');
    } });
  } catch (error) {
    const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code ?? '') ? error.code : 'UNKNOWN';
    process.stderr.write(`process census unavailable: ${code}\n`);
    process.exitCode = 1;
  }
}
