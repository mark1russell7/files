/**
 * The runners of the steps of a function that uses the file system. Such a function is one generator that yields each
 * request. `runSync` and `runAsync` answer the requests. So the sync form and the async form share all their decisions.
 */

/** This step gives the answer of `request`. The cast is safe, because each runner gives the value that the request asks for. */
export function* perform<Request, T>(request: Request): Generator<Request, T, unknown> {
  return (yield request) as T;
}

/** This function does the steps with a sync `answer`. An error of a request goes back into the steps, so their `try` and `finally` blocks apply. */
export function runSync<Request, T>(steps: Generator<Request, T, unknown>, answer: (request: Request) => unknown): T {
  let step = steps.next();
  while (!step.done) {
    let value: unknown;
    try {
      value = answer(step.value);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(value);
  }
  return step.value;
}

/**
 * This function does the steps with an async `answer`, in the same way as `runSync`. Each request gives the event loop a turn. After an
 * abort of `signal`, the function does no more requests and throws the reason of the signal. Use it only for steps that
 * leave nothing half done between two requests, for example steps that read.
 */
export async function runAsync<Request, T>(steps: Generator<Request, T, unknown>, answer: (request: Request) => Promise<unknown>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let step = steps.next();
  while (!step.done) {
    signal?.throwIfAborted();
    let value: unknown;
    try {
      value = await answer(step.value);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(value);
  }
  return step.value;
}
