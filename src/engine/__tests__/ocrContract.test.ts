import { afterEach, describe, expect, it, vi } from 'vitest';
import fixturesRaw from '../../../sidecar/protocol.fixtures.json?raw';
import schemaRaw from '../../../sidecar/protocol.schema.json?raw';
import { useCollabStore } from '../../store/collabStore';
import type { Stroke } from '../../types/ink';
import {
  createLocalOcrProvider,
  type OcrEngine,
  type OcrMode,
  type OcrPayload,
  type OcrRequest,
  parseOcrPayload,
  resetLocalOcrProviderState,
} from '../localOcr';

interface ProtocolSchema {
  $defs: {
    OcrEngine: { enum: string[] };
    OcrMode: { enum: string[] };
    OcrRequest: { properties: Record<string, unknown> };
    OcrResponse: { properties: Record<string, unknown> };
  };
}

interface ProtocolFixtures {
  requests: OcrRequest[];
  responses: OcrPayload[];
}

const schema = JSON.parse(schemaRaw) as ProtocolSchema;
const fixtures = JSON.parse(fixturesRaw) as ProtocolFixtures;

const stroke: Stroke = {
  id: 'pen',
  targetId: 'board:test',
  layerId: 'main',
  brush: { id: 'gel', name: 'Gel', kind: 'gel', size: 2, color: '#111', opacity: 1, smoothing: 0.5 },
  bbox: { minX: 19, maxX: 21, minY: -1, maxY: 1 },
  points: [{ x: 20, y: 0, timestamp: 0, pressure: 0.5, tiltX: 0, tiltY: 0 }],
  createdAt: 0,
  updatedAt: 0,
  cluster_id: null,
  dirty: true,
};

function stubOcrCanvas() {
  const context = {
    fillRect: vi.fn(),
    setTransform: vi.fn(),
    translate: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    lineWidth: 0,
    fillStyle: '',
    strokeStyle: '',
    imageSmoothingEnabled: false,
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => context),
    toDataURL: vi.fn(() => 'data:image/png;base64,dGVzdA=='),
  };
  vi.stubGlobal('document', { createElement: vi.fn(() => canvas) });
}

afterEach(() => {
  resetLocalOcrProviderState();
  useCollabStore.setState(useCollabStore.getInitialState(), true);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('sidecar protocol contract', () => {
  it('matches canonical OcrEngine and OcrMode enums from protocol.schema.json', () => {
    const engines: readonly OcrEngine[] = ['rapidocr', 'pix2text', 'rapid-latex-ocr', 'auto'];
    const modes: readonly OcrMode[] = ['auto', 'formula', 'text'];
    expect([...engines]).toEqual(schema.$defs.OcrEngine.enum);
    expect([...modes]).toEqual(schema.$defs.OcrMode.enum);
  });

  it('parses all canonical camelCase response fixtures without losing math evaluation fields', () => {
    const allowedKeys = new Set(Object.keys(schema.$defs.OcrResponse.properties));
    for (const fixture of fixtures.responses) {
      for (const key of Object.keys(fixture)) {
        expect(allowedKeys.has(key)).toBe(true);
      }
      const parsed = parseOcrPayload(fixture, fixture.clusterId);
      expect(parsed.clusterId).toBe(fixture.clusterId);
      expect(parsed.text).toBe(fixture.text.trim());
      for (const key of ['engine', 'latex', 'available', 'detail'] as const) {
        if (fixture[key] !== undefined) {
          expect(parsed[key]).toEqual(fixture[key]);
        }
      }
      if (fixture.evaluated !== undefined) {
        expect(parsed.evaluated).toEqual(fixture.evaluated);
      }
      if (fixture.evalStatus !== undefined) {
        expect(parsed.evalStatus).toBe(fixture.evalStatus);
      }
      if (fixture.evalError !== undefined) {
        expect(parsed.evalError).toBe(fixture.evalError);
      }
    }
  });

  it('ignores non-canonical snake_case eval fields in parseOcrPayload', () => {
    const parsed = parseOcrPayload(
      { clusterId: 'c1', text: '1+1', eval_status: 'ok', eval_error: 'legacy' },
      'c1',
    );
    expect(parsed.evalStatus).toBeUndefined();
    expect(parsed.evalError).toBeUndefined();
  });

  it('forwards evaluate: true and preserves evaluated, evalStatus, and evalError over Tauri invoke', async () => {
    const fixtureResponse = fixtures.responses[1];
    const invoke = vi.fn().mockResolvedValueOnce(fixtureResponse);
    vi.stubGlobal('window', { location: new URL('http://tauri.localhost'), __TAURI_INTERNALS__: { invoke } });
    vi.stubGlobal('isTauri', true);
    stubOcrCanvas();

    const provider = createLocalOcrProvider({
      engine: 'rapid-latex-ocr',
      mode: 'formula',
      evaluate: true,
    });
    const result = await provider.recognize({ clusterId: fixtureResponse.clusterId, strokes: [stroke] });

    expect(invoke).toHaveBeenCalledWith(
      'run_local_ocr_cluster',
      {
        request: {
          clusterId: fixtureResponse.clusterId,
          engine: 'rapid-latex-ocr',
          imageBase64: 'dGVzdA==',
          mode: 'formula',
          evaluate: true,
        },
      },
      undefined,
    );
    expect(result).toMatchObject({
      provider: 'tauri-sidecar',
      clusterId: fixtureResponse.clusterId,
      latex: fixtureResponse.latex,
      evaluated: fixtureResponse.evaluated,
      evalStatus: 'ok',
      evalError: null,
    });
  });
});
