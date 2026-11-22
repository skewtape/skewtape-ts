/**
 * Paginated lists: the shape every list of the Skewtape client and of the
 * Kalshi client comes back as. for await yields every item, fetching each
 * page as the one before runs out; nothing is fetched until it is iterated.
 */

/** One page of a list: its items and the cursor of the next page, null on the last. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * A list the API pages: for await yields every item, fetching each page as
 * the one before runs out. Nothing is fetched until it is iterated.
 */
export class Paginated<T> implements AsyncIterable<T> {
  constructor(
    private readonly fetchPage: (cursor?: string) => Promise<Page<T>>,
    private readonly keep?: (item: T) => boolean,
  ) {}

  /** The pages as the API returns them; a client-side filter (sk.pairs: the matched events of two active members) applies to each. */
  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    let cursor: string | undefined;
    for (;;) {
      let page = await this.fetchPage(cursor);
      if (this.keep) page = { items: page.items.filter(this.keep), nextCursor: page.nextCursor };
      yield page;
      if (!page.nextCursor) return;
      cursor = page.nextCursor;
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    for await (const page of this.pages()) yield* page.items;
  }

  /** The first item, or undefined when there is none. */
  async first(): Promise<T | undefined> {
    for await (const item of this) return item;
    return undefined;
  }

  /** Every item, in one array. */
  async toArray(): Promise<T[]> {
    const out: T[] = [];
    for await (const item of this) out.push(item);
    return out;
  }
}
