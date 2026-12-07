// Seatbelt confines the command and its children. The supervisor owns their process group.
const executable = "/usr/bin/sandbox-exec";

function profile(denied: string[]): string {
  // Seatbelt strings quote backslashes and double quotes. Other filename bytes stay literal.
  const pathRule = (path: string) => '(deny file-read* (subpath "' + path.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"))';
  return [
    "(version 1)",
    "(deny default)",
    "(allow file-read* process-exec process-fork sysctl-read)",
    '(allow file-write-data (literal "/dev/null"))',
    "(allow signal (target self))",
    "(deny sysctl-read (sysctl-name-prefix \"kern.proc\"))",
    // posix_spawn can set the child's session or process group without calling setsid or setpgid.
    "(deny syscall-unix (syscall-number SYS_setpgid SYS_setsid SYS_posix_spawn))",
    ...denied.map(pathRule),
  ].join("\n");
}

// The watchdog kills the command group when Pi closes its end of the pipe.
const supervise = [
  "exec 3<&0",
  '( IFS= read -r unused <&3; kill -KILL -- "-$$" ) &',
  "watchdog=$!",
  '"$@" </dev/null 3<&-',
  "status=$?",
  'kill "$watchdog" 2>/dev/null',
  'wait "$watchdog" 2>/dev/null',
  'exit "$status"',
].join("\n");

export function spawnSeatbelt(denied: string[], env: Record<string, string>, cwd: string, argv: string[]) {
  const variables = Object.entries(env).map(([name, value]) => name + "=" + value);
  const child = Bun.spawn(
    ["/bin/bash", "-c", supervise, "trunkr-seatbelt", "/usr/bin/env", "-i", ...variables, executable, "-p", profile(denied), ...argv],
    { cwd, env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true },
  );
  const killGroup = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  };
  void child.exited.then(() => {
    killGroup();
    child.stdin?.end();
  });
  const kill = () => {
    killGroup();
    child.kill("SIGKILL");
  };
  return { child, kill };
}
