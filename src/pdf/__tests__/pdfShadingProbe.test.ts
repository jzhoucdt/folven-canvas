import { PDFDocument, PDFName } from 'pdf-lib';
import type { PDFPageProxy } from 'pdfjs-dist';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it, vi } from 'vitest';
import {
  isType1ShadingIR,
  OPS_SET_FILL_COLOR_N,
  OPS_SET_STROKE_COLOR_N,
  OPS_SHADING_FILL,
  operatorListHasType1Shading,
  pageHasType1Shading,
  type OperatorListLike,
} from '../pdfShadingProbe';

function makeStore(entries: Record<string, unknown> = {}, throwOnMissing = true) {
  const map = new Map(Object.entries(entries));
  return {
    has: (id: string) => map.has(id),
    get: (id: string) => {
      if (!map.has(id)) {
        if (throwOnMissing) throw new Error(`Missing object ${id}`);
        return undefined;
      }
      return map.get(id);
    },
  };
}

function makeFakePage(
  opList: OperatorListLike,
  objs: Record<string, unknown> = {},
  commonObjs: Record<string, unknown> = {},
): PDFPageProxy {
  return {
    getOperatorList: vi.fn().mockResolvedValue(opList),
    objs: makeStore(objs),
    commonObjs: makeStore(commonObjs),
  } as unknown as PDFPageProxy;
}

function type1ShadingDict(pdf: PDFDocument) {
  const { context } = pdf;
  return context.obj({
    ShadingType: 1,
    ColorSpace: PDFName.of('DeviceRGB'),
    Domain: [0, 1, 0, 1],
    Function: context.stream('{ pop 0.5 0.25 }', {
      FunctionType: 4,
      Domain: [0, 1, 0, 1],
      Range: [0, 1, 0, 1, 0, 1],
    }),
  });
}

function axialShadingDict(pdf: PDFDocument) {
  const { context } = pdf;
  return context.obj({
    ShadingType: 2,
    ColorSpace: PDFName.of('DeviceRGB'),
    Coords: [0, 0, 100, 100],
    Function: context.obj({
      FunctionType: 2,
      Domain: [0, 1],
      C0: [1, 0, 0],
      C1: [0, 0, 1],
      N: 1,
    }),
  });
}

function radialShadingDict(pdf: PDFDocument) {
  const { context } = pdf;
  return context.obj({
    ShadingType: 3,
    ColorSpace: PDFName.of('DeviceRGB'),
    Coords: [50, 50, 5, 50, 50, 50],
    Function: context.obj({
      FunctionType: 2,
      Domain: [0, 1],
      C0: [1, 1, 0],
      C1: [0, 1, 1],
      N: 1,
    }),
  });
}

async function inspectRealPdfPages(pdf: PDFDocument, useObjectStreams = true): Promise<boolean[]> {
  const bytes = await pdf.save({ useObjectStreams });
  const task = getDocument({ data: bytes, verbosity: 0 });
  const doc = await task.promise;
  try {
    const results: boolean[] = [];
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      results.push(await pageHasType1Shading(page));
      page.cleanup();
    }
    return results;
  } finally {
    await task.destroy();
  }
}

describe('pdfShadingProbe operator-list inspection', () => {
  it('matches pdfjs-dist OPS numeric constants', () => {
    expect(OPS_SET_STROKE_COLOR_N).toBe(OPS.setStrokeColorN);
    expect(OPS_SET_FILL_COLOR_N).toBe(OPS.setFillColorN);
    expect(OPS_SHADING_FILL).toBe(OPS.shadingFill);
  });

  it('classifies shading IR types accurately', () => {
    expect(isType1ShadingIR(['Mesh', 1, new Float32Array(), new Uint8ClampedArray()])).toBe(true);
    expect(isType1ShadingIR(['Dummy'])).toBe(true);
    expect(isType1ShadingIR(['RadialAxial', 'axial', null, [], [0, 0], [1, 1], null, null])).toBe(false);
    expect(isType1ShadingIR(['RadialAxial', 'radial', null, [], [0, 0], [1, 1], 0, 1])).toBe(false);
    for (const meshType of [4, 5, 6, 7]) {
      expect(isType1ShadingIR(['Mesh', meshType])).toBe(false);
    }
    expect(isType1ShadingIR(null)).toBe(false);
    expect(isType1ShadingIR(undefined)).toBe(false);
    expect(isType1ShadingIR([])).toBe(false);
    expect(isType1ShadingIR('Mesh')).toBe(false);
  });

  it('detects Type 1 and Dummy shadings across shadingFill, fill/stroke colorN, commonObjs, and TilingPatterns', async () => {
    const directMesh1 = makeFakePage(
      { fnArray: [OPS_SHADING_FILL], argsArray: [['pattern_p1']] },
      { pattern_p1: ['Mesh', 1] },
    );
    await expect(pageHasType1Shading(directMesh1)).resolves.toBe(true);

    const dummyShading = makeFakePage(
      { fnArray: [OPS_SET_FILL_COLOR_N], argsArray: [['Shading', 'pattern_p2', null]] },
      { pattern_p2: ['Dummy'] },
    );
    await expect(pageHasType1Shading(dummyShading)).resolves.toBe(true);

    const strokeCommonObj = makeFakePage(
      { fnArray: [OPS_SET_STROKE_COLOR_N], argsArray: [['Shading', 'g_d0_type3_pattern_1', null]] },
      {},
      { g_d0_type3_pattern_1: ['Mesh', 1] },
    );
    await expect(pageHasType1Shading(strokeCommonObj)).resolves.toBe(true);

    const nestedTiling = makeFakePage(
      {
        fnArray: [OPS_SET_FILL_COLOR_N],
        argsArray: [[
          'TilingPattern',
          null,
          { fnArray: [OPS_SHADING_FILL], argsArray: [['pattern_tile_1']] },
        ]],
      },
      { pattern_tile_1: ['Mesh', 1] },
    );
    await expect(pageHasType1Shading(nestedTiling)).resolves.toBe(true);

    const radialOnly = makeFakePage(
      {
        fnArray: [OPS_SHADING_FILL, OPS_SET_FILL_COLOR_N],
        argsArray: [['pattern_axial'], ['Shading', 'pattern_mesh4', null]],
      },
      {
        pattern_axial: ['RadialAxial', 'axial'],
        pattern_mesh4: ['Mesh', 4],
      },
    );
    await expect(pageHasType1Shading(radialOnly)).resolves.toBe(false);
  });

  it('guards against missing objects, malformed args, cyclic patterns, deep nesting, and node budget', () => {
    const page = makeFakePage(
      { fnArray: [], argsArray: [] },
      { pattern_type1: ['Mesh', 1] },
    );

    // Missing objId and malformed args never throw.
    expect(operatorListHasType1Shading(
      {
        fnArray: [OPS_SHADING_FILL, OPS_SET_FILL_COLOR_N, OPS_SET_STROKE_COLOR_N],
        argsArray: [['missing_id'], null, ['TilingPattern', null, null]],
      },
      page,
    )).toBe(false);

    // Cyclic tiling pattern terminates safely.
    const cyclic: { fnArray: number[]; argsArray: unknown[] } = { fnArray: [], argsArray: [] };
    cyclic.fnArray.push(OPS_SET_FILL_COLOR_N);
    cyclic.argsArray.push(['TilingPattern', null, cyclic]);
    expect(operatorListHasType1Shading(cyclic, page)).toBe(false);

    // Depth bound stops traversal beyond maxDepth.
    let nested: OperatorListLike = { fnArray: [OPS_SHADING_FILL], argsArray: [['pattern_type1']] };
    for (let depth = 0; depth < 15; depth++) {
      nested = { fnArray: [OPS_SET_FILL_COLOR_N], argsArray: [['TilingPattern', null, nested]] };
    }
    expect(operatorListHasType1Shading(nested, page, { maxDepth: 12 })).toBe(false);

    // Node budget stops traversal when exceeded.
    const wide = {
      fnArray: [1, 1, 1, 1, OPS_SHADING_FILL],
      argsArray: [[], [], [], [], ['pattern_type1']],
    };
    expect(operatorListHasType1Shading(wide, page, { maxNodes: 3 })).toBe(false);
    expect(operatorListHasType1Shading(wide, page, { maxNodes: 10 })).toBe(true);
  });

  it('detects Type 1 shading via real pdfjs-dist getOperatorList across shading fills, patterns, forms, soft masks, and annotations', async () => {
    const pdf = await PDFDocument.create();
    const { context } = pdf;
    const type1 = context.register(type1ShadingDict(pdf));
    const axial = context.register(axialShadingDict(pdf));
    const radial = context.register(radialShadingDict(pdf));

    // Page 1: direct Type 1 shading fill (`sh`).
    const p1 = pdf.addPage([200, 200]).node;
    p1.set(PDFName.Resources, context.obj({ Shading: { Sh1: type1 } }));
    p1.set(PDFName.Contents, context.register(context.stream('/Sh1 sh')));

    // Page 2: Type 2 shading pattern referencing Type 1 shading (`scn`).
    const shadingPattern = context.register(context.obj({ PatternType: 2, Shading: type1 }));
    const p2 = pdf.addPage([200, 200]).node;
    p2.set(PDFName.Resources, context.obj({ Pattern: { P1: shadingPattern } }));
    p2.set(PDFName.Contents, context.register(context.stream('/Pattern cs /P1 scn 0 0 100 100 re f')));

    // Page 3: Type 1 tiling pattern containing a Type 1 shading fill.
    const tilingPattern = context.register(context.stream('/Sh1 sh', {
      Type: 'Pattern',
      PatternType: 1,
      PaintType: 1,
      TilingType: 1,
      BBox: [0, 0, 50, 50],
      XStep: 50,
      YStep: 50,
      Resources: { Shading: { Sh1: type1 } },
    }));
    const p3 = pdf.addPage([200, 200]).node;
    p3.set(PDFName.Resources, context.obj({ Pattern: { T1: tilingPattern } }));
    p3.set(PDFName.Contents, context.register(context.stream('/Pattern cs /T1 scn 0 0 100 100 re f')));

    // Page 4: Form XObject containing Type 1 shading.
    const form = context.register(context.stream('/Sh1 sh', {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 100, 100],
      Resources: { Shading: { Sh1: type1 } },
    }));
    const p4 = pdf.addPage([200, 200]).node;
    p4.set(PDFName.Resources, context.obj({ XObject: { Fm1: form } }));
    p4.set(PDFName.Contents, context.register(context.stream('/Fm1 Do')));

    // Page 5: Soft mask (`SMask`) containing Type 1 shading.
    const maskGroup = context.register(context.stream('/Sh1 sh', {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 100, 100],
      Group: { S: 'Transparency', CS: 'DeviceRGB' },
      Resources: { Shading: { Sh1: type1 } },
    }));
    const p5 = pdf.addPage([200, 200]).node;
    p5.set(PDFName.Resources, context.obj({
      ExtGState: { GS1: { SMask: { S: 'Luminosity', G: maskGroup } } },
    }));
    p5.set(PDFName.Contents, context.register(context.stream('/GS1 gs 0 0 100 100 re f')));

    // Page 6: Normal annotation appearance (`AP/N`) containing Type 1 shading.
    const p6 = pdf.addPage([200, 200]).node;
    p6.set(PDFName.Annots, context.obj([{
      Type: 'Annot',
      Subtype: 'Stamp',
      Rect: [10, 10, 110, 110],
      AP: { N: form },
    }]));

    // Page 7: Axial (Type 2) and Radial (Type 3) gradients only -> PDF.js compatible.
    const p7 = pdf.addPage([200, 200]).node;
    p7.set(PDFName.Resources, context.obj({ Shading: { Ax: axial, Rad: radial } }));
    p7.set(PDFName.Contents, context.register(context.stream('/Ax sh /Rad sh')));

    // Page 8: Plain page with no shadings (saved with default PDF 1.5+ /ObjStm).
    pdf.addPage([200, 200]);

    const results = await inspectRealPdfPages(pdf, true);
    expect(results).toEqual([true, true, true, true, true, true, false, false]);
  });
});
