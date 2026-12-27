import type { ReaderDirection, ReaderFilter, ReaderPage, ReaderSideClickMode } from "@/lib/contracts";

export interface PageMetric {
  width: number;
  height: number;
}

export interface FlatReaderPage extends ReaderPage {
  globalIndex: number;
  globalPage: number;
}

export interface ReaderNavigationRequest {
  id: number;
  index: number;
  reason: "jump" | "restore" | "sync";
}

export const DEFAULT_ASPECT_RATIO = 0.72;
export const PAGE_GAP = 0;
export const PAGE_PADDING = 0;

export function clampIndex(index: number, total: number) {
  if (total <= 0) {
    return 0;
  }

  return Math.max(0, Math.min(total - 1, index));
}

export function getFilterCSS(filter: ReaderFilter = "none") {
  switch (filter) {
    case "invert":
      return "invert(1) hue-rotate(180deg) contrast(1.1)";
    case "sepia":
      return "sepia(0.35) contrast(1.08) brightness(0.96)";
    case "high-contrast":
      return "contrast(1.35) brightness(0.98)";
    default:
      return "none";
  }
}

export function findPageIndexAtPosition(offsets: number[], heights: number[], position: number) {
  const count = offsets.length;
  if (count === 0) {
    return 0;
  }

  if (position <= offsets[0] + heights[0]) {
    return 0;
  }

  const lastIndex = count - 1;
  if (position > offsets[lastIndex] + heights[lastIndex]) {
    return lastIndex;
  }

  let lo = 0;
  let hi = lastIndex;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] + heights[mid] < position) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  if (position >= offsets[lo]) {
    return lo;
  }

  return Math.max(0, lo - 1);
}

export interface ReaderSpread {
  spreadIndex: number;
  startIndex: number;
  pages: FlatReaderPage[];
  isCover: boolean;
  isWide: boolean;
}

export function buildReaderSpreads(
  pages: FlatReaderPage[],
  options: {
    spreadMode: "auto" | "single" | "double";
    coverSolo: boolean;
    allowDouble: boolean;
    metrics: Record<string, PageMetric>;
  }
): { spreads: ReaderSpread[]; pageToSpreadIndex: number[] } {
  if (pages.length === 0) {
    return { spreads: [], pageToSpreadIndex: [] };
  }

  const spreads: ReaderSpread[] = [];
  const pageToSpreadIndex = new Array<number>(pages.length);

  const canDouble =
    options.spreadMode === "double" || (options.spreadMode === "auto" && options.allowDouble);

  let i = 0;
  while (i < pages.length) {
    const page = pages[i];
    const metric = options.metrics[page.id];
    const isWide = metric ? metric.width > metric.height * 1.15 : false;

    const isChapterCover =
      options.coverSolo && (i === 0 || page.chapterID !== pages[i - 1]?.chapterID);

    if (!canDouble || isChapterCover || isWide) {
      const spreadIdx = spreads.length;
      spreads.push({
        spreadIndex: spreadIdx,
        startIndex: i,
        pages: [page],
        isCover: isChapterCover,
        isWide,
      });
      pageToSpreadIndex[i] = spreadIdx;
      i += 1;
      continue;
    }

    const next = pages[i + 1];
    if (!next || next.chapterID !== page.chapterID) {
      const spreadIdx = spreads.length;
      spreads.push({
        spreadIndex: spreadIdx,
        startIndex: i,
        pages: [page],
        isCover: false,
        isWide: false,
      });
      pageToSpreadIndex[i] = spreadIdx;
      i += 1;
      continue;
    }

    const nextMetric = options.metrics[next.id];
    const nextIsWide = nextMetric ? nextMetric.width > nextMetric.height * 1.15 : false;
    if (nextIsWide) {
      const spreadIdx = spreads.length;
      spreads.push({
        spreadIndex: spreadIdx,
        startIndex: i,
        pages: [page],
        isCover: false,
        isWide: false,
      });
      pageToSpreadIndex[i] = spreadIdx;
      i += 1;
      continue;
    }

    const spreadIdx = spreads.length;
    spreads.push({
      spreadIndex: spreadIdx,
      startIndex: i,
      pages: [page, next],
      isCover: false,
      isWide: false,
    });
    pageToSpreadIndex[i] = spreadIdx;
    pageToSpreadIndex[i + 1] = spreadIdx;
    i += 2;
  }

  return { spreads, pageToSpreadIndex };
}

export function isNextSpreadOnLeft(
  direction: ReaderDirection = "rtl",
  sideClickMode: ReaderSideClickMode = "right_next"
): boolean {
  if (sideClickMode === "left_next") {
    return true;
  }
  if (sideClickMode === "right_next") {
    return false;
  }
  return direction === "rtl";
}
