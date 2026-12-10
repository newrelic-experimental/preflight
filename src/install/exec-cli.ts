import { execFileSync } from 'node:child_process';

// Node refuses to spawn a .cmd or .bat without a shell (CVE-2024-27980), and
// npm installs CLIs such as copilot and claude as .cmd shims on Windows, so
// that runs through cmd.exe with every argument double-quoted. Inside quotes
// cmd.exe treats & | < > ^ ( ) as text, but it still expands %VAR%, and a " or
// line break ends the quote, so an argument holding any of those is refused.
// Every other path gets an argv array and no shell. A timeout, when given,
// applies to either route.
export function execCliBinary(
  cliPath: string,
  args: readonly string[],
  options: { readonly timeoutMs?: number } = {},
): void {
  const timeout = options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs };
  if (!/\.(?:cmd|bat)$/i.test(cliPath)) {
    execFileSync(cliPath, [...args], { stdio: 'pipe', ...timeout });
    return;
  }
  const quoted = [cliPath, ...args].map((arg) => {
    if (/["%\r\n]/.test(arg)) {
      throw new Error(
        `an argument to ${cliPath} holds a ", %, or line break that cmd.exe cannot quote`,
      );
    }
    // Double trailing backslashes so the closing quote is not escaped. Scanned
    // by hand: a backslash-run regex anchored at the end is quadratic.
    let end = arg.length;
    while (end > 0 && arg[end - 1] === '\\') end--;
    return `"${arg}${arg.slice(end)}"`;
  });
  // execFileSync hands its options to spawnSync, which honors this flag,
  // though execFileSync's type leaves it out.
  const spawnOptions = {
    stdio: 'pipe' as const,
    windowsVerbatimArguments: true,
    ...timeout,
  };
  const command = `"${quoted.join(' ')}"`;
  execFileSync(
    process.env.ComSpec ?? 'cmd.exe',
    ['/d', '/v:off', '/s', '/c', command],
    spawnOptions,
  );
}
