const DRIVER = `
import fcntl, os, pty, select, signal, struct, sys, termios, time
cols, rows = int(sys.argv[1]), int(sys.argv[2])
interrupt, shrink = sys.argv[3].encode(), sys.argv[4].encode()

def resize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

pid, fd = pty.fork()
if pid == 0:
    resize(0, rows, cols)
    os.execv(sys.argv[5], sys.argv[5:])
seen, deadline, stopped = b"", time.time() + 90, False
while True:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        seen += chunk
        sys.stdout.buffer.write(chunk)
        if interrupt and interrupt in seen:
            os.write(fd, bytes([3]))
            interrupt = b""
        if shrink and shrink in seen:
            resize(fd, 0, 0)
            shrink = b""
    if len(seen) > 200000 or time.time() > deadline:
        os.killpg(pid, signal.SIGKILL)
        stopped = True
        break
status = os.waitpid(pid, 0)[1]
sys.exit(124 if stopped else os.waitstatus_to_exitcode(status))
`;

export function inTerminal(
	command: readonly string[],
	terminal: {
		readonly cols: number;
		readonly rows: number;
		readonly interruptAt?: string;
		readonly shrinkAt?: string;
	},
): string[] {
	const { cols, rows, interruptAt = "", shrinkAt = "" } = terminal;
	return ["python3", "-c", DRIVER, String(cols), String(rows), interruptAt, shrinkAt, ...command];
}
