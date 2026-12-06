export interface MediaModalItem {
  kind: "image" | "video";
  url: string;
  alt?: string;
  blurhash?: string;
  width?: number;
  height?: number;
}

export type CarouselSlide = {
  item: MediaModalItem;
  index: number;
  position: -1 | 0 | 1;
  key: string;
};

export function wrapMediaIndex(value: number, length: number): number {
  if (length <= 0) return 0;
  return ((value % length) + length) % length;
}

export function buildMediaModalSlides(
  centerSlot: number,
  items: MediaModalItem[]
): CarouselSlide[] {
  if (items.length === 0) return [];
  // Active item first in DOM order so focus, screen readers, and test selectors hit it first.
  const positions: Array<-1 | 0 | 1> = items.length === 1 ? [0] : [0, -1, 1];
  return positions.map((position) => {
    const slot = centerSlot + position;
    const index = wrapMediaIndex(slot, items.length);
    const item = items[index]!;
    const key = `${items.length === 2 ? slot : index}:${item.kind}:${item.url}`;
    return { item, index, position, key };
  });
}

export function isCarouselControlTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(target.closest("[data-carousel-control], video, audio, iframe, input, textarea, select"))
  );
}
