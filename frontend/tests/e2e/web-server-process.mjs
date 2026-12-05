import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

export async function startWebServer(command, args, options) {
  const child = spawn(command, args, options);
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    await once(child, 'spawn');
  } catch (error) {
    await closed;
    throw error;
  }
  return { child, closed };
}

export async function waitForWeb({ child }, url) {
  const deadline = AbortSignal.timeout(90_000);
  while (!deadline.aborted) {
    if (hasExited(child)) throw new Error(`Next.js exited early (${child.signalCode ?? child.exitCode})`);
    try {
      const response = await fetch(url, { signal: deadline });
      if (response.ok) return;
    } catch { /* Wait for Next.js startup. */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Next.js did not become ready within 90 seconds');
}

export async function stopWebServer(server) {
  if (!server) return;
  const { child, closed } = server;
  if (child.pid && !hasExited(child)) {
    if (process.platform === 'win32') {
      // Windows signals terminate the CLI without running its server cleanup.
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      await execFileAsync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { timeout: 5_000, windowsHide: true });
    } else {
      child.kill('SIGTERM');
      let timeout;
      await Promise.race([closed, new Promise((resolve) => { timeout = setTimeout(resolve, 5_000); })]);
      clearTimeout(timeout);
      if (!hasExited(child)) child.kill('SIGKILL');
    }
  }
  await closed;
}
