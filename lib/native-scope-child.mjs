// Trusted scope resident. Payload bytes never enter the control channel (stdout).
import { spawn } from 'node:child_process';
let input = '';
let started = false;
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const deadline = setTimeout(() => process.exit(125), 30000);
send({ type: 'ready', pid: process.pid });
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (input.length > 1024 * 1024) process.exit(125);
  if (!input.includes('\n') || started) return;
  started = true;
  clearTimeout(deadline);
  try {
    const { command, prefix = [], env } = JSON.parse(input.split('\n')[0]);
    input = '';
    const child = spawn(prefix[0] || '/bin/sh', prefix.length
      ? [...prefix.slice(1), '/bin/sh', '-c', command] : ['-c', command],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
    // Payload output has its own pipe; control messages remain small and trusted.
    child.stdout.pipe(process.stderr, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    let sent = false, code = 128, timer;
    const finish = () => {
      if (sent) return;
      sent = true;
      clearTimeout(timer);
      // Flush queued diagnostics before reporting exit on the separate control pipe.
      process.stderr.write('', () => send({ type: 'exit', code }));
    };
    child.once('error', () => { code = 127; finish(); });
    child.once('exit', (status) => {
      code = status ?? 128;
      // A detached descendant may retain the pipes. The supervisor drains it next.
      timer = setTimeout(finish, 500);
    });
    child.once('close', finish);
  } catch { process.exit(125); }
});
// Keep the resident alive after payload exit until the supervisor drains the scope.
process.stdin.on('end', () => process.exit(125));
