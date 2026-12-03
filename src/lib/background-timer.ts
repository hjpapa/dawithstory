// Chrome wakes the timers of a page hidden for more than five minutes at most
// once a minute. A teacher who shows slides in another window hides the room,
// so its 15 second heartbeat would slow to one a minute. A dedicated worker
// keeps time on its own thread and only posts a message, which runs the
// callback on the page. Where a worker cannot start, a normal interval runs.
export function everyInBackground(ms: number, callback: () => void): () => void {
  let worker: Worker | undefined;
  let url = "";
  let fallback: ReturnType<typeof setInterval> | undefined;
  const release = () => {
    worker?.terminate();
    worker = undefined;
    if (url) URL.revokeObjectURL(url);
    url = "";
  };
  const useInterval = () => {
    release();
    fallback ??= setInterval(callback, ms);
  };
  try {
    url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${Number(ms)});`], { type: "text/javascript" }));
    worker = new Worker(url);
    worker.onmessage = () => callback();
    // A content security policy or an older browser can refuse the worker.
    worker.onerror = useInterval;
  } catch {
    useInterval();
  }
  return () => {
    release();
    clearInterval(fallback);
  };
}
