import type { PDFPageProxy } from 'pdfjs-dist';

// Matches pdfjs-dist OPS constants without eagerly importing pdfjs-dist into the main bundle.
export const OPS_SET_STROKE_COLOR_N = 53;
export const OPS_SET_FILL_COLOR_N = 55;
export const OPS_SHADING_FILL = 62;

const MAX_PATTERN_DEPTH = 12;
const MAX_OPERATOR_NODES = 100_000;

export interface OperatorListLike {
  fnArray?: ArrayLike<number>;
  argsArray?: ArrayLike<unknown>;
}

export interface InspectOptions {
  maxDepth?: number;
  maxNodes?: number;
}

interface ObjectStore {
  has?: (objId: string) => boolean;
  get?: (objId: string) => unknown;
}

function readObject(store: ObjectStore | undefined, objId: string): unknown {
  if (!store || typeof store.get !== 'function') return undefined;
  if (typeof store.has === 'function' && !store.has(objId)) return undefined;
  try {
    return store.get(objId);
  } catch {
    return undefined;
  }
}

function resolveShadingIR(page: Pick<PDFPageProxy, 'objs' | 'commonObjs'>, objId: string): unknown {
  const primary = objId.startsWith('g_') ? page.commonObjs : page.objs;
  const secondary = objId.startsWith('g_') ? page.objs : page.commonObjs;
  return readObject(primary as ObjectStore | undefined, objId) ??
    readObject(secondary as ObjectStore | undefined, objId);
}

export function isType1ShadingIR(ir: unknown): boolean {
  if (!Array.isArray(ir) || ir.length === 0) return false;
  if (ir[0] === 'Dummy') return true;
  return ir[0] === 'Mesh' && ir[1] === 1;
}

export function operatorListHasType1Shading(
  opList: OperatorListLike | null | undefined,
  page: Pick<PDFPageProxy, 'objs' | 'commonObjs'>,
  options?: InspectOptions,
): boolean {
  const maxDepth = options?.maxDepth ?? MAX_PATTERN_DEPTH;
  let remaining = options?.maxNodes ?? MAX_OPERATOR_NODES;
  const visitedLists = new Set<object>();
  const checkedObjIds = new Set<string>();

  function checkObjId(objId: unknown): boolean {
    if (typeof objId !== 'string' || objId.length === 0) return false;
    if (checkedObjIds.has(objId)) return false;
    checkedObjIds.add(objId);
    return isType1ShadingIR(resolveShadingIR(page, objId));
  }

  function scan(list: OperatorListLike | null | undefined, depth: number): boolean {
    if (!list || typeof list !== 'object' || depth > maxDepth) return false;
    if (visitedLists.has(list)) return false;
    visitedLists.add(list);

    const fnArray = list.fnArray;
    const argsArray = list.argsArray;
    if (!fnArray || !argsArray) return false;

    const length = Math.min(fnArray.length, argsArray.length);
    for (let i = 0; i < length; i++) {
      if (--remaining < 0) return false;
      const fn = fnArray[i];
      if (fn === OPS_SHADING_FILL) {
        const args = argsArray[i];
        if (Array.isArray(args) && checkObjId(args[0])) return true;
      } else if (fn === OPS_SET_FILL_COLOR_N || fn === OPS_SET_STROKE_COLOR_N) {
        const args = argsArray[i];
        if (!Array.isArray(args) || args.length === 0) continue;
        if (args[0] === 'TilingPattern') {
          const nested = args[2];
          if (nested && typeof nested === 'object' && scan(nested as OperatorListLike, depth + 1)) {
            return true;
          }
        } else if (checkObjId(args[1])) {
          return true;
        }
      }
    }
    return false;
  }

  return scan(opList, 0);
}

export async function pageHasType1Shading(page: PDFPageProxy): Promise<boolean> {
  if (typeof page.getOperatorList !== 'function') return false;
  const opList = await page.getOperatorList();
  return operatorListHasType1Shading(opList, page);
}
