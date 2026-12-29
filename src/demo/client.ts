// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { AFTER_STOP } from './protocol.ts';
import type { Request, Response } from './protocol.ts';

export class Stopped extends Error {}

/** Talks to the database worker. One request is in flight at a time. */
export class Client {
  #worker: Worker | null = null;
  #stopped = false;
  #reject: ((reason: Error) => void) | null = null;

  send(request: Request): Promise<Response> {
    const worker = (this.#worker ??= new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: this.#stopped ? AFTER_STOP : '' }));
    return new Promise((resolve, reject) => {
      this.#reject = reject;
      worker.onmessage = (event: MessageEvent<Response>) => {
        this.#reject = null;
        resolve(event.data);
      };
      worker.onerror = (event) => {
        this.stop();
        reject(new Error(event.message || 'The database worker could not start.'));
      };
      worker.postMessage(request);
    });
  }

  /**
   * Kills the worker in the middle of whatever it is doing. The next request
   * starts a new one, which recovers the database from its log.
   */
  stop(): void {
    this.#worker?.terminate();
    this.#worker = null;
    this.#stopped = true;
    this.#reject?.(new Stopped('Stopped'));
    this.#reject = null;
  }
}
