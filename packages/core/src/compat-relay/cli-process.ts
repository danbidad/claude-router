import {spawn, type SpawnOptions, type ChildProcess} from 'node:child_process';
import {once} from 'node:events';

export function isolatedEnv(overrides: NodeJS.ProcessEnv, remove: string[]): NodeJS.ProcessEnv {
  const replaced = new Set([...Object.keys(overrides), ...remove].map(name => name.toUpperCase()));
  return {...Object.fromEntries(Object.entries(process.env).filter(([name]) => !replaced.has(name.toUpperCase()))), ...overrides};
}

export async function spawnCompatCli(
  program: 'agy' | 'codex', args: string[], options: SpawnOptions, binary?: string,
): Promise<{child: ChildProcess; exited: Promise<number | null>}> {
  const windows = process.platform === 'win32';
  const candidates = binary ? [binary] : windows ? [program + '.exe', program + '.cmd'] : [program];
  for (const executable of candidates) {
    const shim = windows && /\.(cmd|bat)$/i.test(executable);
    // CMD needs a quoted executable, and its arguments are fixed CLI flags.
    if (shim && /["%\r\n]/.test(executable)) throw new Error('Invalid Windows CLI path');
    const child = shim
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', '""' + executable + '" ' + args.join(' ') + '"'],
        {...options, windowsHide: true, windowsVerbatimArguments: true})
      : spawn(executable, args, {...options, windowsHide: true, detached: !windows});
    const exited = once(child, 'exit').then(([code]) => code as number | null);
    void exited.catch(() => {});
    try {
      await once(child, 'spawn');
      return {child, exited};
    } catch (error) {
      if (executable === candidates.at(-1) || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error('CLI executable unavailable');
}

export async function stopCompatCli(child: ChildProcess, exited: Promise<number | null>): Promise<void> {
  if (child.pid && process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { if (!child.killed) child.kill('SIGKILL'); }
  } else if (child.pid && child.exitCode === null && child.signalCode === null) {
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'],
      {stdio: 'ignore', windowsHide: true, timeout: 1_000});
    const stopped = await once(killer, 'exit').then(([code]) => code === 0, () => false);
    if (!stopped) child.kill('SIGKILL');
  }
  await exited.catch(() => {});
}

export async function withCliDeadline<T>(timeoutMs: number, message: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(message);
        reject(error);
        controller.abort(error);
      }, timeoutMs);
    });
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

