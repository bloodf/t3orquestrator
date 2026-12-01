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
  const directory = io.opendirSync('/proc', { bufferSize: 32 });
  let entries = 0;
  try {
    for (;;) {
      if (now() >= end || ++entries > 100000) throw new Error('process census limit');
      const entry = directory.readSync();
      if (entry === null) break;
      // Never call entry.isDirectory() or stat a PID. Only the kernel name is needed.
      if (/^[1-9][0-9]{0,9}$/.test(entry.name)) emit(`/proc/${entry.name}\n`);
    }
    const after = io.lstatSync('/proc');
    if (after.dev !== before.dev || after.ino !== before.ino || !after.isDirectory()
        || io.statfsSync('/proc').type !== 0x9fa0) throw new Error('process census root changed');
  } finally {
    directory.closeSync();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    census({ emit(line) {
      const data = Buffer.from(line);
      if (fs.writeSync(1, data) !== data.length) throw new Error('process census output failed');
    } });
  } catch {
    process.stderr.write('process census unavailable\n');
    process.exitCode = 1;
  }
}
