// Preloaded into a spawned CLI (`bun --preload`): the command writes its
// process id to the file PID_MARK names before it does anything else. A test
// that starts a command through a shell's `exec` reads there that the
// command ran under the shell's process id (#305 F141, K2 of the pass on the
// seventh round).
import fs from 'fs';

const mark = process.env.PID_MARK ?? '';
if (mark === '') throw new Error('pidMark: PID_MARK is needed');
fs.writeFileSync(mark, String(process.pid));
