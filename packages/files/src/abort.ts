/** The option that stops an async function of the package. */

/** The option `signal` of an async function. */
export interface AbortOptions {
  /** After an abort of this signal, the function stops and throws the reason of the signal. */
  readonly signal?: AbortSignal | undefined;
}
