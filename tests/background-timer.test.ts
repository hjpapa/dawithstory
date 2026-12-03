import { test } from "node:test";
import assert from "node:assert/strict";
import { everyInBackground } from "../src/lib/background-timer";

class FakeWorker {
  static created: FakeWorker[] = [];
  onmessage: (() => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;
  constructor(public url: string) {
    FakeWorker.created.push(this);
  }
  terminate() {
    this.terminated = true;
  }
}
const scope = globalThis as { Worker?: unknown };

test("the heartbeat keeps time in a worker and stops with it", () => {
  const original = scope.Worker;
  scope.Worker = FakeWorker;
  try {
    let ticks = 0;
    const stop = everyInBackground(15000, () => { ticks += 1; });
    const worker = FakeWorker.created.at(-1)!;
    assert.match(worker.url, /^blob:/);
    worker.onmessage!();
    worker.onmessage!();
    assert.equal(ticks, 2);
    stop();
    assert.equal(worker.terminated, true);
  } finally {
    scope.Worker = original;
  }
});

test("a refused worker falls back to an interval on the page", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const original = scope.Worker;
  scope.Worker = FakeWorker;
  try {
    let ticks = 0;
    const stop = everyInBackground(15000, () => { ticks += 1; });
    const worker = FakeWorker.created.at(-1)!;
    worker.onerror!();
    assert.equal(worker.terminated, true);
    t.mock.timers.tick(30000);
    assert.equal(ticks, 2);
    stop();
    t.mock.timers.tick(15000);
    assert.equal(ticks, 2);
  } finally {
    scope.Worker = original;
  }
});

test("without worker support the interval runs on the page", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const original = scope.Worker;
  delete scope.Worker;
  try {
    let ticks = 0;
    const stop = everyInBackground(15000, () => { ticks += 1; });
    t.mock.timers.tick(15000);
    assert.equal(ticks, 1);
    stop();
  } finally {
    if (original) scope.Worker = original;
  }
});
