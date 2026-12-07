/**
 * Paginated lists: the shape every list of the Skewtape client and of the
 * Kalshi client comes back as. for await yields the items, fetching each page
 * as the one before runs out; nothing is fetched until it is iterated.
 *
 * limit is the most items a list returns. With it, fetching stops once that
 * many are in hand, and each request asks for no more than what is left, so a
 * limit of up to 1,000 is one request: sk.markets({ limit: 2 }) is two
 * markets and one call. Without it (the default) the list is every item.
 *
 * pageSize is how many items one request asks for, 1 to 1,000. It changes how
 * many requests a list takes, never what it returns. Left out, a list with no
 * limit asks for 100 at a time, and a list with a limit asks for what is
 * left, up to 1,000.
 *
 * Until 0.1.12 limit was the page size, and a list always ran to its end.
 */

import { ConfigurationError } from "./errors.js";

/** The largest page the API serves, and Kalshi's lists too. */
export const MAX_PAGE_SIZE = 1000;
/** What a list with no limit asks for at a time when no pageSize is given: the API's own default. */
export const DEFAULT_PAGE_SIZE = 100;

/** One page of a list: its items and the cursor of the next page, null on the last. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** What every list takes: how many items it returns at most, and how many one request asks for. */
export interface ListOptions {
  /** The most items the list returns: a whole number of 1 or more. Left out, every item. Up to 1,000 is one request. */
  limit?: number;
  /** How many items one request asks for, 1 to 1,000: it changes the number of requests, never the items. Left out, 100 with no limit, and what is left (up to 1,000) with one. */
  pageSize?: number;
}

/**
 * A list the API pages: for await yields its items, fetching each page as
 * the one before runs out. Nothing is fetched until it is iterated.
 *
 * limit caps the items the list returns (left out: every item); pageSize sets
 * how many one request asks for. fetchPage(cursor, size) reads one page of at
 * most size items.
 */
export class Paginated<T> implements AsyncIterable<T> {
  /** The most items the list returns; undefined is every item. */
  readonly limit: number | undefined;
  /** How many items one request asks for, as given; undefined is the default. */
  readonly pageSize: number | undefined;

  constructor(
    private readonly fetchPage: (cursor: string | undefined, size: number) => Promise<Page<T>>,
    private readonly keep?: (item: T) => boolean,
    options: ListOptions = {},
  ) {
    const limit = options.limit ?? undefined;
    const pageSize = options.pageSize ?? undefined;
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) {
      throw new ConfigurationError("limit is the most items the list returns: a whole number of 1 or more, or left out for every item");
    }
    if (pageSize !== undefined && !(Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= MAX_PAGE_SIZE)) {
      throw new ConfigurationError(`pageSize is how many items one request asks for: 1 to ${MAX_PAGE_SIZE}`);
    }
    this.limit = limit;
    this.pageSize = pageSize;
  }

  /**
   * How many items the next request asks for, with left still to return
   * (undefined: no limit). A list filtered here (sk.pairs) cannot tell how
   * many of a page it will keep, so it asks for whole pages.
   */
  private size(left: number | undefined): number {
    if (left === undefined || this.keep) return this.pageSize ?? DEFAULT_PAGE_SIZE;
    return Math.min(left, this.pageSize ?? MAX_PAGE_SIZE);
  }

  /**
   * The pages as the API returns them, up to the limit; a client-side filter
   * (sk.pairs: the matched events of two active members) applies to the items
   * of each. The page that reaches the limit is the last: it keeps the API's
   * nextCursor when it ends where the API's page does, so a caller can go on
   * from there, and has null when it was cut short, since that cursor would
   * skip the items left out.
   */
  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    let left = this.limit;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.fetchPage(cursor, this.size(left));
      const items = this.keep ? page.items.filter(this.keep) : page.items;
      if (left !== undefined && items.length >= left) {
        yield { items: items.slice(0, left), nextCursor: items.length === left ? page.nextCursor : null };
        return;
      }
      if (left !== undefined) left -= items.length;
      yield { items, nextCursor: page.nextCursor };
      if (!page.nextCursor) return;
      cursor = page.nextCursor;
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    for await (const page of this.pages()) yield* page.items;
  }

  /** The first item, or undefined when there is none: one request, for one item. */
  async first(): Promise<T | undefined> {
    for await (const item of new Paginated(this.fetchPage, this.keep, { limit: 1, pageSize: this.pageSize })) return item;
    return undefined;
  }

  /** Every item the list returns, in one array. */
  async toArray(): Promise<T[]> {
    const out: T[] = [];
    for await (const item of this) out.push(item);
    return out;
  }
}
