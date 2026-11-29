import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

export function connectStdio(
  launch: ProviderLaunch,
  cwd: string | undefined,
  env: Readonly<Record<string, string>>,
): AcpStream & { stop(): Promise<void> } {
  const child = spawnProcess(launch.command, launch.args, {
    cwd,
    env: { ...launch.env, ...env },
    stdio: "pipe",
    windowsHide: true,
  });
  if (!child.stdin || !child.stdout) throw Error("Antigravity ACP pipes did not open");
  const { stdin, stdout } = child;
  child.stderr?.resume();
  stdin.on("error", () => {});
  let exited = false;
  const didExit = new Promise<void>((resolve) => {
    const done = () => { exited = true; resolve(); };
    child.once("exit", done);
    child.once("error", done);
  });
  let closing: Promise<void> | undefined;
  const stop = () => closing ??= (async () => {
    stdin.end();
    if (exited) return;
    let grace: NodeJS.Timeout | undefined;
    try {
      await Promise.race([didExit, new Promise<void>((resolve) => { grace = setTimeout(resolve, 700); })]);
    } finally {
      clearTimeout(grace);
    }
    if (!exited) await terminateProcess(child);
  })();

  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  const readable = new ReadableStream<AcpStreamMessage>({
    start(controller) {
      let ended = false;
      const fail = (error: unknown) => {
        if (ended) return;
        ended = true;
        controller.error(error);
        void stop().catch(() => {});
      };
      child.once("error", fail);
      lines.once("error", fail);
      lines.on("line", (line) => {
        if (ended || !line.trim()) return;
        try {
          const frame: AcpStreamMessage = JSON.parse(line);
          if (frame?.jsonrpc !== "2.0") throw Error("Invalid Antigravity ACP frame");
          controller.enqueue(frame);
          if ((controller.desiredSize ?? 0) <= 0) lines.pause();
        } catch {
          fail(Error("Invalid JSON-RPC from Antigravity ACP"));
        }
      });
      lines.once("close", () => {
        if (ended) return;
        ended = true;
        controller.close();
      });
    },
    pull: () => { lines.resume(); },
    cancel() {
      // No readline close event may write to a cancelled controller.
      lines.removeAllListeners("line");
      lines.removeAllListeners("close");
      lines.close();
      return stop();
    },
  });
  const writable = new WritableStream<AcpStreamMessage>({
    write(frame) {
      return new Promise<void>((resolve, reject) => {
        stdin.write(JSON.stringify(frame) + "\n", "utf8", (error) => error ? reject(error) : resolve());
      });
    },
    close: stop,
    abort: stop,
  });
  return { readable, writable, stop };
}
