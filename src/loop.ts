/** Runs a job again and again, never twice at the same time. wake() starts the next round at once. */
export function loop(everyMs: number, job: () => Promise<unknown>, onError: (err: unknown) => void) {
  let timer: NodeJS.Timeout | undefined, running: Promise<void> | undefined, again = false, stopped = false;
  const run = () => {
    clearTimeout(timer);
    if (stopped) return;
    if (running) { again = true; return; }
    again = false;
    running = job().then(() => undefined, onError).then(() => {
      running = undefined;
      if (!stopped) timer = setTimeout(run, again ? 0 : everyMs);
    });
  };
  run();
  return { wake: run, async stop() { stopped = true; clearTimeout(timer); await running; } };
}
