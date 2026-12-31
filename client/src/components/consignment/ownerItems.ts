/** Which items a document may name: consigned goods of a Customer have an item of their own (rule 21). */
interface OwnedItem { consignmentOwnerId?: string | null }

/** Our own items; an STT of consigned goods names these too, the server books them on the Customer's item. */
export const ownItems = <T extends OwnedItem>(items: readonly T[]): T[] => items.filter((i) => !i.consignmentOwnerId);

/** Our own items and the goods of this Customer; without an owner only our own. */
export const itemsUsableFor = <T extends OwnedItem>(items: readonly T[], ownerId: string): T[] =>
  items.filter((i) => !i.consignmentOwnerId || i.consignmentOwnerId === ownerId);
