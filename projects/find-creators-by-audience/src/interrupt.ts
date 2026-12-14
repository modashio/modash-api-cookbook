/** npm passes Ctrl-C on to the tool as well as the terminal does, so two signals this close together are one press. */
const SAME_PRESS_MS = 1000;

interface InterruptLines {
  onFirst: () => void;
  onSecond: () => void;
}

/**
 * Runs `work`. The first Ctrl-C asks it to stop after the call in progress, so that call is stored and not paid for
 * twice. A second Ctrl-C ends the run at once. `pressed` says whether Ctrl-C came at all, also during the last call.
 */
export async function untilInterrupted<T>(
  stop: AbortController,
  work: (shouldStop: () => boolean) => Promise<T>,
  { onFirst, onSecond }: InterruptLines,
): Promise<{ value: T; pressed: boolean }> {
  let firstAt: number | undefined;
  const onSignal = () => {
    if (firstAt === undefined) {
      firstAt = Date.now();
      stop.abort();
      onFirst();
    } else if (Date.now() - firstAt > SAME_PRESS_MS) {
      onSecond();
      process.exit(130);
    }
  };
  process.on('SIGINT', onSignal);
  try {
    const value = await work(() => stop.signal.aborted);
    return { value, pressed: stop.signal.aborted };
  } finally {
    process.off('SIGINT', onSignal);
  }
}
